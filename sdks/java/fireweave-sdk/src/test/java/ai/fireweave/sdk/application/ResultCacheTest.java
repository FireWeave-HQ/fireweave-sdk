package ai.fireweave.sdk.application;

import ai.fireweave.sdk.domain.Decision;
import ai.fireweave.sdk.domain.ErrorKind;
import ai.fireweave.sdk.domain.EvaluationContext;
import ai.fireweave.sdk.domain.FireweaveException;
import ai.fireweave.sdk.domain.FireweaveException.Reply;
import ai.fireweave.sdk.domain.FlagType;
import ai.fireweave.sdk.domain.JsonValue;
import ai.fireweave.sdk.domain.Reasons;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** What contracts/cache cannot say in JSON: answers that arrive late, interrupted threads, and many threads. */
@Timeout(60)
class ResultCacheTest {

    private static final Duration REFRESH = Duration.ofSeconds(30);

    private final AtomicLong now = new AtomicLong();
    private final BlockingQueue<Call> calls = new LinkedBlockingQueue<>();

    /** A call on its way; the test answers it by hand. */
    private static final class Call {
        final EvaluationRequest request;
        final CompletableFuture<Object> answer = new CompletableFuture<>();

        Call(EvaluationRequest request) {
            this.request = request;
        }

        void value(boolean value) {
            answer.complete(decision(request.controlPointKey(), value));
        }

        void fail(Throwable error) {
            answer.completeExceptionally(error);
        }
    }

    private static Decision decision(String key, boolean value) {
        return Decision.builder(key).value(JsonValue.of(value)).reason(Reasons.TARGETING_MATCH).build();
    }

    private static FireweaveException network() {
        return new FireweaveException(ErrorKind.Network).withReply(Reply.NONE);
    }

    private ResultCache cache(Duration refresh, CacheOptions options) {
        return new ResultCache(request -> (Decision) byHand(request), request -> (RemoteTargetResults) byHand(request),
                refresh, options, error -> { }, now::get);
    }

    private Object byHand(EvaluationRequest request) {
        Call call = new Call(request);
        calls.add(call);
        try {
            return call.answer.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new FireweaveException(ErrorKind.Timeout).withReply(Reply.CANCELLED);
        } catch (ExecutionException e) {
            if (e.getCause() instanceof Error) {
                throw (Error) e.getCause();
            }
            throw (RuntimeException) e.getCause();
        }
    }

    private Call nextCall() throws InterruptedException {
        Call call = calls.poll(10, TimeUnit.SECONDS);
        assertTrue(call != null, "a call was expected");
        return call;
    }

    private static EvaluationRequest request(String key, String target) {
        return new EvaluationRequest(key, FlagType.BOOLEAN, JsonValue.of(false),
                EvaluationContext.builder().targetingKey(target).build(), null);
    }

    /** One read in a thread of its own. */
    private static final class Read {
        final FutureTask<Decision> task;
        final Thread thread;

        Read(Callable<Decision> read) {
            task = new FutureTask<>(read);
            thread = new Thread(task);
            thread.start();
        }

        Decision get() throws Exception {
            try {
                return task.get(10, TimeUnit.SECONDS);
            } catch (ExecutionException e) {
                if (e.getCause() instanceof Exception) {
                    throw (Exception) e.getCause();
                }
                throw e;
            }
        }

        /** Until the read waits for the call of another thread. */
        Read joined() throws InterruptedException {
            while (thread.getState() != Thread.State.WAITING) {
                Thread.sleep(1);
            }
            return this;
        }
    }

    private static Read read(ResultCache cache, String key, String target) {
        return new Read(() -> cache.evaluate(request(key, target)));
    }

    /** Fills the cache with one result. */
    private void keep(ResultCache cache, String key, String target) throws Exception {
        Read read = read(cache, key, target);
        nextCall().value(true);
        read.get();
    }

    @Test
    void anAnswerNeverReplacesTheResultOfALaterCall() throws Exception {
        ResultCache cache = cache(Duration.ZERO, CacheOptions.defaults());
        Read first = read(cache, "a", "u-1");
        Call firstCall = nextCall();
        Read second = read(cache, "a", "u-1");
        nextCall().value(true);
        assertTrue(second.get().value().asBoolean());
        firstCall.value(false);
        assertEquals(false, first.get().value().asBoolean(), "the read itself gets its own answer");

        Read third = read(cache, "a", "u-1");
        nextCall().fail(network());
        assertTrue(third.get().value().asBoolean());
        assertEquals(Reasons.STALE, third.get().reason());
    }

    @Test
    void aReadDoesNotJoinACallFromBeforeAMessageAndItsLateAnswerIsNotNew() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.defaults());
        Read early = read(cache, "a", "u-1");
        Call earlyCall = nextCall();
        cache.invalidate(List.of("a"));
        Read later = read(cache, "a", "u-1");
        Call laterCall = nextCall();
        earlyCall.value(false);
        assertEquals(false, early.get().value().asBoolean());
        laterCall.value(true);
        assertTrue(later.get().value().asBoolean());
        assertTrue(cache.evaluate(request("a", "u-1")).value().asBoolean(), "from memory");

        Read lateAlone = read(cache, "b", "u-1");
        Call lateCall = nextCall();
        cache.invalidate(null);
        lateCall.value(false);
        lateAlone.get();
        Read again = read(cache, "b", "u-1");
        nextCall().value(true);
        assertTrue(again.get().value().asBoolean(), "the late answer is not a new result");
        assertTrue(calls.isEmpty());
    }

    @Test
    void anAnswerOfACallFromBeforeA401IsNotKept() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.defaults());
        Read early = read(cache, "a", "u-1");
        Call earlyCall = nextCall();
        Read refused = read(cache, "b", "u-1");
        nextCall().fail(new FireweaveException(ErrorKind.Authentication).withReply(Reply.BAD));
        assertEquals(ErrorKind.Authentication, assertThrows(FireweaveException.class, refused::get).kind());
        earlyCall.value(true);
        early.get();
        Read again = read(cache, "a", "u-1");
        nextCall().fail(network());
        assertEquals(ErrorKind.Network, assertThrows(FireweaveException.class, again::get).kind());
    }

    @Test
    void afterAWaitOneReadAsksAndAnotherReadOfTheSameResultGetsTheLastKnownOneAtOnce() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.defaults());
        keep(cache, "a", "u-1");
        now.set(REFRESH.toNanos());
        Read failed = read(cache, "a", "u-1");
        nextCall().fail(network());
        assertEquals(Reasons.STALE, failed.get().reason());

        now.set(2 * REFRESH.toNanos());
        Read asks = read(cache, "a", "u-1");
        Call call = nextCall();
        assertEquals(Reasons.STALE, cache.evaluate(request("a", "u-1")).reason());
        assertTrue(calls.isEmpty());
        call.value(false);
        assertEquals(Reasons.TARGETING_MATCH, asks.get().reason());
    }

    @Test
    void theStateOfTheWaitGoesAwayWithASuccessAnEvictionAndA401() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.builder().maxEntries(3).build());
        for (String target : List.of("u-1", "u-2", "u-3")) {
            keep(cache, "a", target);
        }
        now.addAndGet(REFRESH.toNanos());
        for (String target : List.of("u-1", "u-2")) {
            Read failed = read(cache, "a", target);
            nextCall().fail(network());
            failed.get();
        }
        assertEquals(List.of(1, 2), waits(cache));

        now.addAndGet(REFRESH.toNanos());
        Read asks = read(cache, "a", "u-3");
        Call asked = nextCall();
        Read unknown = read(cache, "a", "u-4");
        nextCall().fail(network());
        assertThrows(FireweaveException.class, unknown::get);
        assertEquals(List.of(1, 2), waits(cache), "a target without a result leaves nothing");

        for (String target : List.of("u-4", "u-5", "u-6")) {
            keep(cache, "a", target);
        }
        assertEquals(List.of(0, 0), waits(cache), "a success ends the wait of all; the others are evicted");
        asked.fail(network());
        assertThrows(FireweaveException.class, asks::get);
        assertEquals(List.of(0, 0), waits(cache), "the evicted result of a read that asked leaves nothing");

        now.addAndGet(REFRESH.toNanos());
        for (String target : List.of("u-4", "u-5")) {
            Read failed = read(cache, "a", target);
            nextCall().fail(network());
            failed.get();
        }
        assertEquals(List.of(1, 2), waits(cache));
        cache.clear();
        assertEquals(List.of(0, 0), waits(cache));
    }

    @Test
    void theWaitOfAControlPointGoesAwayWithItsResult() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.builder().maxEntries(1).build());
        keep(cache, "a", "u-1");
        now.addAndGet(REFRESH.toNanos());
        Read failed = read(cache, "a", "u-1");
        nextCall().fail(new FireweaveException(ErrorKind.BackendUnavailable).withReply(Reply.BAD));
        failed.get();
        assertEquals(List.of(1, 1), waits(cache));
        keep(cache, "b", "u-1"); // evicts "a"
        assertEquals(0, cache.ownWaits.size());
    }

    @Test
    void aCallThatDiesDoesNotAskFirstAgain() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.defaults());
        for (String target : List.of("u-1", "u-2", "u-3", "u-4")) {
            keep(cache, "a", target);
        }
        now.addAndGet(REFRESH.toNanos());
        for (String target : List.of("u-1", "u-2")) {
            Read failed = read(cache, "a", target);
            nextCall().fail(network());
            failed.get();
        }
        now.addAndGet(REFRESH.toNanos());
        Read asks = read(cache, "a", "u-3");
        nextCall().fail(new OutOfMemoryError("for a test"));
        assertThrows(ExecutionException.class, asks::get);
        now.addAndGet(REFRESH.toNanos());
        Read onlyForItself = read(cache, "a", "u-3");
        Call call = nextCall();
        Read good = read(cache, "a", "u-4");
        nextCall().value(false);
        assertEquals(Reasons.TARGETING_MATCH, good.get().reason());
        call.value(true);
        onlyForItself.get();
    }

    @Test
    void aBadTargetAndAnInterruptedThreadStartNoWait() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.defaults());
        keep(cache, "a", "u-1");
        now.addAndGet(REFRESH.toNanos());
        Read bad = read(cache, "a", "u-1");
        nextCall().fail(new FireweaveException(ErrorKind.BackendUnavailable).withReply(Reply.BAD_REQUEST));
        assertThrows(FireweaveException.class, bad::get);
        assertEquals(List.of(0, 0), waits(cache));
        Read interrupted = read(cache, "a", "u-1");
        nextCall();
        interrupted.thread.interrupt();
        assertEquals(Reasons.STALE, interrupted.get().reason());
        assertEquals(List.of(0, 0), waits(cache));
    }

    @Test
    void aTooOldResultOfOneControlPointInAFailedForTarget() throws Exception {
        ResultCache cache = cache(Duration.ZERO, CacheOptions.builder().maxAgeFor(Map.of("a", Duration.ofMinutes(1))).build());
        keep(cache, "a", "u-1");
        keep(cache, "b", "u-1");
        now.addAndGet(Duration.ofMinutes(1).toNanos());
        FutureTask<TargetResults> all = new FutureTask<>(() -> cache.evaluateAll(request("", "u-1")));
        new Thread(all).start();
        nextCall().fail(network());
        TargetResults results = all.get(10, TimeUnit.SECONDS);
        assertEquals(Reasons.STALE, results.evaluate(request("b", "u-1")).reason());
        FireweaveException tooOld = assertThrows(FireweaveException.class, () -> results.evaluate(request("a", "u-1")));
        assertEquals("network error; the last known result is too old", tooOld.getMessage());
        assertEquals("network error", assertThrows(FireweaveException.class,
                () -> results.evaluate(request("c", "u-1"))).getMessage());
    }

    private static List<Integer> waits(ResultCache cache) {
        return List.of(cache.outages.size(), cache.ownWaits.size());
    }

    @Test
    void anInterruptedThreadEndsOnlyItsOwnRead() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.defaults());
        Read makesTheCall = read(cache, "a", "u-1");
        nextCall();
        Read joined = read(cache, "a", "u-1").joined();
        Read alsoJoined = read(cache, "a", "u-1").joined();

        alsoJoined.thread.interrupt();
        assertEquals(ErrorKind.Timeout, assertThrows(FireweaveException.class, alsoJoined::get).kind());
        makesTheCall.thread.interrupt();
        assertEquals(ErrorKind.Timeout, assertThrows(FireweaveException.class, makesTheCall::get).kind());

        nextCall().value(true); // the read that joined asks itself
        assertTrue(joined.get().value().asBoolean());
        assertEquals(List.of(0, 0), waits(cache), "a cancel starts no wait");
        assertTrue(cache.evaluate(request("a", "u-1")).value().asBoolean());
        assertTrue(calls.isEmpty());
    }

    @Test
    void anInterruptedReadGetsTheLastKnownResultAndKeepsItsInterrupt() throws Exception {
        ResultCache cache = cache(Duration.ZERO, CacheOptions.defaults());
        keep(cache, "a", "u-1");
        Thread.currentThread().interrupt();
        assertEquals(Reasons.STALE, cache.evaluate(request("a", "u-1")).reason());
        assertTrue(Thread.interrupted());
    }

    @Test
    void aCallThatDiesDoesNotLeaveTheOthersHanging() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.defaults());
        Read dies = read(cache, "a", "u-1");
        Call call = nextCall();
        Read joined = read(cache, "a", "u-1").joined();
        call.fail(new OutOfMemoryError("for a test"));
        assertThrows(ExecutionException.class, dies::get);
        nextCall().value(true);
        assertTrue(joined.get().value().asBoolean());
    }

    @Test
    void aKeptResultHasThePayloadOnlyForAReadThatAsksForItAndTheDefaultWhereThereIsNoValue() throws Exception {
        ResultCache cache = cache(REFRESH, CacheOptions.defaults());
        Read read = read(cache, "a", "u-1");
        Call call = nextCall();
        call.answer.complete(Decision.builder("a").value(call.request.defaultValue()).variant("on")
                .reason(Reasons.SPLIT).metadata("fireweave.payload", "{}").metadata("n", 1).build());
        assertEquals(Map.of("n", 1), read.get().controlPointMetadata());
        assertEquals(JsonValue.of(false), read.get().value());
        assertEquals("on", read.get().variant());

        Decision again = cache.evaluate(new EvaluationRequest("a", FlagType.BOOLEAN, JsonValue.of(true),
                request("a", "u-1").context(), EvaluationOptions.withIncludePayload(true)));
        assertEquals(JsonValue.of(true), again.value());
        assertEquals("{}", again.controlPointMetadata().get("fireweave.payload"));
        assertNull(calls.poll());
    }

    /** Many threads with failures, interrupts, messages, evictions and forTarget: nothing hangs and no result is mixed up. */
    @Test
    void manyThreads() throws Exception {
        AtomicInteger open = new AtomicInteger();
        ConcurrentLinkedQueue<Throwable> problems = new ConcurrentLinkedQueue<>();
        ResultCache cache = new ResultCache(request -> {
            open.incrementAndGet();
            Thread.yield();
            fail(ThreadLocalRandom.current().nextInt(10));
            return result(request.controlPointKey(), request.context().targetingKey());
        }, request -> {
            fail(ThreadLocalRandom.current().nextInt(10));
            String target = request.context().targetingKey();
            return new RemoteTargetResults(Map.of("a", result("a", target), "b", result("b", target)),
                    ThreadLocalRandom.current().nextInt(5) == 0);
        }, REFRESH, CacheOptions.builder().maxEntries(12).build(), error -> { }, now::get);

        List<Thread> threads = new ArrayList<>();
        for (int t = 0; t < 50; t++) {
            Thread thread = new Thread(() -> {
                for (int n = 0; n < 4_000; n++) {
                    ThreadLocalRandom random = ThreadLocalRandom.current();
                    String key = random.nextBoolean() ? "a" : "b";
                    String target = "u-" + random.nextInt(8);
                    try {
                        now.addAndGet(random.nextInt(50_000_000));
                        if (random.nextInt(100) == 0) {
                            cache.invalidate(random.nextBoolean() ? null : List.of(key));
                        }
                        if (random.nextInt(50) == 0) {
                            Thread.currentThread().interrupt();
                        }
                        Decision d = random.nextInt(4) == 0
                                ? cache.evaluateAll(request("", target)).evaluate(request(key, target))
                                : cache.evaluate(request(key, target));
                        assertEquals(key + target, d.variant());
                    } catch (FireweaveException e) {
                        // A failed call without a last known result.
                    } catch (Throwable e) {
                        problems.add(e);
                    } finally {
                        Thread.interrupted();
                    }
                }
            });
            threads.add(thread);
            thread.start();
        }
        for (Thread thread : threads) {
            thread.join(30_000);
            assertEquals(Thread.State.TERMINATED, thread.getState(), "a read hangs");
        }
        assertEquals(List.of(), new ArrayList<>(problems));
        assertTrue(open.get() > 0);

        assertTrue(cache.openCalls.isEmpty(), "a call is left open");
        assertTrue(cache.entries.size() <= 12);
        assertEquals(cache.entries.values().stream().mapToLong(e -> e.size).sum(), cache.bytes);
        assertEquals(cache.entries.size(), cache.targets.values().stream().mapToInt(Set::size).sum());
        assertTrue(cache.entries.values().stream().allMatch(e -> cache.targets.get(e.target).contains(e.key)));
    }

    private static void fail(int dice) {
        if (dice == 0) {
            throw network();
        }
        if (dice == 1) {
            throw new FireweaveException(ErrorKind.BackendUnavailable).withReply(Reply.BAD);
        }
        if (Thread.currentThread().isInterrupted()) {
            throw new FireweaveException(ErrorKind.Timeout).withReply(Reply.CANCELLED);
        }
    }

    private static Decision result(String key, String target) {
        return Decision.builder(key).value(JsonValue.of(true)).variant(key + target).reason(Reasons.SPLIT).build();
    }
}
