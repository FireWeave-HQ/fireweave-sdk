# Troubleshooting

First diagnostic step, always: read the **details** of a failing evaluation, not just the value. `errorCode`, `reason`, and `controlPointMetadata['fireweave.errorKind']` name the failure precisely ([concepts.md](concepts.md#error-taxonomy)).

## "I always get the default value"

Work through the checklist — every cause has a distinct signature:

| `errorCode` / signature | Cause | Fix |
| --- | --- | --- |
| `PROVIDER_NOT_READY`, `fireweave.errorKind: NotReady` | Evaluating before init finished | Initialise before evaluating: use the client your SDK's init entry point returns (Node: `await initFireweave(...)`), or await `runtime.initialize()` when wiring the runtime yourself |
| `PROVIDER_NOT_READY`, `fireweave.errorKind: AlreadyClosed` | Evaluating after shutdown | Fix lifecycle ordering; a shut-down runtime is terminal — construct a new one |
| `FLAG_NOT_FOUND` | Flag key doesn't exist in the backend (typo, wrong project, not in the in-memory fixture, or the test-server stub's own fixtures) | Verify key + project; against the stub, `POST /_test/flags` your flags |
| `FLAG_NOT_FOUND` + `fireweave.quotaLimited: true` | Backend control-point quota exceeded — HTTP 200 with no decisions | Address quota/billing on your Fireweave project; deliberately not treated as an outage |
| `TYPE_MISMATCH` | Flag's stored type ≠ getter type (string flag via boolean getter) | Use the matching typed getter |
| `TARGETING_KEY_MISSING` | No `targetingKey` in context (required for backend evaluation) | Supply a stable key ([identity.md](identity.md)) |
| `INVALID_CONTEXT` | Context bounds exceeded (128 attrs / 256 B keys / 4 KiB values / depth 6 / 64 KiB total) or reserved-key misuse (`fireweave.*`, `kind`) | Slim the context; rename reserved-colliding attributes |
| `GENERAL` + errorKind `Authentication`/`Authorization` | Wrong/revoked key, or key from a different project | Check env vars; messages are redacted by design, so compare key *prefixes* and project settings |
| `GENERAL` + errorKind `Timeout`/`Network`/`BackendUnavailable` | Transport problem on the evaluation path (remote mode), and no last known result for this user and control point, or one that is too old | Check host/egress |
| `PROVIDER_FATAL` / errorKind `Configuration` | Invalid host URL, host not on the SSRF allowlist, non-positive timeout/limit values, missing required key | Fix config; this state is not retried |
| No error, `reason: DISABLED` | Flag exists and is switched off | Expected: you get the default/off value |
| No error, value just "wrong" | Targeting didn't match (missing person properties, non-sticky targeting key) | Compare context attributes against the flag's conditions; verify the targeting key is stable |

## "I changed a control point, but my app still has the old value"

Read the details and look at `reason`:

- **`STALE`:** the last call to fw-server failed, and this is the last known result. Check the network and fw-server. In a server SDK the next read that asks gives the new value; with a `refreshInterval` that is up to 30 seconds after the failed call. The web and Dart SDKs load again at `refreshInterval`, and at `identify` or `reset` of another user. They also load when the network is back: the web SDK if you set `refreshIntervalMs` or `stream`, Dart when you call `fw.networkAvailable()`.
- **Another reason, on a server:** with a `refreshInterval` a read can use a result of that age. Add `stream: true` to get changes in about 1 second.
- **Another reason, in an app or a page:** without `refreshInterval` or `stream` it loads control points only at the start, at `identify` and at `reset`.

## "A control point is off for a user, but it was on before"

- On the web and in Dart: the user signed in or out while there was no network. Results belong to one person, so reads give your defaults until a load succeeds.
- The last known result was older than 24 hours (or your `cache.maxAge`), and the call failed. The error message ends with "the last known result is too old".

## "No change stream from fw-server"

The SDK writes this line one time, with the reason in brackets. Everything else works; changes arrive after `refreshInterval`.

| Reason | Meaning |
| --- | --- |
| `HTTP 404` | This fw-server has no stream: it is older, or self-managed without it. The SDK does not try again |
| `HTTP 503` | fw-server has no stream for your project, or too many are open. The SDK tries again after 1 to 5 minutes |
| `HTTP 401` | fw-server rejected the key |
| anything else, for example no answer or no data | Often a proxy between your app and fw-server that holds the data back. Let it pass `text/event-stream` without a buffer, and do not let it end a connection that is silent for less than 30 seconds |

## "I set `refreshInterval`, but each read is still a call"

An attribute is probably different in each request, for example a request id or a time. Attributes are a part of the result, so each read is about a new one. Send only attributes that your rules use. If many users are active at the same time, also raise `cache.maxEntries` ([sizes](remote.md#a-server)).

## "start() fails with `Configuration` after I set an option"

The message names the option and its limits. For example, `refreshInterval` is under 30 seconds and not 0, `cache.maxAge` is not more than `refreshInterval`, or a Node option has seconds and not milliseconds. In an app a wrong value is one log line, and the default applies.

## "It hangs on shutdown" / "my process won't exit"

Shutdown is deadline-bounded (default 10 s) — a hang longer than that means shutdown was never called (check your signal handling) or something outside Fireweave holds the loop open.

With `stream: true` the open connection keeps some processes alive until you call `shutdown()`: Bun, Deno, Node with `initFireweave`, and a Dart server or command-line tool. Node with `start()`, Python, Go, Java and Rust exit without it.

## Debugging without a backend account

Reproduce against the deterministic stub with scripted faults (401/429/500/delay/invalid JSON/quota) — [testing.md](testing.md#the-protocol-test-server). If you can reproduce a bug there or on the `InMemoryAdapter`, attach that reproduction to your [bug report](../.github/ISSUE_TEMPLATE/) — it's the fastest route to a fix.

## Still stuck

See [SUPPORT.md](../SUPPORT.md). Include: language + SDK version, runtime (Node / Bun / Deno + version), adapter and mode (in-memory / Fireweave remote), the full evaluation details (value, reason, errorCode, controlPointMetadata), and runtime state at the time (`runtime.getState()` / `runtime.state()` / `runtime.State()`).
