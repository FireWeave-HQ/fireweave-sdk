@TestOn('vm')
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:test/test.dart';

import 'support/start_doubles.dart';

/// Programs in a VM of their own: a frozen isolate would also stop this test.
Future<({int exitCode, String output})> run(List<String> args) async {
  final process = await Process.start(Platform.resolvedExecutable, <String>[
    'run',
    'test/support/process_end_fixture.dart',
    ...args,
  ]);
  final output = process.stdout.transform(utf8.decoder).join();
  unawaited(process.stderr.drain<void>());
  final killer = Timer(
    const Duration(seconds: 20),
    () => process.kill(ProcessSignal.sigkill),
  );
  final exitCode = await process.exitCode;
  killer.cancel();
  return (exitCode: exitCode, output: (await output).trim());
}

void main() {
  for (final network in ['offline', 'online']) {
    test('a store that waits for the app does not freeze it: $network at the '
        'start', () async {
      expect(await run(['waiting-store', network]), (
        exitCode: 0,
        output: 'done',
      ));
    }, timeout: const Timeout(Duration(seconds: 60)));
  }

  test(
    'a program ends after shutdown(), also while the stream connects',
    () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((request) async {
        final response = request.response;
        if (request.uri.path.endsWith('/evaluate')) {
          response.write(evaluateResponse(const {'a': true}));
          await response.close();
        } else {
          // An open stream, for as long as the program wants it.
          response
            ..bufferOutput = false
            ..headers.set('Content-Type', 'text/event-stream')
            ..write(': ok\n\n');
          await response.flush();
        }
      });
      addTearDown(() => server.close(force: true));
      expect(
        await run(['shutdown-at-once', 'http://127.0.0.1:${server.port}']),
        (exitCode: 0, output: 'done'),
      );
    },
    timeout: const Timeout(Duration(seconds: 60)),
  );
}
