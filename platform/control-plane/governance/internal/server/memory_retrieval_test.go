package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestMemoryCandidateResolveRechecksCurrentAuthorityAndEvidence(t *testing.T) {
	for _, change := range []string{"none", "revision", "expiry", "withdraw", "artifact", "digest", "task-access", "project-access", "space-access", "space-incarnation", "new-attempt", "user-disabled"} {
		t.Run(change, func(t *testing.T) {
			h, pool, permissions := collaborationRecordsFixture(t)
			root := "/v1/projects/p1/memories"
			created := collaborationRequest(h, "POST", root, "u1", `{"task_id":"task-1","run_id":"run-1","artifact_id":"artifact-1","space_id":"space-1","title":"Recovery policy","text":"Backup snapshots are retained for thirty days"}`)
			var m domain.ProjectMemory
			if created.Code != 201 || json.Unmarshal(created.Body.Bytes(), &m) != nil {
				t.Fatalf("create: %d %s", created.Code, created.Body)
			}
			published := collaborationRequest(h, "POST", root+"/"+m.ID+"/publish", "u1", `{"expected_revision":1}`)
			if published.Code != 200 || json.Unmarshal(published.Body.Bytes(), &m) != nil {
				t.Fatalf("publish: %d %s", published.Code, published.Body)
			}
			sql := map[string]string{
				"revision":          `UPDATE governance_project_memories SET revision=revision+1`,
				"expiry":            `UPDATE governance_project_memories SET expires_at=now()-interval '1 second'`,
				"withdraw":          `UPDATE governance_project_memories SET state='withdrawn'`,
				"artifact":          `UPDATE governance_task_artifacts SET revoked_at=now()`,
				"digest":            `UPDATE governance_task_artifacts SET sha256=repeat('b',64)`,
				"task-access":       `DELETE FROM governance_task_collaborators WHERE subject_id='u2'`,
				"project-access":    `DELETE FROM project_members WHERE user_id='u2'`,
				"space-incarnation": `UPDATE project_spaces SET incarnation=gen_random_uuid()`,
				"new-attempt":       `INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state) VALUES('run-2','r1','task-1',2,'user:worker','FAILED')`,
				"user-disabled":     `UPDATE governance_users SET status='disabled' WHERE id='u2'`,
			}[change]
			if sql != "" {
				if _, err := pool.Exec(context.Background(), sql); err != nil {
					t.Fatal(err)
				}
			}
			if change == "space-access" {
				permissions.Store([]string{})
			}
			body := fmt.Sprintf(`{"candidates":[{"id":%q,"revision":%d}]}`, m.ID, m.Revision)
			w := collaborationRequest(h, "POST", root+"/resolve", "u2", body)
			if change == "user-disabled" || change == "project-access" {
				if w.Code != 403 {
					t.Fatalf("disabled: %d %s", w.Code, w.Body)
				}
				return
			}
			var out struct {
				Memories []domain.ProjectMemory `json:"memories"`
			}
			want := 0
			if change == "none" {
				want = 1
			}
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.Memories) != want {
				t.Fatalf("resolve: %d %s; want %d", w.Code, w.Body, want)
			}
			wrongProject := collaborationRequest(h, "POST", "/v1/projects/p2/memories/resolve", "u2", body)
			if wrongProject.Code == 200 && json.Unmarshal(wrongProject.Body.Bytes(), &out) == nil && len(out.Memories) != 0 {
				t.Fatal("cross-project reference returned")
			}
		})
	}
}

func TestMemoryResolveRejectsMalformedOrDuplicateCandidates(t *testing.T) {
	h, _, _ := collaborationRecordsFixture(t)
	for _, body := range []string{`{}`, `{"candidates":[{"id":"x","revision":0}]}`, `{"candidates":[{"id":"x","revision":1},{"id":"x","revision":2}]}`} {
		w := collaborationRequest(h, "POST", "/v1/projects/p1/memories/resolve", "u2", body)
		if w.Code != 400 {
			t.Fatalf("invalid candidate: %d %s", w.Code, w.Body)
		}
	}
}

func TestMemoryResolveClosesSpaceRPCAwaitWindow(t *testing.T) {
	for _, mutation := range []string{
		`DELETE FROM governance_task_collaborators WHERE subject_id='u2'`,
		`UPDATE governance_task_artifacts SET revoked_at=now()`,
		`UPDATE governance_task_artifacts SET sha256=repeat('b',64)`,
		`UPDATE project_spaces SET incarnation=gen_random_uuid()`,
	} {
		t.Run(mutation, func(t *testing.T) {
			var armed atomic.Bool
			var db *pgxpool.Pool
			errors := make(chan error, 1)
			h, pool, _ := collaborationRecordsFixture(t, func() {
				if armed.CompareAndSwap(true, false) {
					_, err := db.Exec(context.Background(), mutation)
					errors <- err
				}
			})
			db = pool
			created := collaborationRequest(h, "POST", "/v1/projects/p1/memories", "u1", `{"task_id":"task-1","run_id":"run-1","artifact_id":"artifact-1","space_id":"space-1","title":"Fact","text":"A published assertion"}`)
			var m domain.ProjectMemory
			if created.Code != 201 || json.Unmarshal(created.Body.Bytes(), &m) != nil {
				t.Fatalf("create: %d %s", created.Code, created.Body)
			}
			published := collaborationRequest(h, "POST", "/v1/projects/p1/memories/"+m.ID+"/publish", "u1", `{"expected_revision":1}`)
			if published.Code != 200 || json.Unmarshal(published.Body.Bytes(), &m) != nil {
				t.Fatalf("publish: %d %s", published.Code, published.Body)
			}
			armed.Store(true)
			w := collaborationRequest(h, "POST", "/v1/projects/p1/memories/resolve", "u2", fmt.Sprintf(`{"candidates":[{"id":%q,"revision":%d}]}`, m.ID, m.Revision))
			if err := <-errors; err != nil {
				t.Fatal(err)
			}
			var out struct {
				Memories []domain.ProjectMemory `json:"memories"`
			}
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.Memories) != 0 {
				t.Fatalf("stale content returned after permission RPC: %d %s", w.Code, w.Body)
			}
		})
	}
}

func prepareMemoryBatchTrustedSource(t *testing.T, h http.Handler, pool *pgxpool.Pool) {
	t.Helper()
	if _, err := pool.Exec(context.Background(), `DELETE FROM governance_task_artifacts; DELETE FROM governance_task_results; UPDATE governance_delegation_tasks SET state='RUNNING',business_state='EXECUTING'; UPDATE governance_task_runs SET state='RUNNING'`); err != nil {
		t.Fatal(err)
	}
	base := "/v1/tasks/task-1/runs/run-1/trusted-delivery"
	w := collaborationRequest(h, "PUT", base+"/prepare", "worker", `{"kind":"human","node_id":"node-1","session_ref":"session-1"}`)
	var delivery domain.TrustedDelivery
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &delivery) != nil {
		t.Fatalf("prepare trusted source: %d %s", w.Code, w.Body)
	}
	result, _ := json.Marshal(map[string]any{"contract_digest": delivery.ContractDigest, "result": domain.TaskResult{TaskID: "task-1", RunID: "run-1", NodeID: "node-1", SessionRef: "session-1", State: "COMPLETED", Summary: "Accepted fact", Output: json.RawMessage(`[{"type":"text","text":"Verified project fact"}]`)}})
	w = collaborationRequest(h, "PUT", base+"/result", "worker", string(result))
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &delivery) != nil {
		t.Fatalf("submit trusted source: %d %s", w.Code, w.Body)
	}
	review, _ := json.Marshal(domain.TrustedDeliveryReview{ContractDigest: delivery.ContractDigest, ManifestDigest: delivery.ManifestDigest, Verdict: "approve"})
	w = collaborationRequest(h, "POST", base+"/review", "u1", string(review))
	if w.Code != 200 {
		t.Fatalf("review trusted source: %d %s", w.Code, w.Body)
	}
	for _, event := range []string{"submit_review", "complete"} {
		w = collaborationRequest(h, "POST", "/v1/tasks/task-1/transition", "u1", fmt.Sprintf(`{"event":%q,"contract_tests_pass":true,"smoke_pass":true}`, event))
		if w.Code != 200 {
			t.Fatalf("accept trusted source: %d %s", w.Code, w.Body)
		}
	}
}

func TestMemoryBatchRechecksEarlierResults(t *testing.T) {
	mutations := map[string]string{
		"none":              `SELECT id FROM target`,
		"withdraw":          `UPDATE governance_project_memories SET state='withdrawn',revision=revision+1 WHERE id=(SELECT id FROM target)`,
		"expiry":            `UPDATE governance_project_memories SET expires_at=now()-interval '1 second' WHERE id=(SELECT id FROM target)`,
		"artifact-revoked":  `UPDATE governance_task_artifacts SET revoked_at=now() WHERE id=(SELECT artifact_id FROM target)`,
		"artifact-digest":   `UPDATE governance_task_artifacts SET sha256=repeat('b',64) WHERE id=(SELECT artifact_id FROM target)`,
		"task-access":       `DELETE FROM governance_task_collaborators WHERE task_id=(SELECT task_id FROM target) AND subject_id='u2'`,
		"project-access":    `DELETE FROM project_members WHERE project_id=(SELECT project_id FROM target) AND user_id='u2'`,
		"space-incarnation": `UPDATE project_spaces SET incarnation=gen_random_uuid() WHERE space_id=(SELECT space_id FROM target)`,
		"new-attempt":       `INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state) SELECT 'run-2',realm,task_id,2,'user:worker','FAILED' FROM target`,
		"user-disabled":     `UPDATE governance_users SET status='disabled' WHERE id='u2' AND EXISTS(SELECT 1 FROM target)`,
		"trusted-approval":  `UPDATE governance_trusted_deliveries SET review=NULL WHERE task_id=(SELECT task_id FROM target)`,
		"trusted-authority": `UPDATE governance_delegation_tasks SET collaborators_revision=collaborators_revision+1 WHERE id=(SELECT task_id FROM target)`,
		"trusted-reviewer":  `DELETE FROM governance_user_roles WHERE user_id='u1' AND EXISTS(SELECT 1 FROM target)`,
	}
	for _, mode := range []string{"resolve", "list"} {
		for name, mutation := range mutations {
			t.Run(mode+"/"+name, func(t *testing.T) {
				var armed atomic.Bool
				var calls atomic.Int32
				var pool *pgxpool.Pool
				var firstID string
				failures := make(chan error, 1)
				h, db, _ := collaborationRecordsFixture(t, func() {
					if armed.Load() && calls.Add(1) == 2 {
						_, err := pool.Exec(context.Background(), `WITH target AS (SELECT * FROM governance_project_memories WHERE id=$1) `+mutation, firstID)
						failures <- err
					}
				})
				pool = db
				artifact := "artifact-1"
				if strings.HasPrefix(name, "trusted-") {
					prepareMemoryBatchTrustedSource(t, h, pool)
					artifact = ""
				}
				root := "/v1/projects/p1/memories"
				var memories []domain.ProjectMemory
				for i := 0; i < 2; i++ {
					body := fmt.Sprintf(`{"request_key":"review-%d","task_id":"task-1","run_id":"run-1","artifact_id":%q,"space_id":"space-1","title":"Fact %d","text":"Different assertion %d"}`, i, artifact, i, i)
					w := collaborationRequest(h, "POST", root, "u1", body)
					var m domain.ProjectMemory
					if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &m) != nil {
						t.Fatalf("create: %d %s", w.Code, w.Body)
					}
					w = collaborationRequest(h, "POST", root+"/"+m.ID+"/publish", "u1", `{"expected_revision":1}`)
					if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil {
						t.Fatalf("publish: %d %s", w.Code, w.Body)
					}
					memories = append(memories, m)
				}
				// Lists read newest first; explicit references retain request order.
				if mode == "list" {
					memories[0], memories[1] = memories[1], memories[0]
				}
				firstID = memories[0].ID
				armed.Store(true)
				method, path, body := "GET", root+"?state=published", ""
				if mode == "resolve" {
					method, path, body = "POST", root+"/resolve", fmt.Sprintf(`{"candidates":[{"id":%q,"revision":%d},{"id":%q,"revision":%d}]}`, memories[0].ID, memories[0].Revision, memories[1].ID, memories[1].Revision)
				}
				w := collaborationRequest(h, method, path, "u2", body)
				if calls.Load() < 2 {
					t.Fatalf("second remote authorization not reached: %d %s", w.Code, w.Body)
				}
				if err := <-failures; err != nil {
					t.Fatal(err)
				}
				var out struct {
					Memories []domain.ProjectMemory `json:"memories"`
				}
				if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil {
					t.Fatalf("query: %d %s", w.Code, w.Body)
				}
				want := 0
				if name == "none" {
					want = 2
				} else if name == "withdraw" || name == "expiry" {
					want = 1
				}
				if len(out.Memories) != want {
					t.Fatalf("want %d current memories: %s", want, w.Body)
				}
				for i, m := range out.Memories {
					if name == "none" && m.ID != memories[i].ID {
						t.Fatalf("response reordered references: %s", w.Body)
					}
					if name != "none" && m.ID == firstID {
						t.Fatalf("response included earlier result invalidated while authorizing second result: %s", w.Body)
					}
				}
			})
		}
	}
}

func TestMemoryResolveAfterOrganizationLockWait(t *testing.T) {
	var armed atomic.Bool
	var pool *pgxpool.Pool
	var blocker pgx.Tx
	entered := make(chan error, 1)
	h, db, _ := collaborationRecordsFixture(t, func() {
		if armed.CompareAndSwap(true, false) {
			var err error
			blocker, err = pool.Begin(context.Background())
			if err == nil {
				_, err = blocker.Exec(context.Background(), `SELECT pg_advisory_xact_lock(hashtextextended('lumo:organization:' || $1, 0))`, "r1")
			}
			entered <- err
		}
	})
	pool = db
	root := "/v1/projects/p1/memories"
	w := collaborationRequest(h, "POST", root, "u1", `{"task_id":"task-1","run_id":"run-1","artifact_id":"artifact-1","space_id":"space-1","title":"Fact","text":"Must disappear after revocation"}`)
	var m domain.ProjectMemory
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &m) != nil {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	w = collaborationRequest(h, "POST", root+"/"+m.ID+"/publish", "u1", `{"expected_revision":1}`)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil {
		t.Fatalf("publish: %d %s", w.Code, w.Body)
	}
	armed.Store(true)
	done := make(chan string, 1)
	go func() {
		w := collaborationRequest(h, "POST", root+"/resolve", "u2", fmt.Sprintf(`{"candidates":[{"id":%q,"revision":%d}]}`, m.ID, m.Revision))
		done <- fmt.Sprintf("%d %s", w.Code, w.Body.String())
	}()
	if err := <-entered; err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback(context.Background())
	deadline := time.Now().Add(3 * time.Second)
	waiting := false
	for time.Now().Before(deadline) {
		if err := pool.QueryRow(context.Background(), `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted=false)`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !waiting {
		t.Fatal("final resolution did not wait on organization lock")
	}
	if _, err := blocker.Exec(context.Background(), `DELETE FROM governance_task_collaborators WHERE subject_id='u2'`); err != nil {
		t.Fatal(err)
	}
	if err := blocker.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
	response := <-done
	t.Log(response)
	if response != "200 {\"memories\":[]}\n" {
		t.Fatalf("revoked grant survived final lock wait: %s", response)
	}
}
