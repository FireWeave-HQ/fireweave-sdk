package ai.fireweave.sdk.infrastructure.adapters;

import ai.fireweave.sdk.domain.JsonValue;

import java.io.ByteArrayOutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Collection;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.DoubleSupplier;
import java.util.function.LongSupplier;
import java.util.stream.Collectors;

/**
 * The change stream (spec/result-cache.md section 8): one connection to
 * {@code POST /v1/control-points/stream} that says which results are not new any more. It never
 * carries a value, and every failure leaves the reads as they are.
 *
 * <p><b>Threads:</b> everything runs on the one thread of {@code thread}; the HTTP client only
 * hands its events over. So there is no lock, and a slow log function holds back nobody.
 *
 * <p>Internal: for the SDK itself. It can change in any release.
 */
public final class ChangeStream implements AutoCloseable {

    private static final String STREAM_PATH = "/v1/control-points/stream";
    private static final double REOPEN_MS = 20_000;
    private static final double RETRY_MIN_MS = 60_000;
    private static final double RETRY_MAX_MS = 300_000;
    /** Two missed heartbeats. */
    private static final long SILENCE_MS = 30_000;

    private final HttpClient http;
    private final String url;
    private final String apiKey;
    private final Consumer<Collection<String>> onChange;
    private final Runnable onUnauthorized;
    private final Consumer<String> log;
    private final ScheduledExecutorService thread;
    private final LongSupplier nanos;
    private final DoubleSupplier random;

    private Connection connection;
    /** One at a time: the silence of a connection, or the wait for the next one. */
    private Future<?> timer;
    private boolean closed;
    private boolean logged;

    /**
     * @param http     a client of its own, so the stream takes no connection from the evaluate calls
     * @param onChange these control points changed; null means all of them. Also called at the first
     *                 byte of each stream
     * @param thread   its one thread must be a daemon; {@link #close} ends it
     */
    public ChangeStream(HttpClient http, String apiUrl, String apiKey, Consumer<Collection<String>> onChange,
                        Runnable onUnauthorized, Consumer<String> log, ScheduledExecutorService thread,
                        LongSupplier nanos, DoubleSupplier random) {
        this.http = http;
        this.url = apiUrl.replaceAll("/+$", "") + STREAM_PATH;
        this.apiKey = apiKey;
        this.onChange = onChange;
        this.onUnauthorized = onUnauthorized;
        this.log = log;
        this.thread = thread;
        this.nanos = nanos;
        this.random = random;
    }

    /** Opens the stream and keeps it open. Returns at once. */
    public void open() {
        on(this::connect);
    }

    /** Ends the stream for good. Returns at once; idempotent. */
    @Override
    public void close() {
        on(() -> {
            closed = true;
            if (connection != null) {
                connection.end();
            }
            stop();
        });
    }

    /** False when the stream is over for good. */
    private boolean on(Runnable event) {
        try {
            thread.execute(event);
            return true;
        } catch (RejectedExecutionException e) {
            return false;
        }
    }

    private void stop() {
        noTimer();
        thread.shutdown();
    }

    private void noTimer() {
        if (timer != null) {
            timer.cancel(false);
        }
    }

    private void after(double ms, Runnable event) {
        noTimer();
        timer = thread.schedule(event, (long) ms, TimeUnit.MILLISECONDS);
    }

    private void connect() {
        Connection c = new Connection();
        connection = c;
        after(SILENCE_MS, c::end);
        try {
            HttpRequest.Builder request = HttpRequest.newBuilder()
                    .uri(URI.create(url))
                    .header("Content-Type", "application/json")
                    .header("Accept", "text/event-stream")
                    .header("Authorization", "Bearer " + apiKey)
                    .POST(HttpRequest.BodyPublishers.ofString("{}"));
            if (Runtime.version().feature() < 16) {
                // There a cancel does not close a connection without headers: each try would leave one. This does.
                // Not on a newer Java: it can count the body too, and would end a good stream.
                request.timeout(Duration.ofMillis(SILENCE_MS));
            }
            c.call = http.sendAsync(request.build(), c);
            c.call.whenComplete((response, error) -> on(c::end));
        } catch (RuntimeException e) {
            c.end();
        }
    }

    /** One stream from its request to its end. */
    private final class Connection implements HttpResponse.BodyHandler<Void>, HttpResponse.BodySubscriber<Void> {
        private final CompletableFuture<Void> body = new CompletableFuture<>();
        private final ByteArrayOutputStream line = new ByteArrayOutputStream();
        private CompletableFuture<?> call;
        private Flow.Subscription subscription;
        private String why = "no answer";
        private int status;
        private boolean isStream;
        private boolean ended;
        /** The stream is open at its first byte: a proxy can send the headers and hold the data back. */
        private Long openedAt;
        private String event = "";
        private String data = "";

        @Override
        public HttpResponse.BodySubscriber<Void> apply(HttpResponse.ResponseInfo info) {
            on(() -> {
                status = info.statusCode();
                isStream = status == 200
                        && info.headers().firstValue("content-type").orElse("").startsWith("text/event-stream");
                why = status != 200 ? "HTTP " + status
                        : isStream ? "the connection ends at once or has no data" : "the answer is not a stream";
            });
            return this;
        }

        @Override
        public CompletionStage<Void> getBody() {
            return body;
        }

        @Override
        public void onSubscribe(Flow.Subscription s) {
            boolean heard = on(() -> {
                subscription = s;
                if (ended) {
                    // The headers came between the end and the cancel, or before Java 16 after it.
                    s.cancel();
                } else if (isStream || status == 503) {
                    s.request(Long.MAX_VALUE);
                } else {
                    end();
                }
            });
            if (!heard) {
                s.cancel();
            }
        }

        @Override
        public void onNext(List<ByteBuffer> bytes) {
            on(() -> {
                if (ended) {
                    return;
                }
                if (isStream) {
                    after(SILENCE_MS, this::end);
                    if (openedAt == null) {
                        openedAt = nanos.getAsLong();
                        onChange.accept(null);
                    }
                }
                for (ByteBuffer buffer : bytes) {
                    while (buffer.hasRemaining()) {
                        byte b = buffer.get();
                        if (b == '\n' && isStream) {
                            endOfLine();
                        } else {
                            line.write(b);
                        }
                    }
                }
            });
        }

        @Override
        public void onError(Throwable error) {
            on(this::end);
        }

        @Override
        public void onComplete() {
            on(this::end);
        }

        /** Server-sent events: {@code event: change} with {@code {keys?, spreadMs}}. */
        private void endOfLine() {
            String text = line.toString(StandardCharsets.UTF_8);
            line.reset();
            if (text.endsWith("\r")) {
                text = text.substring(0, text.length() - 1);
            }
            if (text.isEmpty()) {
                if (event.equals("change")) {
                    onChange.accept(changedKeys(data));
                }
                event = "";
                data = "";
            } else if (text.startsWith("event:")) {
                event = text.substring("event:".length()).trim();
            } else if (text.startsWith("data:")) {
                data += text.substring("data:".length());
            }
        }

        private void end() {
            if (ended) {
                return;
            }
            ended = true;
            if (subscription != null) {
                subscription.cancel();
            }
            if (call != null) {
                call.cancel(true);
            }
            body.complete(null);
            if (closed) {
                return;
            }
            boolean wasOpen = openedAt != null
                    && nanos.getAsLong() - openedAt >= TimeUnit.MILLISECONDS.toNanos(SILENCE_MS);
            if (wasOpen || (status == 503 && isServerStopping(line.toString(StandardCharsets.UTF_8)))) {
                after(random.getAsDouble() * REOPEN_MS, ChangeStream.this::connect);
                return;
            }
            if (status == 400 || status == 401 || status == 404) {
                stop(); // never again
            } else {
                after(RETRY_MIN_MS + random.getAsDouble() * (RETRY_MAX_MS - RETRY_MIN_MS), ChangeStream.this::connect);
            }
            if (status == 401) {
                onUnauthorized.run();
            }
            if (!logged) {
                logged = true;
                log.accept("[fireweave] No change stream from fw-server (" + why + "). Control points still work: "
                        + "new results come after refreshInterval.");
            }
        }
    }

    /** Data that cannot be read means that everything can be different. */
    private static Collection<String> changedKeys(String data) {
        try {
            return FireweaveRemoteAdapter.MinimalJson.parse(data).asObject().get("keys").asArray().stream()
                    .map(JsonValue::asString).collect(Collectors.toList());
        } catch (RuntimeException | StackOverflowError e) {
            return null;
        }
    }

    private static boolean isServerStopping(String body) {
        try {
            return "SERVER_STOPPING".equals(FireweaveRemoteAdapter.MinimalJson.parse(body).asObject().get("error").asString());
        } catch (RuntimeException e) {
            return false;
        }
    }
}
