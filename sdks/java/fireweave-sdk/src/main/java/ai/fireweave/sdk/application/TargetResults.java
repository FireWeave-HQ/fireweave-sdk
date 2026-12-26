package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.FireweaveException;

/** The answers for all control points of one target, from one call ({@link BackendAdapter#evaluateAll}). */
public interface TargetResults {

    /** Answers one read, without a call. Throws like {@link BackendAdapter#evaluate}. */
    Decision evaluate(EvaluationRequest request) throws FireweaveException;
}
