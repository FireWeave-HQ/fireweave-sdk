package ai.fireweave.sdk.application;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSession;
import java.io.IOException;
import java.net.Authenticator;
import java.net.ConnectException;
import java.net.CookieHandler;
import java.net.ProxySelector;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpHeaders;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.Flow;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

/**
 * fw-server as a fixture of contracts/cache scripts it, without a socket: an {@link HttpClient}
 * that answers in the thread that asks. So a test decides the order of everything.
 */
final class FakeFwServer extends HttpClient {

    private static final ObjectMapper JSON = new ObjectMapper();

    final AtomicInteger calls = new AtomicInteger();
    /** The keys of the last evaluate request; null when it had none. */
    volatile List<String> requestedKeys;
    /** By "target T", "key K", or "" for the rest: the "answer" step. */
    final Map<String, JsonNode> answers = new ConcurrentHashMap<>();
    final AtomicInteger streams = new AtomicInteger();
    /** The "stream-answer" step. */
    volatile JsonNode streamAnswer = JSON.createObjectNode();
    private HttpResponse.BodySubscriber<?> streamBody;
    BooleanSupplier streamCancelled;
    /** With "lateHeaders" in {@link #streamAnswer}: brings the headers of the stream. */
    Runnable lateHeaders;
    /** When set, no evaluate call ends before it opens. */
    volatile CountDownLatch gate;

    @Override
    public <T> HttpResponse<T> send(HttpRequest request, HttpResponse.BodyHandler<T> handler)
            throws IOException, InterruptedException {
        JsonNode body = JSON.readTree(bodyOf(request));
        calls.incrementAndGet();
        JsonNode keys = body.get("controlPointKeys");
        requestedKeys = null;
        if (keys != null) {
            List<String> asked = new ArrayList<>();
            keys.forEach(k -> asked.add(k.asText()));
            requestedKeys = asked;
        }
        CountDownLatch g = gate;
        if (g != null) {
            g.await();
        }
        JsonNode answer = answers.get("target " + body.path("targetingKey").asText());
        if (answer == null && keys != null) {
            answer = answers.get("key " + keys.get(0).asText());
        }
        if (answer == null) {
            answer = answers.getOrDefault("", JSON.createObjectNode().put("status", 500));
        }
        if (answer.has("timeout")) {
            throw new HttpTimeoutException("request timed out");
        }
        if (answer.has("networkError")) {
            throw new ConnectException("connection refused");
        }
        int status = answer.path("status").asInt(200);
        String text = "{\"ok\":false}";
        if (answer.has("html")) {
            text = "<html></html>";
        } else if (answer.has("body")) {
            text = answer.get("body").toString();
        } else if (answer.has("decisions")) {
            text = decisions(answer, keys);
        }
        HttpResponse.BodySubscriber<T> subscriber = handler.apply(info(status, "application/json"));
        subscriber.onSubscribe(new Flow.Subscription() {
            @Override
            public void request(long n) {
            }

            @Override
            public void cancel() {
            }
        });
        subscriber.onNext(List.of(ByteBuffer.wrap(text.getBytes(StandardCharsets.UTF_8))));
        subscriber.onComplete();
        return response(request, status, subscriber.getBody().toCompletableFuture().join());
    }

    private static String decisions(JsonNode answer, JsonNode keys) {
        JsonNode known = answer.get("decisions");
        Iterator<String> asked = known.fieldNames();
        if (keys != null) {
            List<String> list = new ArrayList<>();
            keys.forEach(k -> list.add(k.asText()));
            asked = list.iterator();
        }
        ObjectNode out = JSON.createObjectNode();
        ArrayNode items = out.putArray("decisions");
        while (asked.hasNext()) {
            String key = asked.next();
            ObjectNode item = items.addObject().put("controlPointKey", key).put("found", known.has(key));
            if (known.has(key)) {
                item.put("enabled", true).put("reason", "TARGETING_MATCH").set("value", known.get(key));
            } else {
                item.put("reason", "ERROR").putNull("value");
            }
        }
        if (answer.has("quotaLimited")) {
            out.put("quotaLimited", true);
        }
        return out.toString();
    }

    static HttpResponse.ResponseInfo info(int status, String contentType) {
        return new HttpResponse.ResponseInfo() {
            @Override
            public int statusCode() {
                return status;
            }

            @Override
            public HttpHeaders headers() {
                return HttpHeaders.of(Collections.singletonMap("content-type", List.of(contentType)), (name, value) -> true);
            }

            @Override
            public Version version() {
                return Version.HTTP_1_1;
            }
        };
    }

    private static String bodyOf(HttpRequest request) {
        HttpResponse.BodySubscriber<String> text = HttpResponse.BodySubscribers.ofString(StandardCharsets.UTF_8);
        request.bodyPublisher().orElseThrow().subscribe(new Flow.Subscriber<>() {
            @Override
            public void onSubscribe(Flow.Subscription subscription) {
                text.onSubscribe(subscription);
            }

            @Override
            public void onNext(ByteBuffer item) {
                text.onNext(List.of(item));
            }

            @Override
            public void onError(Throwable error) {
                text.onError(error);
            }

            @Override
            public void onComplete() {
                text.onComplete();
            }
        });
        return text.getBody().toCompletableFuture().join();
    }

    private static <T> HttpResponse<T> response(HttpRequest request, int status, T body) {
        return new HttpResponse<>() {
            @Override
            public int statusCode() {
                return status;
            }

            @Override
            public HttpRequest request() {
                return request;
            }

            @Override
            public Optional<HttpResponse<T>> previousResponse() {
                return Optional.empty();
            }

            @Override
            public HttpHeaders headers() {
                return HttpHeaders.of(Map.of(), (name, value) -> true);
            }

            @Override
            public T body() {
                return body;
            }

            @Override
            public Optional<SSLSession> sslSession() {
                return Optional.empty();
            }

            @Override
            public URI uri() {
                return request.uri();
            }

            @Override
            public Version version() {
                return Version.HTTP_1_1;
            }
        };
    }

    /** A stream request; its body goes on until {@link #endStream} or a cancel. */
    @Override
    public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request, HttpResponse.BodyHandler<T> handler) {
        streams.incrementAndGet();
        JsonNode answer = streamAnswer;
        int status = answer.path("status").asInt(200);
        boolean isStream = status == 200 && !answer.has("html");
        HttpResponse.BodySubscriber<T> subscriber = handler.apply(info(status, isStream ? "text/event-stream" : "text/html"));
        CompletableFuture<HttpResponse<T>> response = new CompletableFuture<>();
        boolean[] cancelled = {false};
        streamCancelled = () -> cancelled[0];
        Flow.Subscription subscription = new Flow.Subscription() {
            @Override
            public void request(long n) {
            }

            @Override
            public void cancel() {
                cancelled[0] = true;
            }
        };
        streamBody = subscriber;
        if (answer.has("lateHeaders")) {
            lateHeaders = () -> subscriber.onSubscribe(subscription);
            return response;
        }
        subscriber.onSubscribe(subscription);
        if (cancelled[0]) {
            return response;
        }
        if (!isStream) {
            sendToStream("{\"ok\":false,\"error\":\"" + answer.path("error").asText() + "\"}");
            endStream();
        } else if (!answer.has("silent")) {
            sendToStream(": ok\n\n");
        }
        return response;
    }

    void sendToStream(String text) {
        streamBody.onNext(List.of(ByteBuffer.wrap(text.getBytes(StandardCharsets.UTF_8))));
    }

    void endStream() {
        streamBody.onComplete();
    }

    @Override
    public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request, HttpResponse.BodyHandler<T> handler,
                                                            HttpResponse.PushPromiseHandler<T> push) {
        throw new UnsupportedOperationException();
    }

    @Override
    public Optional<CookieHandler> cookieHandler() {
        return Optional.empty();
    }

    @Override
    public Optional<Duration> connectTimeout() {
        return Optional.empty();
    }

    @Override
    public Redirect followRedirects() {
        return Redirect.NEVER;
    }

    @Override
    public Optional<ProxySelector> proxy() {
        return Optional.empty();
    }

    @Override
    public SSLContext sslContext() {
        return null;
    }

    @Override
    public SSLParameters sslParameters() {
        return null;
    }

    @Override
    public Optional<Authenticator> authenticator() {
        return Optional.empty();
    }

    @Override
    public Version version() {
        return Version.HTTP_1_1;
    }

    @Override
    public Optional<Executor> executor() {
        return Optional.empty();
    }
}
