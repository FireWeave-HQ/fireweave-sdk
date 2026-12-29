"""Keeps the results of fw-server in memory (spec/result-cache.md). It stands
between the runtime and a backend adapter.

With ``refresh_interval`` 0, the default, each read is still one call, and the
cache only gives the last known result when a call fails.

One lock guards all state and is never held during a call. Nothing here raises
for a failed call: errors are values.
"""

from __future__ import annotations

import copy
import json
import os
import weakref
from collections import OrderedDict
from threading import Event, RLock, get_ident
from time import monotonic
from typing import Any, Callable, Dict, List, NamedTuple, Optional, Protocol, Sequence, Set, Tuple, Union

from ..domain.context import EvaluationContext
from ..domain.errors import ControlPointNotFoundError, ErrorKind, FireweaveError, InternalError
from ..domain.result_options import SHORTEST_REFRESH, ResultOptions
from .ports import FlagResolution, TargetResolver

__all__ = ["ResultCache"]

_WAIT_S = SHORTEST_REFRESH.total_seconds()
_DEFAULT_MAX_AGE_S = 24 * 60 * 60.0
_DEFAULT_MAX_ENTRIES = 10_000
_DEFAULT_MAX_BYTES = 10_000_000

#: The call was not made, or its failure says nothing about fw-server. Every other error is a failed call (RC-11).
_NOT_A_FAILED_CALL = frozenset(
    {
        ErrorKind.INVALID_CONTEXT,
        ErrorKind.NOT_READY,
        ErrorKind.ALREADY_CLOSED,
        ErrorKind.CONFIGURATION,
        ErrorKind.UNSUPPORTED_CAPABILITY,
    }
)

#: The place of the server beside the control points in the state of the waits. It is no valid control point key.
_SERVER = "\0"
#: The place of the call for all control points, and the key of the list that it brings.
_ALL = ""

#: A result of fw-server that says that the control point does not exist.
_NOT_FOUND = "null"

#: One result as JSON, so a caller that changes its object cannot change the cache, and whether it is
#: only the last known one; or why there is none.
_Known = Union[Tuple[str, bool], FireweaveError]
#: What one question gives: a result, or for all control points the results and what every other one gives.
_Outcome = Union[_Known, Tuple[Dict[str, _Known], _Known]]


class _Entry(NamedTuple):
    text: str
    #: When the answer arrived.
    at: float
    #: The number of the call that brought it.
    call: int


class _Wait(NamedTuple):
    """Reads give last known results without a call until ``at`` is 30 seconds ago (RC-15)."""

    at: float
    #: A later stream message ends it.
    since: int
    error: FireweaveError
    #: The target whose read asks fw-server while the others wait again.
    asks: Optional[str] = None


class _Call:
    """A call that is on its way. Other reads of the same result can wait for it."""

    def __init__(self, number: int) -> None:
        self.number = number
        self.thread = get_ident()
        self.done = Event()
        self.outcome: Any = None


class _Stream(Protocol):
    def start(self) -> None: ...

    def close(self) -> None: ...


class ResultCache:
    def __init__(
        self,
        adapter: Any,
        options: ResultOptions = ResultOptions(),
        *,
        on_failed_call: Optional[Callable[[ErrorKind], None]] = None,
    ) -> None:
        limits = options.cache
        self._adapter = adapter
        self._on_failed_call = on_failed_call
        self._refresh_s = options.refresh_interval.total_seconds()
        self._max_age_s = (
            limits.max_age.total_seconds()
            if limits.max_age is not None
            else max(_DEFAULT_MAX_AGE_S, 2 * self._refresh_s)
        )
        self._max_age_for_s = {key: age.total_seconds() for key, age in (limits.max_age_for or {}).items()}
        self._max_entries = limits.max_entries or _DEFAULT_MAX_ENTRIES
        # 0: nothing fits (RC-23).
        self._max_bytes = 0 if limits.disabled else limits.max_bytes or _DEFAULT_MAX_BYTES
        self._stream: Optional[_Stream] = None
        #: Called in a forked child too: the runtime has a lock of its own.
        self.on_fork: Callable[[], None] = lambda: None
        self._empty()
        _CACHES.add(self)

    def _empty(self) -> None:
        """The state of a new cache, also in a forked child: there the lock can be held for ever, and
        the threads of the open calls do not exist."""
        #: Reentrant, so a signal handler that reads cannot block its own thread.
        self._lock = RLock()
        #: By target and control point. The result that was not refreshed for the longest time is first.
        self._entries: "OrderedDict[Tuple[str, str], _Entry]" = OrderedDict()
        #: The control points of each target in ``_entries``.
        self._targets: Dict[str, Set[str]] = {}
        self._open_calls: Dict[Tuple[str, str], _Call] = {}
        self._bytes = 0
        #: Numbers calls, stream messages and deletions in one order.
        self._counter = 0
        #: The last message for one key, for all keys, and for anything.
        self._changed: Dict[str, int] = {}
        self._changed_all = 0
        self._changed_any = 0
        self._cleared = 0
        #: By place (a control point, _ALL or _SERVER), after a first failure until a success there: the
        #: wait of all targets, or None before the first failure of a second target.
        self._outages: Dict[str, Optional[_Wait]] = {}
        #: By target and place: the wait of the one target. It stays when it is over, until a success:
        #: its last call failed.
        self._own_waits: Dict[Tuple[str, str], _Wait] = {}
        self._stream_of_parent = False

    # -- what the runtime calls -----------------------------------------------

    def resolve(self, control_point_key: str, context: EvaluationContext) -> Union[FlagResolution, FireweaveError]:
        def send() -> str:
            try:
                return _encode(self._adapter.resolve(control_point_key, context))
            except ControlPointNotFoundError as error:
                if _says_nothing(error):
                    raise
                return _NOT_FOUND

        return _decode(self._read(_target_id(context), control_point_key, send))

    def resolve_all(self, context: EvaluationContext) -> TargetResolver:
        """All control points of one target. The list of their keys is one more entry, with the key _ALL."""

        def send() -> Tuple[Dict[str, str], bool]:
            answer = self._adapter.resolve_all(context)
            said = {}
            for key, result in answer.results.items():
                if not isinstance(result, FireweaveError):
                    said[key] = _encode(result)
                elif not _says_nothing(result):
                    said[key] = _NOT_FOUND
            return said, _says_nothing(answer.miss)

        results, miss = self._read(_target_id(context), _ALL, send)
        return lambda control_point_key: _decode(results.get(control_point_key, miss))

    def follow(self, stream: _Stream) -> None:
        """Open the change stream. It belongs to this cache."""
        self._stream = stream
        stream.start()

    def shutdown(self) -> None:
        if self._stream is not None:
            self._stream.close()

    # -- what the stream calls ------------------------------------------------

    def invalidate(self, keys: Optional[Sequence[str]] = None) -> None:
        """These results, or all, are not new any more. fw-server is there: this also ends each wait."""
        with self._lock:
            self._changed_any = self._next()
            self._outages.clear()
            if keys is None:
                self._changed_all = self._changed_any
                self._changed.clear()
            else:
                self._changed.update(dict.fromkeys(keys, self._changed_any))

    def clear(self) -> None:
        """RC-12: after a 401 no result may stay, also not one that is still on its way."""
        with self._lock:
            self._entries.clear()
            self._targets.clear()
            self._outages.clear()
            self._own_waits.clear()
            self._bytes = 0
            self._cleared = self._next()

    # -- one question ---------------------------------------------------------

    def _read(self, target: str, key: str, send: Callable[[], Any]) -> Any:
        if self._stream_of_parent:
            self._open_own_stream()
        call: Optional[_Call] = None
        try:
            with self._lock:
                changed = self._changed_any if key == _ALL else max(self._changed_all, self._changed.get(key, 0))
                entry = self._entries.get((target, key))
                if entry is not None:
                    if entry.call > changed and monotonic() - entry.at < self._refresh_s:
                        fresh = self._listed(target, entry) if key == _ALL else (entry.text, False)
                        if fresh is not None:
                            return fresh
                    waiting = self._waiting(target, key)
                    if waiting is not None:
                        return self._last_known(target, key, waiting)
                other = self._open_calls.get((target, key))
                # RC-16. A read inside the call itself (a signal handler) must not wait for it.
                if other is None or other.number <= changed or other.thread == get_ident():
                    call = _Call(self._next())
                    if self._refresh_s > 0:
                        self._open_calls[(target, key)] = call
            if call is None:
                other.done.wait()
                return other.outcome
            return self._ask(target, key, call, send)
        finally:
            if call is not None and not call.done.is_set():
                # A signal handler raised at a bad moment: the reads that wait must not hang.
                self._close(target, key, call, ({}, InternalError()) if key == _ALL else InternalError())

    def _ask(self, target: str, key: str, call: _Call, send: Callable[[], Any]) -> Any:
        answer = failure = None
        try:
            answer = send()
        except BaseException as exc:
            failure = exc
        with self._lock:
            if failure is None:
                outcome = self._answered(target, key, answer, call.number)
            else:
                outcome = self._failed(target, key, failure)
            self._close(target, key, call, outcome)
        if isinstance(failure, FireweaveError) and self._on_failed_call is not None:
            self._on_failed_call(failure.kind)
        if failure is not None and not isinstance(failure, Exception):
            raise failure  # KeyboardInterrupt, or a cancel of gevent
        return outcome

    def _close(self, target: str, key: str, call: _Call, outcome: _Outcome) -> None:
        with self._lock:
            if self._open_calls.get((target, key)) is call:
                del self._open_calls[(target, key)]
        call.outcome = outcome
        call.done.set()

    # -- everything below runs with the lock ------------------------------------

    def _next(self) -> int:
        self._counter += 1
        return self._counter

    def _answered(self, target: str, key: str, answer: Any, call: int) -> _Outcome:
        if key != _ALL:
            self._succeeded(target, key)
            self._keep(target, key, answer, call)
            return answer, False
        said, quota_limited = answer
        if not quota_limited:
            self._succeeded(target, _ALL)
            for old in self._keys_of(target):
                if old not in said and self._entries[(target, old)].call < call:
                    self._drop(target, old)
            self._keep(target, _ALL, json.dumps(list(said)), call)
        for one, text in said.items():
            self._keep(target, one, text, call)
        results = {one: (text, False) for one, text in said.items()}
        if not quota_limited:
            return results, (_NOT_FOUND, False)
        known, miss = self._failed(target, _ALL, ControlPointNotFoundError(quota_limited=True))
        return {**known, **results}, miss

    def _waiting(self, target: str, key: str) -> Optional[FireweaveError]:
        """RC-15: the error behind a wait for the server or for this control
        point, of all targets or of this one. When a wait is over with no
        success, this read asks fw-server, and the wait starts again for the
        others: they do not all hang on a server that is still down."""
        if self._refresh_s == 0:
            return None
        places = (_SERVER, key)
        for place in places:
            for wait in (self._outages.get(place), self._own_waits.get((target, place))):
                if self._is_active(wait):
                    return wait.error
        for place in places:
            own = self._own_waits.get((target, place))
            everyone = self._outages.get(place)
            # A target that failed itself asks only for itself: it is no proof for the others.
            if own is not None:
                self._own_waits[(target, place)] = own._replace(at=monotonic(), since=self._next())
            elif everyone is not None:
                self._outages[place] = everyone._replace(at=monotonic(), since=self._next(), asks=target)
        return None

    def _is_active(self, wait: Optional[_Wait]) -> bool:
        return wait is not None and wait.since > self._changed_any and monotonic() - wait.at < _WAIT_S

    def _succeeded(self, target: str, key: str) -> None:
        """Other targets that failed go on waiting alone."""
        for place in (_SERVER, key):
            self._good(target, place)

    def _good(self, target: str, place: str) -> None:
        self._outages.pop(place, None)
        self._own_waits.pop((target, place), None)

    def _failed(self, target: str, key: str, reason: BaseException) -> _Outcome:
        """What the read gives after a call without a result, noted for the wait.

        No answer is about the server, any other failure about the control
        point. There the target waits alone. When it is the second target that
        fails for the first time with no success in between, it is an outage
        and all targets wait. A target that keeps failing does not count again.
        """
        error = reason if isinstance(reason, FireweaveError) else InternalError("evaluation failed")
        # A wait can keep the error for long: not the frames of the call too.
        error.__traceback__ = error.__cause__ = error.__context__ = None
        default: _Outcome = ({}, error) if key == _ALL else error
        if error.kind is ErrorKind.AUTHENTICATION:
            self.clear()
            return default
        cancelled = not isinstance(reason, Exception)
        no_call = error.kind in _NOT_A_FAILED_CALL
        no_answer = cancelled or getattr(reason, "no_answer", False)
        if not no_call and not no_answer:
            self._good(target, _SERVER)  # an answer, also a bad one, says that the server is there
        known = (target, key) in self._entries
        wait = _Wait(monotonic(), self._next(), error)
        failed_place = _SERVER if no_answer else key
        asked = False
        for place in (_SERVER, key):
            # The read that asked for all had no success, however it ended: it must not ask first again.
            everyone = self._outages.get(place)
            if known and everyone is not None and everyone.asks == target and (target, place) not in self._own_waits:
                self._own_waits[(target, place)] = wait
                asked = asked or place == failed_place
        if no_call or error.http_status == 400:
            return default
        starts = known and not asked and not cancelled
        # Calls that were on their way when all began to wait say nothing new.
        if (
            starts
            and not self._is_active(self._own_waits.get((target, failed_place)))
            and not self._is_active(self._outages.get(failed_place))
        ):
            self._outages[failed_place] = wait if failed_place in self._outages else None
            self._own_waits[(target, failed_place)] = wait
        return self._last_known(target, key, error)

    def _last_known(self, target: str, key: str, error: FireweaveError) -> Any:
        if key == _ALL:
            return {one: self._last_known(target, one, error) for one in self._keys_of(target)}, error
        entry = self._entries.get((target, key))
        if entry is None or entry.text == _NOT_FOUND:
            return error
        if monotonic() - entry.at >= self._max_age_for_s.get(key, self._max_age_s):
            self._drop(target, key)
            too_old = copy.copy(error)
            too_old.message = f"{error.message}; the last known result is too old"
            return too_old
        return entry.text, True

    def _listed(self, target: str, entry: _Entry) -> Optional[_Outcome]:
        """The results that the list names; None when one of them was evicted."""
        results: Dict[str, _Known] = {}
        for key in json.loads(entry.text):
            listed = self._entries.get((target, key))
            if listed is None:
                return None
            results[key] = (listed.text, False)
        return results, (_NOT_FOUND, False)

    def _keep(self, target: str, key: str, text: str, call: int) -> None:
        previous = self._entries.get((target, key))
        if call < self._cleared or (previous is not None and previous.call > call):
            return
        if previous is not None:
            del self._entries[(target, key)]
            self._bytes -= _size(target, key, previous.text)
        size = _size(target, key, text)
        if size > self._max_bytes:
            self._forget(target, key)
            return
        self._entries[(target, key)] = _Entry(text, monotonic(), call)
        self._bytes += size
        self._targets.setdefault(target, set()).add(key)
        while len(self._entries) > self._max_entries or self._bytes > self._max_bytes:
            self._drop(*next(iter(self._entries)))

    def _drop(self, target: str, key: str) -> None:
        self._bytes -= _size(target, key, self._entries.pop((target, key)).text)
        self._forget(target, key)

    def _forget(self, target: str, key: str) -> None:
        self._own_waits.pop((target, key), None)
        keys = self._targets.get(target, set())
        keys.discard(key)
        if not keys:
            self._targets.pop(target, None)
            self._own_waits.pop((target, _SERVER), None)

    def _keys_of(self, target: str) -> List[str]:
        """The control points of a target in the cache, without its list."""
        return [key for key in self._targets.get(target, ()) if key != _ALL]

    # -- fork -------------------------------------------------------------------

    def _after_fork_in_child(self) -> None:
        self._empty()
        self.on_fork()
        # Opened by the first read, not here: many children never read, or only call exec.
        self._stream_of_parent = self._stream is not None

    def _open_own_stream(self) -> None:
        with self._lock:
            first, self._stream_of_parent = self._stream_of_parent, False
        if first and self._stream is not None:
            self._stream.start()


def _says_nothing(error: Union[FlagResolution, FireweaveError]) -> bool:
    """RC-11: the answer has no word about the control point, or the quota was
    reached before it was evaluated."""
    return isinstance(error, ControlPointNotFoundError) and (error.missing or error.quota_limited)


def _size(target: str, key: str, text: str) -> int:
    return len(target) + len(key) + len(text)


def _target_id(context: EvaluationContext) -> str:
    """The target with its attributes and groups."""
    # default=str: a value that JSON does not have fails in the call, as without a cache.
    return json.dumps(
        [context.targeting_key, dict(context.attributes)],
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        default=str,
    )


def _encode(resolution: FlagResolution) -> str:
    fields = {name: value for name, value in vars(resolution).items() if value is not None}
    return json.dumps(fields, separators=(",", ":"), ensure_ascii=False)


def _decode(known: _Known) -> Union[FlagResolution, FireweaveError]:
    if isinstance(known, FireweaveError):
        return known
    text, last_known = known
    fields = json.loads(text)
    if fields is None:
        return ControlPointNotFoundError()
    if last_known:
        fields.update(fireweave_reason="STALE", from_cache=True)
    return FlagResolution(**fields)


_CACHES: "weakref.WeakSet[ResultCache]" = weakref.WeakSet()


def _after_fork_in_child() -> None:
    for cache in list(_CACHES):
        cache._after_fork_in_child()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_after_fork_in_child)
