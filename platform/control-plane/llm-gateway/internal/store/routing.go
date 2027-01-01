package store

import (
	"cmp"
	"math"
	"slices"
)

// RouteEstimate only changes ordering. It cannot alter the admission budget,
// deployment allowlist, upper-bound reservation, observed usage or settlement.
type RouteEstimate struct {
	InputTokens, OutputTokens int64
}

func (e RouteEstimate) rate(d Deployment) float64 {
	if e.InputTokens <= 0 || e.OutputTokens <= 0 {
		return math.Max(d.PriceInPerMtok, d.PriceOutPerMtok)
	}
	in, out := float64(e.InputTokens), float64(e.OutputTokens)
	return (in*d.PriceInPerMtok + out*d.PriceOutPerMtok) / (in + out)
}

// A prior of four completions and one failure reduces the impact of early
// outliers. Completion is operational reliability, not semantic answer quality.
func reliability(d Deployment) float64 {
	success := float64(max(0, d.OutcomeSuccesses))
	return (success + 4) / (success + float64(max(0, d.OutcomeFailures)) + 5)
}

func latency(d Deployment) float64 {
	if ms := d.LatencyMs; ms != nil && *ms >= 0 && !math.IsInf(*ms, 1) {
		return *ms
	}
	return math.Inf(1)
}

func (e RouteEstimate) balanced(d Deployment) float64 {
	ms := latency(d)
	if math.IsInf(ms, 1) {
		ms = 1000 // neutral speed score for an unmeasured deployment
	}
	return 0.5*reliability(d) + 0.25*1000/(1000+ms) + 0.25*5/(5+e.rate(d))
}

// The database returns eligible rows ordered by priority and ID. Stable sort
// keeps that deterministic order on ties, including when no history exists.
func rankDeployments(rows []Deployment, estimate RouteEstimate) {
	if len(rows) < 2 {
		return
	}
	switch rows[0].RoutingPolicy {
	case "price":
		slices.SortStableFunc(rows, func(a, b Deployment) int { return cmp.Compare(estimate.rate(a), estimate.rate(b)) })
	case "latency":
		slices.SortStableFunc(rows, func(a, b Deployment) int { return cmp.Compare(latency(a), latency(b)) })
	case "quality":
		slices.SortStableFunc(rows, func(a, b Deployment) int { return cmp.Compare(reliability(b), reliability(a)) })
	case "balanced":
		slices.SortStableFunc(rows, func(a, b Deployment) int { return cmp.Compare(estimate.balanced(b), estimate.balanced(a)) })
	}
}
