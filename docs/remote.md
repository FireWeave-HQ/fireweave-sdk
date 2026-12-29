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

These are options of the adapter. Results in memory, last known results and the stream (next section) come with `start()` and `initFireweave()`. A `FireweaveRuntime` that you build around the adapter yourself does not have them: each read is one call, and a failed call gives the default.

## Results in memory

fw-server makes every decision. The SDK keeps its answers: one result for each user (the targeting key with its attributes and groups) and control point. It never gets your rules or your lists of users.

This section says how to use the options. Their names in each language, their defaults and limits are in the README of that SDK. The exact rules are in [spec/result-cache.md](../spec/result-cache.md).

### When a call fails

A read gives the last known result with the reason `STALE`, for up to 24 hours. This needs no option. Where there is no last known result, the read gives your default with the reason `ERROR`.

- To get your default sooner, set `cache.maxAge`, or `cache.maxAgeFor` for one control point. One minute is the shortest time.
- To get your default at once, set `cache.disabled`. In Node, Python, Go, Java and Rust the SDK then keeps no results, as in 3.1: each read is a call, so it does not work with `refreshInterval` or `stream`. The web and Dart SDKs still read from their last load, with or without `stream`; after a failed load all reads give your defaults until a load succeeds, and no results are stored on the device. To store no ids either, use `persistence: 'memory'` on the web.
- If fw-server rejects the key (401), a server deletes its results and gives your defaults. The web and Dart SDKs keep their results.
- A control point that was removed does not come back: "it does not exist" is a result too.

### A server

Without options each read is one call to fw-server. We recommend these two options:

```ts
const fireweave = await initFireweave({
  mode: 'remote',
  apiUrl: process.env.FW_API_URL!,
  apiKey: process.env.FW_PROJECT_API_KEY!,
  refreshIntervalMs: 30_000, // reads use a result from memory for 30 seconds
  stream: true, // and ask again about 1 second after a change
});
```

- **`refreshInterval`** is how long a read uses a result from memory. A change arrives at the first read after that time.
- **`stream`** keeps one connection to fw-server that announces the names of the control points that changed. The next read of such a control point asks fw-server. `refreshInterval` stays useful: it brings the changes when there is no stream.
- **`forTarget`** gets all control points of one user with one call. Use it when a server reads many control points for one page: ten single reads are ten calls, `forTarget` is one. The values do not change while you build the page.

```ts
const cp = await fireweave.controlPoints.forTarget({ targetingKey: 'user_42' });
const checkout = cp.getBooleanValue('new-checkout', false); // no call, no await
const limit = cp.getNumberValue('max-items', 20);
```

What to know before you turn it on:

- **Size.** The default of 10,000 results is about 50 users with 200 control points each. If more users are active at the same time, raise `cache.maxEntries` and `cache.maxBytes`. When the memory is full, the results that were refreshed the longest time ago go first; their next read is a call, and they have no last known result. `maxBytes` counts the text of the results, so the process needs more memory than that.
- **Attributes.** They are a part of the result. An attribute that is different in each request, such as a request id or a time, makes a new result each time, so no read finds one in memory.
- **Several processes.** Each process has its own memory and its own stream. Without a stream, two servers can give different values for up to one `refreshInterval` after a change.
- **Failures.** With a `refreshInterval`, reads use the last known result for 30 seconds after a failed call before one of them asks again. So a page with ten reads does not wait ten times for a server that is down.
- **Time limit.** The SDK waits 3 seconds for a call. If you set another limit (Rust `with_request_timeout_ms`, or a `fetch` of your own in Node), keep it above 2 seconds plus the time of your network: fw-server can need 2 seconds for one slow control point. If the SDK gives up earlier, it looks as if fw-server is down. With a `refreshInterval`, one slow control point then makes the reads of all the others use their last known results.
- **Serverless functions.** See [runtimes.md](runtimes.md#serverless-functions).

### An app or a page

The web and Dart SDKs load all control points of one user at the start, at `identify` and at `reset`. Reads answer from these results and make no call.

- **`refreshInterval`** loads them again at an interval while a person can see the app. In an app there is no timer by default; the server profile of Dart has one of 30 seconds.
- **`stream`** loads a control point after it changed. It also sets a timer of 5 minutes, for a message that got lost.
- **`fw.onChange`** tells you which control points have a different value, so that you can render again.
- **Stored results.** The web SDK keeps the last results in `localStorage` (not with `persistence: 'memory'`), and Dart in the `resultStore` that you give it. An app that starts without a network then has them. See [privacy.md](privacy.md#13-what-the-web-start-profile-stores-in-the-browser).
- **Results belong to one person.** If `identify` or `reset` has no network, reads give the last known results of the new user, or your defaults. They never give the results of the user before.

These options belong to `start()`. In the web and Dart SDKs `initFireweave()` has no timer and no stream; its `results` option sets only how long last known results are used, where they are stored, and with `disabled` that they are not used.

### When there is no stream

An older or self-managed fw-server can have no stream, and fw-server can refuse one for your project. The SDK then writes one log line, `[fireweave] No change stream from fw-server (…)`. Everything else works, and changes arrive after `refreshInterval`.

## Wire protocol

Full contract: [spec/remote-protocol.md](../spec/remote-protocol.md). Auth is `Authorization: Bearer <FW_PROJECT_API_KEY>` on every call.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/control-points/evaluate` | evaluate one control point, or all of them, for one targeting key |
| `POST` | `/v1/control-points/stream` | names of the control points that changed, only with `stream: true` |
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

Evaluation never throws. After each of these a read gives the last known result with the reason `STALE`, if there is one ([when a call fails](#when-a-call-fails)), or else an `ERROR` decision with your default value. In a server SDK a 401 always gives the default. Full taxonomy: [contracts/errors.md](../contracts/errors.md).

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
