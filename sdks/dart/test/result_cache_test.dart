import 'dart:async';
import 'dart:math';

import 'package:fireweave/client.dart';
import 'package:fireweave/fireweave.dart';
import 'package:test/test.dart';

import 'support/fake_fw_server.dart';
import 'support/start_doubles.dart';

/// Results of the client profile (`spec/result-cache.md` section 7), for what
/// `contracts/cache/` cannot say.
const String key = 'fw_public_s3cr3t';
const Duration minute = Duration(minutes: 1);
const Duration day = Duration(days: 1);
const Map<String, Object?> offline = <String, Object?>{'networkError': true};
Map<String, Object?> serving(Map<String, Object?> decisions) =>
    <String, Object?>{'decisions': decisions};

/// The store of an app, with the faults that one can have.
class FakeStore implements ResultStore {
  String? text;
  Object? error;

  /// Each write, or each call, waits for it.
  Future<void>? writeGate;
  Future<void>? gate;
  Future<void>? readGate;
  int writes = 0;

  Future<void> _enter() async {
    await gate;
    if (error case final Object e) {
      throw e;
    }
  }

  @override
  Future<String?> read() async {
    await readGate;
    await _enter();
    return text;
  }

  @override
  Future<void> write(String results) async {
    writes += 1;
    await writeGate;
    await _enter();
    text = results;
  }

  @override
  Future<void> delete() async {
    await _enter();
    text = null;
  }
}

/// Answers each prefetch when the test says so.
class ManualAdapter implements ControlPointsBackendAdapter {
  final List<Completer<PrefetchResult>> prefetches =
      <Completer<PrefetchResult>>[];
  final List<PrefetchOptions?> asked = <PrefetchOptions?>[];

  void answer(int index, Map<String, Object?> values) =>
      prefetches[index].complete(<String, AdapterResolution>{
        for (final entry in values.entries)
          entry.key: AdapterResolution(value: entry.value),
      });

  void fail(int index) =>
      prefetches[index].completeError(FireweaveError(ErrorKind.network));

  @override
  DecisionReason? get missReason => null;

  @override
  Future<void> initialize() async {}

  @override
  Future<PrefetchResult> prefetch(
    EvaluationContext context, {
    PrefetchOptions? options,
  }) {
    asked.add(options);
    prefetches.add(Completer<PrefetchResult>());
    return prefetches.last.future;
  }

  @override
  Future<RegisterTargetResult> registerTarget(
    String targetingKey, {
    RegisterTargetOptions? options,
  }) async => const RegisterTargetResult.success();

  @override
  Future<void> shutdown() async {}
}

void main() {
  late FakeFwServer server;
  late LogCapture log;
  late FakeStore store;

  setUp(() async {
    await Fireweave.debugResetForTests();
    server = FakeFwServer()..answer = serving({'a': true, 'b': 'x'});
    log = LogCapture();
    store = FakeStore();
  });

  tearDown(Fireweave.debugResetForTests);

  Future<void> begin({
    Duration? refreshInterval,
    FireweaveCacheOptions? cache,
    bool isStored = false,
    String appKey = key,
    String? url,
    String? environment,
    String deviceId = 'device',
  }) => Fireweave.start(
    key: appKey,
    url: url,
    environment: environment,
    deviceId: deviceId,
    transport: server,
    log: log.call,
    refreshInterval: refreshInterval,
    cache: cache,
    resultStore: isStored ? store : null,
  );

  /// The app starts again on the same device.
  Future<void> restart({bool isStored = true}) async {
    await Fireweave.debugResetForTests();
    await begin(isStored: isStored);
  }

  Future<void> refresh() => fw.client!.runtime.refresh();

  List<Object?> read([String name = 'a', Object? fallback = false]) {
    final d = fw.controlPoints.evaluate(
      name,
      fallback is String ? FlagType.string : FlagType.boolean,
      fallback,
    );
    return <Object?>[
      d.value,
      d.reason.wireName,
      if (d.errorKind != null) d.errorKind!.wireName,
    ];
  }

  void timed(String name, Future<void> Function(FakeClock clock) body) =>
      test(name, () => FakeClock.run(body));

  group('loads', () {
    timed('an app that nobody sees loads nothing; back again it loads one '
        'time, and the timer goes on', (clock) async {
      await begin(refreshInterval: minute);
      fw.setForeground(false);
      await clock.advance(minute * 30);
      expect(server.calls, 1);
      fw.setForeground(true);
      await clock.settle();
      expect(server.calls, 2);
      await clock.advance(minute);
      expect(server.calls, 3);
    });

    timed('a short time away is no load; a clock that went back is one', (
      clock,
    ) async {
      await begin(refreshInterval: minute);
      await clock.advance(const Duration(seconds: 20));
      fw.setForeground(false);
      await clock.advance(const Duration(seconds: 5));
      fw.setForeground(true);
      await clock.advance(const Duration(seconds: 34));
      expect(server.calls, 1);
      await clock.advance(const Duration(seconds: 1));
      expect(server.calls, 2);
      fw.setForeground(false);
      clock.now -= day.inMilliseconds;
      fw.setForeground(true);
      await clock.settle();
      expect(server.calls, 3);
    });

    timed('networkAvailable() loads at once after a failed load, without an '
        'option too, and does nothing after a good one', (clock) async {
      fw.networkAvailable();
      await begin();
      fw.networkAvailable();
      await clock.settle();
      expect(server.calls, 1);
      server.answer = offline;
      await refresh();
      expect(read(), [true, 'STALE']);
      server.answer = serving({'a': true});
      fw.networkAvailable();
      await clock.settle();
      expect(server.calls, 3);
      expect(read(), [true, 'TARGETING_MATCH']);
      expect(fw.status.problem, isNull);
    });

    timed('the network comes back while a load runs that then fails', (
      clock,
    ) async {
      for (final isFirst in [true, false]) {
        await Fireweave.debugResetForTests();
        final gate = Completer<void>();
        server
          ..answer = isFirst ? offline : serving({'a': true})
          ..gate = isFirst ? gate.future : null;
        final starting = begin(refreshInterval: day);
        await clock.settle();
        if (!isFirst) {
          await starting;
          server
            ..answer = offline
            ..gate = gate.future;
          await clock.advance(day);
        }
        final before = server.calls;
        fw.networkAvailable();
        await clock.settle();
        server
          ..answer = serving({'a': true})
          ..gate = null;
        gate.complete();
        await starting;
        await clock.settle();
        expect(server.calls, before + 1);
        expect(read(), [true, 'TARGETING_MATCH']);
      }
    });

    timed('the network comes back while nobody sees the app: one load when it '
        'is back', (clock) async {
      for (final interval in <Duration?>[null, day]) {
        await Fireweave.debugResetForTests();
        server.answer = offline;
        await begin(refreshInterval: interval);
        final before = server.calls;
        fw.setForeground(false);
        fw.networkAvailable();
        await clock.advance(minute);
        expect(server.calls, before);
        fw.setForeground(true);
        await clock.settle();
        expect(server.calls, before + 1);
        fw.setForeground(false);
        fw.setForeground(true);
        await clock.settle();
        expect(server.calls, before + 1);
      }
    });

    timed('an app that starts in the background has no timer until a person '
        'sees it', (clock) async {
      fw.setForeground(false);
      await begin(refreshInterval: minute);
      expect(clock.pending, 0);
      await clock.advance(minute * 10);
      expect(server.calls, 1);
      fw.setForeground(true);
      await clock.settle();
      expect(server.calls, 2);
    });

    timed('without an option there is no timer and no load', (clock) async {
      await begin();
      expect(clock.pending, 0);
      fw.setForeground(false);
      await clock.advance(day);
      fw.setForeground(true);
      await clock.advance(day);
      expect(server.calls, 1);
    });

    timed('shutdown ends the timer', (clock) async {
      await begin(refreshInterval: minute);
      await fw.shutdown();
      expect(clock.pending, 0);
      fw.setForeground(false);
      fw.setForeground(true);
      fw.networkAvailable();
      await clock.advance(day);
      expect(server.calls, 1);
    });

    timed('one load at a time, and reset() does not wait for it', (
      clock,
    ) async {
      await begin(refreshInterval: minute);
      await fw.identify('alice');
      expect(server.calls, 2);
      final gate = Completer<void>();
      server.gate = gate.future;
      await clock.advance(minute);
      expect(server.calls, 3);
      for (var n = 0; n < 5; n += 1) {
        fw.setForeground(false);
        clock.now += minute.inMilliseconds;
        fw.setForeground(true);
        await clock.settle();
      }
      expect(server.calls, 3);
      server
        ..gate = null
        ..answer = serving({'a': false});
      await fw.reset();
      expect(server.targets.last, 'device');
      expect(read(), [false, 'TARGETING_MATCH']);
      gate.complete();
      await clock.settle();
      expect(read(), [false, 'TARGETING_MATCH'], reason: "alice's answer");
      expect(server.calls, 5, reason: 'one load for all five returns');
    });

    timed('the timer goes on after a load whose target changed', (clock) async {
      await begin(refreshInterval: minute);
      final gate = Completer<void>();
      server.gate = gate.future;
      await clock.advance(minute);
      fw.client!.setContext(EvaluationContext(targetingKey: 'bob'));
      gate.complete();
      server.gate = null;
      await clock.advance(minute);
      expect(server.targets.last, 'bob');
    });
  });

  group('results belong to one target', () {
    const gone = <Object?>[false, 'ERROR', 'Network'];

    timed('a sign-in or a sign-out that fails gives the default with the '
        'error, never the results of the person before', (clock) async {
      await begin();
      for (final change in <Future<void> Function()>[
        () => fw.identify('alice'),
        () => fw.identify('bob'),
        () => fw.reset(),
        () => fw.reset(rotateDeviceId: true),
      ]) {
        server.answer = serving({'a': true});
        await refresh();
        expect(read(), [true, 'TARGETING_MATCH']);
        server.answer = offline;
        await change();
        expect(read(), gone);
        expect(fw.status.state, StartState.stale);
        await refresh();
        expect(read(), gone, reason: 'after the next failure too');
      }
      server.answer = serving({'a': true});
      await refresh();
      server.answer = offline;
      await refresh();
      expect(read(), [true, 'STALE']);
      expect(read('missing'), [false, 'STALE'], reason: 'as in 3.1');
    });

    timed(
      'a sign-in through the core client counts for reset() and identify()',
      (clock) async {
        await begin(isStored: true);
        await fw.client!.identify('bob');
        await clock.settle();
        server.answer = serving({'a': false});
        await fw.reset();
        await clock.settle();
        expect(server.targets.last, 'device');
        expect(read(), [false, 'TARGETING_MATCH']);
        final calls = server.calls;
        await fw.reset();
        expect(server.calls, calls, reason: 'nobody is signed in');

        server.answer = serving({'a': true});
        await fw.client!.identify('bob');
        await clock.settle();
        expect(store.text, isNotNull);
        server.answer = offline;
        await fw.reset();
        await clock.settle();
        expect(read(), gone);
        expect(store.text, isNull);

        await fw.identify('alice');
        await fw.client!.identify('bob');
        await fw.identify('alice');
        expect(server.targets.last, 'alice');
      },
    );

    timed('the sign-in after a failed one is registered and loaded', (
      clock,
    ) async {
      await begin();
      final client = fw.client!;
      server.answer = offline;
      await client.identify('bob');
      server.answer = serving({'a': true});
      server.paths.clear();
      expect((await client.identify('carol')).ok, isTrue);
      expect(server.paths, [
        '/v1/targets/register',
        '/v1/control-points/evaluate',
      ]);
      expect(server.targets.last, 'carol');
      expect(read(), [true, 'TARGETING_MATCH']);
    });

    timed('a transport that never answers: the time limit is a failed load', (
      clock,
    ) async {
      await begin();
      await fw.identify('alice');
      final gate = Completer<void>();
      server
        ..answer = serving({'a': true})
        ..gate = gate.future;
      final bob = fw.identify('bob');
      await clock.advance(const Duration(seconds: 5));
      await bob;
      expect(read(), [false, 'ERROR', 'Timeout']);
      expect(fw.status.lastErrorKind, ErrorKind.timeout);
      expect(fw.status.problem?.reason, 'unreachable');
      gate.complete();
      await clock.settle();
      expect(read(), [false, 'ERROR', 'Timeout'], reason: 'a late answer');
      expect(clock.pending, 0);
    });

    test('the last target wins when two loads run at the same time', () async {
      final adapter = ManualAdapter();
      final runtime = FireweaveRuntime(adapter);
      String who() =>
          runtime.evaluate('who', FlagType.string, '').value! as String;
      Future<void> change(String target) {
        runtime.setClientContext(EvaluationContext(targetingKey: target));
        return runtime.refresh();
      }

      final one = change('one');
      final two = change('two');
      adapter.answer(1, {'who': 'two'});
      await two;
      adapter.answer(0, {'who': 'one'});
      await one;
      expect(who(), 'two');

      // Alice, signed out, alice: the first load does not count.
      final alice = change('alice');
      final device = change('device');
      final again = change('alice');
      adapter.fail(4);
      await again;
      adapter.answer(2, {'who': 'alice before the sign-out'});
      adapter.answer(3, {'who': 'device'});
      await Future.wait([alice, device]);
      expect(who(), '');
      expect(runtime.state, LifecycleState.stale);
    });

    test('a load for another target that fails gives nothing while the store '
        'does not answer', () async {
      final adapter = ManualAdapter();
      final gate = Completer<void>();
      final runtime = FireweaveRuntime(
        adapter,
        config: RuntimeConfig(
          globalContext: EvaluationContext(targetingKey: 'alice'),
          results: ResultOptions(
            records: ResultRecords(
              FakeStore()..gate = gate.future,
              idOf: (target) => target,
              maxBytes: 1000,
              onTooLarge: () {},
            ),
          ),
        ),
      );
      final first = runtime.refresh();
      adapter.answer(0, {'a': true});
      await first;
      runtime.setClientContext(EvaluationContext(targetingKey: 'bob'));
      final second = runtime.refresh();
      adapter.fail(1);
      await pumpEventQueue();
      expect(runtime.evaluate('a', FlagType.boolean, false).value, isFalse);
      gate.complete();
      await second;
      expect(runtime.evaluate('a', FlagType.boolean, false).value, isFalse);
    });

    test('cache.disabled: an answer for some keys does not come back after a '
        'later load failed', () async {
      final adapter = ManualAdapter();
      final runtime = FireweaveRuntime(
        adapter,
        config: RuntimeConfig(
          globalContext: EvaluationContext(targetingKey: 'u'),
          results: const ResultOptions(disabled: true),
        ),
      );
      Object? a() => runtime.evaluate('a', FlagType.boolean, false).value;
      final first = runtime.refresh();
      adapter.answer(0, {'a': true, 'b': true});
      await first;
      expect(a(), isTrue);
      final some = runtime.load(only: {'a'});
      final all = runtime.refresh();
      adapter.fail(2);
      await all;
      expect(a(), isFalse);
      adapter.answer(1, {'a': true});
      await some;
      expect(a(), isFalse);
      final last = runtime.refresh();
      adapter.answer(3, {'a': true});
      await last;
      expect(a(), isTrue);
    });

    test('an earlier load that answers while the store is read wins over the '
        'store', () async {
      final adapter = ManualAdapter();
      final fake = FakeStore();
      ResultRecords records() => ResultRecords(
        fake,
        idOf: (target) => target,
        maxBytes: 1000,
        onTooLarge: () {},
      );
      FireweaveRuntime create() => FireweaveRuntime(
        adapter,
        config: RuntimeConfig(
          globalContext: EvaluationContext(targetingKey: 'u'),
          results: ResultOptions(records: records()),
        ),
      );
      final before = create();
      unawaited(before.refresh());
      adapter.answer(0, {'a': 'stored'});
      await pumpEventQueue();
      final gate = Completer<void>();
      fake.gate = gate.future;
      final runtime = create();
      final one = runtime.refresh();
      final two = runtime.refresh();
      adapter.fail(2);
      await pumpEventQueue();
      adapter.answer(1, {'a': 'new'});
      await one;
      gate.complete();
      await two;
      final decision = runtime.evaluate('a', FlagType.string, '');
      expect(decision.value, 'new');
      expect(decision.reason, DecisionReason.stale);
    });

    test(
      'random sessions of two persons, with late answers, outages, '
      'restarts and a slow store',
      testOn: 'vm',
      () {
        return FakeClock.run((clock) async {
          for (var seed = 1; seed <= 150; seed += 1) {
            final random = Random(seed);
            Duration upTo(int ms) => Duration(milliseconds: random.nextInt(ms));
            await Fireweave.debugResetForTests();
            final slowStore = _SlowStore(upTo);
            var isDown = false;
            final transport = _WhoTransport(() => isDown, upTo);
            Future<void> start() => Fireweave.start(
              key: key,
              deviceId: 'device',
              transport: transport,
              log: (_) {},
              refreshInterval: minute,
              resultStore: slowStore,
            );
            final starting = start();
            await clock.advance(const Duration(seconds: 20));
            await starting;
            var target = 'device';
            final done = <String>[];
            for (var step = 0; step < 15; step += 1) {
              final op = random.nextInt(8);
              done.add('$op');
              if (op < 3) {
                target = op == 0 ? 'alice' : 'bob';
                unawaited(fw.identify(target));
              } else if (op == 3) {
                target = 'device';
                unawaited(fw.reset());
              } else if (op == 4) {
                isDown = !isDown;
                fw.networkAvailable();
              } else if (op == 5) {
                fw.setForeground(false);
                await clock.advance(upTo(90000));
                fw.setForeground(true);
              } else if (op == 6) {
                unawaited(fw.client?.runtime.refresh());
              } else {
                await clock.advance(const Duration(seconds: 40));
                final stopped = fw.shutdown();
                await clock.advance(const Duration(seconds: 1));
                await stopped;
                final again = start();
                await clock.advance(const Duration(seconds: 20));
                await again;
                target = 'device';
              }
              if (random.nextBool()) {
                await clock.advance(upTo(3000));
                continue;
              }
              await clock.advance(const Duration(seconds: 40));
              final who = fw.controlPoints.getStringValue('who', '-');
              expect(
                who,
                anyOf(target, '-'),
                reason: 'seed $seed: ${done.join(' ')}',
              );
              if (fw.status.state == StartState.ready) {
                expect(who, target);
              }
              final record = slowStore.text;
              if (record != null && target != 'device') {
                expect(
                  record,
                  contains(target),
                  reason: 'seed $seed: the store',
                );
              }
            }
            await clock.advance(minute);
          }
        });
      },
    );
  });

  group('failed loads', () {
    timed('a direct refresh() of the core client reports its failure, and the '
        'end of it', (clock) async {
      final states = <StartState>[];
      await begin();
      final subscription = fw.changes.listen(states.add);
      await clock.settle();
      states.clear();
      server.answer = offline;
      await refresh();
      await refresh();
      await clock.settle();
      expect(states, [StartState.stale]);
      expect(fw.status.lastErrorKind, ErrorKind.network);
      expect(log.containing('Could not reach'), hasLength(1));
      server.answer = serving({'a': true});
      await refresh();
      await refresh();
      await clock.settle();
      expect(states, [StartState.stale, StartState.ready]);
      expect(fw.status.problem, isNull);
      server.answer = offline;
      states.clear();
      await fw.identify('alice');
      await clock.settle();
      expect(states, [StartState.stale], reason: 'one event');
      await subscription.cancel();
    });

    timed('an answer that says nothing about a control point keeps its last '
        'known result', (clock) async {
      for (final answer in <Map<String, Object?>>[
        {'body': <String, Object?>{}},
        {
          'decisions': <String, Object?>{'b': 'y'},
          'quotaLimited': true,
        },
      ]) {
        server.answer = serving({'a': true, 'b': 'x'});
        await Fireweave.debugResetForTests();
        await begin();
        server.answer = answer;
        await refresh();
        expect(read(), [true, 'STALE']);
        expect(fw.status.state, StartState.ready);
        await clock.advance(day);
        expect(read(), [false, 'ERROR', 'ControlPointNotFound']);
        server.answer = serving({'b': 'z'});
        await refresh();
        expect(read(), [false, 'ERROR', 'ControlPointNotFound']);
        expect(read('b', ''), ['z', 'TARGETING_MATCH']);
      }
      server.answer = {'body': <String, Object?>{}};
      await Fireweave.debugResetForTests();
      await begin();
      expect(fw.status.state, StartState.ready, reason: 'as in 3.1');
      expect(read(), [false, 'ERROR', 'ControlPointNotFound']);
    });

    timed('maxAgeFor of one control point; the message says why', (
      clock,
    ) async {
      await begin(cache: const FireweaveCacheOptions(maxAgeFor: {'a': minute}));
      server.answer = offline;
      await refresh();
      await clock.advance(minute - const Duration(milliseconds: 1));
      expect(read(), [true, 'STALE']);
      await clock.advance(const Duration(milliseconds: 1));
      expect(read(), [false, 'ERROR', 'Network']);
      expect(
        fw.controlPoints.getBooleanDetails('a', false).errorMessage,
        'network error; the last known result is too old',
      );
      expect(read('b', ''), ['x', 'STALE']);
    });

    timed('an age below zero is too old', (clock) async {
      await begin();
      server.answer = offline;
      await refresh();
      clock.now -= 1;
      expect(read(), [false, 'ERROR', 'Network']);
    });

    test('the status is in the error of the adapter', () async {
      final adapter = FireweaveRemoteAdapter(
        const RemoteAdapterConfig(apiUrl: 'http://localhost:1', apiKey: key),
        transport: server,
      );
      await adapter.initialize();
      server.answer = {'status': 400};
      await expectLater(
        adapter.prefetch(EvaluationContext(targetingKey: 'u')),
        throwsA(
          isA<FireweaveStatusError>()
              .having((e) => e.kind, 'kind', ErrorKind.backendUnavailable)
              .having((e) => e.statusCode, 'statusCode', 400),
        ),
      );
    });

    test('an answer never replaces or removes a result of a later load, and '
        'does not bring back what it removed', () async {
      final adapter = ManualAdapter();
      final runtime = FireweaveRuntime(
        adapter,
        config: RuntimeConfig(
          globalContext: EvaluationContext(targetingKey: 'u'),
        ),
      );
      String text(String name) {
        final d = runtime.evaluate(name, FlagType.number, 0);
        return '${d.value} ${d.reason.wireName}';
      }

      const fresh = 'TARGETING_MATCH';
      Future<void> end() => pumpEventQueue();
      unawaited(runtime.refresh());
      adapter.answer(0, {'a': 1, 'b': 1, 'c': 1});
      await end();
      unawaited(runtime.refresh());
      unawaited(runtime.load(only: {'a', 'c'}));
      expect(adapter.asked.last?.controlPointKeys, ['a', 'c']);
      adapter.answer(2, {'a': 3});
      await end();
      adapter.answer(1, {'a': 2, 'b': 2, 'c': 2});
      await end();
      expect(
        [text('a'), text('b'), text('c')],
        ['3 $fresh', '2 $fresh', '0 ERROR'],
      );

      unawaited(runtime.load(only: {'a'}));
      unawaited(runtime.refresh());
      unawaited(runtime.refresh());
      adapter.answer(5, {'a': 6});
      await end();
      adapter.answer(3, {'a': 4});
      adapter.fail(4);
      await end();
      expect([text('a'), text('b')], ['6 $fresh', '0 ERROR']);
      expect(runtime.state, LifecycleState.ready);

      unawaited(runtime.refresh());
      unawaited(runtime.refresh());
      adapter.answer(7, {'a': 6});
      await end();
      adapter.answer(6, {'a': 5, 'b': 5});
      await end();
      expect([text('a'), text('b')], ['6 $fresh', '0 ERROR']);

      // After a failure all results are old: a load of one asks for all, and
      // an older load of one does not make the others new.
      unawaited(runtime.load(only: {'a'}));
      unawaited(runtime.refresh());
      adapter.fail(9);
      await end();
      adapter.answer(8, {'a': 7});
      await end();
      expect(text('a'), '7 STALE');
      unawaited(runtime.load(only: {'a'}));
      expect(adapter.asked.last, isNull);

      adapter.answer(10, {'a': 8});
      await end();
      expect(runtime.state, LifecycleState.ready);
      runtime.setClientContext(EvaluationContext(targetingKey: 'other'));
      unawaited(runtime.load(only: {'a'}));
      expect(adapter.asked.last, isNull, reason: 'nothing is known yet');
    });
  });

  group('stored results', () {
    timed('a start without a network gives them, until maxAge', (clock) async {
      await begin(isStored: true);
      await clock.advance(day - minute);
      final gate = Completer<void>();
      server
        ..answer = offline
        ..gate = gate.future;
      await Fireweave.debugResetForTests();
      final starting = begin(isStored: true);
      await clock.settle();
      expect(read(), [false, 'ERROR', 'NotReady'], reason: 'as in 3.1');
      gate.complete();
      await starting;
      expect(fw.status.state, StartState.stale);
      expect(read(), [true, 'STALE']);
      await clock.advance(minute);
      expect(read(), [false, 'ERROR', 'Network']);
      server.answer = serving({'a': false});
      await refresh();
      expect(read(), [false, 'TARGETING_MATCH']);
    });

    timed('without a store a restart has no results', (clock) async {
      await begin();
      server.answer = offline;
      await restart(isStored: false);
      expect(fw.status.state, StartState.error);
      expect(read(), [false, 'ERROR', 'Network']);
    });

    timed('an answer without decisions at the first load gives them too', (
      clock,
    ) async {
      await begin(isStored: true);
      server.answer = {'body': <String, Object?>{}};
      await restart();
      expect(read(), [true, 'STALE']);
    });

    timed('a person who comes back without a network gets their own; another '
        'person gets the default and deletes them', (clock) async {
      await begin(isStored: true);
      await fw.identify('alice');
      await clock.settle();
      server.answer = offline;
      await restart();
      expect(read(), [false, 'ERROR', 'Network'], reason: 'not signed in yet');
      await fw.identify('alice');
      expect(read(), [true, 'STALE']);
      await fw.identify('bob');
      await clock.settle();
      expect(read(), [false, 'ERROR', 'Network']);
      expect(store.text, isNull);
    });

    timed('reset() deletes the record at once, also when the person did not '
        'sign in again after a restart', (clock) async {
      await begin(isStored: true);
      await fw.identify('alice');
      await clock.settle();
      expect(store.text, isNotNull);
      server.answer = offline;
      await restart();
      await fw.reset();
      await clock.settle();
      expect(store.text, isNull);

      server.answer = serving({'a': true});
      await fw.identify('alice');
      await clock.settle();
      expect(store.text, isNotNull);
      final gate = Completer<void>();
      server.gate = gate.future;
      final reset = fw.reset();
      await clock.settle();
      expect(store.text, isNull, reason: 'before its load ends');
      gate.complete();
      await reset;
    });

    timed('a slow write does not bring a record back after a sign-out, also '
        'not after a restart', (clock) async {
      for (final isRestarted in [false, true]) {
        await Fireweave.debugResetForTests();
        final gate = Completer<void>();
        store = FakeStore();
        server.answer = serving({'a': true});
        await begin(isStored: true);
        await clock.settle();
        store.writeGate = gate.future;
        await fw.identify('alice');
        await clock.settle();
        await refresh();
        server.answer = offline;
        if (isRestarted) {
          final again = restart();
          await clock.advance(const Duration(seconds: 2));
          await again;
          final alice = fw.identify('alice');
          await clock.advance(const Duration(seconds: 2));
          await alice;
        }
        final reset = fw.reset();
        await clock.advance(const Duration(seconds: 2));
        await reset;
        gate.complete();
        await clock.settle();
        if (!isRestarted) {
          expect(store.writes, 2, reason: 'the write that waited is dropped');
        }
        expect(store.text, isNull);
      }
    });

    timed('a restart waits for the last write of the run before', (
      clock,
    ) async {
      final gate = Completer<void>();
      store.writeGate = gate.future;
      await begin(isStored: true);
      server.answer = offline;
      final again = restart();
      await clock.settle();
      gate.complete();
      await again;
      expect(read(), [true, 'STALE']);
    });

    timed('a store that does not answer a read still deletes', (clock) async {
      await begin(isStored: true);
      await fw.identify('alice');
      await clock.settle();
      expect(store.text, isNotNull);
      store.readGate = Completer<void>().future;
      server.gate = Completer<void>().future;
      unawaited(fw.reset());
      await clock.advance(const Duration(seconds: 2));
      expect(store.text, isNull);
    });

    timed('a store that throws or never answers stops nothing', (clock) async {
      for (final broken in [
        FakeStore()..error = StateError('a bug of the app'),
        FakeStore()..gate = Completer<void>().future,
      ]) {
        store = broken;
        await Fireweave.debugResetForTests();
        server.answer = serving({'a': true});
        await begin(isStored: true);
        expect(read(), [true, 'TARGETING_MATCH']);
        await fw.identify('alice');
        await fw.reset();
        expect(read(), [true, 'TARGETING_MATCH']);
        server.answer = offline;
        await Fireweave.debugResetForTests();
        final starting = begin(isStored: true);
        await clock.advance(const Duration(seconds: 2));
        await starting;
        expect(fw.status.state, StartState.error);
        expect(clock.pending, 0);
      }
    });

    timed('a record is for one key, url, environment and target, and names '
        'none of them', (clock) async {
      await begin(isStored: true, environment: 'eu');
      await clock.settle();
      expect(store.text, startsWith('{"v":1,'));
      expect(store.text, isNot(matches(RegExp('s3cr3t|device|"eu"|https'))));
      server.answer = offline;
      Future<List<Object?>> readAfter(Future<void> Function() start) async {
        await Fireweave.debugResetForTests();
        await start();
        return read();
      }

      expect(await readAfter(() => begin(isStored: true, environment: 'eu')), [
        true,
        'STALE',
      ]);
      for (final other in <Future<void> Function()>[
        () => begin(isStored: true, environment: 'us'),
        () => begin(isStored: true, environment: 'eu', appKey: '${key}2'),
        () => begin(isStored: true, environment: 'eu', deviceId: 'other'),
        () => begin(
          isStored: true,
          environment: 'eu',
          url: 'https://flags.example.com',
        ),
      ]) {
        expect(await readAfter(other), [false, 'ERROR', 'Network']);
      }
    });

    timed('a record that is broken is no record', (clock) async {
      await begin(isStored: true);
      await clock.settle();
      final good = store.text!;
      server.answer = offline;
      for (final bad in <String>[
        '{',
        '{}',
        'null',
        good.replaceFirst('"v":1', '"v":2'),
        good.replaceAll(RegExp(r'"at":\d+'), '"at":"soon"'),
        good.replaceFirst(RegExp('"results":.*'), '"results":{"a":null}}'),
      ]) {
        store.text = bad;
        await restart();
        expect(read()[0], false, reason: bad);
      }
    });

    timed('results larger than maxBytes stay in memory, with one line, and '
        'the older record goes away', (clock) async {
      await begin(
        isStored: true,
        cache: const FireweaveCacheOptions(maxBytes: 1000),
      );
      await clock.settle();
      expect(store.text, isNotNull);
      server.answer = serving({'a': false, 'big': 'é' * 300});
      await refresh();
      await clock.settle();
      await refresh();
      await clock.settle();
      expect(store.text, isNull);
      expect(read(), [false, 'TARGETING_MATCH']);
      expect(log.containing('cache.maxBytes'), hasLength(1));
    });

    timed('cache.disabled stores nothing, and deletes the text of an earlier '
        'start', (clock) async {
      await begin(isStored: true);
      await clock.settle();
      expect(store.text, isNotNull);
      await Fireweave.debugResetForTests();
      final writes = store.writes;
      await begin(
        isStored: true,
        cache: const FireweaveCacheOptions(disabled: true),
      );
      await refresh();
      await clock.settle();
      expect(store.text, isNull);
      expect(store.writes, writes);
      expect(read(), [true, 'TARGETING_MATCH']);
    });

    timed('local mode stores nothing', (clock) async {
      await Fireweave.start(
        mode: Mode.local,
        controlPoints: {'a': const LocalControlPoint.local(true)},
        resultStore: store,
        log: log.call,
      );
      await fw.identify('alice');
      expect(store.writes, 0);
      expect(clock.pending, 0);
    });
  });

  group('fw.onChange and fw.changes', () {
    timed('a refresh that changes a value is one event of each, the same '
        'values are none', (clock) async {
      final changed = <Set<String>>[];
      final states = <StartState>[];
      final subscriptions = [
        fw.onChange.listen(changed.add),
        fw.changes.listen(states.add),
      ];
      await begin(refreshInterval: minute);
      await clock.settle();
      expect(changed, isEmpty, reason: 'the first load is not a change');
      expect(states, [StartState.starting, StartState.ready]);
      states.clear();

      await clock.advance(minute);
      expect([changed, states], [isEmpty, isEmpty]);
      server.answer = serving({'a': false, 'b': 'x'});
      await clock.advance(minute);
      expect(changed, [
        {'a'},
      ]);
      expect(states, [StartState.ready]);
      server.answer = offline;
      await clock.advance(minute * 2);
      expect(changed, hasLength(1));
      expect(states, [StartState.ready, StartState.stale]);
      server.answer = serving({'a': false, 'b': 'x'});
      await fw.identify('alice');
      await clock.settle();
      expect(changed, hasLength(1));
      expect(states.last, StartState.ready);
      await refresh();
      await clock.settle();
      expect(states, hasLength(3), reason: 'as in 3.1');
      for (final subscription in subscriptions) {
        await subscription.cancel();
      }
    });
  });

  group('options and reads', () {
    timed('a second start: the options count only when they are set', (
      clock,
    ) async {
      await begin();
      await begin(
        refreshInterval: Duration.zero,
        cache: const FireweaveCacheOptions(),
      );
      expect(log.lines, isEmpty);
      await begin(refreshInterval: minute);
      expect(log.containing('different configuration'), hasLength(1));
      await Fireweave.debugResetForTests();
      log = LogCapture();
      const cache = FireweaveCacheOptions(
        maxAgeFor: {'a': minute, 'b': minute},
      );
      await begin(refreshInterval: minute, cache: cache);
      await begin(
        refreshInterval: minute,
        cache: const FireweaveCacheOptions(
          maxAgeFor: {'b': minute, 'a': minute},
        ),
      );
      expect(log.lines, isEmpty);
      await begin(refreshInterval: minute);
      expect(log.containing('different configuration'), hasLength(1));
    });

    timed('each wrong option gets its default, with one line for all', (
      clock,
    ) async {
      await begin(
        cache: const FireweaveCacheOptions(
          maxAge: Duration(seconds: 59),
          maxAgeFor: {'a': Duration(days: 31), 'b': minute},
          maxBytes: 0,
        ),
      );
      for (final name in [
        'cache.maxAge ',
        "cache.maxAgeFor['a']",
        'cache.maxBytes',
      ]) {
        expect(log.lines.single, contains(name));
      }
      server.answer = offline;
      await refresh();
      await clock.advance(minute);
      expect(read(), [true, 'STALE']);
      expect(read('b', ''), ['', 'ERROR', 'Network']);
    });

    timed('an interval that a browser timer cannot hold is 24 days', (
      clock,
    ) async {
      await begin(refreshInterval: const Duration(days: 60));
      await clock.advance(const Duration(days: 23));
      expect(server.calls, 1);
      await clock.advance(day);
      expect(server.calls, 2);
    });

    timed('an object read gives the same object for the same result and '
        'default', (clock) async {
      server.answer = serving({
        'o': {'x': 1},
      });
      await begin();
      Object? object(Map<String, Object?> fallback) =>
          fw.controlPoints.getObjectValue('o', fallback);
      expect(object({'x': 0}), same(object({'x': 0})));
      expect(object({'x': 0, 'y': 1}), same(object({'x': 0, 'y': 1})));
      expect(object({'y': 2}), {'x': 1, 'y': 2});
      expect(object({'y': day}), {'x': 1, 'y': day}, reason: 'not JSON');
      expect(object({}), {'x': 1}, reason: 'the result did not change');
      expect(object({'y': 2}), isA<Map<String, Object?>>());
    });
  });
}

/// Answers with the target it was asked for, after a random time.
class _WhoTransport implements HttpTransport {
  _WhoTransport(this.isDown, this.upTo);

  final bool Function() isDown;
  final Duration Function(int ms) upTo;

  @override
  Future<TransportResponse> post(
    Uri url, {
    required Map<String, String> headers,
    required String body,
    required Duration timeout,
  }) async {
    final wasDown = isDown();
    // Sometimes later than the runtime waits.
    await Future<void>.delayed(upTo(6500));
    if (!url.path.endsWith('/evaluate')) {
      return const TransportResponse(statusCode: 200, body: '{}');
    }
    if (wasDown) {
      throw FireweaveError(ErrorKind.network);
    }
    final target = RegExp('"targetingKey":"([^"]*)"').firstMatch(body)![1];
    return TransportResponse(
      statusCode: 200,
      body: evaluateResponse(<String, Object?>{'who': target}),
    );
  }
}

class _SlowStore extends FakeStore {
  _SlowStore(this.upTo);

  final Duration Function(int ms) upTo;

  @override
  Future<String?> read() async {
    await Future<void>.delayed(upTo(3000));
    return text;
  }

  @override
  Future<void> write(String results) async {
    await Future<void>.delayed(upTo(9000));
    text = results;
  }

  @override
  Future<void> delete() async {
    await Future<void>.delayed(upTo(3000));
    text = null;
  }
}
