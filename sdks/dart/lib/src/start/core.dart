/// The per-isolate singleton machinery both start profiles share: state,
/// the one client, the read facade, one-time warnings, remote-failure lines
/// and the status snapshot (node: `src/start/state.ts`, web:
/// `src/start/state.ts`).
///
/// Dart statics belong to one isolate, so each profile keeps one
/// [StartCore] per isolate; `Fireweave.start` must run in every isolate
/// that reads. Built only on the package's public API; the core
/// (`initFireweave` and everything in `package:fireweave/fireweave.dart`) is
/// unchanged.
library;

import 'dart:async';
import 'dart:math';

import 'package:fireweave/fireweave.dart';

import 'cache_options.dart';
import 'channel.dart';
import 'control_points.dart';
import 'identity.dart';
import 'names.dart';
import 'policy.dart';
import 'refresh.dart';
import 'transport/owned_transport.dart';

/// Where a start profile is.
///
/// [starting] until the first prefetch settles; then [ready], [stale] (the
/// prefetch lost the boot ceiling, or a re-fetch failed after an earlier
/// success, or the first one failed and there are stored results: the last
/// known results of this target are being served) or [error] (the first one
/// failed with nothing good to serve); [failed] when the configuration was
/// refused or the core could not start; [shutdown] after `fw.shutdown()`.
enum StartState { notStarted, starting, ready, stale, error, failed, shutdown }

/// Why the start profile is not serving decisions, or what went wrong with
/// the last request. [reason] is a fixed code; [variable] names the option or
/// variable at fault. Never a value.
final class StartProblem {
  const StartProblem(this.reason, {this.variable});

  /// `missing-key`, `server-key`, `wrong-key-family`, `insecure-url`,
  /// `invalid-control-points`, `start-failed`, `key-rejected`, `rate-limited`,
  /// `unreachable` or `unexpected-response`.
  final String reason;
  final String? variable;

  @override
  bool operator ==(Object other) =>
      other is StartProblem &&
      other.reason == reason &&
      other.variable == variable;

  @override
  int get hashCode => Object.hash(reason, variable);

  @override
  String toString() => variable == null
      ? 'StartProblem($reason)'
      : 'StartProblem($reason, $variable)';
}

/// What `Fireweave.start` decided and how it went. Never contains the key,
/// so it is safe to log or show on a debug screen.
final class FireweaveStatus {
  const FireweaveStatus({
    required this.state,
    required this.channel,
    required this.sdkVersion,
    this.mode,
    this.modeSource,
    this.host,
    this.endpointSource,
    this.keySource,
    this.environment,
    this.controlPointCount,
    this.problem,
    this.error,
    this.lastErrorKind,
  });

  final StartState state;

  /// `null` until a start resolved one.
  final Mode? mode;

  /// `option`, `key` or `environment`.
  final String? modeSource;

  /// The release channel of this build of the package.
  final SdkChannel channel;
  final String sdkVersion;

  /// fw-server host name only (remote mode): never a path, a query or
  /// userinfo.
  final String? host;

  /// Where the endpoint came from: an option, a variable, or
  /// `SDK channel (…)`.
  final String? endpointSource;

  /// The option or variable the key came from; `none` in local mode.
  final String? keySource;

  /// The environment name, when it chose the mode.
  final String? environment;
  final int? controlPointCount;
  final StartProblem? problem;

  /// Why start failed, when it did. Names sources, never values.
  final String? error;

  /// The kind of the last failed fw-server request (`Authentication`,
  /// `Authorization`, `RateLimited`, `Network`, ...; SP-27), sticky across a
  /// later success (which clears [problem]). `lastErrorKind` in [toJson].
  final ErrorKind? lastErrorKind;

  Map<String, Object?> toJson() => <String, Object?>{
    'state': state.name,
    'mode': mode?.wireName,
    'modeSource': modeSource,
    'channel': channel.name,
    'sdkVersion': sdkVersion,
    'host': host,
    'endpointSource': endpointSource,
    'keySource': keySource,
    'environment': environment,
    'controlPointCount': controlPointCount,
    'problem': problem?.reason,
    'problemVariable': problem?.variable,
    'error': error,
    'lastErrorKind': lastErrorKind?.wireName,
  };

  @override
  String toString() {
    final fields = toJson().entries
        .where((e) => e.value != null)
        .map((e) => '${e.key}: ${e.value}')
        .join(', ');
    return 'FireweaveStatus($fields)';
  }
}

// `print` reaches the Flutter console and a server's stdout on every
// platform, like the core local adapter's default sink.
// ignore: avoid_print
void _defaultLog(String line) => print(line);

StartState _fromLifecycle(LifecycleState state) => switch (state) {
  LifecycleState.uninitialized ||
  LifecycleState.initializing => StartState.starting,
  LifecycleState.ready => StartState.ready,
  LifecycleState.stale => StartState.stale,
  LifecycleState.error || LifecycleState.fatal => StartState.error,
  LifecycleState.shutdown => StartState.shutdown,
};

Decision _errorDecision(JsonValue defaultValue, FireweaveError error) =>
    Decision(
      value: defaultValue,
      reason: DecisionReason.error,
      errorCode: error.openFeatureErrorCode,
      errorMessage: error.message,
      errorKind: error.kind,
      controlPointMetadata: Map<String, Object?>.unmodifiable(<String, Object?>{
        controlPointMetadataErrorKindKey: error.kind.wireName,
      }),
    );

/// The idempotency signature: mode, url, key, allowed hosts, the identity
/// option, and the local values in local mode only (a key-holding remote
/// start ignores them) and [results], the options about results that are set,
/// in remote mode only. Injected objects (log, transport, store) are not
/// part of it: closures and fresh instances compare by identity.
String startSignature(
  ResolvedStart config,
  String? identity, [
  List<String> results = const <String>[],
]) => <String>[
  config.mode.wireName,
  config.url ?? '',
  config.key ?? '',
  (config.allowedHosts ?? const <String>[]).join(','),
  identity ?? '',
  if (config.mode == Mode.local)
    controlPointsSignature(config.controlPoints)
  else
    ...results,
].map((part) => '${part.length}:$part').join('|');

/// One profile's singleton for this isolate.
class StartCore {
  StartCore(this.profile);

  final StartProfile profile;

  StartState state = StartState.notStarted;

  /// Bumped by every start and shutdown, so a late result from an older
  /// attempt is ignored.
  int generation = 0;
  String? signature;
  ResolvedStart? config;
  FireweaveClient? client;
  OwnedTransport? _owned;
  StartProblem? problem;
  FireweaveError? failure;
  ErrorKind? lastErrorKind;

  /// The targeting key the current decisions were prefetched under.
  String? currentKey;

  /// False while the app says that nobody can see it.
  bool isForeground = true;
  KeepFresh? _keepFresh;

  /// The network came back while the first load ran.
  bool _isNetworkBack = false;

  /// Loads of this class that run; they report how they ended.
  int _ownLoads = 0;

  /// Test hook: the random part of each wait.
  double Function() random = Random().nextDouble;
  LogSink log = _defaultLog;
  final Set<String> _warned = <String>{};
  final Set<String> _diagnosed = <String>{};
  Future<void> ready = Future<void>.value();
  Future<void> _chain = Future<void>.value();
  final StreamController<StartState> _changes =
      StreamController<StartState>.broadcast();
  final StreamController<Set<String>> _changedKeys =
      StreamController<Set<String>>.broadcast();

  late final StartControlPoints controlPoints = StartControlPoints(this);

  Stream<StartState> get changes => _changes.stream;

  Stream<Set<String>> get changedKeys => _changedKeys.stream;

  /// Whether a background load that gives a different result is also an event
  /// of [changes]. In the server profile only with a stream: its timer is not a
  /// new option (`spec/result-cache.md` RC-8).
  bool _announcesChanges = false;

  bool get isActive =>
      state == StartState.starting ||
      state == StartState.ready ||
      state == StartState.stale ||
      state == StartState.error;

  void emit(String line) {
    try {
      log(line);
    } on Object {
      // a log sink's bug must not break the SDK
    }
  }

  void warnOnce(String line) {
    if (_warned.add(line)) {
      emit(line);
    }
  }

  void setState(StartState next, {bool always = false}) {
    if (state == next && !always) {
      return;
    }
    state = next;
    _changes.add(next);
  }

  /// The error a read or an identity call reports while there is no client.
  FireweaveError notStartedError() => switch (state) {
    StartState.failed => FireweaveError(ErrorKind.configuration),
    StartState.shutdown => FireweaveError(ErrorKind.alreadyClosed),
    _ => FireweaveError(ErrorKind.notReady),
  };

  /// A configuration fault in a start call. A running client is kept; with
  /// none, the profile becomes [StartState.failed] and reads serve defaults.
  Future<void> fail(StartProblem startProblem, String message) {
    if (isActive) {
      warnOnce('$message Keeping the running configuration.');
      return ready;
    }
    problem = startProblem;
    failure = FireweaveError.configuration(message, initFatal: true);
    config = null;
    signature = null;
    warnOnce('$message FireWeave is not running; reads serve their defaults.');
    setState(StartState.failed);
    ready = Future<void>.value();
    return ready;
  }

  String _localLine(ResolvedStart config) {
    final why = config.modeSource == 'option'
        ? 'Fireweave.start(mode: Mode.local)'
        : "no ${profile.keyVariable}; environment '${config.environment}' "
              'from ${config.environmentSource}';
    final n = config.controlPoints.length;
    return '[fireweave:local] Local mode ($why). Serving $n '
        'control point${n == 1 ? '' : 's'} from your control points; nothing is '
        'sent to fw-server.';
  }

  /// Begin a start for [startConfig]. Resolves when the first prefetch
  /// settles, never rejects; a core failure lands in [failure].
  Future<void> begin(
    ResolvedStart startConfig,
    String startSignature, {
    required Future<String> Function() targetingKey,
    required ResolvedResults results,
    HttpTransport? transport,
    ResultStore? resultStore,
    String? environment,
  }) {
    final gen = ++generation;
    _keepFresh?.close();
    _keepFresh = null;
    config = startConfig;
    signature = startSignature;
    problem = null;
    failure = null;
    client = null;
    currentKey = null;
    _isNetworkBack = false;
    _chain = Future<void>.value();
    for (final warning in startConfig.warnings) {
      warnOnce(warning);
    }
    if (startConfig.mode == Mode.local) {
      emit(_localLine(startConfig));
    }
    if (results.disabled &&
        resultStore != null &&
        startConfig.mode == Mode.remote) {
      ResultRecords.deleteFrom(resultStore);
    }
    setState(StartState.starting);
    ready = _boot(
      gen,
      startConfig,
      targetingKey,
      transport,
      results,
      resultStore == null || results.disabled
          ? null
          : ResultRecords(
              resultStore,
              idOf: (target) => fnv1a64(
                <String?>[
                  startConfig.key,
                  startConfig.url,
                  environment,
                  target,
                ].join('\n'),
              ),
              maxBytes: results.maxBytes,
              onTooLarge: () => warnOnce(
                '[fireweave] The results are larger than cache.maxBytes '
                '(${results.maxBytes}), so they are not stored: a start '
                'without a network gets the defaults.',
              ),
            ),
    );
    return ready;
  }

  Future<void> _boot(
    int gen,
    ResolvedStart startConfig,
    Future<String> Function() targetingKey,
    HttpTransport? transport,
    ResolvedResults results,
    ResultRecords? records,
  ) async {
    OwnedTransport? owned;
    try {
      final key = await targetingKey();
      if (gen != generation) {
        return;
      }
      currentKey = key;
      final context = EvaluationContext(targetingKey: key);
      final FireweaveClient started;
      if (startConfig.mode == Mode.local) {
        started = await initFireweave(
          InitFireweaveOptions.local(
            controlPoints: localSeeds(startConfig.controlPoints),
            log: emit,
            context: context,
          ),
        );
      } else {
        var chosen = transport;
        if (chosen == null) {
          owned = createOwnedTransport();
          chosen = owned;
        }
        started = await initFireweave(
          InitFireweaveOptions.remote(
            apiKey: startConfig.key!,
            apiUrl: startConfig.url!,
            allowedHosts: startConfig.allowedHosts,
            context: context,
            httpTransport: chosen,
            results: ResultOptions(
              maxAge: results.maxAge,
              maxAgeFor: results.maxAgeFor,
              records: records,
              disabled: results.disabled,
            ),
          ),
        );
      }
      if (gen != generation) {
        await started.shutdown();
        owned?.close();
        return;
      }
      client = started;
      _owned = owned;
      observeRuntime(started.runtime);
      setState(_fromLifecycle(started.runtime.state), always: true);
      if (startConfig.mode == Mode.remote) {
        _announcesChanges = profile == StartProfile.client || results.stream;
        final keepFresh = _keepFresh = KeepFresh(
          interval: results.refreshInterval,
          load: (keys) => _loadInBackground(gen, keys),
          settled: () => _chain,
          isVisible: isForeground,
          hasFailed: started.runtime.state != LifecycleState.ready,
          random: random,
          connect: results.stream ? _connector(startConfig, transport) : null,
          onNoStream: _noStream,
        );
        started.runtime.onLoad((outcome) {
          keepFresh.onLoad(outcome);
          if (gen != generation) {
            return;
          }
          if (outcome.changed.isNotEmpty) {
            _changedKeys.add(outcome.changed);
          }
          if (_ownLoads == 0) {
            // A load of the app itself: it moved the timer, which would have
            // reported an outage or its end.
            observeRuntime(started.runtime);
            setState(_fromLifecycle(started.runtime.state));
          }
        });
        if (_isNetworkBack) {
          keepFresh.networkAvailable();
        }
      }
    } on Object catch (error) {
      owned?.close();
      if (gen != generation) {
        return;
      }
      final err = error is FireweaveError
          ? error
          : FireweaveError(ErrorKind.internal);
      failure = err;
      problem = const StartProblem('start-failed');
      warnOnce(
        '[fireweave] start failed: ${err.message}. FireWeave is not running; '
        'reads serve their defaults.',
      );
      setState(StartState.failed);
    }
  }

  // -------------------------------------------------- background loads

  /// How to open the change stream; `null` when a transport of the app cannot.
  Stream<String> Function()? _connector(
    ResolvedStart startConfig,
    HttpTransport? transport,
  ) {
    final Object? streams = transport ?? createDefaultStreamTransport();
    if (streams is! StreamTransport) {
      _noStream('the transport is not a StreamTransport');
      return null;
    }
    return () => streams.open(
      Uri.parse('${startConfig.url}/v1/control-points/stream'),
      headers: <String, String>{
        'Content-Type': 'application/json',
        'Accept': 'text/event-stream',
        'Authorization': 'Bearer ${startConfig.key}',
      },
      body: '{}',
    );
  }

  /// ST-8: one line for the life of the isolate, whatever the reasons are.
  void _noStream(String why) {
    if (_diagnosed.add('no-stream')) {
      emit(
        '[fireweave] No change stream from fw-server ($why). Control points '
        'still work: a change arrives with the next load.',
      );
    }
  }

  /// One background re-fetch: a success swaps the decisions; a failure
  /// keeps the last good ones (the runtime serves them as `STALE`) and is
  /// reported like any other fw-server failure.
  Future<void> _loadInBackground(int gen, Set<String>? keys) async {
    final c = client;
    if (gen != generation || c == null) {
      return;
    }
    var changed = const <String>{};
    _ownLoads += 1;
    try {
      changed = await c.runtime.load(only: keys);
    } on Object {
      // the runtime reports a failed prefetch through its state
    } finally {
      _ownLoads -= 1;
    }
    if (gen != generation) {
      return;
    }
    observeRuntime(c.runtime);
    setState(
      _fromLifecycle(c.runtime.state),
      always: _announcesChanges && changed.isNotEmpty,
    );
  }

  /// The app says if a person can see it.
  void setForeground(bool value) {
    isForeground = value;
    _keepFresh?.setForeground(value);
  }

  /// The app says that the network is back.
  void networkAvailable() {
    _isNetworkBack = state == StartState.starting;
    _keepFresh?.networkAvailable();
  }

  // ------------------------------------------------------- diagnostics

  /// Record the outcome of the runtime's last prefetch.
  void observeRuntime(FireweaveRuntime runtime) {
    switch (runtime.state) {
      case LifecycleState.ready:
        observeSuccess();
      case LifecycleState.error:
      case LifecycleState.fatal:
        observeError(runtime.initializationError);
      case LifecycleState.stale:
        // The last known decisions are still served, but the failure is
        // still reported.
        final error = runtime.lastRefreshError;
        if (error != null) {
          observeError(error, servingLastGood: true);
        }
      case LifecycleState.uninitialized:
      case LifecycleState.initializing:
      case LifecycleState.shutdown:
        break;
    }
  }

  void observeSuccess() {
    const transient = <String>{
      'key-rejected',
      'rate-limited',
      'unreachable',
      'unexpected-response',
    };
    if (transient.contains(problem?.reason)) {
      problem = null;
    }
  }

  /// One line per kind of fw-server failure, once per isolate; every kind
  /// lands in [lastErrorKind]. Lines name the key's source and the host,
  /// never a value. [servingLastGood] when reads keep serving the last known
  /// decisions, where there are some, rather than their defaults.
  void observeError(FireweaveError? error, {bool servingLastGood = false}) {
    final c = config;
    if (error == null || c == null || c.mode != Mode.remote) {
      return;
    }
    lastErrorKind = error.kind;
    final host = c.host ?? 'fw-server';
    final keySource = c.keySource;
    final serve = servingLastGood
        ? 'Reads keep serving the last decisions fetched (reason STALE), or '
              'their defaults where there are none'
        : 'Reads serve their defaults';
    final (String code, String? variable, String group, String line)? entry =
        switch (error.kind) {
          ErrorKind.authentication => (
            'key-rejected',
            keySource,
            'key-rejected-401',
            '[fireweave] fw-server at $host rejected the key from $keySource '
                '(HTTP 401): it is wrong, revoked or from another project. '
                '$serve.',
          ),
          ErrorKind.authorization => (
            'key-rejected',
            keySource,
            'key-rejected-403',
            '[fireweave] fw-server at $host refused the key from $keySource '
                'for this project or environment (HTTP 403). $serve.',
          ),
          ErrorKind.rateLimited => (
            'rate-limited',
            keySource,
            'rate-limited',
            '[fireweave] fw-server at $host rate-limited the key from '
                '$keySource (HTTP 429). $serve until a later request '
                'succeeds.',
          ),
          ErrorKind.network ||
          ErrorKind.timeout ||
          ErrorKind.backendUnavailable => (
            'unreachable',
            c.urlSource,
            'unreachable',
            '[fireweave] Could not reach fw-server at $host (endpoint from '
                '${c.urlSource}): offline, a firewall, or the wrong endpoint. '
                '$serve.',
          ),
          ErrorKind.malformedResponse => (
            'unexpected-response',
            c.urlSource,
            'unexpected-response',
            '[fireweave] fw-server at $host (endpoint from ${c.urlSource}) '
                'did not answer like fw-server: check the endpoint. $serve.',
          ),
          _ => null,
        };
    if (entry == null) {
      return;
    }
    final (code, variable, group, line) = entry;
    problem = StartProblem(code, variable: variable);
    if (_diagnosed.add(group)) {
      emit(line);
    }
  }

  // ------------------------------------------------------ identity calls

  /// Run identity changes one at a time, after start settles, so the last
  /// call wins.
  Future<T> serialized<T>(Future<T> Function() task) {
    final run = _chain.then((_) => ready).then((_) => task());
    _chain = run.then<void>((_) {}, onError: (Object _) {});
    return run;
  }

  /// Register a target through the client's adapter. The runtime gates
  /// registration on its cache state (a failed boot prefetch would refuse a
  /// sign-in without trying); the adapter accepts it once it initialised.
  Future<RegisterTargetResult> register(
    String targetingKey,
    Map<String, Object?>? properties,
    TargetKind kind,
  ) async {
    final c = client;
    if (c == null) {
      return RegisterTargetResult.failure(notStartedError());
    }
    if (targetingKey.trim().isEmpty) {
      return RegisterTargetResult.failure(FireweaveError.targetingKeyMissing());
    }
    try {
      final result = await c.runtime.backendAdapter.registerTarget(
        targetingKey,
        options: RegisterTargetOptions(kind: kind, properties: properties),
      );
      if (result.ok) {
        observeSuccess();
      } else {
        observeError(result.error);
      }
      return result;
    } on Object {
      return RegisterTargetResult.failure(FireweaveError(ErrorKind.internal));
    }
  }

  /// Re-prefetch under [key] when it differs from the current one.
  Future<void> switchTo(String key) async {
    final c = client;
    // The app can have changed the target through the core client.
    if (c == null || key == currentKey && key == c.runtime.target) {
      return;
    }
    currentKey = key;
    _ownLoads += 1;
    try {
      c.setContext(EvaluationContext(targetingKey: key));
      await c.runtime.refresh();
      observeRuntime(c.runtime);
    } on Object {
      // the runtime reports a failed prefetch through its state
    } finally {
      _ownLoads -= 1;
    }
    setState(_fromLifecycle(c.runtime.state), always: true);
  }

  // ----------------------------------------------------------- reads

  /// Profile hook: notes on a per-call context. Returns an error to serve
  /// the default with, or `null` to read the cache.
  FireweaveError? checkContext(EvaluationContext? context) => null;

  T read<T>(
    String key,
    FlagType type,
    JsonValue defaultValue,
    EvaluationContext? context,
    T Function(FireweaveError error) fallback,
    T Function(ControlPointsNamespace controlPoints) run,
  ) {
    try {
      final c = client;
      if (c == null) {
        if (validateControlPointKey(key) case Invalid(:final error)) {
          return fallback(error);
        }
        if (validateDefaultValue(type, defaultValue) case Invalid(
          :final error,
        )) {
          return fallback(error);
        }
        if (state == StartState.notStarted) {
          warnOnce(
            '[fireweave] A control point was read before Fireweave.start() '
            'in this isolate. Call `await Fireweave.start()` first (before '
            'runApp or serve, and in every isolate that reads); reads serve '
            'their defaults until then.',
          );
        }
        return fallback(notStartedError());
      }
      final c0 = config;
      if (c0 != null &&
          c0.mode == Mode.local &&
          !c0.controlPoints.containsKey(key) &&
          validateControlPointKey(key).isValid) {
        warnOnce(
          "[fireweave:local] '$key' is not in your control points ($controlPointsFile), so "
          'it gets its default. Add it there to try it locally.',
        );
      }
      final refused = checkContext(context);
      if (refused != null) {
        return fallback(refused);
      }
      return run(c.controlPoints);
    } on Object {
      return fallback(FireweaveError(ErrorKind.internal));
    }
  }

  // ------------------------------------------------------- status/close

  FireweaveStatus status() {
    final c = config;
    return FireweaveStatus(
      state: state,
      channel: c?.channel ?? sdkChannel,
      sdkVersion: c?.sdkVersion ?? sdkVersion,
      mode: c?.mode,
      modeSource: c?.modeSource,
      host: c?.host,
      endpointSource: c?.urlSource,
      keySource: c?.keySource,
      environment: c?.environment,
      controlPointCount: c?.controlPoints.length,
      problem: problem,
      error: failure?.message,
      lastErrorKind: lastErrorKind,
    );
  }

  /// Flush and close. A later start begins fresh.
  Future<void> shutdown() async {
    _keepFresh?.close();
    await ready;
    _keepFresh?.close();
    _keepFresh = null;
    final c = client;
    final owned = _owned;
    generation += 1;
    client = null;
    _owned = null;
    signature = null;
    ready = Future<void>.value();
    setState(StartState.shutdown);
    if (c != null) {
      await c.shutdown();
    }
    owned?.close();
  }

  /// Forget everything, for tests: the next start begins fresh, warnings are
  /// logged again and the log sink is the default.
  Future<void> resetForTests() async {
    generation += 1;
    _keepFresh?.close();
    _keepFresh = null;
    isForeground = true;
    random = Random().nextDouble;
    final c = client;
    final owned = _owned;
    state = StartState.notStarted;
    signature = null;
    config = null;
    client = null;
    _owned = null;
    problem = null;
    failure = null;
    lastErrorKind = null;
    currentKey = null;
    log = _defaultLog;
    _warned.clear();
    _diagnosed.clear();
    ready = Future<void>.value();
    _chain = Future<void>.value();
    if (c != null) {
      await c.shutdown();
    }
    owned?.close();
  }
}

/// `fw.controlPoints`: the core's nine read methods with the core's
/// signatures, over whichever client this isolate's start produced. Never
/// throws: before start, after a failed start and after shutdown each read
/// returns the caller's default (an `ERROR` decision for the `*Details`
/// forms and `evaluate`).
final class StartControlPoints implements ControlPointsNamespace {
  StartControlPoints(this._core);

  final StartCore _core;

  @override
  Decision evaluate(
    String key,
    FlagType type,
    JsonValue defaultValue, {
    EvaluationContext? context,
    EvaluateOptions? options,
  }) => _core.read(
    key,
    type,
    defaultValue,
    context,
    (e) => _errorDecision(defaultValue, e),
    (cp) => cp.evaluate(
      key,
      type,
      defaultValue,
      context: context,
      options: options,
    ),
  );

  @override
  bool getBooleanValue(
    String key,
    bool defaultValue, {
    EvaluationContext? context,
  }) => _core.read(
    key,
    FlagType.boolean,
    defaultValue,
    context,
    (_) => defaultValue,
    (cp) => cp.getBooleanValue(key, defaultValue, context: context),
  );

  @override
  String getStringValue(
    String key,
    String defaultValue, {
    EvaluationContext? context,
  }) => _core.read(
    key,
    FlagType.string,
    defaultValue,
    context,
    (_) => defaultValue,
    (cp) => cp.getStringValue(key, defaultValue, context: context),
  );

  @override
  num getNumberValue(
    String key,
    num defaultValue, {
    EvaluationContext? context,
  }) => _core.read(
    key,
    FlagType.number,
    defaultValue,
    context,
    (_) => defaultValue,
    (cp) => cp.getNumberValue(key, defaultValue, context: context),
  );

  @override
  JsonValue getObjectValue(
    String key,
    JsonValue defaultValue, {
    EvaluationContext? context,
  }) => _core.read(
    key,
    FlagType.object,
    defaultValue,
    context,
    (_) => defaultValue,
    (cp) => cp.getObjectValue(key, defaultValue, context: context),
  );

  @override
  Decision getBooleanDetails(
    String key,
    bool defaultValue, {
    EvaluationContext? context,
  }) => _core.read(
    key,
    FlagType.boolean,
    defaultValue,
    context,
    (e) => _errorDecision(defaultValue, e),
    (cp) => cp.getBooleanDetails(key, defaultValue, context: context),
  );

  @override
  Decision getStringDetails(
    String key,
    String defaultValue, {
    EvaluationContext? context,
  }) => _core.read(
    key,
    FlagType.string,
    defaultValue,
    context,
    (e) => _errorDecision(defaultValue, e),
    (cp) => cp.getStringDetails(key, defaultValue, context: context),
  );

  @override
  Decision getNumberDetails(
    String key,
    num defaultValue, {
    EvaluationContext? context,
  }) => _core.read(
    key,
    FlagType.number,
    defaultValue,
    context,
    (e) => _errorDecision(defaultValue, e),
    (cp) => cp.getNumberDetails(key, defaultValue, context: context),
  );

  @override
  Decision getObjectDetails(
    String key,
    JsonValue defaultValue, {
    EvaluationContext? context,
  }) => _core.read(
    key,
    FlagType.object,
    defaultValue,
    context,
    (e) => _errorDecision(defaultValue, e),
    (cp) => cp.getObjectDetails(key, defaultValue, context: context),
  );
}
