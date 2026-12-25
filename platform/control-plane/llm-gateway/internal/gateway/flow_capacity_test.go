package gateway

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestFlowCapacityAcrossReplicas(t *testing.T) {
	ctx := context.Background()
	pool := usagePool(t)
	setup := func() (*Gateway, *PgProviderUsage) {
		st, err := NewPgProviderUsage(ctx, pool)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(st.Close)
		g := New(nil, nil)
		g.SetProviderUsageStore(st)
		return g, st
	}
	a, sa := setup()
	b, sb := setup()
	up := Upstream{BaseURL: "https://mock.invalid", APIKey: "acct"}
	key := providerKey(up)
	receipts := map[string]string{}
	next := func(op, realm string) FlowWake {
		return FlowWake{Operation: op, Fingerprint: "same", Realm: realm, Expires: time.Now().Unix() + 30, Receipt: receipts[op]}
	}
	waitFor := func(g *Gateway, wake FlowWake) FlowWake {
		t.Helper()
		var wait *FlowWait
		if _, err := g.AdmitFlow(ctx, up, wake); !errors.As(err, &wait) || wait.RetryAfter <= 0 {
			t.Fatalf("expected waiting, got %v", err)
		}
		if wait.Receipt == "" || wait.Receipt == wake.Receipt {
			t.Fatal("receipt not rotated")
		}
		receipts[wake.Operation] = wait.Receipt
		wake.Receipt = wait.Receipt
		return wake
	}
	release := func() {
		if _, err := pool.Exec(ctx, "UPDATE llm_provider_usage SET retry_at=clock_timestamp()-interval '1 second'"); err != nil {
			t.Fatal(err)
		}
	}
	// An existing ordinary request sets the account's actual shared cooldown.
	ticket, err := sa.Admit(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	first := next("one", "r1")
	first = waitFor(b, first) // ordinary in-flight requests take priority
	if err := sa.Finish(ctx, ticket, 429, "30", nil); err != nil {
		t.Fatal(err)
	}
	stale := first
	first = waitFor(a, first)
	first = waitFor(b, first)
	if _, err = b.AdmitFlow(ctx, up, stale); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("spent receipt", err)
	}
	stale.Receipt = ""
	if _, err = b.AdmitFlow(ctx, up, stale); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("fresh request bypassed pending proof", err)
	}
	orphan := first
	orphan.Operation = "orphan"
	if _, err = b.AdmitFlow(ctx, up, orphan); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("recreated missing operation", err)
	}
	changed := first
	changed.Fingerprint = "changed"
	if _, err = b.AdmitFlow(ctx, up, changed); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("mutated job", err)
	}
	other := Upstream{BaseURL: up.BaseURL, APIKey: "different"}
	if _, err = b.AdmitFlow(ctx, other, first); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("changed route", err)
	}
	if _, err = b.AdmitFlow(ctx, other, next("other", "r2")); err != nil {
		t.Fatal("independent credential", err)
	}
	state, err := sa.Read(ctx, key)
	if err != nil || state.Requests != 1 || state.PendingRequests != 0 {
		t.Fatal("polls consumed quota", state, err)
	}
	release()
	// Simultaneous requests from two replicas for the same intent have one winner.
	var wg sync.WaitGroup
	results := make(chan ProviderAdmission, 2)
	errs := make(chan error, 2)
	for _, g := range []*Gateway{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ad, e := g.AdmitFlow(ctx, up, first)
			if e != nil {
				errs <- e
				return
			}
			results <- ad
		}()
	}
	wg.Wait()
	if len(results) != 1 || len(errs) != 1 {
		t.Fatalf("success=%d errors=%d", len(results), len(errs))
	}
	if err := <-errs; !errors.Is(err, ErrFlowConsumed) {
		t.Fatal(err)
	}
	active := <-results
	// A busy account must not release 100 queued jobs on the next wake.
	for i := 0; i < 100; i++ {
		waitFor(a, next(fmt.Sprintf("batch-%d", i), "r1"))
	}
	second := next("second", "r2")
	second = waitFor(b, second)
	if err := sa.Finish(ctx, active, 200, "", nil); err != nil {
		t.Fatal(err)
	}
	waitFor(a, next("batch-0", "r1")) // r2 gets a turn ahead of r1
	admitted, err := b.AdmitFlow(ctx, up, second)
	if err != nil {
		t.Fatal(err)
	}
	if err := sb.Finish(ctx, admitted, 429, "30", nil); err != nil {
		t.Fatal(err)
	}
	waitFor(a, next("batch-0", "r1"))
	release()
	lost, err := a.AdmitFlow(ctx, up, next("batch-0", "r1"))
	if err != nil {
		t.Fatal(err)
	}
	sa.Close()
	waitFor(b, next("batch-1", "r1"))
	if err := sb.Finish(ctx, lost, 200, "", nil); err != nil {
		t.Fatal(err)
	}
	state, err = sb.Read(ctx, key)
	if err != nil || state.UncertainCompletions != 1 || state.PendingRequests != 0 || state.Requests != 4 {
		t.Fatal(state, err)
	}
	if _, err = b.AdmitFlow(ctx, up, first); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("finished job reclaimed", err)
	}
	if _, err = b.AdmitFlow(ctx, up, next("batch-0", "r1")); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("uncertain job reclaimed", err)
	}
}

func TestFlowCapacityRequiresStoreAndFreshAuthority(t *testing.T) {
	ctx := context.Background()
	g := New(nil, nil)
	up := Upstream{BaseURL: "https://mock.invalid"}
	job := FlowWake{Operation: "1", Fingerprint: "a", Realm: "r", Expires: time.Now().Unix() - 1}
	if _, err := g.AdmitFlow(ctx, up, job); !errors.Is(err, ErrProviderStateUnavailable) {
		t.Fatal(err)
	}
	pool := usagePool(t)
	st, err := NewPgProviderUsage(ctx, pool)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	g.SetProviderUsageStore(st)
	if _, err := g.AdmitFlow(ctx, up, job); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("expired authorization", err)
	}
	if _, err = pool.Exec(ctx, `INSERT INTO llm_flow_capacity(operation,realm,account_key,fingerprint,queued_at,eligible_until)
 VALUES('1','r',$1,'a',clock_timestamp()-interval '6 minutes',clock_timestamp())`, providerDigest(providerKey(up))); err != nil {
		t.Fatal(err)
	}
	job.Expires = time.Now().Unix() + 30
	if _, err := g.AdmitFlow(ctx, up, job); !errors.Is(err, ErrFlowConsumed) {
		t.Fatal("expired queue deadline", err)
	}
	job.Operation = "2"
	ticket, err := g.AdmitFlow(ctx, up, job)
	if err != nil || !g.ConfirmFlow(ctx, ticket, job) {
		t.Fatal("new provider ticket", err)
	}
	expired := job
	expired.Expires = time.Now().Unix() - 1
	if g.ConfirmFlow(ctx, ticket, expired) {
		t.Fatal("expired ticket dispatched")
	}
	if _, err = pool.Exec(ctx, `UPDATE llm_provider_usage SET retry_at=clock_timestamp()+interval '30 seconds'`); err != nil {
		t.Fatal(err)
	}
	if g.ConfirmFlow(ctx, ticket, job) {
		t.Fatal("new cooldown ignored")
	}
	g.AbortFlow(ctx, ticket)
	if g.ConfirmFlow(ctx, ticket, job) {
		t.Fatal("cancelled ticket dispatched")
	}
}
