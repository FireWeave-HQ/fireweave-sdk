/// The loads after the first one that a start profile makes by itself: at a
/// timer, when a person sees the app again, when the network is back
/// (`spec/result-cache.md` section 7), and after a message of the stream
/// (section 8).
library;

import 'dart:async';

import 'package:fireweave/fireweave.dart';

import 'change_stream.dart';

final class KeepFresh {
  KeepFresh({
    required this.interval,
    required this.load,
    required this.settled,
    required bool isVisible,
    required bool hasFailed,
    required this.random,
    Stream<String> Function()? connect,
    void Function(String why)? onNoStream,
  }) : _isVisible = isVisible,
       _hasFailed = hasFailed {
    _startTimer(interval);
    if (connect != null) {
      _stream = ChangeStream(
        connect: connect,
        random: random,
        onOpen: _onStreamOpen,
        onChange: _onStreamChange,
        onUnavailable: onNoStream ?? (_) {},
      );
    }
    if (isVisible) {
      _stream?.open();
    }
  }

  /// Zero or less: no timer.
  final Duration interval;

  /// Loads these control points, or all.
  final Future<void> Function(Set<String>? keys) load;

  /// Completes after the identity changes that are under way.
  final Future<void> Function() settled;

  /// A number from 0 to 1.
  final double Function() random;
  ChangeStream? _stream;

  bool _isVisible;
  bool _hasFailed;
  bool _isClosed = false;
  Timer? _timer;

  /// Wall-clock milliseconds of the last load of all control points.
  int _loadedAt = FireweaveRuntime.debugClock();

  /// A load that nobody could see was left out.
  bool _isDue = false;
  bool _isLoading = false;

  /// The network came back while a load ran.
  bool _isNetworkBack = false;

  /// What the next load asks for: all, or these control points.
  bool _needsAll = false;
  Set<String> _named = <String>{};

  /// The random time after a message.
  Timer? _spread;

  /// After each load, whatever started it.
  void onLoad(LoadOutcome outcome) {
    _hasFailed = !outcome.ok;
    if (outcome.all) {
      _loadedAt = FireweaveRuntime.debugClock();
      _isDue = false;
      _startTimer(interval);
    }
  }

  void setForeground(bool isForeground) {
    if (isForeground == _isVisible || _isClosed) {
      return;
    }
    _isVisible = isForeground;
    if (!isForeground) {
      _timer?.cancel();
      _stream?.close();
      return;
    }
    final age = Duration(
      milliseconds: FireweaveRuntime.debugClock() - _loadedAt,
    );
    // With a stream always: a message can be lost.
    if (_stream != null ||
        _isDue ||
        interval > Duration.zero && (age.isNegative || age >= interval)) {
      _loadAll();
    } else {
      _startTimer(interval - age);
    }
    _stream?.open();
  }

  void networkAvailable() {
    _isNetworkBack = _isLoading;
    if (_hasFailed) {
      _loadAll();
    }
  }

  void close() {
    _isClosed = true;
    _timer?.cancel();
    _spread?.cancel();
    _stream?.close();
  }

  void _onStreamOpen(bool isAtOnce) {
    // An opening at once missed no message since the last load, or since the
    // load that runs (ST-4).
    if (!isAtOnce || _hasFailed && !_isLoading) {
      _loadAll();
    }
  }

  void _onStreamChange(Set<String>? keys, Duration spread) {
    if (keys == null) {
      _needsAll = true;
    } else {
      _named.addAll(keys);
    }
    _spread ??= Timer(spread * random(), () => unawaited(_run()));
  }

  void _startTimer(Duration wait) {
    _timer?.cancel();
    if (interval > Duration.zero && _isVisible && !_isClosed) {
      _timer = Timer(wait, _loadAll);
    }
  }

  void _loadAll() {
    _needsAll = true;
    unawaited(_run());
  }

  /// One load at a time; what is needed while it runs is one load after it. It
  /// waits for the identity changes, and they never wait for it: their load
  /// makes its answer count for nothing.
  Future<void> _run() async {
    _spread?.cancel();
    _spread = null;
    if (_isLoading) {
      return;
    }
    _isLoading = true;
    while ((_needsAll || _named.isNotEmpty) && _spread == null && !_isClosed) {
      await settled();
      final keys = _needsAll ? null : _named;
      _needsAll = false;
      _named = <String>{};
      if (_isVisible && !_isClosed) {
        await load(keys);
        _needsAll |= _isNetworkBack && _hasFailed;
        _isNetworkBack = false;
      } else {
        _isDue = true;
      }
    }
    _isLoading = false;
    // A load whose target changed says nothing to onLoad.
    if (_timer?.isActive != true) {
      _startTimer(interval);
    }
  }
}
