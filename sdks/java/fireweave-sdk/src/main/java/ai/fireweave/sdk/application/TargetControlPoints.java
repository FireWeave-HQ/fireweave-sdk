package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.FlagType;
import ai.fireweave.sdk.domain.JsonValue;

/**
 * All control points of one target, from one call
 * ({@link FireweaveClient.ControlPoints#forTarget}): the nine read methods without a context. They
 * answer at once and never throw. Their values never change, so one page never shows two values of
 * one control point. Safe for use by many threads.
 */
public final class TargetControlPoints {

    private final TargetResults results;

    TargetControlPoints(TargetResults results) {
        this.results = results;
    }

    /** Detailed evaluation; never throws (defaults degrade with reason=ERROR). */
    public Decision evaluate(String controlPointKey, FlagType type, JsonValue defaultValue, EvaluationOptions options) {
        FireweaveException invalid = FireweaveRuntime.invalidRead(controlPointKey, type, defaultValue);
        if (invalid != null) {
            return FireweaveRuntime.errorDecision(controlPointKey, defaultValue, invalid);
        }
        return FireweaveRuntime.decide(request -> RemoteTargetResults.checked(results.evaluate(request), request),
                new EvaluationRequest(controlPointKey, type, defaultValue, EvaluationContext.empty(), options));
    }

    public boolean getBooleanValue(String controlPointKey, boolean defaultValue) {
        JsonValue v = getBooleanDetails(controlPointKey, defaultValue).value();
        return v.kind() == JsonValue.Kind.BOOLEAN ? v.asBoolean() : defaultValue;
    }

    public String getStringValue(String controlPointKey, String defaultValue) {
        JsonValue v = getStringDetails(controlPointKey, defaultValue).value();
        return v.kind() == JsonValue.Kind.STRING ? v.asString() : defaultValue;
    }

    public double getNumberValue(String controlPointKey, double defaultValue) {
        JsonValue v = getNumberDetails(controlPointKey, defaultValue).value();
        return v.kind() == JsonValue.Kind.NUMBER ? v.asNumber().doubleValue() : defaultValue;
    }

    public JsonValue getObjectValue(String controlPointKey, JsonValue defaultValue) {
        JsonValue v = getObjectDetails(controlPointKey, defaultValue).value();
        boolean isObject = v.kind() == JsonValue.Kind.OBJECT || v.kind() == JsonValue.Kind.ARRAY;
        return isObject || defaultValue == null ? v : defaultValue;
    }

    public Decision getBooleanDetails(String controlPointKey, boolean defaultValue) {
        return evaluate(controlPointKey, FlagType.BOOLEAN, JsonValue.of(defaultValue), null);
    }

    public Decision getStringDetails(String controlPointKey, String defaultValue) {
        return evaluate(controlPointKey, FlagType.STRING, JsonValue.of(defaultValue), null);
    }

    public Decision getNumberDetails(String controlPointKey, double defaultValue) {
        return evaluate(controlPointKey, FlagType.NUMBER, JsonValue.of(defaultValue), null);
    }

    public Decision getObjectDetails(String controlPointKey, JsonValue defaultValue) {
        return evaluate(controlPointKey, FlagType.OBJECT, defaultValue == null ? JsonValue.ofNull() : defaultValue, null);
    }
}
