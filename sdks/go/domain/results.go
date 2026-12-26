package domain

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"
)

// CacheOptions sets the limits of the results in memory, which reads use when
// a call fails (spec/result-cache.md section 2). A zero field is not set.
type CacheOptions struct {
	// MaxAge is how long a result is used after a failed call. Default 24
	// hours, or two RefreshInterval if that is more; 1 minute to 30 days, and
	// more than RefreshInterval.
	MaxAge time.Duration
	// MaxAgeFor is another MaxAge for single control points, by key.
	MaxAgeFor map[string]time.Duration
	// MaxEntries is the number of results in memory: one for each target (with
	// its attributes) and control point. Default 10,000: 50 users with 200
	// control points each.
	MaxEntries int
	// MaxBytes is the size of the results in memory. Default 10,000,000.
	MaxBytes int
}

const (
	// ShortestRefresh is the shortest RefreshInterval, the one of Stream alone,
	// and the longest wait after a failed call.
	ShortestRefresh = 30 * time.Second

	day = 24 * time.Hour
)

// ResolveResultOptions checks the options of the result cache (RC-10, RC-30)
// and returns the refresh interval and the cache options that apply. The error
// names the option.
func ResolveResultOptions(refreshInterval *time.Duration, stream bool, cache CacheOptions) (time.Duration, CacheOptions, *Error) {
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
		interval = ShortestRefresh
	}
	if interval != 0 {
		limit("RefreshInterval (if not 0)", interval, ShortestRefresh, day)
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
		if _, err := ValidateControlPointKey(key); err != nil {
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
	if len(problems) > 0 {
		return 0, CacheOptions{}, NewError(KindConfiguration, "[fireweave] "+strings.Join(problems, "; ")+".", nil)
	}
	return interval, cache, nil
}

// Answer is what fw-server said about one control point, before the type and
// the default of a read. The zero Answer says that it does not exist.
type Answer struct {
	Found        bool           `json:"found,omitempty"`
	Value        any            `json:"value,omitempty"`
	Variant      string         `json:"variant,omitempty"`
	Reason       Reason         `json:"reason,omitempty"`
	Metadata     map[string]any `json:"metadata,omitempty"`
	Payload      any            `json:"payload,omitempty"`
	QuotaLimited bool           `json:"quotaLimited,omitempty"`
}

// Decision is the answer as the result of one read.
func (a Answer) Decision(req ResolveRequest) Decision {
	meta := map[string]any{}
	maps.Copy(meta, a.Metadata)
	if a.QuotaLimited {
		meta[MetaQuotaLimited] = true
	}
	if !a.Found {
		return ErrorDecision(req.ControlPointKey, req.DefaultValue, NewError(KindControlPointNotFound, "", nil), meta)
	}
	value := a.Value
	if req.Type == FlagTypeNumber {
		value = numberValue(value)
	}
	if req.Type != "" && !MatchesExpectedType(value, req.Type) {
		return ErrorDecision(req.ControlPointKey, req.DefaultValue, NewError(KindTypeMismatch, "", nil), nil)
	}
	if req.Type == FlagTypeObject {
		value = withDefaultFields(value, req.DefaultValue)
	}
	if req.IncludePayload && a.Payload != nil {
		if s, ok := payloadString(a.Payload); ok {
			meta[MetaPayload] = s
		}
	}
	reason := a.Reason
	if reason == "" {
		reason = ReasonTargetingMatch
	}
	return Decision{
		ControlPointKey: req.ControlPointKey,
		Value:           value,
		Variant:         a.Variant,
		Reason:          reason,
		Metadata:        meta,
	}
}

// withDefaultFields adds the first-level fields that only the default has
// (RC-29). A list is one value.
func withDefaultFields(value, defaultValue any) any {
	fields, isObject := value.(map[string]any)
	defaults, _ := defaultValue.(map[string]any)
	if !isObject || len(defaults) == 0 {
		return value
	}
	out := maps.Clone(defaults)
	maps.Copy(out, fields)
	return out
}

// numberValue preserves integral wire values EXACTLY for NUMBER-typed
// flags (contracts/evaluation/eval-int-beyond-safe-integer.json), mirroring
// infrastructure/adapters/inmemory's convertValue fix and rationale: since
// the remote adapter decodes with json.Decoder.UseNumber, a NUMBER-typed
// value arrives as json.Number rather than a lossy float64 — this
// converts it to int64 when it fits exactly, falling back to float64 only
// for genuinely fractional wire values.
func numberValue(v any) any {
	n, ok := v.(json.Number)
	if !ok {
		return v
	}
	if i, err := n.Int64(); err == nil {
		return i
	}
	if f, err := n.Float64(); err == nil {
		return f
	}
	return v
}

// payloadString renders a wire payload as the fireweave.payload metadata
// string. A payload that arrives as a raw JSON string (spec/remote-evaluate.
// schema.json's payload field is unconstrained jsonValue; node's ports.ts
// documents it explicitly: "object or pre-serialized JSON string" — and
// json.Decoder.UseNumber only affects numbers, so a string wire value
// decodes to a plain Go string here) is passed through VERBATIM, mirroring
// node (runtime.ts) and python (runtime.py)'s identical ternary — re-
// serializing it would double-encode ("\"{...}\"" instead of "{...}").
// Every other JSON shape is serialized via encoding/json.Marshal, matching
// infrastructure/adapters/inmemory's payloadString.
func payloadString(payload any) (string, bool) {
	if s, ok := payload.(string); ok {
		return s, true
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return "", false
	}
	return string(b), true
}
