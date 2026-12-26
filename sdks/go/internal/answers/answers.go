// Package answers says what one evaluate call sends about a target, and what
// fw-server said about a control point. It does no I/O.
package answers

import (
	"encoding/json"
	"maps"
	"strings"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
)

// Target is everything that an evaluate call sends about one target, as the
// JSON object of the request without its control point keys. The result cache
// uses it as the id of the target: what is not sent cannot change an answer.
type Target string

// TargetOf encodes the targeting key, the attributes, the groups and the group
// properties.
func TargetOf(evalCtx domain.EvaluationContext) (Target, *domain.Error) {
	if _, err := domain.ValidateTargetingKey(evalCtx.TargetingKey, true); err != nil {
		return "", err
	}
	attrs := map[string]any{}
	for k, v := range evalCtx.Attributes {
		if k != "groups" && k != "groupProperties" && !strings.HasPrefix(k, "$") && !strings.HasPrefix(k, domain.ReservedKeyPrefix) {
			attrs[k] = v
		}
	}
	groups := map[string]string{}
	for k, v := range evalCtx.Groups() {
		if s, ok := v.(string); ok {
			groups[k] = s
		}
	}
	properties := evalCtx.GroupProperties()
	if _, err := json.Marshal(properties); err != nil {
		properties = nil // 3.1 did not send them, so they must not fail a read
	}
	raw, err := json.Marshal(struct {
		TargetingKey    string            `json:"targetingKey"`
		Attributes      map[string]any    `json:"attributes,omitempty"`
		Groups          map[string]string `json:"groups,omitempty"`
		GroupProperties map[string]any    `json:"groupProperties,omitempty"`
	}{evalCtx.TargetingKey, attrs, groups, properties})
	if err != nil {
		return "", domain.NewError(domain.KindInternal, "", err)
	}
	return Target(raw), nil
}

// Request is the body of the call for the given control points, or for all of
// them without keys.
func (t Target) Request(keys []string) []byte {
	if len(keys) == 0 {
		return []byte(t)
	}
	names, _ := json.Marshal(keys) // strings always encode
	return []byte(string(t[:len(t)-1]) + `,"controlPointKeys":` + string(names) + "}")
}

// Answer is what fw-server said about one control point, before the type and
// the default of a read. The zero Answer says that it does not exist.
type Answer struct {
	Found        bool           `json:"found,omitempty"`
	Value        any            `json:"value,omitempty"`
	Variant      string         `json:"variant,omitempty"`
	Reason       domain.Reason  `json:"reason,omitempty"`
	Metadata     map[string]any `json:"metadata,omitempty"`
	Payload      any            `json:"payload,omitempty"`
	QuotaLimited bool           `json:"quotaLimited,omitempty"`
}

// Decision is the answer as the result of one read.
func (a Answer) Decision(req domain.ResolveRequest) domain.Decision {
	meta := map[string]any{}
	maps.Copy(meta, a.Metadata)
	if a.QuotaLimited {
		meta[domain.MetaQuotaLimited] = true
	}
	if !a.Found {
		return domain.ErrorDecision(req.ControlPointKey, req.DefaultValue, domain.NewError(domain.KindControlPointNotFound, "", nil), meta)
	}
	value := a.Value
	if req.Type == domain.FlagTypeNumber {
		value = numberValue(value)
	}
	if req.Type != "" && !domain.MatchesExpectedType(value, req.Type) {
		return domain.ErrorDecision(req.ControlPointKey, req.DefaultValue, domain.NewError(domain.KindTypeMismatch, "", nil), nil)
	}
	if req.Type == domain.FlagTypeObject {
		value = withDefaultFields(value, req.DefaultValue)
	}
	if req.IncludePayload && a.Payload != nil {
		if s, ok := payloadString(a.Payload); ok {
			meta[domain.MetaPayload] = s
		}
	}
	reason := a.Reason
	if reason == "" {
		reason = domain.ReasonTargetingMatch
	}
	return domain.Decision{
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
