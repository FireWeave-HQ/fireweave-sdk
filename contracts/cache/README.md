# Result cache and stream suite (`contracts/cache/`)

Shared fixtures for [`spec/result-cache.md`](../../spec/result-cache.md) (ADR-0015). Like
`contracts/start/`, this suite is **outside** the 65 fixtures, which do not change. It has its own
schema and its own report.

`fault-stale-cache`, `life-cold-start-local-eval` and `fault-offline` in the 65 name
`localEvaluation`, which no SDK has. They stay as they are, because a minor version changes no 3.1
fixture. The last known result of a real failed call is `cache-stale` here.

`unchanged-3.1` and `client-unchanged-3.1` prove the compatibility promise (RC-1, RC-2). They must
also pass on the code before the cache.

## Shape

[`cache-fixture.schema.json`](./cache-fixture.schema.json) is closed: unknown fields are refused.

- `profile`: `server` for Node, Python, Go, Java and Rust; `client` for web, Dart and Swift. Dart and
  Swift run the client fixtures with their app profile, and with their server profile and its own default
  of 30 seconds, except `client-unchanged-3.1`, `client-stream-timer`, `client-interval-and-max-age`
  (a `Configuration` error there) and the case `the-first-try-fails` of `client-stream-reopen` (their
  timer loads during its 3 minutes). Swift does not implement this document yet and does not run this suite, so
  its client fixtures say `skipped-with-documented-limitation`.
- `cases[]`: each case runs against a new SDK with its own `options` (canonical names, times in
  milliseconds; the runner uses the names and types of its language).
- `random`: the number (0 to 1) that every random time of the case uses. The runner replaces the
  random source and the clock of the SDK. No case waits in real time.
- `expectStart`: start fails with this error, and the message has each name of `mentions` (compare
  without case and without `_`).
- `steps[]`: run in order.

Go has plain fields in its cache options, where zero means "not set". So Go does not run the cases
`no-entries` and `no-bytes` of `options-limits`; a negative value is a `Configuration` error there.

`cache-cancelled-read` is for an SDK whose cancel ends the call: Node. A read of Python, Java and Rust has no
cancel signal. In Go the call runs on its own (RC-16), so its tests are in `sdks/go/application/resultcache_test.go`.

## Steps

| `do` | Meaning |
| --- | --- |
| `answer` | From now on fw-server answers evaluate like this. `decisions` maps a control point to its value: `found: true`, `enabled: true`, `reason: TARGETING_MATCH`. A key that was asked and is not there gets `found: false`; without keys the answer has only `decisions`. `status` without `decisions` is a refusal. `html` is a 200 with an HTML page. `networkError` is no answer. `timeout` is the time limit of the SDK: the runner can end the call at once with the timeout error of its transport. `quotaLimited` puts that field into the answer. `body` is a 200 with exactly this JSON. `hang` never answers: the caller must cancel. With `targetingKey` it is only for that target; with `key` it is only for a request that asks for that one control point. An answer for all removes these. |
| `read` | One read with the details form. `times` repeats it; `together` starts all at the same time. `contexts` reads one time for each context, all at the same time. `cancel` cancels the read while its call has no answer. `on` reads from the `forTarget` result of that name, without a call. A client fixture has no `context`. |
| `forTarget` | Keep the result under the name `as`. With `times`, keep the last. |
| `load` | Client only: the first one starts the SDK for this target, a later one loads again. |
| `advance` | Move the clock, run the timers that are due, and wait until the SDK is idle. |
| `stream-answer` | From now on fw-server answers a stream request like this. Without this step: a 200 stream with one comment line at once. `silent` is a 200 with the headers of a stream and no byte. |
| `stream-message` | Send one `event: change`. |
| `stream-heartbeat` | Send one comment line. |
| `stream-end` | End the open stream. |

## Comparing

Only the fields in `expect` count.

| Field | Rule |
| --- | --- |
| `value`, `reason`, `errorKind` | Of each read of the step. |
| `messageContains` | The error message has this text. |
| `calls` | Number of evaluate requests during the step. |
| `requestedKeys` | The keys of the last evaluate request. |
| `streams` | Number of stream requests during the step. The one at start counts in the first `advance`. |
| `logLines` | Number of lines the SDK logged during the step. Those at start count in the first `advance`. Lines about failed evaluate calls (SP-27) do not count. |
| `changedKeys` | The keys that `onChange` gave during the step, sorted. |

## Reports

Each SDK runs the suite in its own tests and writes `compatibility-report.cache.<lang>.json`
(gitignored), in the shape of `contracts/start/README.md` with `"suite": "cache"`.

```bash
node tools/conformance/compare-start.mjs --contracts contracts/cache
```

validates the fixtures and, with `--report <lang>=<path>`, compares reports.
