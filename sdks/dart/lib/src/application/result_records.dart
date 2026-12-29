/// The last known results: in memory ([KnownResult]), and in the store that
/// the app gives ([ResultRecords], `spec/result-cache.md` RC-33).
library;

import 'dart:async';
import 'dart:convert';

import '../domain/decision.dart';
import '../domain/types.dart';
import 'ports.dart';

/// One result of the current target.
class KnownResult {
  const KnownResult(
    this.resolution, {
    required this.at,
    required this.load,
    this.isKept = false,
  });

  /// `null`: fw-server said that the control point does not exist.
  final AdapterResolution? resolution;

  /// Wall-clock milliseconds of its answer.
  final int at;

  /// The number of its load; 0 for a result from the store.
  final int load;

  /// The last answer said nothing about it (RC-11).
  final bool isKept;
}

class _Write {
  _Write(this.results);

  Map<String, KnownResult> results;
}

/// One record in a [ResultStore] of the app.
///
/// Writes and deletes run one after the other, so a slow write never brings a
/// record back after a sign-out. Nobody waits for them, and no error of the
/// store gets out.
class ResultRecords {
  ResultRecords(
    this._store, {
    required this.idOf,
    required this.maxBytes,
    required this.onTooLarge,
  });

  /// Always with `onTimeout`: a store can wait for the app, which waits for
  /// this read. For the stack trace of a `TimeoutException` the VM follows that
  /// circle without an end, and the isolate freezes.
  static const Duration _readLimit = Duration(seconds: 2);

  /// By store, not by client: a client that starts after a shutdown must wait
  /// for the last write of the one before.
  static final Expando<Future<void>> _queues = Expando<Future<void>>();

  final ResultStore _store;

  /// Names the key, endpoint, environment and target of a record. It is stored,
  /// so it must not contain them as text.
  final String Function(String targetingKey) idOf;
  final int maxBytes;
  final void Function() onTooLarge;

  /// The write that did not start yet. A newer one takes its place.
  _Write? _waiting;

  void _enqueue(Future<void> Function() step) => _enqueueOn(_store, step);

  /// Deletes the record that an earlier start left in [store].
  static void deleteFrom(ResultStore store) => _enqueueOn(store, store.delete);

  static void _enqueueOn(ResultStore store, Future<void> Function() step) {
    _queues[store] = (_queues[store] ?? Future<void>.value())
        .then((_) => step())
        .then((_) {}, onError: (Object _) {});
  }

  /// The stored results of [targetingKey]; `null` when there are none, or when
  /// the store fails or does not answer in time.
  Future<Map<String, KnownResult>?> read(String targetingKey) async {
    Future<String?> text() async {
      await _queues[_store];
      return _store.read();
    }

    try {
      final record = _recordOf(
        await text().timeout(_readLimit, onTimeout: () => null),
        targetingKey,
      );
      return record == null
          ? null
          : <String, KnownResult>{
              for (final entry in (record['results'] as Map).entries)
                entry.key as String: _decode(entry.value as Map),
            };
    } on Object {
      return null;
    }
  }

  /// Deletes the record, unless it is of [targetingKey]: that person can come
  /// back after a start without a network.
  void keepOnly(String targetingKey) {
    _waiting = null;
    _enqueue(() async {
      try {
        final text = await _store.read().timeout(
          _readLimit,
          onTimeout: () => '', // no record
        );
        if (text == null || _recordOf(text, targetingKey) != null) {
          return;
        }
      } on Object {
        // Whose record it is, is not known: delete it.
      }
      await _store.delete();
    });
  }

  void write(String targetingKey, Map<String, KnownResult> results) {
    final waiting = _waiting;
    if (waiting != null) {
      waiting.results = results;
      return;
    }
    final write = _waiting = _Write(results);
    _enqueue(() async {
      if (!identical(write, _waiting)) {
        return; // the target changed
      }
      _waiting = null;
      final text = jsonEncode(<String, Object?>{
        'v': 1,
        'id': idOf(targetingKey),
        'results': <String, Object?>{
          for (final entry in write.results.entries)
            if (entry.value.resolution != null) entry.key: _encode(entry.value),
        },
      });
      if (utf8ByteLength(text) <= maxBytes) {
        return _store.write(text);
      }
      onTooLarge();
      // An older record would give values that are not the last known ones.
      return _store.delete();
    });
  }

  Map<Object?, Object?>? _recordOf(String? text, String targetingKey) {
    final record = text == null ? null : jsonDecode(text);
    return record is Map &&
            record['v'] == 1 &&
            record['id'] == idOf(targetingKey)
        ? record
        : null;
  }
}

Map<String, Object?> _encode(KnownResult result) => <String, Object?>{
  ...result.resolution!.toJson(),
  'at': result.at,
};

KnownResult _decode(Map<Object?, Object?> json) => KnownResult(
  AdapterResolution(
    found: json['found'] as bool,
    enabled: json['enabled'] as bool?,
    value: json['value'],
    variant: json['variant'] as String?,
    reason: DecisionReason.fromWireName('${json['reason']}'),
    reasonCode: json['reasonCode'] as String?,
    version: json['version'] as int?,
    vendorControlPointId: json['vendorControlPointId'] as int?,
    payload: json['payload'],
  ),
  at: json['at'] as int,
  load: 0,
);
