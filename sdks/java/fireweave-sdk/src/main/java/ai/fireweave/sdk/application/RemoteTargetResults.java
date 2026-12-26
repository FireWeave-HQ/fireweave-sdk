package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.domain.Validation;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/** One answer of fw-server for all control points of a target. Immutable. */
public final class RemoteTargetResults implements TargetResults {

    /** Stands in a kept decision where fw-server gave no value; compared by identity. */
    private static final JsonValue NO_VALUE = JsonValue.of("");
    private static final String PAYLOAD = "fireweave.payload";

    private final Map<String, Decision> decisions;
    private final boolean quotaLimited;

    /** @param decisions the control points that exist, by key */
    public RemoteTargetResults(Map<String, Decision> decisions, boolean quotaLimited) {
        this.decisions = Collections.unmodifiableMap(new LinkedHashMap<>(decisions));
        this.quotaLimited = quotaLimited;
    }

    public Map<String, Decision> decisions() {
        return decisions;
    }

    /** True when fw-server reached its quota, so a control point that is not here can still exist. */
    public boolean quotaLimited() {
        return quotaLimited;
    }

    @Override
    public Decision evaluate(EvaluationRequest request) {
        Decision decision = decisions.get(request.controlPointKey());
        if (decision == null) {
            throw quotaLimited ? FireweaveException.quotaLimited() : new FireweaveException(ErrorKind.ControlPointNotFound);
        }
        return answer(decision, request);
    }

    /** The question whose decision fits every later read: it has the payload, and shows where there was no value. */
    static EvaluationRequest question(EvaluationRequest request) {
        return new EvaluationRequest(request.controlPointKey(), request.type(), NO_VALUE, request.context(),
                EvaluationOptions.withIncludePayload(true));
    }

    /** What the adapter would have given for {@code request} itself. */
    static Decision answer(Decision kept, EvaluationRequest request) {
        boolean dropPayload = !request.options().includePayload() && kept.controlPointMetadata().containsKey(PAYLOAD);
        if (kept.value() != NO_VALUE && !dropPayload) {
            return kept;
        }
        Decision.Builder b = copy(kept, kept.value() == NO_VALUE ? request.defaultValue() : kept.value(), kept.reason());
        kept.controlPointMetadata().forEach((name, value) -> {
            if (!dropPayload || !PAYLOAD.equals(name)) {
                b.metadata(name, value);
            }
        });
        return b.build();
    }

    /**
     * {@code d}, when its value has the type of the read; else throws TypeMismatch. For last known
     * results and {@code forTarget} only: a single read of a new result never checked it, and a
     * minor version keeps that (RC-1).
     */
    static Decision checked(Decision d, EvaluationRequest request) {
        if (!Validation.matchesExpectedType(d.value(), request.type())) {
            throw new FireweaveException(ErrorKind.TypeMismatch);
        }
        return d;
    }

    /** A builder with everything of {@code d} but its metadata. */
    static Decision.Builder copy(Decision d, JsonValue value, String reason) {
        return Decision.builder(d.controlPointKey()).value(value).variant(d.variant()).reason(reason).error(d.error());
    }
}
