//! What `contracts/cache/` cannot say in JSON: the public API of the results
//! in memory, over real HTTP. The shared fixtures run in
//! `tests/unit/cache_contracts.rs`; late answers and the lock are in
//! `src/application/result_cache.rs`.

#[allow(dead_code)] // each test file uses a part of it
mod support;

use std::sync::mpsc::channel;
use std::sync::{Arc, Barrier, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use fireweave::start::{
    self, define_control_points, env_map, LocalControlPoint, LocalControlPoints, StartOptions,
    StartState,
};
use fireweave::{
    init_fireweave, init_fireweave_with, BackendAdapter, CacheOptions, Decision, ErrorKind,
    EvaluationContext, FireweaveClient, FireweaveError, FireweaveRemoteAdapter, FireweaveRuntime,
    FlagResolution, FlagType, InMemoryAdapter, InitOptions, JsonValue, Mode, ResultOptions,
    RuntimeConfig, TargetControlPoints,
};
use serde_json::json;
use support::{all_on, lock, respond, user, Lines, Server};

const KEY: &str = "project-api-key_abc123";

static ONE_START: Mutex<()> = Mutex::new(());

fn fresh() -> MutexGuard<'static, ()> {
    let guard = lock(&ONE_START);
    start::reset_for_tests();
    guard
}

fn options(url: &str, lines: &Lines) -> StartOptions {
    StartOptions {
        key: Some(KEY.to_string()),
        url: Some(url.to_string()),
        env: Some(env_map::<_, String, String>([])),
        log: Some(lines.sink()),
        ..Default::default()
    }
}

fn thirty_seconds() -> ResultOptions {
    ResultOptions::default().with_refresh_interval(Duration::from_secs(30))
}

/// RC-9: `StartOptions` and the other structs of 3.1 are not
/// `non_exhaustive`, so a customer can name each field. A new field does not
/// compile here.
#[test]
fn full_literals_of_3_1_still_compile() {
    let _ = StartOptions {
        control_points: LocalControlPoints::new(),
        mode: None,
        environment: None,
        url: None,
        key: None,
        instance_id: None,
        env: None,
        log: None,
    };
    let _ = InitOptions {
        mode: Some(Mode::Remote),
        api_key: None,
        api_url: None,
        allowed_hosts: None,
        request_timeout_ms: None,
        control_points: Default::default(),
        log: None,
    };
    let _ = RuntimeConfig {
        limits: Default::default(),
        reserved_attribute_keys: Vec::new(),
        require_targeting_key: false,
        shutdown_timeout_ms: 1,
        global_context: None,
    };
    let _ = FireweaveError {
        kind: ErrorKind::Internal,
        message: String::new(),
        quota_limited: false,
        init_fatal: false,
        targeting_key_missing: false,
    };
    let _ = FlagResolution {
        value: JsonValue::Null,
        variant: None,
        enabled: true,
        matched: true,
        version: None,
        vendor_control_point_id: None,
        reason_code: None,
        payload: None,
        fireweave_reason: None,
        from_cache: false,
        extra_metadata: Default::default(),
    };
    // RC-4: a match of all 15 kinds without `_`.
    match ErrorKind::Internal {
        ErrorKind::NotReady
        | ErrorKind::ControlPointNotFound
        | ErrorKind::TypeMismatch
        | ErrorKind::InvalidContext
        | ErrorKind::Authentication
        | ErrorKind::Authorization
        | ErrorKind::RateLimited
        | ErrorKind::Timeout
        | ErrorKind::Network
        | ErrorKind::BackendUnavailable
        | ErrorKind::MalformedResponse
        | ErrorKind::UnsupportedCapability
        | ErrorKind::Configuration
        | ErrorKind::AlreadyClosed
        | ErrorKind::Internal => {}
    }
}

#[test]
fn start_makes_one_call_for_each_read_and_start_with_reads_from_memory() {
    let _guard = fresh();
    let server = Server::start(all_on);
    let lines = Lines::default();
    let read = || start::control_points().get_boolean_value("a", false, Some(&user("u-1")));
    start::start(options(&server.url, &lines)).unwrap();
    assert!((0..5).all(|_| read()));
    assert_eq!(lock(&server.requests).len(), 5);
    start::shutdown();
    start::start_with(options(&server.url, &lines), thirty_seconds()).unwrap();
    assert!((0..5).all(|_| read()));
    assert_eq!(lock(&server.requests).len(), 6);
    start::reset_for_tests();
}

#[test]
fn for_target_from_20_threads_is_one_call_without_keys() {
    let server = Server::start(|request, stream| {
        thread::sleep(Duration::from_millis(200)); // the other threads arrive
        all_on(request, stream);
    });
    let client = init_fireweave_with(
        InitOptions::remote(KEY, server.url.as_str()),
        thirty_seconds(),
    )
    .unwrap();
    let barrier = Barrier::new(20);
    thread::scope(|scope| {
        for _ in 0..20 {
            scope.spawn(|| {
                barrier.wait();
                let target = client.control_points.for_target(&user("u-1"));
                assert!(target.get_boolean_value("a", false));
                assert_eq!(target.get_string_value("b", "x"), "x");
            });
        }
    });
    let requests = lock(&server.requests);
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].body, json!({ "targetingKey": "u-1" }));
    drop(requests);
    client.shutdown();
}

#[test]
fn a_failed_call_gives_the_last_known_result_and_status_still_has_its_kind() {
    let _guard = fresh();
    let server = Server::start(all_on);
    let lines = Lines::default();
    start::start(options(&server.url, &lines)).unwrap();
    let read = || start::control_points().get_boolean_details("a", false, Some(&user("u-1")));
    assert_eq!(read().reason, "TARGETING_MATCH");
    assert_eq!(start::status().last_error_kind, None);
    server.answer_with(|_, stream| respond(stream, 503, "{}"));
    for _ in 0..2 {
        let last = read();
        assert_eq!((last.value, last.reason.as_str()), (true.into(), "STALE"));
        let metadata = json!({ "fireweave.fromCache": true });
        assert_eq!(JsonValue::Object(last.control_point_metadata), metadata);
    }
    let status = start::status();
    assert_eq!(status.last_error_kind, Some(ErrorKind::BackendUnavailable));
    assert_eq!(status.state, StartState::Ready);
    assert_eq!(lines.count("the last known results, or their defaults"), 1);

    // RC-12: a 401 deletes the results.
    server.answer_with(|_, stream| respond(stream, 401, "{}"));
    assert_eq!(read().error_kind, Some(ErrorKind::Authentication));
    server.answer_with(|_, stream| respond(stream, 503, "{}"));
    assert_eq!(read().error_kind, Some(ErrorKind::BackendUnavailable));
    start::reset_for_tests();
}

/// The log function gets the line about a failed call. Its own read must not
/// wait for that same call.
#[test]
fn a_log_function_can_read_the_control_point_whose_call_failed() {
    let _guard = fresh();
    let server = Server::start(|_, stream| respond(stream, 503, "{}"));
    let read_one = || start::control_points().get_boolean_details("a", false, Some(&user("u-1")));
    let read_all = || {
        let target = start::control_points().for_target(&user("u-1"));
        target.get_boolean_details("a", false)
    };
    let reads: [fn() -> Decision; 2] = [read_one, read_all];
    for read in reads {
        start::reset_for_tests();
        let (logged, from_log) = channel();
        let logged = Mutex::new(logged);
        let options = StartOptions {
            log: Some(Arc::new(move |_line| {
                let _ = lock(&logged).send(read().error_kind);
            })),
            ..options(&server.url, &Lines::default())
        };
        start::start_with(options, thirty_seconds()).unwrap();
        let (done, outer) = channel();
        thread::spawn(move || done.send(read().error_kind));
        let limit = Duration::from_secs(10);
        let failed = Ok(Some(ErrorKind::BackendUnavailable));
        assert_eq!(from_log.recv_timeout(limit), failed, "in the log function");
        assert_eq!(outer.recv_timeout(limit), failed);
    }
    start::reset_for_tests();
}

#[test]
fn the_last_known_result_of_a_disabled_control_point_is_stale_too() {
    let server = Server::start(|_, stream| {
        respond(
            stream,
            200,
            r#"{"decisions":[{"controlPointKey":"a","value":false,"reason":"DISABLED","found":true,"enabled":false}]}"#,
        );
    });
    let client = init_fireweave(InitOptions::remote(KEY, server.url.as_str())).unwrap();
    let read = || {
        let user = user("u-1");
        let read = client
            .control_points
            .get_boolean_details("a", true, Some(&user));
        (read.value, read.reason)
    };
    assert_eq!(read(), (false.into(), "DISABLED".to_string()));
    server.answer_with(|_, stream| respond(stream, 500, "{}"));
    assert_eq!(read(), (false.into(), "STALE".to_string()));
    client.shutdown();
}

#[test]
fn for_target_in_local_mode_reads_the_local_values() {
    let _guard = fresh();
    let lines = Lines::default();
    let options = StartOptions {
        mode: Some(Mode::Local),
        control_points: define_control_points([("a", LocalControlPoint::local(true))]),
        key: None,
        ..options("", &lines)
    };
    start::start(options).unwrap();
    let target = start::control_points().for_target(&user("u-1"));
    assert_eq!(target.get_boolean_details("a", false).reason, "STATIC");
    for _ in 0..2 {
        assert_eq!(target.get_boolean_details("b", false).reason, "DEFAULT");
    }
    assert_eq!(lines.count("\"b\" is not in your control points"), 1);
    start::reset_for_tests();
}

#[test]
fn for_target_never_fails() {
    let _guard = fresh();
    // No key and no environment name: the implicit start fails.
    let read = |target: TargetControlPoints| target.get_boolean_details("a", false).error_kind;
    start::shutdown();
    let target = start::control_points().for_target(&user("u-1"));
    assert_eq!(read(target), Some(ErrorKind::AlreadyClosed));
    start::reset_for_tests();

    // An adapter of 3.1 has no `resolve_all`.
    struct Adapter31;
    impl BackendAdapter for Adapter31 {
        fn initialize(&self) -> Result<(), FireweaveError> {
            Ok(())
        }
        fn resolve(
            &self,
            _key: &str,
            _context: &EvaluationContext,
        ) -> Result<FlagResolution, FireweaveError> {
            Ok(FlagResolution::miss())
        }
        fn shutdown(&self, _timeout_ms: u64) {}
    }
    let runtime = FireweaveRuntime::new(Box::new(Adapter31), RuntimeConfig::default());
    runtime.initialize().unwrap();
    let client = FireweaveClient::new(Arc::new(runtime));
    let target = client.control_points.for_target(&user("u-1"));
    assert_eq!(read(target), Some(ErrorKind::UnsupportedCapability));
}

#[test]
fn a_value_outside_the_limits_fails_the_start_in_each_mode() {
    let _guard = fresh();
    let lines = Lines::default();
    let short = ResultOptions::default().with_refresh_interval(Duration::from_secs(1));
    let error = start::start_with(options("http://127.0.0.1:1", &lines), short).unwrap_err();
    assert_eq!(error.kind, ErrorKind::Configuration);
    assert!(error.message.contains("refresh_interval"), "{error}");
    let none = ResultOptions::default().with_cache(CacheOptions::default().with_max_entries(0));
    let local = StartOptions {
        mode: Some(Mode::Local),
        ..options("", &lines)
    };
    let error = start::start_with(local, none).unwrap_err();
    assert!(error.message.contains("max_entries"), "{error}");
    start::reset_for_tests();
}

/// SP-20: other result options are a conflict; the defaults written out are
/// not.
#[test]
fn a_second_start_compares_the_result_options() {
    let _guard = fresh();
    let lines = Lines::default();
    let url = "http://127.0.0.1:1";
    let default = ResultOptions::default;
    let zero = || default().with_refresh_interval(Duration::ZERO);
    let again = |results| start::start_with(options(url, &lines), results);
    start::start(options(url, &lines)).unwrap();
    again(zero()).unwrap();
    let error = again(thirty_seconds()).unwrap_err();
    assert!(error.message.contains("result options"), "{error}");

    start::shutdown();
    again(default().with_stream(true)).unwrap();
    again(thirty_seconds().with_stream(true)).unwrap();
    assert!(again(zero().with_stream(true)).is_err());
    assert!(start::start(options(url, &lines)).is_err());
    start::reset_for_tests();
}

/// `init_fireweave` keeps the adapter that a customer can reach through the
/// runtime.
#[test]
fn the_adapter_of_a_remote_client_is_still_the_remote_adapter() {
    let client = init_fireweave(InitOptions::remote(KEY, "http://127.0.0.1:1")).unwrap();
    let adapter = client.runtime().adapter().as_any();
    assert!(adapter.downcast_ref::<FireweaveRemoteAdapter>().is_some());
}

/// `conformance/surface/control-points.surface.json`, `serverMethods`: the
/// nine methods without a context. A wrong signature does not compile.
#[test]
fn the_nine_methods_of_a_target() {
    let runtime = FireweaveRuntime::new(
        Box::new(InMemoryAdapter::new(Default::default())),
        RuntimeConfig::default(),
    );
    runtime.initialize().unwrap();
    let client = FireweaveClient::new(Arc::new(runtime));
    let t = client.control_points.for_target(&user("u-1"));
    let values: (bool, String, f64, JsonValue) = (
        t.get_boolean_value("a", true),
        t.get_string_value("a", "d"),
        t.get_number_value("a", 1.5),
        t.get_object_value("a", json!({ "x": 1 })),
    );
    assert_eq!(values, (true, "d".to_string(), 1.5, json!({ "x": 1 })));
    let details: [Decision; 5] = [
        t.get_boolean_details("a", true),
        t.get_string_details("a", "d"),
        t.get_number_details("a", 1.5),
        t.get_object_details("a", json!([])),
        t.evaluate("a", FlagType::Boolean, true.into(), None),
    ];
    let not_found = Some(ErrorKind::ControlPointNotFound);
    assert!(details.iter().all(|d| d.error_kind == not_found));
    let wrong_default = t.evaluate("a", FlagType::Boolean, "text".into(), None);
    assert_eq!(wrong_default.error_kind, Some(ErrorKind::TypeMismatch));
}
