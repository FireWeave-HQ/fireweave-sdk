<a href="https://app.fireweave.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png">
    <img alt="Fireweave — agents write the code. We watch every rollout, under control." src="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png" width="100%">
  </picture>
</a>

<p align="center">
  <a href="https://pypi.org/project/fireweave/"><img alt="python" src="https://img.shields.io/pypi/v/fireweave?label=python&logo=python&style=flat&labelColor=0E0E10&color=ED5502&logoColor=white"></a>
</p>

**Fireweave is the AI release engineer for teams shipping with coding agents.** Every change rolls out behind a control point, one step at a time, with guardrails watching real users — and if something breaks, Fireweave pauses or rolls it back before most users ever see it. It's the only way to ship as fast as your agents write code, without the fear of breaking production.

## Quick start · Python

```bash
pip install fireweave
```

```python
import os

from fireweave import EvaluationContext, RegisterTargetOptions, init_fireweave

client = init_fireweave(
    mode="remote",
    api_url=os.environ["FW_API_URL"],
    api_key=os.environ["FW_PROJECT_API_KEY"],
)

# Once per sign-in: the durable facts your targeting rules match on.
client.register_target(
    "user_42", RegisterTargetOptions(kind="user", properties={"plan": "pro"})
)

# Per request.
enabled = client.control_points.get_boolean_value(
    "new-checkout", False, EvaluationContext("user_42")
)
print("new-checkout:", enabled)

client.shutdown()
```

## Read from memory

By default each read is one call to FireWeave. With these options reads use results from memory, and a change still arrives in about 1 second. We recommend them for a server. They need a version after 3.1.

```python
import os
from datetime import timedelta

from fireweave import CacheOptions, EvaluationContext, init_fireweave

client = init_fireweave(
    mode="remote",
    api_url=os.environ["FW_API_URL"],
    api_key=os.environ["FW_PROJECT_API_KEY"],
    refresh_interval=timedelta(seconds=30),  # reads use a result from memory for 30 seconds
    stream=True,  # and ask again about 1 second after a change
    cache=CacheOptions(max_age_for={"new-checkout": timedelta(hours=1)}),  # after 1 hour without FireWeave: the default
)
```

For a page that reads many control points, get all of them with one call:

```python
cp = client.control_points.for_target(EvaluationContext("user_42"))

checkout = cp.get_boolean_value("new-checkout", False)  # no call
max_items = cp.get_number_value("max-items", 20)
```

| Option | What it does | Default | Limits |
| --- | --- | --- | --- |
| `refresh_interval` | How long a read uses a result from memory, a `timedelta`. A change arrives at the first read after that time | 0: one call for each read. 30 seconds with `stream` | 30 seconds to 24 hours, or 0 |
| `stream` | One connection to fw-server that announces each change; the next read asks again | `False` | |
| `cache.max_age` | How long a result is used after a failed call | 24 hours, or two refresh intervals if that is more | 1 minute to 30 days, and more than the refresh interval |
| `cache.max_age_for` | The same for one control point | none | 1 minute to 30 days |
| `cache.max_entries` | How many results stay in memory: one for each user (with the attributes) and control point | 10,000: about 50 users with 200 control points | 1 or more |
| `cache.max_bytes` | The size of these results, in bytes | 10,000,000 | 1 or more |
| `cache.disabled` | Keep no results. Each read is a call, and after a failed call it gives your default. Not with `refresh_interval` or `stream` | `False` | |

A value outside its limits raises `ConfigurationError` at start. After a fork each child process has its own empty memory and opens its own stream at its first read.

When a call fails, reads give the last known result with the reason `STALE`. This needs no option. `start()` of `fireweave.start` takes the same options, and `fw.control_points` has `for_target` too. More about sizes, serverless functions and time limits: [Results in memory](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/remote.md#results-in-memory).

## Learn more

[Concepts](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/concepts.md) · [Identity](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/identity.md) · [Testing](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/testing.md) · [Troubleshooting](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/troubleshooting.md) · [All SDKs](https://github.com/FireWeave-HQ/fireweave-sdk#quick-start)

## License

[MIT](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/LICENSE)
