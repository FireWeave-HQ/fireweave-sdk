/// The options about results (`spec/result-cache.md` section 2).
library;

/// How long last known results are used when a call to fw-server fails, and
/// how much of them is stored. A value that is not set has its default.
final class FireweaveCacheOptions {
  const FireweaveCacheOptions({
    this.disabled = false,
    this.maxAge,
    this.maxAgeFor,
    this.maxBytes,
  });

  /// After a failed call reads give your default, not the last known results,
  /// and nothing goes to the `resultStore`. Default `false`.
  final bool disabled;

  /// How long a result is used after a failed call: 1 minute to 30 days, and
  /// more than `refreshInterval`. Default 24 hours, or two `refreshInterval`
  /// if that is more.
  final Duration? maxAge;

  /// Another [maxAge] for single control points, by key.
  final Map<String, Duration>? maxAgeFor;

  /// The largest text for the `resultStore`, in bytes. Larger results stay in
  /// memory only. Default 1,000,000 in an app and 10,000,000 on a server.
  final int? maxBytes;
}

/// The options with their defaults, and one text in [problems] for each wrong
/// value: its default applies in an app, a server does not start (RC-10).
final class ResolvedResults {
  const ResolvedResults({
    required this.refreshInterval,
    required this.stream,
    required this.disabled,
    required this.maxAge,
    required this.maxAgeFor,
    required this.maxBytes,
    this.signature = const <String>[],
    this.problems = const <String>[],
  });

  /// Zero or less: no timer.
  final Duration refreshInterval;
  final bool stream;
  final bool disabled;
  final Duration maxAge;
  final Map<String, Duration> maxAgeFor;
  final int maxBytes;

  /// The options that are set, for the comparison of a second start (SP-20).
  final List<String> signature;
  final List<String> problems;
}

const Duration _day = Duration(hours: 24);

/// [refreshInterval] has no limits here: 3.1 accepts each value on a server
/// (RC-7).
ResolvedResults resolveResults({
  required Duration refreshInterval,
  required bool stream,
  required FireweaveCacheOptions? cache,
  required int defaultMaxBytes,
}) {
  final problems = <String>[];
  Duration? age(String name, Duration? value) {
    if (value == null ||
        value >= const Duration(minutes: 1) && value <= _day * 30) {
      return value;
    }
    problems.add('$name must be from 1 minute to 30 days');
    return null;
  }

  var maxAge = age('cache.maxAge', cache?.maxAge);
  if (maxAge != null && maxAge <= refreshInterval) {
    problems.add(
      'cache.maxAge must be more than refreshInterval, or a result is too old '
      'at its first failed refresh',
    );
    maxAge = null;
  }
  final maxAgeFor = <String, Duration>{};
  for (final MapEntry(:key, :value)
      in (cache?.maxAgeFor ?? const <String, Duration>{}).entries) {
    final valid = age("cache.maxAgeFor['$key']", value);
    if (valid != null) {
      maxAgeFor[key] = valid;
    }
  }
  var maxBytes = cache?.maxBytes ?? defaultMaxBytes;
  if (maxBytes < 1) {
    problems.add('cache.maxBytes must be 1 or more');
    maxBytes = defaultMaxBytes;
  }
  final twoIntervals = refreshInterval * 2;
  final keys = <String>[...?cache?.maxAgeFor?.keys]..sort();
  return ResolvedResults(
    refreshInterval: refreshInterval,
    stream: stream,
    disabled: cache?.disabled ?? false,
    maxAge: maxAge ?? (twoIntervals > _day ? twoIntervals : _day),
    maxAgeFor: maxAgeFor,
    maxBytes: maxBytes,
    signature: <String>[
      if (stream) 'stream',
      if (cache?.disabled ?? false) 'cacheDisabled',
      if (cache?.maxAge != null) 'maxAge=${cache?.maxAge}',
      for (final key in keys) 'maxAgeFor[$key]=${cache?.maxAgeFor?[key]}',
      if (cache?.maxBytes != null) 'maxBytes=${cache?.maxBytes}',
    ],
    problems: problems,
  );
}
