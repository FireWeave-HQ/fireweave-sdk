//! A loopback fw-server for `tests/result_cache.rs` and `tests/stream.rs`:
//! one thread for each connection, and the test writes the answer.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use fireweave::start::LogFn;
use fireweave::{EvaluationContext, JsonValue};

pub struct Request {
    pub head: String,
    pub body: JsonValue,
}

type Handler = Box<dyn Fn(&Request, &mut TcpStream) + Send + Sync>;

pub struct Server {
    pub url: String,
    pub requests: Arc<Mutex<Vec<Request>>>,
    handler: Arc<Mutex<Arc<Handler>>>,
}

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Server {
    pub fn start(handler: impl Fn(&Request, &mut TcpStream) + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let server = Server {
            url: format!("http://{}", listener.local_addr().expect("address")),
            requests: Arc::default(),
            handler: Arc::new(Mutex::new(Arc::new(Box::new(handler)))),
        };
        let (requests, handler) = (server.requests.clone(), server.handler.clone());
        thread::spawn(move || {
            for mut stream in listener.incoming().flatten() {
                let (requests, handler) = (requests.clone(), handler.clone());
                thread::spawn(move || {
                    let Some(request) = read_request(&mut stream) else {
                        return;
                    };
                    let handler = lock(&handler).clone();
                    let copy = Request {
                        head: request.head.clone(),
                        body: request.body.clone(),
                    };
                    lock(&requests).push(copy);
                    handler(&request, &mut stream);
                });
            }
        });
        server
    }

    pub fn answer_with(&self, handler: impl Fn(&Request, &mut TcpStream) + Send + Sync + 'static) {
        *lock(&self.handler) = Arc::new(Box::new(handler));
    }

    /// The number of requests to a path that ends like this.
    pub fn count(&self, path: &str) -> usize {
        let line = format!("{path} HTTP/1.1");
        let requests = lock(&self.requests);
        requests
            .iter()
            .filter(|r| r.head.lines().next().is_some_and(|l| l.ends_with(&line)))
            .count()
    }
}

fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let mut bytes = Vec::new();
    let mut chunk = [0; 1024];
    loop {
        let n = stream.read(&mut chunk).ok().filter(|n| *n > 0)?;
        bytes.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&bytes);
        // The body is one JSON object, so it is complete as soon as it parses.
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            if let Ok(body) = serde_json::from_str(body) {
                let head = head.to_string();
                return Some(Request { head, body });
            }
        }
    }
}

pub fn respond(stream: &mut TcpStream, status: u16, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

/// The control point `a` is on, and so is each one that was asked.
pub fn all_on(request: &Request, stream: &mut TcpStream) {
    let asked = request.body["controlPointKeys"].as_array().cloned();
    let decisions: Vec<JsonValue> = asked
        .unwrap_or_else(|| vec!["a".into()])
        .into_iter()
        .map(|key| {
            serde_json::json!({ "controlPointKey": key, "value": true, "reason": "TARGETING_MATCH", "found": true })
        })
        .collect();
    let body = serde_json::json!({ "decisions": decisions });
    respond(stream, 200, &body.to_string());
}

pub fn user(key: &str) -> EvaluationContext {
    EvaluationContext::new().with_targeting_key(key)
}

#[derive(Clone, Default)]
pub struct Lines(Arc<Mutex<Vec<String>>>);

impl Lines {
    pub fn sink(&self) -> LogFn {
        let lines = self.0.clone();
        Arc::new(move |line: &str| lock(&lines).push(line.to_string()))
    }

    pub fn count(&self, text: &str) -> usize {
        lock(&self.0).iter().filter(|l| l.contains(text)).count()
    }
}

/// Waits until `done`, at most 10 seconds.
pub fn eventually(what: &str, done: impl Fn() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(start.elapsed() < Duration::from_secs(10), "never: {what}");
        thread::sleep(Duration::from_millis(5));
    }
}
