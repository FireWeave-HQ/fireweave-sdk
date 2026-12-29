/// The change stream (`spec/result-cache.md` section 8): one connection to
/// `POST /v1/control-points/stream` that names the control points that changed.
/// It never carries a value, and every failure leaves the reads as they are.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:fireweave/fireweave.dart';

/// Two missed heartbeats, and the time after which a stream counts as useful.
const Duration _silence = Duration(seconds: 30);
const int _reopenMs = 20000;
const int _retryMinMs = 60000;
const int _retryMaxMs = 300000;
const int _hourMs = 3600000;

final class ChangeStream {
  ChangeStream({
    required this.connect,
    required this.random,
    required this.onOpen,
    required this.onChange,
    required this.onUnavailable,
  });

  /// Opens one connection. Its text arrives in pieces of any length.
  final Stream<String> Function() connect;

  /// A number from 0 to 1.
  final double Function() random;

  /// The first byte arrived. `isAtOnce`: it is the first try after [open],
  /// without a wait before it.
  final void Function(bool isAtOnce) onOpen;

  /// These control points changed; `null` means all of them.
  final void Function(Set<String>? keys, Duration spread) onChange;

  /// Why there is no stream.
  final void Function(String why) onUnavailable;

  /// The current connection; a callback of an earlier one does nothing.
  int _connection = 0;
  StreamSubscription<String>? _subscription;

  /// Runs out at [_silence] while there is a connection, else at the next try.
  Timer? _timer;

  /// Wall-clock milliseconds of the next try; `null` after a refusal that
  /// stays. Both stay when the stream is closed in between.
  int? _notBefore = 0;

  /// Opens the stream and keeps it open.
  void open() {
    close();
    _schedule(isAtOnce: true);
  }

  void close() {
    _connection += 1;
    _timer?.cancel();
    final last = _subscription;
    _subscription = null;
    _cancel(last);
  }

  void _schedule({required bool isAtOnce}) {
    final notBefore = _notBefore;
    if (notBefore == null) {
      return;
    }
    // At most the longest wait: the clock of the device can go back.
    final wait = math.min(
      notBefore - FireweaveRuntime.debugClock(),
      _retryMaxMs,
    );
    if (wait <= 0) {
      _connect(isAtOnce: isAtOnce);
    } else {
      _timer = Timer(
        Duration(milliseconds: wait),
        () => _connect(isAtOnce: false),
      );
    }
  }

  void _connect({required bool isAtOnce}) {
    final connection = ++_connection;
    final messages = _Messages(onChange);
    int? openedAt;
    void end([Object? error]) {
      if (connection != _connection) {
        return;
      }
      close();
      final wait = _waitAfter(error, openedAt);
      _notBefore = wait == null ? null : FireweaveRuntime.debugClock() + wait;
      _schedule(isAtOnce: false);
    }

    void hear() {
      _timer?.cancel();
      _timer = Timer(_silence, end);
    }

    hear();
    try {
      final subscription = connect().listen(
        (text) {
          if (connection != _connection) {
            return;
          }
          hear();
          if (openedAt == null) {
            openedAt = FireweaveRuntime.debugClock();
            onOpen(isAtOnce);
          }
          messages.add(text);
        },
        onError: end,
        onDone: end,
        cancelOnError: true,
      );
      if (connection == _connection) {
        _subscription = subscription;
      } else {
        _cancel(subscription);
      }
    } on Object catch (error) {
      end(error); // a transport of the app that throws
    }
  }

  /// Milliseconds until the next try, or `null` for never (ST-5, ST-7).
  int? _waitAfter(Object? error, int? openedAt) {
    final refusal = error is StreamRefused ? error : null;
    final wasUseful =
        openedAt != null &&
        FireweaveRuntime.debugClock() - openedAt >= _silence.inMilliseconds;
    if (wasUseful || refusal != null && _isStopping(refusal)) {
      return (random() * _reopenMs).round();
    }
    onUnavailable(switch (refusal?.statusCode) {
      200 => 'the answer is not a stream',
      final int status => 'HTTP $status',
      null when openedAt == null => 'no answer',
      null => 'the connection ends at once',
    });
    return const <int>[400, 401, 404].contains(refusal?.statusCode)
        ? null
        : _retryMinMs + (random() * (_retryMaxMs - _retryMinMs)).round();
  }

  static bool _isStopping(StreamRefused refusal) {
    try {
      final body = jsonDecode(refusal.body);
      return body is Map && body['error'] == 'SERVER_STOPPING';
    } on FormatException {
      return false;
    }
  }

  static void _cancel(StreamSubscription<String>? subscription) {
    if (subscription != null) {
      // An error of a transport must not end the process.
      unawaited(
        Future<void>.sync(subscription.cancel).then((_) {}, onError: (_) {}),
      );
    }
  }
}

/// Reads server-sent events: `event: change` with `{ keys?, spreadMs }`.
final class _Messages {
  _Messages(this._onChange);

  final void Function(Set<String>? keys, Duration spread) _onChange;
  String _rest = '';
  String _event = '';
  String _data = '';

  void add(String text) {
    final lines = '$_rest$text'.split('\n');
    _rest = lines.removeLast();
    for (final raw in lines) {
      final line = raw.endsWith('\r') ? raw.substring(0, raw.length - 1) : raw;
      if (line.isEmpty) {
        final data = _data;
        final isChange = _event == 'change';
        _event = _data = '';
        if (isChange) {
          _change(data);
        }
      } else if (line.startsWith('event:')) {
        _event = line.substring(6).trim();
      } else if (line.startsWith('data:')) {
        _data += line.substring(5);
      }
    }
  }

  /// Data that cannot be read means that everything can be different.
  void _change(String data) {
    Object? message;
    try {
      message = jsonDecode(data);
    } on FormatException {
      message = null;
    }
    final keys = message is Map ? message['keys'] : null;
    final spread = message is Map ? message['spreadMs'] : null;
    _onChange(
      keys is List && keys.every((key) => key is String)
          ? keys.cast<String>().toSet()
          : null,
      Duration(
        milliseconds: spread is num && spread > 0
            ? math.min(spread, _hourMs).round()
            : 0,
      ),
    );
  }
}
