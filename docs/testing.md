# Testing your integration

Two Fireweave-provided tools mean your tests never need a backend account or network:

1. **`InMemoryAdapter`** — a deterministic, fixture-driven `BackendAdapter` in every SDK except web. Assert on real evaluation behavior with zero I/O.
2. **The protocol test server** (`test-server/`) — a zero-dependency Node HTTP stub with scriptable fault modes. It serves the Fireweave-native routes (`/v1/control-points/evaluate`, `/v1/control-points/stream`) for exercising `FireweaveRemoteAdapter`'s HTTP path, plus legacy vendor routes.

Both are test infrastructure; the evaluation semantics they exercise are the same canonical semantics as production.

## InMemoryAdapter

### Flag definitions

All languages accept the same conceptual definition — `type`, `enabled`, `value`, optional `variant`, `payload`, `metadata.version`, and optional match conditions that gate the flag on context attributes (no match → your default).

### Node

Node fault injection (typed faults without HTTP): `new InMemoryAdapter({ fault: { kind: 'Timeout' } })` makes every resolve fail with that error kind; `initError: 'Configuration'` makes `initialize()` fail (runtime → FATAL); `initGate` holds initialization open for cold-start tests. `setFlags()` / `setFault()` mutate live.

### Python

```python
from fireweave import FireweaveClient, FireweaveRuntime, InMemoryAdapter

def test_beta_cohort_gets_new_checkout():
    adapter = InMemoryAdapter({
        "new-checkout": {
            "type": "boolean", "enabled": True, "value": True, "variant": "on",
            "matchAttribute": {"cohort": "beta"},
        },
    })
    runtime = FireweaveRuntime(adapter)
    runtime.initialize()
    with FireweaveClient(runtime) as client:
        from fireweave import EvaluationContext
        assert client.control_points.get_boolean_value(
            "new-checkout", False, EvaluationContext("u1", {"cohort": "beta"})) is True
        assert client.control_points.get_boolean_value(
            "new-checkout", False, EvaluationContext("u2", {})) is False
```

`adapter.set_flags({...})` swaps definitions live.

### Go

`inmemory.WithInitError(err)` simulates initialization failure (runtime → FATAL/ERROR).

## The protocol test server

Zero-dependency Node stub (loopback-only by default). Use it for adapter-level integration tests — anything where you want the real HTTP path rather than the in-memory seam.

```bash
node test-server/implementation/server.mjs            # http://127.0.0.1:3901
node test-server/implementation/server.mjs --port 4000
```

Fireweave-native endpoints (what `FireweaveRemoteAdapter` speaks): `POST /v1/control-points/evaluate`, `POST /v1/control-points/stream`, `GET /health`. Auth is `Authorization: Bearer <FW_PROJECT_API_KEY>`.

Legacy vendor endpoints: `POST /flags?v=2`, `GET /flags/definitions?token=…`, `POST /batch/`.

Auth: any non-empty key is accepted unless the server was started with a configured one. Use obviously fake keys (`project-api-key_dev`).

Control plane for tests:

| Call | Effect |
| --- | --- |
| `POST /_test/fault` `{"mode":"500","ttlRequests":1,"applyTo":"evaluate"}` | Inject a fault: `delay`, `401`, `429`, `500`, `invalid_json`, `truncated`, `quota_limited`. `applyTo` selects the route: `evaluate` for the Fireweave route, `flags` / `definitions` / `batch` for the legacy ones, or `all` |
| `POST /_test/flags` | Replace the `/flags?v=2` success body |
| `POST /_test/definitions` | Replace the definitions body (bump `version` to simulate config change) |
| `POST /_test/stream` `{"message":{"keys":["fw-bool-on"],"spreadMs":0}}` | Announce a change to each open stream. `{"end":true}` ends the streams, `{"refuse":{"status":404,"error":"NOT_FOUND"}}` behaves like an fw-server without a stream, and `{"refuse":null}` ends that |
| `POST /_test/reset` | Restore fixture defaults, clear faults/events |
| `GET /_test/events` | Captured events of the legacy batch route in insert order: `{ events }` |
| `GET /_test/requests` | Request log — which routes the adapter actually called |

Point an adapter at it (works in every language — it is just a host):

```bash
FW_API_URL=http://127.0.0.1:3901 FW_PROJECT_API_KEY=project-api-key_dev \
  node examples/node/index.mjs --remote
```

Note that the stub serves **its own fixture control points** (`fw-bool-on`, …, from `test-server/fixtures/flags-v2-success.json`) — keys your app expects will resolve `FLAG_NOT_FOUND` → default unless you `POST /_test/flags` a body containing them. This is a correct, useful test of your default-value behavior.

## Results in memory and your tests

- **A failed call after a good one gives the good value**, with the reason `STALE`. A test that expects the default after a fault must use a user that was not read before, a new client, or `cache.disabled`: the memory of a client starts empty.
- **`refreshInterval` is 30 seconds at least**, so a test cannot wait for it. Leave it out in tests: then each read is a call, and a change in the test server arrives at once. To test with a `refreshInterval`, use `stream: true` and announce the change with `POST /_test/stream`.
- **Fakes in TypeScript.** A fake that is typed by the value (`const fake: typeof fw`) needs every function of `fw`, also `controlPoints.forTarget` on a server and `onChange` on the web. Use the types `FireweaveStart` (server) and `FireweaveWebStart` (web) for a fake that has only the functions of 3.1.
- **`forTarget` works offline**: in local mode and with the `InMemoryAdapter` it answers from your local values. A `BackendAdapter` of your own must have the function for all control points (`resolveAll` in Node). Without it the reads give your defaults with `UnsupportedCapability`.
- **Exposures.** `getExposures()` and `getSignals()` of the Node and web in-memory adapters give an empty list. Remove a check of them.

## What to test (checklist)

- Flag on / off / no-match → value, variant, `reason`.
- Missing flag → default + `FLAG_NOT_FOUND` (never a throw).
- Type mismatch (e.g. string flag read as boolean) → default + `TYPE_MISMATCH`.
- Missing `targetingKey` with `requireTargetingKey` enabled → default + `TARGETING_KEY_MISSING`.
- fw-server fails after a good read → the last value with the reason `STALE`; without a read before → default + `ERROR`.
- Evaluation before init and after shutdown → default + `PROVIDER_NOT_READY` (with `fireweave.errorKind` = `NotReady` / `AlreadyClosed` in controlPointMetadata).

## The conformance suite (contributors)

The cross-language behavioral contract lives in `contracts/` and runs against every SDK — see [CONTRIBUTING.md](../CONTRIBUTING.md#build--test-per-language) for per-language commands and `contracts/README.md` for the fixture format, normalization rules, and skip policy.
