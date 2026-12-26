package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.FlagType;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.domain.Mode;
import ai.fireweave.sdk.infrastructure.adapters.FireweaveRemoteAdapter;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;

import java.io.IOException;
import java.net.http.HttpClient;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Collectors;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * The shared result cache and stream suite (contracts/cache/, spec/result-cache.md) on Java. Each
 * case runs a real client against {@link FakeFwServer}, with a fake clock and a fixed random
 * number. Writes {@code target/compatibility-report.cache.java.json} (gitignored). Node's reference
 * runner: sdks/node/test/unit/cache-contracts.test.ts.
 */
class CacheContractsTest {

    private static final String LANG = "java";
    private static final ObjectMapper JSON = new ObjectMapper();

    /**
     * Cases whose expectation is not what the published Java 3.1.1 does, by "fixture/case". Java
     * keeps its 3.1 result (RC-1, RC-11), so they fail; the report says so. Each must still fail:
     * a case that passes must leave this list.
     */
    private static final Map<String, String> KNOWN_GAPS = Map.of(
            "unchanged-3.1/a-wrong-type-gives-the-default",
            "Java 3.1.1 does not check the type of a remote value: the details form gives it as it is",
            "cache-no-result/without-a-last-known-result",
            "Java 3.1.1 gives MalformedResponse for a body that is the JSON null, not Internal");

    private static final Map<String, ObjectNode> REPORT = new LinkedHashMap<>();

    private static Path contractsDir() {
        Path p = Paths.get("").toAbsolutePath();
        while (p != null && !Files.exists(p.resolve("contracts").resolve("cache"))) {
            p = p.getParent();
        }
        assertNotNull(p, "repo root with contracts/cache not found");
        return p.resolve("contracts").resolve("cache");
    }

    @TestFactory
    Stream<DynamicTest> cacheFixtures() throws IOException {
        List<Path> files;
        try (Stream<Path> list = Files.list(contractsDir())) {
            files = list.filter(f -> f.toString().endsWith(".json") && !f.toString().endsWith("-fixture.schema.json"))
                    .sorted().collect(Collectors.toList());
        }
        List<DynamicTest> tests = new ArrayList<>();
        for (Path file : files) {
            JsonNode fixture = JSON.readTree(file.toFile());
            String id = fixture.get("id").asText();
            boolean applies = "pass".equals(fixture.get("compatibility").get(LANG).asText());
            ObjectNode row = JSON.createObjectNode().put("fixtureId", id)
                    .put("status", applies ? "pass" : "not-applicable").put("message", "");
            ArrayNode cases = row.putArray("cases");
            REPORT.put(id, row);
            if (!applies) {
                continue;
            }
            for (JsonNode c : fixture.get("cases")) {
                String name = c.get("name").asText();
                tests.add(DynamicTest.dynamicTest(id + ": " + name, () -> {
                    Throwable failure = null;
                    try {
                        new Case(c).run();
                    } catch (Throwable t) {
                        failure = t;
                        row.put("status", "fail").put("message", row.get("message").asText() + name + ": " + t.getMessage() + "; ");
                    }
                    cases.addObject().put("name", name).put("status", failure == null ? "pass" : "fail");
                    String gap = KNOWN_GAPS.get(id + "/" + name);
                    if (gap != null) {
                        assertNotNull(failure, "this case passes now: remove it from KNOWN_GAPS");
                        assumeTrue(false, "known gap: " + gap);
                    }
                    if (failure != null) {
                        throw failure;
                    }
                }));
            }
        }
        assertTrue(REPORT.values().stream().filter(r -> "pass".equals(r.get("status").asText())).count() >= 24);
        return tests.stream();
    }

    @AfterAll
    static void writeReport() throws IOException {
        ObjectNode report = JSON.createObjectNode().put("language", LANG).put("suite", "cache");
        report.putArray("results").addAll(REPORT.values());
        Files.createDirectories(Paths.get("target"));
        JSON.writerWithDefaultPrettyPrinter()
                .writeValue(Paths.get("target", "compatibility-report.cache.java.json").toFile(), report);
    }

    /** One case, with its own client, server and clock. */
    private static final class Case {
        private final JsonNode c;
        private final FakeFwServer server = new FakeFwServer();
        private final FakeTimer timer = new FakeTimer();
        private final AtomicInteger logLines = new AtomicInteger();
        private final Map<String, TargetControlPoints> targets = new HashMap<>();
        private FireweaveClient client;

        Case(JsonNode c) {
            this.c = c;
        }

        private FireweaveClient start() {
            InitOptions.Builder b = InitOptions.builder(Mode.REMOTE)
                    .apiKey("project-api-key_test").apiUrl("http://127.0.0.1:3901")
                    .log(line -> logLines.incrementAndGet());
            JsonNode options = c.path("options");
            if (options.has("refreshIntervalMs")) {
                b.refreshInterval(ms(options.get("refreshIntervalMs")));
            }
            b.stream(options.path("stream").asBoolean());
            if (options.has("cache")) {
                JsonNode cache = options.get("cache");
                CacheOptions.Builder limits = CacheOptions.builder();
                if (cache.has("maxAgeMs")) {
                    limits.maxAge(ms(cache.get("maxAgeMs")));
                }
                Map<String, Duration> maxAgeFor = new HashMap<>();
                cache.path("maxAgeForMs").fields().forEachRemaining(e -> maxAgeFor.put(e.getKey(), ms(e.getValue())));
                limits.maxAgeFor(maxAgeFor);
                if (cache.has("maxEntries")) {
                    limits.maxEntries(cache.get("maxEntries").asInt());
                }
                if (cache.has("maxBytes")) {
                    limits.maxBytes(cache.get("maxBytes").asLong());
                }
                b.cache(limits.build());
            }
            return Fireweave.init(b.build(), new Fireweave.Platform() {
                @Override
                FireweaveRemoteAdapter adapter() {
                    return new FireweaveRemoteAdapter(server);
                }

                @Override
                long nanos() {
                    return timer.nanos();
                }

                @Override
                HttpClient streamClient() {
                    return server;
                }

                @Override
                ScheduledExecutorService streamThread() {
                    return timer;
                }

                @Override
                double random() {
                    return c.path("random").asDouble();
                }
            });
        }

        private static Duration ms(JsonNode n) {
            return Duration.ofMillis(n.asLong());
        }

        void run() throws Exception {
            if (c.has("expectStart")) {
                FireweaveException e = assertThrows(FireweaveException.class, this::start);
                assertEquals(c.get("expectStart").get("errorKind").asText(), e.kind().name());
                for (JsonNode name : c.get("expectStart").get("mentions")) {
                    assertTrue(e.getMessage().toLowerCase(Locale.ROOT).contains(name.asText().toLowerCase(Locale.ROOT)),
                            e.getMessage() + " names " + name);
                }
                return;
            }
            try {
                int n = 0;
                for (JsonNode step : c.get("steps")) {
                    run(step, "step " + ++n + " (" + step.get("do").asText() + ")");
                }
            } finally {
                if (client != null) {
                    client.close();
                }
            }
        }

        private void run(JsonNode step, String label) throws Exception {
            int calls = server.calls.get();
            int streams = server.streams.get();
            int lines = logLines.get();
            String what = step.get("do").asText();
            // The first `advance` counts what start did, so the client starts in the first step that needs it.
            if (client == null && List.of("read", "forTarget", "advance").contains(what)) {
                client = start();
            }
            List<Decision> got = List.of();
            switch (what) {
                case "answer":
                    if (!step.has("targetingKey") && !step.has("key")) {
                        server.answers.clear();
                    }
                    server.answers.put(step.has("targetingKey") ? "target " + step.get("targetingKey").asText()
                            : step.has("key") ? "key " + step.get("key").asText() : "", step);
                    break;
                case "stream-answer":
                    server.streamAnswer = step;
                    break;
                case "stream-message":
                    ObjectNode message = JSON.createObjectNode().put("spreadMs", step.get("spreadMs").asInt());
                    if (step.has("keys")) {
                        message.set("keys", step.get("keys"));
                    }
                    server.sendToStream("event: change\ndata: " + message + "\n\n");
                    break;
                case "stream-heartbeat":
                    server.sendToStream(": keepalive\n\n");
                    break;
                case "stream-end":
                    server.endStream();
                    break;
                case "advance":
                    timer.advance(step.get("ms").asLong());
                    break;
                case "forTarget":
                    repeat(step, () -> {
                        TargetControlPoints target = client.controlPoints().forTarget(context(step.get("context")));
                        synchronized (targets) {
                            return targets.put(step.get("as").asText(), target);
                        }
                    });
                    break;
                case "read":
                    got = read(step);
                    break;
                default:
                    fail("unknown step " + what);
            }
            JsonNode expect = step.path("expect");
            for (Decision d : got) {
                check(label, expect, d);
            }
            count(label, expect, "calls", server.calls.get() - calls);
            count(label, expect, "streams", server.streams.get() - streams);
            count(label, expect, "logLines", logLines.get() - lines);
            if (expect.has("requestedKeys")) {
                List<String> keys = new ArrayList<>();
                expect.get("requestedKeys").forEach(k -> keys.add(k.asText()));
                assertEquals(keys, server.requestedKeys, label + ": requestedKeys");
            }
        }

        private List<Decision> read(JsonNode step) throws Exception {
            String key = step.get("key").asText();
            FlagType type = FlagType.fromCanonical(step.get("type").asText());
            JsonValue fallback = value(step.get("default"));
            if (step.has("on")) {
                TargetControlPoints target = targets.get(step.get("on").asText());
                return repeat(step, () -> target.evaluate(key, type, fallback, null));
            }
            if (step.has("contexts")) {
                List<Callable<Decision>> reads = new ArrayList<>();
                for (JsonNode context : step.get("contexts")) {
                    reads.add(() -> client.controlPoints().evaluate(key, type, fallback, context(context), null));
                }
                List<Decision> all = new ArrayList<>();
                for (int i = 0; i < step.path("times").asInt(1); i++) {
                    all.addAll(atTheSameTime(reads));
                }
                return all;
            }
            return repeat(step, () -> client.controlPoints().evaluate(key, type, fallback, context(step.get("context")), null));
        }

        private <T> List<T> repeat(JsonNode step, Callable<T> once) throws Exception {
            int times = step.path("times").asInt(1);
            if (step.has("together")) {
                return atTheSameTime(java.util.Collections.nCopies(times, once));
            }
            List<T> all = new ArrayList<>();
            for (int i = 0; i < times; i++) {
                all.add(once.call());
            }
            return all;
        }

        /** Each in its own thread; no call has an answer before every thread waits for one. */
        private <T> List<T> atTheSameTime(List<Callable<T>> reads) throws Exception {
            server.gate = new CountDownLatch(1);
            List<FutureTask<T>> tasks = new ArrayList<>();
            List<Thread> threads = new ArrayList<>();
            for (Callable<T> read : reads) {
                FutureTask<T> task = new FutureTask<>(read);
                tasks.add(task);
                Thread thread = new Thread(task);
                threads.add(thread);
                thread.start();
            }
            for (Thread thread : threads) {
                while (thread.getState() != Thread.State.WAITING && thread.getState() != Thread.State.TERMINATED) {
                    Thread.sleep(1);
                }
            }
            server.gate.countDown();
            server.gate = null;
            List<T> all = new ArrayList<>();
            for (FutureTask<T> task : tasks) {
                all.add(task.get(10, TimeUnit.SECONDS));
            }
            return all;
        }

        private static void count(String label, JsonNode expect, String field, int got) {
            if (expect.has(field)) {
                assertEquals(expect.get(field).asInt(), got, label + ": " + field);
            }
        }

        private static void check(String label, JsonNode expect, Decision d) {
            if (expect.has("value")) {
                assertEquals(value(expect.get("value")), d.value(), label + ": value");
            }
            if (expect.has("reason")) {
                assertEquals(expect.get("reason").asText(), d.reason(), label + ": reason");
            }
            if (expect.has("errorKind")) {
                ErrorKind kind = d.error() == null ? null : d.error().kind();
                assertEquals(expect.get("errorKind").asText(), String.valueOf(kind), label + ": errorKind");
            }
            if (expect.has("messageContains")) {
                assertTrue(d.error().message().contains(expect.get("messageContains").asText()), label + ": " + d.error());
            }
        }

        private static EvaluationContext context(JsonNode n) {
            EvaluationContext.Builder b = EvaluationContext.builder();
            if (n != null && n.has("targetingKey")) {
                b.targetingKey(n.get("targetingKey").asText());
            }
            if (n != null) {
                n.path("attributes").fields().forEachRemaining(e -> b.attribute(e.getKey(), value(e.getValue())));
            }
            return b.build();
        }

        private static JsonValue value(JsonNode n) {
            if (n.isArray()) {
                List<JsonValue> items = new ArrayList<>();
                n.forEach(item -> items.add(value(item)));
                return JsonValue.ofArray(items);
            }
            if (n.isObject()) {
                Map<String, JsonValue> fields = new LinkedHashMap<>();
                n.fields().forEachRemaining(e -> fields.put(e.getKey(), value(e.getValue())));
                return JsonValue.ofObject(fields);
            }
            return n.isNull() ? JsonValue.ofNull() : n.isBoolean() ? JsonValue.of(n.booleanValue())
                    : n.isNumber() ? JsonValue.of(n.numberValue()) : JsonValue.of(n.asText());
        }
    }
}
