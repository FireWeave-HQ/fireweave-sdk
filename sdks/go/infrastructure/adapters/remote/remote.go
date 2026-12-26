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
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/internal/answers"
	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/internal/fwserver"
)

const registerTargetPath = "/v1/targets/register"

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
// read and write of closed and ready holds mu. server is written once by
// Initialize under mu and only read after a reader has seen ready under mu,
// which orders those reads after the write.
type Adapter struct {
	cfg    Config
	server *fwserver.Client

	// transport is the adapter's own connection pool, nil when the caller
	// supplied Config.HTTPClient. Close releases its idle connections.
	transport *http.Transport

	mu     sync.Mutex
	closed bool
	ready  bool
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
		// No client-level Timeout here: fwserver derives its own
		// per-request context.WithTimeout from cfg.RequestTimeout (task-10b
		// item 3) and that is the sole, authoritative deadline. A
		// second, independent http.Client.Timeout racing the same duration
		// against a context deadline it cannot see would make timeout
		// classification (ctx.Err() in Client.Post) nondeterministic depending
		// on which fires first.
		if a.transport == nil {
			a.transport = fwserver.NewTransport()
		}
		client = &http.Client{Transport: a.transport}
	}
	a.server = &fwserver.Client{
		HTTP: client, OwnHTTP: a.cfg.HTTPClient == nil, BaseURL: apiURL, APIKey: apiKey,
		Timeout: a.cfg.RequestTimeout, Usable: a.status,
	}
	a.ready = true
	return nil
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

func init() {
	fwserver.Of = func(adapter domain.BackendAdapter) *fwserver.Client {
		if a, ok := adapter.(*Adapter); ok && a.status() == nil {
			return a.server
		}
		return nil
	}
}

// Resolve implements domain.BackendAdapter.
func (a *Adapter) Resolve(ctx context.Context, req domain.ResolveRequest) domain.Decision {
	answer, err := a.resolve(ctx, req)
	if err != nil {
		return domain.ErrorDecision(req.ControlPointKey, req.DefaultValue, err, nil)
	}
	return answer.Decision(req)
}

func (a *Adapter) resolve(ctx context.Context, req domain.ResolveRequest) (answers.Answer, *domain.Error) {
	if err := a.status(); err != nil {
		return answers.Answer{}, err
	}
	target, err := answers.TargetOf(req.Context)
	if err != nil {
		return answers.Answer{}, err
	}
	said, quotaLimited, err := a.server.Ask(ctx, target, req.ControlPointKey)
	answer := said[req.ControlPointKey]
	answer.QuotaLimited = quotaLimited
	return answer, err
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

	raw, err := json.Marshal(body)
	if err != nil {
		return domain.RegisterTargetResult{Error: domain.NewError(domain.KindInternal, "", err)}
	}

	var lastErr *domain.Error
	for attempt := 0; attempt < 2; attempt++ {
		if _, err := a.server.Post(ctx, registerTargetPath, raw, nil); err != nil {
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
