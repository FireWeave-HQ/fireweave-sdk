//! Fireweave remote backend adapter — default production path.
//!
//! Real HTTP client (`ureq`) for fw-server `POST /v1/control-points/evaluate` and
//! `POST /v1/targets/register`. Auth: `Authorization: Bearer <api_key>`.
//! Speaks only the vendor-neutral Fireweave remote protocol
//! (`spec/remote-protocol.md`) — no vendor SDK, key, or host ever enters
//! the application process; which backend fw-server forwards to is
//! fw-server's concern.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::application::ports::{
    BackendAdapter, FlagResolution, RegisterTargetOptions, RegisterTargetResult, TargetResults,
};
use crate::application::result_cache::{Answer, CallError, EvaluateCall, Failure};
use crate::domain::context::EvaluationContext;
use crate::domain::errors::{ErrorKind, FireweaveError};
use crate::domain::types::JsonValue;
use crate::infrastructure::hosts::{assert_host_allowed, extract_hostname};

use super::stream::{ChangeStream, HttpHost, Listener};

const EVALUATE_PATH: &str = "/v1/control-points/evaluate";
const REGISTER_TARGET_PATH: &str = "/v1/targets/register";

/// Construction-time configuration for [`FireweaveRemoteAdapter`].
pub struct RemoteAdapterConfig {
    pub api_url: String,
    pub api_key: String,
    /// `None` means the adapter-level fallback ([`default_allowed_hosts_for`]):
    /// the URL's own hostname plus loopback — NOT the canonical
    /// `infrastructure::hosts::DEFAULT_ALLOWED_HOSTS` list.
    /// `application::mode::init_fireweave` (the sanctioned entry point)
    /// already enforces the stricter canonical default before this adapter
    /// is ever constructed; this fallback only matters for direct adapter
    /// construction that bypasses `init_fireweave`.
    pub allowed_hosts: Option<Vec<String>>,
    pub request_timeout_ms: u64,
}

impl Default for RemoteAdapterConfig {
    fn default() -> Self {
        RemoteAdapterConfig {
            api_url: String::new(),
            api_key: String::new(),
            allowed_hosts: None,
            request_timeout_ms: 3000,
        }
    }
}

/// Adapter-level default when the caller supplies no `allowed_hosts`: the
/// URL's own hostname plus loopback.
fn default_allowed_hosts_for(api_url: &str) -> Option<Vec<String>> {
    let hostname = extract_hostname(api_url)?;
    Some(vec![
        hostname,
        "localhost".to_string(),
        "127.0.0.1".to_string(),
        "::1".to_string(),
    ])
}

/// Vendor-neutral remote adapter speaking the Fireweave wire protocol.
pub struct FireweaveRemoteAdapter {
    api_url: Mutex<String>,
    api_key: Mutex<String>,
    allowed_hosts: Option<Vec<String>>,
    request_timeout_ms: u64,
    ready: AtomicBool,
    closed: AtomicBool,
    agent: Mutex<Option<ureq::Agent>>,
    /// Closed with the adapter.
    stream: Mutex<Option<ChangeStream>>,
}

impl FireweaveRemoteAdapter {
    pub fn new(config: RemoteAdapterConfig) -> Self {
        FireweaveRemoteAdapter {
            api_url: Mutex::new(config.api_url),
            api_key: Mutex::new(config.api_key),
            allowed_hosts: config.allowed_hosts,
            request_timeout_ms: config.request_timeout_ms,
            ready: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            agent: Mutex::new(None),
            stream: Mutex::new(None),
        }
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Opens the change stream on this adapter's endpoint.
    pub(crate) fn open_stream(&self, listener: Listener) -> ChangeStream {
        let url = self.api_url.lock().expect("api_url lock poisoned").clone();
        let api_key = self.api_key.lock().expect("api_key lock poisoned").clone();
        ChangeStream::open(HttpHost::new(&url, &api_key), listener)
    }

    /// Keeps `stream` until the shutdown.
    pub(crate) fn keep_stream(&self, stream: ChangeStream) {
        *self.stream.lock().expect("stream lock poisoned") = Some(stream);
    }

    fn request(&self, path: &str, body: &JsonValue) -> Result<JsonValue, CallError> {
        let agent = {
            let guard = self.agent.lock().expect("agent lock poisoned");
            guard.clone()
        };
        let agent = agent.ok_or_else(|| no_call(ErrorKind::NotReady))?;
        let url = format!(
            "{}{}",
            self.api_url.lock().expect("api_url lock poisoned"),
            path
        );
        let api_key = self.api_key.lock().expect("api_key lock poisoned").clone();
        let payload = serde_json::to_string(body).map_err(|_| no_call(ErrorKind::Internal))?;

        let result = agent
            .post(&url)
            .header("Content-Type", "application/json")
            .header("Authorization", &format!("Bearer {api_key}"))
            .send(payload.as_str());

        match result {
            // A status came back, so from here on a time limit or a broken
            // connection is a bad answer, not "no answer" (RC-15).
            Ok(mut response) => response
                .body_mut()
                .read_to_string()
                .ok()
                .and_then(|text| serde_json::from_str(&text).ok())
                .filter(JsonValue::is_object)
                .ok_or_else(|| bad_answer(ErrorKind::MalformedResponse)),
            Err(ureq::Error::StatusCode(status)) => Err(match status {
                400 => CallError::new(
                    Failure::BadTarget,
                    FireweaveError::new(ErrorKind::BackendUnavailable),
                ),
                401 => CallError::new(
                    Failure::Unauthorized,
                    FireweaveError::new(ErrorKind::Authentication),
                ),
                403 => bad_answer(ErrorKind::Authorization),
                429 => bad_answer(ErrorKind::RateLimited),
                _ => bad_answer(ErrorKind::BackendUnavailable),
            }),
            // A 3xx that cannot be followed, or bytes that are no HTTP answer.
            Err(
                ureq::Error::RedirectFailed
                | ureq::Error::TooManyRedirects
                | ureq::Error::Protocol(_),
            ) => Err(bad_answer(ErrorKind::Network)),
            Err(error) => {
                let kind = match error {
                    ureq::Error::Timeout(_) => ErrorKind::Timeout,
                    _ => ErrorKind::Network,
                };
                Err(CallError::new(Failure::NoAnswer, FireweaveError::new(kind)))
            }
        }
    }
}

fn no_call(kind: ErrorKind) -> CallError {
    CallError::new(Failure::NoCall, FireweaveError::new(kind))
}

fn bad_answer(kind: ErrorKind) -> CallError {
    CallError::new(Failure::BadAnswer, FireweaveError::new(kind))
}

impl EvaluateCall for FireweaveRemoteAdapter {
    /// Without a key fw-server answers all control points of the target.
    fn evaluate(
        &self,
        control_point_key: Option<&str>,
        context: &EvaluationContext,
    ) -> Result<Answer, CallError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(no_call(ErrorKind::AlreadyClosed));
        }
        if !self.ready.load(Ordering::SeqCst) {
            return Err(no_call(ErrorKind::NotReady));
        }
        let targeting_key = context.targeting_key.clone().unwrap_or_default();
        if targeting_key.is_empty() {
            return Err(CallError::new(
                Failure::NoCall,
                FireweaveError::targeting_key_missing(),
            ));
        }

        let mut body = serde_json::Map::new();
        body.insert("targetingKey".to_string(), JsonValue::String(targeting_key));
        if let Some(key) = control_point_key {
            body.insert("controlPointKeys".to_string(), vec![key].into());
        }

        let mut attributes = serde_json::Map::new();
        let mut groups: Option<serde_json::Map<String, JsonValue>> = None;
        let mut group_properties: Option<serde_json::Map<String, JsonValue>> = None;
        for (k, v) in context.attributes.iter() {
            if (k == "groups" || k == "fireweave.groups") && v.is_object() {
                groups = v.as_object().cloned();
                continue;
            }
            if (k == "groupProperties" || k == "fireweave.groupProperties") && v.is_object() {
                group_properties = v.as_object().cloned();
                continue;
            }
            if k.starts_with('$') || k.starts_with("fireweave.") {
                continue;
            }
            attributes.insert(k.clone(), v.clone());
        }
        if !attributes.is_empty() {
            body.insert("attributes".to_string(), JsonValue::Object(attributes));
        }
        if let Some(g) = groups {
            body.insert("groups".to_string(), JsonValue::Object(g));
        }
        if let Some(gp) = group_properties {
            body.insert("groupProperties".to_string(), JsonValue::Object(gp));
        }

        let data = self.request(EVALUATE_PATH, &JsonValue::Object(body))?;
        let decisions = data.get("decisions").and_then(JsonValue::as_array);
        Ok(Answer {
            decisions: decisions.map(|items| items.iter().filter_map(to_decision).collect()),
            quota_limited: data
                .get("quotaLimited")
                .and_then(JsonValue::as_bool)
                .unwrap_or(false),
        })
    }
}

/// One item of `decisions`: its control point, and `None` when that is
/// unknown to the backend.
fn to_decision(item: &JsonValue) -> Option<(String, Option<Arc<FlagResolution>>)> {
    let key = item.get("controlPointKey").and_then(JsonValue::as_str)?;
    let found = item.get("found").and_then(JsonValue::as_bool) != Some(false);
    Some((
        key.to_string(),
        found.then(|| Arc::new(to_resolution(item))),
    ))
}

fn to_resolution(item: &JsonValue) -> FlagResolution {
    let meta = item
        .get("controlPointMetadata")
        .and_then(JsonValue::as_object);
    FlagResolution {
        value: item.get("value").cloned().unwrap_or(JsonValue::Null),
        variant: item
            .get("variant")
            .and_then(JsonValue::as_str)
            .map(str::to_string),
        enabled: item
            .get("enabled")
            .and_then(JsonValue::as_bool)
            .unwrap_or(true),
        matched: true,
        version: meta
            .and_then(|m| m.get("fireweave.controlPointVersion"))
            .and_then(JsonValue::as_i64),
        vendor_control_point_id: meta
            .and_then(|m| m.get("fireweave.vendorControlPointId"))
            .and_then(JsonValue::as_i64),
        // vendor_control_point_id/reason_code above are passed straight through
        // from the server's own controlPointMetadata, no client-side re-gate:
        // fw-server already applies ruling 11 before this response is
        // built, and spec/remote-evaluate.schema.json's decisionItem
        // carries no separate conditionIndex field to re-check against
        // (see application::ports::FlagResolution's doc comment).
        reason_code: meta
            .and_then(|m| m.get("fireweave.reasonCode"))
            .and_then(JsonValue::as_str)
            .map(str::to_string),
        payload: item.get("payload").cloned().filter(|v| !v.is_null()),
        fireweave_reason: item
            .get("reason")
            .and_then(JsonValue::as_str)
            .map(str::to_string),
        from_cache: false,
        extra_metadata: Default::default(),
    }
}

impl BackendAdapter for FireweaveRemoteAdapter {
    fn initialize(&self) -> Result<(), FireweaveError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(FireweaveError::new(ErrorKind::AlreadyClosed));
        }
        let mut api_url_guard = self.api_url.lock().expect("api_url lock poisoned");
        let api_key_guard = self.api_key.lock().expect("api_key lock poisoned");
        let trimmed_url = api_url_guard.trim_end_matches('/').to_string();
        if trimmed_url.is_empty() || api_key_guard.is_empty() {
            return Err(FireweaveError::configuration("invalid configuration", true));
        }
        let allow = match &self.allowed_hosts {
            Some(hosts) if !hosts.is_empty() => Some(hosts.clone()),
            _ => default_allowed_hosts_for(&trimmed_url),
        };
        assert_host_allowed(&trimmed_url, allow.as_deref(), true)?;
        *api_url_guard = trimmed_url;

        let timeout = Duration::from_millis(self.request_timeout_ms.max(1));
        let agent_config = ureq::Agent::config_builder()
            .timeout_global(Some(timeout))
            .build();
        *self.agent.lock().expect("agent lock poisoned") = Some(agent_config.into());
        self.ready.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn resolve(
        &self,
        control_point_key: &str,
        context: &EvaluationContext,
    ) -> Result<FlagResolution, FireweaveError> {
        let answer = self
            .evaluate(Some(control_point_key), context)
            .map_err(|failed| failed.error)?;
        // key unknown to the backend -> ERROR/ControlPointNotFound
        // (spec/control-points.md return-discipline table) — deliberately
        // NOT matched: false (that path means the local-mode "no decision,
        // use the caller's default" seam, which does not apply to remote's
        // "unknown key" row).
        answer
            .decisions
            .into_iter()
            .flatten()
            .find(|(key, _)| key == control_point_key)
            .and_then(|(_, result)| result)
            .map(Arc::unwrap_or_clone)
            .ok_or_else(|| FireweaveError::flag_not_found(answer.quota_limited))
    }

    fn resolve_all(&self, context: &EvaluationContext) -> Result<TargetResults, FireweaveError> {
        let answer = self
            .evaluate(None, context)
            .map_err(|failed| failed.error)?;
        let decisions = answer
            .decisions
            .ok_or_else(|| FireweaveError::new(ErrorKind::MalformedResponse))?;
        let not_found = FireweaveError::flag_not_found(answer.quota_limited);
        let results = decisions
            .into_iter()
            .map(|(key, result)| {
                (
                    key,
                    result
                        .map(Arc::unwrap_or_clone)
                        .ok_or_else(|| not_found.clone()),
                )
            })
            .collect();
        Ok(TargetResults::new(results, Err(not_found)))
    }

    fn shutdown(&self, _timeout_ms: u64) {
        self.closed.store(true, Ordering::SeqCst);
        self.ready.store(false, Ordering::SeqCst);
        // Dropping it ends it.
        self.stream.lock().expect("stream lock poisoned").take();
    }

    /// Never returns `Err` for transport failures: registration sits in
    /// login paths, and an analytics call must not break sign-in. Retried
    /// ONCE when the error taxonomy marks the failure retryable; a
    /// rejected payload or bad key is not retried, since it would be
    /// rejected identically.
    fn register_target(
        &self,
        targeting_key: &str,
        options: Option<&RegisterTargetOptions>,
    ) -> RegisterTargetResult {
        if self.closed.load(Ordering::SeqCst) {
            return RegisterTargetResult::failure(FireweaveError::new(ErrorKind::AlreadyClosed));
        }
        if !self.ready.load(Ordering::SeqCst) {
            return RegisterTargetResult::failure(FireweaveError::new(ErrorKind::NotReady));
        }
        if targeting_key.is_empty() {
            return RegisterTargetResult::failure(FireweaveError::targeting_key_missing());
        }

        let mut body = serde_json::Map::new();
        body.insert(
            "targetingKey".to_string(),
            JsonValue::String(targeting_key.to_string()),
        );
        if let Some(opts) = options {
            if let Some(kind) = opts.kind {
                body.insert(
                    "kind".to_string(),
                    JsonValue::String(kind.as_str().to_string()),
                );
            }
            if let Some(env) = &opts.environment {
                body.insert("environment".to_string(), JsonValue::String(env.clone()));
            }
            if let Some(props) = &opts.properties {
                if !props.is_empty() {
                    body.insert("properties".to_string(), JsonValue::Object(props.clone()));
                }
            }
        }

        let mut last_error: Option<FireweaveError> = None;
        for _attempt in 0..2 {
            match self.request(REGISTER_TARGET_PATH, &JsonValue::Object(body.clone())) {
                Ok(_) => return RegisterTargetResult::success(),
                Err(CallError { error: err, .. }) => {
                    let retryable = err.retryable();
                    last_error = Some(err);
                    if !retryable {
                        break;
                    }
                }
            }
        }
        RegisterTargetResult::failure(
            last_error.unwrap_or_else(|| FireweaveError::new(ErrorKind::Internal)),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::application::runtime::{FireweaveRuntime, RuntimeConfig};
    use crate::domain::types::FlagType;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    /// One-shot loopback HTTP/1.1 responder: accepts exactly one
    /// connection, reads the request (headers + declared body) fully, and
    /// writes back a canned 200 JSON response. Self-contained test-only
    /// stub — deliberately NOT shared with `conformance/fake_server.rs`
    /// (a separate top-level tree with its own scope); this one only needs
    /// to answer a single mocked remote round-trip.
    fn spawn_one_shot_json_server(body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
        let addr = listener.local_addr().expect("local_addr");
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 512];
                loop {
                    match stream.read(&mut chunk) {
                        Ok(0) => break,
                        Ok(n) => {
                            buf.extend_from_slice(&chunk[..n]);
                            let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                                continue;
                            };
                            let headers = String::from_utf8_lossy(&buf[..pos]);
                            let content_length: usize = headers
                                .lines()
                                .find_map(|line| {
                                    line.to_ascii_lowercase()
                                        .strip_prefix("content-length:")
                                        .and_then(|rest| rest.trim().parse().ok())
                                })
                                .unwrap_or(0);
                            let body_start = pos + 4;
                            while buf.len() < body_start + content_length {
                                match stream.read(&mut chunk) {
                                    Ok(0) => break,
                                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                                    Err(_) => break,
                                }
                            }
                            break;
                        }
                        Err(_) => break,
                    }
                }
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        format!("http://{addr}")
    }

    /// Task-12 review regression test: a mocked remote response carrying
    /// BOTH `fireweave.vendorControlPointId` and `fireweave.reasonCode` in
    /// `controlPointMetadata` must surface both on the resulting `Decision`.
    /// Exercises the FULL pipeline (mocked HTTP -> `FireweaveRemoteAdapter`
    /// -> `FireweaveRuntime::evaluate`), not just the adapter's own
    /// `FlagResolution`, because the bug this guards against (a client-side
    /// re-gate on a `condition_index` the remote wire protocol never
    /// carries) lived in the runtime's decision-building step, not the
    /// adapter's response parsing. Before the fix, this failed: the
    /// runtime's old 3-way gate always saw `condition_index: None`
    /// (hardcoded in the adapter, since `spec/remote-evaluate.schema.json`
    /// has no such field) and suppressed BOTH metadata keys unconditionally
    /// for every remote decision, no fixture having covered the gap.
    #[test]
    fn remote_decision_surfaces_vendor_metadata_when_server_sends_both_keys() {
        let body = r#"{"decisions":[{"controlPointKey":"f","value":true,"variant":"on","reason":"TARGETING_MATCH","found":true,"enabled":true,"controlPointMetadata":{"fireweave.vendorControlPointId":1001,"fireweave.reasonCode":"condition_match"}}]}"#;
        let api_url = spawn_one_shot_json_server(body);

        let adapter = FireweaveRemoteAdapter::new(RemoteAdapterConfig {
            api_url,
            api_key: "test-key".to_string(),
            allowed_hosts: None,
            request_timeout_ms: 3000,
        });
        let runtime = FireweaveRuntime::new(Box::new(adapter), RuntimeConfig::default());
        runtime.initialize().expect("initialize");

        let ctx = EvaluationContext::new().with_targeting_key("user-1");
        let decision = runtime.evaluate(
            "f",
            FlagType::Boolean,
            JsonValue::Bool(false),
            Some(&ctx),
            None,
        );

        assert_eq!(decision.value, JsonValue::Bool(true));
        assert_eq!(
            decision
                .control_point_metadata
                .get("fireweave.vendorControlPointId"),
            Some(&JsonValue::from(1001))
        );
        assert_eq!(
            decision.control_point_metadata.get("fireweave.reasonCode"),
            Some(&JsonValue::String("condition_match".to_string()))
        );
    }

    /// The flip side: when the server sends only ONE of the two keys (or
    /// neither), the runtime must not fabricate the other — the pass-
    /// through pairing stays symmetric.
    #[test]
    fn remote_decision_omits_vendor_metadata_when_only_one_key_present() {
        let body = r#"{"decisions":[{"controlPointKey":"f","value":true,"variant":"on","reason":"TARGETING_MATCH","found":true,"enabled":true,"controlPointMetadata":{"fireweave.reasonCode":"condition_match"}}]}"#;
        let api_url = spawn_one_shot_json_server(body);

        let adapter = FireweaveRemoteAdapter::new(RemoteAdapterConfig {
            api_url,
            api_key: "test-key".to_string(),
            allowed_hosts: None,
            request_timeout_ms: 3000,
        });
        let runtime = FireweaveRuntime::new(Box::new(adapter), RuntimeConfig::default());
        runtime.initialize().expect("initialize");

        let ctx = EvaluationContext::new().with_targeting_key("user-1");
        let decision = runtime.evaluate(
            "f",
            FlagType::Boolean,
            JsonValue::Bool(false),
            Some(&ctx),
            None,
        );

        assert!(!decision
            .control_point_metadata
            .contains_key("fireweave.vendorControlPointId"));
        assert!(!decision
            .control_point_metadata
            .contains_key("fireweave.reasonCode"));
    }

    /// RC-15: "no answer" is about the server, a bad answer about its control
    /// point. What happened decides it; the public kinds stay as in 3.1.
    #[test]
    fn no_answer_or_a_bad_answer() {
        const HALF: &str = "HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n{";
        // RC-11: also a 3xx with results is a failed call.
        const REDIRECT: &str = "HTTP/1.1 300 X\r\nContent-Length: 58\r\n\r\n{\"decisions\":[{\"controlPointKey\":\"a\",\"value\":true}]}      ";
        let cases = [
            (REDIRECT, 0, Failure::BadAnswer, ErrorKind::Network),
            ("", 0, Failure::NoAnswer, ErrorKind::Network),
            ("", 1, Failure::NoAnswer, ErrorKind::Timeout),
            (HALF, 0, Failure::BadAnswer, ErrorKind::MalformedResponse),
            (HALF, 1, Failure::BadAnswer, ErrorKind::MalformedResponse),
        ];
        for (answer, seconds, failure, kind) in cases {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind test server");
            let adapter = FireweaveRemoteAdapter::new(RemoteAdapterConfig {
                api_url: format!("http://{}", listener.local_addr().expect("local_addr")),
                api_key: "test-key".to_string(),
                allowed_hosts: None,
                request_timeout_ms: 200,
            });
            adapter.initialize().expect("initialize");
            thread::spawn(move || {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut request = Vec::new();
                // The body is JSON, so the request ends with a brace.
                while !request.ends_with(b"}") {
                    let mut byte = [0];
                    stream.read_exact(&mut byte).expect("read the request");
                    request.push(byte[0]);
                }
                let _ = stream.write_all(answer.as_bytes());
                thread::sleep(Duration::from_secs(seconds));
            });
            let context = EvaluationContext::new().with_targeting_key("user-1");
            let failed = adapter.evaluate(Some("a"), &context).unwrap_err();
            assert_eq!((failed.failure, failed.error.kind), (failure, kind));
        }
    }
}
