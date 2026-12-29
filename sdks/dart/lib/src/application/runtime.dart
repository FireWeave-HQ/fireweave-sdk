import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import '../domain/context.dart';
import '../domain/decision.dart';
import '../domain/errors.dart';
import '../domain/types.dart';
import '../domain/validation.dart';
import 'ports.dart';
import 'result_records.dart';

/// Ceiling on a prefetch so a hung backend cannot block boot
/// (`ADR-0009` "Fail-open, not fail-silent").
const int defaultFlagsReadyTimeoutMs = 5000;

/// Provider lifecycle state (`spec/modes.md`).
///
/// [uninitialized] and [initializing] share the SAME wire name
/// (`"NOT_READY"` — contracts never distinguish "never started" from
/// "starting up"); [wireName] is the explicit many-to-one mapping.
enum LifecycleState {
  uninitialized('NOT_READY'),
  initializing('NOT_READY'),
  ready('READY'),
  stale('STALE'),

  /// A transient, retriable failure reached from `refresh()`'s prefetch
  /// failing for a non-timeout reason (a real adapter-reported error, not a
  /// ceiling loss, which goes to [stale] instead) BEFORE any prefetch has
  /// succeeded, when no results are stored either. A failure after an earlier
  /// success goes to [stale] and keeps the last good decisions of the same
  /// target instead. A later `refresh()` can recover from this.
  error('ERROR'),

  /// A non-recoverable-without-reconstruction boot failure:
  /// `adapter.initialize()` itself threw (`contracts/` wire name `"FATAL"`,
  /// distinct from [error] — `life-init-fail-configuration` pins exactly
  /// this distinction).
  fatal('FATAL'),
  shutdown('CLOSED');

  const LifecycleState(this.wireName);

  /// The provider-state name `contracts/` fixtures compare against.
  final String wireName;
}

/// How long last known results are used after a failed prefetch, and where
/// they are kept (`spec/result-cache.md` section 2).
class ResultOptions {
  const ResultOptions({
    this.maxAge = const Duration(hours: 24),
    this.maxAgeFor = const <String, Duration>{},
    this.records,
    this.disabled = false,
  });

  /// After a failed prefetch reads give the default (RC-35). Give no [records]
  /// with it.
  final bool disabled;

  final Duration maxAge;

  /// Another [maxAge] for single control points, by key.
  final Map<String, Duration> maxAgeFor;

  /// Keeps the results for a start without a network. Default: none.
  final ResultRecords? records;
}

/// How a prefetch ended.
class LoadOutcome {
  const LoadOutcome({
    required this.ok,
    required this.all,
    required this.changed,
  });

  final bool ok;

  /// `false` for a prefetch of given control points only.
  final bool all;

  /// The control points with a different value (`spec/result-cache.md` RC-27).
  final Set<String> changed;
}

/// Construction-time configuration for [FireweaveRuntime].
class RuntimeConfig {
  const RuntimeConfig({
    this.limits = defaultContextLimits,
    this.reservedAttributeKeys = const <String>{},
    this.requireTargetingKey = false,
    this.flagsReadyTimeoutMs = defaultFlagsReadyTimeoutMs,
    this.globalContext,
    this.controlPointKeys,
    this.results = const ResultOptions(),
  });

  final ContextLimits limits;

  /// Extra reserved attribute keys, ON TOP OF the canonical
  /// [defaultReservedAttributeKeys] pair (`targetingKey`, `kind`).
  final Set<String> reservedAttributeKeys;
  final bool requireTargetingKey;
  final int flagsReadyTimeoutMs;
  final EvaluationContext? globalContext;

  /// Restrict prefetch to a known set of control points.
  final List<String>? controlPointKeys;
  final ResultOptions results;
}

sealed class _RaceOutcome {
  const _RaceOutcome();
}

final class _Prefetched extends _RaceOutcome {
  const _Prefetched(this.result);
  final PrefetchResult result;
}

final class _Failed extends _RaceOutcome {
  const _Failed(this.error, {this.isCeiling = false});
  final FireweaveError error;
  final bool isCeiling;
}

/// The results after an answer (`spec/result-cache.md` RC-11, RC-34). It
/// replaces the results of [only], or all of them, but never a result of a
/// later prefetch. A control point that it says nothing about keeps its last
/// known result.
Map<String, KnownResult> _merge(
  Map<String, KnownResult> known,
  PrefetchResult answer, {
  required Set<String>? only,
  required int load,
}) {
  final at = FireweaveRuntime.debugClock();
  final keys = <String>{...known.keys, ...answer.keys, ...?only};
  final merged = <String, KnownResult>{};
  for (final key in keys) {
    final before = known[key];
    final resolution = answer[key];
    if (before != null &&
        (before.load > load || (only != null && !only.contains(key)))) {
      merged[key] = before;
    } else if (resolution != null) {
      merged[key] = KnownResult(resolution, at: at, load: load);
    } else if (answer is PartialPrefetch && answer.isUnanswered(key)) {
      if (before != null) {
        merged[key] = KnownResult(
          before.resolution,
          at: before.at,
          load: before.load,
          isKept: true,
        );
      }
    } else if (only != null) {
      // It does not exist, and an answer that started earlier must not bring
      // it back.
      merged[key] = KnownResult(null, at: at, load: load);
    }
  }
  return Map<String, KnownResult>.unmodifiable(merged);
}

Set<String> _changedKeys(
  Map<String, KnownResult> before,
  Map<String, KnownResult> after,
) => <String>{
  for (final key in <String>{...before.keys, ...after.keys})
    if (!jsonEquals(
      before[key]?.resolution?.value,
      after[key]?.resolution?.value,
    ))
      key,
};

/// Filled objects by the object of the result, then by the JSON of the default.
final Expando<Map<String, Object>> _filledObjects =
    Expando<Map<String, Object>>();

/// shortcut: a default with a time or a random number is new at each read, so
/// more defaults than this start again.
const int _maxFilled = 100;

/// RC-29: an object value gets the first-level fields that only the default
/// has. The same result and default give the same object: a widget that
/// compares it (`Selector`, `ValueNotifier`) must see no change.
JsonValue _withDefaultFields(JsonValue value, JsonValue defaultValue) {
  if (value is! Map ||
      defaultValue is! Map ||
      defaultValue.keys.every(value.containsKey)) {
    return value;
  }
  final filled = <String, Object?>{
    for (final entry in defaultValue.entries) '${entry.key}': entry.value,
    for (final entry in value.entries) '${entry.key}': entry.value,
  };
  final String id;
  try {
    id = jsonEncode(defaultValue);
  } on Object {
    return filled; // a default that is not JSON
  }
  var known = _filledObjects[value];
  if (known == null || known.length >= _maxFilled) {
    known = _filledObjects[value] = <String, Object>{};
  }
  return known.putIfAbsent(id, () => filled);
}

/// [FireweaveRuntime]: shared engine behind `FireweaveClient`.
///
/// ## The sync/async seam ("web's shape, not node's")
///
/// [initialize]/[refresh] are `async` and populate the cache
/// ([setClientContext] itself is a plain synchronous setter — a caller who
/// wants the new context reflected in the cache calls [refresh] afterwards,
/// exactly like `FireweaveClient.identify` does); [evaluate] is a pure,
/// SYNCHRONOUS read of whatever the cache currently holds. That split is
/// what lets nine synchronous methods sit on top of an architecture that
/// talks to a real network backend, without a caller ever awaiting inside
/// `build()`.
///
/// ## Concurrency
///
/// Dart isolates are single-threaded: a synchronous [evaluate] can never
/// observe a half-applied cache, because the prefetch's result is applied
/// in one synchronous step after its `await` completes, and no other Dart
/// code runs in between. There is nothing to lock — the swift/go/rust
/// mutexes have no counterpart here, by construction rather than omission.
/// A prefetch in flight on the event loop and an [evaluate] from a widget's
/// `build()` interleave only at `await` boundaries the prefetch owns.
class FireweaveRuntime {
  FireweaveRuntime(
    this._adapter, {
    RuntimeConfig config = const RuntimeConfig(),
  }) : _limits = config.limits,
       _reservedAttributeKeys = config.reservedAttributeKeys,
       _requireTargetingKey = config.requireTargetingKey,
       _flagsReadyTimeoutMs = config.flagsReadyTimeoutMs,
       _controlPointKeys = config.controlPointKeys,
       _resultOptions = config.results,
       _globalContext = config.globalContext;

  /// Test hook: wall-clock milliseconds, for the age of a result. It is not
  /// monotonic, so an age below zero counts as old.
  static int Function() debugClock = _wallClock;

  static int _wallClock() => DateTime.now().millisecondsSinceEpoch;

  final ControlPointsBackendAdapter _adapter;
  final ContextLimits _limits;
  final Set<String> _reservedAttributeKeys;
  final bool _requireTargetingKey;
  final int _flagsReadyTimeoutMs;
  final List<String>? _controlPointKeys;
  final ResultOptions _resultOptions;

  LifecycleState _state = LifecycleState.uninitialized;
  Map<String, KnownResult> _results = const <String, KnownResult>{};

  /// The target that [_results] belong to; `null` before the first results.
  /// A read never gives results of another target after its prefetch failed
  /// (`spec/result-cache.md` RC-25).
  String? _resultsOf;

  /// The target changed, its prefetch failed, and it has no last known results.
  bool _hasNothing = false;

  /// Prefetches have numbers: which one is later does not depend on which one
  /// ends later (RC-34).
  int _loads = 0;

  /// The first prefetch for the current target. The answer of an earlier one
  /// counts for nothing (RC-28). A counter: alice, sign-out, alice is a change.
  int _firstLoad = 0;

  /// The latest prefetch of all control points that gave an answer.
  int _answered = 0;
  void Function(LoadOutcome outcome)? _onLoad;
  FireweaveError? _initError;
  FireweaveError? _lastRefreshError;
  EvaluationContext? _globalContext;
  EvaluationContext? _clientContext;

  /// The concrete adapter backing this runtime — the SANCTIONED path back
  /// to a mode-specific accessor (e.g. `FireweaveLocalAdapter
  /// .registeredTargets()`) via a checked `is` cast, reachable from the
  /// sanctioned entry point (`initFireweave` -> `client.runtime.backendAdapter`).
  ControlPointsBackendAdapter get backendAdapter => _adapter;

  LifecycleState get state => _state;

  /// The stored [LifecycleState.error]/[LifecycleState.fatal] cause, if any
  /// — lets a caller (the conformance runner's `initialize` operation, in
  /// particular) inspect WHY a boot failed without that reason ever having
  /// been thrown (`spec/control-points.md` "initialise is the exception"
  /// applies to `initFireweave`, not this runtime, which is deliberately
  /// fail-open — see [initialize]).
  FireweaveError? get initializationError => _initError;

  /// The error of the most recent prefetch when it failed, `null` once a
  /// prefetch succeeds. Unlike [initializationError] it is also set when a
  /// re-fetch fails after an earlier success or loses the ceiling, which
  /// leaves the runtime [LifecycleState.stale] serving the last good decisions
  /// — so a caller can still report WHY the decisions stopped being fresh.
  FireweaveError? get lastRefreshError => _lastRefreshError;

  Set<String> get _allReservedKeys => <String>{
    ..._reservedAttributeKeys,
    ...defaultReservedAttributeKeys,
  };

  // ---------------------------------------------------------------- context

  void setClientContext(EvaluationContext? context) =>
      _setContext(() => _clientContext = context);

  void _setContext(void Function() change) {
    final before = _target;
    change();
    if (_loads > 0 && _target != before) {
      _firstLoad = _loads + 1;
      _resultOptions.records?.keepOnly(_target);
    }
  }

  String get _target => _mergedContext(null).targetingKey ?? '';

  EvaluationContext _mergedContext(EvaluationContext? invocation) =>
      mergeContexts(<EvaluationContext?>[
        _globalContext,
        _clientContext,
        invocation,
      ]);

  // -------------------------------------------------------------- lifecycle

  /// Bring the adapter up and populate the cache. Never throws — a hung or
  /// failing prefetch must not block app boot (`ADR-0009` "Fail-open, not
  /// fail-silent"). The four Configuration rows that MUST fail loudly
  /// (`spec/modes.md`) are validated by `initFireweave` BEFORE this is ever
  /// called (`validateInitOptions` + `assertHostAllowed`, both synchronous)
  /// — by the time control reaches here, only genuinely transient failures
  /// remain, and those degrade to `error`/`stale`, never a throw.
  Future<void> initialize({EvaluationContext? context}) async {
    if (_state == LifecycleState.shutdown) {
      return;
    }
    _state = LifecycleState.initializing;
    if (context != null) {
      _setContext(() {
        _globalContext = mergeContexts(<EvaluationContext?>[
          _globalContext,
          context,
        ]);
      });
    }

    try {
      await _adapter.initialize();
    } on Object catch (error) {
      // adapter.initialize() itself failing is a BOOT failure, not a
      // transient one — `fatal`, distinct from refresh()'s prefetch
      // failures below (`error`). Pinned by `life-init-fail-configuration`.
      _initError = error is FireweaveError
          ? error
          : FireweaveError(ErrorKind.backendUnavailable, initFatal: true);
      _state = LifecycleState.fatal;
      return;
    }
    await refresh();
  }

  /// Re-run the prefetch against the current global+client context, racing
  /// it against the ceiling. Whichever settles first wins; the loser's
  /// eventual result is discarded (no auto-heal on a late win — the next
  /// explicit [refresh]/`identify()` gets a fresh attempt), mirroring
  /// `sdks/web`'s `Promise.race` and swift's `PrefetchRaceGate`.
  ///
  /// A success swaps the whole cache in one step. A failure or a ceiling
  /// loss after an earlier success keeps the last good decisions and moves
  /// to [LifecycleState.stale], so reads serve them with reason `STALE`
  /// instead of every read falling back to its default on one 429, 5xx or
  /// network blip (`spec/control-points.md` "A failed re-fetch keeps the
  /// last good decisions"), until they are older than [ResultOptions.maxAge].
  /// They belong to one target: when the first prefetch for another target
  /// fails, reads serve its own stored results, else defaults with that error.
  /// Only a failure with no earlier success and no stored results is
  /// [LifecycleState.error].
  Future<void> refresh() => _refresh(null);

  /// Returns the control points with a different value.
  Future<Set<String>> _refresh(Set<String>? keys) async {
    if (_state == LifecycleState.shutdown) {
      return const <String>{};
    }

    final load = ++_loads;
    final merged = _mergedContext(null);
    final target = merged.targetingKey ?? '';
    if (validateContext(
          merged,
          limits: _limits,
          reservedKeys: _allReservedKeys,
          requireTargetingKey: false,
        )
        case Invalid()) {
      _state = LifecycleState.error;
      return _ended(_results, all: true);
    }

    // After a failed prefetch all results are old, so a prefetch of some of
    // them asks for all.
    final only = _state == LifecycleState.ready && _resultsOf == target
        ? keys
        : null;
    final controlPointKeys = only?.toList() ?? _controlPointKeys;
    final options = controlPointKeys == null
        ? null
        : PrefetchOptions(controlPointKeys: controlPointKeys);

    final completer = Completer<_RaceOutcome>();
    Timer? ceiling;
    void settle(_RaceOutcome outcome) {
      if (completer.isCompleted) {
        return;
      }
      ceiling?.cancel();
      completer.complete(outcome);
    }

    Future<PrefetchResult> prefetch;
    try {
      prefetch = _adapter.prefetch(merged, options: options);
    } on Object catch (error) {
      prefetch = Future<PrefetchResult>.error(error);
    }
    unawaited(
      prefetch.then(
        (result) => settle(_Prefetched(result)),
        onError: (Object error) => settle(
          _Failed(
            error is FireweaveError ? error : FireweaveError(ErrorKind.network),
          ),
        ),
      ),
    );
    ceiling = Timer(
      Duration(milliseconds: math.max(_flagsReadyTimeoutMs, 0)),
      () => settle(_Failed(FireweaveError(ErrorKind.timeout), isCeiling: true)),
    );

    final outcome = await completer.future;
    if (_isOutdated(load)) {
      return const <String>{};
    }
    var before = _results;
    switch (outcome) {
      case _Prefetched(:final result):
        final stored = _resultsOf != target && result is PartialPrefetch
            ? await _resultOptions.records?.read(target)
            : null;
        if (_isOutdated(load)) {
          return const <String>{};
        }
        before = _results;
        // RC-35: a load that started later failed.
        final isLate =
            _resultOptions.disabled &&
            only != null &&
            _state != LifecycleState.ready;
        if (load < _answered || isLate) {
          break;
        }
        _results = _merge(
          _resultsOf == target ? _results : stored ?? const {},
          result,
          only: only,
          load: load,
        );
        if (_resultOptions.disabled) {
          _results = Map<String, KnownResult>.of(_results)
            ..removeWhere((_, known) => known.isKept);
        }
        _resultsOf = target;
        _hasNothing = false;
        if (only == null) {
          _answered = load;
          _state = LifecycleState.ready;
          _initError = null;
          _lastRefreshError = null;
        }
        _resultOptions.records?.write(target, _results);
      case _Failed(:final error, :final isCeiling):
        if (load < _answered) {
          break;
        }
        await _keepLastKnown(load, target, error, isCeiling: isCeiling);
        if (_isOutdated(load)) {
          return const <String>{};
        }
    }
    return _ended(before, all: only == null);
  }

  Future<void> _keepLastKnown(
    int load,
    String target,
    FireweaveError error, {
    required bool isCeiling,
  }) async {
    if (_resultsOf != target || _resultOptions.disabled) {
      if (_resultsOf != null) {
        // Now, and not after the store answered: they are of another target.
        _results = const <String, KnownResult>{};
        _resultsOf = target;
        _hasNothing = true;
        _lastRefreshError = error;
        _state = LifecycleState.stale;
      }
      final stored = await _resultOptions.records?.read(target);
      if (_isOutdated(load) || load < _answered) {
        return;
      }
      // An earlier prefetch can have answered while the store was read.
      if (stored != null && (_resultsOf != target || _hasNothing)) {
        _results = stored;
        _resultsOf = target;
        _hasNothing = false;
      }
    }
    _lastRefreshError = error;
    if (_resultsOf == null && !isCeiling) {
      _state = LifecycleState.error;
      _initError = error;
    } else {
      // Fail OPEN (boot continues) but not SILENT: reads will carry STALE, or
      // the error when this target has no results, and the state says so.
      _state = LifecycleState.stale;
    }
  }

  /// The target changed, or shutdown() ran, while this prefetch was in flight:
  /// its result is discarded.
  bool _isOutdated(int load) =>
      _state == LifecycleState.shutdown || load < _firstLoad;

  Set<String> _ended(Map<String, KnownResult> before, {required bool all}) {
    final changed = _changedKeys(before, _results);
    _onLoad?.call(
      LoadOutcome(
        ok: _state == LifecycleState.ready,
        all: all,
        changed: changed,
      ),
    );
    return changed;
  }

  // --------------------------------------------- the synchronous read path

  /// Evaluate a flag. Never throws; failures return the default.
  ///
  /// Validates in the fixed order `spec/control-points.md` "Validation,
  /// before any I/O" names, stopping at the first failure: (1) key, (2)
  /// default vs type, (3) context, (4) lifecycle. Only once all four pass
  /// does this consult the cache — a pure, already-fetched read, never an
  /// adapter call.
  Decision evaluate(
    String key,
    FlagType type,
    JsonValue defaultValue, {
    EvaluationContext? context,
    EvaluateOptions? options,
  }) {
    if (validateControlPointKey(key) case Invalid(:final error)) {
      return _errorDecision(defaultValue, error);
    }
    if (validateDefaultValue(type, defaultValue) case Invalid(:final error)) {
      return _errorDecision(defaultValue, error);
    }

    final merged = _mergedContext(context);
    if (validateContext(
          merged,
          limits: _limits,
          reservedKeys: _allReservedKeys,
          requireTargetingKey: _requireTargetingKey,
        )
        case Invalid(:final error)) {
      return _errorDecision(defaultValue, error);
    }

    final lifecycleError = _lifecycleError();
    if (lifecycleError != null) {
      return _errorDecision(defaultValue, lifecycleError);
    }

    // Two DIFFERENT "no value" signals live here, and conflating them is a
    // real correctness hazard (see AdapterResolution's doc comment):
    //
    // 1. The key is PRESENT in the batch but `found == false` — the
    //    definition exists but its targeting conditions did not select this
    //    caller. ALWAYS `DEFAULT`, regardless of which adapter produced it
    //    (`STALE` when that answer is the last good one after a failed
    //    re-fetch).
    // 2. The key is ABSENT from the batch entirely — governed by
    //    `adapter.missReason`: local mode's unknown-key row is
    //    `default`/`DEFAULT` (`spec/modes.md`); every other adapter's absent
    //    key is `default`/`ERROR`/`ControlPointNotFound`.
    final known = _results[key];
    final resolution = known?.resolution;
    if (known != null && resolution != null) {
      if (!resolution.found) {
        return Decision(
          value: defaultValue,
          reason: _state == LifecycleState.stale
              ? DecisionReason.stale
              : DecisionReason.defaultReason,
        );
      }
      final failure = _state == LifecycleState.stale
          ? _lastError
          : known.isKept
          ? FireweaveError.controlPointNotFound()
          : null;
      if (failure != null) {
        final age = Duration(milliseconds: debugClock() - known.at);
        final maxAge = _resultOptions.maxAgeFor[key] ?? _resultOptions.maxAge;
        if (age.isNegative || age >= maxAge) {
          return _errorDecision(
            defaultValue,
            failure,
            note: '; the last known result is too old',
          );
        }
      }
      return _decisionFromResolution(
        resolution,
        type,
        defaultValue,
        options,
        isStale: failure != null,
      );
    }

    if (_adapter.missReason == DecisionReason.defaultReason) {
      return Decision(
        value: defaultValue,
        reason: DecisionReason.defaultReason,
      );
    }
    // A cache miss while STALE is not a missing control point — it is an
    // unanswered question. Reporting ControlPointNotFound there would send a caller
    // hunting for a flag that may well exist.
    if (_state == LifecycleState.stale && _hasNothing) {
      return _errorDecision(defaultValue, _lastError);
    }
    if (_state == LifecycleState.stale) {
      return Decision(
        value: defaultValue,
        variant: 'default',
        reason: DecisionReason.stale,
        controlPointMetadata: const <String, Object?>{'fireweave.stale': true},
      );
    }
    return _errorDecision(defaultValue, FireweaveError.controlPointNotFound());
  }

  Decision _decisionFromResolution(
    AdapterResolution resolution,
    FlagType type,
    JsonValue defaultValue,
    EvaluateOptions? options, {
    required bool isStale,
  }) {
    final value = resolution.value;
    if (!matchesExpectedType(value, type)) {
      return _errorDecision(
        defaultValue,
        FireweaveError(ErrorKind.typeMismatch),
      );
    }

    final metadata = <String, Object?>{};
    if (resolution.version != null) {
      metadata['fireweave.controlPointVersion'] = resolution.version;
    }
    // Detailed enrichment (ruling 11): emit both keys, or neither. The gate
    // itself is applied by the adapter that holds the raw "condition index"
    // signal (InMemoryAdapter); this is a pass-through of a pre-gated pair.
    final vendorControlPointId = resolution.vendorControlPointId;
    final reasonCode = resolution.reasonCode;
    if (vendorControlPointId != null && reasonCode != null) {
      metadata['fireweave.vendorControlPointId'] = vendorControlPointId;
      metadata['fireweave.reasonCode'] = reasonCode;
    }
    if (resolution.fromCache) {
      metadata['fireweave.fromCache'] = true;
    }
    if (options?.includePayload == true && resolution.payload != null) {
      final payload = resolution.payload;
      metadata['fireweave.payload'] = payload is String
          ? payload
          : stableJsonString(payload);
    }

    final DecisionReason reason;
    if (isStale) {
      // The result outlived a failed or timed-out re-fetch: whatever reason
      // the backend gave when it was fresh, the claim now is "last good".
      reason = DecisionReason.stale;
    } else if (resolution.enabled == false) {
      reason = DecisionReason.disabled;
    } else if (resolution.reason != null) {
      reason = resolution.reason!;
    } else if (resolution.fromCache) {
      reason = DecisionReason.stale;
    } else {
      reason = DecisionReason.targetingMatch;
    }

    return Decision(
      value: _withDefaultFields(value, defaultValue),
      variant: resolution.variant,
      reason: reason,
      controlPointMetadata: Map<String, Object?>.unmodifiable(metadata),
    );
  }

  // ---------------------------------------------------- target registration

  /// Register a target. Resolves rather than throwing — this runs in
  /// sign-in paths, where a targeting concern must not break authentication
  /// (`spec/modes.md` "registerTarget in local mode").
  Future<RegisterTargetResult> registerTarget(
    String targetingKey, {
    RegisterTargetOptions? options,
  }) async {
    final lifecycleError = _lifecycleError();
    if (lifecycleError != null) {
      return RegisterTargetResult.failure(lifecycleError);
    }
    try {
      return await _adapter.registerTarget(targetingKey, options: options);
    } on Object catch (error) {
      return RegisterTargetResult.failure(
        error is FireweaveError
            ? error
            : FireweaveError(ErrorKind.backendUnavailable),
      );
    }
  }

  /// Extension-call lifecycle gate (kept for `invokeCapability`, even
  /// though v1's supported-capabilities set is empty and never reaches it
  /// today — ruling 17, mirrored from rust/web/swift): READY/STALE pass
  /// (`null`); after shutdown the gate is `AlreadyClosed`; any pre-ready
  /// state degrades with `UnsupportedCapability`.
  FireweaveError? extensionLifecycleGate() {
    switch (_state) {
      case LifecycleState.ready:
      case LifecycleState.stale:
        return null;
      case LifecycleState.shutdown:
        return FireweaveError(ErrorKind.alreadyClosed);
      case LifecycleState.uninitialized:
      case LifecycleState.initializing:
      case LifecycleState.error:
      case LifecycleState.fatal:
        return FireweaveError(ErrorKind.unsupportedCapability);
    }
  }

  /// Test/fixture hook: pin the lifecycle state directly (used by the
  /// conformance runner's `given.providerState` provisioning, and by unit
  /// tests — mirrors rust/swift's `force_state`/`forceState`).
  void forceState(LifecycleState state) {
    _state = state;
  }

  /// Deterministic, idempotent shutdown; never throws.
  Future<void> shutdown() async {
    if (_state == LifecycleState.shutdown) {
      return;
    }
    try {
      await _adapter.shutdown();
    } on Object {
      // never throw from shutdown
    }
    _results = const <String, KnownResult>{};
    _state = LifecycleState.shutdown;
  }

  // ---------------------------------------------------------------- helpers

  /// Why the last prefetch failed; a pinned [LifecycleState.stale] has no error.
  FireweaveError get _lastError =>
      _lastRefreshError ?? FireweaveError(ErrorKind.backendUnavailable);

  FireweaveError? _lifecycleError() {
    switch (_state) {
      case LifecycleState.ready:
      case LifecycleState.stale:
        return null;
      case LifecycleState.shutdown:
        return FireweaveError(ErrorKind.alreadyClosed);
      case LifecycleState.error:
      case LifecycleState.fatal:
        return _initError ?? FireweaveError(ErrorKind.backendUnavailable);
      case LifecycleState.uninitialized:
      case LifecycleState.initializing:
        return FireweaveError(ErrorKind.notReady);
    }
  }

  static Decision _errorDecision(
    JsonValue defaultValue,
    FireweaveError error, {
    String note = '',
  }) {
    final metadata = <String, Object?>{
      controlPointMetadataErrorKindKey: error.kind.wireName,
      if (error.kind == ErrorKind.controlPointNotFound && error.quotaLimited)
        'fireweave.quotaLimited': true,
    };
    return Decision(
      value: defaultValue,
      reason: DecisionReason.error,
      errorCode: error.openFeatureErrorCode,
      errorMessage: '${error.message}$note',
      errorKind: error.kind,
      controlPointMetadata: Map<String, Object?>.unmodifiable(metadata),
    );
  }
}

/// For the start profile. An extension, so that a class that an app wrote with
/// `implements FireweaveRuntime` still compiles.
extension RuntimeResults on FireweaveRuntime {
  /// `refresh()` of [only] these control points, or of all; the results of the
  /// others stay. Returns the control points with a different value.
  Future<Set<String>> load({Set<String>? only}) => _refresh(only);

  /// The merged targeting key that the next prefetch uses.
  String get target => _target;

  /// Calls [listener] after each prefetch, whatever started it, but not after
  /// one whose target changed.
  void onLoad(void Function(LoadOutcome outcome) listener) =>
      _onLoad = listener;

  /// Deletes the stored results, unless they are of the current target.
  void forgetOtherResults() => _resultOptions.records?.keepOnly(_target);
}
