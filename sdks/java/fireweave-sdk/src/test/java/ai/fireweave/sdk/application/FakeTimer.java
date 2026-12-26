package ai.fireweave.sdk.application;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Delayed;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/** A clock and a timer that only {@link #advance} moves. Tasks run in the thread that gives them. */
final class FakeTimer extends ScheduledThreadPoolExecutor {

    private static final class Task extends CompletableFuture<Object> implements ScheduledFuture<Object> {
        final Runnable run;
        final long at;

        Task(Runnable run, long at) {
            this.run = run;
            this.at = at;
        }

        @Override
        public long getDelay(TimeUnit unit) {
            throw new UnsupportedOperationException();
        }

        @Override
        public int compareTo(Delayed other) {
            throw new UnsupportedOperationException();
        }
    }

    private final List<Task> tasks = new ArrayList<>();
    private volatile long nanos;

    FakeTimer() {
        super(0);
    }

    long nanos() {
        return nanos;
    }

    /** Tasks that wait for their time. */
    long waiting() {
        return tasks.stream().filter(t -> !t.isDone()).count();
    }

    void advance(long ms) {
        long end = nanos + TimeUnit.MILLISECONDS.toNanos(ms);
        while (true) {
            tasks.removeIf(Task::isDone);
            Task next = tasks.stream().min(Comparator.comparingLong(t -> t.at)).orElse(null);
            if (next == null || next.at > end) {
                break;
            }
            nanos = next.at;
            next.complete(null);
            next.run.run();
        }
        nanos = end;
    }

    @Override
    public void execute(Runnable command) {
        if (isShutdown()) {
            throw new RejectedExecutionException();
        }
        command.run();
    }

    @Override
    public ScheduledFuture<?> schedule(Runnable command, long delay, TimeUnit unit) {
        Task task = new Task(command, nanos + unit.toNanos(delay));
        tasks.add(task);
        return task;
    }
}
