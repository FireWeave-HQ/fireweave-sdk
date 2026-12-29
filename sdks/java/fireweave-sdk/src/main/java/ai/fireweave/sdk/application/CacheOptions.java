package ai.fireweave.sdk.application;

import java.time.Duration;
import java.util.Collections;
import java.util.Comparator;
import java.util.Map;
import java.util.TreeMap;

/**
 * The limits of the results in memory (spec/result-cache.md section 2). Every field is optional.
 * A value outside its limits is a {@code Configuration} error at start. Immutable.
 */
public final class CacheOptions {

    private static final CacheOptions DEFAULTS = builder().build();

    private final boolean disabled;
    private final Duration maxAge;
    private final Map<String, Duration> maxAgeFor;
    private final Integer maxEntries;
    private final Long maxBytes;

    private CacheOptions(Builder b) {
        this.disabled = b.disabled;
        this.maxAge = b.maxAge;
        // Sorted, so the same options have the same text. A null key is refused at start.
        Map<String, Duration> sorted = new TreeMap<>(Comparator.nullsFirst(Comparator.naturalOrder()));
        sorted.putAll(b.maxAgeFor);
        this.maxAgeFor = Collections.unmodifiableMap(sorted);
        this.maxEntries = b.maxEntries;
        this.maxBytes = b.maxBytes;
    }

    public static CacheOptions defaults() {
        return DEFAULTS;
    }

    public static Builder builder() {
        return new Builder();
    }

    public boolean disabled() {
        return disabled;
    }

    /** Null when not set. */
    public Duration maxAge() {
        return maxAge;
    }

    /** Never null. */
    public Map<String, Duration> maxAgeFor() {
        return maxAgeFor;
    }

    /** Null when not set. */
    public Integer maxEntries() {
        return maxEntries;
    }

    /** Null when not set. */
    public Long maxBytes() {
        return maxBytes;
    }

    @Override
    public String toString() {
        return "CacheOptions{disabled=" + disabled + ", maxAge=" + maxAge + ", maxAgeFor=" + maxAgeFor
                + ", maxEntries=" + maxEntries + ", maxBytes=" + maxBytes + "}";
    }

    public static final class Builder {
        private boolean disabled;
        private Duration maxAge;
        private Map<String, Duration> maxAgeFor = Collections.emptyMap();
        private Integer maxEntries;
        private Long maxBytes;

        private Builder() {
        }

        /**
         * Keep no results: each read is a call, and after a failed call it gives your default. Not
         * with a refresh interval or the stream. Default false.
         */
        public Builder disabled(boolean disabled) {
            this.disabled = disabled;
            return this;
        }

        /**
         * How long a result is used after a failed call: 1 minute to 30 days, and more than the
         * refresh interval. Default: 24 hours, or two refresh intervals if that is more.
         */
        public Builder maxAge(Duration maxAge) {
            this.maxAge = maxAge;
            return this;
        }

        /** Another {@link #maxAge} for single control points, by key. */
        public Builder maxAgeFor(Map<String, Duration> maxAgeFor) {
            this.maxAgeFor = maxAgeFor == null ? Collections.emptyMap() : maxAgeFor;
            return this;
        }

        /**
         * Number of results in memory: one for each target (with its attributes) and control
         * point. Default 10,000: about 50 users with 200 control points each.
         */
        public Builder maxEntries(int maxEntries) {
            this.maxEntries = maxEntries;
            return this;
        }

        /** Size of the results in memory. Default 10,000,000. */
        public Builder maxBytes(long maxBytes) {
            this.maxBytes = maxBytes;
            return this;
        }

        public CacheOptions build() {
            return new CacheOptions(this);
        }
    }
}
