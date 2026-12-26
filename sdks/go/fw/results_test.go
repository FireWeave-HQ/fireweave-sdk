package fw

// Results in memory, ForTarget and the change stream through the start profile
// (spec/result-cache.md, SP-20, SP-27).

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/fireweave"
)

// resultServer answers control point "a" with a value and records the bodies.
type resultServer struct {
	*httptest.Server
	status  atomic.Int32
	value   atomic.Bool
	message chan string // for the open stream
	ended   chan struct{}
	mu      sync.Mutex
	bodies  []string
	streams int
}

func newResultServer(t *testing.T) *resultServer {
	t.Helper()
	s := &resultServer{message: make(chan string), ended: make(chan struct{}, 1)}
	s.status.Store(200)
	s.value.Store(true)
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/stream") {
			s.mu.Lock()
			s.streams++
			s.mu.Unlock()
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, ": ok\n\n")
			w.(http.Flusher).Flush()
			for {
				select {
				case m := <-s.message:
					_, _ = io.WriteString(w, m)
					w.(http.Flusher).Flush()
				case <-r.Context().Done():
					s.ended <- struct{}{}
					return
				}
			}
		}
		raw, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		s.bodies = append(s.bodies, string(raw))
		s.mu.Unlock()
		w.WriteHeader(int(s.status.Load()))
		_ = json.NewEncoder(w).Encode(map[string]any{"decisions": []any{
			map[string]any{"controlPointKey": "a", "value": s.value.Load(), "reason": "TARGETING_MATCH", "found": true},
		}})
	}))
	t.Cleanup(s.Close)
	t.Cleanup(resetForTests) // before Close, which waits for an open stream
	return s
}

func (s *resultServer) calls() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.bodies)
}

func (s *resultServer) options(log Options) Options {
	log.Key, log.URL, log.Env = "project-api-key_abc123", s.URL, noVars
	return log
}

func every(d time.Duration) *time.Duration { return &d }

func TestRefreshIntervalManyReadsOneCall(t *testing.T) {
	_, log := fresh(t)
	srv := newResultServer(t)
	mustStart(t, srv.options(Options{Log: log, RefreshInterval: every(30 * time.Second)}))
	for range 5 {
		if !ControlPoints().GetBooleanValue("a", false, For("u-1")) {
			t.Fatal("want the value of fw-server")
		}
	}
	if n := srv.calls(); n != 1 {
		t.Fatalf("%d calls, want 1", n)
	}
}

func TestForTargetIsOneCallWithoutKeys(t *testing.T) {
	_, log := fresh(t)
	srv := newResultServer(t)
	mustStart(t, srv.options(Options{Log: log}))
	cp := ControlPoints().ForTarget(context.Background(), For("u-1"))
	if !cp.GetBooleanValue("a", false) || cp.GetBooleanDetails("a", false).Reason != fireweave.ReasonTargetingMatch {
		t.Fatal("want the value of fw-server")
	}
	if got := cp.GetStringValue("b", "x"); got != "x" {
		t.Fatalf("a control point that does not exist: %q", got)
	}
	if want := []string{`{"targetingKey":"u-1"}`}; !reflect.DeepEqual(srv.bodies, want) {
		t.Fatalf("bodies %v, want %v", srv.bodies, want)
	}
}

func TestForTargetInLocalModeReadsTheLocalValues(t *testing.T) {
	rec, log := fresh(t)
	mustStart(t, Options{Mode: ModeLocal, Env: noVars, Log: log, ControlPoints: LocalControlPoints{"a": {Local: true}}})
	cp := ControlPoints().ForTarget(context.Background(), For("u-1"))
	if d := cp.GetBooleanDetails("a", false); d.Value != true || d.Reason != fireweave.ReasonStatic {
		t.Fatalf("a: %+v", d)
	}
	if d := cp.GetBooleanDetails("b", false); d.Value != false || d.Reason != fireweave.ReasonDefault {
		t.Fatalf("b: %+v", d)
	}
	if n := rec.count(`"b" is not in your control points`); n != 1 {
		t.Fatalf("%d warnings about b:\n%s", n, rec.all())
	}
}

func TestForTargetAfterAFailedStartGivesItsError(t *testing.T) {
	clearProcessEnv(t)
	fresh(t)
	d := ControlPoints().ForTarget(context.Background(), For("u-1")).GetBooleanDetails("a", true)
	if d.Value != true || d.Error == nil || d.Error.Kind != fireweave.KindConfiguration {
		t.Fatalf("got %+v, want the default with Configuration", d)
	}
}

func TestAResultOptionOutsideItsLimitsFailsStartInEachMode(t *testing.T) {
	_, log := fresh(t)
	for _, opts := range []Options{
		{Key: "project-api-key_abc123", RefreshInterval: every(time.Second)},
		{Mode: ModeLocal, RefreshInterval: every(time.Second)},
	} {
		opts.Env, opts.Log = noVars, log
		if err := Start(opts); !errorsIsKind(err, fireweave.KindConfiguration) || !strings.Contains(err.Error(), "RefreshInterval") {
			t.Errorf("RefreshInterval of 1 second: %v", err)
		}
	}
	for name, cache := range map[string]fireweave.CacheOptions{
		"MaxAge": {MaxAge: -1}, "MaxAgeFor": {MaxAgeFor: map[string]time.Duration{"a": 0}}, "MaxEntries": {MaxEntries: -1}, "MaxBytes": {MaxBytes: -1},
	} {
		if err := Start(Options{Mode: ModeLocal, Env: noVars, Log: log, Cache: cache}); !errorsIsKind(err, fireweave.KindConfiguration) || !strings.Contains(err.Error(), "Cache."+name) {
			t.Errorf("Cache.%s: %v", name, err)
		}
	}
}

func TestASecondStartComparesTheResultOptions(t *testing.T) {
	_, log := fresh(t)
	srv := newResultServer(t)
	again := func(opts Options, conflict string) {
		t.Helper()
		err := Start(srv.options(opts))
		if (err == nil) != (conflict == "") || (err != nil && !strings.Contains(err.Error(), "("+conflict+")")) {
			t.Errorf("%+v: %v, want a conflict in %q", opts, err, conflict)
		}
	}
	mustStart(t, srv.options(Options{Log: log}))
	again(Options{RefreshInterval: every(0)}, "")
	again(Options{RefreshInterval: every(30 * time.Second)}, "RefreshInterval")
	again(Options{Cache: fireweave.CacheOptions{MaxEntries: 5}}, "Cache")

	resetForTests()
	mustStart(t, srv.options(Options{Log: log, Stream: true}))
	again(Options{Stream: true, RefreshInterval: every(30 * time.Second)}, "")
	again(Options{Stream: true, RefreshInterval: every(0)}, "RefreshInterval")
	again(Options{RefreshInterval: every(30 * time.Second)}, "Stream")
}

func TestAFailedCallIsReportedAlsoWhenTheReadIsStale(t *testing.T) {
	rec, log := fresh(t)
	srv := newResultServer(t)
	mustStart(t, srv.options(Options{Log: log}))
	read := func() fireweave.Decision { return ControlPoints().GetBooleanDetails("a", false, For("u-1")) }
	read()
	srv.status.Store(503)
	for range 2 {
		if d := read(); d.Value != true || d.Reason != fireweave.ReasonStale || d.Metadata[fireweave.MetaFromCache] != true || d.Error != nil {
			t.Fatalf("got %+v, want the last known result", d)
		}
	}
	if k := Status().LastErrorKind; k != fireweave.KindBackendUnavailable {
		t.Fatalf("LastErrorKind %q", k)
	}
	if lines := warnLines(rec, "Reads serve the last known results, or their defaults where there is none"); len(lines) != 1 {
		t.Fatalf("%d lines:\n%s", len(lines), rec.all())
	}
}

func TestStreamBringsAChangeAndShutdownEndsIt(t *testing.T) {
	_, log := fresh(t)
	srv := newResultServer(t)
	mustStart(t, srv.options(Options{Log: log, Stream: true}))
	read := func() bool { return ControlPoints().GetBooleanValue("a", false, For("u-1")) }
	until := func(want bool) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); read() != want; time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("the value is not %v", want)
			}
		}
	}
	srv.message <- ": the stream is open\n\n"
	until(true)
	srv.value.Store(false)
	srv.message <- "event: change\ndata: {\"keys\":[\"a\"],\"spreadMs\":0}\n\n"
	until(false)
	if err := Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-srv.ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the stream is open after Shutdown")
	}
	if k := Status().LastErrorKind; k != "" {
		t.Fatalf("the stream set LastErrorKind %q", k)
	}
}

func TestStreamWithAnExplicitZeroOpensNoStreamAndSaysSoOnce(t *testing.T) {
	rec, log := fresh(t)
	srv := newResultServer(t)
	for range 2 {
		mustStart(t, srv.options(Options{Log: log, Stream: true, RefreshInterval: every(0)}))
		ControlPoints().GetBooleanValue("a", false, For("u-1"))
		for deadline := time.Now().Add(5 * time.Second); rec.count("RefreshInterval of 0") == 0 && time.Now().Before(deadline); {
			time.Sleep(time.Millisecond)
		}
		if err := Shutdown(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(20 * time.Millisecond)
	srv.mu.Lock()
	defer srv.mu.Unlock()
	if n := rec.count("RefreshInterval of 0"); n != 1 || srv.streams != 0 || len(srv.bodies) != 2 {
		t.Fatalf("%d lines, %d streams, %d calls", n, srv.streams, len(srv.bodies))
	}
}
