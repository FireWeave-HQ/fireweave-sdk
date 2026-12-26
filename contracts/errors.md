# Fireweave Error Taxonomy

Canonical error kinds for Fireweave providers. Language SDKs map these to OpenFeature resolution errors; the **client evaluation API never throws** — abnormal execution returns the caller-supplied **default value** with `reason=ERROR` and `errorCode` set (OpenFeature spec §1.4.10).

Machine-readable twin: [`errors.json`](./errors.json).

## Global rules

1. **Defaults do not throw.** A control-point read never raises into the caller; every failure resolves to the caller's default ([`spec/control-points.md`](../spec/control-points.md) "Return discipline"), or, when a call fails, to the last known result with `STALE` ([`spec/result-cache.md`](../spec/result-cache.md)). Fireweave public facades that wrap an SDK client MUST preserve this.
2. **No secrets in messages.** Never include API keys (`phc_`, `phx_`, `phs_`, `project-api-key_`, `fw_public_`, `fw_ingest_pub_`, `fw_org_`, `cli_at_`), bearer tokens, the values of `FIREWEAVE_KEY`, `FIREWEAVE_BROWSER_KEY` or `FW_PROJECT_API_KEY`, URL userinfo, Authorization headers, or raw credential env contents in `errorMessage`, logs, or extension signals. Every SDK's redactor implements `rules.redaction` in [`errors.json`](./errors.json) and passes its `vectors`; a variable **name** stays readable, only its value is scrubbed.
3. **Stable `kind` strings** below are Fireweave-canonical; `openFeatureErrorCode` is what appears in evaluation details.
4. **Retryable** means a later identical call *may* succeed without config change. **Transient** vs **permanent** classifies failure durability for adapters and signals.

## Error catalog

| kind | OF `errorCode` | retryable | class | When |
| --- | --- | --- | --- | --- |
| `NotReady` | `PROVIDER_NOT_READY` | yes | transient | Evaluation before successful init / during cold-start gate |
| `ControlPointNotFound` | `FLAG_NOT_FOUND` | no | permanent | Control point absent from snapshot / definitions (includes quota-empty as not-found → default) |
| `TypeMismatch` | `TYPE_MISMATCH` | no | permanent | Stored type ≠ requested typed getter |
| `InvalidContext` | `INVALID_CONTEXT` or `TARGETING_KEY_MISSING` | no | permanent | Bad/oversized context; missing targeting key when required |
| `Authentication` | `GENERAL` | no | permanent | 401 / invalid project or secret key |
| `Authorization` | `GENERAL` | no | permanent | 403 / key lacks permission |
| `RateLimited` | `GENERAL` | yes | transient | HTTP 429 from the backend (still serve defaults; `/flags` `quotaLimited` is `ControlPointNotFound`, see quota note) |
| `Timeout` | `GENERAL` | yes | transient | Evaluate-request or init deadline exceeded |
| `Network` | `GENERAL` | yes | transient | DNS/connect/reset/TLS transport failure |
| `BackendUnavailable` | `GENERAL` | yes | transient | 5xx / upstream unavailable |
| `MalformedResponse` | `PARSE_ERROR` | no | permanent* | Non-JSON or schema-invalid `/flags` or definitions body |
| `UnsupportedCapability` | `GENERAL` | no | permanent | Extension/capability not implemented in this SDK build |
| `Configuration` | `PROVIDER_FATAL` (init) / `GENERAL` (runtime) | no | permanent | Invalid host, mutually exclusive options, missing required config |
| `AlreadyClosed` | `PROVIDER_NOT_READY` | no | permanent | Call after shutdown / close (Fireweave kind preserved in `controlPointMetadata["fireweave.errorKind"]`) |
| `Internal` | `GENERAL` | no† | permanent | Unexpected invariant violation |

\* Malformed payloads are treated permanent for a given response; a later poll may succeed — adapters MAY retry the **transport** but MUST NOT invent values.  
† `Internal` is not retryable by default; operators may restart the process.

### OpenFeature code coverage

All eight OF codes are reachable:

| OF code | Fireweave kind(s) |
| --- | --- |
| `PROVIDER_NOT_READY` | `NotReady`, `AlreadyClosed` (post-shutdown) |
| `PROVIDER_FATAL` | `Configuration` (init-fatal path) |
| `FLAG_NOT_FOUND` | `ControlPointNotFound` |
| `PARSE_ERROR` | `MalformedResponse` |
| `TYPE_MISMATCH` | `TypeMismatch` |
| `TARGETING_KEY_MISSING` | `InvalidContext` (subtype when targeting key required/missing) |
| `INVALID_CONTEXT` | `InvalidContext` |
| `GENERAL` | `Authentication`, `Authorization`, `RateLimited`, `Timeout`, `Network`, `BackendUnavailable`, `UnsupportedCapability`, `Internal`, non-fatal `Configuration` |

Fireweave may attach `controlPointMetadata["fireweave.errorKind"]` with the canonical `kind` for diagnostics (never secrets).

### `InvalidContext` subtype selection

- Missing required `targetingKey` → OF `TARGETING_KEY_MISSING`.
- All other context violations (type, reserved keys misuse, and size, depth, or count bounds) → OF `INVALID_CONTEXT`.

### Quota limiting note

PostHog `/flags?v=2` may return HTTP 200 with `quotaLimited: ["feature_flags"]` and empty `flags`. Evaluation MUST return the **default** with `ControlPointNotFound` / `FLAG_NOT_FOUND` and set `controlPointMetadata["fireweave.quotaLimited"] = true`. Do not treat as outage/`BackendUnavailable`.

### Message guidelines

Safe examples:

- `"flag not found"`
- `"provider not ready"`
- `"authentication failed"`
- `"context exceeds maximum nesting depth"`

Forbidden examples:

- `"invalid key phc_abc…"`
- `"Authorization: Bearer …"`
- Full response bodies that may embed PII from control-point definitions
