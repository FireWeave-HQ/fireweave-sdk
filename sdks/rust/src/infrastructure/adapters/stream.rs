//! The change stream (`spec/result-cache.md` section 8): one connection to
//! `POST /v1/control-points/stream` that says which results are not new any
//! more. It never carries a value, and every failure leaves the reads as
//! they are.

use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::io::Read;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use crate::domain::types::JsonValue;

const STREAM_PATH: &str = "/v1/control-points/stream";
const REOPEN: Duration = Duration::from_secs(20);
const RETRY_MIN: Duration = Duration::from_secs(60);
const RETRY_MAX: Duration = Duration::from_secs(300);
/// Two missed heartbeats.
const SILENCE: Duration = Duration::from_secs(30);

/// What the stream tells the SDK.
pub(crate) struct Listener {
    /// These control points changed; `None` means all of them. Also called
    /// at the first byte of each stream.
    pub(crate) on_change: Box<dyn Fn(Option<Vec<String>>) + Send>,
    pub(crate) on_unauthorized: Box<dyn Fn() + Send>,
    pub(crate) log: Box<dyn Fn(&str) + Send>,
}

/// The answer to a stream request.
pub(crate) enum Opened {
    /// The body ends, or fails, after 30 seconds without a byte.
    Stream(Box<dyn Read>),
    Refused {
        status: u16,
        error: Option<String>,
    },
    NotAStream,
    NoAnswer,
}

/// The connection, the clock and the random number; a test has its own.
pub(crate) trait Host: Send + Sync {
    fn open(&self) -> Opened;
    fn now(&self) -> Instant;
    /// From 0 to 1.
    fn random(&self) -> f64;
    /// Waits in the thread of the stream until `until`; it may return
    /// earlier.
    fn pause(&self, until: Instant);
    /// Ends the connection. The caller then unparks the thread.
    fn close(&self);
}

/// Keeps one stream open in its own thread, until it is dropped. The drop
/// does not wait for the thread.
pub(crate) struct ChangeStream {
    host: Arc<dyn Host>,
    closed: Arc<AtomicBool>,
    thread: Option<thread::Thread>,
}

impl ChangeStream {
    pub(crate) fn open(host: impl Host + 'static, listener: Listener) -> Self {
        let host: Arc<dyn Host> = Arc::new(host);
        let closed = Arc::new(AtomicBool::new(false));
        let mut follower = Follower {
            host: Arc::clone(&host),
            closed: Arc::clone(&closed),
            listener,
            logged: false,
        };
        // Without a thread there is no stream, and reads work as before.
        let thread = thread::Builder::new()
            .name("fireweave-stream".to_string())
            .spawn(move || follower.follow())
            .ok()
            .map(|handle| handle.thread().clone());
        ChangeStream {
            host,
            closed,
            thread,
        }
    }
}

impl Drop for ChangeStream {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::SeqCst);
        self.host.close();
        if let Some(thread) = &self.thread {
            thread.unpark();
        }
    }
}

struct Follower {
    host: Arc<dyn Host>,
    closed: Arc<AtomicBool>,
    listener: Listener,
    logged: bool,
}

impl Follower {
    fn follow(&mut self) {
        while let Some(wait) = self.one_stream() {
            let until = self.host.now() + wait;
            while !self.is_closed() && self.host.now() < until {
                self.host.pause(until);
            }
            if self.is_closed() {
                return;
            }
        }
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Runs one stream to its end. Gives the time until the next one; `None`
    /// means never again.
    fn one_stream(&mut self) -> Option<Duration> {
        // The stream is open at its first byte: a proxy can send the headers and hold the data back.
        let mut opened_at = None;
        let why = match self.host.open() {
            Opened::NoAnswer => "no answer".to_string(),
            Opened::NotAStream => "the answer is not a stream".to_string(),
            Opened::Refused { status, error } => {
                if status == 503 && error.as_deref() == Some("SERVER_STOPPING") {
                    return Some(REOPEN.mul_f64(self.host.random()));
                }
                if status == 401 {
                    (self.listener.on_unauthorized)();
                }
                let why = format!("HTTP {status}");
                if matches!(status, 400 | 401 | 404) {
                    self.not_available(&why);
                    return None;
                }
                why
            }
            Opened::Stream(mut body) => {
                let mut messages = Messages::default();
                let mut bytes = [0; 4096];
                while let Ok(n @ 1..) = body.read(&mut bytes) {
                    if self.is_closed() {
                        return None;
                    }
                    if opened_at.is_none() {
                        opened_at = Some(self.host.now());
                        (self.listener.on_change)(None);
                    }
                    for keys in messages.read(&bytes[..n]) {
                        (self.listener.on_change)(keys);
                    }
                }
                "the connection ends at once or has no data".to_string()
            }
        };
        if opened_at.is_some_and(|at| self.host.now() - at >= SILENCE) {
            return Some(REOPEN.mul_f64(self.host.random()));
        }
        self.not_available(&why);
        Some(RETRY_MIN + (RETRY_MAX - RETRY_MIN).mul_f64(self.host.random()))
    }

    fn not_available(&mut self, why: &str) {
        if self.logged || self.is_closed() {
            return;
        }
        self.logged = true;
        let line = format!("[fireweave] No change stream from fw-server ({why}). Control points still work: new results come after refresh_interval.");
        // A log sink that panics must not end the stream.
        let _ = catch_unwind(AssertUnwindSafe(|| (self.listener.log)(&line)));
    }
}

/// Reads server-sent events: `event: change` with `{ keys?, spreadMs }`.
#[derive(Default)]
struct Messages {
    /// The start of a line whose end did not arrive yet.
    rest: Vec<u8>,
    event: String,
    data: String,
}

impl Messages {
    /// The control points of each message that ends in `bytes`; `None` means
    /// all of them.
    fn read(&mut self, bytes: &[u8]) -> Vec<Option<Vec<String>>> {
        let mut changes = Vec::new();
        self.rest.extend_from_slice(bytes);
        while let Some(end) = self.rest.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.rest.drain(..=end).collect();
            let line = String::from_utf8_lossy(&line);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                if self.event == "change" {
                    changes.push(changed_keys(&self.data));
                }
                self.event.clear();
                self.data.clear();
            } else if let Some(event) = line.strip_prefix("event:") {
                self.event = event.trim().to_string();
            } else if let Some(data) = line.strip_prefix("data:") {
                self.data.push_str(data);
            }
        }
        changes
    }
}

/// Data that cannot be read means that everything can be different.
fn changed_keys(data: &str) -> Option<Vec<String>> {
    let data: JsonValue = serde_json::from_str(data).ok()?;
    let keys = data.get("keys")?.as_array()?;
    keys.iter()
        .map(|key| key.as_str().map(str::to_string))
        .collect()
}

/// fw-server over HTTP, with a connection of its own.
pub(crate) struct HttpHost {
    url: String,
    authorization: String,
    agent: ureq::Agent,
}

impl HttpHost {
    pub(crate) fn new(api_url: &str, api_key: &str) -> Self {
        HttpHost {
            url: format!("{api_url}{STREAM_PATH}"),
            authorization: format!("Bearer {api_key}"),
            // No limit for the whole stream, only for each step.
            agent: ureq::Agent::config_builder()
                .timeout_resolve(Some(SILENCE))
                .timeout_connect(Some(SILENCE))
                .timeout_per_read(Some(SILENCE))
                .timeout_per_write(Some(SILENCE))
                .http_status_as_error(false)
                .build()
                .into(),
        }
    }
}

impl Host for HttpHost {
    fn open(&self) -> Opened {
        let answer = self
            .agent
            .post(&self.url)
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream")
            .header("Authorization", &self.authorization)
            .send("{}");
        let Ok(mut response) = answer else {
            return Opened::NoAnswer;
        };
        let status = response.status().as_u16();
        if status != 200 {
            let body = response.body_mut().read_to_string().unwrap_or_default();
            let body: JsonValue = serde_json::from_str(&body).unwrap_or_default();
            let error = body.get("error").and_then(JsonValue::as_str);
            return Opened::Refused {
                status,
                error: error.map(str::to_string),
            };
        }
        let content_type = response.headers().get("content-type");
        if !content_type.is_some_and(|t| t.as_bytes().starts_with(b"text/event-stream")) {
            return Opened::NotAStream;
        }
        Opened::Stream(Box::new(response.into_body().into_reader()))
    }

    fn now(&self) -> Instant {
        Instant::now()
    }

    /// std has no random number: each `RandomState` hashes with other keys.
    fn random(&self) -> f64 {
        RandomState::new().hash_one(0) as f64 / u64::MAX as f64
    }

    fn pause(&self, until: Instant) {
        thread::park_timeout(until.saturating_duration_since(Instant::now()));
    }

    fn close(&self) {
        self.agent.clone().shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, RecvTimeoutError};

    /// The thread waits 1 to 5 minutes after "no answer". It holds the
    /// listener until its end.
    #[test]
    fn a_drop_ends_the_thread_while_it_waits_for_the_next_stream() {
        let (alive, ends) = channel();
        let listener = Listener {
            on_change: Box::new(|_| {}),
            on_unauthorized: Box::new(|| {}),
            log: Box::new(move |line| alive.send(line.to_string()).unwrap()),
        };
        // Port 1 refuses each connection.
        let stream = ChangeStream::open(HttpHost::new("http://127.0.0.1:1", "key"), listener);
        assert!(ends.recv().unwrap().contains("no answer"));
        thread::sleep(Duration::from_millis(50)); // the thread is at its wait now
        drop(stream);
        let end = ends.recv_timeout(Duration::from_secs(5));
        assert_eq!(end, Err(RecvTimeoutError::Disconnected));
    }

    #[test]
    fn random_is_from_0_to_1_and_not_constant() {
        let host = HttpHost::new("http://127.0.0.1:1", "key");
        let numbers: Vec<f64> = (0..1_000).map(|_| host.random()).collect();
        assert!(numbers.iter().all(|n| (0.0..=1.0).contains(n)));
        let mean = numbers.iter().sum::<f64>() / 1_000.0;
        assert!((0.4..0.6).contains(&mean), "{mean}");
    }
}
