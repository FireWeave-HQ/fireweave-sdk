// Package fwserver is the HTTP side of the remote adapter: the evaluate call
// and the change stream. It is internal, because only this SDK calls it: the
// remote adapter keeps no exported method for the result cache.
package fwserver

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/internal/answers"
)

const evaluatePath = "/v1/control-points/evaluate"

// Of gives the client of an initialized *remote.Adapter, and nil for any other
// adapter. Package remote sets it.
var Of func(adapter domain.BackendAdapter) *Client

// Client calls one fw-server with one key.
type Client struct {
	HTTP    *http.Client
	OwnHTTP bool // HTTP is the adapter's own, not one that the caller gave
	BaseURL string
	APIKey  string
	Timeout time.Duration // of one call; 0: 3 seconds
	// Usable gives the error of an adapter that is closed.
	Usable func() *domain.Error
}

type decisionItem struct {
	ControlPointKey      string         `json:"controlPointKey"`
	Value                any            `json:"value"`
	Variant              *string        `json:"variant"`
	Reason               string         `json:"reason"`
	Found                bool           `json:"found"`
	Enabled              *bool          `json:"enabled"`
	ControlPointMetadata map[string]any `json:"controlPointMetadata"`
	// Payload mirrors python's/node's remote adapter (both already read an
	// item-level "payload" field): task-10b item 5 parity. Attached as
	// fireweave.payload metadata only when the caller's EvaluateOptions sets
	// IncludePayload — the wire value is read unconditionally (like
	// python's FlagResolution.payload) and gated locally, matching node's
	// resolution.payload / options.includePayload split.
	Payload any `json:"payload,omitempty"`
}

type evaluateResponse struct {
	Decisions    []decisionItem `json:"decisions"`
	RequestID    string         `json:"requestId"`
	QuotaLimited bool           `json:"quotaLimited"`
}

// Ask makes one evaluate call for the given control points of a target, or for
// all of them without keys. A control point that is not in said is one that
// fw-server said nothing about.
func (c *Client) Ask(ctx context.Context, target answers.Target, keys ...string) (said map[string]answers.Answer, quotaLimited bool, err *domain.Error) {
	if err := c.Usable(); err != nil {
		return nil, false, err
	}
	var resp evaluateResponse
	status, err := c.Post(ctx, evaluatePath, target.Request(keys), &resp)
	if err != nil {
		return nil, false, err
	}
	if status >= 300 {
		resp.Decisions = nil // a redirect without a target is no result (RC-11)
	}
	if resp.Decisions == nil && len(keys) == 0 {
		err := domain.NewError(domain.KindMalformedResponse, "", nil)
		err.Status = status
		return nil, false, err
	}
	said = make(map[string]answers.Answer, len(resp.Decisions))
	for _, item := range resp.Decisions {
		if _, twice := said[item.ControlPointKey]; twice {
			continue
		}
		answer := answers.Answer{QuotaLimited: resp.QuotaLimited}
		if item.Found {
			answer.Found = true
			answer.Value = item.Value
			answer.Reason = domain.Reason(item.Reason)
			answer.Metadata = item.ControlPointMetadata
			answer.Payload = item.Payload
			if item.Variant != nil {
				answer.Variant = *item.Variant
			}
		}
		said[item.ControlPointKey] = answer
	}
	return said, resp.QuotaLimited, nil
}

// Post returns the status of an answer. Each error that comes from an
// answer has its status too (domain.Error.Status).
func (c *Client) Post(ctx context.Context, path string, body []byte, out any) (int, *domain.Error) {
	// Derive a per-request deadline from the configured RequestTimeout
	// INSIDE the adapter (task-10b item 3: ControlPoints.Evaluate hardcodes
	// context.Background() with no public-API ctx to carry a deadline — the
	// no-public-ctx ruling from Task 9 stands, so classification cannot
	// depend on the caller supplying one). Relying on http.Client.Timeout
	// alone does not work here: that mechanism cancels the request via its
	// OWN internally-derived context, invisible to the ctx handle this
	// function holds, so checking ctx.Err() after client.Do always saw a
	// live (non-Background-derived) context and misclassified every
	// timeout as Network. Holding our own cancel func means ctx.Err() is
	// authoritative for classification below regardless of what client.Do
	// does internally.
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.BaseURL+path, bytes.NewReader(body))
	if err != nil {
		return 0, domain.NewError(domain.KindNetwork, "", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.APIKey)
	// http.Client gives no response for a redirect that it cannot follow, but
	// fw-server did answer.
	answered := &lastStatus{next: c.HTTP.Transport}
	client := *c.HTTP
	client.Transport = answered
	resp, err := client.Do(req)
	failed := func(kind domain.ErrorKind, cause error) *domain.Error {
		e := domain.NewError(kind, "", cause)
		e.Status = answered.status
		return e
	}
	if err != nil {
		if reqCtx.Err() != nil {
			return 0, failed(domain.KindTimeout, err)
		}
		return 0, failed(domain.KindNetwork, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	switch {
	case resp.StatusCode == 401:
		return 0, failed(domain.KindAuthentication, nil)
	case resp.StatusCode == 403:
		return 0, failed(domain.KindAuthorization, nil)
	case resp.StatusCode == 429:
		return 0, failed(domain.KindRateLimited, nil)
	case resp.StatusCode >= 400:
		return 0, failed(domain.KindBackendUnavailable, nil)
	}
	if out != nil {
		// UseNumber preserves integral wire values exactly (task-10b item
		// 2's remote-adapter parity check — see domain's numberValue): the
		// default json.Unmarshal decodes every JSON number into float64,
		// which would silently round a NUMBER-typed value beyond 2^53-1
		// the same way inmemory's convertValue used to.
		dec := json.NewDecoder(bytes.NewReader(data))
		dec.UseNumber()
		if err := dec.Decode(out); err != nil {
			return 0, failed(domain.KindMalformedResponse, err)
		}
	}
	return resp.StatusCode, nil
}

// lastStatus remembers the status of the last answer of a call.
type lastStatus struct {
	next   http.RoundTripper
	status int
}

func (t *lastStatus) RoundTrip(req *http.Request) (*http.Response, error) {
	next := t.next
	if next == nil {
		next = http.DefaultTransport
	}
	resp, err := next.RoundTrip(req)
	if err == nil {
		t.status = resp.StatusCode
	}
	return resp, err
}

// NewTransport clones the standard library's default transport settings
// (proxy, dial and TLS timeouts, keep-alive limits) into a pool of the
// adapter's own.
func NewTransport() *http.Transport {
	if t, ok := http.DefaultTransport.(*http.Transport); ok {
		return t.Clone()
	}
	// http.DefaultTransport was replaced with a different RoundTripper:
	// build the same defaults directly.
	return &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
}
