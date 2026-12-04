package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestTemporaryCollaboratorExpiryAndActionPolicy(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	path := "/v1/tasks/task-1/collaborators"
	expires := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	body := fmt.Sprintf(`{"collaborators":[{"subject_type":"user","subject_id":"u2","access":"viewer","expires_at":%q,"source":"temporary-review","reason":"替班审核","actions":["publish"],"created_by":"forged-admin","created_at":"2000-01-01T00:00:00Z"}],"expected_revision":0}`, expires)
	w := collaborationRequest(h, "PUT", path, "u1", body)
	if w.Code != http.StatusOK {
		t.Fatalf("temporary grant: %d %s", w.Code, w.Body)
	}
	var result struct {
		Collaborators []struct {
			ExpiresAt time.Time `json:"expires_at"`
			Source    string    `json:"source"`
			Reason    string    `json:"reason"`
			Actions   []string  `json:"actions"`
		} `json:"collaborators"`
	}
	expectedExpiry, _ := time.Parse(time.RFC3339, expires)
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || len(result.Collaborators) != 1 || !result.Collaborators[0].ExpiresAt.Equal(expectedExpiry) || result.Collaborators[0].Reason != "替班审核" || len(result.Collaborators[0].Actions) != 1 {
		t.Fatalf("grant provenance lost: %s %v", w.Body, err)
	}
	var auditActor, grantActor string
	if err := pool.QueryRow(context.Background(), `SELECT actor,detail->'grants'->0->>'created_by' FROM governance_task_audit WHERE task_id='task-1' AND event='collaborators_replaced'`).Scan(&auditActor, &grantActor); err != nil || auditActor != "u1" || grantActor != "u1" {
		t.Fatalf("caller forged audit provenance: %s %s %v", auditActor, grantActor, err)
	}
	if w := collaborationRequest(h, "GET", path, "u2", ""); w.Code != 200 {
		t.Fatalf("live viewer: %d %s", w.Code, w.Body)
	}
	if _, err := pool.Exec(context.Background(), `UPDATE governance_task_collaborators SET expires_at=clock_timestamp()-interval '1 second' WHERE subject_id='u2'`); err != nil {
		t.Fatal(err)
	}
	if w := collaborationRequest(h, "GET", path, "u2", ""); w.Code != 403 {
		t.Fatalf("expired viewer retained access: %d %s", w.Code, w.Body)
	}
	if w := collaborationRequest(h, "GET", "/v1/collaboration/links?project_id=p1", "u2", ""); w.Code != 200 {
		t.Fatalf("expired source should be filtered, not grant authority: %d %s", w.Code, w.Body)
	}
}

func TestTemporaryCollaboratorInheritedExpiryAndDepartmentChange(t *testing.T) {
	for _, subject := range []string{"user", "department"} {
		t.Run(subject, func(t *testing.T) {
			h, pool, _ := collaborationRecordsFixture(t)
			ctx := context.Background()
			if _, err := pool.Exec(ctx, `INSERT INTO governance_delegation_tasks(id,realm,title,intent,project_id,requester_user_id,assignee_user_id,state,business_state,intent_contract)
VALUES('child','r1','Child','Child','p1','u1','worker','RUNNING','EXECUTING','{"parent_task_id":"task-1"}');
INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state)VALUES('child-run','r1','child',1,'user:worker','RUNNING');
INSERT INTO governance_departments(realm,id,name,path,level)VALUES('r1','research','Research','/research/',0),('r1','other','Other','/other/',0);
UPDATE governance_users SET primary_dept_id='research' WHERE id='u2';`); err != nil {
				t.Fatal(err)
			}
			id := "u2"
			if subject == "department" {
				id = "research"
			}
			body := fmt.Sprintf(`{"expected_revision":0,"collaborators":[{"subject_type":%q,"subject_id":%q,"access":"contributor","actions":["review"],"expires_at":%q,"source":"temporary-review","reason":"临时承接子任务"}]}`, subject, id, time.Now().Add(time.Hour).UTC().Format(time.RFC3339))
			if w := collaborationRequest(h, "PUT", "/v1/tasks/task-1/collaborators", "u1", body); w.Code != 200 {
				t.Fatalf("grant %d %s", w.Code, w.Body)
			}
			for _, path := range []string{"/v1/delegations/child", "/v1/tasks/child/progress", "/v1/tasks/child/collaborators"} {
				if w := collaborationRequest(h, "GET", path, "u2", ""); w.Code != 200 {
					t.Fatalf("live %s %d %s", path, w.Code, w.Body)
				}
			}
			w := collaborationRequest(h, "GET", "/v1/tasks/child/collaborators", "u2", "")
			var snapshot struct {
				Sources []domain.TaskAuthoritySource `json:"authority_sources"`
				Actions map[string]bool              `json:"actions"`
			}
			if json.Unmarshal(w.Body.Bytes(), &snapshot) != nil || len(snapshot.Sources) != 1 || !snapshot.Sources[0].Inherited || snapshot.Sources[0].TaskID != "task-1" || !snapshot.Actions["review"] {
				t.Fatalf("inheritance explanation %s", w.Body)
			}
			checkPage := func(want int) {
				t.Helper()
				w := collaborationRequest(h, "GET", "/v1/delegations?limit=10", "u2", "")
				var out struct {
					Tasks []domain.DelegatedTask `json:"tasks"`
				}
				if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.Tasks) != want {
					t.Fatalf("page: %d %s", w.Code, w.Body)
				}
			}
			checkPage(2)
			mutation := `UPDATE governance_task_collaborators SET expires_at=clock_timestamp()-interval '1 second' WHERE task_id='task-1'`
			if subject == "department" {
				mutation = `UPDATE governance_users SET primary_dept_id='other' WHERE id='u2'`
			}
			if _, err := pool.Exec(ctx, mutation); err != nil {
				t.Fatal(err)
			}
			checkPage(0)
			for _, path := range []string{"/v1/delegations/child", "/v1/tasks/child/progress", "/v1/tasks/child/collaborators"} {
				if w := collaborationRequest(h, "GET", path, "u2", ""); w.Code != 403 && w.Code != 404 {
					t.Fatalf("revoked %s %d %s", path, w.Code, w.Body)
				}
			}
			if w := collaborationRequest(h, "PUT", "/v1/tasks/child/progress", "u2", `{"run_id":"child-run","expected_revision":0,"status":"on_track","percent":30,"summary":"Work","next_step":"Review"}`); w.Code != 403 {
				t.Fatalf("revoked progress: %d %s", w.Code, w.Body)
			}
		})
	}
}

func TestTemporaryCollaboratorExpiredGrantCanBeRetainedOrRenewed(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	expires := time.Now().Add(-time.Hour).UTC()
	if _, err := pool.Exec(context.Background(), `UPDATE governance_task_collaborators SET expires_at=$1,reason='已结束的临时授权' WHERE subject_id='u2'`, expires); err != nil {
		t.Fatal(err)
	}
	path := "/v1/tasks/task-1/collaborators"
	var initial domain.TaskCollaboratorSet
	w := collaborationRequest(h, "GET", path, "u1", "")
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &initial) != nil {
		t.Fatalf("read %d %s", w.Code, w.Body)
	}
	save := func(grants []domain.TaskCollaborator, rev int64, want int) {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"collaborators": grants, "expected_revision": rev})
		w := collaborationRequest(h, "PUT", path, "u1", string(body))
		if w.Code != want {
			t.Fatalf("save %d %s", w.Code, w.Body)
		}
	}
	grants := append(initial.Collaborators, domain.TaskCollaborator{SubjectType: "user", SubjectID: "worker", Access: "viewer"})
	save(grants, 0, 200)
	grants[0].Actions = []string{"review"}
	save(grants, 1, 400)
	future := time.Now().Add(time.Hour).UTC()
	grants[0].ExpiresAt = &future
	save(grants, 1, 200)
	w = collaborationRequest(h, "GET", path, "u2", "")
	if w.Code != 200 {
		t.Fatalf("renewed viewer %d %s", w.Code, w.Body)
	}
}

func TestPublishRequiresExplicitTaskAction(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	w := collaborationRequest(h, "POST", "/v1/projects/p1/memories", "u1", `{"request_key":"policy-memory","task_id":"task-1","run_id":"run-1","artifact_id":"artifact-1","space_id":"space-1","title":"已核实结论","text":"独立审核来源"}`)
	if w.Code != 201 {
		t.Fatalf("candidate: %d %s", w.Code, w.Body)
	}
	var memory struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &memory); err != nil {
		t.Fatal(err)
	}
	path := "/v1/projects/p1/memories/" + memory.ID + "/publish"
	w = collaborationRequest(h, "POST", path, "u2", `{"expected_revision":1}`)
	if w.Code != 403 {
		t.Fatalf("viewer implicitly published: %d %s", w.Code, w.Body)
	}
	if _, err := pool.Exec(context.Background(), `UPDATE governance_task_collaborators SET actions=ARRAY['publish'],reason='独立发布审核' WHERE subject_id='u2'`); err != nil {
		t.Fatal(err)
	}
	w = collaborationRequest(h, "POST", path, "u2", `{"expected_revision":1}`)
	if w.Code != 200 {
		t.Fatalf("explicit publisher denied: %d %s", w.Code, w.Body)
	}
}
