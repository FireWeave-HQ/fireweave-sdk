import 'dart:async';
import 'dart:convert';

import 'package:fireweave/fireweave.dart';

/// A clock for one test: runs [body] in a zone whose timers wait for
/// [advance], and moves the SDK's wall clock with them. No test waits in real
/// time.
class FakeClock {
  FakeClock._();

  static Future<void> run(Future<void> Function(FakeClock clock) body) async {
    final clock = FakeClock._();
    final realClock = FireweaveRuntime.debugClock;
    FireweaveRuntime.debugClock = () => clock.now;
    try {
      await runZoned(
        () => body(clock),
        zoneSpecification: ZoneSpecification(
          createTimer: (self, parent, zone, duration, callback) {
            final ms = duration.isNegative ? 0 : duration.inMilliseconds;
            final timer = _FakeTimer(
              clock,
              clock.now + ms,
              zone.bindCallbackGuarded(callback),
            );
            clock._timers.add(timer);
            return timer;
          },
        ),
      );
    } finally {
      FireweaveRuntime.debugClock = realClock;
    }
  }

  final Zone _real = Zone.current;
  final List<_FakeTimer> _timers = <_FakeTimer>[];
  int now = 1800000000000;

  /// Timers that wait.
  int get pending => _timers.length;

  /// Lets every pending future and stream event settle; the clock stands still.
  Future<void> settle() async {
    for (var n = 0; n < 5; n += 1) {
      await _real.run(() => Future<void>.delayed(Duration.zero));
    }
  }

  /// Runs each timer that is due, in order, and waits until the SDK is idle.
  Future<void> advance(Duration duration) async {
    final end = now + duration.inMilliseconds;
    await settle();
    while (true) {
      final due = _timers.where((t) => t.at <= end).toList();
      if (due.isEmpty) {
        break;
      }
      final next = due.reduce((a, b) => b.at < a.at ? b : a);
      now = next.at > now ? next.at : now;
      _timers.remove(next);
      next.run();
      await settle();
    }
    now = end;
  }
}

class _FakeTimer implements Timer {
  _FakeTimer(this._clock, this.at, this.run);

  final FakeClock _clock;
  final int at;
  final void Function() run;

  @override
  bool get isActive => _clock._timers.contains(this);

  @override
  int get tick => 0;

  @override
  void cancel() => _clock._timers.remove(this);
}

typedef Answer = Map<String, Object?>;

/// A scripted fw-server. An answer has the fields of the `answer` step in
/// `contracts/cache/README.md`, and [streamAnswer] those of `stream-answer`.
class FakeFwServer implements HttpTransport, StreamTransport {
  int calls = 0;
  int streams = 0;

  /// Streams that are open now.
  int openStreams = 0;
  final List<String> paths = <String>[];
  final List<String> targets = <String>[];
  List<Object?>? requestedKeys;
  Answer answer = <String, Object?>{};
  Answer streamAnswer = <String, Object?>{};
  ({Uri url, Map<String, String> headers, String body})? streamRequest;
  StreamController<String>? _stream;

  /// Each evaluate call waits for it, when it is there.
  Future<void>? gate;

  @override
  Future<TransportResponse> post(
    Uri url, {
    required Map<String, String> headers,
    required String body,
    required Duration timeout,
  }) async {
    paths.add(url.path);
    if (!url.path.endsWith('/evaluate')) {
      return const TransportResponse(statusCode: 200, body: '{}');
    }
    final request = (jsonDecode(body) as Map).cast<String, Object?>();
    calls += 1;
    targets.add(request['targetingKey'] as String);
    final keys = requestedKeys = request['controlPointKeys'] as List<Object?>?;
    final now = answer;
    await gate;
    if (now['timeout'] == true) {
      throw FireweaveError(ErrorKind.timeout);
    }
    if (now['networkError'] == true) {
      throw FireweaveError(ErrorKind.network);
    }
    if (now['html'] == true) {
      return const TransportResponse(statusCode: 200, body: '<html></html>');
    }
    if (now.containsKey('body')) {
      return TransportResponse(statusCode: 200, body: jsonEncode(now['body']));
    }
    final known = now['decisions'] as Map<String, Object?>?;
    if (known == null) {
      return TransportResponse(
        statusCode: now['status'] as int? ?? 500,
        body: '{"ok":false}',
      );
    }
    return TransportResponse(
      statusCode: 200,
      body: jsonEncode(<String, Object?>{
        'decisions': <Object?>[
          for (final key in keys ?? known.keys.toList())
            <String, Object?>{
              'controlPointKey': key,
              'value': known[key],
              'found': known.containsKey(key),
              'enabled': known.containsKey(key),
              'reason': known.containsKey(key) ? 'TARGETING_MATCH' : 'ERROR',
            },
        ],
        if (now['quotaLimited'] == true) 'quotaLimited': true,
      }),
    );
  }

  @override
  Stream<String> open(
    Uri url, {
    required Map<String, String> headers,
    required String body,
  }) {
    streams += 1;
    streamRequest = (url: url, headers: headers, body: body);
    final now = streamAnswer;
    if (now['networkError'] == true) {
      return Stream<String>.error(FireweaveError(ErrorKind.network));
    }
    final status = now['html'] == true ? 200 : now['status'] as int?;
    if (status != null) {
      return Stream<String>.error(
        StreamRefused(status, body: jsonEncode({'error': now['error']})),
      );
    }
    openStreams += 1;
    late final StreamController<String> controller;
    controller = StreamController<String>(
      onCancel: () {
        openStreams -= 1;
        if (identical(_stream, controller)) {
          _stream = null;
        }
      },
    );
    if (now['silent'] != true) {
      controller.add(': ok\n\n');
    }
    _stream = controller;
    return controller.stream;
  }

  void send(String text) => _stream?.add(text);

  void change(List<Object?>? keys, int spreadMs) => send(
    'event: change\ndata: '
    '${jsonEncode({'keys': ?keys, 'spreadMs': spreadMs})}'
    '\n\n',
  );

  void heartbeat() => send(': keepalive\n\n');

  void end() => unawaited(_stream?.close());
}
