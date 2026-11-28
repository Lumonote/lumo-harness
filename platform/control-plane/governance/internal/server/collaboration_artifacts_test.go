package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func connectedArtifactFixture(t *testing.T) (http.Handler, *pgxpool.Pool) {
	t.Helper()
	h, pool, _ := collaborationRecordsFixture(t)
	ctx := context.Background()
	for _, name := range []string{"025_managed_content_lifecycle.sql", "036_managed_task_artifacts.sql"} {
		ddl, err := os.ReadFile("../../../../deploy/migrations/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = pool.Exec(ctx, string(ddl)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `DELETE FROM governance_task_results; DELETE FROM governance_task_artifacts;
INSERT INTO governance_role_permissions(realm,role_id,action,effect) VALUES('r1','manager','task:execution:update','allow');
UPDATE governance_delegation_tasks SET state='RUNNING',business_state='EXECUTING',assignee_worker_id='user:worker';
UPDATE governance_task_runs SET state='RUNNING';`); err != nil {
		t.Fatal(err)
	}
	return h, pool
}

func reserveConnectedPatch(t *testing.T, h http.Handler, pool *pgxpool.Pool) (domain.TaskArtifact, string, string, int) {
	t.Helper()
	const root = "/v1/tasks/task-1/runs/run-1/artifacts"
	w := collaborationRequest(h, "POST", root, "worker", `{"name":"changes.patch","content_type":"text/x-diff"}`)
	var artifact domain.TaskArtifact
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &artifact) != nil || artifact.Status != "pending" || artifact.CreatedBy != "worker" || artifact.TaskID != "task-1" || artifact.RunID != "run-1" || artifact.Realm != "r1" {
		t.Fatalf("reserve current worker patch: %d %s", w.Code, w.Body)
	}
	// Object-store bytes are a fixture here. Exercise the real managed pin,
	// reservation identity, quota, and HTTP completion against PostgreSQL.
	patch := "diff --git a/result.txt b/result.txt\nnew file mode 100644\n--- /dev/null\n+++ b/result.txt\n@@ -0,0 +1 @@\n+verified result\n"
	hash := sha256.Sum256([]byte(patch))
	digest := hex.EncodeToString(hash[:])
	key := "r1/managed-content/v1/11111111-2222-4333-8444-555555555555/" + digest
	if _, err := pool.Exec(context.Background(), `INSERT INTO managed_content_objects(realm,object_id,storage_id,object_key,sha256,byte_size,reservation_kind,reservation_id,state,retain_until,grace_ms)
VALUES('r1','11111111-2222-4333-8444-555555555555','fixture',$1,$2,$3,'task-artifact',$4,'ready',now(),0)`, key, digest, len(patch), artifact.ID); err != nil {
		t.Fatal(err)
	}
	return artifact, key, digest, len(patch)
}

func TestConnectedPatchArtifactToMemoryCandidatePreservesReviewGate(t *testing.T) {
	h, pool := connectedArtifactFixture(t)
	artifact, key, digest, size := reserveConnectedPatch(t, h, pool)
	const root = "/v1/tasks/task-1/runs/run-1/artifacts"
	body, _ := json.Marshal(map[string]any{"storage_key": key, "sha256": digest, "size_bytes": size})
	w := collaborationRequest(h, "PUT", root+"/"+artifact.ID+"/complete", "worker", string(body))
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &artifact) != nil || artifact.Status != "ready" || artifact.SHA256 != digest || artifact.SizeBytes != int64(size) {
		t.Fatalf("complete managed patch: %d %s", w.Code, w.Body)
	}
	var pins, charges int
	if err := pool.QueryRow(context.Background(), `SELECT (SELECT count(*) FROM managed_content_references WHERE reference_id=$1 AND released_at IS NULL),(SELECT count(*) FROM platform_storage_charges WHERE reference_id=$1 AND released_at IS NULL)`, artifact.ID).Scan(&pins, &charges); err != nil || pins != 1 || charges != 1 {
		t.Fatalf("patch must retain exactly one pin and quota charge: %d %d %v", pins, charges, err)
	}
	// An executor may emit arbitrary JSON. Self-declared profile and approval
	// fields must remain ordinary output, never become trusted review evidence.
	result, _ := json.Marshal(map[string]any{"state": "COMPLETED", "session_ref": "session-1", "node_id": "node-1", "summary": "Prepared an isolated patch", "output": map[string]any{
		"artifact_id": artifact.ID, "output_profile": domain.ClosedRepositoryOutputProfile,
		"manifest_digest": digest, "verdict": "approve", "verified": true,
	}})
	w = collaborationRequest(h, "PUT", "/v1/tasks/task-1/runs/run-1/result", "worker", string(result))
	if w.Code != 200 {
		t.Fatalf("record completed result: %d %s", w.Code, w.Body)
	}
	w = collaborationRequest(h, "POST", root, "worker", `{"name":"late.patch","content_type":"text/x-diff"}`)
	if w.Code != 409 {
		t.Fatalf("completed run accepted another artifact: %d %s", w.Code, w.Body)
	}
	memoryBody, _ := json.Marshal(map[string]string{"task_id": "task-1", "run_id": "run-1", "artifact_id": artifact.ID, "space_id": "space-1", "title": "Candidate from desktop patch", "text": "Pending independent evidence review"})
	w = collaborationRequest(h, "POST", "/v1/projects/p1/memories", "worker", string(memoryBody))
	var memory domain.ProjectMemory
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &memory) != nil || memory.State != "candidate" || memory.SourceSHA256 != digest || memory.Author != "worker" {
		t.Fatalf("patch memory candidate: %d %s", w.Code, w.Body)
	}
	w = collaborationRequest(h, "POST", "/v1/tasks/task-1/transition", "u1", `{"event":"submit_review"}`)
	if w.Code != 200 {
		t.Fatalf("submit human output for review: %d %s", w.Code, w.Body)
	}
	w = collaborationRequest(h, "POST", "/v1/tasks/task-1/transition", "u1", `{"event":"complete","contract_tests_pass":true,"smoke_pass":true}`)
	if w.Code != 409 {
		t.Fatalf("upload alone falsely proved execution impact: %d %s", w.Code, w.Body)
	}
	w = collaborationRequest(h, "POST", "/v1/projects/p1/memories/"+memory.ID+"/publish", "u1", `{"expected_revision":1}`)
	if w.Code != 409 {
		t.Fatalf("unaccepted desktop evidence was published: %d %s", w.Code, w.Body)
	}
	var businessState, memoryState string
	if err := pool.QueryRow(context.Background(), `SELECT t.business_state,m.state FROM governance_delegation_tasks t JOIN governance_project_memories m ON m.task_id=t.id WHERE m.id=$1`, memory.ID).Scan(&businessState, &memoryState); err != nil || businessState != domain.BusinessInReview || memoryState != "candidate" {
		t.Fatalf("rejected approval changed task or memory: %s %s %v", businessState, memoryState, err)
	}
	w = collaborationRequest(h, "GET", "/v1/projects/p1/memories", "u2", "")
	var page struct {
		Memories []domain.ProjectMemory `json:"memories"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil || len(page.Memories) != 0 {
		t.Fatalf("unreviewed memory entered retrieval: %d %s", w.Code, w.Body)
	}
}

func TestConnectedPatchCompletionRechecksAuthorityAndAttempt(t *testing.T) {
	for _, mutation := range []string{"viewer", "revoked-role", "revoked-project", "new-attempt", "wrong-object"} {
		t.Run(mutation, func(t *testing.T) {
			h, pool := connectedArtifactFixture(t)
			artifact, key, digest, size := reserveConnectedPatch(t, h, pool)
			actor, want := "worker", 403
			query := ""
			switch mutation {
			case "viewer":
				actor = "u2"
			case "revoked-role":
				query = `DELETE FROM governance_user_roles WHERE user_id='worker'`
			case "revoked-project":
				query = `DELETE FROM project_members WHERE user_id='worker'`
			case "new-attempt":
				query = `INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state) VALUES('run-2','r1','task-1',2,'user:worker','RUNNING')`
				want = 409
			case "wrong-object":
				query = `UPDATE managed_content_objects SET reservation_id='another-reservation'`
				want = 409
			}
			if query != "" {
				if _, err := pool.Exec(context.Background(), query); err != nil {
					t.Fatal(err)
				}
			}
			body, _ := json.Marshal(map[string]any{"storage_key": key, "sha256": digest, "size_bytes": size})
			w := collaborationRequest(h, "PUT", "/v1/tasks/task-1/runs/run-1/artifacts/"+artifact.ID+"/complete", actor, string(body))
			if w.Code != want {
				t.Fatalf("%s completion: %d %s", mutation, w.Code, w.Body)
			}
			var pending bool
			var pins, charges int
			if err := pool.QueryRow(context.Background(), `SELECT status='pending',(SELECT count(*) FROM managed_content_references),(SELECT count(*) FROM platform_storage_charges WHERE kind='task-artifact') FROM governance_task_artifacts WHERE id=$1`, artifact.ID).Scan(&pending, &pins, &charges); err != nil || !pending || pins != 0 || charges != 0 {
				t.Fatalf("failed completion changed artifact/pin/quota: %v %d %d %v", pending, pins, charges, err)
			}
		})
	}
}
