package server

import (
	"math"
	"testing"
)

func TestRouteEstimate(t *testing.T) {
	for _, tc := range []struct {
		body map[string]any
		want int64
	}{
		{nil, 1024},
		{map[string]any{"max_tokens": 3.0, "n": 2.0}, 6},
		{map[string]any{"max_tokens": 3.0, "max_completion_tokens": 8.0, "n": 2.0}, 16},
		{map[string]any{"max_tokens": 3.0, "max_completion_tokens": 0.0, "n": -1.0}, 3},
		{map[string]any{"max_tokens": 0.5, "n": math.MaxFloat64}, 1024},
	} {
		got := routeEstimate(81, tc.body)
		if got.InputTokens != 21 || got.OutputTokens != tc.want {
			t.Errorf("%v produced %+v", tc.body, got)
		}
	}
}
