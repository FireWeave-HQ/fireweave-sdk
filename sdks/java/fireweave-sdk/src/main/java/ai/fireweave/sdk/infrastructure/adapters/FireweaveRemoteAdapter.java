package ai.fireweave.sdk.infrastructure.adapters;

import ai.fireweave.sdk.application.BackendAdapter;
import ai.fireweave.sdk.application.EvaluationRequest;
import ai.fireweave.sdk.application.FireweaveConfig;
import ai.fireweave.sdk.application.RegisterTargetOptions;
import ai.fireweave.sdk.application.RegisterTargetResult;
import ai.fireweave.sdk.application.RemoteTargetResults;
import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveError;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.FireweaveException.Reply;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.domain.Reasons;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Flow;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

/**
 * Fireweave remote backend adapter (ADR-0005) — <b>default production path</b>.
 *
 * <p>Speaks {@code POST /v1/control-points/evaluate} and {@code POST /v1/targets/register} to fw-server
 * with {@code Authorization: Bearer <FW_PROJECT_API_KEY>}. No vendor SDK or keys in the customer
 * process. Config: {@link FireweaveConfig#host()} = {@code FW_API_URL},
 * {@link FireweaveConfig#projectApiKey()} = {@code FW_PROJECT_API_KEY}.
 */
public final class FireweaveRemoteAdapter implements BackendAdapter {

    private static final String EVALUATE_PATH = "/v1/control-points/evaluate";
    private static final String REGISTER_TARGET_PATH = "/v1/targets/register";

    private final HttpClient httpClient;
    private volatile String apiUrl;
    private volatile String apiKey;
    private volatile int requestTimeoutMs = FireweaveConfig.DEFAULT_REQUEST_TIMEOUT_MS;
    private volatile boolean ready;
    private volatile boolean closed;

    public FireweaveRemoteAdapter() {
        this(HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build());
    }

    /** Test injection. */
    public FireweaveRemoteAdapter(HttpClient httpClient) {
        this.httpClient = Objects.requireNonNull(httpClient, "httpClient");
    }

    @Override
    public String name() {
        return "fireweave";
    }

    @Override
    public void initialize(FireweaveConfig config) throws FireweaveException {
        if (closed) {
            throw new FireweaveException(ErrorKind.AlreadyClosed);
        }
        Objects.requireNonNull(config, "config");
        String url = config.host();
        String key = config.projectApiKey();
        if (url == null || url.trim().isEmpty() || key == null || key.trim().isEmpty()) {
            throw new FireweaveException(ErrorKind.Configuration, "invalid configuration");
        }
        url = url.replaceAll("/+$", "");
        URI uri;
        try {
            uri = URI.create(url);
        } catch (IllegalArgumentException e) {
            throw new FireweaveException(ErrorKind.Configuration, "invalid configuration", e);
        }
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
        if (host.startsWith("[") && host.endsWith("]")) {
            host = host.substring(1, host.length() - 1);
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        boolean loopback = "localhost".equals(host) || "127.0.0.1".equals(host) || "::1".equals(host);
        if (!"https".equals(scheme) && !("http".equals(scheme) && loopback)) {
            throw new FireweaveException(ErrorKind.Configuration, "invalid configuration");
        }
        // Egress pin: configured apiUrl hostname + loopback (Node remote adapter parity).
        // DEFAULT_ALLOWED_HOSTS includes Fireweave + PostHog + loopback. Treat that default
        // set as "use apiUrl host pin" so a custom FW_API_URL not yet on the list still
        // works when the caller did not override allowedHosts. A custom allowedHosts
        // without the apiUrl host (and without '*') is rejected.
        java.util.Set<String> allow = config.allowedHosts();
        boolean usingDefaultAllowlist = allow.equals(FireweaveConfig.DEFAULT_ALLOWED_HOSTS);
        boolean allowed = allow.contains(FireweaveConfig.ALLOW_ANY_HOST)
                || allow.contains(host)
                || loopback
                || usingDefaultAllowlist;
        if (!allowed) {
            throw new FireweaveException(ErrorKind.Configuration, "invalid configuration");
        }
        this.apiUrl = url;
        this.apiKey = key;
        this.requestTimeoutMs = config.requestTimeoutMs();
        this.ready = true;
    }

    @Override
    public Decision evaluate(EvaluationRequest request) throws FireweaveException {
        Answer answer = ask(request, Collections.singletonList(JsonValue.of(request.controlPointKey())));
        for (JsonValue item : answer.decisions) {
            if (!request.controlPointKey().equals(keyOf(item))) {
                continue;
            }
            if (isFound(item)) {
                return toDecision(item, request, answer.quotaLimited);
            }
            if (!answer.quotaLimited) {
                throw new FireweaveException(ErrorKind.ControlPointNotFound).withReply(Reply.NOT_FOUND);
            }
            break;
        }
        // Key absent from the decisions array entirely is the same "unknown to the backend"
        // outcome as an explicit found:false item (spec/control-points.md return-discipline
        // table) — deliberately NOT the local adapter's matched=false/DEFAULT seam, which does
        // not apply here. Only the reply tells them apart: this answer says nothing about the key.
        throw answer.saysNothing();
    }

    /** A request without keys: fw-server answers all control points of the target. */
    @Override
    public RemoteTargetResults evaluateAll(EvaluationRequest request) throws FireweaveException {
        Answer answer = ask(request, null);
        Map<String, Decision> found = new LinkedHashMap<>();
        for (JsonValue item : answer.decisions) {
            if (keyOf(item) != null && isFound(item)) {
                found.putIfAbsent(keyOf(item), toDecision(item, request, answer.quotaLimited));
            }
        }
        return new RemoteTargetResults(found, answer.quotaLimited);
    }

    /** The body of an evaluate answer. */
    private static final class Answer {
        final List<JsonValue> decisions;
        final boolean quotaLimited;

        Answer(List<JsonValue> decisions, boolean quotaLimited) {
            this.decisions = decisions;
            this.quotaLimited = quotaLimited;
        }

        FireweaveException saysNothing() {
            return (quotaLimited ? FireweaveException.quotaLimited() : new FireweaveException(ErrorKind.ControlPointNotFound))
                    .withReply(Reply.BAD);
        }
    }

    /** One evaluate call; without {@code controlPointKeys} it asks for all of them. */
    private Answer ask(EvaluationRequest request, List<JsonValue> controlPointKeys) throws FireweaveException {
        if (closed) {
            throw new FireweaveException(ErrorKind.AlreadyClosed);
        }
        if (!ready) {
            throw new FireweaveException(ErrorKind.NotReady);
        }
        EvaluationContext ctx = request.context();
        String targetingKey = ctx.targetingKey();
        if (targetingKey == null || targetingKey.isEmpty()) {
            throw FireweaveException.targetingKeyMissing();
        }

        Map<String, JsonValue> body = new LinkedHashMap<>();
        body.put("targetingKey", JsonValue.of(targetingKey));
        if (controlPointKeys != null) {
            body.put("controlPointKeys", JsonValue.ofArray(controlPointKeys));
        }

        Map<String, JsonValue> attributes = new LinkedHashMap<>();
        for (Map.Entry<String, JsonValue> e : ctx.attributes().entrySet()) {
            String k = e.getKey();
            if ("groups".equals(k) || "groupProperties".equals(k)
                    || k.startsWith("$") || k.startsWith("fireweave.")) {
                continue;
            }
            attributes.put(k, e.getValue());
        }
        if (!attributes.isEmpty()) {
            body.put("attributes", JsonValue.ofObject(attributes));
        }
        if (!ctx.groups().isEmpty()) {
            Map<String, JsonValue> groups = new LinkedHashMap<>();
            for (Map.Entry<String, String> g : ctx.groups().entrySet()) {
                groups.put(g.getKey(), JsonValue.of(g.getValue()));
            }
            body.put("groups", JsonValue.ofObject(groups));
        }
        if (!ctx.groupProperties().isEmpty()) {
            Map<String, JsonValue> groupProperties = new LinkedHashMap<>();
            for (Map.Entry<String, Map<String, JsonValue>> g : ctx.groupProperties().entrySet()) {
                groupProperties.put(g.getKey(), JsonValue.ofObject(g.getValue()));
            }
            body.put("groupProperties", JsonValue.ofObject(groupProperties));
        }

        HttpResponse<String> response = post(EVALUATE_PATH, JsonValue.ofObject(body));
        JsonValue answer = parse(response);
        if (answer.kind() != JsonValue.Kind.OBJECT) {
            throw new FireweaveException(ErrorKind.MalformedResponse).withReply(Reply.BAD);
        }
        Map<String, JsonValue> root = answer.asObject();
        JsonValue quotaNode = root.get("quotaLimited");
        boolean quotaLimited = quotaNode != null && quotaNode.kind() == JsonValue.Kind.BOOLEAN && quotaNode.asBoolean();
        JsonValue decisions = root.get("decisions");
        // A redirect is no answer of fw-server, whatever its body says.
        if (response.statusCode() >= 300 || decisions == null || decisions.kind() != JsonValue.Kind.ARRAY) {
            throw new Answer(Collections.emptyList(), quotaLimited).saysNothing();
        }
        return new Answer(decisions.asArray(), quotaLimited);
    }

    /** The control point an item of {@code decisions} is about, or null. */
    private static String keyOf(JsonValue item) {
        JsonValue key = item.kind() == JsonValue.Kind.OBJECT ? item.asObject().get("controlPointKey") : null;
        return key != null && key.kind() == JsonValue.Kind.STRING ? key.asString() : null;
    }

    private static boolean isFound(JsonValue item) {
        JsonValue found = item.asObject().get("found");
        return found == null || found.kind() != JsonValue.Kind.BOOLEAN || found.asBoolean();
    }

    private static Decision toDecision(JsonValue item, EvaluationRequest request, boolean quotaLimited) {
        Map<String, JsonValue> d = item.asObject();
        JsonValue value = d.get("value");
        if (value == null) {
            value = request.defaultValue();
        }
        String reason = Reasons.TARGETING_MATCH;
        JsonValue reasonNode = d.get("reason");
        if (reasonNode != null && reasonNode.kind() == JsonValue.Kind.STRING) {
            reason = reasonNode.asString();
        }
        Decision.Builder b = Decision.builder(keyOf(item)).value(value).reason(reason);
        JsonValue variant = d.get("variant");
        if (variant != null && variant.kind() == JsonValue.Kind.STRING) {
            b.variant(variant.asString());
        }
        JsonValue meta = d.get("controlPointMetadata");
        if (meta != null && meta.kind() == JsonValue.Kind.OBJECT) {
            for (Map.Entry<String, JsonValue> m : meta.asObject().entrySet()) {
                Object scalar = toScalar(m.getValue());
                if (scalar != null) {
                    b.metadata(m.getKey(), scalar);
                }
            }
        }
        if (quotaLimited) {
            b.metadata("fireweave.quotaLimited", true);
        }
        // task-10b item 5 parity (mirrors python's/node's remote adapters, which already
        // read an item-level "payload" wire field): read unconditionally, attach only when
        // the caller's EvaluationOptions requests it.
        JsonValue payload = d.get("payload");
        if (request.options().includePayload() && payload != null && payload.kind() != JsonValue.Kind.NULL) {
            // toPayloadString: a raw JSON-string wire payload passes through verbatim rather
            // than being re-serialized (double-encoding it) — mirrors node's/python's remote
            // adapters, which already special-case this shape.
            b.metadata("fireweave.payload", payload.toPayloadString());
        }
        return b.build();
    }

    /**
     * Register a user or device so flag rules can target its durable properties.
     *
     * <p>Never throws for transport failures: registration sits in login paths, and an
     * analytics call must not break sign-in. Retried once when the error taxonomy marks the
     * failure retryable.
     */
    @Override
    public RegisterTargetResult registerTarget(String targetingKey, RegisterTargetOptions options) {
        if (closed) {
            return RegisterTargetResult.failure(FireweaveError.of(ErrorKind.AlreadyClosed,
                    ErrorKind.AlreadyClosed.defaultMessage()));
        }
        if (!ready) {
            return RegisterTargetResult.failure(FireweaveError.of(ErrorKind.NotReady,
                    ErrorKind.NotReady.defaultMessage()));
        }
        if (targetingKey == null || targetingKey.isEmpty()) {
            return RegisterTargetResult.failure(FireweaveError.from(FireweaveException.targetingKeyMissing()));
        }

        RegisterTargetOptions opts = options == null ? RegisterTargetOptions.empty() : options;
        Map<String, JsonValue> body = new LinkedHashMap<>();
        body.put("targetingKey", JsonValue.of(targetingKey));
        if (opts.kind() != null) {
            body.put("kind", JsonValue.of(opts.kind().wireName()));
        }
        if (opts.environment() != null) {
            body.put("environment", JsonValue.of(opts.environment()));
        }
        if (!opts.properties().isEmpty()) {
            body.put("properties", JsonValue.ofObject(opts.properties()));
        }

        FireweaveError lastError = null;
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                parse(post(REGISTER_TARGET_PATH, JsonValue.ofObject(body)));
                return RegisterTargetResult.success();
            } catch (FireweaveException e) {
                lastError = FireweaveError.from(e);
                if (!lastError.retryable()) {
                    break;
                }
            } catch (RuntimeException e) {
                lastError = FireweaveError.of(ErrorKind.BackendUnavailable,
                        ErrorKind.BackendUnavailable.defaultMessage());
                break;
            }
        }
        return RegisterTargetResult.failure(lastError != null
                ? lastError
                : FireweaveError.of(ErrorKind.BackendUnavailable,
                        ErrorKind.BackendUnavailable.defaultMessage()));
    }

    @Override
    public void shutdown() {
        if (closed) {
            return;
        }
        closed = true;
        ready = false;
    }

    private HttpResponse<String> post(String path, JsonValue body) throws FireweaveException {
        HttpRequest request = HttpRequest.newBuilder()
                .uri(URI.create(apiUrl + path))
                .timeout(Duration.ofMillis(requestTimeoutMs))
                .header("Content-Type", "application/json")
                .header("Authorization", "Bearer " + apiKey)
                .POST(HttpRequest.BodyPublishers.ofString(body.toCanonicalJson(), StandardCharsets.UTF_8))
                .build();
        TimedBodyHandler handler = new TimedBodyHandler(requestTimeoutMs);
        try {
            HttpResponse<String> response = httpClient.send(request, handler);
            int status = response.statusCode();
            if (status == 401) {
                throw new FireweaveException(ErrorKind.Authentication).withReply(Reply.BAD);
            }
            if (status == 403) {
                throw new FireweaveException(ErrorKind.Authorization).withReply(Reply.BAD);
            }
            if (status == 429) {
                throw new FireweaveException(ErrorKind.RateLimited).withReply(Reply.BAD);
            }
            if (status >= 400) {
                throw new FireweaveException(ErrorKind.BackendUnavailable)
                        .withReply(status == 400 ? Reply.BAD_REQUEST : Reply.BAD);
            }
            return response;
        } catch (FireweaveException e) {
            throw e;
        } catch (HttpTimeoutException e) {
            throw new FireweaveException(ErrorKind.Timeout, ErrorKind.Timeout.defaultMessage(), e)
                    .withReply(handler.reply());
        } catch (IOException e) {
            throw new FireweaveException(ErrorKind.Network, ErrorKind.Network.defaultMessage(), e)
                    .withReply(handler.reply());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new FireweaveException(ErrorKind.Timeout, ErrorKind.Timeout.defaultMessage(), e)
                    .withReply(Reply.CANCELLED);
        } catch (RuntimeException e) {
            throw new FireweaveException(ErrorKind.MalformedResponse, ErrorKind.MalformedResponse.defaultMessage(), e)
                    .withReply(handler.reply());
        }
    }

    private static JsonValue parse(HttpResponse<String> response) throws FireweaveException {
        try {
            return MinimalJson.parse(response.body());
        } catch (RuntimeException | StackOverflowError e) {
            throw new FireweaveException(ErrorKind.MalformedResponse, ErrorKind.MalformedResponse.defaultMessage(), e)
                    .withReply(Reply.BAD);
        }
    }

    /**
     * Reads the body as text within the time of the whole call: {@link HttpRequest#timeout()} ends
     * at the headers. It also knows whether a status came, which an exception does not say.
     */
    private static final class TimedBodyHandler implements HttpResponse.BodyHandler<String> {
        private final long endsAt;
        private volatile boolean answered;

        TimedBodyHandler(int timeoutMs) {
            this.endsAt = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs);
        }

        Reply reply() {
            return answered ? Reply.BAD : Reply.NONE;
        }

        @Override
        public HttpResponse.BodySubscriber<String> apply(HttpResponse.ResponseInfo info) {
            answered = true;
            HttpResponse.BodySubscriber<String> text = HttpResponse.BodySubscribers.ofString(StandardCharsets.UTF_8);
            CompletableFuture<String> body = new CompletableFuture<>();
            Consumer<Throwable> fail = error -> {
                if (info.statusCode() >= 400) {
                    body.complete(""); // the status says everything
                } else {
                    body.completeExceptionally(error);
                }
            };
            text.getBody().whenComplete((value, error) -> {
                if (error != null) {
                    fail.accept(error);
                } else {
                    body.complete(value);
                }
            });
            return new HttpResponse.BodySubscriber<>() {
                @Override
                public CompletionStage<String> getBody() {
                    return body;
                }

                @Override
                public void onSubscribe(Flow.Subscription subscription) {
                    CompletableFuture<Void> limit = new CompletableFuture<Void>()
                            .completeOnTimeout(null, Math.max(0, endsAt - System.nanoTime()), TimeUnit.NANOSECONDS);
                    limit.thenRun(() -> {
                        if (!body.isDone()) {
                            fail.accept(new HttpTimeoutException("request timed out"));
                            subscription.cancel();
                        }
                    });
                    body.whenComplete((value, error) -> limit.complete(null)); // also ends its timer
                    text.onSubscribe(subscription);
                }

                @Override
                public void onNext(List<ByteBuffer> item) {
                    text.onNext(item);
                }

                @Override
                public void onError(Throwable error) {
                    text.onError(error);
                }

                @Override
                public void onComplete() {
                    text.onComplete();
                }
            };
        }
    }

    private static Object toScalar(JsonValue v) {
        switch (v.kind()) {
            case BOOLEAN:
                return v.asBoolean();
            case NUMBER:
                return v.asNumber();
            case STRING:
                return v.asString();
            default:
                return null;
        }
    }

    /** Minimal JSON parser for Fireweave wire responses (no Jackson in core). */
    static final class MinimalJson {
        private final String s;
        private int i;

        private MinimalJson(String s) {
            this.s = s == null ? "" : s.trim();
        }

        static JsonValue parse(String raw) {
            MinimalJson p = new MinimalJson(raw);
            JsonValue v = p.parseValue();
            p.skipWs();
            if (p.i != p.s.length()) {
                throw new IllegalArgumentException("trailing input");
            }
            return v;
        }

        private JsonValue parseValue() {
            skipWs();
            if (i >= s.length()) {
                throw new IllegalArgumentException("unexpected end");
            }
            char c = s.charAt(i);
            if (c == '{') {
                return parseObject();
            }
            if (c == '[') {
                return parseArray();
            }
            if (c == '"') {
                return JsonValue.of(parseString());
            }
            if (c == 't' || c == 'f') {
                return JsonValue.of(parseLiteralBoolean());
            }
            if (c == 'n') {
                parseLiteral("null");
                return JsonValue.ofNull();
            }
            return JsonValue.of(parseNumber());
        }

        private JsonValue parseObject() {
            expect('{');
            Map<String, JsonValue> map = new LinkedHashMap<>();
            skipWs();
            if (peek('}')) {
                i++;
                return JsonValue.ofObject(map);
            }
            while (true) {
                skipWs();
                String key = parseString();
                skipWs();
                expect(':');
                map.put(key, parseValue());
                skipWs();
                if (peek('}')) {
                    i++;
                    return JsonValue.ofObject(map);
                }
                expect(',');
            }
        }

        private JsonValue parseArray() {
            expect('[');
            List<JsonValue> list = new ArrayList<>();
            skipWs();
            if (peek(']')) {
                i++;
                return JsonValue.ofArray(list);
            }
            while (true) {
                list.add(parseValue());
                skipWs();
                if (peek(']')) {
                    i++;
                    return JsonValue.ofArray(list);
                }
                expect(',');
            }
        }

        private String parseString() {
            expect('"');
            StringBuilder sb = new StringBuilder();
            while (i < s.length()) {
                char c = s.charAt(i++);
                if (c == '"') {
                    return sb.toString();
                }
                if (c == '\\') {
                    if (i >= s.length()) {
                        throw new IllegalArgumentException("bad escape");
                    }
                    char e = s.charAt(i++);
                    switch (e) {
                        case '"':
                        case '\\':
                        case '/':
                            sb.append(e);
                            break;
                        case 'b':
                            sb.append('\b');
                            break;
                        case 'f':
                            sb.append('\f');
                            break;
                        case 'n':
                            sb.append('\n');
                            break;
                        case 'r':
                            sb.append('\r');
                            break;
                        case 't':
                            sb.append('\t');
                            break;
                        case 'u':
                            if (i + 4 > s.length()) {
                                throw new IllegalArgumentException("bad unicode");
                            }
                            sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                            i += 4;
                            break;
                        default:
                            throw new IllegalArgumentException("bad escape");
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("unterminated string");
        }

        private boolean parseLiteralBoolean() {
            if (s.startsWith("true", i)) {
                i += 4;
                return true;
            }
            if (s.startsWith("false", i)) {
                i += 5;
                return false;
            }
            throw new IllegalArgumentException("bad boolean");
        }

        private void parseLiteral(String lit) {
            if (!s.startsWith(lit, i)) {
                throw new IllegalArgumentException("expected " + lit);
            }
            i += lit.length();
        }

        private Number parseNumber() {
            int start = i;
            if (peek('-')) {
                i++;
            }
            while (i < s.length() && Character.isDigit(s.charAt(i))) {
                i++;
            }
            boolean frac = false;
            if (peek('.')) {
                frac = true;
                i++;
                while (i < s.length() && Character.isDigit(s.charAt(i))) {
                    i++;
                }
            }
            if (i < s.length() && (s.charAt(i) == 'e' || s.charAt(i) == 'E')) {
                frac = true;
                i++;
                if (peek('+') || peek('-')) {
                    i++;
                }
                while (i < s.length() && Character.isDigit(s.charAt(i))) {
                    i++;
                }
            }
            String num = s.substring(start, i);
            if (frac) {
                return Double.parseDouble(num);
            }
            long l;
            try {
                l = Long.parseLong(num);
            } catch (NumberFormatException e) {
                return Double.parseDouble(num); // more than 64 bits, as 1e20 from fw-server; "" still throws
            }
            if (l >= Integer.MIN_VALUE && l <= Integer.MAX_VALUE) {
                return (int) l;
            }
            return l;
        }

        private void skipWs() {
            while (i < s.length() && Character.isWhitespace(s.charAt(i))) {
                i++;
            }
        }

        private boolean peek(char c) {
            return i < s.length() && s.charAt(i) == c;
        }

        private void expect(char c) {
            skipWs();
            if (!peek(c)) {
                throw new IllegalArgumentException("expected " + c);
            }
            i++;
        }
    }
}
