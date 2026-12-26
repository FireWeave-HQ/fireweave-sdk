//! The change stream over real HTTP. The times and the shared fixtures run
//! with a fake clock in `tests/unit/cache_contracts.rs`.

#[allow(dead_code)] // each test file uses a part of it
mod support;

use std::io::{Read, Write};
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use fireweave::{init_fireweave_with, ErrorKind, FireweaveClient, InitOptions, ResultOptions};
use support::{all_on, eventually, lock, respond, user, Lines, Request, Server};

const KEY: &str = "project-api-key_abc123";
const STREAM: &str = "/v1/control-points/stream";
const EVALUATE: &str = "/v1/control-points/evaluate";

fn send(stream: &mut TcpStream, text: &str) {
    write!(stream, "{:x}\r\n{text}\r\n", text.len()).expect("write a chunk");
}

/// fw-server that gives each open stream to the test.
fn server() -> (Server, Receiver<TcpStream>) {
    let (opened, streams) = channel();
    let opened = Mutex::new(opened);
    let server = Server::start(move |request: &Request, stream: &mut TcpStream| {
        if !request.head.contains(STREAM) {
            return all_on(request, stream);
        }
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nTransfer-Encoding: chunked\r\n\r\n";
        stream.write_all(head.as_bytes()).expect("write the head");
        let stream = stream.try_clone().expect("clone");
        let _ = lock(&opened).send(stream);
    });
    (server, streams)
}

fn client(server: &Server, lines: &Lines) -> FireweaveClient {
    let sink = lines.sink();
    init_fireweave_with(
        InitOptions::remote(KEY, server.url.as_str()).with_log(move |line| sink(line)),
        ResultOptions::default().with_stream(true),
    )
    .expect("init")
}

fn read(client: &FireweaveClient, key: &str) {
    let user = user("u-1");
    assert!(client
        .control_points
        .get_boolean_value(key, false, Some(&user)));
}

#[test]
fn a_message_in_pieces_makes_its_control_points_old() {
    let (server, streams) = server();
    let lines = Lines::default();
    let client = client(&server, &lines);
    let mut stream = streams.recv().unwrap();
    {
        let requests = lock(&server.requests);
        let head = requests[0].head.to_lowercase();
        assert!(head.starts_with(&format!("post {STREAM} ")), "{head}");
        for header in [
            "authorization: bearer project-api-key_abc123",
            "content-type: application/json",
            "accept: text/event-stream",
        ] {
            assert!(head.contains(header), "{head}");
        }
        assert_eq!(requests[0].body, serde_json::json!({}));
    }
    // The first byte opens the stream: all results are old.
    read(&client, "a");
    send(&mut stream, ": ok\n\n");
    eventually("the results are old", || {
        read(&client, "a");
        server.count(EVALUATE) == 2
    });
    read(&client, "b");
    assert_eq!(server.count(EVALUATE), 3);
    for piece in [
        "event: cha",
        "nge\r\nda",
        "ta: {\"keys\":[\"a\"],",
        "\"spreadMs\":0}\r\n\r",
        "\nevent: other\ndata: {}\n\n",
    ] {
        send(&mut stream, piece);
    }
    eventually("a is old", || {
        read(&client, "a");
        server.count(EVALUATE) == 4
    });
    read(&client, "b");
    assert_eq!(server.count(EVALUATE), 4, "b is still new");
    send(&mut stream, "event: change\ndata: not json\n\n");
    eventually("all are old", || {
        read(&client, "b");
        server.count(EVALUATE) == 5
    });
    assert_eq!(server.count(STREAM), 1);
    assert_eq!(lines.count(""), 0);
    client.shutdown();
}

/// The server sees the end of the connection, long before a heartbeat.
fn assert_ended(mut stream: TcpStream) {
    let limit = Some(Duration::from_secs(5));
    stream.set_read_timeout(limit).unwrap();
    let end = stream.read(&mut [0; 16]);
    let timed_out = |e: &std::io::Error| e.kind() == std::io::ErrorKind::WouldBlock;
    assert!(
        matches!(&end, Ok(0)) || matches!(&end, Err(e) if !timed_out(e)),
        "{end:?}"
    );
}

#[test]
fn shutdown_ends_the_connection_and_does_not_wait() {
    let (server, streams) = server();
    let client = client(&server, &Lines::default());
    let mut stream = streams.recv().unwrap();
    send(&mut stream, ": ok\n\n");
    let start = Instant::now();
    client.shutdown();
    assert!(start.elapsed() < Duration::from_secs(1));
    assert_ended(stream);
    assert_eq!(server.count(STREAM), 1);
}

#[test]
fn a_client_that_is_dropped_ends_its_stream() {
    let (server, streams) = server();
    let client = client(&server, &Lines::default());
    let stream = streams.recv().unwrap();
    drop(client);
    assert_ended(stream);
}

#[test]
fn an_old_server_gives_one_line_and_the_reads_work() {
    let server = Server::start(|request, stream| {
        if request.head.contains(STREAM) {
            return respond(stream, 404, r#"{"ok":false,"error":"NOT_FOUND"}"#);
        }
        all_on(request, stream);
    });
    let lines = Lines::default();
    let client = client(&server, &lines);
    eventually("the line", || lines.count("No change stream") == 1);
    assert_eq!(lines.count("HTTP 404"), 1);
    read(&client, "a");
    read(&client, "a");
    assert_eq!(server.count(EVALUATE), 1);
    client.shutdown();
}

/// ST-7, RC-12: a 401 on the stream deletes the results.
#[test]
fn a_401_on_the_stream_deletes_the_results() {
    let refuse = Arc::new(AtomicBool::new(false));
    let go = refuse.clone();
    let server = Server::start(move |request, stream| {
        if request.head.contains(STREAM) {
            while !go.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(5));
            }
            return respond(stream, 401, "{}");
        }
        all_on(request, stream);
    });
    let lines = Lines::default();
    let client = client(&server, &lines);
    read(&client, "a");
    refuse.store(true, Ordering::SeqCst);
    eventually("the line", || lines.count("HTTP 401") == 1);
    server.answer_with(|_, stream| respond(stream, 500, "{}"));
    let user = user("u-1");
    let read = client
        .control_points
        .get_boolean_details("a", false, Some(&user));
    assert_eq!(read.error_kind, Some(ErrorKind::BackendUnavailable));
    client.shutdown();
}

#[test]
fn a_log_function_that_panics_does_not_stop_the_reads() {
    let server = Server::start(|request, stream| {
        if !request.head.contains(STREAM) {
            all_on(request, stream);
        }
    });
    let client = init_fireweave_with(
        InitOptions::remote(KEY, server.url.as_str()).with_log(|_| panic!("a bug in the sink")),
        ResultOptions::default().with_stream(true),
    )
    .unwrap();
    eventually("the stream", || server.count(STREAM) == 1);
    read(&client, "a");
    client.shutdown();
}
