@TestOn('js')
library;

import 'dart:async';

import 'package:fireweave/fireweave.dart';
import 'package:test/test.dart';

/// The `fetch` change stream against a real server, which runs in the VM.
/// `dart test -p chrome`, or `-p node`.
const String _server = r'''
import 'dart:async';
import 'dart:io';
import 'package:stream_channel/stream_channel.dart';

Future<void> hybridMain(StreamChannel<Object?> channel) async {
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  channel.sink.add(server.port);
  await for (final request in server) {
    final response = request.response;
    response.headers
      ..set('Access-Control-Allow-Origin', '*')
      ..set('Access-Control-Allow-Headers', 'authorization, content-type');
    if (request.method == 'OPTIONS') {
      await response.close();
      continue;
    }
    if (request.uri.path == '/refused') {
      response
        ..statusCode = 503
        ..write('{"error":"SERVER_STOPPING"}');
      await response.close();
      continue;
    }
    final type = request.uri.path == '/page' ? 'text/html' : 'text/event-stream';
    response
      ..bufferOutput = false
      ..headers.set('Content-Type', type)
      ..write(': ok ${request.headers.value('authorization')}\n\n');
    await response.flush();
    if (request.uri.path != '/stream') {
      await response.close();
      continue;
    }
    unawaited(
      request.response.done.then((_) {}, onError: (_) {}).then((_) {
        channel.sink.add('closed');
      }),
    );
    Timer.periodic(const Duration(milliseconds: 20), (timer) {
      try {
        response.write(': keepalive\n\n');
      } on Object {
        timer.cancel();
      }
    });
  }
}
''';

void main() {
  test('text arrives while the answer is open; a cancel closes the '
      'connection; another answer is StreamRefused', () async {
    final channel = spawnHybridCode(_server);
    final events = StreamIterator<Object?>(channel.stream);
    await events.moveNext();
    final port = (events.current! as num).toInt();
    final transport = createDefaultStreamTransport()!;
    Stream<String> open(String path) => transport.open(
      Uri.parse('http://127.0.0.1:$port$path'),
      headers: const {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer key',
      },
      body: '{}',
    );

    var text = '';
    final hasAll = Completer<void>();
    final subscription = open('/stream').listen((piece) {
      text += piece;
      if (text.contains('keepalive') && !hasAll.isCompleted) {
        hasAll.complete();
      }
    });
    await hasAll.future;
    expect(text, startsWith(': ok Bearer key'));
    await subscription.cancel();
    await events.moveNext();
    expect(events.current, 'closed');

    await expectLater(
      open('/end'),
      emitsInOrder([startsWith(': ok Bearer key'), emitsDone]),
    );
    await expectLater(
      open('/refused'),
      emitsError(
        isA<StreamRefused>()
            .having((e) => e.statusCode, 'statusCode', 503)
            .having((e) => e.body, 'body', contains('SERVER_STOPPING')),
      ),
    );
    await expectLater(
      open('/page'),
      emitsError(
        isA<StreamRefused>().having((e) => e.statusCode, 'statusCode', 200),
      ),
    );
  });
}
