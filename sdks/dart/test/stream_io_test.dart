@TestOn('vm')
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:fireweave/fireweave.dart';
import 'package:test/test.dart';

/// The `dart:io` change stream against a real loopback server.
void main() {
  late HttpServer server;
  late void Function(HttpRequest request) handler;
  final transport = createDefaultStreamTransport()!;

  setUp(() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) => handler(request));
  });

  tearDown(() => server.close(force: true));

  Stream<String> open() => transport.open(
    Uri.parse('http://127.0.0.1:${server.port}/v1/control-points/stream'),
    headers: const {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer key',
    },
    body: '{}',
  );

  test('text arrives while the answer is open; a cancel closes the '
      'connection', () async {
    final closed = Completer<void>();
    late String received;
    late HttpHeaders headers;
    handler = (request) async {
      headers = request.headers;
      received = await utf8.decodeStream(request);
      final response = request.response
        ..bufferOutput = false
        ..headers.set('Content-Type', 'text/event-stream; charset=utf-8')
        ..write(': ok\n\n');
      await response.flush();
      unawaited(
        response.done.then((_) {}, onError: (_) {}).then((_) {
          if (!closed.isCompleted) {
            closed.complete();
          }
        }),
      );
      // A character in two pieces.
      final bytes = utf8.encode('é');
      response.add(bytes.sublist(0, 1));
      await response.flush();
      response.add(bytes.sublist(1));
      await response.flush();
      Timer.periodic(const Duration(milliseconds: 20), (timer) {
        if (closed.isCompleted) {
          timer.cancel();
        } else {
          response.write(': keepalive\n\n');
        }
      });
    };
    var text = '';
    final hasAll = Completer<void>();
    final subscription = open().listen((piece) {
      text += piece;
      if (text.contains('keepalive') && !hasAll.isCompleted) {
        hasAll.complete();
      }
    });
    await hasAll.future;
    expect(text, startsWith(': ok\n\né'));
    expect(received, '{}');
    expect(headers.value('authorization'), 'Bearer key');
    expect(headers.contentType?.mimeType, 'application/json');
    expect(headers.value('accept-encoding'), 'identity');
    await subscription.cancel();
    await closed.future.timeout(const Duration(seconds: 5));
  });

  test('an answer that is not a stream is StreamRefused', () async {
    for (final (status, type, body, wanted) in [
      (503, 'application/json', '{"error":"X"}', '{"error":"X"}'),
      (404, 'application/json', '{}', ''),
      (200, 'text/html', '<html></html>', ''),
    ]) {
      handler = (request) {
        request.response
          ..statusCode = status
          ..headers.set('Content-Type', type)
          ..write(body);
        unawaited(request.response.close());
      };
      await expectLater(
        open(),
        emitsError(
          isA<StreamRefused>()
              .having((e) => e.statusCode, 'statusCode', status)
              .having((e) => e.body, 'body', wanted),
        ),
      );
    }
  });

  test('no answer: a cancel ends the wait', () async {
    final asked = Completer<void>();
    handler = (_) => asked.complete();
    final subscription = open().listen((_) => fail('no text'));
    await asked.future;
    await subscription.cancel().timeout(const Duration(seconds: 5));
  });

  test(
    'a cancel before the connection is there: no request goes out',
    () async {
      var requests = 0;
      handler = (_) => requests += 1;
      final subscription = open().listen((_) => fail('no text'));
      await subscription.cancel();
      await Future<void>.delayed(const Duration(milliseconds: 300));
      expect(requests, 0);
    },
  );

  test('a refused connection is an error of the stream', () async {
    final port = server.port;
    await server.close(force: true);
    await expectLater(
      transport.open(
        Uri.parse('http://127.0.0.1:$port/'),
        headers: const {},
        body: '{}',
      ),
      emitsInOrder([emitsError(isA<IOException>()), emitsDone]),
    );
  });
}
