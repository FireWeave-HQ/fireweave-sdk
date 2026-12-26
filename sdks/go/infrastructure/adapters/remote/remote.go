// Package remote implements the Fireweave remote protocol adapter
// (ADR-0005) — the default production path. It speaks only the
// vendor-neutral Fireweave remote protocol to fw-server:
//
//	POST /v1/control-points/evaluate
//	POST /v1/control-points/stream
//	POST /v1/targets/register
//
// Auth: Authorization: Bearer <apiKey> (project-api-key_…). Which backend
// fw-server forwards to is fw-server's concern: no vendor SDK, key, or host
// ever enters this process. See spec/remote-protocol.md.
//
// No os.Getenv anywhere in this file: credentials arrive as explicit
// Config fields only (spec/modes.md "The SDK reads no environment
// variables. Credentials arrive as explicit options.").
package remote

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
)

const (
	evaluatePath       = "/v1/control-points/evaluate"
	registerTargetPath = "/v1/targets/register"
)

// DefaultAllowedHosts is the SSRF egress allowlist used when Config.AllowedHosts
// is not set: the canonical Fireweave production/staging hosts plus loopback
// (matches node's hosts.ts DEFAULT_ALLOWED_HOSTS and java's
// FireweaveConfig.DEFAULT_ALLOWED_HOSTS, minus the PostHog entries java
// still carries for its separate vendor-adapter seam, which Go's v1 has no
// equivalent of).
//
// This is deliberately NOT "the configured APIURL's own hostname" — that
// would make the default permissive-by-construction (any URL trivially
// satisfies an allowlist built from itself), which defeats the SSRF guard's
// purpose (spec/modes.md "apiUrl fails the host allowlist" is only
// reachable if some caller-configured hosts are genuinely NOT in the
// default set). A self-hosted fw-server must list its own host explicitly
// via Config.AllowedHosts; "*" opts out entirely.
var DefaultAllowedHosts = []string{
	"app-server.fireweave.ai", "staging-app-server.fireweave.ai",
	"localhost", "127.0.0.1", "::1",
}

// Config configures the remote adapter.
type Config struct {
	// APIURL is the fw-server base URL. Required.
	APIURL string
	// APIKey is the Fireweave project/runtime key. Required.
	APIKey string
	// AllowedHosts overrides the egress allowlist. Default: DefaultAllowedHosts
	// (the curated Fireweave production/staging hosts plus loopback) — NOT
	// the configured APIURL's own hostname, which would make the default
	// permissive by construction and defeat the SSRF guard. A self-hosted
	// fw-server must list its own host explicitly here, or pass ["*"] to
	// opt out of host pinning entirely.
	AllowedHosts []string
	// RequestTimeout bounds evaluate/registerTarget (default 3s).
	RequestTimeout time.Duration
	// HTTPClient overrides the HTTP client (tests).
	HTTPClient *http.Client
}

// Adapter speaks the Fireweave remote protocol.
//
// Close may run while Resolve and RegisterTarget are in flight (the runtime
// checks its own state, then calls the adapter outside its lock), so every
// read and write of closed and ready holds mu. client, baseURL and apiKey are
// written once by Initialize under mu and only read after a reader has seen
// ready under mu, which orders those reads after the writes.
type Adapter struct {
	cfg     Config
	client  *http.Client
	baseURL string
	apiKey  string

	// transport is the adapter's own connection pool, nil when the caller
	// supplied Config.HTTPClient. Close releases its idle connections.
	transport *http.Transport

	mu     sync.Mutex
	closed bool
	ready  bool
}

type evaluateRequest struct {
	TargetingKey     string            `json:"targetingKey"`
	Attributes       map[string]any    `json:"attributes,omitempty"`
	Groups           map[string]string `json:"groups,omitempty"`
	GroupProperties  map[string]any    `json:"groupProperties,omitempty"`
	ControlPointKeys []string          `json:"controlPointKeys,omitempty"`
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

type registerTargetRequest struct {
	TargetingKey string         `json:"targetingKey"`
	Kind         string         `json:"kind,omitempty"`
	Environment  string         `json:"environment,omitempty"`
	Properties   map[string]any `json:"properties,omitempty"`
}

// New builds a remote adapter.
func New(cfg Config) *Adapter {
	return &Adapter{cfg: cfg}
}

// Initialize implements domain.BackendAdapter.
func (a *Adapter) Initialize(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return domain.NewError(domain.KindTimeout, "", err)
	}
	apiURL := strings.TrimRight(strings.TrimSpace(a.cfg.APIURL), "/")
	apiKey := strings.TrimSpace(a.cfg.APIKey)
	if apiURL == "" || apiKey == "" {
		return domain.NewError(domain.KindConfiguration, "", nil)
	}
	u, err := url.Parse(apiURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return domain.NewError(domain.KindConfiguration, "", nil)
	}
	host := strings.ToLower(u.Hostname())
	if u.Scheme == "http" && !isLoopback(host) {
		return domain.NewError(domain.KindConfiguration, "", nil)
	}
	allow := a.cfg.AllowedHosts
	if len(allow) == 0 {
		allow = DefaultAllowedHosts
	}
	if !hostAllowed(host, allow) {
		return domain.NewError(domain.KindConfiguration, "", nil)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	client := a.cfg.HTTPClient
	if client == nil {
		// The adapter's own transport, cloned from the standard defaults
		// rather than sharing http.DefaultTransport's pool with the rest
		// of the process, so Close can release its connections.
		//
		// No client-level Timeout here: postJSON derives its own
		// per-request context.WithTimeout from cfg.RequestTimeout (task-10b
		// item 3) and that is the sole, authoritative deadline. A
		// second, independent http.Client.Timeout racing the same duration
		// against a context deadline it cannot see would make timeout
		// classification (ctx.Err() in postJSON) nondeterministic depending
		// on which fires first.
		if a.transport == nil {
			a.transport = newTransport()
		}
		client = &http.Client{Transport: a.transport}
	}
	a.client = client
	a.baseURL = apiURL
	a.apiKey = apiKey
	a.ready = true
	return nil
}

// newTransport clones the standard library's default transport settings
// (proxy, dial and TLS timeouts, keep-alive limits) into a pool of the
// adapter's own.
func newTransport() *http.Transport {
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

// status reads closed and ready together, under mu.
func (a *Adapter) status() *domain.Error {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch {
	case a.closed:
		return domain.NewError(domain.KindAlreadyClosed, "", nil)
	case !a.ready:
		return domain.NewError(domain.KindNotReady, "", nil)
	}
	return nil
}

// Resolve implements domain.BackendAdapter.
func (a *Adapter) Resolve(ctx context.Context, req domain.ResolveRequest) domain.Decision {
	answers, quotaLimited, err := a.Ask(ctx, req.Context, req.ControlPointKey)
	if err != nil {
		return domain.ErrorDecision(req.ControlPointKey, req.DefaultValue, err, nil)
	}
	answer := answers[req.ControlPointKey]
	answer.QuotaLimited = quotaLimited
	return answer.Decision(req)
}

// Ask makes one evaluate call for the given control points of a target, or for
// all of them without keys. A control point that is not in answers is one that
// fw-server said nothing about.
func (a *Adapter) Ask(ctx context.Context, evalCtx domain.EvaluationContext, keys ...string) (answers map[string]domain.Answer, quotaLimited bool, err *domain.Error) {
	if err := a.status(); err != nil {
		return nil, false, err
	}
	if _, err := domain.ValidateTargetingKey(evalCtx.TargetingKey, true); err != nil {
		return nil, false, err
	}

	attrs := map[string]any{}
	for k, v := range evalCtx.Attributes {
		if k == "groups" || k == "groupProperties" || k == domain.AttrGroups || k == domain.AttrGroupProperties ||
			strings.HasPrefix(k, "$") || strings.HasPrefix(k, "fireweave.") {
			continue
		}
		attrs[k] = v
	}
	groups := map[string]string{}
	for k, v := range evalCtx.Groups() {
		if s, ok := v.(string); ok {
			groups[k] = s
		}
	}
	body := evaluateRequest{
		TargetingKey:     evalCtx.TargetingKey,
		Attributes:       attrs,
		Groups:           groups,
		GroupProperties:  evalCtx.GroupProperties(),
		ControlPointKeys: keys,
	}

	var resp evaluateResponse
	status, err := a.postJSON(ctx, evaluatePath, body, &resp)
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
	answers = make(map[string]domain.Answer, len(resp.Decisions))
	for _, item := range resp.Decisions {
		if _, twice := answers[item.ControlPointKey]; twice {
			continue
		}
		answer := domain.Answer{QuotaLimited: resp.QuotaLimited}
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
		answers[item.ControlPointKey] = answer
	}
	return answers, resp.QuotaLimited, nil
}

// RegisterTarget implements domain.TargetRegistrar: POST
// /v1/targets/register. Never returns an error for a transport failure by
// panicking — registration sits in login paths, and a targeting concern
// must not break sign-in. Retried once when the error taxonomy marks the
// failure retryable; a rejected payload or bad key is not retried, since it
// would be rejected identically.
func (a *Adapter) RegisterTarget(ctx context.Context, targetingKey string, opts domain.RegisterTargetOptions) domain.RegisterTargetResult {
	if err := a.status(); err != nil {
		return domain.RegisterTargetResult{Error: err}
	}
	if targetingKey == "" {
		err := domain.NewError(domain.KindInvalidContext, "targeting key missing", nil)
		err.TargetingKeyMissing = true
		return domain.RegisterTargetResult{Error: err}
	}

	body := registerTargetRequest{TargetingKey: targetingKey, Environment: opts.Environment}
	if opts.Kind != "" {
		body.Kind = string(opts.Kind)
	}
	if len(opts.Properties) > 0 {
		body.Properties = opts.Properties
	}

	var lastErr *domain.Error
	for attempt := 0; attempt < 2; attempt++ {
		if _, err := a.postJSON(ctx, registerTargetPath, body, nil); err != nil {
			lastErr = err
			if !domain.Retryable(err.Kind) {
				break
			}
			continue
		}
		return domain.RegisterTargetResult{OK: true}
	}
	return domain.RegisterTargetResult{Error: lastErr}
}

// Close implements domain.BackendAdapter. It is idempotent and safe to call
// while reads are in flight: a read that already passed its state check
// finishes its request; every later one reports AlreadyClosed. Close
// releases the idle connections of the adapter's own transport (never a
// caller-supplied Config.HTTPClient's).
func (a *Adapter) Close(ctx context.Context) error {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil
	}
	a.closed = true
	a.ready = false
	transport := a.transport
	a.mu.Unlock()
	if transport != nil {
		transport.CloseIdleConnections()
	}
	return nil
}

// postJSON returns the status of an answer. Each error that comes from an
// answer has its status too (domain.Error.Status).
func (a *Adapter) postJSON(ctx context.Context, path string, body any, out any) (int, *domain.Error) {
	raw, err := json.Marshal(body)
	if err != nil {
		return 0, domain.NewError(domain.KindInternal, "", err)
	}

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
	timeout := a.cfg.RequestTimeout
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, a.baseURL+path, bytes.NewReader(raw))
	if err != nil {
		return 0, domain.NewError(domain.KindNetwork, "", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.apiKey)
	resp, err := a.client.Do(req)
	failed := func(kind domain.ErrorKind, cause error) *domain.Error {
		e := domain.NewError(kind, "", cause)
		if resp != nil {
			e.Status = resp.StatusCode
		}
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

func isLoopback(host string) bool {
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

func hostAllowed(host string, allow []string) bool {
	for _, h := range allow {
		if h == "*" || strings.EqualFold(h, host) {
			return true
		}
	}
	return isLoopback(host)
}

var (
	_ domain.BackendAdapter  = (*Adapter)(nil)
	_ domain.TargetRegistrar = (*Adapter)(nil)
)
