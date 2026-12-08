package gateway

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestProviderBackoffAndUsage(t *testing.T) {
	now := time.Unix(1000, 0)
	calls := 0
	status := 429
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Retry-After", "30")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"model":"m","usage":{"prompt_tokens":12,"completion_tokens":4}}`))
	}))
	defer server.Close()
	gateway := New(server.Client(), nil)
	gateway.usage.clock = func() time.Time { return now }
	up := Upstream{BaseURL: server.URL, APIKey: "one"}
	result, err := gateway.Exchange(context.Background(), up, []byte(`{}`), false, httptest.NewRecorder())
	if err == nil || !result.Retryable {
		t.Fatal("expected initial rejection")
	}
	_, err = gateway.Exchange(context.Background(), up, []byte(`{}`), false, httptest.NewRecorder())
	if !errors.Is(err, ErrProviderBackoff) || calls != 1 {
		t.Fatal("cooldown must reject before upstream", err, calls)
	}
	other := Upstream{BaseURL: server.URL, APIKey: "two"}
	_, _ = gateway.Exchange(context.Background(), other, []byte(`{}`), false, httptest.NewRecorder())
	if calls != 2 {
		t.Fatal("accounts must remain independent")
	}
	now = now.Add(31 * time.Second)
	status = 200
	result, err = gateway.Exchange(context.Background(), up, []byte(`{}`), false, httptest.NewRecorder())
	if err != nil || !result.Complete {
		t.Fatal(err)
	}
	usage := gateway.Usage(up)
	if usage.Requests != 2 || usage.Failures != 1 || usage.InputTokens != 12 || usage.OutputTokens != 4 || !usage.RetryAt.IsZero() {
		t.Fatal(usage)
	}
}
func TestProviderBackoffDateAndExponentialBound(t *testing.T) {
	tracker := newProviderTracker()
	now := time.Unix(1000, 0)
	tracker.clock = func() time.Time { return now }
	up := Upstream{BaseURL: "https://provider.test"}
	tracker.finish(up, 503, now.Add(40*time.Second).UTC().Format(http.TimeFormat), nil)
	if got := tracker.states[providerKey(up)].RetryAt.Sub(now); got != 40*time.Second {
		t.Fatal(got)
	}
	for i := 0; i < 50; i++ {
		tracker.finish(up, 503, "", nil)
	}
	if got := tracker.states[providerKey(up)].RetryAt.Sub(now); got > 5*time.Minute || got < time.Minute {
		t.Fatal(got)
	}
}
