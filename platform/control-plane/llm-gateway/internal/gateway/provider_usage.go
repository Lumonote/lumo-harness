package gateway

import (
	"crypto/sha256"
	"errors"
	"github.com/lumo-harness/platform/llm-gateway/internal/domain"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

var ErrProviderBackoff = errors.New("provider is cooling down")

type ProviderUsage struct {
	PendingRequests      int64     `json:"pending_requests"`
	UncertainCompletions int64     `json:"uncertain_completions"`
	Requests             int64     `json:"requests"`
	Failures             int64     `json:"failures"`
	InputTokens          int64     `json:"input_tokens"`
	OutputTokens         int64     `json:"output_tokens"`
	RetryAt              time.Time `json:"retry_at"`
	ConsecutiveFailures  int       `json:"consecutive_failures"`
}
type providerTracker struct {
	mu     sync.Mutex
	states map[[32]byte]ProviderUsage
	clock  func() time.Time
}

func newProviderTracker() *providerTracker {
	return &providerTracker{states: map[[32]byte]ProviderUsage{}, clock: time.Now}
}

// Hash the credential in the internal key so account quotas remain independent;
// no credential, URL, or digest is exported through metrics or errors.
func providerKey(up Upstream) [32]byte {
	return sha256.Sum256([]byte(strings.TrimRight(up.BaseURL, "/") + "\x00" + up.APIKey))
}
func (t *providerTracker) admit(up Upstream) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	k := providerKey(up)
	s := t.states[k]
	if t.clock().Before(s.RetryAt) {
		return ErrProviderBackoff
	}
	s.Requests++
	t.states[k] = s
	return nil
}
func (t *providerTracker) finish(up Upstream, status int, retry string, usage *domain.Usage) {
	t.mu.Lock()
	defer t.mu.Unlock()
	k := providerKey(up)
	s := t.states[k]
	t.states[k] = finishProviderUsage(s, t.clock(), status, retry, usage)
}
func finishProviderUsage(s ProviderUsage, now time.Time, status int, retry string, usage *domain.Usage) ProviderUsage {
	if status == 429 || status >= 500 || status == 0 {
		s.Failures++
		if s.ConsecutiveFailures < 32 {
			s.ConsecutiveFailures++
		}
		shift := s.ConsecutiveFailures - 1
		if shift > 8 {
			shift = 8
		}
		delay := time.Second * time.Duration(1<<shift)
		if seconds, err := strconv.Atoi(retry); err == nil && seconds > 0 {
			if seconds > 300 {
				seconds = 300
			}
			delay = time.Duration(seconds) * time.Second
		} else if at, err := http.ParseTime(retry); err == nil && at.After(now) {
			delay = at.Sub(now)
		}
		if delay > 5*time.Minute {
			delay = 5 * time.Minute
		}
		if next := now.Add(delay); next.After(s.RetryAt) {
			s.RetryAt = next
		}
	} else if status >= 200 && status < 300 && !now.Before(s.RetryAt) {
		s.ConsecutiveFailures = 0
		s.RetryAt = time.Time{}
	}
	if usage != nil {
		s.InputTokens += usage.PromptTokens
		s.OutputTokens += usage.CompletionTokens
	}
	return s
}
func (g *Gateway) Usage(up Upstream) ProviderUsage {
	g.usage.mu.Lock()
	defer g.usage.mu.Unlock()
	return g.usage.states[providerKey(up)]
}
