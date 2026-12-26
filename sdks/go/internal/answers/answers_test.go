package answers

import (
	"math"
	"testing"

	"github.com/FireWeave-HQ/fireweave-sdk/sdks/go/v3/domain"
)

func TestTheTargetIsWhatIsSent(t *testing.T) {
	bad := map[string]any{"score": math.NaN(), "f": func() {}, "c": make(chan int)}
	user := func(attrs map[string]any) domain.EvaluationContext { return domain.NewEvaluationContext("u-1", attrs) }
	for name, tc := range map[string]struct {
		evalCtx domain.EvaluationContext
		want    string
	}{
		"nothing but the key": {user(nil), `{"targetingKey":"u-1"}`},
		"all parts": {user(map[string]any{"plan": "pro"}).WithGroups(map[string]any{"org": "o-1"}).WithGroupProperties(map[string]any{"org": map[string]any{"plan": "pro"}}),
			`{"targetingKey":"u-1","attributes":{"plan":"pro"},"groups":{"org":"o-1"},"groupProperties":{"org":{"plan":"pro"}}}`},
		"group properties that have no JSON": {user(nil).WithGroupProperties(map[string]any{"org": bad}), `{"targetingKey":"u-1"}`},
		"ignored attributes":                 {user(map[string]any{"$score": bad, "groups": bad, "groupProperties": bad}), `{"targetingKey":"u-1"}`},
		"a group that is no string":          {user(nil).WithGroups(map[string]any{"org": "o-1", "x": math.NaN()}), `{"targetingKey":"u-1","groups":{"org":"o-1"}}`},
	} {
		if got, err := TargetOf(tc.evalCtx); err != nil || string(got) != tc.want {
			t.Errorf("%s: %s %v, want %s", name, got, err, tc.want)
		}
	}
	if _, err := TargetOf(user(map[string]any{"plan": bad})); err == nil || err.Kind != domain.KindInternal {
		t.Errorf("an attribute that has no JSON: %v, want Internal as in 3.1.1", err)
	}
	if _, err := TargetOf(domain.NewEvaluationContext("", nil)); err == nil || !err.TargetingKeyMissing {
		t.Errorf("no targeting key: %v", err)
	}
}

func TestTheRequestOfATarget(t *testing.T) {
	target := Target(`{"targetingKey":"u-1"}`)
	if got, want := string(target.Request([]string{"a", `b"`})), `{"targetingKey":"u-1","controlPointKeys":["a","b\""]}`; got != want {
		t.Errorf("got %s, want %s", got, want)
	}
	if got := string(target.Request(nil)); got != string(target) {
		t.Errorf("for all: %s", got)
	}
}
