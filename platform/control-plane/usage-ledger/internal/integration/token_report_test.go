package integration_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/lumo-harness/platform/usage-ledger/internal/analytics"
	"github.com/lumo-harness/platform/usage-ledger/internal/ledger"
)

func TestTokenRankingsUseAllEventsAndUTC(t *testing.T) {
	ctx := context.Background()
	pool := newPool(t, "ul_token_report_test")
	if err := ledger.Init(ctx, pool); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "TRUNCATE usage_ledger"); err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 3, 8, 0, 0, 0, 0, time.UTC)
	event := func(id, realm, name string, at time.Time, n int64, cost float64) ledger.Row {
		row := mkRow(id, at)
		row.E.Context.Realm, row.E.Context.AgentID = realm, name
		row.E.Context.ProjectID, row.E.Context.UserID, row.E.Model = name, name, name
		row.E.Qty, row.E.Tokens, row.E.CostUSD = float64(n), tokens(n), cost
		return row
	}
	entries := []ledger.Row{
		event("start", "one", "small", start, 2, 20),
		event("end", "one", "small", start.Add(72*time.Hour-time.Microsecond), 1, 10),
		event("other", "two", "small", start, 1, 50),
		event("legacy", "", "small", start, 1, 60),
		event("excluded", "one", "outside", start.Add(72*time.Hour), 999, 999),
	}
	// All these agents are busier than "small" and have lower cost.
	for i := 10; i >= 0; i-- {
		id := fmt.Sprintf("bulk-%02d", i)
		entries = append(entries, event(id, "one", id, start.Add(23*time.Hour+45*time.Minute), 10, float64(i)))
	}
	other := event("other-type", "one", "other", start, 1, 300)
	other.E.CostType, other.E.Unit, other.E.Tokens = "connector.call", "call", nil
	if err := ledger.BatchInsert(ctx, pool, append(entries, other, entries[0])); err != nil {
		t.Fatal(err)
	}
	service, err := analytics.NewService(analytics.NewPgSource(pool))
	if err != nil {
		t.Fatal(err)
	}
	report := func(realm string) analytics.TokenUsageResponse {
		r, err := service.AggregateTokens(ctx, "2026-03-08", "2026-03-10", realm)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	r := report("one")
	want := analytics.TokenUsageTotals{Tokens: 113, CostUSD: 85, Records: 13, ZeroCostRecords: 1}
	if r.Totals != want || len(r.Daily) != 3 || r.Daily[0].Records != 12 || r.Daily[1].Records != 0 ||
		r.Daily[2].Day != "2026-03-10" || r.Daily[2].CostUSD != 10 {
		t.Fatalf("totals %+v daily %+v", r.Totals, r.Daily)
	}
	for _, rank := range []analytics.TokenRankings{r.TokenRankings, r.ByCost} {
		if len(rank.TopModels) != 10 || len(rank.TopAgents) != 10 || len(rank.TopProjects) != 10 || len(rank.TopUsers) != 10 {
			t.Fatalf("incorrect top ten %+v", rank)
		}
	}
	if r.TopModels[0].Model != "bulk-10" || r.TopAgents[9].AgentID != "bulk-01" ||
		r.ByCost.TopProjects[0].ProjectID != "small" || r.ByCost.TopUsers[0].UserID != "small" ||
		r.ByCost.TopModels[0].Model != "small" || r.ByCost.TopAgents[0].AgentID != "small" ||
		r.ByCost.TopAgents[0].Records != 2 || r.ByCost.TopAgents[0].CostUSD != 30 {
		t.Fatalf("unexpected ranks %+v", r)
	}
	global := report("")
	if global.Totals.Records != 15 || global.Totals.CostUSD != 195 ||
		global.ByCost.TopAgents[0].Realm != "" || global.ByCost.TopAgents[1].Realm != "two" ||
		global.ByCost.TopAgents[2].Realm != "one" || global.ByCost.TopAgents[2].CostUSD != 30 {
		t.Fatalf("agent identifiers were mixed across tenants %+v", global)
	}
	empty := report("none")
	if empty.Totals.Records != 0 || len(empty.Daily) != 3 || empty.TopAgents == nil || empty.ByCost.TopModels == nil || len(empty.ByCost.TopAgents) != 0 {
		t.Fatalf("empty report %+v", empty)
	}
}
