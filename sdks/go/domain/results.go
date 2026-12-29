package domain

import "time"

// CacheOptions sets the limits of the results in memory, which reads use when
// a call fails (spec/result-cache.md section 2). A zero field is not set.
type CacheOptions struct {
	// Disabled keeps no results: each read is a call, and after a failed call it
	// gives your default. Not with RefreshInterval or Stream.
	Disabled bool
	// MaxAge is how long a result is used after a failed call. Default 24
	// hours, or two RefreshInterval if that is more; 1 minute to 30 days, and
	// more than RefreshInterval.
	MaxAge time.Duration
	// MaxAgeFor is another MaxAge for single control points, by key.
	MaxAgeFor map[string]time.Duration
	// MaxEntries is the number of results in memory: one for each target (with
	// its attributes) and control point. Default 10,000: about 50 users with 200
	// control points each.
	MaxEntries int
	// MaxBytes is the size of the results in memory. Default 10,000,000.
	MaxBytes int
}
