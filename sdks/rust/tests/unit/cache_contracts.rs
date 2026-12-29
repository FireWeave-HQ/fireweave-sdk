//! The shared result cache and stream suite (`contracts/cache/`,
//! `spec/result-cache.md`) on Rust. Each case runs a real client over real
//! HTTP against a scripted fw-server, with a fake clock, a fixed random
//! number and a scripted stream, and the suite writes
//! `conformance/compatibility-report.cache.rust.json` (gitignored). A port of
//! node's `test/unit/cache-contracts.test.ts`.
//!
//! A module of the library's unit tests (`src/lib.rs`), because the clock and
//! the stream are crate-private.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::application::mode::init_remote;
use crate::infrastructure::adapters::stream::{ChangeStream, Host, Listener, Opened};
use crate::{
    CacheOptions, Decision, EvaluationContext, FireweaveClient, FlagType, InitOptions,
    ResultOptions, TargetControlPoints,
};

const LANG: &str = "rust";

/// fw-server and the clock, as the case scripts them.
struct World {
    state: Mutex<State>,
    changed: Condvar,
}

struct State {
    now: Instant,
    random: f64,
    /// By `target …`, `key …`, or empty for all.
    answers: HashMap<String, Value>,
    calls: u64,
    /// No answer goes out before this number of calls arrived, so reads "at
    /// the same time" are at the same time.
    hold: u64,
    /// Reads at the same time share one call: the time for all to arrive.
    linger: Duration,
    requested_keys: Value,
    stream_answer: Value,
    streams: u64,
    chunks: VecDeque<String>,
    ended: bool,
    closed: bool,
    /// The thread of the stream runs.
    follows: bool,
    /// It waits for something that did not happen yet, or it does not run.
    idle: bool,
    log_lines: u64,
}

impl World {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Changes the world and waits until the stream has seen it.
    fn change(&self, f: impl FnOnce(&mut State)) {
        self.settle();
        let mut st = self.lock();
        f(&mut st);
        st.idle = !st.follows;
        drop(st);
        self.changed.notify_all();
        self.settle();
    }

    fn settle(&self) {
        let st = self.lock();
        let (_guard, late) = self
            .changed
            .wait_timeout_while(st, Duration::from_secs(10), |st| !st.idle)
            .unwrap_or_else(PoisonError::into_inner);
        assert!(!late.timed_out(), "the stream does not come to rest");
    }

    /// The thread of the stream waits here until `ready` gives something.
    fn rest<T>(&self, mut ready: impl FnMut(&mut State) -> Option<T>) -> T {
        let mut st = self.lock();
        loop {
            if let Some(value) = ready(&mut st) {
                return value;
            }
            if !st.idle {
                st.idle = true;
                self.changed.notify_all();
            }
            st = self
                .changed
                .wait(st)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn answer(&self, body: &Value) -> Value {
        let mut st = self.lock();
        st.calls += 1;
        let keys = body.get("controlPointKeys").cloned().unwrap_or_default();
        st.requested_keys = keys.clone();
        self.changed.notify_all();
        let st = self
            .changed
            .wait_while(st, |st| st.calls < st.hold)
            .unwrap_or_else(PoisonError::into_inner);
        let linger = st.linger;
        drop(st);
        thread::sleep(linger);
        let st = self.lock();
        let target = body["targetingKey"].as_str().unwrap_or_default();
        let key = keys[0].as_str().unwrap_or_default();
        [format!("target {target}"), format!("key {key}")]
            .iter()
            .find_map(|name| st.answers.get(name))
            .or_else(|| st.answers.get(""))
            .cloned()
            .unwrap_or_else(|| json!({ "status": 500 }))
    }

    fn serve(self: Arc<Self>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let url = format!("http://{}", listener.local_addr().expect("address"));
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let world = Arc::clone(&self);
                thread::spawn(move || world.handle(stream));
            }
        });
        url
    }

    fn handle(&self, mut stream: TcpStream) {
        let Some(body) = read_body(&mut stream) else {
            return;
        };
        let answer = self.answer(&body);
        if answer["networkError"] == true {
            return;
        }
        if answer["timeout"] == true {
            thread::sleep(Duration::from_secs(2));
            return;
        }
        let mut status = answer["status"].as_u64().unwrap_or(200);
        let text = if answer["html"] == true {
            "<html></html>".to_string()
        } else if let Some(body) = answer.get("body") {
            body.to_string()
        } else if let Some(known) = answer["decisions"].as_object() {
            status = 200;
            let asked: Vec<&str> = match body["controlPointKeys"].as_array() {
                Some(keys) => keys.iter().filter_map(Value::as_str).collect(),
                None => known.keys().map(String::as_str).collect(),
            };
            let decision = |key: &&str| match known.get(*key) {
                Some(value) => {
                    json!({ "controlPointKey": key, "value": value, "reason": "TARGETING_MATCH", "found": true, "enabled": true })
                }
                None => {
                    json!({ "controlPointKey": key, "value": null, "reason": "ERROR", "found": false })
                }
            };
            let mut out = json!({ "decisions": asked.iter().map(decision).collect::<Vec<_>>() });
            if answer["quotaLimited"] == true {
                out["quotaLimited"] = json!(true);
            }
            out.to_string()
        } else {
            json!({ "ok": false }).to_string()
        };
        let _ = write!(
            stream,
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
            text.len()
        );
    }
}

fn read_body(stream: &mut TcpStream) -> Option<Value> {
    let mut bytes = Vec::new();
    let mut chunk = [0; 1024];
    loop {
        let n = stream.read(&mut chunk).ok().filter(|n| *n > 0)?;
        bytes.extend_from_slice(&chunk[..n]);
        let text = String::from_utf8_lossy(&bytes);
        // The body is one JSON object, so it is complete as soon as it parses.
        if let Some(body) = text
            .split_once("\r\n\r\n")
            .and_then(|(_, body)| serde_json::from_str(body).ok())
        {
            return Some(body);
        }
    }
}

struct FakeHost(Arc<World>);

impl Host for FakeHost {
    fn open(&self) -> Opened {
        let mut st = self.0.lock();
        st.streams += 1;
        st.chunks.clear();
        st.ended = false;
        let answer = st.stream_answer.clone();
        let status = answer["status"].as_u64().unwrap_or(200) as u16;
        if answer["html"] == true {
            return Opened::NotAStream;
        }
        if status != 200 {
            return Opened::Refused {
                status,
                error: answer["error"].as_str().map(str::to_string),
            };
        }
        if answer["silent"] != true {
            st.chunks.push_back(": ok\n\n".to_string());
        }
        Opened::Stream(Box::new(FakeBody {
            world: Arc::clone(&self.0),
            heard: st.now,
        }))
    }

    fn now(&self) -> Instant {
        self.0.lock().now
    }

    fn random(&self) -> f64 {
        self.0.lock().random
    }

    fn pause(&self, until: Instant) {
        self.0
            .rest(|st| (st.closed || st.now >= until).then_some(()));
    }

    fn close(&self) {
        self.0.lock().closed = true;
        self.0.changed.notify_all();
    }
}

struct FakeBody {
    world: Arc<World>,
    heard: Instant,
}

impl Read for FakeBody {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let heard = self.heard;
        let (chunk, now): (io::Result<String>, _) = self.world.rest(|st| {
            let silent = st.now - heard >= Duration::from_secs(30);
            match st.chunks.pop_front() {
                Some(chunk) => Some((Ok(chunk), st.now)),
                None if st.ended => Some((Ok(String::new()), st.now)),
                None if st.closed || silent => Some((Err(io::ErrorKind::TimedOut.into()), st.now)),
                None => None,
            }
        });
        self.heard = now;
        let chunk = chunk?;
        buf[..chunk.len()].copy_from_slice(chunk.as_bytes());
        Ok(chunk.len())
    }
}

/// The thread of the stream drops its listener at its end.
struct AtEnd(Arc<World>);

impl Drop for AtEnd {
    fn drop(&mut self) {
        let mut st = self.0.lock();
        (st.follows, st.idle) = (false, true);
        drop(st);
        self.0.changed.notify_all();
    }
}

fn millis(value: &Value) -> Option<Duration> {
    value.as_u64().map(Duration::from_millis)
}

/// `None`: a `Duration` cannot say these options (a negative time).
fn result_options(options: &Value) -> Option<ResultOptions> {
    let mut out = ResultOptions::default().with_stream(options["stream"] == true);
    if let Some(interval) = options.get("refreshIntervalMs") {
        out = out.with_refresh_interval(millis(interval)?);
    }
    let given = &options["cache"];
    let mut cache = CacheOptions::default().with_disabled(given["disabled"] == true);
    if let Some(age) = given.get("maxAgeMs") {
        cache = cache.with_max_age(millis(age)?);
    }
    for (key, age) in given["maxAgeForMs"].as_object().into_iter().flatten() {
        cache = cache.with_max_age_for(key, millis(age)?);
    }
    if let Some(n) = given["maxEntries"].as_u64() {
        cache = cache.with_max_entries(n as usize);
    }
    if let Some(n) = given["maxBytes"].as_u64() {
        cache = cache.with_max_bytes(n as usize);
    }
    Some(out.with_cache(cache))
}

fn context(value: &Value) -> EvaluationContext {
    let mut out = EvaluationContext::new();
    if let Some(key) = value["targetingKey"].as_str() {
        out = out.with_targeting_key(key);
    }
    for (name, attribute) in value["attributes"].as_object().into_iter().flatten() {
        out = out.with_attribute(name, attribute.clone());
    }
    out
}

fn plain(text: &str) -> String {
    text.to_lowercase().replace('_', "")
}

/// Runs one case. `Ok(false)`: Rust cannot say it.
fn run_case(case: &Value) -> Result<bool, String> {
    let given = case.get("options").cloned().unwrap_or(json!({}));
    let Some(results) = result_options(&given) else {
        return Ok(false);
    };
    let steps = case["steps"].as_array().cloned().unwrap_or_default();
    let world = Arc::new(World {
        state: Mutex::new(State {
            now: Instant::now(),
            random: case["random"].as_f64().unwrap_or(0.0),
            answers: HashMap::new(),
            calls: 0,
            hold: 0,
            linger: Duration::ZERO,
            requested_keys: Value::Null,
            stream_answer: json!({}),
            streams: 0,
            chunks: VecDeque::new(),
            ended: false,
            closed: false,
            follows: false,
            idle: true,
            log_lines: 0,
        }),
        changed: Condvar::new(),
    });
    let url = Arc::clone(&world).serve();
    // A `timeout` step really waits for the time limit, so it is short there.
    let has_timeout = steps.iter().any(|step| step["timeout"] == true);
    let connect = || {
        let (logs, clock, streams) = (world.clone(), world.clone(), world.clone());
        let options = InitOptions::remote("project-api-key_test", url.as_str())
            .with_request_timeout_ms(if has_timeout { 150 } else { 3000 })
            .with_log(move |_line| logs.lock().log_lines += 1);
        init_remote(
            options,
            results.clone(),
            Arc::new(move || clock.lock().now),
            move |_adapter, listener| {
                {
                    let mut st = streams.lock();
                    (st.follows, st.idle) = (true, false);
                }
                let at_end = AtEnd(streams.clone());
                let log = listener.log;
                let listener = Listener {
                    log: Box::new(move |line| {
                        let _ = &at_end;
                        log(line)
                    }),
                    ..listener
                };
                ChangeStream::open(FakeHost(streams), listener)
            },
        )
    };

    if let Some(want) = case.get("expectStart") {
        let Err(error) = connect() else {
            return Err("start did not fail".to_string());
        };
        if want["errorKind"] != error.kind.as_str() {
            return Err(format!("start failed with {error}"));
        }
        let mentions = want["mentions"].as_array().into_iter().flatten();
        for name in mentions.filter_map(Value::as_str) {
            if !plain(&error.message).contains(&plain(name)) {
                return Err(format!("{:?} does not name {name}", error.message));
            }
        }
        return Ok(true);
    }

    let mut client: Option<FireweaveClient> = None;
    let mut targets: HashMap<String, TargetControlPoints> = HashMap::new();
    let mut result = Ok(true);
    for (n, step) in steps.iter().enumerate() {
        let kind = step["do"].as_str().unwrap_or_default();
        let expect = step["expect"].as_object().cloned().unwrap_or_default();
        world.settle();
        let before = {
            let mut st = world.lock();
            let together = step.get("together").or(step.get("contexts")).is_some();
            let calls = expect.get("calls").and_then(Value::as_u64);
            st.hold = st.calls + calls.filter(|_| together).unwrap_or(0);
            let shares = together && calls < step["times"].as_u64();
            st.linger = Duration::from_millis(if shares { 200 } else { 0 });
            (st.calls, st.streams, st.log_lines)
        };
        // The first `advance` counts what start did, so the client starts in the first step that needs it.
        if client.is_none() && ["read", "forTarget", "advance"].contains(&kind) {
            client = Some(connect().map_err(|error| error.to_string())?);
            world.settle();
        }
        let got = run_step(&world, client.as_ref(), &mut targets, kind, step)
            .map_err(|error| format!("step {} ({kind}): {error}", n + 1))?;
        world.settle();
        let st = world.lock();
        let counts = json!({
            "calls": st.calls - before.0,
            "streams": st.streams - before.1,
            "logLines": st.log_lines - before.2,
            "requestedKeys": st.requested_keys,
        });
        drop(st);
        let mut rows: Vec<Value> = got
            .iter()
            .map(|decision| {
                json!({
                    "value": decision.value,
                    "reason": decision.reason,
                    "errorKind": decision.error_kind.map(|kind| kind.as_str()),
                    "message": decision.error_message,
                })
            })
            .collect();
        if rows.is_empty() {
            rows.push(json!({}));
        }
        for (field, want) in &expect {
            for row in &rows {
                let (got, good) = if field == "messageContains" {
                    let message = row["message"].as_str().unwrap_or_default();
                    let good = message.contains(want.as_str().unwrap_or_default());
                    (json!(message), good)
                } else {
                    let got = counts.get(field).or(row.get(field));
                    let got = got.cloned().unwrap_or(Value::Null);
                    let good = got == *want;
                    (got, good)
                };
                if !good && result.is_ok() {
                    result = Err(format!(
                        "step {} ({kind}): {field} is {got}, expected {want}",
                        n + 1
                    ));
                }
            }
        }
        if result.is_err() {
            break;
        }
    }
    if let Some(client) = &client {
        client.shutdown();
    }
    result
}

fn run_step(
    world: &World,
    client: Option<&FireweaveClient>,
    targets: &mut HashMap<String, TargetControlPoints>,
    kind: &str,
    step: &Value,
) -> Result<Vec<Decision>, String> {
    let text = |name: &str| step[name].as_str().unwrap_or_default().to_string();
    let control_points = || &client.expect("the client is started").control_points;
    let times = step["times"].as_u64().unwrap_or(1) as usize;
    match kind {
        "answer" => {
            let mut st = world.lock();
            let name = match (step.get("targetingKey"), step.get("key")) {
                (Some(_), _) => format!("target {}", text("targetingKey")),
                (_, Some(_)) => format!("key {}", text("key")),
                _ => {
                    st.answers.clear();
                    String::new()
                }
            };
            st.answers.insert(name, step.clone());
        }
        "stream-answer" => world.lock().stream_answer = step.clone(),
        "stream-message" => {
            let mut data = json!({ "spreadMs": step["spreadMs"] });
            if let Some(keys) = step.get("keys") {
                data["keys"] = keys.clone();
            }
            let message = format!("event: change\ndata: {data}\n\n");
            world.change(|st| st.chunks.push_back(message));
        }
        "stream-heartbeat" => {
            world.change(|st| st.chunks.push_back(": keepalive\n\n".to_string()));
        }
        "stream-end" => world.change(|st| st.ended = true),
        "advance" => {
            let by = millis(&step["ms"]).ok_or("no ms")?;
            world.change(|st| st.now += by);
        }
        "forTarget" => {
            let context = context(&step["context"]);
            let results = at_the_same_time(step, vec![(); times], |()| {
                control_points().for_target(&context)
            });
            let last = results.into_iter().last().ok_or("no result")?;
            targets.insert(text("as"), last);
        }
        "read" => {
            let flag_type: FlagType = text("type").parse().map_err(|()| "unknown type")?;
            let read = |context: EvaluationContext| {
                let (key, default) = (text("key"), step["default"].clone());
                match step["on"].as_str() {
                    Some(on) => targets[on].evaluate(&key, flag_type, default, None),
                    None => {
                        control_points().evaluate(&key, flag_type, default, Some(&context), None)
                    }
                }
            };
            let contexts = match step["contexts"].as_array() {
                Some(contexts) => contexts.iter().map(context).collect(),
                None => vec![context(&step["context"]); times],
            };
            return Ok(at_the_same_time(step, contexts, read));
        }
        other => return Err(format!("unknown step {other}")),
    }
    Ok(Vec::new())
}

/// One after the other, or each in a thread for `together` and `contexts`.
fn at_the_same_time<A: Send, B: Send>(
    step: &Value,
    inputs: Vec<A>,
    run: impl Fn(A) -> B + Sync,
) -> Vec<B> {
    if step.get("together").or(step.get("contexts")).is_none() {
        return inputs.into_iter().map(run).collect();
    }
    let run = &run;
    thread::scope(|scope| {
        let threads: Vec<_> = inputs
            .into_iter()
            .map(|input| scope.spawn(move || run(input)))
            .collect();
        threads
            .into_iter()
            .map(|thread| thread.join().expect("a read panicked"))
            .collect()
    })
}

#[test]
fn the_shared_fixtures_pass() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = root.join("../../contracts/cache");
    let mut files: Vec<_> = fs::read_dir(&dir)
        .expect("contracts/cache")
        .map(|entry| entry.expect("entry").path())
        .filter(|path| {
            let name = path.to_string_lossy();
            name.ends_with(".json") && !name.ends_with("-fixture.schema.json")
        })
        .collect();
    files.sort();
    let mut rows = Vec::new();
    let mut failures = Vec::new();
    let mut passed = 0;
    for path in files {
        let text = fs::read_to_string(&path).expect("read the fixture");
        let fixture: Value = serde_json::from_str(&text).expect("parse the fixture");
        let id = fixture["id"].as_str().expect("id");
        if fixture["compatibility"][LANG] != "pass" {
            rows.push(
                json!({ "fixtureId": id, "status": "not-applicable", "cases": [], "message": "" }),
            );
            continue;
        }
        passed += 1;
        let mut cases = Vec::new();
        let mut messages = Vec::new();
        for case in fixture["cases"].as_array().expect("cases") {
            let name = &case["name"];
            let status = match run_case(case) {
                Ok(true) => "pass",
                Ok(false) => "not-applicable",
                Err(message) => {
                    messages.push(format!("{}: {message}", name.as_str().unwrap_or_default()));
                    "fail"
                }
            };
            cases.push(json!({ "name": name, "status": status }));
        }
        let status = if messages.is_empty() { "pass" } else { "fail" };
        failures.extend(messages.iter().map(|m| format!("{id} {m}")));
        rows.push(json!({ "fixtureId": id, "status": status, "cases": cases, "message": messages.join("; ") }));
    }
    let report = json!({ "language": LANG, "suite": "cache", "results": rows });
    let text = serde_json::to_string_pretty(&report).expect("report") + "\n";
    fs::write(
        root.join("conformance/compatibility-report.cache.rust.json"),
        text,
    )
    .expect("write the report");
    assert!(passed >= 15, "fixtures for this SDK: {passed}");
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
