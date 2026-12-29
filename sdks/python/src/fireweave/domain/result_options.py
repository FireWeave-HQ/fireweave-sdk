"""The options of the result cache and the change stream (spec/result-cache.md section 2)."""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import timedelta
from typing import Any, List, Mapping, Optional

from .errors import ConfigurationError
from .validation import Validated, validate_control_point_key

__all__ = ["CacheOptions", "ResultOptions", "validate_result_options"]

#: The shortest refresh interval, the one of ``stream`` alone, and the wait after a failed call.
SHORTEST_REFRESH = timedelta(seconds=30)

_MINUTE = timedelta(minutes=1)
_DAY = timedelta(days=1)


@dataclass(frozen=True)
class CacheOptions:
    """The limits of the results in memory, which reads use when a call fails.
    ``None`` is the default."""

    #: How long a result is used after a failed call. Default 24 hours, or two ``refresh_interval``
    #: if that is more; 1 minute to 30 days, and more than ``refresh_interval``.
    max_age: Optional[timedelta] = None
    #: Another ``max_age`` for single control points, by key.
    max_age_for: Optional[Mapping[str, timedelta]] = None
    #: Number of results: one for each target (with its attributes) and control point.
    #: Default 10,000: about 50 users with 200 control points each.
    max_entries: Optional[int] = None
    #: Size of the results. Default 10,000,000.
    max_bytes: Optional[int] = None
    #: Keep no results: each read is a call, and after a failed call it gives your default.
    #: Not with ``refresh_interval`` or ``stream``.
    disabled: bool = False


@dataclass(frozen=True)
class ResultOptions:
    """The checked options, with the refresh interval that applies."""

    refresh_interval: timedelta = timedelta(0)
    stream: bool = False
    cache: CacheOptions = CacheOptions()
    #: The one line to log for ``stream=True`` with an explicit 0: there is no result to refresh (ST-10).
    warning: Optional[str] = None


def validate_result_options(options: Mapping[str, Any]) -> Validated[ResultOptions]:
    """RC-10: a value outside the limits is a Configuration error that names
    the option. Reads ``refresh_interval``, ``stream`` and ``cache``."""
    problems: List[str] = []

    def check_time(name: str, value: Any, low: timedelta, high: timedelta) -> None:
        if not isinstance(value, timedelta) or not low <= value <= high:
            problems.append(f"{name} must be a timedelta from {low} to {high}")

    def check_count(name: str, value: Any) -> None:
        if not isinstance(value, int) or isinstance(value, bool) or value < 1:
            problems.append(f"{name} must be a whole number, 1 or more")

    given = options.get("refresh_interval")
    stream = options.get("stream", False)
    cache = options.get("cache")
    if not isinstance(stream, bool):
        problems.append("stream must be True or False")
    if given is not None and given != timedelta(0):
        check_time("refresh_interval (if not 0)", given, SHORTEST_REFRESH, _DAY)
    if cache is None:
        cache = CacheOptions()
    elif not isinstance(cache, CacheOptions):
        problems.append("cache must be a fireweave.CacheOptions")
        cache = CacheOptions()
    if cache.max_age is not None:
        check_time("cache.max_age", cache.max_age, _MINUTE, 30 * _DAY)
    if cache.max_age_for is not None and not isinstance(cache.max_age_for, Mapping):
        problems.append("cache.max_age_for must be a mapping of control point keys to timedelta")
    elif cache.max_age_for is not None:
        # A copy: a later change of the caller's mapping has no effect.
        cache = replace(cache, max_age_for=dict(cache.max_age_for))
        for key, value in cache.max_age_for.items():
            if not validate_control_point_key(key).ok:
                problems.append("cache.max_age_for has a key that is not a control point key")
            check_time(f"cache.max_age_for[{key!r}]", value, _MINUTE, 30 * _DAY)
    if cache.max_entries is not None:
        check_count("cache.max_entries", cache.max_entries)
    if cache.max_bytes is not None:
        check_count("cache.max_bytes", cache.max_bytes)

    interval = given if given is not None else SHORTEST_REFRESH if stream else timedelta(0)
    if not isinstance(cache.disabled, bool):
        problems.append("cache.disabled must be True or False")
    elif cache.disabled and interval:
        problems.append("cache.disabled does not work with refresh_interval or stream, which need results in memory")
    if not problems and cache.max_age is not None and interval >= cache.max_age:
        problems.append(
            "cache.max_age must be more than refresh_interval, or a result is too old at its first failed refresh"
        )
    if problems:
        return Validated(ok=False, error=ConfigurationError(f"[fireweave] {'; '.join(problems)}.", init_fatal=True))
    warning = None
    if stream and not interval:
        stream = False
        warning = (
            "[fireweave] stream=True has no effect with refresh_interval 0, because each read already asks "
            "fw-server. Remove refresh_interval, or set it to 30 seconds or more."
        )
    return Validated(ok=True, value=ResultOptions(interval, stream, cache, warning))
