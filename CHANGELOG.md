# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html) (see [docs/versioning.md](docs/versioning.md) for the 0.x stability policy).

## [Unreleased]

While the calls to FireWeave succeed, an app or a server that updates from 3.1 and changes no code gets the same results with the same number of calls, except for the points under "Changed". Everything under "Added" needs a new option or a new function. The options, their limits and examples are in the README of each SDK; how they work together is in [docs/remote.md](docs/remote.md#results-in-memory).

### Added — a server can read from memory (Node, Python, Go, Java, Rust; [ADR-0015](docs/adr/0015-result-cache-and-stream.md))

- `refreshInterval`: a read uses a result from memory for this time, 30 seconds to 24 hours. The default is 0: one call for each read, as before.
- `controlPoints.forTarget(context)`: all control points of one user with one call. Its reads answer at once and their values do not change, so one page never shows two values of one control point.
- `cache`: how long a result is used after a failed call (`maxAge`, and `maxAgeFor` for one control point), and how many results stay in memory (`maxEntries`, 10,000 by default, which is about 50 users with 200 control points; `maxBytes`, 10 MB by default).
- Rust takes these options in a second struct: `start_with(StartOptions, ResultOptions)` and `init_fireweave_with(InitOptions, ResultOptions)`. `start` and `init_fireweave` stay as they are.

### Added — changes arrive in seconds: `stream` (Node, Python, Go, Java, Rust, web, Dart)

- `stream: true` keeps one connection to fw-server that announces which control points changed. A server asks again at its next read, about 1 second after the change; an app loads the changed control points. It is off by default.
- With `stream` alone, a server reads from memory for 30 seconds, and an app also loads all control points every 5 minutes, for a message that got lost.
- An older or self-managed fw-server can have no stream. Then the SDK writes one log line and works with `refreshInterval` alone.

### Added — for apps (web, Dart)

- `refreshInterval` (web `refreshIntervalMs`) loads all control points again at this interval, while a person can see the app. In an app the default is no timer, as before.
- `cache`: `maxAge`, `maxAgeFor` and `maxBytes` (1 MB by default) for the last known results.
- `fw.onChange` gives the keys of the control points whose value changed.
- Dart: `resultStore` keeps the last results on the device, so an app that starts without a network has them. The app tells the SDK what only Flutter knows: `fw.setForeground(bool)`, and `fw.networkAvailable()`, which loads at once if the last load failed.

### Changed — a failed call gives the last known result, for 24 hours

- Who sees it: every server, and every app that is offline for more than a day.
- When a call fails (no answer, a timeout, an error status, the HTML page of a proxy, an answer without a result for this control point), a read gives the last known result of this user and control point with the reason `STALE`. Before, a server gave the default of your code, so a short outage moved every user back at once. Without an earlier result the read gives the default with `ERROR`, as before.
- After 24 hours (or two `refreshInterval`, if that is more) the read gives the default with `ERROR`. Before, web and Dart gave the old result without an end. `cache.maxAge` and `cache.maxAgeFor` set another time, 1 minute or more.
- `cache.disabled` turns this off: a failed call gives the default of your code at once. Node, Python, Go, Java and Rust then keep no results, as in 3.1, and refuse to start with `refreshInterval` or `stream`. Web and Dart store no results on the device, and after a failed load all reads give the defaults until a load succeeds.
- Two answers are different on a server. After a 401 (fw-server rejects the key) it deletes all its results and gives the defaults. A 400 (a user or an attribute that is not valid) gives the default for that read.

### Changed — results belong to one person (web, Dart)

- Who sees it: an app in which a person signs in or out without a network.
- When the call for the new user fails, reads give the last known results of the new user, if there are some, or else the default. Before, they gave the results of the user before. So a control point that was on for a visitor is off after a sign-in without a network, until a call succeeds.
- Dart: after a sign-in through the core client (`fw.client!.identify`), `fw.reset()` and `fw.identify()` now load for their user. Before, they did nothing if the start profile did not know about that sign-in, and reads gave the results of the other user. This is one more call.

### Changed — the web SDK stores the last results in `localStorage`

- Who sees it: pages that use `start()` of the web SDK with `persistence: 'localStorage'`, which is the default. A page that starts without a network then has the last known results. With `persistence: 'memory'` nothing is stored. What the record contains and what deletes it: [docs/privacy.md](docs/privacy.md#13-what-the-web-start-profile-stores-in-the-browser).

### Changed — a json value gets missing fields from the default

- Who sees it: nobody today, because no project has a json value yet.
- `getObjectValue` and `getObjectDetails` fill each first-level field that the value does not have from the object that you give as the default. So new code can read a new field before a person sets it. A field that the value has stays as it is, also when it is `null`; a list is one value.

### Changed — for one language

- **Go:** `Evaluate` and the four `Get…Details` functions give the default with the reason `ERROR` and the kind `TypeMismatch` when the value has another type or is `null`. Before, they gave that value and no error. The four `Get…Value` functions give the same as before.
- **Go:** the group properties that you set with `WithGroupProperties` or `fireweave.groupProperties` are sent to fw-server. Before, they were not, so a rule about a group can now give another result.
- **Java:** `evaluate` and the four `get…Details` methods give the default with `TypeMismatch` in the same case. This, and the missing fields of a json value, also hold for a `BackendAdapter` of your own. An adapter that returns null now gives the default with `Internal`; before, the details methods returned null and the value methods threw.
- **Java:** the limit of 3 seconds for a call includes the body of the answer. An error status whose body breaks off is an answer: a 502 is `BackendUnavailable`, before it was `Network`.
- **Python:** a 502 with an HTML page is `BackendUnavailable`, before it was `MalformedResponse`. `fw.identify` and `register_target` try such a call one more time, as they do for every 502.
- **Python:** a `transport` of your own (for tests) that returns a value that is not JSON gives the default with `ERROR`.
- **Rust:** the minimum version of `ureq` is 3.5. A project that pins an older one must raise it.
- **TypeScript:** a fake in your tests that is typed by the value (`typeof fw`) needs the new functions to compile: `controlPoints.forTarget` (server) and `onChange` (web). Fakes of the types `FireweaveStart`, `FireweaveWebStart` and `ControlPoints` compile as before.

### Deprecated — exposures and signals: no SDK sends them any more (Node, web)

- fw-server removes `POST /v1/capture`, so no SDK calls it. `sendExposure`, `recordExposure`, `recordSignal` and the types `Exposure` and `Signal` stay, so no build breaks, but they do nothing: nothing is kept, sent or refused. They go away in the next major version.
- The in-memory adapters keep none either: `getExposures()` and `getSignals()` give an empty list. Remove a check of them from your tests.

## 3.1.1 and earlier

### Added — CommonJS twins: `@fireweaveai/server-sdk-cjs` and `@fireweaveai/web-sdk-cjs` ([ADR-0014](docs/adr/0014-commonjs-twin-packages.md))

- Each ES module package now has a CommonJS twin, built from the same source at the same version, with the same import paths. The ES module packages do not change.
- Use a twin only for CommonJS toolchains that cannot load ES modules: Jest's default config, TypeScript compiling to CommonJS with `node10`/`node16` resolution (the NestJS 10 starter), Node 21.x and 22.0–22.11, and a Vite 5 CommonJS config. Install the server twin under the ES module name so imports stay the same: `npm install @fireweaveai/server-sdk@npm:@fireweaveai/server-sdk-cjs@<version>`. Routing for people and installers: [docs/module-formats.md](docs/module-formats.md).
- ES modules remain the long-term format; the twins will be retired in a future major, announced at least one minor release ahead.
- `tools/typescript/twins/verify-twins.sh` checks both packages of each SDK (manifest, exports, the conformance suite against the twin, Jest, TypeScript, Bun, Deno, browser stubs) in CI and before every publish.

### Removed — BREAKING: the start profile reads only `FIREWEAVE_*` names

- `FW_PROJECT_API_KEY`, `FW_API_URL` and `FW_ATTEST_URL` are no longer read as fallbacks for `FIREWEAVE_KEY` and `FIREWEAVE_URL`, in every SDK. A deploy that sets only the old name now fails at start; rename it to `FIREWEAVE_KEY` (the value does not change). The core API (`initFireweave`) is unaffected: it reads no environment variables.
- Python: `control_points.get_integer_value` is removed; use `get_number_value`.
- The per-SDK READMEs now carry only the quick start; the 2.x upgrade notes are gone.

### Changed — BREAKING: the wire and the public names say control point; 3.0.0 for all eight SDKs ([ADR-0013](docs/adr/0013-control-point-wire.md))

- Evaluate calls `POST /v1/control-points/evaluate` with `controlPointKeys`; decisions carry `controlPointKey` and `controlPointMetadata`; capture and signal events (node, web) carry `controlPointKey`. fw-server keeps the 2.x route and names as aliases for 2.x SDKs.
- Metadata keys `fireweave.flagVersion` and `fireweave.vendorFlagId` are now `fireweave.controlPointVersion` and `fireweave.vendorControlPointId`.
- The error kind `FlagNotFound` is `ControlPointNotFound` in every SDK (Python `ControlPointNotFoundError`, Go `KindControlPointNotFound` / `ErrControlPointNotFound`, Java `ErrorKind.ControlPointNotFound`, Rust `ErrorKind::ControlPointNotFound`, Dart and Swift `.controlPointNotFound`). OpenFeature's code `FLAG_NOT_FOUND` is unchanged.
- The public `Decision` says `controlPointKey` (node, web, Go, Java) and `controlPointMetadata` (Python `control_point_metadata`, Rust `control_point_metadata`, Dart, Swift).
- The `client.flags` alias is removed in every SDK; use `client.controlPoints` (Python and Rust `control_points`, Go `ControlPoints()`).
- The start profile below (ADR-0012, unreleased) takes `controlPoints` instead of `flags`: `defineControlPoints` (Python and Rust `define_control_points`, Go `DefineControlPoints`), with `LocalControlPoint`/`LocalControlPoints` types in Go, Java, Rust and Dart and `FireweaveLocalControlPoint(s)` in Swift; the status reports `controlPointCount`.
- Conformance fixtures use `given.controlPoints`, `when.controlPointKey` and `expect.controlPointMetadata`; the surface descriptor records `removedAlias: "flags"`; the test server serves only `/v1/control-points/evaluate`.
- Swift is changed by review only until CI runs it.

### Added — `@fireweaveai/server-sdk` start profile ([ADR-0012](docs/adr/0012-start-profile.md), proposed)

- New subpaths `@fireweaveai/server-sdk/start` (`start`, `fw`, `defineFlags`) and `@fireweaveai/server-sdk/register`. One import, one secret (`FIREWEAVE_KEY`) and an optional flags object replace the generated per-repo harness.
- Options with env fallbacks: `mode` (override), `environment` (custom env name for inference), `url` (default from the SDK's release channel), `key`, `instanceId`, `flags`. Legacy `FW_PROJECT_API_KEY`, `FW_API_URL` and `FW_ATTEST_URL` are still read with a one-time warning.
- `tools/release/version.sh apply server` stamps `src/start/build-info.ts` so a build knows its channel.
- The core entrypoint and `initFireweave` are unchanged and still read no environment.

### Added — `@fireweaveai/web-sdk` start profile ([ADR-0012](docs/adr/0012-start-profile.md), proposed)

- New subpath `@fireweaveai/web-sdk/start` (`start`, `fw`, `defineFlags`): the browser start profile with the same options as the server one (`flags`, `mode`, `environment`, `url`, `key`) plus `persistence` and `deviceId`. `fw` adds `identify`, `reset`, `deviceId`, `setPersistence`, `forget`, `ready`, `status` and `subscribe`.
- New Node build entries `@fireweaveai/web-sdk/vite` (the `fireweave()` plugin) and `@fireweaveai/web-sdk/define` (`fireweaveDefine`, `assertFireweaveBuild`). They read `FIREWEAVE_BROWSER_KEY`, `FIREWEAVE_URL` and `FIREWEAVE_ENV` at build time, fail the build on a bad configuration, and fail a Vite client build that contains a server key. `vite` is an optional peer dependency.
- `tools/release/version.sh apply web` stamps the web `src/start/build-info.ts` too.
- The core entrypoint and `initFireweave` are unchanged and still read no environment.

### Added — Python `fireweave` start profile ([ADR-0012](docs/adr/0012-start-profile.md), proposed)

- New subpackage `fireweave.start` (`start`, `fw`, `define_flags`). Keyword-only options `flags`, `mode`, `environment`, `url`, `key`, `instance_id`, `env`, `log`, with the same env fallbacks, mode rule and key checks as the server SDK. Legacy `FW_PROJECT_API_KEY`, `FW_API_URL` and `FW_ATTEST_URL` are read with a one-time warning.
- The default endpoint follows the installed package's version: staging builds are `X.Y.ZrcN` on PyPI; any PEP 440 pre-release or dev release calls staging, anything else production.
- A read before `start()` starts from the environment at once; the first explicit `start()` replaces that start once, with a warning. The client is rebuilt in a forked child.
- The core package and `init_fireweave` are unchanged and still read no environment.

### Added — Go start profile, package `fw` ([ADR-0012](docs/adr/0012-start-profile.md), proposed)

- New package `github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/fw`: `Start(Options)`, `MustStart`, `DefineFlags`, `ControlPoints()`, `For`, `Identify`, `InstanceKey`, `Status`, `Client`, `Shutdown`. Options `Flags`, `Mode`, `Environment`, `URL`, `Key`, `InstanceID`, `Env`, `Log`, with the same env fallbacks, mode rule and key checks as the server SDK.
- The default endpoint follows the SDK module version in the binary's build info: `vX.Y.Z-rc.N` calls staging, anything else (including a local checkout and a pseudo-version of `main`) production.
- `Client()` is one permanent `*fireweave.Client` for the process, so a pointer captured before `Start` keeps working.
- The core packages are unchanged apart from re-exporting `fireweave.ValidateControlPointKey`, and still read no environment.

### Added — Java start profile, package `ai.fireweave.sdk.start` ([ADR-0012](docs/adr/0012-start-profile.md), proposed)

- `Fw.start(StartOptions)`, `Fw.defineFlags`, `Fw.controlPoints()`, `Fw.identify`, `Fw.instanceKey`, `Fw.status`, `Fw.client`, `Fw.shutdown`. `StartOptions.builder()` takes `flags`, `mode`, `environment`, `url`, `key`, `instanceId`, `env` and `log`, with the same env fallbacks, mode rule and key checks as the server SDK.
- The default endpoint follows this artifact's version, read from a Maven-filtered `build.properties`: `X.Y.Z-rc.N` (on Maven Central) calls staging, anything else production. A Maven range or Gradle dynamic version can resolve an rc; write an exact plain version for production.
- `Fw.client()` is one permanent `FireweaveClient` for the JVM, so a reference captured before `start` keeps working.
- The core packages are unchanged and still read no environment. The architecture guard now allows the `start` package as the one sanctioned addition beside the three layers.

### Added — Rust start profile, module `fireweave::start` ([ADR-0012](docs/adr/0012-start-profile.md), proposed)

- `start(StartOptions)`, `define_flags`, `control_points()`, `identify`, `instance_key`, `status`, `client`, `shutdown`. `StartOptions` fields `flags`, `mode`, `environment`, `url`, `key`, `instance_id`, `env` and `log`, with the same env fallbacks, mode rule and key checks as the server SDK. No new dependencies.
- The default endpoint follows the crate version compiled into the app (`CARGO_PKG_VERSION`): `X.Y.Z-rc.N` calls staging, anything else production.
- `client()` is one permanent `FireweaveClient` for the process.
- The core is unchanged apart from `pub mod start;`, and still reads no environment.

### Added — Dart start profile, `package:fireweave/client.dart` and `server.dart` ([ADR-0012](docs/adr/0012-start-profile.md), proposed)

- `await Fireweave.start(flags: …)` and a per-isolate `fw` in two profiles. The client profile (Flutter, Dart web) takes a browser key from options or the compile-time defines `FIREWEAVE_BROWSER_KEY`, `FIREWEAVE_URL` and `FIREWEAVE_ENV`, never throws (a fault sets `failed` with a `problem`), and offers `identify`, `reset`, `deviceId` and a `DeviceIdStore` persistence hook. The server profile (Dart VM) reads `FIREWEAVE_*` from the process environment, takes project keys, throws a `Configuration` error on a fault, and offers `instanceKey`.
- The default endpoint follows `lib/src/start/build_info.dart`, which `version.sh apply dart` now stamps: `-rc.N` calls staging.
- The start layer owns and closes its own `dart:io` transport and logs each remote error kind once. No new dependencies; the core is unchanged.

### Added — Swift start profile, product `FireweaveStart` ([ADR-0012](docs/adr/0012-start-profile.md), proposed)

- `startFireweave(flags: …)` (synchronous, throws a configuration error before any I/O) and a process-wide `fw`. The app profile reads Info.plist `FIREWEAVE_BROWSER_KEY`, `FIREWEAVE_URL` and `FIREWEAVE_ENV`, takes browser keys only, and keeps a `dev_<UUID>` device id in UserDefaults (`persistence`, `setPersistence`, `forget` for consent). The server profile reads `FIREWEAVE_*` from the environment and takes project keys.
- The default endpoint follows `Sources/FireweaveStart/BuildInfo.swift`, which `version.sh apply swift` now writes.
- Written without a local Swift toolchain; its first compile was CI, where the start profile and its tests (168 Swift tests in all) pass on Swift 6.0.3 and 6.2.1, including `swift format lint --strict`. Device and app-store checks are not covered yet.

### Added — start-profile spec and shared conformance suite

- `spec/start-profile.md`: the normative rules (SP-1…SP-26) for the start profile on every SDK — profiles, names, precedence, the fail-closed mode rule, the release-channel endpoint, key families, flags, idempotency, the instance key with FNV-1a test vectors. `spec/modes.md` now scopes "reads no environment" to the core.
- `contracts/start/`: 14 fixtures (110 cases) with a closed schema, run by each SDK's own tests and validated by `tools/conformance/compare-start.mjs` in CI.

### Changed — shared contracts (proposed with ADR-0012)

- `spec/control-points.md`: SDKs that read from a prefetched cache (web, Swift, Dart) keep the last good decisions after a failed or timed-out re-fetch and serve them with reason `STALE`; only a fetch with no earlier success falls back to defaults with `ERROR`.
- `contracts/errors.json` gains `rules.redaction` (with 16 test vectors) and every SDK's redactor implements it: bearer tokens, URL userinfo, the values of `FIREWEAVE_KEY` / `FIREWEAVE_BROWSER_KEY` / `FW_PROJECT_API_KEY` assignments, and key-shaped values (`project-api-key_`, `fw_public_`, `fw_ingest_pub_`, `fw_org_`, `cli_at_`, `ph*_`) become `[REDACTED]`. A variable **name** now stays readable (Go no longer blanks the bare name `FW_PROJECT_API_KEY`), and Go's placeholder changes from `[redacted]` to `[REDACTED]`.
- `spec/start-profile.md`: client profiles never crash the app on a bad configuration (SP-23, now including Swift apps), and server profiles report a refused, rate-limited or unreachable fw-server once per kind with `lastErrorKind` (SP-27).

### Fixed — cores

- Go: the remote adapter's `Close` no longer races `Resolve`/`RegisterTarget` (a data race under `-race`), and the adapter owns its own HTTP transport instead of sharing `http.DefaultTransport`.
- Python: the remote adapter refuses HTTP redirects, which used to re-send the `Authorization` header to the redirect target; proxies still come from the environment. Non-`EvaluationContext` contexts, non-string targeting keys and non-JSON registration properties now degrade to `InvalidContext` instead of raising.
- Swift and Dart: one failed re-fetch no longer switches every read to its default (see the `STALE` rule above). Web now reports `STALE` for decisions served after a failed re-fetch instead of the backend's original reason.

### Added — start profiles

- Server profiles in Node, Python, Go, Java and Rust log one line per remote failure kind (key rejected, rate limited, unreachable), naming the key's source and the host, never the key, and expose `lastErrorKind` in status. Java adds `Fw.verify()`.
- Dart and Swift server profiles re-fetch decisions every 30 s by default (`refreshInterval`). A Dart CLI in remote mode must now call `fw.shutdown()` (or pass a zero interval) to exit.
- Swift app profile: `startFireweave(flags:)` no longer throws; a configuration fault sets the status to failed and reads serve defaults.
- Python: a provisional client replaced by the first explicit `start()` is now shut down.

### Release

- Java staging releases publish `X.Y.Z-rc.N` to Maven Central (previously uploaded unpublished), so an app can opt into the staging channel by version.
- Staging builds are `X.Y.Z-rc.N` (Python `X.Y.ZrcN`); `version.sh compute` refuses any other staging spelling.
- **Breaking:** from 3.0.0, `-staging.N` no longer means staging: the semver SDKs call it production, and only a version containing `-rc.` calls staging (spec SP-13; Python keeps "any PEP 440 pre-release or dev release").
- Python staging builds moved from TestPyPI to PyPI (`pip install fireweave==X.Y.ZrcN`).
- New `version.sh check-stamp <component> <channel>`: every publish job checks the stamped workspace's channel after `apply` and before publishing.
- Rust, Dart and Swift tags point at a detached release commit carrying the applied version and stamp (`version.sh release-commit`), so a build from the tag calls the right channel.
- `publish-java.yml` and `publish-python.yml` are deleted; `release.yml` is the only publish path.
- Dart publishes to pub.dev from the release workflow on both channels, as a Google Cloud service account through Workload Identity Federation (pub.dev's own GitHub Actions publishing needs a tag-ref run), so staging rcs reach pub.dev too.
- Rust staging builds publish `X.Y.Z-rc.N` to crates.io (previously `cargo publish --dry-run` and a git tag only), so a Rust app can opt into the staging channel by version (`fireweave = "=3.1.0-rc.1"`).
- Swift installs straight from this repository: `.package(url: "https://github.com/FireWeave-HQ/fireweave-sdk", from: "X.Y.Z")`. A root `Package.swift` points the `Fireweave` and `FireweaveStart` products into `sdks/swift`, and each Swift release pushes a plain `X.Y.Z` tag next to `swift/vX.Y.Z` (ADR-0012, Amendment 2026-11-11). Swift is in `all` and in rc cuts; no mirror repository or deploy key is needed.

### Fixed

- `FireweaveRemoteAdapter.shutdown()` clears its timeout timer, so a clean shutdown no longer holds the process open for up to `shutdownTimeoutMs`.

**Registry status.** `@fireweaveai/sdk` is on npm at **0.1.0** (2026-08-03) and **2.0.0** (2026-08-05), with `latest` pointing at 2.0.0. **2.1.0 is not published yet**, so an unpinned `npm install @fireweaveai/sdk` still resolves to 2.0.0 — the API that carries the direct PostHog adapter and the `./posthog` subpath. The Python, Go, and Java packages remain unpublished.

> **Version note.** The work below was drafted as `3.0.0` and `3.1.0` and is released as a single **2.1.0** instead. Neither 3.x version reached a registry, so no published version is being renumbered.
>
> Read the *Breaking* section with that in mind: those changes ship in a **minor**, which semver would normally reserve for a major. A consumer pinned `^2.0.0` will pick 2.1.0 up automatically and, if they import `@fireweaveai/sdk/posthog`, will fail to build. This is a deliberate choice made while 2.0.0 has no known consumers — if that stops being true, the removals need a major.

### Dart SDK `fireweave` (pub.dev) 2.2.0 — 2026-09-02

New package (`sdks/dart`), per [ADR-0011](docs/adr/0011-dart-control-points.md), which retires
the *Dart surface* row of [ADR-0004](docs/adr/0004-server-first.md)'s future-work table. One
package for **Flutter on Android, iOS, macOS, Windows, Linux, and web**, the **Dart VM**, and Dart
compiled to **JavaScript or WebAssembly**. Version is in lockstep with the other SDK manifests.
**Not published**; pub.dev automated publishing must be provisioned first (`.github/RELEASE.md`).

#### Added

- **`initFireweave(InitFireweaveOptions.remote(…))` / `InitFireweaveOptions.local(…)`** — the
  single entry point. `mode` is fixed by the options type constructed, credentials are explicit
  arguments, and the SDK reads no environment (`spec/modes.md`).
- **Nine synchronous `controlPoints` methods** over a prefetched decision cache (web/Swift shape,
  not node's): reads are safe inside a widget's `build()`. A boot that misses the 5 s ceiling
  enters `STALE` and serves defaults with reason `STALE`, distinguishable from a rollout at 0%.
- **`registerTarget` / `identify`** — `/v1/targets/register`; in local mode recorded in-process
  and traced with a `[fireweave:local]` line to an injectable sink (`print` by default, so it
  reaches the Flutter console).
- **`FireweaveRemoteAdapter`, `FireweaveLocalAdapter`, `InMemoryAdapter`** — the same three
  adapters every other SDK ships. The remote transport is chosen per platform by conditional
  import from SDK libraries alone: `dart:io` on the VM and Flutter mobile/desktop, the browser's
  `fetch` through `dart:js_interop` on the web (valid under `dart compile wasm` too). Injectable
  through the `HttpTransport` port.
- **Conformance**: a real runner (`conformance/run_conformance.dart`) over the shared 65
  fixtures with Swift's disposition (37 pass, 15 documented limitations, 13 v1-out-of-scope),
  pinned by a `dart test` wrapper; `tools/conformance/compare.mjs` aggregates 65 × 8;
  `conformance/surface/control-points.surface.json` gains a `dart` cell.
- **Release**: component `dart`, tag `dart/vX.Y.Z`, manifest `sdks/dart/pubspec.yaml`
  (`tools/release/version.sh`); staging = `dart pub publish --dry-run` + tag (pub.dev has no
  staging registry), production = pub.dev automated publishing (OIDC) under `environment: release`.
- **CI**: `dart` job (Dart 3.8 floor + stable: format, analyze, VM tests, Chrome tests, JS and
  WASM compiles of the example, conformance, publish dry-run); `differential` and release
  `verify` jobs set up Dart; osv-scan covers a generated `pubspec.lock`.

#### Zero dependencies, no Flutter SDK dependency

`pubspec.yaml` has no `dependencies:` block and never imports `package:flutter`, so the same
package runs in a Flutter app and on the Dart VM, and CI needs only the Dart toolchain. Pinned by
`test/architecture_guard_test.dart`; `test/portability_guard_test.dart` confines `dart:io` to the
io transport and `dart:js_interop` to the web transport, bans the retired `dart:html`/`dart:js`
and the pub `web`/`http` packages, bans environment reads, and bans vendor SDKs and vendor key
shapes.

### Web SDK `@fireweaveai/web-sdk` 2.1.0 — 2026-08-09

New package. Browser control-point evaluation, per [ADR-0009](docs/adr/0009-browser-control-points.md), which supersedes the *Browser package* row of [ADR-0004](docs/adr/0004-server-first.md)'s future-work table.

#### Added

- **`FireweaveWebProvider`** — an OpenFeature **web** provider. `resolve*Evaluation` returns `ResolutionDetails`, never a Promise, so browser call sites read control points without `await`, inside render paths where awaiting is not an option.
- **`FireweaveWebRuntime`** — where the async/sync boundary lives. `initialize()` and `setContext()` prefetch a decision cache asynchronously (one batch call per context, not one per control point); `evaluateSync()` is a pure read of it.
- **`FireweaveRemoteWebAdapter`** — `/v1/flags/evaluate`, `/v1/capture`, `/v1/targets/register`. Credentials are **explicit constructor options**; the package reads no environment at all.
- **`FireweaveWebClient`** — `controlPoints`, `exposures`, `signals`, `releases`, `capabilities`, and the `guardrails` stub, mirroring the server client so the extension surface does not fork by surface.
- **`InMemoryWebAdapter`** and **`FireweaveLocalWebAdapter`** — offline/fixture and dev substrates.
- **`contracts/web/`** — a web-specific conformance suite (10 fixtures) plus a runner emitting `compatibility-report.web.json`, and a `web` CI job.

#### Tested on Bun only

This package targets browsers: it ships no server entry point, reads no environment, and imports no runtime built-ins, so Node and Deno are not target runtimes and exercising it on them would assert nothing a user depends on. Bun runs the unit suite and the conformance harness; **happy-dom** supplies the DOM via a `bunfig.toml` preload.

That DOM is load-bearing rather than decorative. The SDK guards every browser-only API it touches, so without one `attachUnloadFlush()` silently takes its no-op branch and the suite would report the unload path as covered while never executing it. With happy-dom registered, `pagehide`, `visibilitychange → hidden`, listener detach, the `keepalive` unload request, and the never-throw-on-failed-flush guarantee are all dispatched and asserted for real.

Still outside what a headless DOM can prove: bfcache restore, beacon size limits, and whether a request actually leaves the socket during unload.

#### Fail-open, not fail-silent

A hung backend must not block app boot, so the initial prefetch races a ceiling. When the ceiling wins the runtime enters **`STALE`** — not `READY` — and serves defaults with reason `STALE`. The alternative (resolve the race and carry on) makes a failed prefetch look exactly like a successful one where every control point happened to be off; under a progressive rollout, no operator can tell those apart after the fact.

#### Security posture, enforced by tests rather than by review

ADR-0004 kept browsers out of scope because of secret-key leakage. Each of the properties that answer it is pinned by `browser-portability.test.ts`: no `process`, no `Deno`, no `import.meta.env`, no `node:` imports, no `Buffer`, no `posthog` anything, and vendor key prefixes (`phc_`/`phs_`/`phx_`) may appear only in `hosts.ts`, where they are rejected. `localEvaluation` is `false` structurally.

**Depends on platform work.** With browser evaluation, the project key is the entire authorization boundary — and today it is the `attest:write` attest key family. A scoped `fw_public_…` family limited to `flags:evaluate` + `events:write`, plus per-key rate limiting, is required before this is used against production.

### Node SDK `@fireweaveai/sdk` 2.1.0 — 2026-08-09

One release, covering everything unpublished since 2.0.0. The two halves are kept separate below because they were developed and reviewed separately: the dev-substrate provider, then the vendor-adapter removal and multi-runtime work.

#### Added — local dev provider

- **`makeFireweaveLocalProvider()` — the dev-substrate OpenFeature provider**, with `FireweaveLocalAdapter` behind it. A scaffolded harness binds this on its DEV branch and `FireweaveProvider` + `FireweaveRemoteAdapter` on its PROD branch, so both branches run through the same `FireweaveRuntime` and share lifecycle gating and context canonicalization. Previously the dev half lived outside this repo, in a separate provider that bypassed the runtime — which is precisely how dev/prod skew gets into a harness.

  Resolution policy: a key in `devFlags` resolves to its mapped value with reason `STATIC`; every other key resolves to the **caller's own default** with reason `DEFAULT`. Call-site defaults stay `false` — never write `flag(key, true)` to dogfood locally, because that same `true` is the production fallback when a control point is absent.

  One outcome is rewritten on the way out of the runtime, and exactly one: `FLAG_NOT_FOUND` becomes a clean `DEFAULT` resolution. On a real backend an unknown control point is a genuine misconfiguration, and `contracts/evaluation/eval-missing-flag-default.json` pins that as an ERROR decision across all four languages. On a laptop it is the normal state of almost every control point, and surfacing it as an error would make every dev read an error resolution — polluting OpenFeature error hooks and burying the errors that matter. `PROVIDER_NOT_READY`, `INVALID_CONTEXT`, `TYPE_MISMATCH`, and `PROVIDER_FATAL` all pass through untouched, because each is a real defect in dev too.

- **`getFwLocalCaptures()` / `resetFwLocalCaptures()`** — every evaluation observed through a local provider, recorded as the caller saw it (including the rewritten reason). Paired with an opt-in `echo` line for humans.

#### Notes

- Reading a `devFlags` key as a string or number yields `TYPE_MISMATCH` rather than silently returning the default. `devFlags` is `Record<string, boolean>`, so such a read is a call-site mistake worth surfacing.
- `FireweaveLocalAdapter` reports `name: 'other'` — `'inmemory'` belongs to `InMemoryAdapter`, the fixture adapter conformance runs against.
- Pure computation, no I/O, no env: runs unchanged on Node, Bun, and Deno, and is covered by `runtime-portability.test.ts`.

#### The rest of 2.1.0 — vendor-adapter removal and multi-runtime support

Node-only. The Python, Go, and Java SDKs are unchanged and remain at `0.1.0`.

#### Breaking (shipped in a minor — see the version note above)

Exactly three things break. Everything else a consumer touches is unchanged — see *Not breaking* below.

1. **`@fireweaveai/sdk/posthog` no longer resolves.** The direct vendor adapter was removed ([ADR-0006](docs/adr/0006-node-drops-direct-posthog-adapter.md)). Replace `PostHogAdapter` with `FireweaveRemoteAdapter`; env vars `POSTHOG_HOST`/`POSTHOG_API_KEY` become `FW_API_URL`/`FW_PROJECT_API_KEY`. One-line change; full guide in the [Node module README](https://github.com/FireWeave-HQ/fireweave-sdk/blob/b4cd332e54a10b71e09a82fd839a91b1922474e1/sdks/node/README.md#upgrading-from-v20-to-21), condensed cross-language view in [docs/migration.md](https://github.com/FireWeave-HQ/fireweave-sdk/blob/b4cd332e54a10b71e09a82fd839a91b1922474e1/docs/migration.md#from-fireweaveaisdk-v20-to-21-node).
2. **`posthog-node` is no longer a peer dependency.** If you use it for your own analytics, depend on it directly.
3. **Type-level:** `'posthog'` is no longer a member of `BackendAdapter['name']` or `Capabilities['runtime']['backend']`. Affects custom adapters declaring `name: 'posthog'` (use `'other'`) and exhaustive switches on `backend`.

#### Removed capability

**In-process local evaluation.** The vendor adapter's secret-key mode (background definition polling, `onlyEvaluateLocally`, staleness detection, `waitForLocalDefinitions`) has no replacement; caching is fw-server's concern and both shipped adapters report `localEvaluation: false`. The interface seam (`AdapterRuntimeFeatures.localEvaluation`/`localOnly`, `AdapterResolution.fromCache`, the `STALE` reason) is deliberately preserved for a future Fireweave-native cache. If in-process evaluation is load-bearing for you, stay on v2 and tell us.

#### Not breaking (deliberately)

- `client.flags` still exists and **is** `client.controlPoints` — same object, not a copy. Marked `@deprecated` in JSDoc only; **not scheduled for removal in 2.x**. Renaming is cosmetic and can be deferred indefinitely.
- `capabilities.get().static.features.flags` is still `true` (`controlPoints: true` added beside it).
- `InMemoryAdapterOptions.flags`, `FlagValueType`, `InMemoryFlagDefinition`, `ExpectedFlagType`, `Decision.flagKey`, `Exposure.flagKey`, `flagMetadata` — all unchanged.
- All 22 v2 value exports and ~40 type exports survive, pinned by `packages/sdk/test/compat/v2-surface.compat.test.ts` and `v2-types.compat.ts`.

#### Added

- **"Control point" is the product noun** ([ADR-0007](docs/adr/0007-control-point-vocabulary.md)). `client.controlPoints` is the documented namespace. `flagKey` stays at four fixed boundaries — the OpenFeature API, the wire protocol, `spec/*.schema.json`, and the `features.flags` capability — each fixed by something outside this repo. The ADR records exactly where each term applies, so the duality is a decision rather than an unfinished refactor.
- **Bun ≥ 1.2 and Deno ≥ 2.0 support**, gated in CI ([ADR-0008](docs/adr/0008-multi-runtime-support.md), [docs/runtimes.md](docs/runtimes.md)). `Buffer.byteLength` → `TextEncoder`; direct `process.env` reads → a guarded `readEnv()` that treats a denied Deno `--allow-env` as absence rather than failure.
- **`FW_DEPRECATION_WARNINGS=1`** — opt-in, one notice per process when the `client.flags` alias is used. Silent by default: a per-call warning at request volume is how deprecation notices get suppressed wholesale.
- **`scripts/smoke-runtimes.mjs`** — one cross-runtime smoke, run unchanged on Node, Bun, and Deno; wired into `npm run verify`.
- **New guard tests:** `runtime-portability.test.ts` (bans `Buffer.`, bare `process.env`, and `node:` imports in `src/`), and a check that `SDK_VERSION` matches `package.json#version` — those two had silently drifted apart in v2 (`0.1.0` vs `2.0.0`).

#### Changed

- **`DEFAULT_ALLOWED_HOSTS` contents changed** while the export name stayed. It now lists `app-server.fireweave.ai`, `staging-app-server.fireweave.ai`, and loopback — not vendor hosts. Code doing `allowedHosts: [...DEFAULT_ALLOWED_HOSTS, …]` keeps compiling and silently stops permitting the old endpoints. Intended; verify against your deployment.
- `capabilities.get().static.sdkVersion` now reports the real package version.
- `features.posthogAdapter` → `features.remoteAdapter`.
- The vendor-leak guard is now absolute: `posthog` must appear **nowhere** in the published build, including comments. v2 allowed one carve-out for the adapter itself.
- Node's fault-conformance suite runs through `FireweaveRemoteAdapter` against `POST /v1/flags/evaluate` instead of the vendor routes. All 9 fixtures pass unchanged; the other three languages still drive the vendor routes. The test server gained a Fireweave-shaped `quota_limited` response for the `evaluate` scope (additive; vendor routes untouched).
- **`spec/`** enums widened, never narrowed: `controlPoints`/`remoteAdapter` added to capability features, `fireweave` added to `backendsPhaseOne`. `posthog` remains a valid value everywhere because Python and Go still report it.

#### Docs

README rewritten around the release-engineering surface with OpenFeature as one section rather than the premise. New `docs/runtimes.md`, ADRs 0006–0008. ADR-0002 marked partially superseded (Node only). `docs/posthog.md` rescoped to Python/Go and its Node section replaced with a removal notice. `docs/privacy.md` corrected — it cited line numbers in the deleted adapter, and claimed Node's telemetry allowlist was opt-in when it has been on by default since M-3.

---

### Initial pre-release state

### Added

- **Canonical spec (`spec/`, v0.1.0)** — JSON Schemas (draft 2020-12) for evaluation context, decision, release context, signal, capabilities, and the 15-kind error taxonomy; OpenFeature spec compliance floor v0.8.0.
- **Conformance contracts (`contracts/`)** — 63 cross-language fixtures across evaluation, context, lifecycle, faults, security, and extensions suites; canonical error taxonomy (`errors.md`/`errors.json`); harness contract with normalization and CI-gating rules; ratified context bounds (128 attributes / 256 B keys / 4 KiB values / depth 6 / 64 KiB serialized).
- **Node SDK (`sdks/node`, `@fireweaveai/sdk`, unpublished)** — OpenFeature server provider (`@openfeature/server-sdk` 1.22.0), `FireweaveRuntime`/`FireweaveClient`, `InMemoryAdapter`, PostHog adapter over `posthog-node` 5.46.1 behind the `./posthog` subpath. 67 unit + 15 integration tests; conformance 61/63 (2 documented numeric skips: single `number` resolver).
- **Python SDK (`sdks/python`, `fireweave`, unpublished)** — zero-dependency core, `fireweave[posthog]` (posthog 7.31.0) and `fireweave[openfeature]` (openfeature-sdk >=0.10,<0.11) extras, sync runtime + `fireweave.aio.AsyncFireweaveClient`. 196 tests; conformance 63/63.
- **Go SDK (`sdks/go`, module `github.com/FireWeave-HQ/fireweave-sdk/sdks/go`)** — `fireweave`, `openfeature` (go-sdk v1.17.2), `adapters/inmemory`, `adapters/posthog` (posthog-go v1.22.0) packages; race-tested. 64 tests + 80 subtests; conformance 63/63.
- **Java SDK (`sdks/java`, `ai.fireweave:*`, unpublished)** — four Maven modules (`fireweave-sdk`, `fireweave-openfeature` on `dev.openfeature:sdk` 1.15.1, `fireweave-adapter-posthog`, `fireweave-testing`), Java 11+. 71 tests; conformance 62/63 (1 documented skip: 32-bit integer resolver range).
- **Fireweave extension APIs** in all four languages: `releases.setContext/start/complete/fail`, `exposures.record/flush`, `signals.recordHealth/recordError/recordMetric/recordOutcome`, `capabilities.get`, and a phase-one `guardrails` stub that degrades with `UnsupportedCapability`.
- **Test server (`test-server/`)** — deterministic, zero-dependency Node stub of the PostHog server protocol (`/flags?v=2`, definitions poll, `/batch/`) with scriptable fault modes.
- **Examples (`examples/`)** — runnable Node, Python, Go, and Java walkthroughs, offline by default.
- **Documentation** — architecture + ADRs 0001–0004, user docs under `docs/`, community files.


### Java SDK `ai.fireweave:*` — parity with Node/Python surfaces (Aug 2026)

Additive (modules remain `0.1.0-SNAPSHOT`). PostHog injection seam retained. Not published to Maven Central until the `ai.fireweave` namespace is verified.

#### Added

- **`client.controlPoints()`** — documented evaluation namespace; `client.flags()` is the same object (ADR-0007). Capabilities advertise `controlPoints` and `remoteAdapter` beside retained `flags` / `posthogAdapter`.
- **`runtime.registerTarget()` / `client.registerTarget()` / `FireweaveRemoteAdapter.registerTarget()`** — `POST /v1/targets/register` with one retry on retryable failures; returns `{ok: false}` rather than throwing.
- **`FireweaveLocalAdapter` + `FireweaveLocalProvider`** — DEV-branch substrate with `FLAG_NOT_FOUND` → `DEFAULT` rewrite on the OpenFeature path; `getCaptures()` / `resetCaptures()`.
- Typed helpers `getIntegerValue` / `getDoubleValue` / `getObjectValue`.
- Remote evaluate now sends `groupProperties` when present.
- Maven Central publication metadata (sources/javadoc JARs, Central Publisher Portal plugin, tag-triggered `publish-java.yml`). First upload remains blocked on namespace verification and CI secrets.

#### Tests

- Control-point alias identity, local adapter/provider, target registration (success, empty key, retry, auth, lifecycle), remote `groupProperties`.


### Python SDK `fireweave` — parity with Node surfaces (Aug 2026)

Additive (package remains `0.1.0`). PostHog escape hatch retained.

#### Added

- **`runtime.register_target()` / `FireweaveRemoteAdapter.register_target()`** — `POST /v1/targets/register` with one retry on retryable failures; returns `{ok: false}` rather than raising.
- **`client.control_points`** — documented evaluation namespace; `client.flags` is the same object (ADR-0007). Capabilities advertise `controlPoints` and `remoteAdapter` beside retained `flags` / `posthogAdapter`.
- **`FireweaveLocalAdapter` + `make_fireweave_local_provider()`** — DEV-branch substrate with `FLAG_NOT_FOUND` → `DEFAULT` rewrite; `get_fw_local_captures` / `reset_fw_local_captures`.
- Conformance runner excludes `contracts/web/` (web-only surface).

### Known limitations

- Java's PostHog adapter cannot be constructed from config alone (`UnsupportedCapability`) until PostHog publishes a Java server SDK with local evaluation; use the `PostHogClientApi` injection seam.
- Guardrails are a typed stub in every language (phase one).
- Package names and the MIT license await company ratification; publication is gated.

[Unreleased]: https://github.com/FireWeave-HQ/fireweave-sdk/compare/master...HEAD
