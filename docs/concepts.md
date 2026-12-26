# Concepts: decisions, reasons, errors

## The decision model

Every evaluation produces a canonical **Decision** (`spec/decision.schema.json`):

| Field | Meaning |
| --- | --- |
| `controlPointKey` | The control point that was evaluated |
| `value` | The resolved value. After a failed call the last known one, and your **default** where there is none |
| `variant` | Variant name for multivariate flags (absent otherwise) |
| `reason` | Why this value was chosen (below) |
| `errorCode` / `errorMessage` | OpenFeature error code + safe message; only on error decisions |
| `metadata` | Scalar-only `fireweave.*` enrichment (flag version, quota, cache provenance, error kind) |

**Defaults never throw.** The client evaluation API returns your default with an error decision for every abnormal condition — not-ready, unknown control point, type mismatch, invalid context, network failure without a last known result, quota limiting, post-shutdown calls. If you got an exception out of a read, that's a bug; report it.

## Reasons

OpenFeature-standard reason strings, as produced by this SDK:

| Reason | Produced when |
| --- | --- |
| `TARGETING_MATCH` | Flag resolved and targeting/conditions matched |
| `SPLIT` | Value assigned by percentage-rollout bucketing (surfaced when the backend reports it) |
| `DISABLED` | Flag exists but is turned off — you get the flag's off-value/default |
| `STALE` | The last known result, because the last call to fw-server failed. At most 24 hours old, or `cache.maxAge` |
| `ERROR` | Any error decision (default value; inspect `errorCode` and `fireweave.errorKind`) |

A decision with the reason `STALE` has no error kind: its value is a real answer of fw-server, only an older one. How long the SDK keeps results, and how a server reads from memory: [remote.md](remote.md#results-in-memory).

## Json values and your default

A json value that is an object gets each first-level field that it does not have from the object that you give as the default. So new code can read a field before a person sets it:

```ts
// The value in FireWeave: { "limit": 50 }
await fireweave.controlPoints.getObjectValue('search', { limit: 20, sort: 'date' }, { targetingKey: 'user_42' });
// { "limit": 50, "sort": "date" }
```

A field that the value has stays as it is, also when it is `null` or an object. A list is one value and gets nothing.

## Error taxonomy

Fireweave classifies every failure into one of **15 canonical kinds** (`spec/errors.schema.json`, `contracts/errors.md`), which map onto OpenFeature error codes. The Fireweave kind is preserved in `controlPointMetadata["fireweave.errorKind"]`.

| Fireweave kind | OpenFeature `errorCode` | Retryable | When |
| --- | --- | --- | --- |
| `NotReady` | `PROVIDER_NOT_READY` | yes | Evaluation before successful init |
| `ControlPointNotFound` | `FLAG_NOT_FOUND` | no | Control point absent from snapshot/definitions; includes quota-limited empty snapshots (`fireweave.quotaLimited: true`) |
| `TypeMismatch` | `TYPE_MISMATCH` | no | Stored type ≠ requested typed getter |
| `InvalidContext` | `INVALID_CONTEXT`, or `TARGETING_KEY_MISSING` when the targeting key is required and absent | no | Bad/oversized context, reserved-key misuse |
| `Authentication` | `GENERAL` | no | 401 / invalid project or secret key |
| `Authorization` | `GENERAL` | no | 403 / key lacks permission |
| `RateLimited` | `GENERAL` | yes | HTTP 429 |
| `Timeout` | `GENERAL` | yes | Flag-request or init deadline exceeded |
| `Network` | `GENERAL` | yes | DNS / connect / reset / TLS failure |
| `BackendUnavailable` | `GENERAL` | yes | 5xx / upstream down |
| `MalformedResponse` | `PARSE_ERROR` | no | Non-JSON or schema-invalid backend body |
| `UnsupportedCapability` | `GENERAL` | no | Extension/capability not in this build |
| `Configuration` | `PROVIDER_FATAL` (init) / `GENERAL` (runtime) | no | Invalid host, missing required key, bad option combination |
| `AlreadyClosed` | `PROVIDER_NOT_READY` | no | Call after shutdown (kind preserved in `fireweave.errorKind`) |
| `Internal` | `GENERAL` | no | Unexpected invariant violation |

Language surfaces are idiomatic: Node `FireweaveError` (with `kind`, `openFeatureErrorCode`), Python per-kind exception classes (`NotReadyError`, `TimeoutError_`, …) sharing `ErrorKind`, Go `*fireweave.Error` values with `Kind`, Java enum-kinded `FireweaveException`/`FireweaveError`. In all languages, error **messages are secret-redacted** (`phc_`/`phs_`/`phx_` keys, bearer tokens → `[REDACTED]`) and safe to log.

`PROVIDER_NOT_READY` therefore means one of two very different things — check `fireweave.errorKind`: `NotReady` (wait/retry) vs `AlreadyClosed` (you're evaluating after shutdown; fix your lifecycle).
