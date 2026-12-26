"""The change stream over real sockets, and what contracts/cache/stream-*.json
cannot say: odd bytes, faulty sinks, a fork, and the end of the process."""

from __future__ import annotations

import http.server
import json
import os
import socket
import subprocess
import sys
import threading
import time
from datetime import timedelta

import pytest

from fireweave import EvaluationContext, init_fireweave
from fireweave.infrastructure.adapters import remote
from fireweave.infrastructure.adapters import stream as change_stream
from fireweave.infrastructure.adapters.stream import ChangeStream
from fireweave.start import fw, start

KEY = "project-api-key_abc123"
USER = EvaluationContext("u-1")
HOUR = timedelta(hours=1)
CHANGE_A = b'event: change\ndata: {"keys":["a"],"spreadMs":1000}\n\n'


def until(done, what="the condition"):
    deadline = time.monotonic() + 10
    while not done():
        assert time.monotonic() < deadline, f"timed out: {what}"
        time.sleep(0.005)


class FakeFwServer:
    """Evaluate gives `values`. Each stream stays open until its client goes away."""

    def __init__(self):
        fake = self
        self.values = {"a": True}
        self.refuse = None
        self.first = b": ok\n\n"
        self.streams = []
        self.requests = []
        self.evaluated_by = []

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fake.requests.append((self.path, dict(self.headers), body))
                if not self.path.endswith("/stream"):
                    self.reply(200, {"decisions": [{"controlPointKey": k, "value": v, "found": True} for k, v in fake.values.items()]})
                elif fake.refuse is not None:
                    self.reply(*fake.refuse)
                else:
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.end_headers()
                    if fake.first:
                        self.send(fake.first)
                    fake.streams.append(self)
                    self.connection.recv(1)  # until the client goes away
                    fake.streams.remove(self)
                    self.close_connection = True

            def send(self, data):
                self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))

            def reply(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        class Server(http.server.ThreadingHTTPServer):
            def handle_error(self, request, client_address):
                pass

        self.server = Server(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stream_requests(self):
        return [request for request in self.requests if request[0].endswith("/stream")]


@pytest.fixture()
def server():
    fake = FakeFwServer()
    yield fake
    fake.server.shutdown()
    fake.server.server_close()


def no_stream_thread():
    return not any(thread.name == "fireweave-stream" for thread in threading.enumerate())


@pytest.fixture()
def follow():
    streams = []

    def open_one(url, **options):
        given = {"on_change": lambda keys: None, "on_unauthorized": lambda: None, "log": lambda line: None, **options}
        streams.append(ChangeStream(url, KEY, **given))
        streams[-1].start()
        return streams[-1]

    yield open_one
    for stream in streams:
        stream.close()
    until(no_stream_thread, "the thread ends")


def test_the_request_and_messages_that_arrive_in_pieces(server, follow):
    server.first = b": ok"
    changes = []
    follow(server.url + "/", on_change=changes.append)
    until(lambda: server.streams)
    for piece in (
        b"\n\nevent: cha", b"nge\r\nda", b'ta: {"keys":["a"],', b'"spreadMs":0}\r\n\r', b"\nevent: other\ndata: {}\n\n",
        b"event: change\ndata: not json\n\n", b'event: change\ndata: {"keys":[["a"]]}\n\n', b'event: change\ndata: {"spreadMs":0}\n\n',
        b"event: change\ndata: " + b"[" * 100_000 + b"\n\n",
    ):  # fmt: skip
        server.streams[0].send(piece)
    until(lambda: len(changes) == 6, "all messages")
    assert changes == [None, ["a"], None, None, None, None], "open, one key, then all"
    ((path, headers, body),) = server.requests
    assert (path, body, headers["Authorization"]) == ("/v1/control-points/stream", {}, f"Bearer {KEY}")
    assert (headers["Content-Type"], headers["Accept"]) == ("application/json", "text/event-stream")


@pytest.mark.parametrize("first", [b": ok\n\n", b""])
def test_close_ends_the_connection_and_the_thread(server, follow, first):
    server.first = first
    lines = []
    stream = follow(server.url, log=lines.append)
    until(lambda: server.streams)
    stream.close()
    until(no_stream_thread, "the thread ends")
    until(lambda: not server.streams, "the connection ends")
    assert (len(server.requests), lines) == (1, [])


def test_the_stream_uses_the_proxy_of_the_environment_as_the_other_calls(server, follow, monkeypatch):
    for name in ("no_proxy", "NO_PROXY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("http_proxy", server.url)
    monkeypatch.setattr(remote, "_OPENER", {})  # build a fresh opener under this environment
    follow("http://127.0.0.1:9")
    until(lambda: server.streams)
    assert server.requests[0][0] == "http://127.0.0.1:9/v1/control-points/stream"


def test_the_time_for_the_first_byte_holds_for_headers_that_arrive_in_pieces(monkeypatch, follow):
    """Each piece comes in time, but no byte of the stream (ST-7)."""
    monkeypatch.setattr(change_stream, "_SILENCE_S", 0.4)
    listener = socket.create_server(("127.0.0.1", 0))

    def drip():
        connection, _ = listener.accept()
        with connection:
            connection.recv(65536)
            for byte in b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n":
                try:
                    connection.sendall(bytes([byte]))
                except OSError:
                    return
                time.sleep(0.1)

    threading.Thread(target=drip, daemon=True).start()
    lines = []
    begin = time.monotonic()
    follow(f"http://127.0.0.1:{listener.getsockname()[1]}", log=lines.append)
    until(lambda: lines)
    listener.close()
    assert "no answer" in lines[0] and time.monotonic() - begin < 1.5


class NoThread:
    def __init__(self, **options):
        pass

    def start(self):
        raise RuntimeError("can't start new thread")


def test_no_thread_for_the_stream_is_one_log_line(monkeypatch):
    monkeypatch.setattr(change_stream, "Thread", NoThread)
    lines = []
    client = init_fireweave(mode="remote", api_key=KEY, api_url="http://127.0.0.1:1", stream=True, log=lines.append)
    client.shutdown()
    assert len(lines) == 1 and "can't start new thread" in lines[0]


@pytest.mark.usefixtures("start_profile")
class TestStart:
    def start(self, server, **options):
        self.lines = []
        given = {"log": self.lines.append, "refresh_interval": HOUR, **options}
        start(key=KEY, url=server.url, env={}, stream=True, **given)

    def read(self):
        return fw.control_points.get_boolean_value("a", False, USER)

    def test_a_message_brings_the_change_to_the_next_read_and_shutdown_closes_the_connection(self, server):
        self.start(server)
        until(lambda: server.streams)
        time.sleep(0.05)
        assert self.read() is True
        server.values = {"a": False}
        assert self.read() is True, "from memory"
        server.streams[0].send(CHANGE_A)
        until(lambda: self.read() is False, "the change")
        fw.shutdown()
        until(lambda: not server.streams, "the stream is closed")
        until(no_stream_thread, "the thread ends")
        assert self.lines == []

    def test_an_old_fw_server_one_log_line_and_the_state_stays_ready(self, server):
        server.refuse = (404, {"ok": False, "error": "NOT_FOUND"})
        self.start(server)
        until(lambda: self.lines and no_stream_thread())
        assert "No change stream from fw-server (HTTP 404)" in self.lines[0]
        assert self.read() is True
        assert (fw.status().state, fw.status().last_error_kind, len(self.lines)) == ("ready", None, 1)

    def test_a_log_sink_that_raises_leaves_the_reads_as_they_are(self, server):
        server.refuse = (404, {})

        def sink(line):
            raise RuntimeError("sink")

        self.start(server, log=sink)
        until(no_stream_thread)
        assert self.read() is True

    def test_an_explicit_0_opens_no_stream_and_says_so_once(self, server):
        self.start(server, refresh_interval=timedelta(0))
        assert no_stream_thread()
        assert (self.read(), self.read()) == (True, True)
        assert [path for path, _, _ in server.requests] == ["/v1/control-points/evaluate"] * 2
        assert len(self.lines) == 1 and "refresh_interval" in self.lines[0]

    def test_a_transport_option_has_no_stream_one_log_line(self, server):
        self.start(server, transport=lambda *a: (200, {"decisions": [{"controlPointKey": "a", "value": True, "found": True}]}))
        until(lambda: self.lines and no_stream_thread())
        assert self.read() is True
        assert (len(self.lines), server.requests) == (1, [])

    def test_sp20_stream_alone_is_stream_with_30_seconds(self, server):
        self.start(server, refresh_interval=None)
        self.start(server, refresh_interval=timedelta(seconds=30))
        with pytest.raises(Exception, match="different configuration"):
            self.start(server, refresh_interval=timedelta(0))

    @pytest.mark.skipif(not hasattr(os, "fork"), reason="POSIX only")
    @pytest.mark.filterwarnings("ignore:.*fork.*:DeprecationWarning")
    @pytest.mark.parametrize("through_start", [True, False])
    def test_a_forked_child_opens_its_own_stream_and_the_one_of_the_parent_stays(self, server, through_start):
        if through_start:
            self.start(server)
            client = fw
        else:
            client = init_fireweave(mode="remote", api_key=KEY, api_url=server.url, stream=True)
        read = client.control_points.get_boolean_value
        until(lambda: len(server.streams) == 1)
        parents = server.streams[0]
        go, ready = os.pipe()
        pid = os.fork()
        if pid == 0:  # pragma: no cover - runs in the child
            code = 1
            try:
                os.read(go, 1)
                if no_stream_thread() and read("a", False, USER) and not no_stream_thread():
                    os.read(go, 1)
                    client.shutdown()
                    code = 0
            finally:
                os._exit(code)
        try:
            time.sleep(0.05)
            assert len(server.stream_requests()) == 1, "a child that did not read opens no stream"
            os.write(ready, b"1")
            until(lambda: len(server.streams) == 2, "the stream of the child")
        finally:
            os.write(ready, b"1")
            _, status = os.waitpid(pid, 0)
        assert os.waitstatus_to_exitcode(status) == 0
        until(lambda: len(server.streams) == 1, "the stream of the child ends")
        time.sleep(0.05)
        assert server.streams == [parents]
        assert read("a", False, USER) is True
        server.values = {"a": False}
        parents.send(CHANGE_A)
        until(lambda: read("a", True, USER) is False, "the parent still gets messages")
        client.shutdown()


@pytest.mark.skipif(not hasattr(os, "fork"), reason="POSIX only")
@pytest.mark.filterwarnings("ignore:.*fork.*:DeprecationWarning")
def test_a_child_that_only_shuts_down_does_not_end_the_stream_of_the_parent(server):
    client = init_fireweave(mode="remote", api_key=KEY, api_url=server.url, stream=True)
    until(lambda: server.streams)
    pid = os.fork()
    if pid == 0:  # pragma: no cover - runs in the child
        client.shutdown()
        os._exit(0)
    os.waitpid(pid, 0)
    time.sleep(0.1)
    assert len(server.streams) == 1
    client.shutdown()
    until(no_stream_thread)


def test_a_process_with_an_open_stream_exits_by_itself(server):
    script = f"""
import time
from fireweave import EvaluationContext
from fireweave.start import fw, start
start(key={KEY!r}, url={server.url!r}, env={{}}, stream=True)
time.sleep(0.3)
print(fw.control_points.get_boolean_value("a", False, EvaluationContext("u-1")))
"""
    done = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=20)
    assert (done.returncode, done.stdout, done.stderr) == (0, "True\n", "")
    assert len(server.stream_requests()) == 1, "the stream was open"
