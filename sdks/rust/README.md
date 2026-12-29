<a href="https://app.fireweave.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png">
    <img alt="Fireweave — agents write the code. We watch every rollout, under control." src="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png" width="100%">
  </picture>
</a>

<p align="center">
  <a href="https://crates.io/crates/fireweave"><img alt="rust" src="https://img.shields.io/crates/v/fireweave?label=rust&logo=rust&style=flat&labelColor=0E0E10&color=ED5502&logoColor=white"></a>
</p>

**Fireweave is the AI release engineer for teams shipping with coding agents.** Every change rolls out behind a control point, one step at a time, with guardrails watching real users — and if something breaks, Fireweave pauses or rolls it back before most users ever see it. It's the only way to ship as fast as your agents write code, without the fear of breaking production.

## Quick start · Rust

```bash
cargo add fireweave
```

```rust
use fireweave::{
    init_fireweave, EvaluationContext, InitOptions, RegisterTargetOptions, TargetKind,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let client = init_fireweave(InitOptions::remote(
        std::env::var("FW_PROJECT_API_KEY")?,
        std::env::var("FW_API_URL")?,
    ))?;

    // Once per login: the facts your targeting rules match on.
    let target = RegisterTargetOptions {
        kind: Some(TargetKind::User),
        properties: Some([("plan".into(), "pro".into())].into_iter().collect()),
        ..Default::default()
    };
    client.register_target("user_42", Some(&target));

    let ctx = EvaluationContext::new().with_targeting_key("user_42");
    let enabled = client
        .control_points
        .get_boolean_value("new-checkout", false, Some(&ctx));
    println!("new-checkout: {enabled}");

    client.shutdown();
    Ok(())
}
```

## Read from memory

By default each read is one call to FireWeave. With these options reads use results from memory, and a change still arrives in about 1 second. We recommend them for a server. They need a version after 3.1.

```rust
use fireweave::{init_fireweave_with, CacheOptions, InitOptions, ResultOptions};
use std::time::Duration;

let client = init_fireweave_with(
    InitOptions::remote(
        std::env::var("FW_PROJECT_API_KEY")?,
        std::env::var("FW_API_URL")?,
    ),
    ResultOptions::default()
        .with_refresh_interval(Duration::from_secs(30)) // reads use a result from memory for 30 seconds
        .with_stream(true) // and ask again about 1 second after a change
        // After 1 hour without FireWeave: the default.
        .with_cache(CacheOptions::default().with_max_age_for("new-checkout", Duration::from_secs(3600))),
)?;
```

For a page that reads many control points, get all of them with one call:

```rust
let user = EvaluationContext::new().with_targeting_key("user_42");
let cp = client.control_points.for_target(&user);

let checkout = cp.get_boolean_value("new-checkout", false); // no call
let max_items = cp.get_number_value("max-items", 20.0);
```

| Option | What it does | Default | Limits |
| --- | --- | --- | --- |
| `with_refresh_interval` | How long a read uses a result from memory, a `Duration`. A change arrives at the first read after that time | zero: one call for each read. 30 seconds with `with_stream` | 30 seconds to 24 hours, or zero |
| `with_stream` | One connection to fw-server that announces each change; the next read asks again | `false` | |
| `with_max_age` | How long a result is used after a failed call | 24 hours, or two refresh intervals if that is more | 1 minute to 30 days, and more than the refresh interval |
| `with_max_age_for` | The same for one control point | none | 1 minute to 30 days |
| `with_max_entries` | How many results stay in memory: one for each user (with the attributes) and control point | 10,000: about 50 users with 200 control points | 1 or more |
| `with_max_bytes` | The size of these results, in bytes | 10,000,000 | 1 or more |
| `with_disabled` | Keep no results. Each read is a call, and after a failed call it gives your default. Not with `with_refresh_interval` or `with_stream` | `false` | |

The first two are functions of `ResultOptions`, the others of `CacheOptions`. A value outside its limits is a `Configuration` error at start. The SDK needs `ureq` 3.5 or later.

When a call fails, reads give the last known result with the reason `STALE`. This needs no option. `start::start_with(StartOptions, ResultOptions)` takes the same options for the start profile, and `start::control_points()` has `for_target` too. More about sizes, serverless functions and time limits: [Results in memory](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/remote.md#results-in-memory).

## Learn more

[Concepts](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/concepts.md) · [Identity](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/identity.md) · [Testing](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/testing.md) · [Troubleshooting](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/troubleshooting.md) · [All SDKs](https://github.com/FireWeave-HQ/fireweave-sdk#quick-start)

## License

[MIT](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/LICENSE)
