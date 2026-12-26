package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveError;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.FlagType;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.domain.LifecycleState;
import ai.fireweave.sdk.domain.Reasons;
import ai.fireweave.sdk.domain.Validation;
import ai.fireweave.sdk.domain.Validation.Validated;

import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

/**
 * Shared Fireweave runtime: lifecycle state machine + evaluation pipeline over an injected
 * {@link BackendAdapter}. Construct one per logical client/domain — there are no static globals.
 *
 * <h2>Thread-safety</h2>
 * <ul>
 *   <li>Lifecycle transitions ({@link #initialize()}, {@link #shutdown()}, internal
 *       READY⇄STALE/ERROR moves) are serialized on an internal lock.</li>
 *   <li>{@link #state()} is a volatile read; {@link #evaluate} reads state without locking so
 *       concurrent evaluations never contend. An evaluation racing a shutdown may either complete
 *       normally or return an {@code AlreadyClosed} default decision — never throw.</li>
 *   <li>Configuration and contexts are immutable; the adapter must be internally thread-safe
 *       (see {@link BackendAdapter}).</li>
 * </ul>
 *
 * <p>Normal evaluation NEVER throws (spec/control-points.md "Return discipline"): every failure
 * degrades to the caller default with {@code reason=ERROR} and {@code fireweave.errorKind} flag
 * metadata. Validation runs in the fixed order spec/control-points.md "Validation, before any
 * I/O" names — key, default-vs-type, context, lifecycle — via {@link Validation}'s pure,
 * {@code Validated}-returning functions, stopping at the first failure; only once all four pass
 * does this reach the adapter (the one I/O call in {@link #evaluate}).
 */
public final class FireweaveRuntime implements AutoCloseable {

    private final FireweaveConfig config;
    private final BackendAdapter adapter;
    /** Where reads get their results; null for the adapter itself. */
    private final ResultCache results;
    /** Ends the change stream; it returns at once. */
    private final Runnable endStream;
    private final Set<String> reservedAttributeKeys;
    private final Object stateLock = new Object();
    private volatile LifecycleState state = LifecycleState.UNINITIALIZED;
    private volatile FireweaveError lastError;

    public FireweaveRuntime(FireweaveConfig config, BackendAdapter adapter) {
        this(config, adapter, null, () -> { });
    }

    /** {@link Fireweave#init} puts its result cache and the change stream here. */
    FireweaveRuntime(FireweaveConfig config, BackendAdapter adapter, ResultCache results, Runnable endStream) {
        this.results = results;
        this.endStream = endStream;
        this.config = java.util.Objects.requireNonNull(config, "config");
        this.adapter = java.util.Objects.requireNonNull(adapter, "adapter");
        // task-10b item 4 (contracts/context/ctx-reserved-keys-rejected.json): bake
        // Validation.DEFAULT_RESERVED_ATTRIBUTE_KEYS ("targetingKey", "kind") into the runtime
        // unconditionally, merged with whatever the caller additionally configured via
        // FireweaveConfig.Builder#reservedAttributeKeys — matching node's application/runtime.ts
        // ([...DEFAULT_RESERVED_ATTRIBUTE_KEYS, ...(config.reservedAttributeKeys ?? [])]) and
        // python's application/runtime.py (tuple(DEFAULT_RESERVED_ATTRIBUTE_KEYS) + tuple(...)).
        // Computed once here (not per-evaluate call) since config is immutable for the runtime's
        // lifetime. Previously this class passed config.reservedAttributeKeys() straight through,
        // which defaults to Collections.emptySet() — an attribute literally named "targetingKey"
        // was accepted unless a caller explicitly opted into rejecting it.
        Set<String> merged = new LinkedHashSet<>(Validation.DEFAULT_RESERVED_ATTRIBUTE_KEYS);
        merged.addAll(config.reservedAttributeKeys());
        this.reservedAttributeKeys = java.util.Collections.unmodifiableSet(merged);
    }

    public FireweaveConfig config() {
        return config;
    }

    public BackendAdapter adapter() {
        return adapter;
    }

    public LifecycleState state() {
        // Surface STALE dynamically when the adapter reports a stale snapshot while READY.
        LifecycleState s = state;
        if (s == LifecycleState.READY && adapter.isStale()) {
            return LifecycleState.STALE;
        }
        return s;
    }

    /** Last lifecycle-level error (initialize/shutdown), or null. */
    public FireweaveError lastError() {
        return lastError;
    }

    /**
     * Validate config and initialize the adapter. Transitions UNINITIALIZED→INITIALIZING→READY.
     * On {@code Configuration} failure transitions to FATAL; other failures to ERROR. Throws the
     * causal {@link FireweaveException} — initialisation fails loudly (spec/modes.md).
     */
    public void initialize() throws FireweaveException {
        synchronized (stateLock) {
            if (state == LifecycleState.SHUTDOWN) {
                throw new FireweaveException(ErrorKind.AlreadyClosed);
            }
            if (state != LifecycleState.UNINITIALIZED) {
                return; // idempotent: already initializing/initialized
            }
            state = LifecycleState.INITIALIZING;
        }
        try {
            config.validate();
            adapter.initialize(config);
        } catch (FireweaveException e) {
            synchronized (stateLock) {
                state = e.kind() == ErrorKind.Configuration ? LifecycleState.FATAL : LifecycleState.ERROR;
                lastError = FireweaveError.from(e);
            }
            throw e;
        } catch (RuntimeException e) {
            FireweaveException wrapped =
                    new FireweaveException(ErrorKind.Internal, ErrorKind.Internal.defaultMessage(), e);
            synchronized (stateLock) {
                state = LifecycleState.ERROR;
                lastError = FireweaveError.from(wrapped);
            }
            throw wrapped;
        }
        synchronized (stateLock) {
            if (state == LifecycleState.INITIALIZING) {
                state = LifecycleState.READY;
                lastError = null;
            }
        }
    }

    /**
     * Register a user or device so rules can target its durable properties.
     *
     * <p>Call once per login / device provisioning, then send the same targeting
     * key on evaluate. Per-request attributes still override stored properties
     * for a single evaluation (spec/remote-protocol.md § Two identity paths).
     *
     * <p>Never throws: this runs in sign-in paths. Adapters without the
     * capability report {@link ErrorKind#UnsupportedCapability}.
     */
    public RegisterTargetResult registerTarget(String targetingKey, RegisterTargetOptions options) {
        FireweaveException gate = lifecycleGate();
        if (gate != null) {
            return RegisterTargetResult.failure(FireweaveError.from(gate));
        }
        RegisterTargetOptions opts = options == null ? RegisterTargetOptions.empty() : options;
        try {
            return adapter.registerTarget(targetingKey == null ? "" : targetingKey, opts);
        } catch (FireweaveException e) {
            return RegisterTargetResult.failure(FireweaveError.from(e));
        } catch (RuntimeException e) {
            return RegisterTargetResult.failure(
                    FireweaveError.of(ErrorKind.Internal, ErrorKind.Internal.defaultMessage()));
        }
    }

    /**
     * Evaluate a flag. Merge order (later wins): config global context → {@code clientContext} →
     * {@code invocationContext}. Never throws.
     */
    public Decision evaluate(String controlPointKey,
                             FlagType type,
                             JsonValue defaultValue,
                             EvaluationContext clientContext,
                             EvaluationContext invocationContext,
                             EvaluationOptions options) {
        FireweaveException invalid = invalidRead(controlPointKey, type, defaultValue);
        if (invalid != null) {
            return errorDecision(controlPointKey, defaultValue, invalid);
        }
        EvaluationContext canonical;
        try {
            canonical = readContext(clientContext, invocationContext);
        } catch (FireweaveException e) {
            return errorDecision(controlPointKey, defaultValue, e);
        }
        return decide(results != null ? results::evaluate : adapter::evaluate,
                new EvaluationRequest(controlPointKey, type, defaultValue, canonical, options));
    }

    /**
     * All control points of one target, with one call (spec/result-cache.md section 5). Never
     * throws: a failure is in the answers.
     *
     * <p>Internal: for the SDK itself. It can change in any release.
     */
    public TargetResults evaluateAll(EvaluationContext clientContext, EvaluationContext invocationContext) {
        try {
            EvaluationRequest request = new EvaluationRequest("", FlagType.OBJECT, JsonValue.ofNull(),
                    readContext(clientContext, invocationContext), EvaluationOptions.withIncludePayload(true));
            return results != null ? results.evaluateAll(request) : adapter.evaluateAll(request);
        } catch (RuntimeException | StackOverflowError e) { // a very deep value
            return request -> {
                throw e;
            };
        }
    }

    /**
     * Asks fw-server now, past the results in memory, for a check of the key. Throws the error of a
     * call that failed. A refused key (401) deletes the results in memory, as in a read.
     *
     * <p>Internal: for the SDK itself. It can change in any release.
     */
    public Decision ask(EvaluationRequest request) throws FireweaveException {
        try {
            return adapter.evaluate(request);
        } catch (FireweaveException e) {
            if (results != null && e.kind() == ErrorKind.Authentication) {
                results.clear();
            }
            throw e;
        }
    }

    /** Steps 1 and 2 of the validation: the key, then the default against the type. Null when both are good. */
    static FireweaveException invalidRead(String controlPointKey, FlagType type, JsonValue defaultValue) {
        Validated<String> keyResult = Validation.validateControlPointKey(controlPointKey);
        if (!keyResult.isOk()) {
            return keyResult.error();
        }
        Validated<JsonValue> defaultResult = Validation.validateDefaultValue(type, defaultValue);
        return defaultResult.isOk() ? null : defaultResult.error();
    }

    /** Steps 3 and 4 of the validation: the context, then the lifecycle. */
    private EvaluationContext readContext(EvaluationContext clientContext, EvaluationContext invocationContext) {
        EvaluationContext merged = config.globalContext()
                .merge(clientContext == null ? EvaluationContext.empty() : clientContext)
                .merge(invocationContext == null ? EvaluationContext.empty() : invocationContext);

        Validated<EvaluationContext> contextResult = Validation.validateContext(
                merged, config.requireTargetingKey(), config.limits(), reservedAttributeKeys);
        if (!contextResult.isOk()) {
            throw contextResult.error();
        }
        FireweaveException gate = lifecycleGate();
        if (gate != null) {
            throw gate;
        }
        return contextResult.value();
    }

    /** One valid read of {@code source}. Never throws. */
    static Decision decide(TargetResults source, EvaluationRequest request) {
        try {
            Decision d = source.evaluate(request);
            if (!Validation.matchesExpectedType(d.value(), request.type())) {
                throw new FireweaveException(ErrorKind.TypeMismatch);
            }
            return withDefaultFields(d, request);
        } catch (FireweaveException e) {
            return errorDecision(request.controlPointKey(), request.defaultValue(), e);
        } catch (RuntimeException | StackOverflowError e) { // a very deep value
            return errorDecision(request.controlPointKey(), request.defaultValue(),
                    new FireweaveException(ErrorKind.Internal, ErrorKind.Internal.defaultMessage(), e));
        }
    }

    /** RC-29: an object value gets the first-level fields that only the default has. */
    private static Decision withDefaultFields(Decision d, EvaluationRequest request) {
        JsonValue fallback = request.defaultValue();
        if (request.type() != FlagType.OBJECT || d.value().kind() != JsonValue.Kind.OBJECT
                || fallback.kind() != JsonValue.Kind.OBJECT
                || d.value().asObject().keySet().containsAll(fallback.asObject().keySet())) {
            return d;
        }
        Map<String, JsonValue> fields = new LinkedHashMap<>(fallback.asObject());
        fields.putAll(d.value().asObject());
        Decision.Builder b = RemoteTargetResults.copy(d, JsonValue.ofObject(fields), d.reason());
        d.controlPointMetadata().forEach(b::metadata);
        return b.build();
    }

    /** Non-null exception when the current lifecycle state cannot serve evaluations. */
    FireweaveException lifecycleGate() {
        LifecycleState s = state;
        switch (s) {
            case SHUTDOWN:
                return new FireweaveException(ErrorKind.AlreadyClosed);
            case UNINITIALIZED:
            case INITIALIZING:
            case FATAL:
            case ERROR:
                return new FireweaveException(ErrorKind.NotReady);
            default:
                return null;
        }
    }

    static Decision errorDecision(String controlPointKey, JsonValue defaultValue, FireweaveException e) {
        Decision.Builder b = Decision.builder(controlPointKey)
                .value(defaultValue)
                .reason(Reasons.ERROR)
                .error(FireweaveError.from(e))
                .metadata(ErrorKind.FLAG_METADATA_ERROR_KIND_KEY, e.kind().name());
        for (Map.Entry<String, Object> m : e.decisionMetadata().entrySet()) {
            b.metadata(m.getKey(), m.getValue());
        }
        return b.build();
    }

    /**
     * Idempotent shutdown: first call transitions to SHUTDOWN and closes the adapter; subsequent
     * calls are no-ops. Never throws.
     *
     * <p>Adapter close is bounded by {@link FireweaveConfig#shutdownTimeoutMs()} (security review
     * M-1): the adapter is closed on a daemon thread and waited on for at most the configured
     * deadline, so a wedged vendor client can never hang process exit. On deadline expiry the
     * closer thread is interrupted, {@link #lastError()} records a {@code Timeout}, and shutdown
     * returns; the abandoned daemon thread cannot block JVM termination.
     */
    public void shutdown() {
        synchronized (stateLock) {
            if (state == LifecycleState.SHUTDOWN) {
                return;
            }
            state = LifecycleState.SHUTDOWN;
        }
        final java.util.concurrent.atomic.AtomicReference<RuntimeException> failure =
                new java.util.concurrent.atomic.AtomicReference<>();
        Thread closer = new Thread(() -> {
            try {
                endStream.run();
                adapter.shutdown();
            } catch (RuntimeException e) {
                failure.set(e);
            }
        }, "fireweave-shutdown");
        closer.setDaemon(true);
        closer.start();
        long timeoutMs = config.shutdownTimeoutMs();
        try {
            if (timeoutMs > 0) {
                closer.join(timeoutMs);
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        if (closer.isAlive()) {
            closer.interrupt();
            lastError = FireweaveError.of(ErrorKind.Timeout, "shutdown deadline exceeded");
        } else if (failure.get() != null) {
            lastError = FireweaveError.of(ErrorKind.Internal, "shutdown cleanup error");
        }
    }

    @Override
    public void close() {
        shutdown();
    }
}
