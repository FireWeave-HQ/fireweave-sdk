package fwserver_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/internal/answers"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/internal/fwserver"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

const user = answers.Target(`{"targetingKey":"u-1"}`)

func newClient(c fwserver.Client) *fwserver.Client {
	c.APIKey = "project-api-key_test"
	if c.BaseURL == "" {
		c.BaseURL = "http://127.0.0.1:3901"
	}
	c.Usable = func() *domain.Error { return nil }
	return &c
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
		a := newClient(fwserver.Client{BaseURL: srv.URL, HTTP: client, Timeout: 100 * time.Millisecond})
		_, _, err := a.Ask(context.Background(), user, "a")
		if err == nil || err.Kind != tc.kind || err.Status != tc.status {
			t.Errorf("%s: %+v, want %s with the status %d", tc.mode, err, tc.kind, tc.status)
		}
	}
}

// RC-11: a redirect without a target, and an answer for all control points
// without a list.
func TestAnswersWithoutAResult(t *testing.T) {
	status, body := 302, `{"decisions":[{"controlPointKey":"a","found":true,"value":true}]}`
	a := newClient(fwserver.Client{HTTP: &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}})
	if answers, _, err := a.Ask(context.Background(), user, "a"); err != nil || len(answers) != 0 {
		t.Errorf("302: %v %v, want no answer about a", answers, err)
	}
	status, body = 200, `{}`
	if _, _, err := a.Ask(context.Background(), user); err == nil || err.Kind != domain.KindMalformedResponse || err.Status != 200 {
		t.Errorf("no list: %+v, want MalformedResponse with the status 200", err)
	}
}

func TestAClosedAdapterMakesNoCall(t *testing.T) {
	c := newClient(fwserver.Client{HTTP: &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		t.Error("a call after Close")
		return nil, io.EOF
	})}})
	c.Usable = func() *domain.Error { return domain.ErrAlreadyClosed }
	if _, _, err := c.Ask(context.Background(), user, "a"); err != domain.ErrAlreadyClosed {
		t.Errorf("got %v, want AlreadyClosed", err)
	}
}
