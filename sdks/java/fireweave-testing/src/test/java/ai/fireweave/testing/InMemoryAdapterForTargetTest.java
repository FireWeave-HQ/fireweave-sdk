package ai.fireweave.testing;

import ai.fireweave.sdk.application.FireweaveClient;
import ai.fireweave.sdk.application.FireweaveConfig;
import ai.fireweave.sdk.application.FireweaveRuntime;
import ai.fireweave.sdk.application.TargetControlPoints;
import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.FlagType;
import ai.fireweave.sdk.domain.JsonValue;
import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** docs/testing.md: {@code forTarget} works offline with the {@link InMemoryAdapter}. */
class InMemoryAdapterForTargetTest {

    private static final EvaluationContext USER = EvaluationContext.builder().targetingKey("u-1").build();

    private static FireweaveClient client(InMemoryAdapter adapter) throws Exception {
        FireweaveRuntime runtime = new FireweaveRuntime(FireweaveConfig.builder().build(), adapter);
        runtime.initialize();
        return new FireweaveClient(runtime);
    }

    private static InMemoryAdapter adapter() {
        InMemoryAdapter.FlagDefinition on = new InMemoryAdapter.FlagDefinition();
        on.type = FlagType.BOOLEAN;
        on.enabled = true;
        on.variant = "on";
        on.value = JsonValue.of(true);
        on.matchTargetingKey = "u-1";
        return new InMemoryAdapter(Map.of("a", on));
    }

    @Test
    void readsAnswerLikeSingleReadsWithOneResolve() throws Exception {
        InMemoryAdapter adapter = adapter();
        TargetControlPoints user = client(adapter).controlPoints().forTarget(USER);

        assertTrue(user.getBooleanValue("a", false));
        assertEquals("default", user.getStringValue("a", "default"));
        assertEquals(ErrorKind.ControlPointNotFound.name(), errorKind(user.getBooleanDetails("missing", false)));
        assertEquals(1, adapter.resolveCount());
        assertFalse(client(adapter()).controlPoints()
                .forTarget(EvaluationContext.builder().targetingKey("u-2").build()).getBooleanValue("a", false));
    }

    @Test
    void laterChangesDoNotReachAnEarlierResult() throws Exception {
        InMemoryAdapter adapter = adapter();
        FireweaveClient client = client(adapter);
        TargetControlPoints before = client.controlPoints().forTarget(USER);

        adapter.setFlags(Map.of());
        adapter.setFault(new FireweaveException(ErrorKind.Network));

        assertTrue(before.getBooleanValue("a", false));
        assertEquals(ErrorKind.Network.name(),
                errorKind(client.controlPoints().forTarget(USER).getBooleanDetails("a", false)));
    }

    private static String errorKind(Decision d) {
        return String.valueOf(d.controlPointMetadata().get("fireweave.errorKind"));
    }
}
