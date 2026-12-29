# Changelog

All notable changes to the `fireweave` Dart package. The repository-wide changelog
(`../../CHANGELOG.md`) carries the cross-language view.

## Unreleased

While the calls to FireWeave succeed, an app that updates from 3.1 and changes no code gets the
same results with the same number of calls; the last point under "Changed" is the one exception.
The options and examples are in the [README](README.md).

Added:

- `stream: true`: one connection to fw-server that announces each change; the app then loads the
  changed control points. Off by default. An own `transport` must also implement `StreamTransport`.
- `refreshInterval` in an app: load all control points again at this interval. Default: no timer,
  as before. On a server it stays as it is, 30 seconds by default.
- `cache` (`FireweaveCacheOptions`): how long last known results are used after a failed call. With
  `disabled: true` a failed call gives your defaults, and nothing goes to the `resultStore`.
- `resultStore` (`ResultStore`): keeps the last results on the device, for a start without a network.
- `fw.onChange`: the keys of the control points whose value changed.
- `fw.setForeground(bool)` and `fw.networkAvailable()`: the app says what only Flutter knows.

Changed:

- After a failed call, reads give the last known results with the reason `STALE` for 24 hours, or for
  `cache.maxAge`; then the default with `ERROR`. Before, they gave them without an end.
- Results belong to one user. When the call for a new user fails, reads give that user's last known
  results, or else the default, and not the results of the user before. An answer for the user before
  that arrives late is dropped.
- An object value gets each first-level field that it does not have from the default of the read.
- `fw.reset()` and `fw.identify()` also load when `fw.client!.identify()` changed the user before.
  Until now they did nothing in this case, and reads gave the results of the other user.

## 3.0.0 to 3.1.1

BREAKING ([ADR-0013](../../docs/adr/0013-control-point-wire.md)): evaluate calls
`POST /v1/control-points/evaluate`; `Decision.controlPointMetadata` replaces `flagMetadata`;
`ErrorKind.controlPointNotFound` replaces `flagNotFound`; metadata keys are
`fireweave.controlPointVersion` and `fireweave.vendorControlPointId`; `client.flags` is removed;
the start profile takes `controlPoints` (`defineControlPoints`, `LocalControlPoint`).

## 2.2.0

Initial package aligned with the other Fireweave SDK manifests. Control-point
evaluation and target registration (spec v0.1.0) — the two v1 capabilities —
with synchronous reads over a prefetched cache
([ADR-0011](../../docs/adr/0011-dart-control-points.md)). One package for Flutter on
Android, iOS, macOS, Windows, Linux, and web, for the Dart VM, and for Dart compiled to
JavaScript or WebAssembly: the HTTP transport is chosen per platform from SDK libraries
(`dart:io`, or the browser's `fetch` via `dart:js_interop`). Zero runtime dependencies;
no `flutter` SDK dependency.
