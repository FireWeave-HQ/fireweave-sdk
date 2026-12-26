"""What contracts/cache/ cannot say in JSON: the objects a caller gets, threads,
answers that arrive late, real sockets, a fork, and the start profile's options."""

from __future__ import annotations

import inspect
import json
import os
import random
import socket
import socketserver
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path

import pytest

from fireweave import (
    AuthenticationError,
    BackendUnavailableError,
    CacheOptions,
    ConfigurationError,
    ErrorKind,
    EvaluationContext,
    FireweaveClient,
    FireweaveRuntime,
    FlagResolution,
    InMemoryAdapter,
    NetworkError,
    ResultOptions,
    TargetControlPoints,
    init_fireweave,
)
from fireweave.application import result_cache
from fireweave.application.result_cache import ResultCache
from fireweave.start import _state, fw, start

KEY = "project-api-key_abc123"
URL = "http://127.0.0.1:3901"
USER = EvaluationContext("u-1")
HALF_MINUTE = timedelta(seconds=30)


def network():
    error = NetworkError()
    error.no_answer = True
    return error


class ByHand:
    """An adapter whose calls the test answers by hand."""

    def __init__(self):
        self.calls = []
        self._arrived = threading.Semaphore(0)
        self._threads = ThreadPoolExecutor(20)

    def resolve(self, control_point_key, context):
        call = {"end": threading.Event(), "answer": None}
        self.calls.append(call)
        self._arrived.release()
        assert call["end"].wait(10)
        if isinstance(call["answer"], BaseException):
            raise call["answer"]
        return FlagResolution(value=call["answer"], fireweave_reason="TARGETING_MATCH")

    def begin(self, read, *args):
        """Start a read in a thread, up to its call."""
        future = self._threads.submit(read, *args)
        assert self._arrived.acquire(timeout=10)
        return future

    def answer(self, call, answer):
        self.calls[call]["answer"] = answer
        self.calls[call]["end"].set()


@pytest.fixture()
def by_hand():
    adapter = ByHand()
    yield adapter
    for call in adapter.calls:
        call["end"].set()
    adapter._threads.shutdown()


@pytest.fixture()
def clock(monkeypatch):
    now = [0.0]
    monkeypatch.setattr(result_cache, "monotonic", lambda: now[0])
    return now


def answering(answer):
    """A transport: `answer(body)` gives the values, a status, or raises. Counts the calls."""

    def transport(url, body, headers, timeout):
        transport.bodies.append(body)
        values = answer(body)
        if isinstance(values, int):
            return values, {}
        return 200, {"decisions": [{"controlPointKey": k, "value": v, "found": True} for k, v in values.items()]}

    transport.bodies = []
    return transport


# -- the cache itself ------------------------------------------------------------


def test_a_caller_that_changes_its_object_does_not_change_the_cache(by_hand):
    cache = ResultCache(by_hand, ResultOptions(HALF_MINUTE))
    read = by_hand.begin(cache.resolve, "a", USER)
    by_hand.answer(0, {"max_items": 50})
    read.result().value["max_items"] = 1
    cache.resolve("a", USER).value["max_items"] = 2
    assert cache.resolve("a", USER).value == {"max_items": 50}


def test_an_answer_never_replaces_the_result_of_a_later_call(by_hand):
    cache = ResultCache(by_hand)
    first, second = by_hand.begin(cache.resolve, "a", USER), by_hand.begin(cache.resolve, "a", USER)
    by_hand.answer(1, "new")
    second.result()
    by_hand.answer(0, "old")
    assert first.result().value == "old"
    third = by_hand.begin(cache.resolve, "a", USER)
    by_hand.answer(2, network())
    assert (third.result().value, third.result().fireweave_reason) == ("new", "STALE")


def test_a_read_does_not_join_a_call_from_before_a_message_and_its_late_answer_is_not_new(by_hand):
    cache = ResultCache(by_hand, ResultOptions(HALF_MINUTE))
    early = by_hand.begin(cache.resolve, "a", USER)
    cache.invalidate(["a"])
    by_hand.answer(0, "old")
    assert early.result().value == "old"
    later = by_hand.begin(cache.resolve, "a", USER)  # not from memory
    cache.invalidate()
    latest = by_hand.begin(cache.resolve, "a", USER)  # not the open call
    by_hand.answer(2, "new")
    by_hand.answer(1, "middle")
    assert (later.result().value, latest.result().value) == ("middle", "new")
    assert cache.resolve("a", USER).value == "new"


def test_an_answer_of_a_call_from_before_a_401_is_not_kept(by_hand):
    cache = ResultCache(by_hand)
    early = by_hand.begin(cache.resolve, "a", USER)
    other = by_hand.begin(cache.resolve, "b", USER)
    by_hand.answer(1, AuthenticationError())
    assert other.result().kind is ErrorKind.AUTHENTICATION
    by_hand.answer(0, "old")
    assert early.result().value == "old"
    again = by_hand.begin(cache.resolve, "a", USER)
    by_hand.answer(2, network())
    assert again.result().kind is ErrorKind.NETWORK


def test_after_a_wait_two_reads_at_the_same_time_are_one_call_and_the_other_is_stale_at_once(by_hand, clock):
    cache = ResultCache(by_hand, ResultOptions(HALF_MINUTE))
    for n, answer in enumerate([True, network()]):
        clock[0] = 30.0 * n
        read = by_hand.begin(cache.resolve, "a", USER)
        by_hand.answer(n, answer)
        read.result()
    clock[0] = 60.0
    asks = by_hand.begin(cache.resolve, "a", USER)
    assert cache.resolve("a", USER).fireweave_reason == "STALE"
    assert len(by_hand.calls) == 3
    by_hand.answer(2, "new")
    assert asks.result().value == "new"


def test_the_state_of_the_wait_is_there_only_while_a_call_has_no_success(by_hand, clock):
    cache = ResultCache(by_hand, ResultOptions(HALF_MINUTE, cache=CacheOptions(max_entries=3)))

    def state():
        return len(cache._outages), len(cache._own_waits)

    def read(users, answer):
        reads = [by_hand.begin(cache.resolve, "a", EvaluationContext(f"u-{n}")) for n in users]
        for n in range(len(by_hand.calls) - len(users), len(by_hand.calls)):
            by_hand.answer(n, answer() if callable(answer) else answer)
        return [one.result() for one in reads]

    read([1, 2, 3], True)
    clock[0] = 30.0
    read([1, 2], network)
    assert state() == (1, 2)
    clock[0] = 60.0
    asks = by_hand.begin(cache.resolve, "a", EvaluationContext("u-3"))
    asked = len(by_hand.calls) - 1
    read([4, 5, 6], network)
    assert state() == (1, 2), "targets without a result leave nothing"
    read([4, 5, 6], True)
    assert state() == (0, 0), "the success ends the outage; the results of u-1 to u-3 are evicted"
    by_hand.answer(asked, network())
    assert asks.result().kind is ErrorKind.NETWORK
    assert state() == (0, 0), "an evicted result of a read that asked leaves nothing"
    clock[0] = 90.0
    read([4, 5], network)
    assert state() == (1, 2)
    clock[0] = 120.0
    read([4], AuthenticationError())
    assert state() == (0, 0) and not cache._entries and not cache._targets and cache._bytes == 0


def test_a_shared_call_that_is_interrupted_releases_the_reads_that_wait_for_it(by_hand):
    cache = ResultCache(by_hand, ResultOptions(HALF_MINUTE))
    first = by_hand.begin(cache.resolve, "a", USER)
    joined = by_hand._threads.submit(cache.resolve, "a", USER)
    time.sleep(0.05)
    by_hand.answer(0, KeyboardInterrupt())
    with pytest.raises(KeyboardInterrupt):
        first.result(5)
    assert joined.result(5).kind is ErrorKind.INTERNAL
    assert not cache._open_calls


def test_a_read_inside_its_own_call_does_not_wait_for_itself():
    class Nested:
        depth = 0

        def resolve(self, control_point_key, context):
            self.depth += 1
            if self.depth == 1:
                assert cache.resolve(control_point_key, context).value == 2
            return FlagResolution(value=self.depth)

    cache = ResultCache(Nested(), ResultOptions(HALF_MINUTE))
    got = []
    reader = threading.Thread(target=lambda: got.append(cache.resolve("a", USER).value), daemon=True)
    reader.start()
    reader.join(5)
    assert got == [2]


def test_an_outage_keeps_no_frames_of_the_failed_calls(by_hand, clock):
    cache = ResultCache(by_hand, ResultOptions(HALF_MINUTE))
    for n, answer in enumerate([True, network()]):
        clock[0] = 30.0 * n
        read = by_hand.begin(cache.resolve, "a", USER)
        by_hand.answer(n, answer)
        read.result()
    (wait,) = cache._own_waits.values()
    assert (wait.error.__traceback__, wait.error.__cause__, wait.error.__context__) == (None, None, None)


def test_many_threads_leave_a_consistent_cache():
    class Random:
        def resolve(self, control_point_key, context):
            dice = random.random()
            if dice < 0.2:
                raise network()
            if dice < 0.3:
                raise BackendUnavailableError()
            if dice < 0.31:
                raise AuthenticationError()
            return FlagResolution(value=f"{context.targeting_key} {control_point_key}")

        def resolve_all(self, context):
            from fireweave import ControlPointNotFoundError, TargetResults

            keys = random.sample("abcdef", 4)
            return TargetResults({key: self.resolve(key, context) for key in keys}, ControlPointNotFoundError())

    options = ResultOptions(HALF_MINUTE, cache=CacheOptions(max_entries=30, max_bytes=3_000))
    cache = ResultCache(Random(), options)
    stop = time.monotonic() + 1.5

    def work(seed):
        reads = 0
        while time.monotonic() < stop:
            user, key = f"u-{random.randrange(8)}", random.choice("abcdef")
            if random.random() < 0.1:
                cache.invalidate(random.choice([None, [key]]))
            if random.random() < 0.2:
                result = cache.resolve_all(EvaluationContext(user))(key)
            else:
                result = cache.resolve(key, EvaluationContext(user))
            assert isinstance(result, Exception) or result.value == f"{user} {key}"
            reads += 1
        return reads

    with ThreadPoolExecutor(12) as pool:
        assert sum(pool.map(work, range(12), timeout=30)) > 1_000
    assert not cache._open_calls
    assert cache._bytes == sum(result_cache._size(*id, entry.text) for id, entry in cache._entries.items()) <= 3_000
    assert len(cache._entries) <= 30
    assert {(t, k) for t, keys in cache._targets.items() for k in keys} == set(cache._entries)
    assert all(t in cache._targets for t, _ in cache._own_waits)


# -- real sockets ------------------------------------------------------------------


@contextmanager
def tcp_server(answer):
    """Reads one request on each connection, then `answer(send, body)`."""

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            length = 0
            for line in iter(self.rfile.readline, b"\r\n"):
                if line.lower().startswith(b"content-length:"):
                    length = int(line.split(b":")[1])
            answer(self.wfile.write, json.loads(self.rfile.read(length)))

    class Server(socketserver.ThreadingTCPServer):
        allow_reuse_address = daemon_threads = True

    server = Server(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()


def http_answer(body, status="200 OK", length=None):
    head = f"HTTP/1.1 {status}\r\nContent-Length: {len(body) if length is None else length}\r\n\r\n"
    return head.encode() + body


def closes(send):
    """The connection closes before the status."""


def cut(send):
    send(http_answer(b'{"decis', length=500))


def hangs(send):
    send(http_answer(b'{"decis', length=500))
    time.sleep(1.5)


def silent(send):
    time.sleep(1.5)


def drips(send, answer=http_answer(b'{"decisions":[{"controlPointKey":"a","value":true,"found":true}]}')):
    """Never 300 ms without a byte, but 1.5 s in all."""
    head, body = answer.split(b"\r\n\r\n")
    send(head + b"\r\n\r\n")
    for n in range(15):
        time.sleep(0.1)
        send(body[n * len(body) // 15 : (n + 1) * len(body) // 15])


def drips_headers(send):
    for byte in b"HTTP/1.1 200 OK":
        time.sleep(0.1)
        send(bytes([byte]))


def broken_location(send):
    send(b"HTTP/1.1 302 Found\r\nLocation: http://[::1\r\nContent-Length: 0\r\n\r\n")


def html_502(send):
    send(http_answer(b"<html></html>", "502 Bad Gateway"))


def html_401(send):
    send(http_answer(b"<html></html>", "401 Unauthorized"))


@pytest.mark.parametrize(
    "end, kind, calls",
    [
        (closes, ErrorKind.INTERNAL, 1),  # no answer: b waits for the server
        (silent, ErrorKind.TIMEOUT, 1),
        (cut, ErrorKind.INTERNAL, 2),  # a status came: only a waits
        (hangs, ErrorKind.TIMEOUT, 2),
        (drips, ErrorKind.TIMEOUT, 2),
        (drips_headers, ErrorKind.TIMEOUT, 1),
        (broken_location, ErrorKind.BACKEND_UNAVAILABLE, 2),
        (html_502, ErrorKind.BACKEND_UNAVAILABLE, 2),
    ],
)
def test_no_answer_or_a_bad_answer(end, kind, calls, clock):
    good, count = [True], []

    def answer(send, body):
        count.append(body)
        if not good[0]:
            return end(send)
        decisions = [{"controlPointKey": k, "value": True, "found": True} for k in body["controlPointKeys"]]
        send(http_answer(json.dumps({"decisions": decisions}).encode()))

    with tcp_server(answer) as url:
        client = init_fireweave(mode="remote", api_key=KEY, api_url=url, refresh_interval=HALF_MINUTE)
        client.runtime.adapter.request_timeout_ms = 300
        read = lambda key: client.control_points.get_boolean_details(key, False, USER)  # noqa: E731
        assert (read("a").value, read("b").value) == (True, True)
        clock[0] = 30.0
        good[0] = False
        count.clear()
        assert (read("a").reason, read("b").reason) == ("STALE", "STALE")
        assert len(count) == calls
        assert read("c").error_kind is kind, "the public kind without a last known result"
        client.shutdown()


def test_reads_that_share_a_call_wait_for_its_time_limit_at_most():
    slow = []

    def answer(send, body):
        drips(send) if slow else send(http_answer(b'{"decisions":[{"controlPointKey":"a","value":true,"found":true}]}'))

    def read(_):
        begin = time.monotonic()
        reason = client.control_points.get_boolean_details("a", False, USER).reason
        return reason, time.monotonic() - begin < 1

    with tcp_server(answer) as url, ThreadPoolExecutor(20) as pool:
        client = init_fireweave(mode="remote", api_key=KEY, api_url=url, refresh_interval=HALF_MINUTE)
        client.runtime.adapter.request_timeout_ms = 300
        assert read(0) == ("TARGETING_MATCH", True)
        client.runtime._results.invalidate()
        slow.append(True)
        assert set(pool.map(read, range(20))) == {("STALE", True)}


def test_without_a_refresh_interval_the_limit_is_for_each_wait_as_in_3_1():
    with tcp_server(lambda send, body: drips(send)) as url:
        client = init_fireweave(mode="remote", api_key=KEY, api_url=url)
        client.runtime.adapter.request_timeout_ms = 300
        assert client.control_points.get_boolean_value("a", False, USER) is True


def test_the_time_limit_is_shared_by_the_addresses_of_the_host(monkeypatch):
    """One address that never answers leaves time for the next one."""
    full = socket.create_server(("127.0.0.1", 0), backlog=0)
    fillers = []
    for _ in range(4):  # a full backlog drops each new connection
        fillers.append(socket.socket())
        fillers[-1].setblocking(False)
        fillers[-1].connect_ex(full.getsockname())
    good = http_answer(b'{"decisions":[{"controlPointKey":"a","value":true,"found":true}]}')
    with tcp_server(lambda send, body: send(good)) as url:
        where = ("127.0.0.1", int(url.rsplit(":", 1)[1]))
        both = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", address) for address in (full.getsockname(), where)]
        monkeypatch.setattr(socket, "getaddrinfo", lambda *args, **options: both)
        client = init_fireweave(mode="remote", api_key=KEY, api_url=url, refresh_interval=HALF_MINUTE)
        client.runtime.adapter.request_timeout_ms = 1_000
        begin = time.monotonic()
        assert client.control_points.get_boolean_value("a", False, USER) is True
        assert 0.3 < time.monotonic() - begin < 1
    for one in (full, *fillers):
        one.close()


def test_a_401_with_an_html_body_deletes_the_results():
    ends = [None, html_401, closes]

    def answer(send, body):
        end = ends.pop(0)
        good = http_answer(b'{"decisions":[{"controlPointKey":"a","value":true,"found":true}]}')
        return end(send) if end else send(good)

    with tcp_server(answer) as url:
        client = init_fireweave(mode="remote", api_key=KEY, api_url=url)
        kinds = [client.control_points.get_boolean_details("a", False, USER).error_kind for _ in range(3)]
    assert kinds == [None, ErrorKind.AUTHENTICATION, ErrorKind.INTERNAL]


@pytest.mark.parametrize(
    "answer, kind",
    [
        ({}, "ControlPointNotFound"),
        ({"decisions": [], "quotaLimited": True}, "ControlPointNotFound"),
        (None, "MalformedResponse"),
    ],
)
def test_an_answer_without_a_result_gives_what_3_1_gives(answer, kind):
    client = init_fireweave(mode="remote", api_key=KEY, api_url=URL, transport=lambda *a: (200, answer))
    decision = client.control_points.get_boolean_details("a", False, USER)
    assert (decision.value, decision.reason, decision.error_kind) == (False, "ERROR", kind)
    assert decision.control_point_metadata.get("fireweave.quotaLimited") is (True if answer and "quotaLimited" in answer else None)


def test_the_last_known_result_of_a_disabled_control_point_is_stale_too():
    answers = [(200, {"decisions": [{"controlPointKey": "a", "value": False, "found": True, "enabled": False}]}), (500, {})]
    client = init_fireweave(mode="remote", api_key=KEY, api_url=URL, transport=lambda *a: answers.pop(0))
    read = lambda: client.control_points.get_boolean_details("a", True, USER)  # noqa: E731
    assert read().reason == "DISABLED"
    last = read()
    assert (last.value, last.reason, last.control_point_metadata) == (False, "STALE", {"fireweave.fromCache": True})


# -- fork ----------------------------------------------------------------------------


def in_child(body) -> int:
    pid = os.fork()
    if pid == 0:  # pragma: no cover - runs in the child
        code = 1
        try:
            code = 0 if body() else 2
        finally:
            os._exit(code)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            return os.waitstatus_to_exitcode(status)
        time.sleep(0.01)
    os.kill(pid, 9)
    os.waitpid(pid, 0)
    return -1


@pytest.mark.skipif(not hasattr(os, "fork"), reason="POSIX only")
@pytest.mark.filterwarnings("ignore:.*fork.*:DeprecationWarning")
@pytest.mark.parametrize("through_start", [True, False])
def test_a_forked_child_has_a_new_lock_and_an_empty_cache(through_start, start_profile):
    slow, release = threading.Event(), threading.Event()

    def answer(body):
        if body["controlPointKeys"] == ["slow"] and not slow.is_set():
            slow.set()
            release.wait(10)
        return {key: os.getpid() for key in body["controlPointKeys"]}

    transport = answering(answer)
    if through_start:
        start(key=KEY, url=URL, env={}, log=lambda line: None, transport=transport, refresh_interval=HALF_MINUTE)
        client = fw.client()
        read = fw.control_points.get_number_value
    else:
        client = init_fireweave(mode="remote", api_key=KEY, api_url=URL, transport=transport, refresh_interval=HALF_MINUTE)
        read = client.control_points.get_number_value
    assert read("a", 0, USER) == os.getpid()
    held = threading.Event()

    def hold():
        with client.runtime._lock, client.runtime._results._lock, _state._lock():
            held.set()
            release.wait(10)

    threads = [threading.Thread(target=read, args=("slow", 0, USER))]
    threads[0].start()
    assert slow.wait(10)  # a call that is open at the fork, and that no thread ends in the child
    threads.append(threading.Thread(target=hold))
    threads[1].start()
    assert held.wait(10)
    try:
        assert in_child(lambda: read("a", 0, USER) == os.getpid() and read("slow", 0, USER) == os.getpid()) == 0
    finally:
        release.set()
        for thread in threads:
            thread.join(10)
    assert len(transport.bodies) == 2, "the parent keeps its results"


# -- start() and for_target -------------------------------------------------------------


@pytest.mark.usefixtures("start_profile")
class TestStart:
    def start(self, answer=lambda body: {"a": True}, **options):
        transport = answering(answer)
        self.lines = []
        start(key=KEY, url=URL, env={}, log=self.lines.append, transport=transport, **options)
        return transport.bodies

    def test_refresh_interval_many_reads_one_call(self):
        bodies = self.start(refresh_interval=HALF_MINUTE)
        assert [fw.control_points.get_boolean_value("a", False, USER) for _ in range(5)] == [True] * 5
        assert len(bodies) == 1

    def test_without_an_option_each_read_is_a_call(self):
        bodies = self.start()
        for _ in range(3):
            fw.control_points.get_boolean_value("a", False, USER)
        assert len(bodies) == 3

    def test_for_target_from_20_threads_is_one_call(self):
        together = threading.Barrier(20)

        def slow(body):
            time.sleep(0.05)
            return {"a": True}

        bodies = self.start(slow, refresh_interval=HALF_MINUTE)

        def read(_):
            together.wait(10)
            return fw.control_points.for_target(USER).get_boolean_value("a", False)

        with ThreadPoolExecutor(20) as pool:
            assert list(pool.map(read, range(20))) == [True] * 20
        assert len(bodies) == 1

    def test_for_target_sends_no_keys_and_answers_at_once(self):
        bodies = self.start()
        cp = fw.control_points.for_target(USER)
        assert cp.get_boolean_value("a", False) is True
        assert cp.get_boolean_details("a", False).reason == "TARGETING_MATCH"
        assert cp.get_string_value("b", "x") == "x"
        assert cp.get_string_details("b", "x").error_kind is ErrorKind.CONTROL_POINT_NOT_FOUND
        assert cp.get_number_details("a", "wrong").error_kind is ErrorKind.TYPE_MISMATCH
        assert bodies == [{"targetingKey": "u-1"}]

    def test_for_target_in_local_mode_reads_the_local_values(self):
        lines = []
        start(mode="local", env={}, control_points={"a": {"local": True}}, log=lines.append)
        cp = fw.control_points.for_target(USER)
        assert (cp.get_boolean_details("a", False).reason, cp.get_boolean_details("b", False).reason) == ("STATIC", "DEFAULT")
        assert len([line for line in lines if "'b' is not in your control points" in line]) == 1

    def test_for_target_never_raises(self):
        def kind(context=USER):
            return fw.control_points.for_target(context).get_boolean_details("a", False).error_kind

        assert kind() is ErrorKind.CONFIGURATION  # a failed implicit start
        self.start(lambda body: 503)
        assert kind() is ErrorKind.BACKEND_UNAVAILABLE
        assert kind({"targetingKey": "u-1"}) is ErrorKind.INVALID_CONTEXT
        assert kind(EvaluationContext()) is ErrorKind.INVALID_CONTEXT
        fw.shutdown()
        assert kind() is ErrorKind.ALREADY_CLOSED

    @pytest.mark.parametrize(
        "options, name",
        [
            ({"refresh_interval": timedelta(seconds=1)}, "refresh_interval"),
            ({"refresh_interval": 30}, "refresh_interval"),
            ({"stream": "yes"}, "stream"),
            ({"cache": {"max_age": 60}}, "cache"),
            ({"cache": CacheOptions(max_entries=0)}, "max_entries"),
            ({"cache": CacheOptions(max_age_for={"a": 5})}, "max_age_for"),
            ({"cache": CacheOptions(max_age_for=5)}, "max_age_for"),
        ],
    )
    @pytest.mark.parametrize("where", [{"key": KEY}, {"mode": "local"}])
    def test_a_value_outside_the_limits_raises_from_start_in_each_mode(self, options, name, where):
        with pytest.raises(ConfigurationError, match=name):
            start(env={}, log=lambda line: None, **where, **options)
        assert fw.status().state == "unstarted"

    def test_sp20_only_other_result_options_are_a_conflict(self):
        self.start()
        self.start(refresh_interval=timedelta(0), stream=False, cache=CacheOptions())
        for other in ({"refresh_interval": HALF_MINUTE}, {"cache": CacheOptions(max_entries=5)}):
            with pytest.raises(ConfigurationError, match="different configuration"):
                self.start(**other)

    def test_the_last_known_result_does_not_hide_the_failure_from_status_and_log(self):
        answers = [{"a": True}, 403, 403]
        self.start(lambda body: answers.pop(0))
        reads = [fw.control_points.get_boolean_details("a", False, USER) for _ in range(3)]
        assert [read.reason for read in reads] == ["TARGETING_MATCH", "STALE", "STALE"]
        assert fw.status().last_error_kind == "Authorization"
        assert len(self.lines) == 1 and "the last known results, or their defaults" in self.lines[0]

    @pytest.mark.parametrize("for_target", [False, True])
    def test_a_log_function_that_uses_fw_does_not_wait_for_the_call_that_failed(self, for_target):
        kinds, waits = [], []

        def read():
            cp = fw.control_points.for_target(USER) if for_target else None
            decision = cp.get_boolean_details("a", False) if cp else fw.control_points.get_boolean_details("a", False, USER)
            kinds.append(decision.error_kind)

        def log(line):
            other = threading.Thread(target=read, daemon=True)
            other.start()
            other.join(2)
            waits.append(other.is_alive())
            read()
            fw.shutdown()

        start(key=KEY, url=URL, env={}, log=log, transport=answering(lambda body: 503), refresh_interval=HALF_MINUTE)
        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        reader.join(5)
        assert waits == [False] and not reader.is_alive() and kinds == [ErrorKind.BACKEND_UNAVAILABLE] * 3
        assert fw.status().state == "shutdown"


def test_for_target_of_a_runtime_without_a_cache():
    class OnlyResolve:
        def initialize(self):
            pass

    for adapter, kind in [(InMemoryAdapter({"a": {"value": True}}), None), (OnlyResolve(), ErrorKind.UNSUPPORTED_CAPABILITY)]:
        runtime = FireweaveRuntime(adapter)
        runtime.initialize()
        target = FireweaveClient(runtime).control_points.for_target(USER)
        assert target.get_boolean_details("a", False).error_kind is kind


def test_surface_the_nine_methods_without_a_context():
    path = Path(__file__).resolve().parents[3] / "conformance" / "surface" / "control-points.surface.json"
    surface = json.loads(path.read_text(encoding="utf-8"))
    names = {}
    for method in surface["methods"]:
        name = "".join(f"_{c.lower()}" if c.isupper() else c for c in method["name"])
        names[name] = [arg for arg in method["args"] if arg != "context?"]
    assert sorted(n for n in dir(TargetControlPoints) if not n.startswith("_")) == sorted(names)
    for name, args in names.items():
        assert len(inspect.signature(getattr(TargetControlPoints, name)).parameters) == len(args) + 1, name
    assert {"for_target", *names} == {n for n in dir(fw.control_points) if not n.startswith("_")}
