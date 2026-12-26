"""The shared result cache and stream suite (contracts/cache/, spec/result-cache.md)
on Python. Each case runs a real client (init_fireweave) against a fake
fw-server below urllib, with a fake clock and a fixed random number, and writes
conformance/compatibility-report.cache.python.json (gitignored).
"""

from __future__ import annotations

import io
import json
import re
import threading
import time
import urllib.error
from datetime import timedelta
from email.message import Message
from fractions import Fraction
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

import pytest

from fireweave import CacheOptions, ConfigurationError, EvaluationContext, FlagType, init_fireweave
from fireweave.application import result_cache
from fireweave.infrastructure.adapters import remote
from fireweave.infrastructure.adapters import stream as change_stream

LANG = "python"
_SDK_DIR = Path(__file__).resolve().parents[1]
CONTRACTS_DIR = _SDK_DIR.parents[1] / "contracts" / "cache"
REPORT_PATH = _SDK_DIR / "conformance" / "compatibility-report.cache.python.json"


class Clock:
    """The time that a case sets. The stream thread waits in ``block``."""

    def __init__(self) -> None:
        self.ms = 0
        self.changed = threading.Condition(threading.RLock())
        self._blocked: Optional[Callable[[], bool]] = None

    def now(self) -> Fraction:
        return Fraction(self.ms, 1000)

    def block(self, ready: Callable[[], bool], seconds: float) -> bool:
        """Until ``ready`` or the time is over. Gives ``ready()``."""
        with self.changed:
            end = self.now() + Fraction(seconds)
            wakes = self._blocked = lambda: ready() or self.now() >= end
            while not wakes():
                self.changed.wait()
            self._blocked = None
            return ready()

    def settle(self) -> None:
        """Until the stream thread has nothing to do at this time."""
        deadline = time.monotonic() + 10
        with self.changed:
            while any(t.name == "fireweave-stream" for t in threading.enumerate()):
                if self._blocked is not None and not self._blocked():
                    return
                assert time.monotonic() < deadline, "the stream thread hangs"
                self.changed.wait(0.001)

    def set(self, change: Callable[[], None]) -> None:
        with self.changed:
            change()
            self.changed.notify_all()
        self.settle()

    def advance(self, ms: int) -> None:
        self.settle()
        self.set(lambda: setattr(self, "ms", self.ms + ms))

    def event(self) -> threading.Event:
        """An Event whose wait uses this clock."""
        clock = self

        class ClockEvent(threading.Event):
            def wait(self, timeout: Optional[float] = None) -> bool:
                return clock.block(self.is_set, timeout)

            def set(self) -> None:
                with clock.changed:
                    super().set()
                    clock.changed.notify_all()

        return ClockEvent()


class Answer(io.BytesIO):
    """What urllib's opener gives for a 2xx."""

    def __init__(self, body: bytes = b"", content_type: str = "application/json", status: int = 200) -> None:
        super().__init__(body)
        self.status = status
        self.headers = Message()
        self.headers["Content-Type"] = content_type


def refusal(url: str, status: int, error: Optional[str] = None) -> urllib.error.HTTPError:
    body = json.dumps({"ok": False, "error": error}).encode()
    return urllib.error.HTTPError(url, status, "", Message(), io.BytesIO(body))


class StreamAnswer(Answer):
    def __init__(self, clock: Clock, closed: threading.Event) -> None:
        super().__init__(content_type="text/event-stream; charset=utf-8")
        self.clock = clock
        self.closed_by_sdk = closed
        self.chunks: List[bytes] = []  # b"" is the end

    def read1(self, size: int = -1) -> bytes:
        if self.clock.block(lambda: bool(self.chunks) or self.closed_by_sdk.is_set(), 30):
            return self.chunks.pop(0) if self.chunks else b""
        raise TimeoutError("timed out")


class FakeServer:
    """fw-server as the fixture scripts it, in the place of urllib's opener."""

    def __init__(self, clock: Clock) -> None:
        self.clock = clock
        self.calls = 0
        self.streams = 0
        self.requested_keys: Optional[List[str]] = None
        self.answers: Dict[str, Dict[str, Any]] = {}
        self.stream_answer: Dict[str, Any] = {"status": 200}
        self.open_stream: Optional[StreamAnswer] = None
        #: While reads start at the same time: called before each answer.
        self.hold: Callable[[], None] = lambda: None

    def open(self, request: Any, timeout: float) -> Answer:
        assert timeout == 3.0
        body = json.loads(request.data)
        keys = body.get("controlPointKeys")
        self.calls += 1
        self.requested_keys = keys
        self.hold()
        answer = (
            self.answers.get(f"target {body.get('targetingKey')}")
            or self.answers.get(f"key {keys[0] if keys else None}")
            or self.answers.get("", {"status": 500})
        )
        if answer.get("timeout"):
            raise TimeoutError("timed out")
        if answer.get("networkError"):
            raise urllib.error.URLError(ConnectionRefusedError(111, "refused"))
        if answer.get("html"):
            return Answer(b"<html></html>", "text/html")
        if "body" in answer:
            return Answer(json.dumps(answer["body"]).encode())
        known = answer.get("decisions")
        if known is None:
            raise refusal(request.full_url, answer.get("status", 500))
        decisions = [
            {"controlPointKey": k, "value": known[k], "reason": "TARGETING_MATCH", "found": True, "enabled": True}
            if k in known
            else {"controlPointKey": k, "value": None, "reason": "ERROR", "found": False}
            for k in (keys if keys is not None else known)
        ]
        limited = {"quotaLimited": True} if answer.get("quotaLimited") else {}
        return Answer(json.dumps({"decisions": decisions, **limited}).encode())

    def stream(self, sdk: Any) -> Answer:
        self.streams += 1
        if self.stream_answer.get("html"):
            return Answer(b"<html></html>", "text/html")
        status = self.stream_answer.get("status", 200)
        if status != 200:
            raise refusal(sdk._url, status, self.stream_answer.get("error"))
        self.open_stream = StreamAnswer(self.clock, sdk._closed)
        if not self.stream_answer.get("silent"):
            self.open_stream.chunks.append(b": ok\n\n")
        return self.open_stream

    def send(self, chunk: bytes) -> None:
        self.clock.set(lambda: self.open_stream.chunks.append(chunk))


def at_the_same_time(server: FakeServer, monkeypatch: pytest.MonkeyPatch, reads: List[Callable[[], None]]) -> None:
    """Each read starts, and gets to its call or to the call that it shares,
    before the first call ends. Then the calls end in the order of the reads."""
    arrived = threading.Semaphore(0)
    gates = {}

    def hold() -> None:
        gate = gates[threading.get_ident()] = threading.Event()
        arrived.release()
        assert gate.wait(10)

    class Joined(threading.Event):
        def wait(self, timeout: Optional[float] = None) -> bool:
            arrived.release()
            return super().wait(10)

    errors: List[BaseException] = []

    def run(read: Callable[[], None]) -> None:
        try:
            read()
        except BaseException as exc:
            errors.append(exc)
        finally:
            arrived.release()

    server.hold = hold
    with monkeypatch.context() as patch:
        patch.setattr(result_cache, "Event", Joined)
        threads = []
        for read in reads:
            threads.append(threading.Thread(target=run, args=(read,)))
            threads[-1].start()
            assert arrived.acquire(timeout=10)
        for thread in threads:
            if thread.ident in gates:
                gates[thread.ident].set()
                thread.join(10)
        for thread in threads:
            thread.join(10)
            assert not thread.is_alive()
    server.hold = lambda: None
    assert errors == []


def start(options: Dict[str, Any], log: Callable[[str], None]) -> Any:
    def ms(value: Optional[float]) -> Optional[timedelta]:
        return None if value is None else timedelta(milliseconds=value)

    given: Dict[str, Any] = {}
    if "refreshIntervalMs" in options:
        given["refresh_interval"] = ms(options["refreshIntervalMs"])
    if "stream" in options:
        given["stream"] = options["stream"]
    if "cache" in options:
        cache = options["cache"]
        ages = cache.get("maxAgeForMs")
        given["cache"] = CacheOptions(
            max_age=ms(cache.get("maxAgeMs")),
            max_age_for=None if ages is None else {key: ms(value) for key, value in ages.items()},
            max_entries=cache.get("maxEntries"),
            max_bytes=cache.get("maxBytes"),
        )
    url = "http://127.0.0.1:3901"
    return init_fireweave(mode="remote", api_key="project-api-key_test", api_url=url, log=log, **given)


def context_of(given: Optional[Dict[str, Any]]) -> Optional[EvaluationContext]:
    return None if given is None else EvaluationContext(given.get("targetingKey"), given.get("attributes") or {})


def run_case(case: Dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    clock = Clock()
    server = FakeServer(clock)
    lines: List[str] = []
    monkeypatch.setattr(result_cache, "monotonic", clock.now)
    monkeypatch.setattr(change_stream, "monotonic", clock.now)
    monkeypatch.setattr(change_stream, "random", lambda: case.get("random", 0))
    monkeypatch.setattr(change_stream, "Event", clock.event)
    monkeypatch.setattr(change_stream.ChangeStream, "_open", lambda sdk: server.stream(sdk))
    monkeypatch.setattr(remote, "_opener", lambda: server)

    if "expectStart" in case:
        with pytest.raises(ConfigurationError) as raised:
            start(case.get("options", {}), lines.append)
        assert raised.value.kind.value == case["expectStart"]["errorKind"]
        for name in case["expectStart"]["mentions"]:
            # maxAgeForMs is max_age_for here: the unit is in the type.
            plain = re.sub("ms$", "", name.lower())
            assert plain in raised.value.message.lower().replace("_", ""), name
        return

    client: Any = None
    targets: Dict[str, Any] = {}
    try:
        for n, step in enumerate(case["steps"], 1):
            do = step["do"]
            before = (server.calls, server.streams, len(lines))
            # The first `advance` counts what start did, so the client starts in the first step that needs it.
            if client is None and do in ("read", "forTarget", "advance"):
                client = start(case.get("options", {}), lines.append)
            got: List[Any] = []
            if do == "answer":
                if "targetingKey" in step:
                    server.answers[f"target {step['targetingKey']}"] = step
                elif "key" in step:
                    server.answers[f"key {step['key']}"] = step
                else:
                    server.answers = {"": step}
            elif do == "stream-answer":
                server.stream_answer = step
            elif do == "stream-message":
                data = {name: step[name] for name in ("keys", "spreadMs") if name in step}
                server.send(f"event: change\ndata: {json.dumps(data)}\n\n".encode())
            elif do == "stream-heartbeat":
                server.send(b": keepalive\n\n")
            elif do == "stream-end":
                server.send(b"")
            elif do == "advance":
                clock.advance(step["ms"])
            elif do == "forTarget":

                def ask(step: Dict[str, Any] = step) -> None:
                    targets[step["as"]] = client.control_points.for_target(context_of(step.get("context")))

                asks = [ask] * step.get("times", 1)
                if step.get("together"):
                    at_the_same_time(server, monkeypatch, asks)
                else:
                    for one in asks:
                        one()
            elif do == "read":

                def read(context: Any, step: Dict[str, Any] = step, got: List[Any] = got) -> None:
                    question = (step["key"], FlagType(step["type"]), step["default"])
                    if "on" in step:
                        got.append(targets[step["on"]].evaluate(*question))
                    else:
                        got.append(client.control_points.evaluate(*question, context_of(context)))

                contexts = step.get("contexts") or [step.get("context")]
                reads = [lambda c=c: read(c) for c in contexts] * step.get("times", 1)
                if step.get("together") or "contexts" in step:
                    at_the_same_time(server, monkeypatch, reads)
                else:
                    for one in reads:
                        one()
                assert len(got) == len(reads)
            else:
                raise AssertionError(f"unknown step {do}")
            clock.settle()

            expect = dict(step.get("expect", {}))
            result: Dict[str, Any] = {
                "calls": server.calls - before[0],
                "streams": server.streams - before[1],
                "logLines": len(lines) - before[2],
                "requestedKeys": server.requested_keys,
            }
            message = expect.pop("messageContains", None)
            for decision in got or [None]:
                if decision is not None:
                    result.update(value=decision.value, reason=decision.reason)
                    result["errorKind"] = decision.error_kind and decision.error_kind.value
                    if message is not None:
                        assert message in (decision.error_message or ""), f"step {n} ({do})"
                actual = {name: result[name] for name in expect}
                assert json.dumps(actual, sort_keys=True) == json.dumps(expect, sort_keys=True), f"step {n} ({do})"
    finally:
        if client is not None:
            client.shutdown()
            clock.settle()
            assert not any(t.name == "fireweave-stream" for t in threading.enumerate())


FIXTURES = [
    json.loads(path.read_text(encoding="utf-8"))
    for path in sorted(CONTRACTS_DIR.glob("*.json"))
    if path.name != "cache-fixture.schema.json"
]
RESULTS = {
    fx["id"]: {"fixtureId": fx["id"], "status": fx["compatibility"][LANG], "cases": [], "message": ""} for fx in FIXTURES
}
#: The last read of this case (a 200 with the body `null`) expects the kind of Node 3.1, Internal. Python 3.1
#: gives MalformedResponse, and RC-11 keeps that. Strict: it says so when the fixture is corrected.
NODE_KIND = pytest.mark.xfail(strict=True, reason="cache-no-result expects the error kind of Node for a null body")
CASES = [
    pytest.param(
        fx,
        case,
        id=f"{fx['id']}: {case['name']}",
        marks=[NODE_KIND] if case["name"] == "without-a-last-known-result" else [],
    )
    for fx in FIXTURES
    if fx["compatibility"][LANG] == "pass"
    for case in fx["cases"]
]


def test_contracts_cache_has_fixtures_for_this_sdk():
    assert len([fx for fx in FIXTURES if fx["compatibility"][LANG] == "pass"]) >= 15


@pytest.fixture(scope="module", autouse=True)
def report():
    yield
    results = {"language": LANG, "suite": "cache", "results": list(RESULTS.values())}
    REPORT_PATH.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")


@pytest.mark.parametrize("fixture, case", CASES)
def test_contracts_cache(fixture, case, monkeypatch):
    row = RESULTS[fixture["id"]]
    try:
        run_case(case, monkeypatch)
        row["cases"].append({"name": case["name"], "status": "pass"})
    except BaseException as exc:
        row["status"] = "fail"
        row["cases"].append({"name": case["name"], "status": "fail"})
        row["message"] += f"{case['name']}: {exc}; "
        raise
