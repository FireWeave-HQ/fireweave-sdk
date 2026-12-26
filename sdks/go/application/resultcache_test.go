package application

// What contracts/cache/ cannot say in JSON: the values a caller gets, late
// answers, cancelled contexts and many goroutines (node:
// test/unit/result-cache.test.ts).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/internal/answers"
)

// byHand is an asker whose calls the test answers by hand.
type byHand struct{ calls chan *handCall }

type handCall struct {
	keys   []string
	answer chan handAnswer
}

type handAnswer struct {
	said map[string]answers.Answer
	err  *domain.Error
}

func (b byHand) Ask(ctx context.Context, _ answers.Target, keys ...string) (map[string]answers.Answer, bool, *domain.Error) {
	call := &handCall{keys, make(chan handAnswer)}
	b.calls <- call
	select {
	case a := <-call.answer:
		return a.said, false, a.err
	case <-ctx.Done():
		return nil, false, domain.NewError(domain.KindTimeout, "", ctx.Err())
	}
}

func (c *handCall) value(v any) {
	c.answer <- handAnswer{said: map[string]answers.Answer{c.keys[0]: {Found: true, Value: v, Reason: domain.ReasonTargetingMatch}}}
}

func (c *handCall) fail(kind domain.ErrorKind) {
	c.answer <- handAnswer{err: domain.NewError(kind, "", nil)}
}

func testCache(t *testing.T, source asker, refresh time.Duration, cache CacheOptions) *resultCache {
	t.Helper()
	interval, limits, err := resolveResultOptions(&refresh, false, cache)
	if err != nil {
		t.Fatal(err)
	}
	return newResultCache(t.Context(), source, interval, limits)
}

// readLater reads in its own goroutine.
func readLater(ctx context.Context, c *resultCache, target, key string, flagType domain.FlagType) <-chan domain.Decision {
	out := make(chan domain.Decision, 1)
	go func() {
		out <- c.Resolve(ctx, ResolveRequest{ControlPointKey: key, Type: flagType, Context: domain.NewEvaluationContext(target, nil)})
	}()
	return out
}

func wantRead(t *testing.T, got domain.Decision, value any, reason domain.Reason) {
	t.Helper()
	if !reflect.DeepEqual(got.Value, value) || got.Reason != reason {
		t.Fatalf("got %v %s (%v), want %v %s", got.Value, got.Reason, got.Error, value, reason)
	}
}

const (
	text  = domain.FlagTypeString
	match = domain.ReasonTargetingMatch
	stale = domain.ReasonStale
)

var background = context.Background()

func inBubble(t *testing.T, refresh time.Duration, cache CacheOptions, run func(t *testing.T, c *resultCache, calls chan *handCall)) {
	synctest.Test(t, func(t *testing.T) {
		source := byHand{make(chan *handCall, 100)}
		run(t, testCache(t, source, refresh, cache), source.calls)
	})
}

func TestACallerThatChangesItsValueDoesNotChangeTheCache(t *testing.T) {
	inBubble(t, 30*time.Second, CacheOptions{}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		read := readLater(background, c, "u-1", "a", domain.FlagTypeObject)
		(<-calls).value(map[string]any{"theme": "dark"})
		(<-read).Value.(map[string]any)["theme"] = "changed"
		wantRead(t, <-readLater(background, c, "u-1", "a", domain.FlagTypeObject), map[string]any{"theme": "dark"}, match)

		all := make(chan func(ResolveRequest) domain.Decision, 1)
		go func() { all <- c.ResolveAll(background, domain.NewEvaluationContext("u-1", nil)) }()
		(<-calls).answer <- handAnswer{said: map[string]answers.Answer{"a": {Found: true, Value: map[string]any{"theme": "light"}}}}
		target, req := <-all, ResolveRequest{ControlPointKey: "a", Type: domain.FlagTypeObject}
		target(req).Value.(map[string]any)["theme"] = "changed"
		wantRead(t, target(req), map[string]any{"theme": "light"}, match)
	})
}

func TestAnAnswerNeverReplacesTheResultOfALaterCall(t *testing.T) {
	inBubble(t, 0, CacheOptions{}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		first := readLater(background, c, "u-1", "a", text)
		firstCall := <-calls
		second := readLater(background, c, "u-1", "a", text)
		(<-calls).value("new")
		wantRead(t, <-second, "new", match)
		firstCall.value("old")
		wantRead(t, <-first, "old", match)
		third := readLater(background, c, "u-1", "a", text)
		(<-calls).fail(domain.KindNetwork)
		wantRead(t, <-third, "new", stale)
	})
}

func TestALateAnswerForAllDoesNotDeleteTheResultOfALaterCall(t *testing.T) {
	inBubble(t, 0, CacheOptions{}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		done := make(chan struct{})
		go func() { defer close(done); c.ResolveAll(background, domain.NewEvaluationContext("u-1", nil)) }()
		all := <-calls
		read := readLater(background, c, "u-1", "a", text)
		(<-calls).value("new")
		<-read
		all.answer <- handAnswer{} // from before "a" was there
		<-done
		last := readLater(background, c, "u-1", "a", text)
		(<-calls).fail(domain.KindNetwork)
		wantRead(t, <-last, "new", stale)
	})
}

func TestAnAnswerFromBeforeAMessageOrA401IsNoNewResult(t *testing.T) {
	inBubble(t, 30*time.Second, CacheOptions{}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		early := readLater(background, c, "u-1", "a", text)
		earlyCall := <-calls
		c.changes([]string{"a"})
		later := readLater(background, c, "u-1", "a", text)
		laterCall := <-calls // it does not join the call from before the message
		earlyCall.value("old")
		wantRead(t, <-early, "old", match)
		again := readLater(background, c, "u-1", "a", text) // "old" is not a new result: this read joins the later call
		synctest.Wait()
		if len(calls) != 0 {
			t.Fatal("a read at the same time as the later call made its own call")
		}
		laterCall.value("new")
		wantRead(t, <-later, "new", match)
		wantRead(t, <-again, "new", match)

		other := readLater(background, c, "u-1", "b", text)
		otherCall := <-calls
		c.deleteAll()
		otherCall.value("old")
		<-other
		last := readLater(background, c, "u-1", "b", text)
		(<-calls).fail(domain.KindNetwork)
		if d := <-last; d.Error == nil || d.Error.Kind != domain.KindNetwork {
			t.Fatalf("got %+v, want no result from before the 401", d)
		}
	})
}

// RC-16: the call runs on its own. A caller that goes away ends only its wait.
func TestACallerThatGoesAwayEndsOnlyItsOwnWait(t *testing.T) {
	inBubble(t, 30*time.Second, CacheOptions{}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		ctx, cancel := context.WithCancel(background)
		gone := readLater(ctx, c, "u-1", "a", text)
		call := <-calls
		stays := readLater(background, c, "u-1", "a", text)
		synctest.Wait()
		cancel()
		if d := <-gone; d.Error == nil || d.Error.Kind != domain.KindTimeout {
			t.Fatalf("without a last known result: %+v, want Timeout", d)
		}
		if len(calls) != 0 || len(c.ownWaits) != 0 {
			t.Fatal("the second read made a call, or the cancel began a wait")
		}
		call.value("x")
		wantRead(t, <-stays, "x", match)

		// Its answer counts, also when nobody waits for it any more.
		time.Sleep(30 * time.Second)
		ctx, cancel = context.WithCancel(background)
		gone = readLater(ctx, c, "u-1", "a", text)
		call = <-calls
		cancel()
		wantRead(t, <-gone, "x", stale)
		call.value("y")
		synctest.Wait()
		wantRead(t, <-readLater(background, c, "u-1", "a", text), "y", match)

		// A caller that is gone before its read makes no call.
		time.Sleep(30 * time.Second)
		wantRead(t, <-readLater(ctx, c, "u-1", "a", text), "y", stale)
		synctest.Wait()
		if len(calls) != 0 {
			t.Fatal("a call for a caller that is gone")
		}
	})
}

// The read that asks for all goes away: the others still wait for its call,
// and the failure of the call counts (the Go form of cache-cancelled-read).
func TestAnAskerThatGoesAway(t *testing.T) {
	inBubble(t, 30*time.Second, CacheOptions{}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		for _, target := range []string{"u-1", "u-2", "u-3", "u-4"} {
			read := readLater(background, c, target, "a", text)
			(<-calls).value("old")
			<-read
		}
		time.Sleep(30 * time.Second)
		for _, target := range []string{"u-1", "u-2"} {
			read := readLater(background, c, target, "a", text)
			(<-calls).fail(domain.KindBackendUnavailable)
			<-read
		}
		time.Sleep(30 * time.Second)
		ctx, cancel := context.WithCancel(background)
		asks := readLater(ctx, c, "u-3", "a", text)
		call := <-calls
		cancel()
		wantRead(t, <-asks, "old", stale)
		wantRead(t, <-readLater(background, c, "u-4", "a", text), "old", stale)
		call.fail(domain.KindBackendUnavailable)
		time.Sleep(30 * time.Second)
		u3 := readLater(background, c, "u-3", "a", text)
		first := <-calls
		u4 := readLater(background, c, "u-4", "a", text) // u-3 asks only for itself now, so u-4 asks too
		(<-calls).value("new")
		first.value("new")
		wantRead(t, <-u3, "new", match)
		wantRead(t, <-u4, "new", match)
	})
}

// Pages with a deadline that is shorter than the time limit of a call, one
// after the other, while fw-server hangs: one call, and then the wait.
func TestADeadlineOfTheCallerDoesNotHideAnOutage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := &fakeServer{answers: map[string]cacheAnswer{"": {Decisions: map[string]any{"a": true}}}}
		refresh := 30 * time.Second
		client, err := initRemote(Options{APIKey: "k", APIURL: "http://127.0.0.1:3901"}, refresh,
			CacheOptions{MaxAge: time.Hour, MaxEntries: 10, MaxBytes: 1000}, seams{httpClient: &http.Client{Transport: server}})
		if err != nil {
			t.Fatal(err)
		}
		user := domain.NewEvaluationContext("u-1", nil)
		client.ControlPoints().ForTarget(background, &user)
		time.Sleep(refresh)
		server.answers[""] = cacheAnswer{Hang: true}
		before, start := server.counts()[0], time.Now()
		for range 10 {
			ctx, cancel := context.WithTimeout(background, time.Second)
			if d := client.ControlPoints().ForTarget(ctx, &user).GetBooleanDetails("a", false); d.Reason != stale {
				t.Errorf("got %+v", d)
			}
			cancel()
		}
		if calls, took := server.counts()[0]-before, time.Since(start); calls != 1 || took > 4*time.Second {
			t.Errorf("%d calls in %s, want 1 in 3 seconds", calls, took)
		}
	})
}

// synctest fails when a goroutine stays.
func TestShutdownEndsTheOpenCalls(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := &fakeServer{answers: map[string]cacheAnswer{"": {Hang: true}}}
		client, err := initRemote(Options{APIKey: "k", APIURL: "http://127.0.0.1:3901"}, 30*time.Second,
			CacheOptions{MaxAge: time.Hour, MaxEntries: 10, MaxBytes: 1000}, seams{httpClient: &http.Client{Transport: server}, timeout: time.Hour})
		if err != nil {
			t.Fatal(err)
		}
		start, user := time.Now(), domain.NewEvaluationContext("u-1", nil)
		read := make(chan domain.Decision, 1)
		go func() { read <- client.ControlPoints().GetBooleanDetails("a", false, &user) }()
		synctest.Wait()
		if err := client.Runtime().Shutdown(background); err != nil {
			t.Fatal(err)
		}
		if d := <-read; d.Error == nil || time.Since(start) > time.Second {
			t.Fatalf("the read ended after %s with %+v", time.Since(start), d)
		}
	})
}

func TestTheStateOfAWaitIsThereOnlyWhileACallHasNoSuccess(t *testing.T) {
	// The wait of the server, and the one of a control point.
	for _, kind := range []domain.ErrorKind{domain.KindNetwork, domain.KindBackendUnavailable} {
		t.Run(string(kind), func(t *testing.T) { stateOfAWait(t, kind) })
	}
}

func stateOfAWait(t *testing.T, kind domain.ErrorKind) {
	inBubble(t, 30*time.Second, CacheOptions{MaxEntries: 3}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		answer := func(end func(*handCall), targets ...string) {
			t.Helper()
			for _, target := range targets {
				read := readLater(background, c, target, "a", text)
				end(<-calls)
				<-read
			}
		}
		size := func(outages, ownWaits int) {
			t.Helper()
			if len(c.outages) != outages || len(c.ownWaits) != ownWaits {
				t.Fatalf("%d outages and %d own waits, want %d and %d", len(c.outages), len(c.ownWaits), outages, ownWaits)
			}
		}
		good := func(call *handCall) { call.value("x") }
		bad := func(call *handCall) { call.fail(kind) }
		answer(good, "u-1", "u-2", "u-3")
		time.Sleep(30 * time.Second)
		answer(bad, "u-1", "u-2")
		size(1, 2)
		time.Sleep(30 * time.Second)
		asks := readLater(background, c, "u-3", "a", text)
		asked := <-calls
		answer(bad, "u-4", "u-5", "u-6")
		size(1, 2) // targets without a result leave nothing
		answer(good, "u-4", "u-5", "u-6")
		size(0, 0) // the success ends the outage; the results of u-1 to u-3 are evicted
		asked.fail(kind)
		if d := <-asks; d.Error == nil {
			t.Fatalf("got %+v, want the error: its result is evicted", d)
		}
		size(0, 0)

		time.Sleep(30 * time.Second)
		answer(bad, "u-4", "u-5")
		size(1, 2)
		answer(func(call *handCall) { call.fail(domain.KindAuthentication) }, "u-7")
		size(0, 0)
		if c.order.Len() != 0 || len(c.targets) != 0 || c.bytes != 0 {
			t.Fatal("a 401 left results")
		}
	})
}

func TestAfterAWaitOneReadAsksAndAnotherOneDoesNotHangOnItsCall(t *testing.T) {
	inBubble(t, 30*time.Second, CacheOptions{}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		first := readLater(background, c, "u-1", "a", text)
		(<-calls).value("old")
		<-first
		time.Sleep(30 * time.Second)
		failed := readLater(background, c, "u-1", "a", text)
		(<-calls).fail(domain.KindNetwork)
		wantRead(t, <-failed, "old", stale)
		time.Sleep(30 * time.Second)
		asks := readLater(background, c, "u-1", "a", text)
		call := <-calls
		wantRead(t, <-readLater(background, c, "u-1", "a", text), "old", stale)
		if len(calls) != 0 {
			t.Fatal("two reads asked")
		}
		call.value("new")
		wantRead(t, <-asks, "new", match)
	})
}

func TestAMessageEndsTheWaitOfAll(t *testing.T) {
	inBubble(t, 30*time.Second, CacheOptions{}, func(t *testing.T, c *resultCache, calls chan *handCall) {
		targets := []string{"u-1", "u-2", "u-3"}
		for _, target := range targets {
			read := readLater(background, c, target, "a", text)
			(<-calls).value("old")
			<-read
		}
		time.Sleep(30 * time.Second)
		for _, target := range targets[:2] {
			read := readLater(background, c, target, "a", text)
			(<-calls).fail(domain.KindNetwork)
			<-read
		}
		wantRead(t, <-readLater(background, c, "u-3", "a", text), "old", stale)
		c.changes([]string{"a"})
		var open []*handCall
		for _, target := range []string{"u-3", "u-2", "u-1"} { // each one asks, also while the call of another one is open
			readLater(background, c, target, "a", text)
			synctest.Wait()
			if len(calls) != 1 {
				t.Errorf("%s waits after the message", target)
				continue
			}
			open = append(open, <-calls)
		}
		for _, call := range open {
			call.value("new")
		}
	})
}

// A status came, and then the body breaks or hangs: a bad answer, about the
// control point. No status: about the server.
func TestNoAnswerOrABadAnswer(t *testing.T) {
	for name, tc := range map[string]struct {
		end   func(*http.Request) (*http.Response, error)
		calls int
	}{
		"the connection closes before the status": {func(*http.Request) (*http.Response, error) { return nil, io.ErrUnexpectedEOF }, 1},
		"the body breaks": {func(*http.Request) (*http.Response, error) {
			r, w := io.Pipe()
			w.CloseWithError(errors.New("reset"))
			return &http.Response{StatusCode: 200, Header: http.Header{}, Body: r}, nil
		}, 2},
		"the body hangs": {func(req *http.Request) (*http.Response, error) {
			r, w := io.Pipe()
			context.AfterFunc(req.Context(), func() { w.CloseWithError(req.Context().Err()) })
			return &http.Response{StatusCode: 200, Header: http.Header{}, Body: r}, nil
		}, 2},
		"redirects without an end": {func(req *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 302, Header: http.Header{"Location": {"/again"}}, Body: http.NoBody}, nil
		}, 2 * 10}, // net/http follows 10
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				server := &fakeServer{answers: map[string]cacheAnswer{"": {Decisions: map[string]any{"a": true, "b": true}}}}
				refresh := 30 * time.Second
				transport := &switchable{RoundTripper: server}
				client, err := initRemote(Options{APIKey: "k", APIURL: "http://127.0.0.1:3901"}, refresh,
					CacheOptions{MaxAge: time.Hour, MaxEntries: 10, MaxBytes: 1000}, seams{httpClient: &http.Client{Transport: transport}})
				if err != nil {
					t.Fatal(err)
				}
				user := domain.NewEvaluationContext("u-1", nil)
				read := func(key string) domain.Reason {
					return client.ControlPoints().GetBooleanDetails(key, false, &user).Reason
				}
				read("a")
				read("b")
				time.Sleep(refresh)
				calls := 0
				transport.RoundTripper = roundTrip(func(req *http.Request) (*http.Response, error) {
					calls++
					return tc.end(req)
				})
				if a, b := read("a"), read("b"); a != stale || b != stale || calls != tc.calls {
					t.Fatalf("%s %s with %d calls, want STALE two times with %d", a, b, calls, tc.calls)
				}
			})
		})
	}
}

type switchable struct{ http.RoundTripper }

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestForTargetAtTheSameTimeIsOneCall(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := &fakeServer{answers: map[string]cacheAnswer{"": {Decisions: map[string]any{"a": true}}}}
		interval := 30 * time.Second
		client, err := server.client(Options{RefreshInterval: &interval}, 0)
		if err != nil {
			t.Fatal(err)
		}
		var wg sync.WaitGroup
		for range 50 {
			wg.Go(func() {
				user := domain.NewEvaluationContext("u-1", nil)
				if !client.ControlPoints().ForTarget(nil, &user).GetBooleanValue("a", false) { //nolint:staticcheck // nil is allowed
					t.Error("want the value of the shared call")
				}
			})
		}
		wg.Wait()
		if calls := server.counts()[0]; calls != 1 {
			t.Fatalf("%d calls, want 1", calls)
		}
	})
}

func TestAReadThatPanicsDoesNotHoldTheOthers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := testCache(t, panics{}, 30*time.Second, CacheOptions{})
		var ended atomic.Int32
		var wg sync.WaitGroup
		for range 5 {
			wg.Go(func() {
				defer func() { _ = recover(); ended.Add(1) }()
				d := c.Resolve(background, ResolveRequest{ControlPointKey: "a", Context: domain.NewEvaluationContext("u-1", nil)})
				if d.Error == nil || d.Error.Kind != domain.KindInternal {
					t.Errorf("got %+v, want Internal", d)
				}
			})
		}
		wg.Wait()
		if ended.Load() != 5 || len(c.open) != 0 {
			t.Fatalf("%d reads ended, %d calls are open", ended.Load(), len(c.open))
		}
	})
}

type panics struct{}

func (panics) Ask(context.Context, answers.Target, ...string) (map[string]answers.Answer, bool, *domain.Error) {
	time.Sleep(time.Second)
	panic("a faulty transport")
}

// chaotic answers at random, at once.
type chaotic struct{}

func (chaotic) Ask(_ context.Context, _ answers.Target, keys ...string) (map[string]answers.Answer, bool, *domain.Error) {
	switch rand.IntN(12) {
	case 0:
		return nil, false, domain.NewError(domain.KindTimeout, "", nil)
	case 1:
		return nil, false, domain.NewError(domain.KindBackendUnavailable, "", nil)
	case 2:
		return nil, false, domain.NewError(domain.KindAuthentication, "", nil)
	case 3:
		return nil, true, nil
	}
	if len(keys) == 0 {
		keys = []string{"k-0", "k-1", "k-2"}[:rand.IntN(4)]
	}
	said := map[string]answers.Answer{}
	for _, key := range keys {
		said[key] = answers.Answer{Found: rand.IntN(5) > 0, Value: strings.Repeat("x", rand.IntN(300))}
	}
	return said, false, nil
}

func TestManyGoroutinesLeaveTheCacheInOrder(t *testing.T) {
	c := testCache(t, chaotic{}, 30*time.Second, CacheOptions{MaxEntries: 20, MaxBytes: 3000})
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			for range 2000 {
				evalCtx := domain.NewEvaluationContext(fmt.Sprint("u-", rand.IntN(12)), nil)
				req := ResolveRequest{ControlPointKey: fmt.Sprint("k-", rand.IntN(3)), Type: text, DefaultValue: "d", Context: evalCtx}
				switch rand.IntN(20) {
				case 0:
					c.changes(nil)
				case 1:
					c.changes([]string{"k-1"})
				case 2, 3, 4:
					c.ResolveAll(background, evalCtx)(req)
				default:
					c.Resolve(background, req)
				}
			}
		})
	}
	wg.Wait()
	bytes, entries := 0, 0
	for target, keys := range c.targets {
		if len(keys) == 0 {
			t.Errorf("%s has no results and is still in the index", target)
		}
		for _, element := range keys {
			bytes += element.Value.(*entry).size()
			entries++
		}
	}
	if entries != c.order.Len() || bytes != c.bytes || entries > 20 || bytes > 3000 || len(c.open) != 0 {
		t.Fatalf("%d results in the index and %d in order, %d bytes and %d counted, %d open calls", entries, c.order.Len(), bytes, c.bytes, len(c.open))
	}
	for p := range c.ownWaits {
		if c.targets[p.target] == nil || (p.key != server && c.targets[p.target][p.key] == nil) {
			t.Errorf("a wait without a result: %+v", p)
		}
	}
}

// ST-7: a stream that fw-server refuses with a 401 deletes the results.
func TestA401OfTheStreamDeletesTheResults(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server := &fakeServer{answers: map[string]cacheAnswer{"": {Decisions: map[string]any{"a": true}}}}
		client, err := server.client(Options{Stream: true}, 0)
		if err != nil {
			t.Fatal(err)
		}
		user := domain.NewEvaluationContext("u-1", nil)
		read := func() domain.Decision { return client.ControlPoints().GetBooleanDetails("a", false, &user) }
		synctest.Wait()
		wantRead(t, read(), true, match)
		server.mu.Lock()
		server.answers[""] = cacheAnswer{Status: 500}
		server.streamAnswer = cacheAnswer{Status: 401}
		server.mu.Unlock()
		time.Sleep(silence)
		synctest.Wait()
		if d := read(); d.Value != false || d.Error == nil {
			t.Fatalf("got %+v, want the default: the key is refused", d)
		}
	})
}

const silence = 30 * time.Second // then the stream ends and opens again, with a random time of 0

func TestForTargetWithoutTheCache(t *testing.T) {
	user := domain.NewEvaluationContext("u-1", nil)
	server := &fakeServer{answers: map[string]cacheAnswer{"": {Decisions: map[string]any{"a": true}}}}
	withCache, err := server.client(Options{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	// A runtime that a customer builds by hand on the remote adapter.
	runtime := NewRuntime(withCache.Runtime().Adapter(), Config{})
	if err := runtime.Initialize(background); err != nil {
		t.Fatal(err)
	}
	if d := NewClient(runtime).ControlPoints().ForTarget(background, &user).GetBooleanDetails("a", false); d.Value != true {
		t.Fatalf("by hand: %+v", d)
	}
	// An adapter that a customer wrote for 3.1.
	runtime = NewRuntime(&stubAdapter{}, Config{})
	if err := runtime.Initialize(background); err != nil {
		t.Fatal(err)
	}
	if d := NewClient(runtime).ControlPoints().ForTarget(background, &user).GetBooleanDetails("a", false); d.Error == nil || d.Error.Kind != domain.KindUnsupportedCapability {
		t.Fatalf("adapter of 3.1: %+v", d)
	}
}
