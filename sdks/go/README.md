<a href="https://app.fireweave.ai">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png">
    <img alt="Fireweave — agents write the code. We watch every rollout, under control." src="https://raw.githubusercontent.com/FireWeave-HQ/fireweave-sdk/main/.github/assets/banner-light.png" width="100%">
  </picture>
</a>

<p align="center">
  <a href="https://pkg.go.dev/github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3"><img alt="go" src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fproxy.golang.org%2Fgithub.com%2F%21fire%21weave-%21h%21q%2Ffireweave-sdk%2Fsdks%2Fgo%2Fv3%2F%40latest&query=%24.Version&label=go&logo=go&style=flat&labelColor=0E0E10&color=ED5502&logoColor=white"></a>
</p>

**Fireweave is the AI release engineer for teams shipping with coding agents.** Every change rolls out behind a control point, one step at a time, with guardrails watching real users — and if something breaks, Fireweave pauses or rolls it back before most users ever see it. It's the only way to ship as fast as your agents write code, without the fear of breaking production.

## Quick start · Go

```bash
go get github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3
```

```go
package main

import (
	"context"
	"fmt"
	"log"
	"os"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/fireweave"
)

func main() {
	client, err := fireweave.Init(fireweave.Options{
		Mode:   fireweave.ModeRemote,
		APIURL: os.Getenv("FW_API_URL"),
		APIKey: os.Getenv("FW_PROJECT_API_KEY"),
	})
	if err != nil {
		log.Fatal(err)
	}
	defer client.Runtime().Shutdown(context.Background())

	// Once per login: the durable facts your targeting rules match on.
	client.RegisterTarget("user_42", &fireweave.RegisterTargetOptions{
		Kind:       fireweave.TargetKindUser,
		Properties: map[string]any{"plan": "pro"},
	})

	// Per request: evaluate a control point.
	user := fireweave.NewEvaluationContext("user_42", nil)
	enabled := client.ControlPoints().GetBooleanValue("new-checkout", false, &user)
	fmt.Println("new-checkout:", enabled)
}
```

## Read from memory

By default each read is one call to FireWeave. With these options reads use results from memory, and a change still arrives in about 1 second. We recommend them for a server. They need a version after 3.1.

```go
refresh := 30 * time.Second // reads use a result from memory for 30 seconds
client, err := fireweave.Init(fireweave.Options{
	Mode:            fireweave.ModeRemote,
	APIURL:          os.Getenv("FW_API_URL"),
	APIKey:          os.Getenv("FW_PROJECT_API_KEY"),
	RefreshInterval: &refresh,
	Stream:          true, // and ask again about 1 second after a change
	Cache: fireweave.CacheOptions{
		// After 1 hour without FireWeave: the default.
		MaxAgeFor: map[string]time.Duration{"new-checkout": time.Hour},
	},
})
```

For a page that reads many control points, get all of them with one call:

```go
user := fireweave.NewEvaluationContext("user_42", nil)
cp := client.ControlPoints().ForTarget(r.Context(), &user) // r is the *http.Request

checkout := cp.GetBooleanValue("new-checkout", false) // no call
maxItems := cp.GetNumberValue("max-items", 20)
```

| Option | What it does | Default | Limits |
| --- | --- | --- | --- |
| `RefreshInterval` | How long a read uses a result from memory, a `*time.Duration`. A change arrives at the first read after that time | `nil`: one call for each read. 30 seconds with `Stream` | 30 seconds to 24 hours, or 0 |
| `Stream` | One connection to fw-server that announces each change; the next read asks again | `false` | |
| `Cache.MaxAge` | How long a result is used after a failed call | 24 hours, or two refresh intervals if that is more | 1 minute to 30 days, and more than the refresh interval |
| `Cache.MaxAgeFor` | The same for one control point | none | 1 minute to 30 days |
| `Cache.MaxEntries` | How many results stay in memory: one for each user (with the attributes) and control point | 10,000: about 50 users with 200 control points | 1 or more |
| `Cache.MaxBytes` | The size of these results, in bytes | 10,000,000 | 1 or more |
| `Cache.Disabled` | Keep no results. Each read is a call, and after a failed call it gives your default. Not with `RefreshInterval` or `Stream` | `false` | |

In `CacheOptions` a zero field means its default. A value outside its limits is a `Configuration` error of `Init`. If the context of `ForTarget` ends before the answer, the reads give the last known results or your defaults.

When a call fails, reads give the last known result with the reason `STALE`. This needs no option. `fw.Options` has the same fields, and `fw.ControlPoints()` has `ForTarget` too. More about sizes, serverless functions and time limits: [Results in memory](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/remote.md#results-in-memory).

## Learn more

[Concepts](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/concepts.md) · [Identity](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/identity.md) · [Testing](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/testing.md) · [Troubleshooting](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/docs/troubleshooting.md) · [All SDKs](https://github.com/FireWeave-HQ/fireweave-sdk#quick-start)

## License

[MIT](https://github.com/FireWeave-HQ/fireweave-sdk/blob/main/LICENSE)
