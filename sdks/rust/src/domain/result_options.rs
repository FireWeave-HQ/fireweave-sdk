//! The options of the results in memory and of the change stream
//! (`spec/result-cache.md` section 2).

use std::collections::BTreeMap;
use std::time::Duration;

use super::errors::FireweaveError;
use super::validation::validate_control_point_key;

/// How reads use results from memory. `ResultOptions::default()` is what
/// 3.1 does: one call for each read.
///
/// ```
/// use fireweave::{CacheOptions, ResultOptions};
/// use std::time::Duration;
///
/// let options = ResultOptions::default()
///     .with_refresh_interval(Duration::from_secs(30))
///     .with_stream(true)
///     .with_cache(CacheOptions::default().with_max_entries(50_000));
/// # let _ = options;
/// ```
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct ResultOptions {
    pub(crate) refresh_interval: Option<Duration>,
    pub(crate) stream: bool,
    cache: CacheOptions,
}

impl ResultOptions {
    /// How long a read uses a result from memory. Zero is the default: one
    /// call for each read (30 seconds with `stream`). Otherwise 30 seconds to
    /// 24 hours: a change then arrives at the first read after that time, or
    /// sooner with `stream`.
    pub fn with_refresh_interval(mut self, interval: Duration) -> Self {
        self.refresh_interval = Some(interval);
        self
    }

    /// Keep one connection to fw-server that announces each change, so a
    /// result is asked again about 1 second after its change. It also sets
    /// `refresh_interval` to 30 seconds, if you do not. Off by default.
    pub fn with_stream(mut self, stream: bool) -> Self {
        self.stream = stream;
        self
    }

    /// The limits of the results in memory, which reads use when a call
    /// fails.
    pub fn with_cache(mut self, cache: CacheOptions) -> Self {
        self.cache = cache;
        self
    }
}

/// The limits of the results in memory.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct CacheOptions {
    disabled: bool,
    max_age: Option<Duration>,
    max_age_for: BTreeMap<String, Duration>,
    max_entries: Option<usize>,
    max_bytes: Option<usize>,
}

impl CacheOptions {
    /// Keep no results: each read is a call, and after a failed call it gives
    /// your default. Not with `refresh_interval` or `stream`. Default false.
    pub fn with_disabled(mut self, disabled: bool) -> Self {
        self.disabled = disabled;
        self
    }

    /// How long a result is used after a failed call. Default 24 hours, or
    /// two `refresh_interval` if that is more; 1 minute to 30 days, and more
    /// than `refresh_interval`.
    pub fn with_max_age(mut self, max_age: Duration) -> Self {
        self.max_age = Some(max_age);
        self
    }

    /// Another `max_age` for one control point.
    pub fn with_max_age_for(mut self, key: impl Into<String>, max_age: Duration) -> Self {
        self.max_age_for.insert(key.into(), max_age);
        self
    }

    /// Number of results in memory: one for each target (with its
    /// attributes) and control point. Default 10,000: about 50 users with 200
    /// control points each (the list of a `for_target` call is one more).
    pub fn with_max_entries(mut self, max_entries: usize) -> Self {
        self.max_entries = Some(max_entries);
        self
    }

    /// Size of the results in memory. Default 10,000,000.
    pub fn with_max_bytes(mut self, max_bytes: usize) -> Self {
        self.max_bytes = Some(max_bytes);
        self
    }
}

const MINUTE: Duration = Duration::from_secs(60);
const DAY: Duration = Duration::from_secs(24 * 60 * 60);

/// The shortest refresh interval, the one of `stream` alone, and the wait
/// after a failed call.
pub(crate) const SHORTEST_REFRESH: Duration = Duration::from_secs(30);

/// [`ResultOptions`] after the check, with each default filled in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResultLimits {
    pub(crate) refresh_interval: Duration,
    pub(crate) max_age: Duration,
    pub(crate) max_age_for: BTreeMap<String, Duration>,
    pub(crate) max_entries: usize,
    pub(crate) max_bytes: usize,
}

impl ResultOptions {
    /// RC-10, RC-30: a value outside the limits is a `Configuration` error
    /// that names the option.
    pub(crate) fn limits(&self) -> Result<ResultLimits, FireweaveError> {
        let mut problems = Vec::new();
        let mut range = |name: &str, value: Duration, min: Duration, max: Duration| {
            if value < min || value > max {
                problems.push(format!("{name} must be from {min:?} to {max:?}"));
            }
        };
        let refresh_interval = self.refresh_interval.unwrap_or(if self.stream {
            SHORTEST_REFRESH
        } else {
            Duration::ZERO
        });
        if !refresh_interval.is_zero() {
            range(
                "refresh_interval (if not zero)",
                refresh_interval,
                SHORTEST_REFRESH,
                DAY,
            );
        }
        let cache = &self.cache;
        if let Some(max_age) = cache.max_age {
            range("cache.max_age", max_age, MINUTE, 30 * DAY);
        }
        for (key, max_age) in &cache.max_age_for {
            range(
                &format!("cache.max_age_for[{key:?}]"),
                *max_age,
                MINUTE,
                30 * DAY,
            );
        }
        if cache
            .max_age_for
            .keys()
            .any(|key| validate_control_point_key(key).is_err())
        {
            problems.push("cache.max_age_for has a key that is not a control point key".into());
        }
        if cache.max_age.is_some_and(|age| age <= refresh_interval) {
            problems.push(
                "cache.max_age must be more than refresh_interval, or a result is too old at its first failed refresh"
                    .into(),
            );
        }
        if cache.disabled && !refresh_interval.is_zero() {
            problems.push(
                "cache.disabled does not work with refresh_interval or stream, which need results in memory"
                    .into(),
            );
        }
        for (name, value) in [
            ("max_entries", cache.max_entries),
            ("max_bytes", cache.max_bytes),
        ] {
            if value == Some(0) {
                problems.push(format!("cache.{name} must be 1 or more"));
            }
        }
        if !problems.is_empty() {
            let message = format!("[fireweave] {}.", problems.join("; "));
            return Err(FireweaveError::configuration(message, true));
        }
        Ok(ResultLimits {
            refresh_interval,
            max_age: cache.max_age.unwrap_or(DAY.max(2 * refresh_interval)),
            max_age_for: cache.max_age_for.clone(),
            max_entries: cache.max_entries.unwrap_or(10_000),
            // Zero: nothing fits (RC-23).
            max_bytes: match cache.disabled {
                true => 0,
                false => cache.max_bytes.unwrap_or(10_000_000),
            },
        })
    }
}

impl ResultOptions {
    /// The same options with each default written out, so that two starts
    /// with the same meaning are equal (SP-20).
    pub(crate) fn with_defaults(&self) -> Result<ResultOptions, FireweaveError> {
        let limits = self.limits()?;
        Ok(ResultOptions {
            refresh_interval: Some(limits.refresh_interval),
            stream: self.stream,
            cache: CacheOptions {
                disabled: self.cache.disabled,
                max_age: Some(limits.max_age),
                max_age_for: limits.max_age_for,
                max_entries: Some(limits.max_entries),
                // `disabled` makes it zero, which is no valid option.
                max_bytes: Some(limits.max_bytes.max(1)),
            },
        })
    }

    /// ST-10: with an explicit zero there is no result to refresh. The line
    /// to log instead of a stream.
    pub(crate) fn useless_stream(&self) -> Option<&'static str> {
        (self.stream && self.refresh_interval == Some(Duration::ZERO)).then_some(
            "[fireweave] stream has no effect with a refresh_interval of zero, because each read already asks fw-server. Remove refresh_interval, or set it to 30 seconds or more.",
        )
    }
}
