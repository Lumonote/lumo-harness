package gateway

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/llm-gateway/internal/domain"
)

func usagePool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	dsn := os.Getenv("LUMO_TEST_PG_DSN")
	if dsn == "" {
		t.Skip("LUMO_TEST_PG_DSN not configured")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	schema := fmt.Sprintf("provider_usage_%d", time.Now().UnixNano())
	quoted := pgx.Identifier{schema}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+quoted); err != nil {
		admin.Close()
		t.Fatal(err)
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pool.Close(); _, _ = admin.Exec(ctx, "DROP SCHEMA "+quoted+" CASCADE"); admin.Close() })
	return pool
}
func TestSharedProviderCooldownSurvivesReplicaAndRestart(t *testing.T) {
	pool := usagePool(t)
	ctx := context.Background()
	a, err := NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.Close)
	b, err := NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.Close)
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "90")
		w.WriteHeader(429)
	}))
	defer upstream.Close()
	one := New(upstream.Client(), nil)
	one.SetProviderUsageStore(a)
	two := New(upstream.Client(), nil)
	two.SetProviderUsageStore(b)
	up := Upstream{BaseURL: upstream.URL, APIKey: "account-one"}
	if _, err := one.Exchange(ctx, up, []byte(`{}`), false, httptest.NewRecorder()); err == nil {
		t.Fatal("expected 429")
	}
	if _, err := two.Exchange(ctx, up, []byte(`{}`), false, httptest.NewRecorder()); !errors.Is(err, ErrProviderBackoff) {
		t.Fatal("replica bypass", err)
	}
	restarted, err := NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(restarted.Close)
	if _, err := restarted.Admit(ctx, providerKey(up)); !errors.Is(err, ErrProviderBackoff) {
		t.Fatal("restart lost cooldown", err)
	}
	other := up
	other.APIKey = "account-two"
	if _, err := b.Admit(ctx, providerKey(other)); err != nil {
		t.Fatal("independent credential blocked", err)
	}
	if calls.Load() != 1 {
		t.Fatal("rejected traffic reached provider", calls.Load())
	}
	state, err := two.ProviderStatus(ctx, up)
	if err != nil || state.Requests != 1 || state.Failures != 1 || !state.RetryAt.After(time.Now().Add(time.Minute)) {
		t.Fatal(state, err)
	}
}
func TestSharedProviderConcurrentAccountingAndFailureClosed(t *testing.T) {
	pool := usagePool(t)
	ctx := context.Background()
	store, err := NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(store.Close)
	key := providerKey(Upstream{BaseURL: "https://provider.test", APIKey: "secret"})
	var wg sync.WaitGroup
	failures := make(chan error, 30)
	for i := 0; i < 30; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ticket, err := store.Admit(ctx, key)
			if err != nil {
				failures <- err
				return
			}
			if err := store.Finish(ctx, ticket, 200, "", &domain.Usage{PromptTokens: 2, CompletionTokens: 1}); err != nil {
				failures <- err
			}
		}()
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		t.Fatal(err)
	}
	state, err := store.Read(ctx, key)
	if err != nil || state.Requests != 30 || state.InputTokens != 60 || state.OutputTokens != 30 {
		t.Fatal(state, err)
	}
	pool.Close()
	if _, err := store.Admit(ctx, key); !errors.Is(err, ErrProviderStateUnavailable) {
		t.Fatal("DB failure must not admit", err)
	}
	if _, err := store.Read(ctx, key); !errors.Is(err, ErrProviderStateUnavailable) {
		t.Fatal("DB failure must not report healthy", err)
	}
}

type unavailableProviderStore struct{}

func (unavailableProviderStore) Admit(context.Context, [32]byte) (ProviderAdmission, error) {
	return ProviderAdmission{}, ErrProviderStateUnavailable
}
func (unavailableProviderStore) Finish(context.Context, ProviderAdmission, int, string, *domain.Usage) error {
	return nil
}
func (unavailableProviderStore) Read(context.Context, [32]byte) (ProviderUsage, error) {
	return ProviderUsage{}, ErrProviderStateUnavailable
}
func TestSharedProviderUnavailableDoesNotDispatch(t *testing.T) {
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++; w.WriteHeader(200) }))
	defer upstream.Close()
	gw := New(upstream.Client(), nil)
	gw.SetProviderUsageStore(unavailableProviderStore{})
	if _, err := gw.Exchange(context.Background(), Upstream{BaseURL: upstream.URL}, []byte(`{}`), false, httptest.NewRecorder()); !errors.Is(err, ErrProviderStateUnavailable) || calls != 0 {
		t.Fatal(err, calls)
	}
}

func TestSharedProviderRecoversUnknownCompletionAndFencesLateReceipt(t *testing.T) {
	pool := usagePool(t)
	ctx := context.Background()
	first, err := NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(first.Close)
	survivor, err := NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(survivor.Close)
	key := providerKey(Upstream{BaseURL: "https://provider.test", APIKey: "crash-account"})
	ticket, err := first.Admit(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	state, err := survivor.Read(ctx, key)
	if err != nil || state.PendingRequests != 1 || state.UncertainCompletions != 0 {
		t.Fatal("live owner was treated as dead", state, err)
	}
	first.Close() // Equivalent to PG observing the crashed replica's socket close.
	if _, err := survivor.Admit(ctx, key); !errors.Is(err, ErrProviderBackoff) {
		t.Fatal("uncertain response must cool down", err)
	}
	state, err = survivor.Read(ctx, key)
	if err != nil || state.UncertainCompletions != 1 || state.PendingRequests != 0 || !state.RetryAt.After(time.Now().Add(4*time.Minute)) {
		t.Fatal(state, err)
	}
	if err := first.Finish(ctx, ticket, 200, "", &domain.Usage{PromptTokens: 100}); err != nil {
		t.Fatal(err)
	}
	state, err = survivor.Read(ctx, key)
	if err != nil || state.InputTokens != 0 || state.UncertainCompletions != 1 || state.RetryAt.IsZero() {
		t.Fatal("late receipt rewrote unknown completion", state, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE llm_provider_usage SET retry_at=clock_timestamp()-interval '1 second'`); err != nil {
		t.Fatal(err)
	}
	next, err := survivor.Admit(ctx, key)
	if err != nil {
		t.Fatal("cooldown must recover", err)
	}
	if err := survivor.Finish(ctx, next, 200, "", &domain.Usage{PromptTokens: 3}); err != nil {
		t.Fatal(err)
	}
	if err := survivor.Finish(ctx, next, 200, "", &domain.Usage{PromptTokens: 3}); err != nil {
		t.Fatal(err)
	}
	state, err = survivor.Read(ctx, key)
	if err != nil || state.InputTokens != 3 || state.Requests != 2 || !state.RetryAt.IsZero() {
		t.Fatal("completion is not idempotent", state, err)
	}
}
func TestSharedProviderFinishFailureClosesOwnerAndRemainsFenced(t *testing.T) {
	pool := usagePool(t)
	ctx := context.Background()
	first, err := NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(first.Close)
	key := providerKey(Upstream{BaseURL: "https://provider.test", APIKey: "db-failure"})
	ticket, err := first.Admit(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := first.Finish(cancelled, ticket, 429, "60", nil); !errors.Is(err, ErrProviderStateUnavailable) {
		t.Fatal(err)
	}
	if _, err := first.Admit(ctx, key); !errors.Is(err, ErrProviderBackoff) {
		t.Fatal("failed persistence must fence following traffic", err)
	}
}
