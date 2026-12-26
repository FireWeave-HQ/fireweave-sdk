package ai.fireweave.sdk;

import ai.fireweave.sdk.application.EvaluationRequest;
import ai.fireweave.sdk.application.FireweaveConfig;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.FireweaveException.Reply;
import ai.fireweave.sdk.domain.FlagType;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.infrastructure.adapters.FireweaveRemoteAdapter;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * How a call over a real socket ends (spec/result-cache.md RC-15): no status came back, or a bad
 * answer did. And the time limit of a call includes the body.
 */
@Timeout(60)
class RemoteCallEndsTest {

    private static final int LIMIT_MS = 1_000;

    private ServerSocket server;
    /** What fw-server sends to each request before it stays silent or closes. */
    private volatile String sends = "";
    private volatile boolean closes;
    private final CountDownLatch clientClosed = new CountDownLatch(1);

    @BeforeEach
    void start() throws IOException {
        server = new ServerSocket(0, 50, InetAddress.getLoopbackAddress());
        Thread accept = new Thread(() -> {
            while (!server.isClosed()) {
                try {
                    Socket socket = server.accept();
                    Thread serve = new Thread(() -> serve(socket));
                    serve.setDaemon(true);
                    serve.start();
                } catch (IOException e) {
                    return;
                }
            }
        });
        accept.setDaemon(true);
        accept.start();
    }

    private void serve(Socket socket) {
        try (socket) {
            InputStream in = socket.getInputStream();
            byte[] buffer = new byte[8192];
            StringBuilder request = new StringBuilder();
            while (!request.toString().endsWith("}")) {
                request.append(new String(buffer, 0, in.read(buffer), StandardCharsets.UTF_8));
            }
            socket.getOutputStream().write(sends.getBytes(StandardCharsets.UTF_8));
            if (!closes && in.read() == -1) {
                clientClosed.countDown();
            }
        } catch (IOException | RuntimeException e) {
            clientClosed.countDown();
        }
    }

    @AfterEach
    void stop() throws IOException {
        server.close();
    }

    private FireweaveException end(String sends, boolean closes) {
        this.sends = sends;
        this.closes = closes;
        FireweaveRemoteAdapter adapter = new FireweaveRemoteAdapter();
        adapter.initialize(FireweaveConfig.builder().host("http://127.0.0.1:" + server.getLocalPort())
                .projectApiKey("project-api-key_test").requestTimeoutMs(LIMIT_MS).build());
        long start = System.nanoTime();
        FireweaveException e = assertThrows(FireweaveException.class, () -> adapter.evaluate(new EvaluationRequest(
                "a", FlagType.BOOLEAN, JsonValue.of(false),
                EvaluationContext.builder().targetingKey("u-1").build(), null)));
        long tookMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
        assertTrue(tookMs < 5 * LIMIT_MS, "took " + tookMs + " ms");
        return e;
    }

    private static void check(ErrorKind kind, Reply reply, FireweaveException e) {
        assertEquals(kind + " " + reply, e.kind() + " " + e.reply());
    }

    @Test
    void noAnswer() {
        check(ErrorKind.Network, Reply.NONE, end("", true));
        check(ErrorKind.Timeout, Reply.NONE, end("", false));
    }

    @Test
    void aBodyThatHangsEndsAtTheLimitOfTheCallAndClosesTheConnection() throws Exception {
        check(ErrorKind.Timeout, Reply.BAD, end("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{\"dec", false));
        assertTrue(clientClosed.await(10, TimeUnit.SECONDS), "the connection stays open");
    }

    @Test
    void aBodyThatBreaksIsABadAnswer() {
        check(ErrorKind.Network, Reply.BAD, end("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{\"dec", true));
    }

    @Test
    void theStatusCountsAlsoWhenItsBodyHangs() {
        check(ErrorKind.Authentication, Reply.BAD, end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 100\r\n\r\n{", false));
        check(ErrorKind.BackendUnavailable, Reply.BAD, end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 100\r\n\r\n<", true));
    }

    @Test
    void aRedirectIsNoAnswerWhateverItsBodySays() {
        String body = "{\"decisions\":[{\"controlPointKey\":\"a\",\"value\":true,\"found\":true}]}";
        check(ErrorKind.ControlPointNotFound, Reply.BAD,
                end("HTTP/1.1 302 Found\r\nContent-Length: " + body.length() + "\r\n\r\n" + body, false));
    }

    @Test
    void theStatusTellsABadTarget() {
        check(ErrorKind.BackendUnavailable, Reply.BAD_REQUEST, end("HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\n\r\n{}", false));
        check(ErrorKind.BackendUnavailable, Reply.BAD, end("HTTP/1.1 422 X\r\nContent-Length: 2\r\n\r\n{}", false));
    }
}
