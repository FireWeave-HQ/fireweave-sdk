package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.FireweaveError;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.Mode;
import ai.fireweave.sdk.domain.Validation;
import ai.fireweave.sdk.domain.Validation.Validated;
import ai.fireweave.sdk.infrastructure.adapters.ChangeStream;
import ai.fireweave.sdk.infrastructure.adapters.FireweaveLocalAdapter;
import ai.fireweave.sdk.infrastructure.adapters.FireweaveRemoteAdapter;

import java.net.http.HttpClient;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.ThreadLocalRandom;
import java.util.function.Consumer;

/**
 * {@code Fireweave.init} — the single SDK entry point (spec/modes.md).
 *
 * <p>{@code mode} is required and never inferred: a missing or mistyped credential must fail
 * loudly at boot, not silently fall back to local evaluation — that failure mode looks like a
 * green boot and a feature that never ramps. This class's only job is to validate the
 * initialisation-time contract and select the matching adapter; nothing downstream branches on
 * mode again (spec/modes.md "Behaviour per mode" — both adapters implement the same
 * {@link BackendAdapter} port, so {@link FireweaveClient} / {@link FireweaveRuntime} stay
 * mode-blind).
 *
 * <p>Initialisation fails loudly (throws); reads on the returned client never do
 * (spec/control-points.md "initialise is the exception"). The validation itself lives in
 * {@link Validation#validateInitOptions}, which returns a {@code Validated} like every other
 * validator — this class is what converts a failed {@code Validated} into the throw
 * spec/modes.md requires.
 *
 * <p>This is the SANCTIONED composition root (mirroring node's {@code application/mode.ts} /
 * python's {@code application/mode.py}): the only class under {@code application/} that imports
 * concrete {@code infrastructure/adapters/*} types directly.
 */
public final class Fireweave {

    private Fireweave() {
    }

    /**
     * Build the adapter matching {@code options.mode()} and bring a {@link FireweaveClient} to
     * READY.
     *
     * <p>Throws {@link FireweaveException} (kind {@code Configuration}) for the
     * initialisation-validation table's rows (spec/modes.md):
     * <ul>
     *   <li>{@code mode} absent</li>
     *   <li>{@code mode == REMOTE} with {@code apiKey} or {@code apiUrl} missing/blank</li>
     *   <li>{@code apiUrl} fails the host allowlist</li>
     *   <li>{@code mode == LOCAL} with credentials supplied</li>
     *   <li>an option of the results in memory outside its limits (spec/result-cache.md)</li>
     * </ul>
     * The first, second and fourth rows are {@link Validation#validateInitOptions}'s job; the
     * third is validated downstream, when {@code FireweaveRuntime#initialize()} brings the
     * remote adapter up ({@code FireweaveRemoteAdapter}'s own SSRF allowlist check).
     */
    public static FireweaveClient init(InitOptions options) throws FireweaveException {
        return init(options, new Platform());
    }

    static FireweaveClient init(InitOptions options, Platform platform) throws FireweaveException {
        Mode mode = options == null ? null : options.mode();
        String apiKey = options == null ? null : options.apiKey();
        String apiUrl = options == null ? null : options.apiUrl();

        Validated<Boolean> validated = Validation.validateInitOptions(mode, apiKey, apiUrl);
        if (!validated.isOk()) {
            throw validated.error();
        }
        checkResultOptions(options);
        return mode == Mode.LOCAL ? initLocal(options) : initRemote(options, platform);
    }

    private static FireweaveClient initLocal(InitOptions options) throws FireweaveException {
        FireweaveLocalAdapter adapter = new FireweaveLocalAdapter(options.controlPoints(), options.log());
        FireweaveRuntime runtime = new FireweaveRuntime(FireweaveConfig.builder().build(), adapter);
        runtime.initialize();
        return new FireweaveClient(runtime);
    }

    /** The parts of remote mode that a test replaces. */
    static class Platform {
        FireweaveRemoteAdapter adapter() {
            return new FireweaveRemoteAdapter();
        }

        long nanos() {
            return System.nanoTime();
        }

        /** The stream has a client, so a connection, of its own. */
        HttpClient streamClient() {
            return HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER)
                    .connectTimeout(Duration.ofSeconds(30)).build();
        }

        ScheduledExecutorService streamThread() {
            ScheduledThreadPoolExecutor one = new ScheduledThreadPoolExecutor(1, task -> {
                Thread thread = new Thread(task, "fireweave-stream");
                thread.setDaemon(true);
                return thread;
            });
            one.setRemoveOnCancelPolicy(true); // each byte sets the timer of the silence again
            return one;
        }

        double random() {
            return ThreadLocalRandom.current().nextDouble();
        }
    }

    private static FireweaveClient initRemote(InitOptions options, Platform platform) throws FireweaveException {
        FireweaveConfig.Builder configBuilder = FireweaveConfig.builder()
                .host(options.apiUrl())
                .projectApiKey(options.apiKey());
        if (options.allowedHosts() != null) {
            configBuilder.allowedHosts(options.allowedHosts());
        }
        FireweaveRemoteAdapter adapter = platform.adapter();
        Consumer<FireweaveException> onFailure = e -> {
            if (options.onCallFailure() != null) {
                quietly(() -> options.onCallFailure().accept(FireweaveError.from(e)));
            }
        };
        ResultCache cache = new ResultCache(adapter::evaluate, adapter::evaluateAll, options.refreshInterval(),
                options.cache(), onFailure, platform::nanos);
        ChangeStream stream = !options.stream() || options.refreshInterval().isZero() ? null
                : new ChangeStream(platform.streamClient(), options.apiUrl(), options.apiKey(), cache::invalidate,
                        cache::clear, line -> warn(options, line), platform.streamThread(), platform::nanos, platform::random);
        FireweaveRuntime runtime = new FireweaveRuntime(configBuilder.build(), adapter, cache,
                stream == null ? () -> { } : stream::close);
        runtime.initialize();
        if (stream != null) {
            stream.open();
        } else if (options.stream()) {
            warn(options, "[fireweave] stream has no effect with a refreshInterval of zero, because each read already "
                    + "asks fw-server. Remove refreshInterval, or set it to 30 seconds or more.");
        }
        return new FireweaveClient(runtime);
    }

    private static void warn(InitOptions options, String line) {
        Consumer<String> log = options.log() != null ? options.log()
                : l -> System.getLogger("ai.fireweave").log(System.Logger.Level.WARNING, l);
        quietly(() -> log.accept(line));
    }

    /** A faulty function of the app must not fail a read or the stream. */
    private static void quietly(Runnable customerCode) {
        try {
            customerCode.run();
        } catch (RuntimeException e) {
            // Nothing to tell: this was the way to tell it.
        }
    }

    private static final Duration MINUTE = Duration.ofMinutes(1);
    private static final Duration DAY = Duration.ofDays(1);
    private static final Duration LONGEST_AGE = Duration.ofDays(30);

    /** RC-10: a value outside its limits is an error that names the option. */
    private static void checkResultOptions(InitOptions options) throws FireweaveException {
        List<String> problems = new ArrayList<>();
        Duration refresh = options.refreshInterval();
        CacheOptions cache = options.cache();
        if (!refresh.isZero() && isOutside(refresh, ResultCache.SHORTEST_REFRESH, DAY)) {
            problems.add("refreshInterval must be zero, or 30 seconds to 24 hours");
        }
        if (cache.maxAge() != null && isOutside(cache.maxAge(), MINUTE, LONGEST_AGE)) {
            problems.add("cache.maxAge must be 1 minute to 30 days");
        }
        if (cache.maxAge() != null && cache.maxAge().compareTo(refresh) <= 0) {
            problems.add("cache.maxAge must be more than refreshInterval, or a result is too old at its first failed refresh");
        }
        cache.maxAgeFor().forEach((key, age) -> {
            if (!Validation.validateControlPointKey(key).isOk()) {
                problems.add("cache.maxAgeFor has a key that is not a control point key");
            } else if (age == null || isOutside(age, MINUTE, LONGEST_AGE)) {
                problems.add("cache.maxAgeFor(\"" + key + "\") must be 1 minute to 30 days");
            }
        });
        if (cache.disabled() && !refresh.isZero()) {
            problems.add("cache.disabled does not work with refreshInterval or stream, which need results in memory");
        }
        if (cache.maxEntries() != null && cache.maxEntries() < 1) {
            problems.add("cache.maxEntries must be 1 or more");
        }
        if (cache.maxBytes() != null && cache.maxBytes() < 1) {
            problems.add("cache.maxBytes must be 1 or more");
        }
        if (!problems.isEmpty()) {
            throw new FireweaveException(ErrorKind.Configuration, "[fireweave] " + String.join("; ", problems) + ".");
        }
    }

    private static boolean isOutside(Duration value, Duration min, Duration max) {
        return value.compareTo(min) < 0 || value.compareTo(max) > 0;
    }
}
