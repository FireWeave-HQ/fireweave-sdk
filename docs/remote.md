# The Fireweave backend adapter

`FireweaveRemoteAdapter` is the production path ([ADR-0005](adr/0005-fireweave-proxy-backend.md)). Applications authenticate with a **Fireweave project key** and call **fw-server**. Which backend fw-server forwards to is fw-server's concern — no third-party SDK, key, or hostname enters the application process.

## Config

| Option | Description |
| --- | --- |
| `apiUrl` | fw-server base URL |
| `apiKey` | `project-api-key_…` (attest/runtime key family) |
| `requestTimeoutMs` | per-request deadline (default 3000) |
| `shutdownTimeoutMs` | flush deadline during shutdown (default 10 000) |
| `allowedHosts` | SSRF allowlist override; defaults to the `apiUrl` hostname plus loopback |

```ts
const adapter = new FireweaveRemoteAdapter({
  apiUrl: 'https://app-server.fireweave.ai',
  apiKey: process.env.FW_PROJECT_API_KEY,
  requestTimeoutMs: 3000,
});
```

`https` is required for non-loopback hosts. Plain `http` is permitted on loopback only, for the local stub.

Results in memory, last known results and the stream ([spec/result-cache.md](../spec/result-cache.md)) come with `start()` and `initFireweave()`. A `FireweaveRuntime` that you build around the adapter yourself does not have them: each read is one call, and a failed call gives the default.

## Wire protocol

Full contract: [spec/remote-protocol.md](../spec/remote-protocol.md). Auth is `Authorization: Bearer <FW_PROJECT_API_KEY>` on every call.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/control-points/evaluate` | evaluate control points for one targeting key |
| `POST` | `/v1/targets/register` | durable targeting properties for a user or device |

### Two identity paths

`registerTarget` and per-request context attributes compose rather than compete:

- **`registerTarget(targetingKey, { properties })`** — call once per login or device provisioning with the facts that outlive a request: plan, beta membership, region, device model. fw-server stores them, and targeting rules match against them on every later evaluation.
- **Per-request `attributes`** — override the stored properties for a single evaluation.

**Only a server key's properties are trusted.** Properties registered or sent as attributes with a server key (`FW_PROJECT_API_KEY`) are stored apart from properties a browser key (`fw_public_…`, web `identify`) sends, and targeting rules match only the server key's. Anyone can read a browser key from the page and send any property with it, so treat what a browser sends as untrusted. A browser visitor matches a rule only after `identify` (or your backend's `registerTarget`) ties it to the user your backend registered; the anonymous device id is a separate target and is never merged into that user.

`registerTarget` never throws. It sits in sign-in paths, and an analytics call must not break a login, so it resolves `{ ok: false, error }` instead. Retried once when the error taxonomy marks the failure retryable; a rejected payload or bad key is not retried, since it would be rejected identically. Log `ok: false` — a silently unregistered target is how targeting rules end up matching nobody.

Adapters without the capability (`InMemoryAdapter`) report `UnsupportedCapability`, so a dev harness never looks registered when it is not.

## Error mapping

| Response | Error kind | OpenFeature code |
| --- | --- | --- |
| 401 | `Authentication` | `GENERAL` |
| 403 | `Authorization` | `GENERAL` |
| 429 | `RateLimited` | `GENERAL` |
| 5xx | `BackendUnavailable` | `GENERAL` |
| unparseable body | `MalformedResponse` | `PARSE_ERROR` |
| transport failure | `Network` | `GENERAL` |
| deadline exceeded | `Timeout` | `GENERAL` |
| `quotaLimited: true`, control point absent | `ControlPointNotFound` + `fireweave.quotaLimited` | `FLAG_NOT_FOUND` |

Evaluation never throws — every one of these surfaces as an `ERROR` decision carrying your default value. Full taxonomy: [contracts/errors.md](../contracts/errors.md).

## Local stub

```bash
node test-server/implementation/server.mjs
# listens on http://127.0.0.1:3901
# serves /v1/control-points/evaluate
```

```bash
cd examples/node
FW_API_URL=http://127.0.0.1:3901 FW_PROJECT_API_KEY=project-api-key_dev \
  node index.mjs --remote
```
