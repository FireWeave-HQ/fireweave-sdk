package ai.fireweave.sdk.start;

import ai.fireweave.sdk.application.CacheOptions;
import ai.fireweave.sdk.application.TargetControlPoints;
import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.domain.Mode;
import ai.fireweave.sdk.domain.Reasons;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.time.Duration;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** The options of the results in memory and {@code forTarget} through {@link Fw} (spec/result-cache.md). */
class StartResultsTest {

    private static final EvaluationContext USER = EvaluationContext.builder().targetingKey("u-1").build();
    private static final Duration REFRESH = Duration.ofSeconds(30);

    private final List<String> lines = new CopyOnWriteArrayList<>();
    private final List<String> requests = new CopyOnWriteArrayList<>();
    private volatile int status = 200;
    /** More items of {@code decisions}. */
    private volatile String more = "";
    private HttpServer server;

    @BeforeEach
    void reset() throws IOException {
        Fw.resetForTests(new HashMap<String, String>()::get, () -> "api-pod-1");
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/control-points/evaluate", exchange -> {
            String body = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
            requests.add(body);
            String key = body.contains("fireweave-verify") ? "{\"controlPointKey\":\"fireweave-verify\",\"found\":false}"
                    : "{\"controlPointKey\":\"a\",\"value\":true,\"found\":true}";
            byte[] answer = ("{\"decisions\":[" + key + more + "]}").getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(status, answer.length);
            exchange.getResponseBody().write(answer);
            exchange.close();
        });
        server.start();
    }

    @AfterEach
    void tearDown() {
        Fw.resetForTests(null, null);
        server.stop(0);
    }

    private StartOptions.Builder remote() {
        return StartOptions.builder().key("project-api-key_results")
                .url("http://127.0.0.1:" + server.getAddress().getPort()).log(lines::add);
    }

    @Test
    void manyReadsAreOneCallOnlyWithARefreshInterval() {
        Fw.start(remote().refreshInterval(REFRESH).build());
        for (int n = 0; n < 5; n++) {
            assertTrue(Fw.controlPoints().getBooleanValue("a", false, USER));
        }
        assertEquals(1, requests.size());
    }

    @Test
    void forTargetSendsNoKeysAndItsReadsMakeNoCall() {
        Fw.start(remote().build());
        TargetControlPoints cp = Fw.controlPoints().forTarget(USER);
        assertTrue(cp.getBooleanValue("a", false));
        assertEquals(Reasons.TARGETING_MATCH, cp.getBooleanDetails("a", false).reason());
        assertEquals("x", cp.getStringValue("b", "x"));
        assertEquals(1.5, cp.getNumberValue("b", 1.5));
        assertEquals(JsonValue.of("x"), cp.getStringDetails("a", "x").value());
        assertEquals(ErrorKind.TypeMismatch, cp.getStringDetails("a", "x").error().kind());
        assertEquals(ErrorKind.TypeMismatch, cp.getObjectDetails("a", null).error().kind(), "as evaluate does");
        assertEquals(List.of("{\"targetingKey\":\"u-1\"}"), requests);
    }

    @Test
    void aVeryDeepValueNeverThrowsAndTheLastKnownResultsStay() {
        Fw.start(remote().build());
        assertTrue(Fw.controlPoints().forTarget(USER).getBooleanValue("a", false));
        more = ",{\"controlPointKey\":\"deep\",\"found\":true,\"value\":" + "[".repeat(100_000) + "]".repeat(100_000) + "}";
        Decision d = Fw.controlPoints().forTarget(USER).getBooleanDetails("a", false);
        assertEquals(Reasons.STALE, d.reason());
        assertTrue(d.value().asBoolean());
        assertEquals(ErrorKind.MalformedResponse,
                Fw.controlPoints().getObjectDetails("deep", JsonValue.ofObject(Map.of()), USER).error().kind());
    }

    /** Each depth from "good" to "not readable": the parser, the size and the text of a value have different limits. */
    @Test
    void noDepthThrows() {
        Fw.start(remote().build());
        for (int depth = 1_000; depth < 40_000; depth += 1_500) {
            more = ",{\"controlPointKey\":\"deep\",\"found\":true,\"value\":" + "[".repeat(depth) + "]".repeat(depth)
                    + ",\"payload\":" + "[".repeat(depth) + "]".repeat(depth) + "}";
            assertTrue(Fw.controlPoints().getBooleanValue("a", false, USER));
            assertTrue(Fw.controlPoints().forTarget(USER).getBooleanValue("a", false), "depth " + depth);
            Fw.controlPoints().getObjectValue("deep", JsonValue.ofObject(Map.of()), USER);
        }
    }

    @Test
    void aRemoteValueOfTheWrongTypeGivesTheDefaultWithTypeMismatch() {
        Fw.start(remote().build()); // "a" is true
        Decision d = Fw.controlPoints().getStringDetails("a", "x", USER);
        assertEquals(JsonValue.of("x"), d.value());
        assertEquals(Reasons.ERROR, d.reason());
        assertEquals(ErrorKind.TypeMismatch, d.error().kind());
        assertEquals(ErrorKind.TypeMismatch, Fw.controlPoints().getNumberDetails("a", 1, USER).error().kind());
        assertEquals(ErrorKind.TypeMismatch,
                Fw.controlPoints().getObjectDetails("a", JsonValue.ofObject(Map.of()), USER).error().kind());
        assertEquals("x", Fw.controlPoints().getStringValue("a", "x", USER));
        assertEquals(4, requests.size());

        assertEquals(ErrorKind.TypeMismatch, Fw.controlPoints().getObjectDetails("a", null, USER).error().kind());
        assertEquals(4, requests.size(), "a null default is refused before the call, as in 3.1");
    }

    @Test
    void theTargetHasTheNineReadMethodsWithoutTheContext() throws IOException {
        Path root = Paths.get("").toAbsolutePath();
        while (!Files.exists(root.resolve("conformance/surface"))) {
            root = root.getParent();
        }
        JsonNode surface = new ObjectMapper().readTree(root.resolve("conformance/surface/control-points.surface.json").toFile());
        assertEquals(9, surface.get("methods").size());
        for (JsonNode method : surface.get("methods")) {
            String name = method.get("name").asText();
            assertTrue(Arrays.stream(TargetControlPoints.class.getMethods())
                    .anyMatch(m -> m.getName().equals(name) && m.getParameterCount() == method.get("args").size() - 1), name);
        }
    }

    @Test
    void forTargetInLocalModeReadsTheLocalValues() {
        Fw.start(StartOptions.builder().mode(Mode.LOCAL).log(lines::add)
                .controlPoints(Fw.defineControlPoints(Map.of("a", LocalControlPoint.local(true, "a")))).build());
        TargetControlPoints cp = Fw.controlPoints().forTarget(USER);
        assertEquals(Reasons.STATIC, cp.getBooleanDetails("a", false).reason());
        assertEquals(Reasons.DEFAULT, cp.getBooleanDetails("b", false).reason());
        assertEquals(1, lines.stream().filter(l -> l.contains("\"b\" is not in your control points")).count());
    }

    @Test
    void forTargetNeverThrows() {
        assertEquals(ErrorKind.Configuration, Fw.controlPoints().forTarget(USER).getBooleanDetails("a", false).error().kind());
        Fw.start(remote().build());
        assertEquals(ErrorKind.InvalidContext, Fw.controlPoints().forTarget(null).getBooleanDetails("a", false).error().kind());
        Fw.shutdown();
        assertEquals(ErrorKind.AlreadyClosed, Fw.controlPoints().forTarget(USER).getBooleanDetails("a", false).error().kind());
    }

    @Test
    void aFailedCallThatGivesTheLastKnownResultStillShowsInTheStatusAndTheLog() {
        Fw.start(remote().build());
        Fw.controlPoints().getBooleanValue("a", false, USER);
        status = 503;
        Decision d = Fw.controlPoints().getBooleanDetails("a", false, USER);
        assertEquals(Reasons.STALE, d.reason());
        assertEquals(Map.of("fireweave.fromCache", true), d.controlPointMetadata());
        assertEquals(ErrorKind.BackendUnavailable, Fw.status().lastErrorKind());
        assertEquals(1, lines.size(), lines.toString());
        assertTrue(lines.get(0).contains("the last known results, or their defaults where there is none"), lines.get(0));
        status = 429;
        assertTrue(Fw.controlPoints().forTarget(USER).getBooleanValue("a", false));
        assertEquals(ErrorKind.RateLimited, Fw.status().lastErrorKind());
    }

    /** The log function of the app runs while a failed call is reported, or while a start warns. */
    @Test
    @Timeout(20)
    void aLogFunctionCanReadTheSameControlPointOrShutDown() throws Exception {
        List<Runnable> reads = List.of(() -> Fw.controlPoints().getBooleanDetails("a", false, USER),
                () -> Fw.controlPoints().forTarget(USER).getBooleanDetails("a", false));
        List<Runnable> inTheLog = List.of(reads.get(0), reads.get(1), Fw::shutdown, () -> inAnotherThread(reads.get(0)),
                () -> inAnotherThread(reads.get(1)), () -> inAnotherThread(Fw::shutdown));
        status = 503;
        for (Runnable read : reads) {
            for (Runnable log : inTheLog) {
                Fw.resetForTests(new HashMap<String, String>()::get, () -> "api-pod-1");
                AtomicInteger logged = new AtomicInteger();
                Fw.start(remote().refreshInterval(REFRESH).log(line -> {
                    logged.incrementAndGet();
                    log.run();
                }).build());
                read.run();
                assertEquals(1, logged.get());
            }
        }
        for (Runnable log : inTheLog) {
            Fw.resetForTests(new HashMap<String, String>()::get, () -> "api-pod-1");
            AtomicInteger logged = new AtomicInteger();
            Fw.start(remote().stream(true).refreshInterval(Duration.ZERO).log(line -> {
                if (logged.incrementAndGet() == 1) {
                    log.run();
                }
            }).build());
            assertTrue(logged.get() > 0);
        }
    }

    private static void inAnotherThread(Runnable work) {
        Thread thread = new Thread(work);
        thread.start();
        try {
            thread.join(3_000);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        if (thread.isAlive()) {
            throw new AssertionError("hangs"); // an Error: the SDK catches only a RuntimeException of the log
        }
    }

    @Test
    void verifyAlwaysAsksFwServer() {
        Fw.start(remote().refreshInterval(REFRESH).build());
        assertTrue(Fw.verify().ok());
        assertTrue(Fw.verify().ok());
        assertEquals(2, requests.size());
        assertTrue(Fw.controlPoints().getBooleanValue("a", false, USER));

        status = 401;
        assertEquals(ErrorKind.Authentication, Fw.verify().errorKind());
        assertEquals(ErrorKind.Authentication, Fw.status().lastErrorKind());
        assertFalse(Fw.controlPoints().getBooleanValue("a", false, USER), "a refused key deletes the results");
        assertEquals(5, requests.size());
    }

    @Test
    void aValueOutsideItsLimitsFailsTheStartInEachMode() {
        FireweaveException e = assertThrows(FireweaveException.class,
                () -> Fw.start(remote().refreshInterval(Duration.ofSeconds(1)).build()));
        assertEquals(ErrorKind.Configuration, e.kind());
        assertTrue(e.getMessage().contains("refreshInterval"), e.getMessage());
        assertThrows(FireweaveException.class, () -> Fw.start(StartOptions.builder().mode(Mode.LOCAL).log(lines::add)
                .cache(CacheOptions.builder().maxEntries(0).build()).build()));
        Map<String, Duration> noKey = new HashMap<>();
        noKey.put(null, null);
        assertThrows(FireweaveException.class,
                () -> Fw.start(remote().cache(CacheOptions.builder().maxAgeFor(noKey).build()).build()));
    }

    @Test
    void otherResultOptionsAreADifferentConfigurationAndTheDefaultsWrittenOutAreNot() {
        Fw.start(remote().build());
        assertDoesNotThrow(() -> Fw.start(remote().refreshInterval(Duration.ZERO).cache(CacheOptions.defaults()).build()));
        FireweaveException e = assertThrows(FireweaveException.class,
                () -> Fw.start(remote().refreshInterval(REFRESH).build()));
        assertTrue(e.getMessage().contains("(refreshInterval)"), e.getMessage());
        assertThrows(FireweaveException.class,
                () -> Fw.start(remote().cache(CacheOptions.builder().maxEntries(5).build()).build()));
    }

    @Test
    void streamAloneIsTheSameAsStreamWith30SecondsAndNotAsStreamWithZero() {
        Fw.start(remote().stream(true).build());
        assertDoesNotThrow(() -> Fw.start(remote().stream(true).refreshInterval(REFRESH).build()));
        assertThrows(FireweaveException.class, () -> Fw.start(remote().stream(true).refreshInterval(Duration.ZERO).build()));
        assertThrows(FireweaveException.class, () -> Fw.start(remote().refreshInterval(REFRESH).build()));
    }

    @Test
    void anOldFwServerWithoutTheStreamIsOneLineAndNoFailure() throws InterruptedException {
        Fw.start(remote().stream(true).build()); // this server answers 404 on the stream route
        for (int n = 0; n < 1_000 && lines.isEmpty(); n++) {
            Thread.sleep(5);
        }
        assertEquals(1, lines.size(), lines.toString());
        assertTrue(lines.get(0).contains("No change stream from fw-server (HTTP 404)"), lines.get(0));
        assertTrue(Fw.controlPoints().getBooleanValue("a", false, USER));
        assertEquals(StartState.READY, Fw.status().state());
        assertNull(Fw.status().lastErrorKind());
        Fw.shutdown();
        Fw.start(remote().stream(true).build());
        Thread.sleep(300);
        assertEquals(1, lines.size(), "once for the life of the process");
    }

    @Test
    void streamWithZeroOpensNoStreamAndSaysSoOnce() {
        Fw.start(remote().stream(true).refreshInterval(Duration.ZERO).build());
        Fw.controlPoints().getBooleanValue("a", false, USER);
        Fw.controlPoints().getBooleanValue("a", false, USER);
        assertEquals(2, requests.size());
        assertEquals(1, lines.size(), lines.toString());
        assertTrue(lines.get(0).contains("refreshInterval of zero"), lines.get(0));
    }
}
