<a href="https://app.fireweave.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png">
    <img alt="Fireweave — agents write the code. We watch every rollout, under control." src="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png" width="100%">
  </picture>
</a>

<p align="center">
  <a href="https://central.sonatype.com/artifact/ai.fireweave/fireweave-sdk"><img alt="java" src="https://img.shields.io/maven-metadata/v?metadataUrl=https%3A%2F%2Frepo1.maven.org%2Fmaven2%2Fai%2Ffireweave%2Ffireweave-sdk%2Fmaven-metadata.xml&label=java&logo=openjdk&style=flat&labelColor=0E0E10&color=ED5502&logoColor=white"></a>
</p>

**Fireweave is the AI release engineer for teams shipping with coding agents.** Every change rolls out behind a control point, one step at a time, with guardrails watching real users — and if something breaks, Fireweave pauses or rolls it back before most users ever see it. It's the only way to ship as fast as your agents write code, without the fear of breaking production.

## Quick start · Java

```xml
<dependency>
  <groupId>ai.fireweave</groupId>
  <artifactId>fireweave-sdk</artifactId>
  <version>3.0.0</version>
</dependency>
```

```java
import ai.fireweave.sdk.application.Fireweave;
import ai.fireweave.sdk.application.FireweaveClient;
import ai.fireweave.sdk.application.InitOptions;
import ai.fireweave.sdk.application.RegisterTargetOptions;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.domain.TargetKind;

public class Quickstart {
    public static void main(String[] args) {
        // remote(apiKey, apiUrl): the SDK never reads env vars itself
        InitOptions options = InitOptions.remote(
                System.getenv("FW_PROJECT_API_KEY"), System.getenv("FW_API_URL"));

        try (FireweaveClient client = Fireweave.init(options)) {
            client.registerTarget("user_42", RegisterTargetOptions.builder()
                    .kind(TargetKind.USER)
                    .property("plan", JsonValue.of("pro"))
                    .build());

            boolean enabled = client.controlPoints().getBooleanValue("new-checkout", false,
                    EvaluationContext.builder().targetingKey("user_42").build());
            System.out.println("new-checkout = " + enabled);
        }
    }
}
```

## Read from memory

By default each read is one call to FireWeave. With these options reads use results from memory, and a change still arrives in about 1 second. We recommend them for a server. They need a version after 3.1.

```java
InitOptions options = InitOptions.builder(Mode.REMOTE)
        .apiKey(System.getenv("FW_PROJECT_API_KEY"))
        .apiUrl(System.getenv("FW_API_URL"))
        .refreshInterval(Duration.ofSeconds(30)) // reads use a result from memory for 30 seconds
        .stream(true)                            // and ask again about 1 second after a change
        .cache(CacheOptions.builder()
                // After 1 hour without FireWeave: the default.
                .maxAgeFor(Map.of("new-checkout", Duration.ofHours(1)))
                .build())
        .build();
FireweaveClient client = Fireweave.init(options);
```

For a page that reads many control points, get all of them with one call:

```java
TargetControlPoints cp = client.controlPoints()
        .forTarget(EvaluationContext.builder().targetingKey("user_42").build());

boolean checkout = cp.getBooleanValue("new-checkout", false); // no call
double maxItems = cp.getNumberValue("max-items", 20);
```

| Option | What it does | Default | Limits |
| --- | --- | --- | --- |
| `refreshInterval` | How long a read uses a result from memory, a `Duration`. A change arrives at the first read after that time | zero: one call for each read. 30 seconds with `stream` | 30 seconds to 24 hours, or zero |
| `stream` | One connection to fw-server that announces each change; the next read asks again | `false` | |
| `cache.maxAge` | How long a result is used after a failed call | 24 hours, or two refresh intervals if that is more | 1 minute to 30 days, and more than the refresh interval |
| `cache.maxAgeFor` | The same for one control point | none | 1 minute to 30 days |
| `cache.maxEntries` | How many results stay in memory: one for each user (with the attributes) and control point | 10,000: about 50 users with 200 control points | 1 or more |
| `cache.maxBytes` | The size of these results, in bytes | 10,000,000 | 1 or more |
| `cache.disabled` | Keep no results. Each read is a call, and after a failed call it gives your default. Not with `refreshInterval` or `stream` | `false` | |

`CacheOptions`, `InitOptions` and `TargetControlPoints` are in `ai.fireweave.sdk.application`, `Mode` in `ai.fireweave.sdk.domain`. A value outside its limits is a `Configuration` error at start. An open stream does not keep the JVM alive.

In an application server, the first use of the SDK can start a timer thread of the JDK (`CompletableFutureDelayScheduler`). After a redeploy it keeps the class loader of the app that started it, until the JVM ends. There is one for each JVM, so this does not grow.

When a call fails, reads give the last known result with the reason `STALE`. This needs no option. `StartOptions.builder()` for `Fw.start` takes the same options, and `Fw.controlPoints()` has `forTarget` too. More about sizes, serverless functions and time limits: [Results in memory](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/remote.md#results-in-memory).

## Learn more

[Concepts](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/concepts.md) · [Identity](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/identity.md) · [Testing](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/testing.md) · [Troubleshooting](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/troubleshooting.md) · [All SDKs](https://github.com/FireWeave-HQ/fireweave-sdk#quick-start)

## License

[MIT](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/LICENSE)
