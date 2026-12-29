<a href="https://app.fireweave.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png">
    <img alt="Fireweave — agents write the code. We watch every rollout, under control." src="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png" width="100%">
  </picture>
</a>

<p align="center">
  <a href="https://www.npmjs.com/package/@fireweaveai/web-sdk"><img alt="web" src="https://img.shields.io/npm/v/@fireweaveai/web-sdk?label=web&logo=javascript&style=flat&labelColor=0E0E10&color=ED5502&logoColor=white"></a>
</p>

**Fireweave is the AI release engineer for teams shipping with coding agents.** Every change rolls out behind a control point, one step at a time, with guardrails watching real users — and if something breaks, Fireweave pauses or rolls it back before most users ever see it. It's the only way to ship as fast as your agents write code, without the fear of breaking production.

## Quick start · Web (browser)

```bash
npm install @fireweaveai/web-sdk
```

```ts
import { initFireweave } from '@fireweaveai/web-sdk';

const fireweave = await initFireweave({
  mode: 'remote',
  apiUrl: 'https://app-server.fireweave.ai',
  apiKey: 'YOUR_PROJECT_API_KEY',
});

// Register the user, then fetch their decisions.
await fireweave.identify('user_42', { kind: 'user', properties: { plan: 'pro' } });

// Reads are synchronous: safe inside a render path.
const enabled = fireweave.controlPoints.getBooleanValue('new-checkout', false);
console.log('new-checkout:', enabled);

await fireweave.shutdown();
```

## Follow changes and keep results

A page loads its control points at the start, at `identify` and at `reset`. With these options of `start()` it also follows changes. They need a version after 3.1; `initFireweave` does not have them.

```ts
import { fw, start } from '@fireweaveai/web-sdk/start';

start({
  key: 'YOUR_BROWSER_KEY',
  stream: true, // load a control point after it changed
  cache: { maxAgeForMs: { 'new-checkout': 3_600_000 } }, // after 1 hour without FireWeave: the default
});

// The first load is not a change: use `fw.ready` for it.
const unsubscribe = fw.onChange((keys) => {
  if (keys.includes('new-checkout')) render(fw.controlPoints.getBooleanValue('new-checkout', false));
});
```

| Option | What it does | Default | Limits |
| --- | --- | --- | --- |
| `refreshIntervalMs` | Loads all control points again at this interval, while a person can see the page | `0`: no timer. 5 minutes with `stream` | 30 seconds to 24 hours, or `0` |
| `stream` | One connection to fw-server that announces each change, while a person can see the page | `false` | |
| `cache.maxAgeMs` | How long the last known results are used after a failed load | 24 hours, or two refresh intervals if that is more | 1 minute to 30 days, and more than the refresh interval |
| `cache.maxAgeForMs` | The same for one control point | none | 1 minute to 30 days |
| `cache.maxBytes` | The largest record in `localStorage`, in bytes. Larger results stay in memory only | 1,000,000 | 1 or more |
| `cache.disabled` | After a failed load reads give your default, not the last known results, and no results are stored in `localStorage` | `false` | |

A value outside its limits is one log line, and the default applies.

- When a load fails, reads give the last known results with the reason `STALE`. This needs no option.
- With `persistence: 'localStorage'`, the default, the SDK stores the last results, so a page that starts without a network has them. With `persistence: 'memory'` it stores nothing. [What is stored](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/privacy.md#13-what-the-web-start-profile-stores-in-the-browser).
- Results belong to one person. If `fw.identify` or `fw.reset` has no network, reads give the last known results of the new user, or your defaults. They never give the results of the user before.

More: [Results in memory](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/remote.md#results-in-memory).

## Learn more

[Concepts](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/concepts.md) · [Identity](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/identity.md) · [Testing](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/testing.md) · [Troubleshooting](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/troubleshooting.md) · [Module formats (CommonJS)](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/module-formats.md) · [All SDKs](https://github.com/FireWeave-HQ/fireweave-sdk#quick-start)

## License

[MIT](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/LICENSE)
