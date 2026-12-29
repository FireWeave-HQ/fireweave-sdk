import 'dart:async';

import 'package:fireweave/client.dart';
import 'package:fireweave/src/start/client_profile.dart' show clientCore;
import 'package:test/test.dart';

import 'support/fake_fw_server.dart';
import 'support/start_doubles.dart';

/// The change stream of the client profile (`spec/result-cache.md` section 8),
/// for what `contracts/cache/` cannot say.
const String key = 'fw_public_s3cr3t';
const Duration second = Duration(seconds: 1);
const Duration minute = Duration(minutes: 1);

void main() {
  late FakeFwServer server;
  late LogCapture log;
  late List<StartState> states;
  late StreamSubscription<StartState> subscription;

  setUp(() async {
    await Fireweave.debugResetForTests();
    clientCore.random = () => 0.5;
    server = FakeFwServer()
      ..answer = <String, Object?>{
        'decisions': <String, Object?>{'a': true, 'b': true},
      };
    log = LogCapture();
    states = <StartState>[];
  });

  tearDown(Fireweave.debugResetForTests);

  void timed(String name, Future<void> Function(FakeClock clock) body) =>
      test(name, () => FakeClock.run(body));

  /// Starts, lets the stream open, and counts states from there.
  Future<void> begin(
    FakeClock clock, {
    Duration? refreshInterval,
    HttpTransport? transport,
    String? url,
    LogSink? sink,
  }) async {
    clientCore.random = () => 0.5;
    await Fireweave.start(
      key: key,
      url: url,
      deviceId: 'device',
      transport: transport ?? server,
      stream: true,
      refreshInterval: refreshInterval,
      log: sink ?? log.call,
    );
    await clock.advance(Duration.zero);
    subscription = fw.changes.listen(states.add);
    addTearDown(subscription.cancel);
  }

  void answer(Map<String, Object?> decisions) =>
      server.answer = <String, Object?>{'decisions': decisions};

  Decision read([String name = 'a']) =>
      fw.controlPoints.getBooleanDetails(name, false);

  /// Keeps the open stream alive.
  Future<void> live(FakeClock clock, Duration duration) async {
    for (var left = duration; left > Duration.zero; left -= second * 15) {
      await clock.advance(left < second * 15 ? left : second * 15);
      server.heartbeat();
    }
  }

  timed('the request has the key in a header, and the url of the start', (
    clock,
  ) async {
    await begin(clock, url: 'https://flags.example.com/fw/');
    final request = server.streamRequest!;
    expect(
      '${request.url}',
      'https://flags.example.com/fw/v1/control-points/stream',
    );
    expect(request.headers, {
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream',
      'Authorization': 'Bearer $key',
    });
    expect(request.body, '{}');
  });

  timed('nobody sees the app: the stream is closed; back again: it opens, and '
      'one load, also after a short time', (clock) async {
    await begin(clock);
    expect([server.calls, server.openStreams], [1, 1]);
    fw.setForeground(false);
    await clock.settle();
    expect(server.openStreams, 0);
    await clock.advance(minute * 30);
    expect([server.calls, server.streams], [1, 1]);
    fw.setForeground(true);
    await clock.advance(Duration.zero);
    expect([server.calls, server.streams, server.openStreams], [2, 2, 1]);
    await live(clock, minute * 4);
    expect(server.calls, 2);
    fw.setForeground(false);
    await clock.advance(second);
    fw.setForeground(true);
    await clock.advance(second);
    expect([server.calls, server.streams], [3, 3]);
  });

  timed('back again after a failed load: one load, also when the stream opens '
      'before its answer', (clock) async {
    await begin(clock);
    server.answer = {'networkError': true};
    await live(clock, minute * 5);
    expect(server.calls, 2);
    expect(read().reason, DecisionReason.stale);
    fw.setForeground(false);
    final gate = Completer<void>();
    server.gate = gate.future;
    answer({'a': true});
    fw.setForeground(true);
    await clock.advance(Duration.zero);
    expect(server.streams, 2);
    gate.complete();
    await clock.settle();
    expect(server.calls, 3);
    expect(read().reason, DecisionReason.targetingMatch);
  });

  timed('the first opening after a failed first load loads one time', (
    clock,
  ) async {
    server.answer = {'networkError': true};
    final starting = begin(clock);
    await clock.settle();
    await starting;
    expect(server.calls, 2);
  });

  timed('messages in one spread are one load of all their keys; one without '
      'keys is a load of all; one that names nothing is none', (clock) async {
    await begin(clock);
    server.change(['a'], 10000);
    await clock.advance(second);
    server
      ..change(['b'], 10000)
      ..change([], 10000);
    await clock.advance(second * 4);
    expect(
      [server.calls, server.requestedKeys],
      [
        2,
        ['a', 'b'],
      ],
    );
    server.change(['a'], 10000);
    await clock.settle();
    server.change(null, 10000);
    await clock.advance(second * 5);
    expect([server.calls, server.requestedKeys], [3, null]);
    server.change([], 0);
    await clock.advance(second);
    expect(server.calls, 3);
  });

  timed('a message that waits when the app goes away is part of the one load '
      'on return', (clock) async {
    await begin(clock);
    server.change(['a'], 10000);
    await clock.settle();
    fw.setForeground(false);
    await clock.advance(minute);
    expect(server.calls, 1);
    fw.setForeground(true);
    await clock.advance(second * 15);
    expect([server.calls, server.requestedKeys], [2, null]);
  });

  timed('a load of some keys: a missing answer keeps the last known result, a '
      'control point that is gone is gone', (clock) async {
    await begin(clock);
    server.answer = {
      'body': {'decisions': <Object?>[]},
    };
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    expect([read().value, read().reason], [true, DecisionReason.stale]);
    expect(read('b').reason, DecisionReason.targetingMatch);
    answer({'b': true});
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    expect(read().errorKind, ErrorKind.controlPointNotFound);
    expect(read('b').value, isTrue);
  });

  timed('after a load of some keys that failed, the next message loads all', (
    clock,
  ) async {
    await begin(clock);
    server.answer = {'status': 502};
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    expect(read('b').reason, DecisionReason.stale);
    answer({'a': false, 'b': true});
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    expect(server.requestedKeys, isNull);
    expect(read('b').reason, DecisionReason.targetingMatch);
  });

  timed('a slow fw-server: one load at a time, one for all that comes in '
      'between, and reset() does not wait', (clock) async {
    await begin(clock);
    await fw.identify('alice');
    final before = server.calls;
    final gate = Completer<void>();
    server.gate = gate.future;
    answer({'a': false});
    for (var n = 0; n < 30; n += 1) {
      server.change(['k$n'], 0);
      await clock.advance(const Duration(milliseconds: 20));
    }
    expect(server.calls - before, 1);
    server.gate = null;
    answer({'a': true, 'device': true});
    await fw.reset();
    expect(server.targets.last, 'device');
    expect(read().value, isTrue);
    gate.complete();
    await clock.advance(Duration.zero);
    expect(read().value, isTrue, reason: 'the answer for alice is dropped');
    expect(server.calls - before, 3);
  });

  timed('a message during a load keeps its own spread', (clock) async {
    await begin(clock);
    final gate = Completer<void>();
    server.gate = gate.future;
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    server.change(['b'], 10000);
    await clock.settle();
    gate.complete();
    await clock.advance(second * 5 - const Duration(milliseconds: 1));
    expect(server.calls, 2);
    await clock.advance(const Duration(milliseconds: 1));
    expect(
      [server.calls, server.requestedKeys],
      [
        3,
        ['b'],
      ],
    );
  });

  timed('data that cannot be read means all; other events and pieces of a '
      'line are nothing', (clock) async {
    await begin(clock);
    server.send('event: hello\ndata: {}\n\n: keepalive\n\n');
    await clock.advance(Duration.zero);
    expect(server.calls, 1);
    for (final data in [
      '{',
      'null',
      '{"keys":[1],"spreadMs":-5}',
      '{"keys":"a","spreadMs":"x"}',
    ]) {
      final before = server.calls;
      server.send('event: change\r\ndata: $data\r\n\r\n');
      await clock.advance(Duration.zero);
      expect(
        [server.calls, server.requestedKeys],
        [before + 1, null],
        reason: data,
      );
    }
    final before = server.calls;
    server.send('event: change\ndata: {"spreadMs":1e999}\n\n');
    await clock.settle();
    fw.setForeground(false);
    fw.setForeground(true);
    await clock.settle();
    expect(server.calls, before + 1);
    server.send('event: cha');
    await clock.settle();
    server.send('nge\ndata: {"keys":["b"],"spr');
    await clock.settle();
    server.send('eadMs":0}\n\n');
    await clock.advance(Duration.zero);
    expect(server.requestedKeys, ['b']);
  });

  timed('no answer: the state stays, one line, and a new try after 1 to 5 '
      'minutes', (clock) async {
    server.streamAnswer = {'networkError': true};
    await begin(clock);
    await clock.advance(minute * 3 - const Duration(milliseconds: 1));
    expect(server.streams, 1);
    await clock.advance(const Duration(milliseconds: 1));
    expect(server.streams, 2);
    await clock.advance(minute * 60);
    expect(log.lines.single, contains('No change stream'));
    expect(log.lines.single, isNot(contains('s3cr3t')));
    expect(
      [fw.status.state, fw.status.problem, states],
      [StartState.ready, null, isEmpty],
    );
  });

  timed('after 400, 401 or 404 there is no new try, also not when the app is '
      'back, and no result changes', (clock) async {
    for (final status in [400, 401, 404]) {
      await Fireweave.debugResetForTests();
      server
        ..streams = 0
        ..streamAnswer = {'status': status};
      await begin(clock);
      fw.setForeground(false);
      fw.setForeground(true);
      await clock.advance(minute * 60);
      expect(server.streams, 1, reason: '$status');
      expect(read().reason, DecisionReason.targetingMatch);
    }
  });

  timed('the wait after a failure goes on when the app goes away and comes '
      'back', (clock) async {
    server.streamAnswer = {'status': 503, 'error': 'STREAM_NOT_AVAILABLE'};
    await begin(clock);
    for (var n = 0; n < 5; n += 1) {
      fw.setForeground(false);
      fw.setForeground(true);
      await clock.advance(second);
    }
    expect(server.streams, 1);
    await clock.advance(minute * 3);
    expect(server.streams, 2);
  });

  timed('a server that stops, and a stream of 30 seconds or more: again after '
      '0 to 20 seconds, with one load and no line', (clock) async {
    server.streamAnswer = {'status': 503, 'error': 'SERVER_STOPPING'};
    await begin(clock, refreshInterval: Duration.zero);
    server.streamAnswer = {};
    await clock.advance(second * 10);
    expect([server.calls, server.streams], [2, 2]);
    await live(clock, minute);
    server.end();
    await clock.settle();
    expect(server.streams, 2);
    await clock.advance(second * 10);
    expect([server.calls, server.streams], [3, 3]);
    expect(log.lines, isEmpty);
  });

  timed('no stream: an HTML page, no byte in 30 seconds, an end at once', (
    clock,
  ) async {
    for (final answer in <Map<String, Object?>>[
      {'html': true},
      {'silent': true},
      {},
    ]) {
      await Fireweave.debugResetForTests();
      server
        ..streams = 0
        ..streamAnswer = answer;
      await begin(clock);
      if (answer.isEmpty) {
        server.end();
      }
      await clock.advance(second * 30);
      expect([server.streams, server.openStreams], [1, 0]);
      await clock.advance(minute * 3);
      expect(server.streams, 2, reason: '$answer');
    }
    expect(log.lines, hasLength(3), reason: 'one for each new start');
  });

  timed('30 seconds without a byte end an open stream', (clock) async {
    await begin(clock);
    await live(clock, minute);
    await clock.advance(second * 30);
    expect(server.openStreams, 0);
    await clock.advance(second * 10);
    expect(server.openStreams, 1);
  });

  timed('shutdown closes the stream and ends each timer, also while a load '
      'waits for identify', (clock) async {
    await begin(clock);
    server.change(['a'], 10000);
    await clock.settle();
    await fw.shutdown();
    await clock.settle();
    expect([server.openStreams, clock.pending], [0, 0]);
    fw.setForeground(false);
    fw.setForeground(true);
    await clock.advance(minute * 60);
    expect([server.calls, server.streams], [1, 1]);

    await begin(clock);
    final before = server.calls;
    final gate = Completer<void>();
    server.gate = gate.future;
    unawaited(fw.identify('alice'));
    await clock.settle();
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    expect(server.calls, before + 1);
    await fw.shutdown();
    gate.complete();
    await clock.settle();
    expect(server.openStreams, 0);
    expect(server.calls, before + 1);
    await clock.advance(minute);
    expect(clock.pending, 0);
  });

  timed('an app that starts in the background opens no stream until a person '
      'sees it', (clock) async {
    fw.setForeground(false);
    await begin(clock);
    expect([server.streams, clock.pending], [0, 0]);
    fw.setForeground(true);
    await clock.advance(Duration.zero);
    expect(server.streams, 1);
  });

  timed('Duration.zero with stream: only messages, no timer', (clock) async {
    await begin(clock, refreshInterval: Duration.zero);
    await live(clock, minute * 20);
    expect(server.calls, 1);
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    expect(server.calls, 2);
  });

  timed('a message that changes a value is one event of fw.changes and one of '
      'fw.onChange', (clock) async {
    await begin(clock);
    final changed = <Set<String>>[];
    final listening = fw.onChange.listen(changed.add);
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    expect([changed, states], [isEmpty, isEmpty]);
    answer({'a': false, 'b': false});
    server.change(['a'], 0);
    await clock.advance(Duration.zero);
    expect(changed, [
      {'a'},
    ]);
    expect(states, [StartState.ready]);
    await listening.cancel();
  });

  timed('a transport of the app without StreamTransport: no stream, one line, '
      'and the timer', (clock) async {
    final transport = RoutingTransport(decisions: {'a': true});
    await begin(clock, transport: transport);
    expect(log.lines.single, contains('not a StreamTransport'));
    expect(fw.status.state, StartState.ready);
    await clock.advance(minute * 5);
    expect(transport.evaluates, hasLength(2));
  });

  timed('a transport and a log function that throw end nothing', (clock) async {
    final transport = _BrokenTransport(server);
    await begin(
      clock,
      transport: transport,
      sink: (_) => throw StateError('a bug of the app'),
    );
    await clock.advance(minute * 20);
    expect(transport.opened, greaterThanOrEqualTo(4));
    expect(read().value, isTrue);
  });

  timed('a second start: stream counts when it is set', (clock) async {
    await begin(clock);
    await Fireweave.start(
      key: key,
      deviceId: 'device',
      stream: true,
      refreshInterval: minute * 5,
    );
    expect(log.lines, isEmpty);
    await Fireweave.start(key: key, deviceId: 'device');
    expect(log.lines.single, contains('different configuration'));
  });
}

/// Breaks the contract of [StreamTransport] in one more way each time.
class _BrokenTransport implements HttpTransport, StreamTransport {
  _BrokenTransport(this._server);

  final FakeFwServer _server;
  final Stream<String> _used = Stream<String>.value('')..listen((_) {});
  int opened = 0;

  @override
  Future<TransportResponse> post(
    Uri url, {
    required Map<String, String> headers,
    required String body,
    required Duration timeout,
  }) => _server.post(url, headers: headers, body: body, timeout: timeout);

  @override
  Stream<String> open(
    Uri url, {
    required Map<String, String> headers,
    required String body,
  }) {
    opened += 1;
    switch (opened) {
      case 1:
        throw StateError('a bug of the app');
      case 2:
        return _used;
      case 3:
        return Stream<String>.error('not an exception');
      default:
        return StreamController<String>(
          onCancel: () => throw StateError('a bug of the app'),
        ).stream;
    }
  }
}
