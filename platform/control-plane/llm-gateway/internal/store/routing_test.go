package store

import (
	"math"
	"testing"
)

func TestRouteScoreAndColdStart(t *testing.T) {
	r := RouteEstimate{InputTokens: 700, OutputTokens: 300}
	cold := Deployment{PriceInPerMtok: 2, PriceOutPerMtok: 12}
	if r.rate(cold) != 5 || reliability(cold) != 0.8 || math.Abs(r.balanced(cold)-0.65) > 1e-10 {
		t.Fatal("cold start or weighted rate incorrect", r.rate(cold), reliability(cold), r.balanced(cold))
	}
	steady := Deployment{OutcomeSuccesses: 90, OutcomeFailures: 10}
	lucky := Deployment{OutcomeSuccesses: 1}
	if reliability(steady) <= reliability(lucky) {
		t.Fatal("one success should not outrank steady history")
	}
	large := Deployment{OutcomeSuccesses: math.MaxInt64, OutcomeFailures: math.MaxInt64}
	if reliability(large) != 0.5 {
		t.Fatal("large sample counts overflowed")
	}
	if (RouteEstimate{}).rate(cold) != 12 {
		t.Fatal("legacy price comparison without request weights changed")
	}
}

func TestRankDeploymentsUsesStableOrderAndDefinedSignals(t *testing.T) {
	r := RouteEstimate{InputTokens: 1, OutputTokens: 1}
	ms := 60.0
	for _, tt := range []struct{ policy, want string }{
		{"priority", "first"}, {"quality", "reliable"}, {"latency", "fast"},
		{"price", "cheap"}, {"balanced", "fast"},
	} {
		t.Run(tt.policy, func(t *testing.T) {
			rows := []Deployment{
				{ID: "first", RoutingPolicy: tt.policy, PriceInPerMtok: 20, PriceOutPerMtok: 20},
				{ID: "reliable", OutcomeSuccesses: 95, OutcomeFailures: 5, PriceInPerMtok: 30, PriceOutPerMtok: 30},
				{ID: "cheap", OutcomeFailures: 40},
				{ID: "fast", LatencyMs: &ms, PriceInPerMtok: 1, PriceOutPerMtok: 1},
			}
			rankDeployments(rows, r)
			if rows[0].ID != tt.want {
				t.Fatalf("got %s, want %s", rows[0].ID, tt.want)
			}
			tied := []Deployment{{ID: "z", RoutingPolicy: tt.policy}, {ID: "a"}}
			rankDeployments(tied, r)
			if tied[0].ID != "z" {
				t.Fatal("policy tie lost database priority order")
			}
		})
	}
}
