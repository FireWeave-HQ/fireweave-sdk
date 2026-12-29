@TestOn('vm')
library;

import 'package:fireweave/server.dart';
import 'package:test/test.dart';

import 'support/fake_fw_server.dart';
import 'support/start_doubles.dart';

/// The options about results in the server profile (`spec/result-cache.md`):
/// its 30 seconds and every interval of 3.1 stay (RC-7), and a wrong value of a
/// new option does not start (RC-10).
void main() {
  late FakeFwServer server;
  late LogCapture log;

  setUp(() async {
    await Fireweave.debugResetForTests();
    server = FakeFwServer()
      ..answer = <String, Object?>{
        'decisions': <String, Object?>{'a': true},
      };
    log = LogCapture();
  });

  tearDown(Fireweave.debugResetForTests);

  Future<void> begin({
    Duration refreshInterval = defaultServerRefreshInterval,
    FireweaveCacheOptions? cache,
    ResultStore? resultStore,
  }) => Fireweave.start(
    key: 'project-api-key_s3cr3t',
    env: const <String, String>{},
    instanceId: 'cron-1',
    transport: server,
    log: log.call,
    refreshInterval: refreshInterval,
    cache: cache,
    resultStore: resultStore,
  );

  test('a wrong option is a Configuration error that names it', () async {
    for (final (interval, cache, name)
        in <(Duration, FireweaveCacheOptions, String)>[
          (
            const Duration(hours: 2),
            const FireweaveCacheOptions(maxAge: Duration(hours: 2)),
            'refreshInterval',
          ),
          (
            Duration.zero,
            const FireweaveCacheOptions(maxAge: Duration(seconds: 1)),
            'cache.maxAge',
          ),
          (
            Duration.zero,
            const FireweaveCacheOptions(maxAgeFor: {'a': Duration(days: 31)}),
            "cache.maxAgeFor['a']",
          ),
          (
            Duration.zero,
            const FireweaveCacheOptions(maxBytes: 0),
            'cache.maxBytes',
          ),
        ]) {
      await expectLater(
        begin(refreshInterval: interval, cache: cache),
        throwsA(
          isA<FireweaveError>()
              .having((e) => e.kind, 'kind', ErrorKind.configuration)
              .having((e) => e.message, 'message', contains(name)),
        ),
      );
      expect(server.calls, 0);
    }
  });

  test(
    'each refreshInterval of 3.1 stays; the default maxAge fits it',
    () async {
      for (final (interval, calls) in <(Duration, int)>[
        (const Duration(milliseconds: 30), 4),
        (Duration.zero, 1),
        (const Duration(seconds: -1), 1),
        (const Duration(days: 60), 1),
      ]) {
        await FakeClock.run((clock) async {
          await Fireweave.debugResetForTests();
          server.calls = 0;
          await begin(refreshInterval: interval);
          await clock.advance(const Duration(milliseconds: 90));
          expect(server.calls, calls, reason: '$interval');
        });
      }
      await FakeClock.run((clock) async {
        await Fireweave.debugResetForTests();
        await begin(refreshInterval: const Duration(days: 60));
        server.answer = <String, Object?>{'status': 503};
        await clock.advance(const Duration(days: 60));
        final decision = fw.controlPoints.getBooleanDetails('a', false);
        expect(decision.value, isTrue);
        expect(decision.reason, DecisionReason.stale);
      });
    },
  );

  test(
    'without a new option fw.changes fires as in 3.1; fw.onChange tells a '
    'different value',
    () => FakeClock.run((clock) async {
      final states = <StartState>[];
      final changed = <Set<String>>[];
      final subscriptions = [
        fw.changes.listen(states.add),
        fw.onChange.listen(changed.add),
      ];
      await begin();
      server.answer = <String, Object?>{
        'decisions': <String, Object?>{'a': false},
      };
      await clock.advance(const Duration(minutes: 1));
      expect(server.calls, 3);
      expect(states, [StartState.starting, StartState.ready]);
      expect(changed, [
        {'a'},
      ]);
      for (final subscription in subscriptions) {
        await subscription.cancel();
      }
    }),
  );

  test('a second start: cache counts when it is set, refreshInterval does not, '
      'as in 3.1', () async {
    await begin();
    await begin(refreshInterval: Duration.zero);
    await expectLater(
      begin(cache: const FireweaveCacheOptions(maxBytes: 5)),
      throwsA(isA<FireweaveError>()),
    );
  });

  test('a start without fw-server gives the results of the run before, with a '
      'resultStore', () async {
    final store = _MemoryStore();
    await begin(resultStore: store);
    await pumpEventQueue();
    server.answer = <String, Object?>{'networkError': true};
    await Fireweave.debugResetForTests();
    await begin(resultStore: store);
    final decision = fw.controlPoints.getBooleanDetails('a', false);
    expect(decision.value, isTrue);
    expect(decision.reason, DecisionReason.stale);
  });
}

class _MemoryStore implements ResultStore {
  String? text;

  @override
  Future<String?> read() async => text;

  @override
  Future<void> write(String results) async => text = results;

  @override
  Future<void> delete() async => text = null;
}
