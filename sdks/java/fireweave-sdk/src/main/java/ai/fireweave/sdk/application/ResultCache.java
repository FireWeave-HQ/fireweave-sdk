package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.FireweaveException.Reply;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.domain.Reasons;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.LongFunction;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

/**
 * Keeps the results of fw-server in memory (spec/result-cache.md). It stands between the runtime
 * and the remote adapter and answers the same two questions.
 *
 * <p>With a refresh interval of 0, the default, each read is still one call, and the cache only
 * gives the last known result when a call fails.
 *
 * <p><b>Thread-safety:</b> all state is guarded by {@link #lock}, which is never held during a call
 * or while customer code runs.
 */
final class ResultCache {

    static final Duration SHORTEST_REFRESH = Duration.ofSeconds(30);
    private static final Duration DEFAULT_MAX_AGE = Duration.ofHours(24);
    private static final int DEFAULT_MAX_ENTRIES = 10_000;
    private static final long DEFAULT_MAX_BYTES = 10_000_000;

    /** How long reads give last known results without a call after a failure (RC-15). */
    private static final long WAIT_NANOS = SHORTEST_REFRESH.toNanos();

    /** The place of the server beside the control points in the state of the waits. It is no valid control point key. */
    private static final String SERVER = "\u0000";

    /** The key of the call for all control points, and of its list of keys in {@link #entries}. */
    private static final String ALL = "";

    /** The result "this control point does not exist"; compared by identity. */
    private static final Decision NOT_FOUND = Decision.builder("").value(JsonValue.ofNull()).build();

    /** One kept result, or the list of keys of a call for all control points. */
    static final class Entry {
        final String target;
        final String key;
        final Decision decision;
        final List<String> keys;
        final long size;
        /** When the answer arrived. */
        final long at;
        /** The number of the call that brought it. */
        final long call;

        Entry(String target, String key, Decision decision, List<String> keys, long size, long at, long call) {
            this.target = target;
            this.key = key;
            this.decision = decision;
            this.keys = keys;
            this.size = size;
            this.at = at;
            this.call = call;
        }
    }

    /** Reads give last known results without a call until {@code at} is 30 seconds ago (RC-15). */
    private static final class Wait {
        final long at;
        /** A later stream message ends it. */
        final long since;
        final FireweaveException error;
        /** The target whose read asks fw-server while the others wait again, or null. */
        final String asks;

        Wait(long at, long since, FireweaveException error, String asks) {
            this.at = at;
            this.since = since;
            this.error = error;
            this.asks = asks;
        }
    }

    /** A call on its way. Its future ends in every case, also when the thread that calls is interrupted or dies. */
    static final class OpenCall {
        final long number;
        final CompletableFuture<Object> end = new CompletableFuture<>();

        OpenCall(long number) {
            this.number = number;
        }
    }

    private final Function<EvaluationRequest, Decision> askOne;
    private final Function<EvaluationRequest, RemoteTargetResults> askAll;
    /** Hears the error of each call that brought no result, without the lock. */
    private final Consumer<FireweaveException> onFailure;
    private final LongSupplier nanos;
    private final long refreshNanos;
    private final long maxAgeNanos;
    private final Map<String, Duration> maxAgeFor;
    private final int maxEntries;
    private final long maxBytes;

    private final Object lock = new Object();
    /** The result that was not refreshed for the longest time is first. */
    final Map<String, Entry> entries = new LinkedHashMap<>();
    /** The keys of each target in {@link #entries}, {@link #ALL} included. */
    final Map<String, Set<String>> targets = new HashMap<>();
    final Map<String, OpenCall> openCalls = new HashMap<>();
    long bytes;
    /** Numbers calls, stream messages and deletions in one order. */
    private long counter;
    /** The last message for one key, for all keys, and for anything. */
    private final Map<String, Long> changed = new HashMap<>();
    private long changedAll;
    private long changedAny;
    private long cleared;
    /**
     * By control point, {@link #ALL} or {@link #SERVER}: there from a first failure until a success.
     * The value is the wait of all targets, or null before a second target failed.
     */
    final Map<String, Wait> outages = new HashMap<>();
    /** By target and place: the wait of the one target. It stays when it is over, until a success: its last call failed. */
    final Map<String, Wait> ownWaits = new HashMap<>();

    ResultCache(Function<EvaluationRequest, Decision> askOne,
                Function<EvaluationRequest, RemoteTargetResults> askAll,
                Duration refreshInterval,
                CacheOptions options,
                Consumer<FireweaveException> onFailure,
                LongSupplier nanos) {
        this.askOne = askOne;
        this.askAll = askAll;
        this.onFailure = onFailure;
        this.nanos = nanos;
        this.refreshNanos = refreshInterval.toNanos();
        this.maxAgeNanos = options.maxAge() != null
                ? options.maxAge().toNanos() : Math.max(DEFAULT_MAX_AGE.toNanos(), 2 * refreshNanos);
        this.maxAgeFor = options.maxAgeFor();
        this.maxEntries = options.maxEntries() != null ? options.maxEntries() : DEFAULT_MAX_ENTRIES;
        long limit = options.maxBytes() != null ? options.maxBytes() : DEFAULT_MAX_BYTES;
        this.maxBytes = options.disabled() ? 0 : limit; // 0: nothing fits (RC-23)
    }

    /** One control point. Answers and throws like {@link BackendAdapter#evaluate}. */
    Decision evaluate(EvaluationRequest request) {
        String target = targetId(request.context());
        String key = request.controlPointKey();
        Decision decision = read(target, key,
                () -> entries.get(target + key).decision,
                error -> lastKnown(target, key, error),
                call -> {
                    Decision answer;
                    try {
                        answer = askOne.apply(RemoteTargetResults.question(request));
                    } catch (FireweaveException e) {
                        if (e.reply() != Reply.NOT_FOUND) {
                            throw e;
                        }
                        answer = NOT_FOUND;
                    }
                    synchronized (lock) {
                        succeeded(target, key);
                        keep(target, key, answer, null, call);
                    }
                    return answer;
                });
        if (decision == NOT_FOUND) {
            throw new FireweaveException(ErrorKind.ControlPointNotFound);
        }
        return RemoteTargetResults.answer(decision, request);
    }

    /** All control points of one target. */
    TargetResults evaluateAll(EvaluationRequest request) {
        String target = targetId(request.context());
        return read(target, ALL,
                () -> listed(target),
                error -> allLastKnown(target, error, Collections.emptyMap()),
                call -> {
                    RemoteTargetResults answer = askAll.apply(RemoteTargetResults.question(request));
                    synchronized (lock) {
                        if (!answer.quotaLimited()) {
                            succeeded(target, ALL);
                            for (String key : keysOf(target)) {
                                if (!answer.decisions().containsKey(key) && entries.get(target + key).call < call) {
                                    drop(target, key);
                                }
                            }
                            keep(target, ALL, null, new ArrayList<>(answer.decisions().keySet()), call);
                        }
                        answer.decisions().forEach((key, decision) -> keep(target, key, decision, null, call));
                        if (!answer.quotaLimited()) {
                            return answer;
                        }
                        // The control points that are not in this answer give their last known result.
                        FireweaveException error = FireweaveException.quotaLimited().withReply(Reply.BAD);
                        failed(target, ALL, error);
                        return allLastKnown(target, error, answer.decisions());
                    }
                });
    }

    /** A stream message: these results, or all ({@code null}), are not new any more. */
    void invalidate(Collection<String> keys) {
        synchronized (lock) {
            changedAny = ++counter; // fw-server is there again: this also ends each own wait
            outages.clear();
            if (keys == null) {
                changedAll = changedAny;
                changed.clear();
            } else {
                for (String key : keys) {
                    changed.put(key, changedAny);
                }
            }
        }
    }

    /** RC-12: after a 401 no result may stay, also not one that is still on its way. */
    void clear() {
        synchronized (lock) {
            entries.clear();
            targets.clear();
            outages.clear();
            ownWaits.clear();
            bytes = 0;
            cleared = ++counter;
        }
    }

    /**
     * The order of a read (spec section 4). {@code fresh} and {@code known} run with the lock;
     * {@code send} makes the call and keeps its answer.
     */
    private <T> T read(String target, String key, Supplier<T> fresh, Function<FireweaveException, T> known, LongFunction<T> send) {
        String id = target + key;
        while (true) {
            OpenCall call;
            boolean mine = false;
            synchronized (lock) {
                long lastChange = key.equals(ALL) ? changedAny : Math.max(changedAll, changed.getOrDefault(key, 0L));
                Entry entry = entries.get(id);
                if (entry != null) {
                    if (entry.call > lastChange && nanos.getAsLong() - entry.at < refreshNanos) {
                        T result = fresh.get();
                        if (result != null) {
                            return result;
                        }
                    }
                    FireweaveException waiting = waiting(target, key);
                    if (waiting != null) {
                        return known.apply(waiting);
                    }
                }
                call = openCalls.get(id);
                if (call == null || call.number <= lastChange) {
                    mine = true;
                    call = new OpenCall(++counter);
                    if (refreshNanos > 0) {
                        openCalls.put(id, call); // RC-16: the same question at the same time is one call
                    }
                }
            }
            FireweaveException error;
            try {
                return mine ? make(call, target, key, send) : join(call);
            } catch (FireweaveException e) {
                error = e;
            }
            if (!mine && error.reply() == Reply.CANCELLED && !Thread.currentThread().isInterrupted()) {
                continue; // only the thread that made the call was interrupted: this read asks itself
            }
            if (error.reply() == null || error.reply() == Reply.BAD_REQUEST || error.kind() == ErrorKind.Authentication) {
                throw error;
            }
            synchronized (lock) {
                return known.apply(error);
            }
        }
    }

    /** Makes the call in this thread, notes its failure one time, and wakes the threads that joined. */
    private <T> T make(OpenCall call, String target, String key, LongFunction<T> send) {
        T answer = null;
        // Stays when send ends with anything but a FireweaveException: the others then ask themselves.
        FireweaveException error = new FireweaveException(ErrorKind.Timeout).withReply(Reply.CANCELLED);
        try {
            answer = send.apply(call.number);
            error = null;
        } catch (FireweaveException e) {
            error = e;
            synchronized (lock) {
                failed(target, key, e);
            }
        } catch (StackOverflowError e) {
            // A value that is too deep to work with is an answer that cannot be used.
            error = new FireweaveException(ErrorKind.MalformedResponse, ErrorKind.MalformedResponse.defaultMessage(), e)
                    .withReply(Reply.BAD);
            synchronized (lock) {
                failed(target, key, error);
            }
        } catch (Throwable t) {
            synchronized (lock) {
                failed(target, key, error); // RC-15 rule 6: any end without a success
            }
            throw t;
        } finally {
            synchronized (lock) {
                openCalls.remove(target + key, call);
            }
            if (error == null) {
                call.end.complete(answer);
            } else {
                call.end.completeExceptionally(error);
            }
        }
        if (error != null) {
            onFailure.accept(error);
            throw error;
        }
        return answer;
    }

    @SuppressWarnings("unchecked") // the id of a call decides its type
    private static <T> T join(OpenCall call) {
        try {
            return (T) call.end.get();
        } catch (ExecutionException e) {
            throw (FireweaveException) e.getCause();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new FireweaveException(ErrorKind.Timeout, ErrorKind.Timeout.defaultMessage(), e).withReply(Reply.CANCELLED);
        }
    }

    // ------------------------------------------------------------------ with the lock from here on

    /**
     * RC-15: the error behind a wait for the server or for this control point, of all targets or of
     * this one. When a wait is over with no success, this read asks fw-server, and the wait starts
     * again for the others: they do not all hang on a server that is still down.
     */
    private FireweaveException waiting(String target, String key) {
        if (refreshNanos == 0) {
            return null;
        }
        String[] places = {SERVER, key};
        for (String place : places) {
            for (Wait wait : new Wait[] {outages.get(place), ownWaits.get(target + place)}) {
                if (isActive(wait)) {
                    return wait.error;
                }
            }
        }
        for (String place : places) {
            Wait own = ownWaits.get(target + place);
            Wait all = outages.get(place);
            // A target that failed itself asks only for itself: it is no proof for the others.
            if (own != null) {
                ownWaits.put(target + place, new Wait(nanos.getAsLong(), ++counter, own.error, null));
            } else if (all != null) {
                outages.put(place, new Wait(nanos.getAsLong(), ++counter, all.error, target));
            }
        }
        return null;
    }

    private boolean isActive(Wait wait) {
        return wait != null && wait.since > changedAny && nanos.getAsLong() - wait.at < WAIT_NANOS;
    }

    /** Other targets that failed go on waiting alone. */
    private void succeeded(String target, String key) {
        good(target, SERVER);
        good(target, key);
    }

    private void good(String target, String place) {
        outages.remove(place);
        ownWaits.remove(target + place);
    }

    /**
     * Notes a call without a result, for the waits. No answer is about the server, any other failure
     * about the control point. There the target waits alone. When it is the second target that fails
     * for the first time with no success in between, it is an outage and all targets wait. A target
     * that keeps failing does not count again.
     */
    private void failed(String target, String key, FireweaveException error) {
        if (error.kind() == ErrorKind.Authentication) {
            clear();
            return;
        }
        Reply reply = error.reply();
        if (reply == Reply.BAD || reply == Reply.BAD_REQUEST) {
            good(target, SERVER); // an answer, also a bad one, says that the server is there
        }
        boolean known = entries.containsKey(target + key);
        String failedPlace = reply == Reply.NONE ? SERVER : key;
        Wait wait = new Wait(nanos.getAsLong(), ++counter, error, null);
        for (String place : new String[] {SERVER, key}) {
            Wait all = outages.get(place);
            // The read that asked for all had no success, however it ended: it must not ask first again.
            if (known && all != null && target.equals(all.asks)) {
                ownWaits.putIfAbsent(target + place, wait);
            }
        }
        if (reply != Reply.NONE && reply != Reply.BAD) {
            return; // no call, a bad target or an interrupted thread
        }
        // Calls that were on their way when all began to wait say nothing new.
        if (!known || isActive(ownWaits.get(target + failedPlace)) || isActive(outages.get(failedPlace))) {
            return;
        }
        outages.put(failedPlace, outages.containsKey(failedPlace) ? wait : null);
        ownWaits.put(target + failedPlace, wait);
    }

    private void keep(String target, String key, Decision decision, List<String> keys, long call) {
        String id = target + key;
        // Before any change: the text of a very deep value can end with a StackOverflowError.
        long size = id.length() + (keys != null ? sizeOf(keys) : sizeOf(decision));
        Entry previous = entries.get(id);
        if (call < cleared || (previous != null && previous.call > call)) {
            return;
        }
        if (previous != null) {
            entries.remove(id);
            bytes -= previous.size;
        }
        if (size > maxBytes) {
            forget(target, key);
            return;
        }
        entries.put(id, new Entry(target, key, decision, keys, size, nanos.getAsLong(), call));
        bytes += size;
        targets.computeIfAbsent(target, t -> new HashSet<>()).add(key);
        while (entries.size() > maxEntries || bytes > maxBytes) {
            Entry oldest = entries.values().iterator().next();
            drop(oldest.target, oldest.key);
        }
    }

    private void drop(String target, String key) {
        Entry entry = entries.remove(target + key);
        if (entry != null) {
            bytes -= entry.size;
            forget(target, key);
        }
    }

    private void forget(String target, String key) {
        ownWaits.remove(target + key);
        Set<String> keys = targets.get(target);
        if (keys != null && keys.remove(key) && keys.isEmpty()) {
            targets.remove(target);
            ownWaits.remove(target + SERVER);
        }
    }

    /** The control points of a target in the cache, without its list. A copy. */
    private List<String> keysOf(String target) {
        List<String> keys = new ArrayList<>(targets.getOrDefault(target, Collections.emptySet()));
        keys.remove(ALL);
        return keys;
    }

    private Decision lastKnown(String target, String key, FireweaveException error) {
        Entry entry = entries.get(target + key);
        if (entry == null || entry.decision == NOT_FOUND) {
            throw error;
        }
        Duration own = maxAgeFor.get(key);
        if (nanos.getAsLong() - entry.at >= (own != null ? own.toNanos() : maxAgeNanos)) {
            drop(target, key);
            throw error.withMessage(error.getMessage() + "; the last known result is too old");
        }
        Decision.Builder b = RemoteTargetResults.copy(entry.decision, entry.decision.value(), Reasons.STALE);
        entry.decision.controlPointMetadata().forEach(b::metadata);
        return b.metadata("fireweave.fromCache", true).build();
    }

    /** The last known results of a target after a failed call, with {@code answered} over them. */
    private TargetResults allLastKnown(String target, FireweaveException error, Map<String, Decision> answered) {
        Map<String, Decision> known = new HashMap<>();
        Map<String, FireweaveException> errors = new HashMap<>();
        for (String key : keysOf(target)) {
            try {
                known.put(key, lastKnown(target, key, error));
            } catch (FireweaveException e) {
                errors.put(key, e);
            }
        }
        known.putAll(answered);
        return request -> {
            Decision decision = known.get(request.controlPointKey());
            if (decision == null) {
                throw errors.getOrDefault(request.controlPointKey(), error);
            }
            return RemoteTargetResults.answer(decision, request);
        };
    }

    /** The results that the list of a target names; null when one of them was evicted. */
    private TargetResults listed(String target) {
        Map<String, Decision> results = new HashMap<>();
        for (String key : entries.get(target + ALL).keys) {
            Entry entry = entries.get(target + key);
            if (entry == null) {
                return null;
            }
            if (entry.decision != NOT_FOUND) {
                results.put(key, entry.decision);
            }
        }
        return new RemoteTargetResults(results, false);
    }

    /** About the length of the JSON of a result (RC-22). */
    private static long sizeOf(Decision d) {
        long size = 40L + d.value().toCanonicalJson().length() + d.reason().length() + (d.variant() == null ? 0 : d.variant().length());
        for (Map.Entry<String, Object> m : d.controlPointMetadata().entrySet()) {
            size += 6L + m.getKey().length() + m.getValue().toString().length();
        }
        return size;
    }

    private static long sizeOf(List<String> keys) {
        long size = 2;
        for (String key : keys) {
            size += 3L + key.length();
        }
        return size;
    }

    /** The target with its attributes and groups. JSON has no raw line break, so the key after it cannot be confused with it. */
    private static String targetId(EvaluationContext context) {
        return context.toJsonValue().toCanonicalJson() + "\n";
    }
}
