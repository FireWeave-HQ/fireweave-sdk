package application

import (
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
)

const (
	// shortestRefresh is the shortest RefreshInterval, the one of Stream alone,
	// and the longest wait after a failed call.
	shortestRefresh = 30 * time.Second

	day = 24 * time.Hour
)

// resolveResultOptions checks the options of the result cache (RC-10, RC-30)
// and returns the refresh interval and the cache options that apply. The error
// names the option.
func resolveResultOptions(refreshInterval *time.Duration, stream bool, cache CacheOptions) (time.Duration, CacheOptions, *domain.Error) {
	var problems []string
	limit := func(name string, value, shortest, longest time.Duration) {
		if value < shortest || value > longest {
			problems = append(problems, fmt.Sprintf("%s must be from %s to %s", name, shortest, longest))
		}
	}
	var interval time.Duration
	switch {
	case refreshInterval != nil:
		interval = *refreshInterval
	case stream:
		interval = shortestRefresh
	}
	if interval != 0 {
		limit("RefreshInterval (if not 0)", interval, shortestRefresh, day)
	}
	if cache.MaxAge == 0 {
		cache.MaxAge = max(day, 2*interval)
	} else {
		limit("Cache.MaxAge", cache.MaxAge, time.Minute, 30*day)
		if interval >= cache.MaxAge {
			problems = append(problems, "Cache.MaxAge must be more than RefreshInterval, or a result is too old at its first failed refresh")
		}
	}
	cache.MaxAgeFor = maps.Clone(cache.MaxAgeFor)
	for _, key := range slices.Sorted(maps.Keys(cache.MaxAgeFor)) {
		if _, err := domain.ValidateControlPointKey(key); err != nil {
			problems = append(problems, "Cache.MaxAgeFor has a key that is not a control point key")
		}
		limit(fmt.Sprintf("Cache.MaxAgeFor[%q]", key), cache.MaxAgeFor[key], time.Minute, 30*day)
	}
	count := func(name string, value *int, byDefault int) {
		if *value < 0 {
			problems = append(problems, name+" must be 1 or more")
		} else if *value == 0 {
			*value = byDefault
		}
	}
	count("Cache.MaxEntries", &cache.MaxEntries, 10_000)
	count("Cache.MaxBytes", &cache.MaxBytes, 10_000_000)
	if cache.Disabled {
		if interval != 0 {
			problems = append(problems, "Cache.Disabled does not work with RefreshInterval or Stream, which need results in memory")
		}
		cache.MaxBytes = 0 // nothing fits (RC-23)
	}
	if len(problems) > 0 {
		return 0, CacheOptions{}, domain.NewError(domain.KindConfiguration, "[fireweave] "+strings.Join(problems, "; ")+".", nil)
	}
	return interval, cache, nil
}
