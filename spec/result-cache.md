# Result cache and stream — normative

- **Status:** Normative from the first 3.x minor that has it (ADR-0015).
- **Applies to:** every language SDK in `sdks/`, in remote mode. Local mode has no cache and no stream.
- **Related:** `control-points.md` (the reads), `remote-protocol.md` (the routes), `start-profile.md`
  (where the options are set), ADR-0015.
- **Conformance:** `contracts/cache/`. Each fixture names the rule ids of this document that it proves.

Only fw-server evaluates. An SDK keeps **results**: the answers of
`POST /v1/control-points/evaluate`, one for each target and control point. It never gets a rule, a
segment or a list of users. When a call fails, the SDK gives the **last known result**, not the
default of the code.

Two groups of SDKs keep results in different ways:

| Group | SDKs | Results of | New results |
| --- | --- | --- | --- |
| **server** | Node, Python, Go, Java, Rust | many targets | at a read; there is no timer |
| **client** | web, Dart, Swift (also Dart and Swift on a server) | one target | at a load (start, `identify`, `reset`), and at a timer |

This document says **app** for the web SDK and the app profiles of Dart and Swift. The server profiles of
Dart and Swift are client SDKs here too, with their own default of 30 seconds.

## 1. The compatibility promise of a minor version

An app that updates from 3.1 and changes no code gets the following.

- **[RC-1]** While the calls to fw-server succeed: the same results, the same number of calls and the
  same timing as with 3.1. A server SDK sends one call for each read, also for two reads at the same
  time. A client SDK that has no timer in 3.1 gets no timer.
- **[RC-2]** Every new behaviour comes from a new option or a new function. `refreshInterval` is, by
  default, what 3.1 does: `0` in a server SDK, no timer on the web and in an app, 30 seconds in Dart and
  Swift on a server. `stream` is off by default.
- **[RC-3]** One change needs no option (RC-29 is the other): a call that **fails** (section 3) gives the last
  known result with the reason `STALE`, while that result is younger than `maxAge` (24 hours by default).
  3.1 gave the default with `ERROR` on a server, and gave `STALE` without an end in a client. The last known
  result is always one of **this** target: a client whose load for another target fails no longer gives the results
  of the target before, as 3.1 did (RC-25).
- **[RC-4]** There is no new error kind: the 15 kinds of `errors.schema.json` stay. When the last known
  result is too old, the read gives the default with the reason `ERROR` and the kind of the call that
  failed. The message says that the last known result was too old.
- **[RC-5]** fw-server has no `POST /v1/capture` any more, so no SDK calls it. The option `sendExposure`
  (Node, web) and each public name about exposures or signals stay in the types, are deprecated, and do
  nothing: nothing is kept, sent or refused.
- **[RC-6]** The Go module path stays `/v3`.
- **[RC-7]** Dart and Swift accept each `refreshInterval` that 3.1 accepts. The limits of section 2 do
  not apply to them, and zero or less is still no timer.
- **[RC-8]** `fw.subscribe` (web), `fw.changes` (Dart) and `fw.updates` (Swift) keep their types. They
  fire when they fire in 3.1, and also when a refresh that comes from a new option gives a different
  result. `onChange` is a new function.
- **[RC-29]** The second change without an option: a json value that is an object gets each field that it
  does not have from the default of the read, when that default is an object. Only the first level counts:
  a field that the value has stays as it is, also with `null` or an object. A list is one value. It also
  holds for a last known result and for `forTarget`. In a client SDK whose language compares objects by identity
  (web, Dart), the same result and the same default give the same object: a render that compares it must end. Only the control point engine gives json values, and
  no project had one before this version, so no result of an existing app changes.
- **[RC-9]** Public types stay usable. A new field is optional. A new method of an interface that a
  customer can implement has a default body, or is in a second, optional interface. A type that a customer
  can write by hand as a fake in a test does not change either: the new function goes into a wider type
  (Node: `fw` is a `FireweaveServerStart`; `FireweaveStart` and `ControlPoints` stay as in 3.1). In Rust
  `StartOptions` is not `non_exhaustive`, so a new field breaks a full struct literal: it gets none. A new
  function takes a second, `#[non_exhaustive]` struct with the options of section 2; `start` stays.

## 2. Options

The customer sets them at start. Names follow each language (`refreshIntervalMs` in TypeScript,
`refresh_interval` in Python and Rust).

| Option | Sets | Default | Limits |
| --- | --- | --- | --- |
| `refreshInterval` | how long a result is new | see RC-2. With `stream`: 30 seconds on a server, 5 minutes in an app | 30 seconds to 24 hours, or `0` |
| `stream` | one connection that announces each change (section 8) | off | |
| `cache.disabled` | the SDK keeps no last known results (RC-35) | off | in a server SDK not with a `refreshInterval` or `stream` |
| `cache.maxAge` | how long a result is used after a failed call | 24 hours, or two `refreshInterval` if that is more | 1 minute to 30 days, and more than `refreshInterval` |
| `cache.maxAgeFor` | another `maxAge` for one control point | none | those of `maxAge` |
| `cache.maxEntries` | number of results in memory; server SDKs only | 10,000: about 50 users with 200 control points each (the list of a `forTarget` call is one more entry) | 1 or more |
| `cache.maxBytes` | size of the results | 10 MB (10,000,000) on a server, 1 MB (1,000,000) in an app | 1 or more |

- **[RC-10]** A value outside the limits is a `Configuration` error at start in a server profile. The
  message names the option. In an app it is one log line, and the default applies.
- **[RC-30]** A `maxAge` that the customer sets must be more than `refreshInterval`: else a result is too old
  at its first failed refresh. In a server profile it is a `Configuration` error, in an app one log line and
  the default `maxAge`. The default is never too short: it is the larger of 24 hours and two
  `refreshInterval`, so an app that already has an interval of 25 hours (RC-7) starts as before. `maxAgeFor` can be shorter than `refreshInterval`: a result that is
  still new is given without a look at `maxAge` or `maxAgeFor`.

- **[RC-35]** With `cache.disabled` a failed call gives the default with `ERROR` and the kind of the failed call.
  The other `cache` options have no effect.
  - A server SDK keeps nothing: each read is one call, as in 3.1. With a `refreshInterval` above `0`, also the one
    that `stream` sets (ST-10), it is a `Configuration` error, because both need results in memory. The result of a `forTarget`
    call belongs to its caller and stays as it is.
  - A client SDK still reads from its last load. A failed load deletes all results of the target, also when it
    asked for some keys, so `onChange` names them, and an answer for some keys that comes
    after it counts for nothing; a result that an answer says nothing about (RC-11) goes too.
    The next load that succeeds brings them back. The SDK stores no results on the device, and a start deletes the
    record of an earlier one. `refreshInterval` and `stream` work as always. When the first load of the app
    fails, a read gives what 3.1 gives (RC-25).

With `stream` in an app the timer is there for a message that got lost: without it the app would keep the
old result without an end.

## 3. What is a failed call

- **[RC-11]** A call **fails** when it gives no results:
  - no answer or a timeout;
  - each status that is not 2xx, except 400 and 401. So also a 3xx, 403, 404, 413, 422, 429 and each 5xx;
  - a 2xx that is not valid JSON (an HTML page of a proxy);
  - a 2xx that says nothing about the control point: no `decisions` list, or a list without the key that
    was asked;
  - `found: false` in an answer with `quotaLimited: true`.

  Such an answer never replaces or deletes a last known result. Without one the read gives exactly what 3.1
  gives for this answer (for the last two: `ControlPointNotFound`). In the call for all control points a
  missing key is a failure only with `quotaLimited: true`; without it the control point does not exist.
- **[RC-12]** In a server SDK a **401** is not a failed call: the key is wrong or a person revoked it. The SDK
  deletes all its results. The read gives the default with `ERROR` and `Authentication`. A client SDK does
  what 3.1 does (RC-1): it keeps its results and gives them with `STALE`, as after a failed call.
- **[RC-13]** A **400** is about one bad target, not about the network. The read gives the default with
  `ERROR`. It changes nothing for other targets. An SDK that maps a 400 to `BackendUnavailable` keeps this
  kind, but it must keep the status in its own error, so that the cache can see it.

An answer that says that a control point does not exist (`found: false` without `quotaLimited`) **is** a
result. It replaces the previous one, so a later failure does not bring back the value of a removed control
point. `found: true` is always a result.

## 4. A read in a server SDK

Validation comes first, in the order of `control-points.md`. A read that fails it does not touch the
cache. Then, in this order, for the result of this target **and its attributes and groups** and this
control point:

1. **New.** `refreshInterval` is more than 0, the result is younger than `refreshInterval`, and no
   stream message named it since its call started: give it, with its own reason. No call. **[RC-14]**
2. **Waiting after a failure.** `refreshInterval` is more than 0, there is a result, and all targets or this
   target wait: give the last known result (step 5). No call. **[RC-15]**, see below.
3. **Call.** Ask fw-server for this control point. When `refreshInterval` is more than 0, reads of the
   same result at the same time share one call. A read
   does not join a call that started before a stream message about it. A read with its own cancel signal does not
   share, in an SDK whose cancel ends the call (Node). An SDK that can run the call on its own (Go, where nearly
   every caller has a context that ends) lets a cancel or a deadline end only the wait of its caller: that read gives
   the last known result, else the default with the error of a cancel. The call goes on with the time limit of the
   SDK, others can join it, and its answer or its failure counts as always. A read whose signal ended before it
   makes no call. Shutdown ends the open calls. **[RC-16]**
4. **Answer.** Keep the result and its time, and give it. An answer never replaces the result of a call
   that started later. **[RC-17]**
5. **Failure** (section 3). The last known result is younger than `maxAge`: give its value with the
   reason `STALE` and the metadata `fireweave.fromCache: true`. It is older: delete it and give the
   default (RC-4). There is none, or it says "not found": give the default with the error of the call.
   Only a failure looks at `maxAge`: when the call succeeds, an old result is simply replaced. **[RC-18]**

A cancel by the caller ends the call or the wait (RC-16) of that caller only. A cancel and a 400 start no wait,
except by rule 6 of RC-15. A cancel is no failure of fw-server: it is not logged or reported as one.

**The wait of step 2 [RC-15].** It lasts 30 seconds. "Target" is the target with its attributes and groups.

1. **No answer** (a timeout, no connection, an end before the status) is a failure of the **server**. Each other
   failed call is a failure of its **control point**; the call of `forTarget` counts as one more control point.
   Each of these places has its own state. A read waits when the server or its control point says so.
2. A failed call for a target that has the result: the target waits alone in this place.
3. The first failures of two different targets in one place, with no success there in between: all targets
   wait there. A first failure is the first one since the target's own last success there.
4. A success ends the wait of all and the target's own wait, for its control point and for the server. Each
   other answer, also a 502 or a 400, does the same for the server only.
5. A wait that is over without a success starts again, and the read that finds it over asks fw-server. In the
   wait of all only a target without an own wait can ask for all.
6. A read that asked for all and ended without a success, in any way, gets its own wait there.

A target without the result never waits and never counts. A failure or a cancel does not make a wait longer,
and a cancel or a 400 starts none except by 6. A stream message, or a stream that opens, ends each wait. The state goes
away with a success, with the results of the target, and with a 401.

Why:

- During a migration one control point can answer 502 while another one answers 200. So failures of one never
  hold back another (1).
- A server that does not answer costs the full time limit for each call. A page that reads ten control points
  one after the other must wait for one call, not for ten (1).
- A known limit: a control point for which fw-server never answers within the time limit of the SDK looks like a
  server that does not answer, and holds back the others (1). So the time limit of a call must stay above the
  2 seconds that fw-server gives PostHog, plus the network. The default is 3 seconds.
- One bad target, or some random failures, must not make the results of the others old (2, 3).
- A bad answer proves that the server is there. Without this, a control point that always answers 502 and is
  always read first would keep the wait of the server for minutes after a short outage (4).
- Not all reads may hang on a server that is still down (5). Without 6 a bad target that always reads first
  would hold back the others without an end.

The time of a result starts when its answer arrives. On a server a monotonic clock is enough. In an app the
clock must also count while the device sleeps: `ContinuousClock` in Swift. The web and Dart have no such
clock: they use the wall clock (`Date.now()` in the web) for all ages, and an age below zero counts as old. A caller can change an object that it got without a
change to the cache.

After a fork (Python) the child gets a new lock, an empty cache and its own stream.

A property that `identify` or `registerTarget` changes has an effect at the next refresh.

## 5. All control points of one target: `forTarget`

Server SDKs only. `controlPoints.forTarget(context)` asks for all control points of one target in one
call without keys, and returns the nine read methods without the context argument. They answer at
once, from this one answer.

- **[RC-19]** One call for `forTarget`, no call for its reads. The values do not change after a later
  refresh, so one page never shows two values of one control point.
- **[RC-20]** `forTarget` never fails. After a failed call its reads give the last known results of this
  target, or the default with the error of the call. With a bad context they give `InvalidContext`.
- **[RC-21]** Its results go into the same cache, one for each control point. With a `refreshInterval`, a
  second `forTarget` and a single read of the same target use them without a call. A control point that
  is not in the answer is removed from the cache, but not with `quotaLimited: true` (RC-11).
- **[RC-31]** `forTarget` does not read all results of the cache. Keep the control points of each target in an
  index: with 200 calls a second and 10,000 results a full scan is one processor core.

In local mode the reads answer as local mode does.

## 6. Limits of the cache

- **[RC-22]** When there are more than `maxEntries` results or more than `maxBytes`, a server SDK deletes
  the result that was not refreshed for the longest time, until both limits hold. A read does not make a
  result younger. The size of a result is the length of its cache key plus the length of its JSON; an
  estimate is good enough.
- **[RC-23]** A result that is larger than `maxBytes` alone is not kept, and the other results stay.

Results in a server SDK are only in memory. After a restart the cache is empty.

## 7. A client SDK

- **[RC-24]** A read answers at once from the results of the one target. It never makes a call.
- **[RC-25]** After a failed load the reads give the last known results of the **current target** with `STALE`,
  until `maxAge`. The next load that succeeds replaces them. Results belong to one target: a read never gives those
  of another person, not from memory, not from the store. While the first load for a new target runs, reads give
  the results of the target before, as in 3.1. When it fails and the new target has no last known results, reads
  give the default with `ERROR` and the kind of the failed call. When the first load of the app fails without
  stored results, a read gives what 3.1 gives (web `STALE`, Dart and Swift `ERROR`).
- **[RC-26]** With a `refreshInterval`, the SDK loads again at each interval. Each load of **all** control points,
  whatever started it, starts the timer again, also when it fails. A load of given keys (after a stream message)
  does not: else frequent changes of one control point would hide a lost message about another one without an end.
  There is one load of this kind at a time; what arrives while it runs (a message, the timer, the screen) is one
  load after it. It waits for a change of the target, but a change of the target (`identify`, `reset`) never
  waits for it. After a failure the SDK tries again at the next interval, or at once when the network is back. The wait of
  section 4 is not for a client.
- **[RC-32]** An app loads at a timer only while a person can see it, and closes the stream while nobody can.
  When it comes back:
  - without `stream` it loads only when its timer would have run in between: the last load of all control points is
    as old as `refreshInterval` or older. Else the timer goes on with the time that is left;
  - with `stream` it loads one time in total, also when the stream opens again, because it could not hear messages;
  - a load that failed, and the network came back while nobody could see the app: it loads one time.

  How the SDK knows it:
  - web: `visibilitychange` for the screen, `online` for the network;
  - Swift: the notifications of UIKit or AppKit, and `NWPathMonitor`, where the platform has them;
  - Dart does not know Flutter: the app calls `setForeground(bool)` and `networkAvailable()`.
    `networkAvailable()` loads at once when the last load failed, with any options, because it is a new
    function. When the last load succeeded it does nothing.

  The rest of this rule holds only with a `refreshInterval` or with `stream`. Without them an app loads as
  in 3.1.
- **[RC-27]** `onChange` gives the keys of the control points with a different value. The same values
  after a refresh are not a change.
- **[RC-28]** `reset()` deletes the results of the person before: they are gone when its load ends, also when it
  fails. When the target changes during a load, the answer for the previous target is dropped.
- **[RC-34]** RC-17 holds for a client too: loads have numbers in the order in which they start, and an answer never
  replaces or removes a result of a load that started later. The failure of a load does nothing when a later load of
  all control points already answered.
- **[RC-33]** A client SDK can keep its results on the device, so that an app that starts without a network
  gives last known results. It does this only where the app already lets it store something:
  - web: only with `persistence: 'localStorage'`, where the identity is; never with `'memory'`;
  - Swift: only in the app profile, and only with its persistent setting (`.userDefaults`);
  - Dart: only with a `resultStore` that the app gives.

  A record is for one key, url, environment and target. `reset`, `forget` and another target delete it, at once
  and not after the load. A page or app that another one signed out does not write it again. A
  record larger than `maxBytes` is not stored; the results stay in memory, with one log line. It has a wall-clock
  time, and an age below zero counts as old. While the first load runs, a read gives what 3.1 gives. Only when
  that load failed do the reads give the stored results with `STALE`, until `maxAge`. This is a part of RC-3.

## 8. The stream

`stream: true` opens one connection to `POST /v1/control-points/stream` (`remote-protocol.md`). It
announces the **names** of the control points that changed, never a value.

- **[ST-1]** The request has `Authorization: Bearer <key>` and `Content-Type: application/json`. Only a 200
  with the content type `text/event-stream` is a stream.
- **[ST-2]** `event: change` with `{ "keys": [...], "spreadMs": n }` means: these results are not new any
  more. No `keys` means all of them. Any other event and each comment line is ignored. Data that the SDK
  cannot read means all of them.
- **[ST-3]** A server SDK asks at the next read of such a result, for each target, and does not use
  `spreadMs`. The old result stays until there is an answer, so a failed call gives it with `STALE`. A
  client SDK loads these keys after a random time from 0 to `spreadMs`; the answer replaces only them.
- **[ST-4]** A stream is **open** at its first byte, not at its headers: fw-server sends a comment line at once,
  and a proxy can hold the data back. When a stream opens, a server SDK treats all results as not new, because
  it possibly missed a message; this also ends each wait of section 4. A client SDK loads nothing
  at an opening of the first try, without a wait before it, after a load that succeeded or while the load of an app
  that came back runs (RC-32). At every other opening it loads one time, because it possibly missed a message: after
  a refusal, after `SERVER_STOPPING`, after an end, and when the app came back while the stream still waited.
- **[ST-5]** After a stream that was open for 30 seconds or more ends, the SDK opens it again after a random
  time from 0 to 20 seconds, never at once. It does the same after a 503 with the error `SERVER_STOPPING`.
- **[ST-6]** 30 seconds without a byte (two missed heartbeats) end the stream, also before the first byte.
- **[ST-7]** A stream is **not available** when there is no answer, any other 5xx or 4xx, an HTML page or
  anything else that is not a stream, no first byte in 30 seconds, or an end less than 30 seconds after the
  first byte. The SDK tries again after a random time from 1 to 5 minutes. So a proxy that ends each stream
  at once does not make the SDK ask for all results again and again. After a 400, 401 or 404 it does not try
  again. In a server SDK a 401 also deletes all results (RC-12).
- **[ST-8]** Without a stream everything else works as before, with one log line for the life of the
  process. An old fw-server (404) and an organization without the control point engine (503) are such
  cases. The state of the SDK does not change. No error of a transport or of a log function can end the
  process from the stream.
- **[ST-9]** Shutdown closes the stream. An open stream does not change `status`. The stream has no total time
  limit, and it does not use a connection of the pool that the evaluate calls use.
- **[ST-10]** In a server SDK, `stream` without a `refreshInterval` sets it to 30 seconds. With an explicit `0`
  there is no result to refresh: the SDK opens no stream and writes one log line that names
  `refreshInterval`. In an app, `stream` without a `refreshInterval` sets a timer of 5 minutes. Dart and Swift
  accept `0` with `stream`: there is then no timer, only messages.
