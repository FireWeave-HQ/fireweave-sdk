# Fireweave SDK Conformance Contracts

Canonical cross-language fixtures, error taxonomy, and harness contract.

Language agents **consume** this tree; they must not edit it. Spec schemas live in `spec/` (Agent D) and are the **source of truth**; fixtures conform to spec. Context bounds were ratified by orchestrator arbitration (Phase 2 exit) — see the ratified limits table below.

## Layout

```
contracts/
  README.md                 # this file
  errors.md / errors.json   # Fireweave error taxonomy ↔ OpenFeature codes
  harness.md                # per-language runners, comparator
  evaluation/               # typed evaluation success & failure (14 fixtures)
  context/                  # targeting key, merge, identity, bounds (14 fixtures)
  lifecycle/                # init / shutdown / replace / domains (9 fixtures)
  faults/                   # transport, auth, quota, cache, offline (9 fixtures)
  security/                 # PII, secrets, SSRF, size/depth reject (5 fixtures)
  extensions/               # releases, exposures, signals, capabilities (14 fixtures)
  web/                      # web-only suite (ADR-0009), outside the 65
  start/                    # start-profile suite (spec/start-profile.md, ADR-0012), outside the 65 — see start/README.md
  cache/                    # result cache and stream suite (spec/result-cache.md, ADR-0015), outside the 65 — see cache/README.md
```

Canonical fixture inventory: **65** fixtures (Phase 5: 63 + `ctx-fireweave-groups-carveout` + `ext-lifecycle-gating`).

## Fixture format

Each fixture is a single JSON file:

```json
{
  "schemaVersion": 1,
  "id": "eval-bool-success",
  "suite": "evaluation",
  "description": "Boolean control point resolves to true with TARGETING_MATCH",
  "tags": ["boolean", "success"],
  "provisional": false,
  "given": {
    "providerState": "READY",
    "controlPoints": {
      "my-control-point": {
        "type": "boolean",
        "enabled": true,
        "variant": "on",
        "value": true,
        "payload": null,
        "reason": { "code": "condition_match", "description": "Condition set 1 matched" },
        "metadata": { "version": 3 }
      }
    },
    "globalContext": {},
    "clientContext": {},
    "config": {}
  },
  "when": {
    "operation": "evaluate",
    "controlPointKey": "my-control-point",
    "flagType": "boolean",
    "defaultValue": false,
    "invocationContext": {
      "targetingKey": "org_01HZXEXAMPLE000000000000"
    }
  },
  "expect": {
    "value": true,
    "variant": "on",
    "reason": "TARGETING_MATCH",
    "errorCode": null,
    "errorMessage": null,
    "controlPointMetadata": {
      "fireweave.controlPointVersion": 3
    }
  },
  "compatibility": {
    "node": "pass",
    "python": "pass",
    "go": "pass",
    "java": "pass"
  },
  "limitations": {}
}
```

### Field rules

| Field | Rules |
| --- | --- |
| `id` | Stable kebab-case; unique across all suites; matches filename without `.json` |
| `suite` | One of `evaluation`, `context`, `lifecycle`, `faults`, `security`, `extensions` |
| `given.providerState` | `NOT_READY` \| `READY` \| `ERROR` \| `STALE` \| `FATAL` \| `CLOSED` |
| `when.operation` | See operations table below |
| `when.flagType` | `boolean` \| `string` \| `integer` \| `float` \| `object` |
| `expect.errorCode` | OpenFeature code string or `null` (see `errors.md`) |
| `compatibility.<lang>` | `pass` \| `fail` \| `skipped-with-documented-limitation` |
| `limitations.<lang>` | Required when status is `skipped-with-documented-limitation`; free-text reason |
| `provisional` | `true` when the fixture depends on unratified `spec/` bounds (currently none — Phase 2 bounds are ratified) |
| `cases` | Optional array (see below); when present the fixture has no top-level `when`/`expect` |

### Multi-case fixtures (`cases`)

A fixture MAY replace the single top-level `when`/`expect` pair with a `cases` array when one ratified rule requires pinning multiple related behaviors atomically (e.g. an accept path and its reject path). Each case is:

```json
{ "name": "kebab-case-case-name", "given": { "providerState": "READY" }, "when": { ... }, "expect": { ... } }
```

Rules:

1. `cases[].name` is unique within the fixture; report rows use `fixtureId` (per-case detail goes in `message`).
2. `cases[].given` is optional and shallow-merges over (overrides keys of) the fixture-level `given`.
3. Each case runs against a **fresh** setup (no state leaks between cases).
4. A language passes the fixture only when **all** cases pass; any case failure is a fixture `fail`.
5. All determinism and normalization rules apply per case. Currently used by: `ctx-fireweave-groups-carveout`, `ext-lifecycle-gating`.

### Operations

| `operation` | Suite | Semantics |
| --- | --- | --- |
| `evaluate` | evaluation, context, faults, security | Typed control-point evaluation |
| `initialize` | lifecycle | Provider init |
| `shutdown` | lifecycle | Provider shutdown |
| `replaceProvider` | lifecycle | Swap provider under a domain |
| `setContext` / `start` / `complete` / `fail` | extensions | Release lifecycle |
| `recordExposure` / `flushExposures` | extensions | Exposure telemetry |
| `emitSignal` | extensions | signals.recordHealth / recordError / recordMetric / recordOutcome (dispatched by `signal.kind`) |
| `getCapabilities` | extensions | Capability discovery |
| `invokeCapability` | extensions | Call a named capability (may degrade) |

## Normalization (diff comparator)

Before comparing actual vs `expect`, harnesses **MUST** strip or rewrite nondeterministic fields. Divergence on normalized output is a CI failure.

### Always exclude from comparison

- Timestamps / wall-clock fields (`timestamp`, `evaluatedAt`, `ts`, `createdAt`, `updatedAt`, ISO-8601 datetimes)
- Stack traces (`stack`, `stackTrace`, `cause.stack`)
- Vendor request IDs (`requestId`, `X-Request-Id`, PostHog `requestId`)
- Nondeterministic metadata (`uuid`, `traceId`, `spanId`, `messageId`, generated ULIDs that are not fixture-declared)
- Transport timing (`latencyMs`, `durationMs`, `rtt`)
- Process/runtime noise (`pid`, `hostname`, `threadId`)

### Preserve (must match)

- Decision `value`, `variant`, `reason` (OpenFeature reason string)
- `errorCode` (OpenFeature code)
- Normalized `errorMessage` (see secrets rule)
- Declared `controlPointMetadata` keys that are fixture-stable (e.g. `fireweave.controlPointVersion`)
- Typed IDs present in the fixture itself (`stmp_*`, `chg_*`, `rolloutId`, `sfc_*`)

### Vendor-metadata gating (ruling 11, ratified)

`fireweave.vendorControlPointId` and `fireweave.reasonCode` are emitted in `controlPointMetadata` **only when the backend reports BOTH a vendor control-point id AND a condition index** for the evaluation (e.g. `metadata.id` + `reason.condition_index` in `eval-detailed-fields`). If either is absent, **neither** key is emitted — implementations MUST NOT emit one without the other, and the comparator treats a lone `fireweave.vendorControlPointId` or `fireweave.reasonCode` as undeclared metadata drift (fail). Canonical wording also lives in `spec/decision.schema.json` (`standardMetadataKeys`).

### Error message normalization

1. Redact secret-shaped substrings (`phc_…`, `phx_…`, `phs_…`, `FW_PROJECT_API_KEY` values, bearer tokens) → `[REDACTED]`.
2. Collapse whitespace runs to a single space; trim.
3. Do **not** require exact vendor phrasing beyond the fixture’s declared message (or message prefix when `expect.errorMessagePrefix` is set).

## Determinism rules

1. Fixtures contain **only** fixed literals — no “now”, random, or environment-dependent values.
2. Typed IDs use fixed Crockford ULID-ish strings with prefixes: `stmp_`, `chg_`, `sfc_`, and `rolloutId` values as plain strings in fixtures.
3. Sort object keys in harness serialization before hashing/diffing (canonical JSON).
4. Floating-point comparisons use exact JSON numbers as written; fixtures avoid values that require epsilon unless tagged `numeric-coercion`.
5. Context merge fixtures declare every layer explicitly; harnesses must not inject host identity.
6. Exposure dedup fixtures use fixed `(distinct_id, control point, value)` triples.
7. If a language cannot produce a bit-identical structured value (Node `number` vs int/float; Java long via double), mark `skipped-with-documented-limitation` — never silently coerce in the comparator.

## CI: fail on silent divergence

CI **MUST** fail when:

1. Actual normalized output ≠ `expect` for any language with `compatibility.<lang> = "pass"`.
2. A language reports `pass` in the compatibility report but the fixture file marks it `fail` or `skipped-with-documented-limitation` (or vice versa without an allowlisted update).
3. A fixture lacks a `compatibility` entry for any of `{node,python,go,java}`.
4. A `skipped-with-documented-limitation` entry lacks a non-empty `limitations.<lang>` string.
5. Two fixtures share the same `id`.
6. Comparator observes a non-normalized field that differs **and** that field was not on the exclude list — treat as harness bug (fail).

Silent skip of a `pass` fixture is forbidden. Skips require the documented-limitation status in both the fixture and the run report.

## How language harnesses consume fixtures

1. Discover `contracts/<suite>/*.json` (exclude `README` / non-JSON).
2. For each fixture, set up the in-memory / test-server backend from `given` (control points, state, fault mode).
3. Apply context layers in OpenFeature merge order: **global → transaction → client → invocation** (transaction optional; fixtures omit unless testing it).
4. Invoke `when.operation` through the SDK under test's **real** runtime + client (`controlPoints.evaluate` / `invokeCapability`, or runtime `initialize` / `shutdown` for lifecycle fixtures) — not a mock of the client. See [`harness.md`](./harness.md).
5. Capture evaluation details / lifecycle outcome / extension result.
6. Normalize per rules above; compare to `expect`.
7. Emit one row per `(fixture.id, language)` into the compatibility report.

## Compatibility-report format

Harnesses write (or CI aggregates) a report:

```json
{
  "schemaVersion": 1,
  "generatedAt": "EXCLUDED",
  "sdkCommit": "optional",
  "contractsCommit": "optional",
  "results": [
    {
      "fixtureId": "eval-bool-success",
      "suite": "evaluation",
      "language": "node",
      "status": "pass",
      "limitation": null,
      "message": null
    },
    {
      "fixtureId": "eval-int-beyond-safe-integer",
      "suite": "evaluation",
      "language": "node",
      "status": "skipped-with-documented-limitation",
      "limitation": "Node single number resolver and Java default Long-via-double path cannot losslessly represent integers beyond 2^53-1; Fireweave documents int reliability within Number.MAX_SAFE_INTEGER cross-language.",
      "message": null
    }
  ],
  "summary": {
    "pass": 0,
    "fail": 0,
    "skipped-with-documented-limitation": 0
  }
}
```

`status` is exactly one of: `pass` | `fail` | `skipped-with-documented-limitation`.

CI gate: `fail == 0`. Skips are allowed only when the fixture declares the same status + limitation text (semantic match; harness may copy fixture limitation verbatim).

## Ratified context limits

Canonical bounds ratified by orchestrator arbitration (Phase 2 exit, 2026-07-27), matching `spec/evaluation-context.schema.json`:

| Limit | Canonical value |
| --- | --- |
| Max attribute count (context) | **128** |
| Max key size (UTF-8 bytes) | **256** |
| Max value size (UTF-8 bytes / serialized scalar) | **4 KiB** (4096) |
| Max nesting depth | **6** |
| Max serialized evaluation context | **64 KiB** (65536) |

Oversized / over-deep inputs must yield `InvalidContext` (OF `INVALID_CONTEXT`) and the **default value**, never a throw from the client evaluation API.

### `fireweave.*` context-key carve-out (rulings 12–14, ratified)

`fireweave.groups` and `fireweave.groupProperties` are the **only** permitted `fireweave.*` context keys (flattened form of `reserved.groups` / `reserved.groupProperties`); any other `fireweave.*` key (e.g. `fireweave.evaluationContexts`) MUST be rejected as `InvalidContext` (OF `INVALID_CONTEXT`) with the default value. Pinned by `ctx-fireweave-groups-carveout`; canonical wording in `spec/evaluation-context.schema.json`.

## Related docs

- Error taxonomy: [`errors.md`](./errors.md) / [`errors.json`](./errors.json)
- Harness runners: [`harness.md`](./harness.md)
