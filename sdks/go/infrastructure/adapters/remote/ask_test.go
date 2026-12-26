package remote_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/infrastructure/adapters/remote"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func newAdapter(t *testing.T, cfg remote.Config) *remote.Adapter {
	t.Helper()
	cfg.APIKey = "project-api-key_test"
	if cfg.APIURL == "" {
		cfg.APIURL = "http://127.0.0.1:3901/"
	}
	a := remote.New(cfg)
	if err := a.Initialize(context.Background()); err != nil {
		t.Fatal(err)
	}
	return a
}

// RC-13 and RC-15 need to know what came back.
func TestTheStatusOfAFailedCall(t *testing.T) {
	stop := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		switch r.Header.Get("X-Mode") {
		case "closes":
			conn, _, _ := w.(http.Hijacker).Hijack()
			_ = conn.Close()
		case "hangs":
			<-stop
		case "body hangs":
			w.WriteHeader(200)
			w.(http.Flusher).Flush()
			<-stop
		case "400":
			w.WriteHeader(400)
		}
	}))
	defer srv.Close()
	defer close(stop)
	for _, tc := range []struct {
		mode   string
		kind   domain.ErrorKind
		status int
	}{
		{"closes", domain.KindNetwork, 0},
		{"hangs", domain.KindTimeout, 0},
		{"body hangs", domain.KindMalformedResponse, 200},
		{"400", domain.KindBackendUnavailable, 400},
	} {
		client := &http.Client{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
			req = req.Clone(req.Context())
			req.Header.Set("X-Mode", tc.mode)
			return http.DefaultTransport.RoundTrip(req)
		})}
		a := newAdapter(t, remote.Config{APIURL: srv.URL, HTTPClient: client, RequestTimeout: 100 * time.Millisecond})
		_, _, err := a.Ask(context.Background(), domain.NewEvaluationContext("u-1", nil), "a")
		if err == nil || err.Kind != tc.kind || err.Status != tc.status {
			t.Errorf("%s: %+v, want %s with the status %d", tc.mode, err, tc.kind, tc.status)
		}
	}
}

func TestTheRequestForAllControlPointsHasNoKeysAndTheGroupProperties(t *testing.T) {
	var body string
	a := newAdapter(t, remote.Config{HTTPClient: &http.Client{Transport: roundTrip(func(req *http.Request) (*http.Response, error) {
		raw, _ := io.ReadAll(req.Body)
		body = string(raw)
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(`{"decisions":[{"controlPointKey":"a","found":true,"value":1}]}`))}, nil
	})}})
	evalCtx := domain.NewEvaluationContext("u-1", nil).
		WithGroups(map[string]any{"org": "o-1"}).
		WithGroupProperties(map[string]any{"org": map[string]any{"plan": "pro"}})
	answers, _, err := a.Ask(context.Background(), evalCtx)
	if err != nil || !answers["a"].Found {
		t.Fatalf("%v %v", answers, err)
	}
	if want := `{"targetingKey":"u-1","groups":{"org":"o-1"},"groupProperties":{"org":{"plan":"pro"}}}`; body != want {
		t.Fatalf("body %s, want %s", body, want)
	}
}

// RC-11: a redirect without a target, and an answer for all control points
// without a list.
func TestAnswersWithoutAResult(t *testing.T) {
	status, body := 302, `{"decisions":[{"controlPointKey":"a","found":true,"value":true}]}`
	a := newAdapter(t, remote.Config{HTTPClient: &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}})
	user := domain.NewEvaluationContext("u-1", nil)
	if answers, _, err := a.Ask(context.Background(), user, "a"); err != nil || len(answers) != 0 {
		t.Errorf("302: %v %v, want no answer about a", answers, err)
	}
	status, body = 200, `{}`
	if _, _, err := a.Ask(context.Background(), user); err == nil || err.Kind != domain.KindMalformedResponse || err.Status != 200 {
		t.Errorf("no list: %+v, want MalformedResponse with the status 200", err)
	}
}
