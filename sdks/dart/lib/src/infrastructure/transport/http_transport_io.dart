import 'dart:async';
import 'dart:convert';
import 'dart:io';

import '../../application/ports.dart';
import '../../domain/errors.dart';
import 'text_stream.dart';

/// `dart:io`-backed [HttpTransport] — the production transport on the Dart
/// VM and on Flutter for Android, iOS, macOS, Windows, and Linux. Chosen by
/// conditional import in `default_http_transport.dart`; this file is the
/// ONLY place in `lib/` that imports `dart:io` (`test/portability_guard_test.dart`
/// pins that), so the rest of the package compiles for the web unchanged,
/// where `http_transport_web.dart` takes its place.
class IoHttpTransport implements HttpTransport {
  IoHttpTransport({HttpClient? client}) : _client = client ?? HttpClient();

  final HttpClient _client;

  @override
  Future<TransportResponse> post(
    Uri url, {
    required Map<String, String> headers,
    required String body,
    required Duration timeout,
  }) async {
    try {
      final request = await _client.postUrl(url).timeout(timeout);
      headers.forEach(request.headers.set);
      request.add(utf8.encode(body));
      final response = await request.close().timeout(timeout);
      final text = await response
          .transform(utf8.decoder)
          .join()
          .timeout(timeout);
      return TransportResponse(statusCode: response.statusCode, body: text);
    } on TimeoutException {
      throw FireweaveError(ErrorKind.timeout);
    } on IOException {
      // SocketException, HttpException, HandshakeException, ...
      throw FireweaveError(ErrorKind.network);
    }
  }

  void close() => _client.close(force: true);
}

/// One `dart:io` client for each stream, so it takes no connection from the
/// evaluate calls and [HttpClient.close] ends it at once.
class IoStreamTransport implements StreamTransport {
  const IoStreamTransport();

  @override
  Stream<String> open(
    Uri url, {
    required Map<String, String> headers,
    required String body,
  }) {
    final client = HttpClient();
    var isClosed = false;
    return textStream(
      (add) async {
        final request = await client.postUrl(url);
        if (isClosed) {
          return; // close() does not end a connection that is not there yet
        }
        headers.forEach(request.headers.set);
        // A compressed answer can wait for more text.
        request.headers.set(HttpHeaders.acceptEncodingHeader, 'identity');
        request.add(utf8.encode(body));
        final response = await request.close();
        final status = response.statusCode;
        if (status != 200 ||
            response.headers.contentType?.mimeType != 'text/event-stream') {
          throw StreamRefused(
            status,
            body: status == 503
                ? await response.transform(utf8.decoder).join()
                : '',
          );
        }
        await response.forEach(add);
      },
      () {
        isClosed = true;
        client.close(force: true);
      },
    );
  }
}

/// Platform default for the change stream.
StreamTransport? createDefaultStreamTransport() => const IoStreamTransport();

/// Platform default: a fresh `dart:io` client.
HttpTransport createDefaultHttpTransport() => IoHttpTransport();
