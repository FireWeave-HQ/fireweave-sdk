/// The loads after the first one that a start profile makes by itself: at a
/// timer, when a person sees the app again and when the network is back
/// (`spec/result-cache.md` section 7).
library;

import 'dart:async';

import 'package:fireweave/fireweave.dart';

final class KeepFresh {
  KeepFresh({
    required this.interval,
    required this.load,
    required this.settled,
    required bool isVisible,
    required bool hasFailed,
  }) : _isVisible = isVisible,
       _hasFailed = hasFailed {
    _startTimer(interval);
  }

  /// Zero or less: no timer.
  final Duration interval;

  /// Loads all control points.
  final Future<void> Function() load;

  /// Completes after the identity changes that are under way.
  final Future<void> Function() settled;

  bool _isVisible;
  bool _hasFailed;
  bool _isClosed = false;
  Timer? _timer;

  /// Wall-clock milliseconds of the last load of all control points.
  int _loadedAt = FireweaveRuntime.debugClock();

  /// A load that nobody could see was left out.
  bool _isDue = false;
  bool _isNeeded = false;
  bool _isLoading = false;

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
      return;
    }
    final age = Duration(
      milliseconds: FireweaveRuntime.debugClock() - _loadedAt,
    );
    if (_isDue ||
        interval > Duration.zero && (age.isNegative || age >= interval)) {
      _loadAll();
    } else {
      _startTimer(interval - age);
    }
  }

  void networkAvailable() {
    if (_hasFailed) {
      _loadAll();
    }
  }

  void close() {
    _isClosed = true;
    _timer?.cancel();
  }

  void _startTimer(Duration wait) {
    _timer?.cancel();
    if (interval > Duration.zero && _isVisible && !_isClosed) {
      _timer = Timer(wait, _loadAll);
    }
  }

  void _loadAll() {
    _isNeeded = true;
    unawaited(_run());
  }

  /// One load at a time; what is needed while it runs is one load after it. It
  /// waits for the identity changes, and they never wait for it: their load
  /// makes its answer count for nothing.
  Future<void> _run() async {
    if (_isLoading) {
      return;
    }
    _isLoading = true;
    while (_isNeeded && !_isClosed) {
      await settled();
      _isNeeded = false;
      if (_isVisible && !_isClosed) {
        await load();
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
