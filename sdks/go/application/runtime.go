package application

import (
	"context"
	"errors"
	"sync"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
)

// State is the runtime lifecycle state.
type State string

const (
	StateUninitialized State = "UNINITIALIZED"
	StateInitializing  State = "INITIALIZING"
	StateReady         State = "READY"
	StateStale         State = "STALE"
	StateError         State = "ERROR"
	StateFatal         State = "FATAL"
	StateShutdown      State = "SHUTDOWN"
)

// Config configures a Runtime.
type Config struct {
	// Limits bounds evaluation contexts; zero fields fall back to
	// domain.DefaultLimits.
	Limits domain.Limits
	// RequireTargetingKey rejects evaluations whose merged context has no
	// targeting key (InvalidContext, TargetingKeyMissing).
	RequireTargetingKey bool
	// GlobalContext is an optional lowest-priority context layer merged
	// beneath every per-call context. It is copied at construction.
	GlobalContext domain.EvaluationContext
}

// Runtime is the shared Fireweave engine: it owns the lifecycle state
// machine, gates evaluations on state, merges and validates contexts, and
// delegates resolution to a BackendAdapter.
//
// Concurrency guarantees:
//   - All methods are safe for concurrent use by multiple goroutines.
//   - Initialize is serialized; concurrent callers observe a single adapter
//     initialization (subsequent calls on a READY runtime are no-ops).
//   - Evaluate takes only a read lock on lifecycle state; adapter Resolve
//     calls run without any runtime lock, so evaluations proceed in
//     parallel.
//   - Shutdown is idempotent. Evaluations racing with Shutdown either
//     complete against the still-open adapter or observe SHUTDOWN and
//     return an AlreadyClosed default decision. After Shutdown returns, all
//     new evaluations return AlreadyClosed.
type Runtime struct {
	adapter             BackendAdapter
	limits              domain.Limits
	requireTargetingKey bool
	globalCtx           domain.EvaluationContext
	results             *resultCache // where reads get their results; nil: the adapter
	stopStream          func()       // ends the change stream; nil without one

	mu       sync.RWMutex // guards state + fatalErr
	initMu   sync.Mutex   // serializes Initialize
	state    State
	fatalErr *domain.Error
}

// NewRuntime constructs a runtime in the UNINITIALIZED state.
func NewRuntime(adapter BackendAdapter, cfg Config) *Runtime {
	return &Runtime{
		adapter:             adapter,
		limits:              cfg.Limits,
		requireTargetingKey: cfg.RequireTargetingKey,
		globalCtx:           cfg.GlobalContext.Copy(),
		state:               StateUninitialized,
	}
}

// State returns the current lifecycle state.
func (r *Runtime) State() State {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.state
}

// Adapter returns the backend adapter the runtime was built with.
func (r *Runtime) Adapter() BackendAdapter { return r.adapter }

// InitError returns the fatal initialization error, if any.
func (r *Runtime) InitError() *domain.Error {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.fatalErr
}

// Initialize drives UNINITIALIZED -> INITIALIZING -> READY. Configuration
// failures land in FATAL; other failures land in ERROR (retryable via a
// subsequent Initialize). Initialize after Shutdown returns AlreadyClosed.
// Concurrent calls are serialized and the adapter is initialized once.
func (r *Runtime) Initialize(ctx context.Context) error {
	r.initMu.Lock()
	defer r.initMu.Unlock()

	r.mu.Lock()
	switch r.state {
	case StateShutdown:
		r.mu.Unlock()
		return domain.NewError(domain.KindAlreadyClosed, "", nil)
	case StateReady, StateStale:
		r.mu.Unlock()
		return nil
	case StateFatal:
		err := r.fatalErr
		r.mu.Unlock()
		return err
	}
	r.state = StateInitializing
	r.mu.Unlock()

	err := r.adapter.Initialize(ctx)

	r.mu.Lock()
	defer r.mu.Unlock()
	if err != nil {
		fwErr := asFireweaveError(err, domain.KindConfiguration)
		if fwErr.Kind == domain.KindConfiguration {
			r.state = StateFatal
			r.fatalErr = fwErr
		} else {
			r.state = StateError
		}
		return fwErr
	}
	r.state = StateReady
	return nil
}

// Evaluate resolves a flag. It never returns an error: failures surface as
// a Decision carrying the caller default, Reason ERROR, and a typed Error.
// Validation runs in the fixed order spec/control-points.md "Validation,
// before any I/O" names — key, default-vs-type, context, lifecycle — and
// degrades to the caller's default on the first failure; only once all four
// pass does this reach the adapter (the one I/O call here).
func (r *Runtime) Evaluate(ctx context.Context, req ResolveRequest) domain.Decision {
	key, invalid := validateRead(req)
	if invalid != nil {
		return domain.ErrorDecision(req.ControlPointKey, req.DefaultValue, invalid, nil)
	}
	canonical, err := r.readContext(req.Context)
	if err != nil {
		return domain.ErrorDecision(key, req.DefaultValue, err, nil)
	}
	req.ControlPointKey = key
	req.Context = canonical
	if r.results != nil {
		return withErrorKind(r.results.Resolve(ctx, req), key)
	}
	return withErrorKind(r.adapter.Resolve(ctx, req), key)
}

// ForTarget resolves all control points of one target with one call
// (spec/result-cache.md section 5). The returned function answers each read
// from that call, and its values never change; the Context of its request does
// not count. A failure is in its decisions.
func (r *Runtime) ForTarget(ctx context.Context, evalCtx domain.EvaluationContext) func(ResolveRequest) domain.Decision {
	canonical, err := r.readContext(evalCtx)
	var read func(ResolveRequest) domain.Decision
	if err == nil {
		bulk, ok := r.bulkResolver()
		if ok {
			read = bulk.ResolveAll(ctx, canonical)
		} else {
			err = domain.NewError(domain.KindUnsupportedCapability, "", nil)
		}
	}
	return func(req ResolveRequest) domain.Decision {
		key, failed := validateRead(req)
		if failed == nil {
			failed = err
		}
		if failed != nil {
			return domain.ErrorDecision(req.ControlPointKey, req.DefaultValue, failed, nil)
		}
		return withErrorKind(read(req), key)
	}
}

func (r *Runtime) bulkResolver() (domain.BulkResolver, bool) {
	if r.results != nil {
		return r.results, true
	}
	if remote, ok := r.adapter.(asker); ok {
		// A runtime that was built by hand has no cache: this one has only this answer.
		interval, limits, _ := domain.ResolveResultOptions(nil, false, domain.CacheOptions{})
		return newResultCache(remote, interval, limits, nil), true
	}
	bulk, ok := r.adapter.(domain.BulkResolver)
	return bulk, ok
}

// validateRead is steps 1 and 2 of the validation: the key, then the default
// against the type.
func validateRead(req ResolveRequest) (string, *domain.Error) {
	key, err := domain.ValidateControlPointKey(req.ControlPointKey)
	if err == nil {
		_, err = domain.ValidateDefaultValue(req.Type, req.DefaultValue)
	}
	return key, err
}

// readContext is steps 3 and 4 of the validation: the context, then the
// lifecycle.
func (r *Runtime) readContext(evalCtx domain.EvaluationContext) (domain.EvaluationContext, *domain.Error) {
	merged := domain.MergeContexts(r.globalCtx, evalCtx)
	canonical, err := domain.ValidateContext(merged, r.limits, r.requireTargetingKey)
	if err != nil {
		return canonical, err
	}
	switch r.State() {
	case StateReady, StateStale:
		return canonical, nil
	case StateShutdown:
		return canonical, domain.NewError(domain.KindAlreadyClosed, "", nil)
	default:
		return canonical, domain.NewError(domain.KindNotReady, "", nil)
	}
}

// withErrorKind completes the decision of an adapter.
func withErrorKind(d domain.Decision, key string) domain.Decision {
	if d.ControlPointKey == "" {
		d.ControlPointKey = key
	}
	if d.Error != nil {
		if d.Metadata == nil {
			d.Metadata = map[string]any{}
		}
		if _, ok := d.Metadata[domain.MetaErrorKind]; !ok {
			d.Metadata[domain.MetaErrorKind] = string(d.Error.Kind)
		}
		d.Reason = domain.ReasonError
	}
	return d
}

// RegisterTarget registers a user or device so rules can target its durable
// properties. Never throws/panics: this runs in sign-in paths, where a
// targeting concern must not break authentication. Adapters that do not
// implement TargetRegistrar (e.g. the fixture-only inmemory adapter) degrade
// with UnsupportedCapability.
func (r *Runtime) RegisterTarget(ctx context.Context, targetingKey string, opts RegisterTargetOptions) RegisterTargetResult {
	switch r.State() {
	case StateShutdown:
		return RegisterTargetResult{Error: domain.NewError(domain.KindAlreadyClosed, "", nil)}
	case StateUninitialized, StateInitializing, StateError, StateFatal:
		return RegisterTargetResult{Error: domain.NewError(domain.KindNotReady, "", nil)}
	}
	registrar, ok := r.adapter.(TargetRegistrar)
	if !ok {
		return RegisterTargetResult{Error: domain.NewError(domain.KindUnsupportedCapability, "", nil)}
	}
	return registrar.RegisterTarget(ctx, targetingKey, opts)
}

// MarkStale transitions READY -> STALE (adapter signals that flag data is
// being served from an aging cache). Evaluations continue in STALE.
func (r *Runtime) MarkStale() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.state == StateReady {
		r.state = StateStale
	}
}

// Shutdown transitions to SHUTDOWN and closes the adapter exactly once.
// Additional calls are no-ops returning nil (idempotent shutdown).
func (r *Runtime) Shutdown(ctx context.Context) error {
	r.mu.Lock()
	if r.state == StateShutdown {
		r.mu.Unlock()
		return nil
	}
	r.state = StateShutdown
	r.mu.Unlock()

	if r.stopStream != nil {
		r.stopStream()
	}
	if err := r.adapter.Close(ctx); err != nil {
		return asFireweaveError(err, domain.KindInternal)
	}
	return nil
}

// asFireweaveError coerces an arbitrary error into a typed *domain.Error,
// defaulting to the given kind. The original error is wrapped as the cause;
// its text is never copied into the safe message.
func asFireweaveError(err error, fallback domain.ErrorKind) *domain.Error {
	var fwErr *domain.Error
	if errors.As(err, &fwErr) {
		return fwErr
	}
	return domain.NewError(fallback, "", err)
}
