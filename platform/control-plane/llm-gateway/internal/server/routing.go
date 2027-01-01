package server

import (
	"math"
	"slices"

	"github.com/lumo-harness/platform/llm-gateway/internal/store"
)

// A rough price comparison using the original body, before model substitution
// and gateway-injected options. Neither billing nor admission uses this estimate.
func routeEstimate(bodyBytes int, raw map[string]any) store.RouteEstimate {
	positive := func(key string, fallback int64) int64 {
		n, _ := raw[key].(float64)
		if n > 0 && n <= math.MaxInt32 && math.Trunc(n) == n {
			return int64(n)
		}
		return fallback
	}
	out := positive("max_completion_tokens", positive("max_tokens", 1024))
	return store.RouteEstimate{InputTokens: int64(bodyBytes+3) / 4, OutputTokens: out * positive("n", 1)}
}

func sameRoute(current, planned store.Deployment) bool {
	return current.ID == planned.ID && current.ActualModel == planned.ActualModel &&
		current.APIKey == planned.APIKey && current.UpstreamBaseURL == planned.UpstreamBaseURL &&
		current.PriceInPerMtok == planned.PriceInPerMtok && current.PriceOutPerMtok == planned.PriceOutPerMtok &&
		current.RoutingPolicy == planned.RoutingPolicy
}

func stillAllowed(current []store.Deployment, planned store.Deployment, fallback bool) bool {
	return slices.ContainsFunc(current, func(d store.Deployment) bool {
		return sameRoute(d, planned) && (!fallback || d.ApprovedFallback)
	})
}
