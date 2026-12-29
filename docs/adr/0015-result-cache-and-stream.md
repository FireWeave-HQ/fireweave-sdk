# ADR-0015: Every SDK keeps results, and can follow a stream of changes; a minor of 3.x

- **Status:** Accepted
- **Date:** 2026-12-26
- **Scope:** every SDK in `sdks/`, `spec/`, `contracts/`, `test-server/`
- **Related:** ADR-0005 (fw-server evaluates), ADR-0009 (browser), ADR-0012 (start profile); the
  platform's ADR-051 (offline-cached remote evaluation) and ADR-052 (control point engine)

## Context and Problem Statement

A server SDK (Node, Python, Go, Java, Rust) sends one call for each read and keeps nothing. So a short
outage gives every user the default of the code at once, and a page that reads five control points
makes five calls. The client SDKs (web, Dart, Swift) keep the last results, but without an age limit.
fw-server can now also announce changes on a stream.

The platform's ADR-051 decides the model for good: fw-server evaluates, and every SDK keeps results and
gives the last known one when a call fails.

## Considered Options

1. **Version 4 with new defaults** (servers read from memory for 30 seconds). Every customer must do a
   major upgrade, and Go needs a new module path.
2. **A minor of 3.x: the new behaviour is optional.** An update changes nothing while calls succeed.
3. **Send the rules to the SDK.** Excluded by the platform's ADR-051.

## Decision

Option 2, chosen by the owner on 2026-12-26. The rules are in
[`spec/result-cache.md`](../../spec/result-cache.md); its section 1 is the compatibility promise.

- New options: `refreshInterval`, `stream`, `cache` (`maxAge`, `maxAgeFor`, `maxEntries`, `maxBytes`, `disabled`). New
  functions: `forTarget` in the server SDKs, `onChange` in the client SDKs.
- One change without an option: a failed call gives the last known result (`STALE`) for 24 hours. This is
  the permanent decision of the platform's ADR-051, and it only acts when a call fails. A customer can turn
  it off with `cache.disabled` (owner, 2026-12-29): then a failed call gives the default of the code.
- A second change without an option: an object value gets its missing first-level fields from the default of
  the read, so new code that reads a new field works before a person sets it. No project has a json value
  yet, so no result of an existing app changes.
- `stream` alone reads from memory for 30 seconds in a server SDK. After a failed call a server waits 30
  seconds at most, also with a longer `refreshInterval`. No answer at all makes reads of each
  control point wait; an answer that is a failure only those of its control point, because one can fail while
  another answers. A target that fails waits alone; after
  the first failures of two targets all wait, and after a wait one read asks. So one bad target or some random
  failures do not make the results of the others old, and in an outage almost no read waits for the timeout.
- After a 401 a server SDK deletes its results. The client SDKs keep them, as in 3.1.
- No new error kind. A new case would break an exhaustive `match` in Rust and a `switch` in Swift.
- `POST /v1/capture` is removed from fw-server (owner, 2026-12-26). The SDKs stop calling it. Their public
  names for exposures and signals stay, deprecated and without effect, until a major version.
- The 65 shared fixtures do not change. The new suite is `contracts/cache/`, outside the 65.

## Consequences

- With the default options a server still sees a rollback at its next read, and still makes one call for
  each read. A customer who sets `refreshInterval` accepts results of that age, or adds `stream`.
- A server process holds results of end users in memory: at most 10,000 results or 10 MB by default.
- During an outage a control point that was "on" stays "on" for a user who read it before, for at most
  `maxAge`. A customer who needs the default earlier sets `maxAge` or `maxAgeFor`, or at once `disabled`.
- Attributes are part of a result's identity. An attribute that is different in each request (a request
  id, a time) makes one result for each request, so the cache does not help and fills up.
- An open stream is one connection for each process. fw-server refuses it for an organization that is not
  on the control point engine, and the SDK then works without it.
