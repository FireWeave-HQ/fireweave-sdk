import 'dart:async';
import 'dart:io';

import 'package:fireweave/client.dart';

import 'start_doubles.dart';

/// Programs for `process_end_test.dart`: each one prints `done` and ends, but
/// not when the SDK froze the isolate or left something open.
Future<void> main(List<String> args) => switch (args.first) {
  'waiting-store' => _waitingStore(startsOffline: args[1] == 'offline'),
  'shutdown-at-once' => _shutdownAtOnce(args[1]),
  final other => throw ArgumentError(other),
};

late final Future<void> _isAppReady;

/// A store that waits for the app, which waits for `Fireweave.start` or
/// `fw.identify`.
class _WaitingStore implements ResultStore {
  @override
  Future<String?> read() async {
    await _isAppReady;
    return null;
  }

  @override
  Future<void> write(String results) async {}

  @override
  Future<void> delete() async {}
}

Future<void> _waitingStore({required bool startsOffline}) async {
  final transport = RoutingTransport();
  final failure = FireweaveError(ErrorKind.network);
  Future<void> init() async {
    transport.throwOnEvaluate = startsOffline ? failure : null;
    await Fireweave.start(
      key: 'fw_public_x',
      transport: transport,
      resultStore: _WaitingStore(),
      log: (_) {},
    );
    transport.throwOnEvaluate = failure;
    await fw.identify('alice');
  }

  _isAppReady = init();
  await _isAppReady;
  await fw.shutdown();
  stdout.writeln('done');
}

Future<void> _shutdownAtOnce(String url) async {
  await Fireweave.start(
    key: 'fw_public_x',
    url: url,
    stream: true,
    log: (_) {},
  );
  await fw.shutdown();
  stdout.writeln('done');
}
