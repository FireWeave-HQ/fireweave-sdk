package remote_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/infrastructure/adapters/remote"
)

// A redirect that cannot be followed is an answer of fw-server: its status is
// in the error, so the result cache does not take it for an outage (RC-15).
func TestARedirectThatCannotBeFollowedIsAnAnswer(t *testing.T) {
	for _, tc := range []struct {
		status   int
		location string
		kind     domain.ErrorKind // as in 3.1.1
		want     int
	}{
		{302, "/again", domain.KindNetwork, 302},
		{307, "/again", domain.KindNetwork, 307},
		{302, "http://[::1", domain.KindNetwork, 302},
		{307, "ftp://127.0.0.1/", domain.KindNetwork, 307},
		{307, "http://127.0.0.1:1/", domain.KindNetwork, 307},
		{302, "", domain.KindMalformedResponse, 302},
		{304, "", domain.KindMalformedResponse, 304},
		{308, "", domain.KindMalformedResponse, 308},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if tc.location != "" {
				w.Header().Set("Location", tc.location)
			}
			w.WriteHeader(tc.status)
		}))
		a := remote.New(remote.Config{APIURL: srv.URL, APIKey: "project-api-key_test"})
		if err := a.Initialize(context.Background()); err != nil {
			t.Fatal(err)
		}
		d := a.Resolve(context.Background(), domain.ResolveRequest{ControlPointKey: "a", DefaultValue: false, Context: domain.NewEvaluationContext("u-1", nil)})
		if d.Error == nil || d.Error.Kind != tc.kind || d.Error.Status != tc.want {
			t.Errorf("%d to %q: %+v, want %s with the status %d", tc.status, tc.location, d.Error, tc.kind, tc.want)
		}
		srv.Close()
	}
}

func TestTheRequestHasTheGroupProperties(t *testing.T) {
	var body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		_, _ = io.WriteString(w, `{"decisions":[{"controlPointKey":"a","found":true,"value":true}]}`)
	}))
	defer srv.Close()
	a := remote.New(remote.Config{APIURL: srv.URL, APIKey: "project-api-key_test"})
	if err := a.Initialize(context.Background()); err != nil {
		t.Fatal(err)
	}
	evalCtx := domain.NewEvaluationContext("u-1", nil).WithGroups(map[string]any{"org": "o-1"}).WithGroupProperties(map[string]any{"org": map[string]any{"plan": "pro"}})
	if d := a.Resolve(context.Background(), domain.ResolveRequest{ControlPointKey: "a", Context: evalCtx}); d.Value != true {
		t.Fatalf("got %+v", d)
	}
	if want := `{"targetingKey":"u-1","groups":{"org":"o-1"},"groupProperties":{"org":{"plan":"pro"}},"controlPointKeys":["a"]}`; body != want {
		t.Fatalf("body %s, want %s", body, want)
	}
}
