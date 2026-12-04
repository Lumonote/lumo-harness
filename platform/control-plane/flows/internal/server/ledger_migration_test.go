package server_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/engine"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func seedLedgerIdentity(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	_, err := pool.Exec(context.Background(), `CREATE TABLE governance_users(realm TEXT,id TEXT,primary_dept_id TEXT,status TEXT);CREATE TABLE governance_roles(realm TEXT,id TEXT,status TEXT);CREATE TABLE governance_user_roles(realm TEXT,user_id TEXT,role_id TEXT,expires_at TIMESTAMPTZ);INSERT INTO governance_users VALUES('r1','author','d','active');INSERT INTO governance_roles VALUES('r1','manager','active');INSERT INTO governance_user_roles VALUES('r1','author','manager',NULL)`)
	if err != nil {
		t.Fatal(err)
	}
}

func TestLegacyRunMigrationNeverInfersNoDispatchFromMissingLedger(t *testing.T) {
	for _, manual := range []bool{false, true} {
		t.Run(fmt.Sprintf("manual=%t", manual), func(t *testing.T) {
			testDSN(t)
			var effects atomic.Int32
			effects.Store(1)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := effects.Add(1)
				_ = json.NewEncoder(w).Encode(map[string]any{"status": 200, "execution": map[string]any{"id": fmt.Sprint("effect-", n), "state": "completed"}})
			}))
			defer upstream.Close()
			ts, pool, seed := newTestServer(t, engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"})
			seed("p", map[string]string{"author": "owner", "reviewer": "editor"})
			seedLedgerIdentity(t, pool)
			ctx := context.Background()
			st := store.New(pool)
			f := publishDurableFlow(t, st, "legacy-migration", json.RawMessage(`{"nodes":[{"id":"write","operator":"connector.invoke","config":{"connectorId":"c","operation":"write"}},{"id":"later","operator":"echo"}],"edges":[{"from":"write","to":"later"}]}`))
			// Restore the actual pre-upgrade run columns before inserting historical data.
			if _, err := pool.Exec(ctx, `ALTER TABLE flow_runs DROP COLUMN ledger_version,DROP COLUMN generation,DROP COLUMN execution_user_id`); err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 2; i++ {
				// The second insert also models an old binary still writing after migration.
				var trigger uint64
				if err := pool.QueryRow(ctx, `INSERT INTO flow_trigger_outbox(realm,event_name,payload) VALUES('r1','legacy','{"order":"one"}') RETURNING id`).Scan(&trigger); err != nil {
					t.Fatal(err)
				}
				if manual {
					if _, err := pool.Exec(ctx, `INSERT INTO flow_manual_requests(realm,user_id,flow_id,request_key,trigger_id) VALUES('r1','author',$1,$2,$3)`, f.ID, fmt.Sprint("legacy-", i), trigger); err != nil {
						t.Fatal(err)
					}
				}
				var run int64
				if err := pool.QueryRow(ctx, `INSERT INTO flow_runs(trigger_id,automation_id,flow_id,flow_version,status,claimed_at,error,finished_at,output) VALUES($1,'legacy-auto',$2,1,'failed',0,'worker exited after first write',now(),'{"outputs":{"write":{"status":200}},"order":["write"]}') RETURNING id`, trigger, f.ID).Scan(&run); err != nil {
					t.Fatal(err)
				}
				for init := 0; init < 2; init++ {
					if err := st.Init(ctx); err != nil {
						t.Fatal(err)
					}
				}
				var owner, status string
				var version, generation, nodes int
				if err := pool.QueryRow(ctx, `SELECT execution_user_id,ledger_version,generation,status,(SELECT count(*) FROM flow_manual_node_attempts WHERE run_id=r.id) FROM flow_runs r WHERE id=$1`, run).Scan(&owner, &version, &generation, &status, &nodes); err != nil {
					t.Fatal(err)
				}
				if owner != "author" || version != 0 || generation != 1 || status != "failed" || nodes != 0 {
					t.Fatalf("migration invented durable state owner=%q protocol=%d generation=%d status=%s nodes=%d", owner, version, generation, status, nodes)
				}
				if !manual {
					if started, err := st.StartTriggerRun(ctx, trigger, "legacy-auto", f.ID, 1); err != nil || started {
						t.Fatalf("old delivery restarted %t %v", started, err)
					}
				}
				path := fmt.Sprintf("%s/v1/flows/%s/runs/%d", ts.URL, f.ID, run)
				response, body := do(t, "POST", path+"/resume", `{}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
				if response.StatusCode != 409 || !strings.Contains(body, "durable execution protocol") || effects.Load() != 1 {
					t.Fatalf("unsafe migrated resume %d %s effects=%d", response.StatusCode, body, effects.Load())
				}
				if err := pool.QueryRow(ctx, `SELECT ledger_version,generation,status,(SELECT count(*) FROM flow_manual_node_attempts WHERE run_id=r.id) FROM flow_runs r WHERE id=$1`, run).Scan(&version, &generation, &status, &nodes); err != nil {
					t.Fatal(err)
				}
				if version != 0 || generation != 1 || status != "failed" || nodes != 0 {
					t.Fatal("rejected resume mutated historical evidence")
				}
			}
		})
	}
}

func TestNewLedgerPreDispatchFailureResumesAfterAuthorityRestored(t *testing.T) {
	for _, manual := range []bool{false, true} {
		t.Run(fmt.Sprintf("manual=%t", manual), func(t *testing.T) {
			testDSN(t)
			var effects atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				effects.Add(1)
				_, _ = w.Write([]byte(`{"status":200,"execution":{"id":"effect","state":"completed"}}`))
			}))
			defer upstream.Close()
			runtime := engine.RuntimeConfig{ConnectorURL: upstream.URL, ControlToken: "token"}
			ts, pool, seed := newTestServer(t, runtime)
			seed("p", map[string]string{"author": "owner", "reviewer": "editor"})
			seedLedgerIdentity(t, pool)
			ctx := context.Background()
			st := store.New(pool)
			raw := json.RawMessage(`{"nodes":[{"id":"write","operator":"connector.invoke","config":{"connectorId":"c","operation":"write"}}],"edges":[]}`)
			f := publishDurableFlow(t, st, "predispatch", raw)
			var run store.ManualRun
			if manual {
				var started bool
				var err error
				run, started, err = st.StartManualRun(ctx, "r1", "author", f.ID, "new-run", 1, json.RawMessage(`{}`))
				if err != nil || !started {
					t.Fatalf("manual start %t %v", started, err)
				}
			} else {
				var trigger uint64
				if err := pool.QueryRow(ctx, `INSERT INTO flow_trigger_outbox(realm,event_name,payload) VALUES('r1','new','{}') RETURNING id`).Scan(&trigger); err != nil {
					t.Fatal(err)
				}
				if started, err := st.StartTriggerRun(ctx, trigger, "auto", f.ID, 1); err != nil || !started {
					t.Fatalf("automatic start %t %v", started, err)
				}
				var err error
				run, err = st.TriggerRun(ctx, trigger, "auto")
				if err != nil {
					t.Fatal(err)
				}
			}
			if _, err := pool.Exec(ctx, `DELETE FROM project_members WHERE project_id='p' AND user_id='author'`); err != nil {
				t.Fatal(err)
			}
			var def domain.Definition
			if err := json.Unmarshal(raw, &def); err != nil {
				t.Fatal(err)
			}
			runCtx := engine.WithIdentity(ctx, observability.Identity{Realm: "r1", UserID: "author", ProjectID: "p", Roles: []string{"manager"}})
			failed, err := engine.New(runtime).RunDurable(runCtx, st, run, &def, map[string]any{})
			if err != nil || failed.Status != "failed" || len(failed.Nodes) != 0 || effects.Load() != 0 {
				t.Fatalf("pre-dispatch failure not fenced %+v %v effects=%d", failed, err, effects.Load())
			}
			if _, err := pool.Exec(ctx, `INSERT INTO project_members(project_id,user_id,role) VALUES('p','author','owner')`); err != nil {
				t.Fatal(err)
			}
			// Init must preserve an explicitly recorded new protocol, even with no nodes.
			for i := 0; i < 2; i++ {
				if err := st.Init(ctx); err != nil {
					t.Fatal(err)
				}
			}
			var version int
			if err := pool.QueryRow(ctx, `SELECT ledger_version FROM flow_runs WHERE id=$1`, run.ID).Scan(&version); err != nil || version != 1 {
				t.Fatalf("new protocol changed %d %v", version, err)
			}
			path := fmt.Sprintf("%s/v1/flows/%s/runs/%d", ts.URL, f.ID, run.ID)
			response, body := do(t, "POST", path+"/resume", `{}`, auth("author", "r1", map[string]string{"X-Lumo-Roles": "manager"}))
			if response.StatusCode != 200 || effects.Load() != 1 {
				t.Fatalf("safe new run cannot recover %d %s effects=%d", response.StatusCode, body, effects.Load())
			}
			receipt := readManualResult(t, path+"/result")
			if receipt.Status != "succeeded" || receipt.Generation != 2 || len(receipt.Nodes) != 1 || receipt.Nodes[0].Status != "succeeded" {
				t.Fatalf("new protocol recovery %+v", receipt)
			}
		})
	}
}
