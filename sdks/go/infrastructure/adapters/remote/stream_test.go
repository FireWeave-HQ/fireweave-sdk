package remote_test

// What contracts/cache/stream-*.json cannot say: odd bytes, faulty parts and a
// real connection (node: test/unit/stream.test.ts).

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"testing/synctest"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/infrastructure/adapters/remote"
)

func quiet() remote.StreamOptions {
	return remote.StreamOptions{OnChange: func([]string) {}, OnUnauthorized: func() {}, Log: func(string) {}, Random: func() float64 { return 1 }}
}

func TestStreamReadsMessagesThatArriveInPieces(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var changes [][]string
		var got *http.Request
		var body string
		messages := ": ok\n\nevent: change\r\ndata: {\"keys\":[\"a\"],\r\ndata: \"spreadMs\":0}\r\n\r\nevent: other\ndata: {}\n\n" +
			"event: change\ndata: not json\n\nevent: change\ndata: {\"keys\":[],\"spreadMs\":0}\n\nevent: change\ndata: {\"spreadMs\":0}\n\n"
		a := newAdapter(t, remote.Config{HTTPClient: &http.Client{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
			got = req
			raw, _ := io.ReadAll(req.Body)
			body = string(raw)
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/event-stream; charset=utf-8"}},
				Body: io.NopCloser(iotest.OneByteReader(strings.NewReader(messages)))}, nil
		})}})
		opts := quiet()
		opts.OnChange = func(keys []string) { changes = append(changes, keys) }
		ctx, stop := context.WithCancel(context.Background())
		go a.FollowChanges(ctx, opts)
		synctest.Wait()
		stop()
		if want := [][]string{nil, {"a"}, nil, {}, nil}; !reflect.DeepEqual(changes, want) {
			t.Errorf("changes %#v, want open, one key, all, none, all", changes)
		}
		if got.Method != http.MethodPost || got.URL.String() != "http://127.0.0.1:3901/v1/control-points/stream" || body != "{}" ||
			got.Header.Get("Authorization") != "Bearer project-api-key_test" || got.Header.Get("Content-Type") != "application/json" {
			t.Errorf("request %s %s %v %s", got.Method, got.URL, got.Header, body)
		}
	})
}

func TestAPageIsNoStream(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := newAdapter(t, remote.Config{HTTPClient: &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": {"text/html"}}, Body: io.NopCloser(strings.NewReader("<html></html>"))}, nil
		})}})
		opts := quiet()
		opts.OnChange = func([]string) { t.Error("a page made the results old") }
		ctx, stop := context.WithCancel(context.Background())
		go a.FollowChanges(ctx, opts)
		synctest.Wait()
		stop()
	})
}

func TestAFaultyTransportOrLogDoesNotEndTheProcess(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		opened, lines := 0, 0
		a := newAdapter(t, remote.Config{HTTPClient: &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
			opened++
			panic("a faulty transport")
		})}})
		opts := quiet()
		opts.Log = func(string) { lines++; panic("a faulty sink") }
		ctx, stop := context.WithCancel(context.Background())
		go a.FollowChanges(ctx, opts)
		time.Sleep(time.Hour - time.Second)
		stop()
		synctest.Wait()
		if opened != 12 || lines != 1 { // 5 minutes between two of them
			t.Fatalf("%d streams and %d lines in one hour, want 12 and 1", opened, lines)
		}
	})
}

// A real connection: the stream does not use the one of the evaluate calls, has
// no total time limit, and ends with its context.
func TestTheStreamHasItsOwnConnection(t *testing.T) {
	var mu sync.Mutex
	addresses := map[string]string{}
	ended := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		addresses[r.URL.Path] = r.RemoteAddr
		mu.Unlock()
		if !strings.HasSuffix(r.URL.Path, "/stream") {
			_, _ = io.WriteString(w, `{"decisions":[]}`)
			return
		}
		defer close(ended)
		w.Header().Set("Content-Type", "text/event-stream")
		send := func(text string) {
			_, _ = io.WriteString(w, text)
			w.(http.Flusher).Flush()
		}
		send(": ok\n\n")
		time.Sleep(150 * time.Millisecond)
		send("event: change\ndata: {\"keys\":[\"a\"],\"spreadMs\":0}\n\n")
		<-r.Context().Done()
	}))
	defer srv.Close()

	a := newAdapter(t, remote.Config{APIURL: srv.URL, RequestTimeout: 50 * time.Millisecond})
	if _, _, err := a.Ask(context.Background(), domain.NewEvaluationContext("u-1", nil)); err != nil {
		t.Fatal(err)
	}
	changes := make(chan []string, 10)
	opts := quiet()
	opts.OnChange = func(keys []string) { changes <- keys }
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); a.FollowChanges(ctx, opts) }()
	if open, change := <-changes, <-changes; open != nil || !reflect.DeepEqual(change, []string{"a"}) {
		t.Fatalf("changes %v and %v", open, change)
	}
	stop()
	<-ended
	<-done
	mu.Lock()
	defer mu.Unlock()
	if addresses["/v1/control-points/stream"] == addresses["/v1/control-points/evaluate"] {
		t.Fatalf("one connection for both: %v", addresses)
	}
}
