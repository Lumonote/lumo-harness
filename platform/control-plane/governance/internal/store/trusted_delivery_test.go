package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func deliveryTestStore(t *testing.T) *Store {
	s := taskTestStore(t)
	grantReviewArtifactWriter(t, s)
	if _, err := s.pool.Exec(context.Background(), `INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by)VALUES('realm','manager','review-artifact-writer','manager')`); err != nil {
		t.Fatal(err)
	}
	return s
}
func prepareHumanTest(t *testing.T, s *Store, id, parent string) (domain.TrustedDelivery, SubmitTrustedDeliveryRequest) {
	t.Helper()
	seedResultTask(t, s, id, parent)
	req := PrepareTrustedDeliveryRequest{Kind: "human", NodeID: "device-a", SessionRef: id + "-session"}
	d, err := s.PrepareTrustedDelivery(context.Background(), "realm", id, id+"-run-1", "employee", req, false)
	if err != nil {
		t.Fatal(err)
	}
	result := resultFor(id)
	result.Output = json.RawMessage(`[{"type":"text","text":"verified human output"}]`)
	return d, SubmitTrustedDeliveryRequest{ContractDigest: d.ContractDigest, Result: result}
}
func approveDelivery(t *testing.T, s *Store, d domain.TrustedDelivery) domain.TrustedDelivery {
	t.Helper()
	reviewed, err := s.ReviewTrustedDelivery(context.Background(), "realm", d.Contract.TaskID, d.Contract.RunID, "manager", domain.TrustedDeliveryReview{ContractDigest: d.ContractDigest, ManifestDigest: d.ManifestDigest, Verdict: "approve"})
	if err != nil {
		t.Fatal(err)
	}
	return reviewed
}
func TestTrustedDeliveryHumanExactApprovalAndParentAcceptance(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	_, parentReq := prepareHumanTest(t, s, "parent", "")
	d, req := prepareHumanTest(t, s, "child", "parent")
	req.Result.Files = []domain.RunTextFile{{Name: "analysis.md", MediaType: "text/markdown; charset=utf-8", Text: "Human analysis with verifiable bytes."}}
	out, err := s.SubmitTrustedDelivery(ctx, "realm", "child", d.Contract.RunID, "employee", req, false)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := s.SubmitTrustedDelivery(ctx, "realm", "child", d.Contract.RunID, "employee", req, false)
	if err != nil || replay.ManifestDigest != out.ManifestDigest {
		t.Fatalf("replay: %+v %v", replay, err)
	}
	if _, err = s.RecordTaskResult(ctx, "realm", req.Result, "employee"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("generic API bypassed delivery: %v", err)
	}
	if _, err = s.ReviewTrustedDelivery(ctx, "realm", "child", d.Contract.RunID, "employee", domain.TrustedDeliveryReview{ContractDigest: out.ContractDigest, ManifestDigest: out.ManifestDigest, Verdict: "approve"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("self review: %v", err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "child", "submit_review", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "child", "complete", "manager", passingGate()); !errors.Is(err, ErrConflict) {
		t.Fatalf("missing review: %v", err)
	}
	approveDelivery(t, s, out)
	if completed, err := s.TransitionBusinessTask(ctx, "realm", "child", "complete", "manager", passingGate()); err != nil || completed.BusinessState != "DONE" {
		t.Fatalf("completion: %+v %v", completed, err)
	}
	progress, err := s.CollaborationProgress(ctx, "realm", "parent")
	if err != nil || progress.Summary.Accepted != 1 {
		t.Fatalf("parent progress: %+v %v", progress, err)
	}
	parent, err := s.SubmitTrustedDelivery(ctx, "realm", "parent", parentReq.Result.RunID, "employee", parentReq, false)
	if err != nil {
		t.Fatal(err)
	}
	approveDelivery(t, s, parent)
	reviewResult(t, s, "parent")
	read, err := s.GetTaskResult(ctx, "realm", "child", d.Contract.RunID)
	if err != nil || len(read.Files) != 1 || read.Files[0].Text != req.Result.Files[0].Text {
		t.Fatalf("file read: %+v %v", read, err)
	}
}
func TestTrustedDeliveryRejectsChangedAuthorityArtifactAndAttempt(t *testing.T) {
	for _, failure := range []string{"producer-disabled", "reviewer-revoked", "collaborator-revision", "input-changed", "result-changed", "artifact-added", "new-attempt", "wrong-digest", "reject"} {
		t.Run(failure, func(t *testing.T) {
			ctx := context.Background()
			s := deliveryTestStore(t)
			d, req := prepareHumanTest(t, s, "task", "")
			out, err := s.SubmitTrustedDelivery(ctx, "realm", "task", d.Contract.RunID, "employee", req, false)
			if err != nil {
				t.Fatal(err)
			}
			verdict := "approve"
			if failure == "reject" {
				verdict = "reject"
			}
			review := domain.TrustedDeliveryReview{ContractDigest: out.ContractDigest, ManifestDigest: out.ManifestDigest, Verdict: verdict}
			if failure == "wrong-digest" {
				review.ManifestDigest = strings.Repeat("0", 64)
			}
			_, err = s.ReviewTrustedDelivery(ctx, "realm", "task", d.Contract.RunID, "manager", review)
			if failure == "wrong-digest" {
				if !errors.Is(err, ErrConflict) {
					t.Fatalf("wrong manifest accepted: %v", err)
				}
			} else if err != nil {
				t.Fatal(err)
			}
			if _, err = s.TransitionBusinessTask(ctx, "realm", "task", "submit_review", "manager", passingGate()); err != nil {
				t.Fatal(err)
			}
			mutations := map[string]string{
				"producer-disabled":     `UPDATE governance_users SET status='disabled' WHERE id='employee'`,
				"reviewer-revoked":      `DELETE FROM governance_user_roles WHERE user_id='manager'`,
				"collaborator-revision": `UPDATE governance_delegation_tasks SET collaborators_revision=collaborators_revision+1 WHERE id='task'`,
				"input-changed":         `UPDATE governance_delegation_tasks SET intent='changed' WHERE id='task'`,
				"result-changed":        `UPDATE governance_task_results SET payload=jsonb_set(payload,'{summary}','"tampered"') WHERE task_id='task'`,
				"artifact-added":        `INSERT INTO governance_task_artifacts(id,realm,task_id,run_id,name,content_type,created_by,status)VALUES('late','realm','task','task-run-1','unproven','text/plain','employee','pending')`,
				"new-attempt":           `INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state)VALUES('new','realm','task',2,'user:employee','COMPLETED')`,
			}
			if sql := mutations[failure]; sql != "" {
				if _, err = s.pool.Exec(ctx, sql); err != nil {
					t.Fatal(err)
				}
			}
			if _, err = s.TransitionBusinessTask(ctx, "realm", "task", "complete", "manager", passingGate()); err == nil {
				t.Fatalf("%s completed stale delivery", failure)
			}
		})
	}
}
func TestTrustedDeliveryAgentRequiresCompleteEffectJournal(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	r := seedReviewExecution(t, s, "agent", "tool-agent", "model-a", false)
	// This fixture uses a scoped Agent; authority is checked against real project membership.
	if _, err := s.pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);CREATE TABLE IF NOT EXISTS project_members(project_id TEXT,user_id TEXT);INSERT INTO projects VALUES('project','realm','active');INSERT INTO project_members VALUES('project','employee'),('project','manager')`); err != nil {
		t.Fatal(err)
	}
	d, err := s.PrepareTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", PrepareTrustedDeliveryRequest{Kind: "agent", NodeID: r.NodeID, SessionRef: r.SessionRef}, true)
	if err != nil {
		t.Fatal(err)
	}
	e := domain.DeliveryEffect{ID: "tool-1", ContractDigest: d.ContractDigest, Capability: "connector:external", RequestDigest: strings.Repeat("a", 64), State: "completed", ReceiptDigest: strings.Repeat("b", 64), ExternalID: "provider-call-1"}
	if err = s.RecordDeliveryEffect(ctx, "realm", r.TaskID, r.RunID, e); !errors.Is(err, ErrConflict) {
		t.Fatalf("unregistered effect: %v", err)
	}
	pending := e
	pending.State = "pending"
	pending.ReceiptDigest = ""
	pending.ExternalID = ""
	if err = s.RecordDeliveryEffect(ctx, "realm", r.TaskID, r.RunID, pending); err != nil {
		t.Fatal(err)
	}
	req := SubmitTrustedDeliveryRequest{ContractDigest: d.ContractDigest, Result: r, EffectsComplete: true}
	if _, err = s.SubmitTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", req, true); !errors.Is(err, ErrConflict) {
		t.Fatalf("pending effect submitted: %v", err)
	}
	if err = s.RecordDeliveryEffect(ctx, "realm", r.TaskID, r.RunID, e); err != nil {
		t.Fatal(err)
	}
	if err = s.RecordDeliveryEffect(ctx, "realm", r.TaskID, r.RunID, e); err != nil {
		t.Fatal(err)
	}
	conflict := e
	conflict.ReceiptDigest = strings.Repeat("c", 64)
	if err = s.RecordDeliveryEffect(ctx, "realm", r.TaskID, r.RunID, conflict); !errors.Is(err, ErrConflict) {
		t.Fatalf("conflicting receipt: %v", err)
	}
	out, err := s.SubmitTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", req, true)
	if err != nil {
		t.Fatal(err)
	}
	approveDelivery(t, s, out)
	reviewResult(t, s, r.TaskID)
}

func TestTrustedDeliveryDeviceUsesAuthenticatedFinalReceipt(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	seedResultTask(t, s, "device", "")
	command := seedDeviceCommand(t, s, "device", "device-run-1", "device-a", "connection", "completed")
	prepare := PrepareTrustedDeliveryRequest{Kind: "device", CommandID: command, SessionRef: "device-session", ExecutionContext: &domain.DeliveryExecutionContext{Engine: "acp", Model: "model", ContextDigest: strings.Repeat("f", 64), Capabilities: []string{"workspace:read", "workspace:write"}}}
	d, err := s.PrepareTrustedDelivery(ctx, "realm", "device", "device-run-1", "employee", prepare, false)
	if err != nil {
		t.Fatal(err)
	}
	effect := domain.DeliveryEffect{ID: "run", ContractDigest: d.ContractDigest, Capability: "device:execution", RequestDigest: prepare.ExecutionContext.ContextDigest, ReceiptDigest: deliveryDigest([]any{resultFor("device").Summary, map[string]any{"reply": "all changes uploaded"}}), ExternalID: "local-engine-run", State: "completed"}
	pending := effect
	pending.State = "pending"
	pending.ReceiptDigest = ""
	pending.ExternalID = ""
	if err = s.RecordDeliveryEffect(ctx, "realm", "device", "device-run-1", pending); err != nil {
		t.Fatal(err)
	}
	if err = s.RecordDeliveryEffect(ctx, "realm", "device", "device-run-1", effect); err != nil {
		t.Fatal(err)
	}
	r := resultFor("device")
	r.Output, _ = json.Marshal(map[string]any{"reply": "all changes uploaded", "trusted_delivery": map[string]any{"contract_digest": d.ContractDigest, "context_digest": prepare.ExecutionContext.ContextDigest, "effects_complete": true, "effects": []domain.DeliveryEffect{effect}}})
	if _, err = s.SubmitTrustedDelivery(ctx, "realm", "device", r.RunID, "employee", SubmitTrustedDeliveryRequest{ContractDigest: d.ContractDigest, Result: r, EffectsComplete: true}, false); !errors.Is(err, ErrForbidden) {
		t.Fatalf("browser forged device result: %v", err)
	}
	if err = s.RecordDeviceTaskResult(ctx, "realm", "device-a", "connection", command, r); err != nil {
		t.Fatal(err)
	}
	if err = s.RecordDeviceTaskResult(ctx, "realm", "device-a", "connection", command, r); err != nil {
		t.Fatal(err)
	}
	out, err := s.GetTrustedDelivery(ctx, "realm", "device", r.RunID)
	if err != nil {
		t.Fatal(err)
	}
	if out.Manifest == nil || len(out.Manifest.Effects) != 1 {
		t.Fatalf("missing device effects: %+v", out)
	}
	approveDelivery(t, s, out)
	reviewResult(t, s, "device")
}

func TestTrustedDeliveryPendingEffectsProhibitNewAttempt(t *testing.T) {
	for _, state := range []string{domain.DelegationFailed, domain.DelegationCancelled} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			s := deliveryTestStore(t)
			r := seedReviewExecution(t, s, "agent", "tool-agent", "model-a", false)
			if _, err := s.pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);CREATE TABLE IF NOT EXISTS project_members(project_id TEXT,user_id TEXT);INSERT INTO projects VALUES('project','realm','active');INSERT INTO project_members VALUES('project','employee'),('project','manager')`); err != nil {
				t.Fatal(err)
			}
			d, err := s.PrepareTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", PrepareTrustedDeliveryRequest{Kind: "agent", NodeID: r.NodeID, SessionRef: r.SessionRef}, true)
			if err != nil {
				t.Fatal(err)
			}
			e := domain.DeliveryEffect{ID: "uncertain-call", ContractDigest: d.ContractDigest, Capability: "connector:external", RequestDigest: strings.Repeat("a", 64), State: "pending"}
			if err = s.RecordDeliveryEffect(ctx, "realm", r.TaskID, r.RunID, e); err != nil {
				t.Fatal(err)
			}
			r.State = state
			if _, err = s.RecordTrustedTaskResult(ctx, "realm", r, "runtime"); err != nil {
				t.Fatal(err)
			}
			_, err = s.CreateNextTaskRun(ctx, "realm", r.TaskID, domain.TaskRun{ID: "agent-run-2", WorkerID: "agent:tool-agent", State: domain.DelegationAssigned})
			if !errors.Is(err, ErrConflict) || !strings.Contains(err.Error(), "unresolved external effects") {
				t.Fatalf("uncertain effect replay allowed: %v", err)
			}
			var payload []byte
			if err = s.pool.QueryRow(ctx, `SELECT payload FROM governance_delivery_effects WHERE run_id=$1`, r.RunID).Scan(&payload); err != nil {
				t.Fatal(err)
			}
			var persisted domain.DeliveryEffect
			if err = json.Unmarshal(payload, &persisted); err != nil || persisted.State != "pending" {
				t.Fatalf("unknown effect rewritten as failure: %s %v", payload, err)
			}
		})
	}
}

func TestTrustedDeliveryAgentContextBindsInstalledPreset(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	r := seedReviewExecution(t, s, "agent", "tool-agent", "model-a", false)
	if _, err := s.pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);CREATE TABLE IF NOT EXISTS project_members(project_id TEXT,user_id TEXT);INSERT INTO projects VALUES('project','realm','active');INSERT INTO project_members VALUES('project','employee'),('project','manager')`); err != nil {
		t.Fatal(err)
	}
	var p domain.AgentPreset
	if err := scanAgentPreset(s.pool.QueryRow(ctx, agentPresetSelect+` WHERE realm='realm' AND id='tool-agent'`), &p); err != nil {
		t.Fatal(err)
	}
	req := PrepareTrustedDeliveryRequest{Kind: "agent", NodeID: r.NodeID, SessionRef: r.SessionRef, PresetRevision: p.Revision,
		ExecutionContext: &domain.DeliveryExecutionContext{Engine: p.Provider, Model: p.ModelRef, ContextDigest: strings.Repeat("a", 64), Capabilities: []string{"connector:external"}}}
	for _, kind := range []string{"revision", "model", "capability", "context-digest"} {
		changed := req
		context := *req.ExecutionContext
		changed.ExecutionContext = &context
		switch kind {
		case "revision":
			changed.PresetRevision++
		case "model":
			context.Model = "different"
		case "capability":
			context.Capabilities = []string{"connector:extra"}
		case "context-digest":
			context.ContextDigest = "invalid"
		}
		if _, err := s.PrepareTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", changed, true); !errors.Is(err, ErrConflict) {
			t.Fatalf("%s accepted: %v", kind, err)
		}
	}
	if _, err := s.PrepareTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", req, true); err != nil {
		t.Fatal(err)
	}
}

func TestTrustedDeliveryDeviceFailureRemainsOperationalReceipt(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	seedResultTask(t, s, "device", "")
	command := seedDeviceCommand(t, s, "device", "device-run-1", "device-a", "connection", "completed")
	_, err := s.PrepareTrustedDelivery(ctx, "realm", "device", "device-run-1", "employee", PrepareTrustedDeliveryRequest{Kind: "device", CommandID: command, SessionRef: "device-session", ExecutionContext: &domain.DeliveryExecutionContext{Engine: "acp", ContextDigest: strings.Repeat("f", 64), Capabilities: []string{"workspace:read"}}}, false)
	if err != nil {
		t.Fatal(err)
	}
	r := resultFor("device")
	r.State = "FAILED"
	r.Summary = "runtime aborted before delivering output"
	if err = s.RecordDeviceTaskResult(ctx, "realm", "device-a", "connection", command, r); err != nil {
		t.Fatalf("device failure must remain visible: %v", err)
	}
	task, err := s.GetDelegationTask(ctx, "realm", "device")
	if err != nil || task.State != "FAILED" {
		t.Fatalf("failure state missing: %+v %v", task, err)
	}
}

func TestTrustedDeliveryUnobservedDeviceEffectsCannotBeApproved(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	seedResultTask(t, s, "device", "")
	command := seedDeviceCommand(t, s, "device", "device-run-1", "device-a", "connection", "completed")
	prepare := PrepareTrustedDeliveryRequest{Kind: "device", CommandID: command, SessionRef: "device-session", ExecutionContext: &domain.DeliveryExecutionContext{Engine: "native", ContextDigest: strings.Repeat("f", 64), Capabilities: []string{"native:tools"}}}
	d, err := s.PrepareTrustedDelivery(ctx, "realm", "device", "device-run-1", "employee", prepare, false)
	if err != nil {
		t.Fatal(err)
	}
	r := resultFor("device")
	r.Output, _ = json.Marshal(map[string]any{"reply": "captured output", "trusted_delivery": map[string]any{"contract_digest": d.ContractDigest, "context_digest": prepare.ExecutionContext.ContextDigest, "effects_state": "unobserved"}})
	if err = s.RecordDeviceTaskResult(ctx, "realm", "device-a", "connection", command, r); err != nil {
		t.Fatal(err)
	}
	out, err := s.GetTrustedDelivery(ctx, "realm", "device", r.RunID)
	if err != nil {
		t.Fatal(err)
	}
	if out.Manifest.EffectsState != "unobserved" {
		t.Fatal("native execution falsely certified")
	}
	if _, err = s.ReviewTrustedDelivery(ctx, "realm", "device", r.RunID, "manager", domain.TrustedDeliveryReview{ContractDigest: out.ContractDigest, ManifestDigest: out.ManifestDigest, Verdict: "approve"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("unknown effects approved: %v", err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "device", "submit_review", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "device", "complete", "manager", passingGate()); !errors.Is(err, ErrConflict) {
		t.Fatalf("unknown effects completed: %v", err)
	}
}

func TestTrustedDeliveryMemoryPublicationRechecksApproval(t *testing.T) {
	for _, stale := range []bool{false, true} {
		t.Run(map[bool]string{false: "published", true: "revoked-before-publish"}[stale], func(t *testing.T) {
			ctx := context.Background()
			s := deliveryTestStore(t)
			seedResultTask(t, s, "memory", "")
			const incarnation = "00000000-0000-4000-8000-000000000001"
			if _, err := s.pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);CREATE TABLE IF NOT EXISTS project_members(project_id TEXT,user_id TEXT);CREATE TABLE project_spaces(realm TEXT,project_id TEXT,space_id TEXT,incarnation UUID);INSERT INTO projects VALUES('p','realm','active');INSERT INTO project_members VALUES('p','employee'),('p','manager');INSERT INTO project_spaces VALUES('realm','p','s','00000000-0000-4000-8000-000000000001');UPDATE governance_delegation_tasks SET project_id='p' WHERE id='memory'`); err != nil {
				t.Fatal(err)
			}
			d, err := s.PrepareTrustedDelivery(ctx, "realm", "memory", "memory-run-1", "employee", PrepareTrustedDeliveryRequest{Kind: "human", NodeID: "device-a", SessionRef: "memory-session"}, false)
			if err != nil {
				t.Fatal(err)
			}
			r := resultFor("memory")
			r.Output = json.RawMessage(`[{"type":"text","text":"accepted learning"}]`)
			d, err = s.SubmitTrustedDelivery(ctx, "realm", "memory", r.RunID, "employee", SubmitTrustedDeliveryRequest{ContractDigest: d.ContractDigest, Result: r}, false)
			if err != nil {
				t.Fatal(err)
			}
			approveDelivery(t, s, d)
			reviewResult(t, s, "memory")
			m, err := s.CreateProjectMemory(ctx, domain.ProjectMemory{ID: "memo", Realm: "realm", ProjectID: "p", SpaceID: "s", SpaceIncarnation: incarnation, TaskID: "memory", RunID: r.RunID, Title: "Learning", Text: "Accepted learning", CreatedBy: "employee"}, false)
			if err != nil {
				t.Fatal(err)
			}
			if stale {
				if _, err = s.pool.Exec(ctx, `UPDATE governance_delegation_tasks SET collaborators_revision=collaborators_revision+1 WHERE id='memory'`); err != nil {
					t.Fatal(err)
				}
			}
			published, err := s.TransitionProjectMemory(ctx, "realm", "p", m.ID, "manager", "publish", "", m.Revision, false)
			if stale {
				if !errors.Is(err, ErrConflict) {
					t.Fatalf("stale source published: %+v %v", published, err)
				}
			} else if err != nil || published.State != "published" {
				t.Fatalf("publication failed: %+v %v", published, err)
			}
		})
	}
}

func TestTrustedDeliveryCompletionSerializesReviewerRevocation(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	d, req := prepareHumanTest(t, s, "task", "")
	d, err := s.SubmitTrustedDelivery(ctx, "realm", "task", d.Contract.RunID, "employee", req, false)
	if err != nil {
		t.Fatal(err)
	}
	approveDelivery(t, s, d)
	if _, err = s.TransitionBusinessTask(ctx, "realm", "task", "submit_review", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
	revocation, err := s.beginOrganizationChange(ctx, "realm")
	if err != nil {
		t.Fatal(err)
	}
	defer revocation.Rollback(ctx)
	if _, err = revocation.Exec(ctx, `DELETE FROM governance_user_roles WHERE realm='realm' AND user_id='manager'`); err != nil {
		t.Fatal(err)
	}
	finished := make(chan error, 1)
	go func() {
		_, e := s.TransitionBusinessTask(ctx, "realm", "task", "complete", "manager", passingGate())
		finished <- e
	}()
	select {
	case e := <-finished:
		t.Fatalf("acceptance ignored in-flight revocation: %v", e)
	case <-time.After(75 * time.Millisecond):
	}
	if err = revocation.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case e := <-finished:
		if !errors.Is(e, ErrForbidden) {
			t.Fatalf("revoked reviewer completed task: %v", e)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("completion deadlocked after revocation")
	}
}

func TestTrustedDeliveryAncestorGrantChangesCannotRaceApproval(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	_, _ = prepareHumanTest(t, s, "parent", "")
	d, req := prepareHumanTest(t, s, "child", "parent")
	d, err := s.SubmitTrustedDelivery(ctx, "realm", "child", d.Contract.RunID, "employee", req, false)
	if err != nil {
		t.Fatal(err)
	}
	approveDelivery(t, s, d)
	if _, err = s.TransitionBusinessTask(ctx, "realm", "child", "submit_review", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `UPDATE governance_delegation_tasks SET collaborators_revision=collaborators_revision+1 WHERE id='parent'`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "child", "complete", "manager", passingGate()); !errors.Is(err, ErrConflict) {
		t.Fatalf("uncommitted ancestor grant change bypassed: %v", err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "child", "complete", "manager", passingGate()); !errors.Is(err, ErrConflict) {
		t.Fatalf("committed ancestor grant change bypassed: %v", err)
	}
}

func TestTrustedDeliveryParentRejectsChangedAcceptedChild(t *testing.T) {
	ctx := context.Background()
	s := deliveryTestStore(t)
	_, parentReq := prepareHumanTest(t, s, "parent", "")
	child, childReq := prepareHumanTest(t, s, "child", "parent")
	child, err := s.SubmitTrustedDelivery(ctx, "realm", "child", child.Contract.RunID, "employee", childReq, false)
	if err != nil {
		t.Fatal(err)
	}
	approveDelivery(t, s, child)
	reviewResult(t, s, "child")
	parent, err := s.SubmitTrustedDelivery(ctx, "realm", "parent", parentReq.Result.RunID, "employee", parentReq, false)
	if err != nil {
		t.Fatal(err)
	}
	approveDelivery(t, s, parent)
	if _, err = s.TransitionBusinessTask(ctx, "realm", "parent", "submit_review", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
	if _, err = s.pool.Exec(ctx, `UPDATE governance_delegation_tasks SET collaborators_revision=collaborators_revision+1 WHERE id='child'`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "parent", "complete", "manager", passingGate()); !errors.Is(err, ErrConflict) {
		t.Fatalf("parent inherited stale child acceptance: %v", err)
	}
}
