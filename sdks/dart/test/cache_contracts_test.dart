@TestOn('vm')
library;

import 'dart:convert';
import 'dart:io';

import 'package:fireweave/client.dart' as app;
import 'package:fireweave/fireweave.dart';
import 'package:fireweave/server.dart' as server;
import 'package:fireweave/src/start/client_profile.dart' show clientCore;
import 'package:fireweave/src/start/core.dart' show StartCore;
import 'package:fireweave/src/start/server_profile.dart' show serverCore;
import 'package:test/test.dart';

import 'support/fake_fw_server.dart';

/// The shared result cache and stream suite (`contracts/cache/`,
/// `spec/result-cache.md`) on Dart: the client fixtures, in the app profile and
/// in the server profile with its own 30 seconds. Writes
/// `conformance/compatibility-report.cache.dart.json` (gitignored).
typedef Json = Map<String, Object?>;

const String lang = 'dart';

/// `contracts/cache/README.md`: what the server profile does not run.
const Set<String> appOnly = <String>{
  'client-unchanged-3.1',
  'client-stream-timer',
  'client-interval-and-max-age',
  // It counts no call in 3 minutes, and the server profile loads each 30
  // seconds. The README does not name it.
  'client-stream-reopen/the-first-try-fails',
};

abstract interface class Profile {
  Future<void> start(
    String targetingKey,
    Json options,
    FakeFwServer server,
    void Function(String line) log,
  );
  Future<void> identify(String targetingKey);
  StartCore get core;
  FireweaveClient? get client;
  ControlPointsNamespace get controlPoints;
  Stream<Set<String>> get onChange;
  Future<void> reset();
}

Duration? _ms(Object? value) =>
    value == null ? null : Duration(milliseconds: value as int);

app.CacheOptions? _cache(Json options) {
  final cache = options['cache'] as Json?;
  return cache == null
      ? null
      : app.CacheOptions(
          maxAge: _ms(cache['maxAgeMs']),
          maxAgeFor: (cache['maxAgeForMs'] as Json?)?.map(
            (key, value) => MapEntry(key, _ms(value)!),
          ),
          maxBytes: cache['maxBytes'] as int?,
        );
}

class AppProfile implements Profile {
  @override
  Future<void> start(
    String targetingKey,
    Json options,
    FakeFwServer server,
    void Function(String line) log,
  ) => app.Fireweave.start(
    key: 'fw_public_test',
    deviceId: targetingKey,
    transport: server,
    log: log,
    refreshInterval: _ms(options['refreshIntervalMs']),
    stream: options['stream'] == true,
    cache: _cache(options),
  );
  @override
  Future<void> identify(String targetingKey) => app.fw.identify(targetingKey);
  @override
  StartCore get core => clientCore;
  @override
  FireweaveClient? get client => app.fw.client;
  @override
  ControlPointsNamespace get controlPoints => app.fw.controlPoints;
  @override
  Stream<Set<String>> get onChange => app.fw.onChange;
  @override
  Future<void> reset() => app.Fireweave.debugResetForTests();
}

class ServerProfile implements Profile {
  @override
  Future<void> start(
    String targetingKey,
    Json options,
    FakeFwServer transport,
    void Function(String line) log,
  ) => server.Fireweave.start(
    key: 'project-api-key_test',
    env: const <String, String>{},
    instanceId: targetingKey,
    transport: transport,
    log: log,
    refreshInterval:
        _ms(options['refreshIntervalMs']) ??
        server.defaultServerRefreshInterval,
    stream: options['stream'] == true,
    cache: _cache(options),
  );
  @override
  Future<void> identify(String targetingKey) => client!.identify(targetingKey);
  @override
  StartCore get core => serverCore;
  @override
  FireweaveClient? get client => server.fw.client;
  @override
  ControlPointsNamespace get controlPoints => server.fw.controlPoints;
  @override
  Stream<Set<String>> get onChange => server.fw.onChange;
  @override
  Future<void> reset() => server.Fireweave.debugResetForTests();
}

Future<void> runCase(Json c, Profile profile) => FakeClock.run((clock) async {
  await profile.reset();
  final fwServer = FakeFwServer();
  final options = (c['options'] ?? const <String, Object?>{}) as Json;
  var logLines = 0;
  var changedKeys = <String>[];
  // What happens at start counts in the first `advance`.
  const atStart = (streams: 0, logLines: 0);
  var hasAdvanced = false;
  if (c['random'] case final num random) {
    profile.core.random = () => random.toDouble();
  }
  final subscription = profile.onChange.listen(changedKeys.addAll);
  try {
    for (final (index, raw) in (c['steps'] as List<Object?>).indexed) {
      final step = raw as Json;
      final kind = step['do'];
      final calls = fwServer.calls;
      final before = kind == 'advance' && !hasAdvanced
          ? atStart
          : (streams: fwServer.streams, logLines: logLines);
      changedKeys.clear();
      final decisions = <Decision>[];
      switch (kind) {
        case 'answer':
          fwServer.answer = step;
        case 'advance':
          await clock.advance(_ms(step['ms'])!);
          hasAdvanced = true;
        case 'stream-answer':
          fwServer.streamAnswer = step;
        case 'stream-message':
          fwServer.change(
            step['keys'] as List<Object?>?,
            step['spreadMs'] as int,
          );
        case 'stream-heartbeat':
          fwServer.heartbeat();
        case 'stream-end':
          fwServer.end();
        case 'load':
          final target = (step['context'] as Json)['targetingKey'] as String;
          if (profile.client == null) {
            await profile.start(target, options, fwServer, (line) {
              // Lines about failed evaluate calls do not count (SP-27).
              if (!line.contains('fw-server at')) {
                logLines += 1;
              }
            });
          } else if (fwServer.targets.last != target) {
            await profile.identify(target);
          } else {
            await profile.client!.runtime.refresh();
          }
        case 'read':
          for (var n = 0; n < (step['times'] as int? ?? 1); n += 1) {
            decisions.add(
              profile.controlPoints.evaluate(
                step['key'] as String,
                FlagType.fromWireName(step['type'] as String)!,
                step['default'],
              ),
            );
          }
        default:
          throw StateError('unknown step $kind');
      }
      await clock.settle();
      final counts = <String, Object?>{
        'calls': fwServer.calls - calls,
        'streams': fwServer.streams - before.streams,
        'logLines': logLines - before.logLines,
        'requestedKeys': fwServer.requestedKeys,
        'changedKeys': changedKeys..sort(),
      };
      final want = (step['expect'] ?? const <String, Object?>{}) as Json;
      for (final decision
          in decisions.isEmpty ? <Decision?>[null] : decisions) {
        final got = <String, Object?>{
          ...?decision?.toJson(),
          'errorKind': decision?.errorKind?.wireName,
          ...counts,
        };
        for (final MapEntry(:key, :value) in want.entries) {
          expect(got[key], value, reason: 'step ${index + 1} ($kind): $key');
        }
      }
    }
  } finally {
    await subscription.cancel();
    await profile.reset();
  }
});

void main() {
  var dir = Directory.current.absolute;
  while (!Directory('${dir.path}/contracts/cache').existsSync()) {
    dir = dir.parent;
  }
  final fixtures = <Json>[
    for (final f in Directory('${dir.path}/contracts/cache').listSync())
      if (f is File &&
          f.path.endsWith('.json') &&
          !f.path.endsWith('-fixture.schema.json'))
        jsonDecode(f.readAsStringSync()) as Json,
  ]..sort((a, b) => (a['id'] as String).compareTo(b['id'] as String));
  final results = <Json>[];

  tearDownAll(() {
    File(
      '${Directory.current.path}/conformance/compatibility-report.cache.dart.json',
    ).writeAsStringSync(
      '${const JsonEncoder.withIndent('  ').convert(<String, Object?>{'language': lang, 'suite': 'cache', 'results': results})}\n',
    );
  });

  test('contracts/cache has fixtures for this SDK', () {
    final mine = fixtures.where(
      (fx) => (fx['compatibility'] as Json)[lang] == 'pass',
    );
    expect(mine.length, greaterThanOrEqualTo(12));
  });

  for (final fx in fixtures) {
    final id = fx['id'] as String;
    final isMine = (fx['compatibility'] as Json)[lang] == 'pass';
    final cases = <Json>[];
    final row = <String, Object?>{
      'fixtureId': id,
      'status': isMine ? 'pass' : 'not-applicable',
      'cases': cases,
      'message': '',
    };
    results.add(row);
    if (!isMine) {
      continue;
    }
    for (final c in (fx['cases'] as List<Object?>).cast<Json>()) {
      final name = c['name'] as String;
      final caseRow = <String, Object?>{'name': name, 'status': 'pass'};
      cases.add(caseRow);
      final profiles = <Profile>[
        AppProfile(),
        if (!appOnly.contains(id) && !appOnly.contains('$id/$name'))
          ServerProfile(),
      ];
      for (final profile in profiles) {
        test('contracts/cache $id: $name (${profile.runtimeType})', () async {
          try {
            await runCase(c, profile);
          } on Object catch (error) {
            row['status'] = caseRow['status'] = 'fail';
            row['message'] = '${row['message']}$name: $error; ';
            rethrow;
          }
        });
      }
    }
  }
}
