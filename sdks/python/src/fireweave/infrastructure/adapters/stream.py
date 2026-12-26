"""The change stream (spec/result-cache.md section 8): one connection to
``POST /v1/control-points/stream`` that says which results are not new any
more. It never carries a value, and every failure leaves the reads as they are.

One daemon thread, so an open stream does not keep a process alive.
"""

from __future__ import annotations

import json
import os
import socket
import urllib.error
from random import random
from threading import Event, Thread
from time import monotonic
from typing import Any, Callable, List, Optional

from .remote import LimitedRequest, _opener, seconds_until

__all__ = ["ChangeStream"]

_STREAM_PATH = "/v1/control-points/stream"
_REOPEN_S = 20.0
_RETRY_MIN_S = 60.0
_RETRY_MAX_S = 300.0
#: Two missed heartbeats.
_SILENCE_S = 30.0


class ChangeStream:
    def __init__(
        self,
        api_url: str,
        api_key: str,
        *,
        on_change: Callable[[Optional[List[str]]], None],
        on_unauthorized: Callable[[], None],
        log: Callable[[str], None],
        transport: Any = None,
    ) -> None:
        self._url = f"{api_url.rstrip('/')}{_STREAM_PATH}"
        self._api_key = api_key
        #: These control points changed; None means all of them. Also called at the first byte of each stream.
        self._on_change = on_change
        self._on_unauthorized = on_unauthorized
        self._log = log
        self._transport = transport
        self._logged = False

    def start(self) -> None:
        """Open the stream and keep it open. In a forked child this starts the child's own one."""
        self._pid = os.getpid()
        self._closed = Event()
        self._socket: Optional[socket.socket] = None
        try:
            Thread(target=self._run, name="fireweave-stream", daemon=True).start()
        except RuntimeError as exc:  # no more threads, or the interpreter ends
            self._not_available(str(exc))

    def close(self) -> None:
        if self._pid != os.getpid():
            return  # the socket is the one of the parent, and a shutdown would end its stream
        self._closed.set()
        self._shut_socket()

    def _run(self) -> None:
        while True:
            delay = self._run_one()
            if delay is None or self._closed.wait(delay):
                return

    def _run_one(self) -> Optional[float]:
        """One stream, until it ends. Gives the seconds until the next one; None means never again."""
        if self._transport is not None:
            self._not_available("the transport option has no stream")
            return None
        # The stream is open at its first byte: a proxy can send the headers and hold the data back.
        opened_at: Optional[float] = None
        why = "no answer"
        try:
            try:
                response = self._open()
            except urllib.error.HTTPError as refusal:
                response = refusal
            with response:
                if response.status != 200:
                    why = f"HTTP {response.status}"
                    if response.status == 401:
                        self._on_unauthorized()
                    if response.status in (400, 401, 404):
                        self._not_available(why)
                        return None
                    if response.status == 503 and json.loads(response.read())["error"] == "SERVER_STOPPING":
                        return random() * _REOPEN_S
                elif response.headers.get_content_type() != "text/event-stream":
                    why = "the answer is not a stream"
                else:
                    why = "the connection ends at once or has no data"
                    messages = _Messages(self._on_change)
                    while True:
                        chunk = response.read1(65536)
                        if not chunk or self._closed.is_set():
                            break
                        if opened_at is None:
                            opened_at = monotonic()
                            self._on_change(None)
                        self._silent_until = monotonic() + _SILENCE_S
                        messages.feed(chunk)
        except Exception:
            pass  # the connection broke, it was silent for too long, or the answer is not one of fw-server
        if opened_at is not None and monotonic() - opened_at >= _SILENCE_S:
            return random() * _REOPEN_S
        self._not_available(why)
        return _RETRY_MIN_S + random() * (_RETRY_MAX_S - _RETRY_MIN_S)

    def _open(self) -> Any:
        self._silent_until = monotonic() + _SILENCE_S
        request = LimitedRequest(
            self._url,
            data=b"{}",
            headers={
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "Authorization": f"Bearer {self._api_key}",
            },
            method="POST",
        )
        request.left = lambda: seconds_until(self._silent_until)
        request.on_connect = self._connected
        return _opener().open(request, timeout=_SILENCE_S)

    def _connected(self, sock: socket.socket) -> None:
        self._socket = sock
        if self._closed.is_set():
            self._shut_socket()

    def _shut_socket(self) -> None:
        try:
            if self._socket is not None:
                self._socket.shutdown(socket.SHUT_RDWR)
        except (OSError, ValueError):
            pass  # it is closed already

    def _not_available(self, why: str) -> None:
        if self._logged or self._closed.is_set():
            return
        self._logged = True
        try:
            self._log(
                f"[fireweave] No change stream from fw-server ({why}). "
                "Control points still work: new results come after refresh_interval."
            )
        except Exception:
            pass  # a broken log sink never ends the thread


class _Messages:
    """Reads server-sent events: ``event: change`` with ``{"keys"?, "spreadMs"}``."""

    def __init__(self, on_change: Callable[[Optional[List[str]]], None]) -> None:
        self._on_change = on_change
        self._rest = b""
        self._event = ""
        self._data = ""

    def feed(self, chunk: bytes) -> None:
        *lines, self._rest = (self._rest + chunk).split(b"\n")
        for raw in lines:
            line = raw.decode("utf-8", "replace").rstrip("\r")
            if line == "":
                if self._event == "change":
                    self._on_change(_changed_keys(self._data))
                self._event = self._data = ""
            elif line.startswith("event:"):
                self._event = line[6:].strip()
            elif line.startswith("data:"):
                self._data += line[5:]


def _changed_keys(data: str) -> Optional[List[str]]:
    """Data that cannot be read means that everything can be different."""
    try:
        keys = json.loads(data)["keys"]
    except (ValueError, KeyError, TypeError, RecursionError):
        return None
    return keys if isinstance(keys, list) and all(isinstance(key, str) for key in keys) else None
