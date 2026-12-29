<a href="https://app.fireweave.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png">
    <img alt="Fireweave — agents write the code. We watch every rollout, under control." src="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png" width="100%">
  </picture>
</a>

<p align="center">
  <a href="https://www.npmjs.com/package/@fireweaveai/server-sdk"><img alt="node" src="https://img.shields.io/npm/v/@fireweaveai/server-sdk?label=node&logo=nodedotjs&style=flat&labelColor=0E0E10&color=ED5502&logoColor=white"></a>
</p>

**Fireweave is the AI release engineer for teams shipping with coding agents.** Every change rolls out behind a control point, one step at a time, with guardrails watching real users — and if something breaks, Fireweave pauses or rolls it back before most users ever see it. It's the only way to ship as fast as your agents write code, without the fear of breaking production.

## Quick start · Node.js · Bun · Deno

```bash
npm install @fireweaveai/server-sdk
# bun add @fireweaveai/server-sdk  ·  deno add npm:@fireweaveai/server-sdk
```

```ts
import { initFireweave } from '@fireweaveai/server-sdk';

const fireweave = await initFireweave({
  mode: 'remote',
  apiUrl: process.env.FW_API_URL!,
  apiKey: process.env.FW_PROJECT_API_KEY!,
});

// Once per user: the facts your targeting rules match on.
await fireweave.registerTarget('user_42', { kind: 'user', properties: { plan: 'pro' } });

// Per request: evaluate a control point.
const enabled = await fireweave.controlPoints.getBooleanValue('new-checkout', false, {
  targetingKey: 'user_42',
});
console.log('new-checkout:', enabled);

await fireweave.shutdown();
```

## Read from memory

By default each read is one call to FireWeave. With these options reads use results from memory, and a change still arrives in about 1 second. We recommend them for a server. They need a version after 3.1.

```ts
import { initFireweave } from '@fireweaveai/server-sdk';

const fireweave = await initFireweave({
  mode: 'remote',
  apiUrl: process.env.FW_API_URL!,
  apiKey: process.env.FW_PROJECT_API_KEY!,
  refreshIntervalMs: 30_000, // reads use a result from memory for 30 seconds
  stream: true, // and ask again about 1 second after a change
  cache: { maxAgeForMs: { 'new-checkout': 3_600_000 } }, // after 1 hour without FireWeave: the default
});
```

For a page that reads many control points, get all of them with one call:

```ts
const cp = await fireweave.controlPoints.forTarget({ targetingKey: 'user_42' });

const checkout = cp.getBooleanValue('new-checkout', false); // no call, no await
const maxItems = cp.getNumberValue('max-items', 20);
```

| Option | What it does | Default | Limits |
| --- | --- | --- | --- |
| `refreshIntervalMs` | How long a read uses a result from memory, in milliseconds. A change arrives at the first read after that time | `0`: one call for each read. 30 seconds with `stream` | 30 seconds to 24 hours, or `0` |
| `stream` | One connection to fw-server that announces each change; the next read asks again | `false` | |
| `cache.maxAgeMs` | How long a result is used after a failed call | 24 hours, or two refresh intervals if that is more | 1 minute to 30 days, and more than the refresh interval |
| `cache.maxAgeForMs` | The same for one control point | none | 1 minute to 30 days |
| `cache.maxEntries` | How many results stay in memory: one for each user (with the attributes) and control point | 10,000: about 50 users with 200 control points | 1 or more |
| `cache.maxBytes` | The size of these results, in bytes | 10,000,000 | 1 or more |
| `cache.disabled` | Keep no results. Each read is a call, and after a failed call it gives your default. Not with `refreshIntervalMs` or `stream` | `false` | |

A value outside its limits is a `Configuration` error at start.

When a call fails, reads give the last known result with the reason `STALE`. This needs no option. `start()` of `@fireweaveai/server-sdk/start` takes the same options, and `fw.controlPoints` has `forTarget` too. More about sizes, serverless functions and time limits: [Results in memory](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/remote.md#results-in-memory).

## Learn more

[Concepts](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/concepts.md) · [Identity](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/identity.md) · [Testing](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/testing.md) · [Troubleshooting](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/troubleshooting.md) · [Module formats (CommonJS)](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/module-formats.md) · [All SDKs](https://github.com/FireWeave-HQ/fireweave-sdk#quick-start)

## License

[MIT](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/LICENSE)
