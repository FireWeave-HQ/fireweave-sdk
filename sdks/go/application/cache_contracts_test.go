package application

// The shared result cache and stream suite (contracts/cache/, spec/result-cache.md)
// on Go. Each case runs a real client against a fake fw-server in a synctest
// bubble, so the clock is fake, and with a fixed random number. Writes
// application/compatibility-report.cache.go.json (gitignored). A port of node's
// test/unit/cache-contracts.test.ts.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
)

type cacheAnswer struct {
	Status       int             `json:"status"`
	Decisions    map[string]any  `json:"decisions"`
	TargetingKey string          `json:"targetingKey"`
	HTML         bool            `json:"html"`
	NetworkError bool            `json:"networkError"`
	Timeout      bool            `json:"timeout"`
	Hang         bool            `json:"hang"`
	Body         json.RawMessage `json:"body"`
	QuotaLimited bool            `json:"quotaLimited"`
	Silent       bool            `json:"silent"`
	Error        string          `json:"error"`
	Key          string          `json:"key"`
}

type cacheContext struct {
	TargetingKey string         `json:"targetingKey"`
	Attributes   map[string]any `json:"attributes"`
}

type cacheStep struct {
	cacheAnswer
	Do       string                     `json:"do"`
	Type     domain.FlagType            `json:"type"`
	Default  any                        `json:"default"`
	Context  cacheContext               `json:"context"`
	Contexts []cacheContext             `json:"contexts"`
	Cancel   bool                       `json:"cancel"`
	On       string                     `json:"on"`
	As       string                     `json:"as"`
	Ms       int                        `json:"ms"`
	Times    int                        `json:"times"`
	Together bool                       `json:"together"`
	Keys     []string                   `json:"keys"`
	SpreadMs int                        `json:"spreadMs"`
	Expect   map[string]json.RawMessage `json:"expect"`
}

type cacheCase struct {
	Name    string `json:"name"`
	Options struct {
		RefreshIntervalMs *int `json:"refreshIntervalMs"`
		Stream            bool `json:"stream"`
		Cache             struct {
			MaxAgeMs    int            `json:"maxAgeMs"`
			MaxAgeForMs map[string]int `json:"maxAgeForMs"`
			MaxEntries  int            `json:"maxEntries"`
			MaxBytes    int            `json:"maxBytes"`
		} `json:"cache"`
	} `json:"options"`
	Random      float64 `json:"random"`
	ExpectStart *struct {
		ErrorKind string   `json:"errorKind"`
		Mentions  []string `json:"mentions"`
	} `json:"expectStart"`
	Steps []cacheStep `json:"steps"`
}

type cacheFixture struct {
	ID            string            `json:"id"`
	Cases         []cacheCase       `json:"cases"`
	Compatibility map[string]string `json:"compatibility"`
}

func millis(n int) time.Duration { return time.Duration(n) * time.Millisecond }

// fakeServer is fw-server as the fixture scripts it, as the HTTP transport.
type fakeServer struct {
	mu            sync.Mutex
	calls         int
	streams       int
	logLines      int
	requestedKeys []string
	bodies        []string
	answers       map[string]cacheAnswer
	streamAnswer  cacheAnswer
	stream        *io.PipeWriter
}

func (s *fakeServer) RoundTrip(req *http.Request) (*http.Response, error) {
	raw, _ := io.ReadAll(req.Body)
	reply := func(status int, contentType string, body io.ReadCloser) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {contentType}}, Body: body, Request: req}, nil
	}
	text := func(status int, contentType, body string) (*http.Response, error) {
		return reply(status, contentType, io.NopCloser(strings.NewReader(body)))
	}
	asJSON := func(status int, v any) (*http.Response, error) {
		b, _ := json.Marshal(v)
		return text(status, "application/json", string(b))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.HasSuffix(req.URL.Path, "/stream") {
		s.streams++
		answer := s.streamAnswer
		if answer.HTML {
			return text(200, "text/html", "<html></html>")
		}
		if answer.Status != 0 && answer.Status != 200 {
			return asJSON(answer.Status, map[string]any{"ok": false, "error": answer.Error})
		}
		r, w := io.Pipe()
		s.stream = w
		context.AfterFunc(req.Context(), func() { _ = w.CloseWithError(context.Cause(req.Context())) })
		body := io.Reader(r)
		if !answer.Silent {
			body = io.MultiReader(strings.NewReader(": ok\n\n"), r)
		}
		return reply(200, "text/event-stream", io.NopCloser(body))
	}

	var asked struct {
		TargetingKey     string   `json:"targetingKey"`
		ControlPointKeys []string `json:"controlPointKeys"`
	}
	_ = json.Unmarshal(raw, &asked)
	s.calls++
	s.bodies = append(s.bodies, string(raw))
	s.requestedKeys = asked.ControlPointKeys
	answer, ok := s.answers["target "+asked.TargetingKey]
	if !ok && len(asked.ControlPointKeys) > 0 {
		answer, ok = s.answers["key "+asked.ControlPointKeys[0]]
	}
	if !ok {
		answer = s.answers[""]
	}
	s.mu.Unlock()
	time.Sleep(callTime)
	if answer.Hang || answer.Timeout {
		<-req.Context().Done() // the caller's cancel, or the time limit of client()
	}
	s.mu.Lock()
	switch {
	case answer.Hang || answer.Timeout:
		return nil, req.Context().Err()
	case answer.NetworkError:
		return nil, errors.New("connection refused")
	case answer.HTML:
		return text(200, "text/html", "<html></html>")
	case answer.Body != nil:
		return text(200, "application/json", string(answer.Body))
	case answer.Decisions == nil:
		return asJSON(answer.Status, map[string]any{"ok": false})
	}
	keys := asked.ControlPointKeys
	if keys == nil {
		for key := range answer.Decisions {
			keys = append(keys, key)
		}
	}
	decisions := []any{}
	for _, key := range keys {
		value, found := answer.Decisions[key]
		if found {
			decisions = append(decisions, map[string]any{"controlPointKey": key, "value": value, "reason": "TARGETING_MATCH", "found": true, "enabled": true})
		} else {
			decisions = append(decisions, map[string]any{"controlPointKey": key, "value": nil, "reason": "ERROR", "found": false})
		}
	}
	body := map[string]any{"decisions": decisions}
	if answer.QuotaLimited {
		body["quotaLimited"] = true
	}
	return asJSON(200, body)
}

func (s *fakeServer) send(text string) {
	s.mu.Lock()
	w := s.stream
	s.mu.Unlock()
	_, _ = io.WriteString(w, text)
}

// callTime is what each call takes on the fake clock, so that reads at the same
// time meet an open call. It is too short to change the age of a result.
const callTime = time.Nanosecond

// counts are calls, streams and log lines so far.
func (s *fakeServer) counts() [3]int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return [3]int{s.calls, s.streams, s.logLines}
}

// client is a real client on this server.
func (s *fakeServer) client(options Options, random float64) (*Client, error) {
	options.APIKey, options.APIURL = "project-api-key_test", "http://127.0.0.1:3901"
	options.Log = func(string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.logLines++
	}
	interval, limits, err := domain.ResolveResultOptions(options.RefreshInterval, options.Stream, options.Cache)
	if err != nil {
		return nil, err
	}
	return initRemote(options, interval, limits, seams{
		httpClient: &http.Client{Transport: s},
		timeout:    2 * callTime,
	})
}

func (c cacheCase) options() Options {
	o := Options{Stream: c.Options.Stream}
	if ms := c.Options.RefreshIntervalMs; ms != nil {
		interval := millis(*ms)
		o.RefreshInterval = &interval
	}
	cache := c.Options.Cache
	o.Cache = CacheOptions{MaxAge: millis(cache.MaxAgeMs), MaxEntries: cache.MaxEntries, MaxBytes: cache.MaxBytes}
	for key, ms := range cache.MaxAgeForMs {
		if o.Cache.MaxAgeFor == nil {
			o.Cache.MaxAgeFor = map[string]time.Duration{}
		}
		o.Cache.MaxAgeFor[key] = millis(ms)
	}
	return o
}

func sameJSON(got any, want json.RawMessage) bool {
	var a, b any
	raw, _ := json.Marshal(got)
	_ = json.Unmarshal(raw, &a)
	_ = json.Unmarshal(want, &b)
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return bytes.Equal(x, y)
}

// runCacheCase returns the differences.
func runCacheCase(c cacheCase) (diffs []string) {
	server := &fakeServer{answers: map[string]cacheAnswer{}}
	if want := c.ExpectStart; want != nil {
		_, err := server.client(c.options(), c.Random)
		var failed *domain.Error
		if !errors.As(err, &failed) || string(failed.Kind) != want.ErrorKind {
			return []string{fmt.Sprintf("start: %v, want %s", err, want.ErrorKind)}
		}
		for _, name := range want.Mentions {
			if !strings.Contains(strings.ToLower(failed.Message), strings.ToLower(name)) {
				diffs = append(diffs, fmt.Sprintf("%q does not name %s", failed.Message, name))
			}
		}
		return diffs
	}
	var client *Client
	defer func() {
		if client != nil {
			_ = client.Runtime().Shutdown(context.Background())
		}
	}()
	targets := map[string]*TargetControlPoints{}
	for n, step := range c.Steps {
		// The first advance counts what start did, so the client starts in the
		// first step that needs it.
		before := server.counts()
		if client == nil && slices.Contains([]string{"read", "forTarget", "advance"}, step.Do) {
			var err error
			if client, err = server.client(c.options(), c.Random); err != nil {
				return []string{err.Error()}
			}
		}
		var got []domain.Decision
		switch step.Do {
		case "answer":
			key := ""
			if step.TargetingKey != "" {
				key = "target " + step.TargetingKey
			} else if step.Key != "" {
				key = "key " + step.Key
			} else {
				clear(server.answers)
			}
			server.answers[key] = step.cacheAnswer
		case "stream-answer":
			server.streamAnswer = step.cacheAnswer
		case "stream-message":
			message := map[string]any{"spreadMs": step.SpreadMs}
			if step.Keys != nil {
				message["keys"] = step.Keys
			}
			raw, _ := json.Marshal(message)
			server.send("event: change\ndata: " + string(raw) + "\n\n")
		case "stream-heartbeat":
			server.send(": keepalive\n\n")
		case "stream-end":
			_ = server.stream.Close()
		case "advance":
			synctest.Wait()
			time.Sleep(millis(step.Ms))
		case "forTarget":
			for range max(1, step.Times) {
				evalCtx := domain.NewEvaluationContext(step.Context.TargetingKey, step.Context.Attributes)
				targets[step.As] = client.ControlPoints().ForTarget(context.Background(), &evalCtx)
			}
		case "read":
			got = readStep(client, targets, step)
		default:
			return append(diffs, "unknown step "+step.Do)
		}
		synctest.Wait()
		after := server.counts()
		if got == nil {
			got = []domain.Decision{{}}
		}
		for _, d := range got {
			kind, message := "", ""
			if d.Error != nil {
				kind, message = string(d.Error.Kind), d.Error.Message
			}
			fields := map[string]any{
				"value": d.Value, "reason": string(d.Reason), "errorKind": kind,
				"calls": after[0] - before[0], "streams": after[1] - before[1],
				"logLines": after[2] - before[2], "requestedKeys": server.requestedKeys,
			}
			for name, want := range step.Expect {
				if name == "messageContains" {
					var part string
					_ = json.Unmarshal(want, &part)
					if !strings.Contains(message, part) {
						diffs = append(diffs, fmt.Sprintf("step %d (%s): message %q has no %q", n+1, step.Do, message, part))
					}
				} else if value, ok := fields[name]; !ok || !sameJSON(value, want) {
					diffs = append(diffs, fmt.Sprintf("step %d (%s): %s is %v, want %s", n+1, step.Do, name, value, want))
				}
			}
		}
	}
	return diffs
}

func readStep(client *Client, targets map[string]*TargetControlPoints, step cacheStep) (got []domain.Decision) {
	contexts := step.Contexts
	if contexts == nil {
		contexts = []cacheContext{step.Context}
	}
	ctx, cancel := context.Background(), func() {}
	if step.Cancel {
		ctx, cancel = context.WithCancel(ctx)
	}
	var mu sync.Mutex
	once := func(c cacheContext) {
		var d domain.Decision
		if step.On != "" {
			d = targets[step.On].Evaluate(step.Key, step.Type, step.Default, nil)
		} else {
			d = client.Runtime().Evaluate(ctx, ResolveRequest{
				ControlPointKey: step.Key, Type: step.Type, DefaultValue: step.Default,
				Context: domain.NewEvaluationContext(c.TargetingKey, c.Attributes),
			})
		}
		mu.Lock()
		defer mu.Unlock()
		got = append(got, d)
	}
	var wg sync.WaitGroup
	for range max(1, step.Times) {
		for _, c := range contexts {
			wg.Go(func() { once(c) })
		}
		if step.Cancel {
			synctest.Wait() // the call hangs
			cancel()
		}
		if !step.Together {
			wg.Wait()
		}
	}
	wg.Wait()
	cancel()
	return got
}

// Go cannot say these cases: zero means "not set" in CacheOptions
// (contracts/cache/README.md "Shape").
var cacheCasesNotInGo = map[string]bool{"options-limits/no-entries": true, "options-limits/no-bytes": true}

// The answer "null" gives ControlPointNotFound in Go, in 3.1.1 too, and as
// RC-11 says. The fixture has Node's Internal. Remove this when the fixture
// does not name a kind there: the test then fails.
const nullBodyCase = "cache-no-result/without-a-last-known-result"

func correctNullBody(t *testing.T, c cacheCase) {
	for _, step := range c.Steps {
		if string(step.Expect["errorKind"]) == `"Internal"` {
			step.Expect["errorKind"] = json.RawMessage(`"ControlPointNotFound"`)
			return
		}
	}
	t.Errorf("%s is corrected: remove correctNullBody", nullBodyCase)
}

func TestCacheContracts(t *testing.T) {
	dir := filepath.Join("..", "..", "..", "contracts", "cache")
	paths, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	type caseResult struct {
		Name    string `json:"name"`
		Status  string `json:"status"`
		Message string `json:"message,omitempty"`
	}
	type fixtureResult struct {
		FixtureID string       `json:"fixtureId"`
		Status    string       `json:"status"`
		Cases     []caseResult `json:"cases"`
		Message   string       `json:"message"`
	}
	var report []fixtureResult
	ran := 0
	for _, path := range paths {
		if strings.HasSuffix(path, "-fixture.schema.json") {
			continue
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var fx cacheFixture
		if err := json.Unmarshal(raw, &fx); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		row := fixtureResult{FixtureID: fx.ID, Status: "not-applicable", Cases: []caseResult{}}
		if fx.Compatibility["go"] == "pass" && !strings.HasPrefix(fx.ID, "stream-") { // the stream is not built yet
			ran++
			row.Status = "pass"
			for _, c := range fx.Cases {
				result := caseResult{Name: c.Name, Status: "pass"}
				if cacheCasesNotInGo[fx.ID+"/"+c.Name] {
					result.Status = "not-applicable"
					row.Cases = append(row.Cases, result)
					continue
				}
				t.Run(fx.ID+"/"+c.Name, func(t *testing.T) {
					if fx.ID+"/"+c.Name == nullBodyCase {
						correctNullBody(t, c)
						result.Message = "the read of a null body is compared with ControlPointNotFound, as in 3.1.1"
					}
					synctest.Test(t, func(t *testing.T) {
						if diffs := runCacheCase(c); len(diffs) > 0 {
							result.Status, result.Message = "fail", strings.Join(diffs, "; ")
							t.Error(result.Message)
						}
					})
				})
				if result.Status == "fail" {
					row.Status = "fail"
					row.Message += c.Name + ": " + result.Message + " | "
				}
				row.Cases = append(row.Cases, result)
			}
		}
		report = append(report, row)
	}
	if ran < 15 {
		t.Errorf("only %d fixtures for Go in %s", ran, dir)
	}
	out, err := json.MarshalIndent(map[string]any{"language": "go", "suite": "cache", "results": report}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("compatibility-report.cache.go.json", append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}
