<a href="https://app.fireweave.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png">
    <img alt="Fireweave — agents write the code. We watch every rollout, under control." src="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png" width="100%">
  </picture>
</a>

<p align="center">
  <a href="https://github.com/FireWeave-HQ/fireweave-sdk/tree/main/sdks/dart"><img alt="dart" src="https://img.shields.io/badge/dart-from%20source-ED5502?logo=dart&style=flat&labelColor=0E0E10&logoColor=white"></a>
</p>

**Fireweave is the AI release engineer for teams shipping with coding agents.** Every change rolls out behind a control point, one step at a time, with guardrails watching real users — and if something breaks, Fireweave pauses or rolls it back before most users ever see it. It's the only way to ship as fast as your agents write code, without the fear of breaking production.

## Quick start · Dart · Flutter

```yaml
# Not on pub.dev yet: clone next to your app and depend on it by path
dependencies:
  fireweave:
    path: ../fireweave-sdk/sdks/dart
```

```dart
import 'package:fireweave/fireweave.dart';

final fw = await initFireweave(InitFireweaveOptions.remote(
  apiKey: 'project-api-key_...',
  apiUrl: 'https://app-server.fireweave.ai',
  context: EvaluationContext(targetingKey: deviceId), // prefetch under a stable key
));

// Once per login: register the target, then prefetch its decisions.
await fw.identify('user_42',
    options: const RegisterTargetOptions(properties: {'plan': 'pro'}));

// Inside build(): synchronous, never throws.
final enabled = fw.controlPoints.getBooleanValue('new-checkout', false);

await fw.shutdown();
```

## Flutter apps

The start profile (`package:fireweave/client.dart`) does the setup in one call. These options are off by default; without them the app loads its control points at the start, `fw.identify` and `fw.reset` only.

```dart
import 'package:fireweave/client.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await Fireweave.start(
    controlPoints: controlPoints,
    stream: true, // a change arrives in seconds, while a person sees the app
    cache: const FireweaveCacheOptions(maxAge: Duration(hours: 24)),
    resultStore: PreferencesResultStore(), // a start without a network has the last results
  );

  // The package does not depend on Flutter, so the app tells it two things.
  AppLifecycleListener(
    onShow: () => fw.setForeground(true),
    onHide: () => fw.setForeground(false),
  );
  Connectivity().onConnectivityChanged.listen((_) => fw.networkAvailable()); // connectivity_plus

  runApp(const App());
}

class PreferencesResultStore implements ResultStore {
  final _preferences = SharedPreferencesAsync(); // shared_preferences

  @override
  Future<String?> read() => _preferences.getString('fireweave.results');
  @override
  Future<void> write(String results) => _preferences.setString('fireweave.results', results);
  @override
  Future<void> delete() => _preferences.remove('fireweave.results');
}
```

| Option or function | What it does |
| --- | --- |
| `refreshInterval` | Loads all control points again at this interval. Default: no timer in an app, 30 seconds on a server (`package:fireweave/server.dart`). `Duration.zero`: no timer |
| `stream` | Keeps one connection to fw-server that announces each change, and loads the changed control points. It also sets `refreshInterval` to 5 minutes in an app, if you do not, for a message that got lost. If fw-server has no stream, there is one log line and everything else works. An own `transport` must also implement `StreamTransport` |
| `cache.maxAge` | When a load fails, reads give the last known results with the reason `STALE` for this time: 1 minute to 30 days, and more than `refreshInterval`. Default 24 hours. `cache.maxAgeFor` sets it for one control point |
| `cache.maxBytes` | The largest text for the `resultStore`. Default 1 MB in an app, 10 MB on a server |
| `cache.disabled` | After a failed load reads give your default, not the last known results, and no results are stored in the `resultStore`. Default `false` |
| `resultStore` | Keeps the last results on the device. The text has the keys and the results of the control points, and a hash of the FireWeave key, the endpoint, the environment and the user. `fw.reset()` and another user delete it |
| `fw.onChange` | A `Stream<Set<String>>`: the keys of the control points with a different value after a load |
| `fw.setForeground(bool)` | While nobody sees the app, it loads nothing by itself and closes the stream. When it comes back, it loads if the interval is over, and with `stream` always |
| `fw.networkAvailable()` | Loads at once if the last load failed. It needs no option |

```dart
// The first load is not a change.
final changes = fw.onChange.listen((keys) {
  if (keys.contains('new-checkout')) setState(() {});
});
// in dispose(): changes.cancel();
```

Results belong to one user. While the load of `fw.identify` or `fw.reset` runs, reads still give the results of the user before. When it fails (no network), reads give the last known results of the new user if there are some, else the default. They never give those of the user before.

Call `fw.reset()` while FireWeave runs: before `Fireweave.start` and after `fw.shutdown()` it does nothing, and the text in the `resultStore` stays. No other user gets it.

## Learn more

[Concepts](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/concepts.md) · [Identity](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/identity.md) · [Testing](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/testing.md) · [Troubleshooting](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/troubleshooting.md) · [All SDKs](https://github.com/FireWeave-HQ/fireweave-sdk#quick-start)

## License

[MIT](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/LICENSE)
