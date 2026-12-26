package ai.fireweave.sdk.domain;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Kind-carrying Fireweave exception. Messages are always secret-sanitized at construction;
 * the original cause is preserved for diagnostics (never serialized into decisions).
 *
 * <p>Thrown internally by adapters and validators. A control-point read never surfaces this to
 * callers: {@code FireweaveRuntime.evaluate} converts it into a default-valued error
 * {@link Decision} (defaults do not throw, spec/control-points.md "Return discipline").
 * Extension APIs convert it into a structured, non-throwing result.
 */
public class FireweaveException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    /**
     * What came back from fw-server when a call gave no result (spec/result-cache.md section 3).
     * The result cache decides with it; the public kind stays what it always was.
     *
     * <p>Internal: for the SDK itself. It can change in any release.
     */
    public enum Reply {
        /** No status: a timeout, no connection, or an end before the status. It is about the server. */
        NONE,
        /** A status, but no usable answer: a refusal, or a body that hangs, breaks or says nothing. */
        BAD,
        /** A 400: one bad target. */
        BAD_REQUEST,
        /** A good answer: the control point does not exist. */
        NOT_FOUND,
        /** The calling thread was interrupted. */
        CANCELLED
    }

    private final ErrorKind kind;
    private final Reply reply;
    /**
     * Overrides the kind's default OpenFeature code for documented subtypes
     * (InvalidContext -&gt; TARGETING_KEY_MISSING; runtime Configuration -&gt; GENERAL).
     */
    private final String openFeatureErrorCodeOverride;
    /** Extra controlPointMetadata to attach to error decisions (e.g. fireweave.quotaLimited). */
    private final Map<String, Object> decisionMetadata;

    public FireweaveException(ErrorKind kind) {
        this(kind, kind.defaultMessage(), null, null, null);
    }

    public FireweaveException(ErrorKind kind, String message) {
        this(kind, message, null, null, null);
    }

    public FireweaveException(ErrorKind kind, String message, Throwable cause) {
        this(kind, message, cause, null, null);
    }

    public FireweaveException(ErrorKind kind,
                              String message,
                              Throwable cause,
                              String openFeatureErrorCodeOverride,
                              Map<String, Object> decisionMetadata) {
        this(kind, message, cause, openFeatureErrorCodeOverride, decisionMetadata, null);
    }

    private FireweaveException(ErrorKind kind,
                               String message,
                               Throwable cause,
                               String openFeatureErrorCodeOverride,
                               Map<String, Object> decisionMetadata,
                               Reply reply) {
        super(Redaction.sanitize(message == null ? kind.defaultMessage() : message), cause);
        this.kind = Objects.requireNonNull(kind, "kind");
        this.openFeatureErrorCodeOverride = openFeatureErrorCodeOverride;
        this.decisionMetadata = decisionMetadata == null
                ? Collections.emptyMap()
                : Collections.unmodifiableMap(new LinkedHashMap<>(decisionMetadata));
        this.reply = reply;
    }

    /**
     * This error, as the end of a call to fw-server.
     *
     * <p>Internal: for the SDK itself. It can change in any release.
     */
    public FireweaveException withReply(Reply reply) {
        return copy(getMessage(), reply);
    }

    /**
     * This error with another message.
     *
     * <p>Internal: for the SDK itself. It can change in any release.
     */
    public FireweaveException withMessage(String message) {
        return copy(message, reply);
    }

    private FireweaveException copy(String message, Reply newReply) {
        return new FireweaveException(kind, message, getCause(), openFeatureErrorCodeOverride, decisionMetadata, newReply);
    }

    public ErrorKind kind() {
        return kind;
    }

    /**
     * What came back from fw-server, or null when no call was made.
     *
     * <p>Internal: for the SDK itself. It can change in any release.
     */
    public Reply reply() {
        return reply;
    }

    /** Effective OpenFeature error code string for this occurrence. */
    public String openFeatureErrorCode() {
        return openFeatureErrorCodeOverride != null ? openFeatureErrorCodeOverride : kind.openFeatureErrorCode();
    }

    /** Extra controlPointMetadata entries to merge into the error decision. Never null. */
    public Map<String, Object> decisionMetadata() {
        return decisionMetadata;
    }

    /** Missing targeting key: InvalidContext with the TARGETING_KEY_MISSING OF subtype. */
    public static FireweaveException targetingKeyMissing() {
        return new FireweaveException(ErrorKind.InvalidContext, "targeting key missing", null,
                "TARGETING_KEY_MISSING", null);
    }

    /** Quota-limited empty snapshot: ControlPointNotFound plus {@code fireweave.quotaLimited: true}. */
    public static FireweaveException quotaLimited() {
        Map<String, Object> meta = new LinkedHashMap<>();
        meta.put("fireweave.quotaLimited", true);
        return new FireweaveException(ErrorKind.ControlPointNotFound, ErrorKind.ControlPointNotFound.defaultMessage(), null,
                null, meta);
    }
}
