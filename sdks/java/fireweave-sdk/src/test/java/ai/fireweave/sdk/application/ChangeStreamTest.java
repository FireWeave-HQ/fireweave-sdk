package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.LifecycleState;
import ai.fireweave.sdk.domain.Mode;
import ai.fireweave.sdk.infrastructure.adapters.ChangeStream;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** What contracts/cache cannot say about the stream: a real connection, its end, and faulty data and functions. */
@Timeout(60)
class ChangeStreamTest {

    private static final EvaluationContext USER = EvaluationContext.builder().targetingKey("u-1").build();

    private final BlockingQueue<OutputStream> streams = new LinkedBlockingQueue<>();
    private final List<String> requests = Collections.synchronizedList(new ArrayList<>());
    private final AtomicInteger evaluateCalls = new AtomicInteger();
    private final CountDownLatch done = new CountDownLatch(1);
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private HttpServer server;

    @BeforeEach
    void start() throws IOException {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/control-points/stream", exchange -> {
            requests.add(exchange.getRequestMethod() + " " + exchange.getRequestHeaders().getFirst("Authorization") + " "
                    + exchange.getRequestHeaders().getFirst("Content-Type") + " "
                    + new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            exchange.getResponseHeaders().add("Content-Type", "text/event-stream; charset=utf-8");
            exchange.sendResponseHeaders(200, 0);
            OutputStream out = exchange.getResponseBody();
            send(out, ": ok\n\n");
            streams.add(out);
            try {
                done.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            exchange.close();
        });
        server.createContext("/v1/control-points/evaluate", exchange -> {
            exchange.getRequestBody().readAllBytes();
            byte[] answer = ("{\"decisions\":[{\"controlPointKey\":\"a\",\"found\":true,\"value\":"
                    + (evaluateCalls.incrementAndGet() > 1) + "}]}").getBytes(StandardCharsets.UTF_8);
            exchange.sendResponseHeaders(200, answer.length);
            exchange.getResponseBody().write(answer);
            exchange.close();
        });
        server.setExecutor(executor);
        server.start();
    }

    @AfterEach
    void stop() {
        done.countDown();
        server.stop(0);
        executor.shutdownNow();
    }

    private String url() {
        return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    private static void send(OutputStream out, String text) throws IOException {
        out.write(text.getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static void until(String what, BooleanSupplier condition) throws InterruptedException {
        long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        while (!condition.getAsBoolean()) {
            assertTrue(System.nanoTime() < end, "still not: " + what);
            Thread.sleep(5);
        }
    }

    private static boolean streamThreadLives() {
        return Thread.getAllStackTraces().keySet().stream().anyMatch(t -> t.getName().equals("fireweave-stream"));
    }

    @Test
    void aMessageOverARealConnectionBringsTheNewResultAndCloseEndsIt() throws Exception {
        FireweaveClient client = Fireweave.init(InitOptions.builder(Mode.REMOTE).apiKey("project-api-key_test")
                .apiUrl(url() + "/").refreshInterval(Duration.ofHours(1)).stream(true).build());
        OutputStream out = streams.poll(10, TimeUnit.SECONDS);
        assertEquals(List.of("POST Bearer project-api-key_test application/json {}"), requests);
        assertEquals(LifecycleState.READY, client.runtime().state());

        // Until the first byte has arrived, a result can become old one more time.
        Thread.sleep(200);
        assertEquals(false, client.controlPoints().getBooleanValue("a", true, USER));
        assertEquals(false, client.controlPoints().getBooleanValue("a", true, USER));
        assertEquals(1, evaluateCalls.get());

        // In two parts, in the middle of a line.
        send(out, "event: change\r\ndata: {\"keys\":[\"");
        Thread.sleep(50);
        send(out, "a\"],\"spreadMs\":2000}\r\n\r\n");
        until("the new value", () -> client.controlPoints().getBooleanValue("a", false, USER));
        assertEquals(2, evaluateCalls.get());

        client.close();
        until("the thread ended", () -> !streamThreadLives());
        until("the connection closed", () -> {
            try {
                send(out, ": keepalive\n\n");
                return false;
            } catch (IOException e) {
                return true;
            }
        });
    }

    @Test
    void anOpenStreamDoesNotKeepTheJvm() throws Exception {
        Process process = new ProcessBuilder(System.getProperty("java.home") + File.separator + "bin" + File.separator + "java",
                "-cp", System.getProperty("java.class.path"), Main.class.getName(), url())
                .redirectErrorStream(true).start();
        assertTrue(process.waitFor(20, TimeUnit.SECONDS), "the JVM does not exit");
        assertEquals("open", new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8).trim());
        assertEquals(0, process.exitValue());
        assertEquals(1, requests.size());
    }

    /** An app that opens a stream and returns from main without a shutdown. */
    static final class Main {
        public static void main(String[] args) throws Exception {
            CountDownLatch open = new CountDownLatch(1);
            Fireweave.Platform platform = new Fireweave.Platform();
            new ChangeStream(platform.streamClient(), args[0], "project-api-key_test", keys -> open.countDown(), () -> { },
                    line -> { }, platform.streamThread(), platform::nanos, platform::random).open();
            open.await();
            System.out.println("open");
        }
    }

    // ------------------------------------------------------------------ with a fake clock

    private final FakeFwServer fake = new FakeFwServer();
    private final FakeTimer timer = new FakeTimer();
    private final List<Collection<String>> changes = new ArrayList<>();
    private final List<String> lines = new ArrayList<>();

    private ChangeStream open(double random) {
        ChangeStream stream = new ChangeStream(fake, "http://127.0.0.1:1", "k", changes::add, () -> { }, line -> {
            lines.add(line);
            throw new IllegalStateException("a faulty log function");
        }, timer, timer::nanos, () -> random);
        stream.open();
        return stream;
    }

    @Test
    void onlyChangeEventsCountAndDataThatCannotBeReadMeansAll() {
        open(0);
        fake.sendToStream("event: other\ndata: {\"keys\":[\"a\"]}\n\nevent: change\ndata: {\"keys\":[\"a\",\n");
        fake.sendToStream("data: \"b\"]}\n\nevent:change\ndata:{\"spreadMs\":1}\n\nevent: change\ndata: <html>\n\ndata: {}\n\n");
        fake.sendToStream("event: change\ndata: {\"keys\":[1]}\n\n");
        assertEquals(Arrays.asList(null, List.of("a", "b"), null, null, null), changes);
    }

    @Test
    void aProxyThatEndsEachStreamAtOnceDoesNotMakeManyStreamsAndAFaultyLogDoesNotStopIt() {
        try {
            open(0);
            fake.endStream();
        } catch (IllegalStateException e) {
            // The fake runs the log function in this thread; the real thread keeps it.
        }
        for (int second = 0; second < 3_600; second++) {
            int before = fake.streams.get();
            timer.advance(1_000);
            if (fake.streams.get() > before) {
                fake.endStream();
            }
        }
        assertEquals(60, fake.streams.get(), 1);
        assertEquals(1, lines.size(), lines.toString());
    }

    @Test
    void closeLeavesNoTimerInEachState() {
        ChangeStream isOpen = open(0.5);
        isOpen.close();
        isOpen.close();
        assertEquals(0, timer.waiting());
        assertTrue(timer.isShutdown());
        assertEquals(1, fake.streams.get());
    }

    @Test
    void aConnectionWhoseHeadersComeAfterItsEndIsClosed() throws IOException {
        fake.streamAnswer = new ObjectMapper().readTree("{\"lateHeaders\":true}");
        ChangeStream stream = open(0.5);
        try {
            timer.advance(30_000);
        } catch (IllegalStateException e) {
            // The faulty log function, as above.
        }
        fake.lateHeaders.run();
        assertTrue(fake.streamCancelled.getAsBoolean(), "after 30 seconds without a byte");

        timer.advance(300_000);
        assertEquals(2, fake.streams.get());
        stream.close();
        fake.lateHeaders.run();
        assertTrue(fake.streamCancelled.getAsBoolean(), "after close");
    }

    @Test
    void after404NothingIsLeft() throws IOException {
        fake.streamAnswer = new ObjectMapper().readTree("{\"status\":404}");
        ChangeStream stream;
        try {
            stream = open(0.5);
            stream.close();
        } catch (IllegalStateException e) {
            // The faulty log function, as above.
        }
        assertEquals(0, timer.waiting());
        assertTrue(timer.isShutdown());
    }
}
