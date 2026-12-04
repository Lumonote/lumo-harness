package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestTrustedDeliveryNativeFailureCannotBlindlyRetry(t *testing.T) {
	for _, state := range []string{"FAILED", "CANCELLED"} {
		t.Run(state, func(t *testing.T) {
			ctx := context.Background()
			s := deliveryTestStore(t)
			seedResultTask(t, s, "device", "")
			command := seedDeviceCommand(t, s, "device", "device-run-1", "device-a", "connection", "completed")
			d, err := s.PrepareTrustedDelivery(ctx, "realm", "device", "device-run-1", "employee", PrepareTrustedDeliveryRequest{Kind: "device", CommandID: command, SessionRef: "device-session", ExecutionContext: &domain.DeliveryExecutionContext{Engine: "native", ContextDigest: strings.Repeat("f", 64), Capabilities: []string{"native:tools", "workspace:write"}}}, false)
			if err != nil {
				t.Fatal(err)
			}
			r := resultFor("device")
			r.State = state
			r.Summary = "native process stopped after potentially applying remote write"
			r.Output, _ = json.Marshal(map[string]any{"trusted_delivery": map[string]any{"contract_digest": d.ContractDigest, "effects_state": "unobserved"}})
			if err = s.RecordDeviceTaskResult(ctx, "realm", "device-a", "connection", command, r); err != nil {
				t.Fatal(err)
			}
			next, err := s.CreateNextTaskRun(ctx, "realm", "device", domain.TaskRun{ID: "device-run-2", WorkerID: "user:employee", State: "QUEUED"})
			if !errors.Is(err, ErrConflict) {
				t.Fatalf("unobserved native %s was replayable without independent no-effect/stop evidence: next=%+v err=%v", state, next, err)
			}
		})
	}
}

func seedRecoveredTrustedHistory(t *testing.T, s *Store, evidence domain.TaskArtifact, parent, profile string) (domain.TaskResult, domain.TrustedDelivery) {
	t.Helper()
	ctx := context.Background()
	r := seedReviewExecution(t, s, "recovered", "tool-agent", "model-a", false)
	if parent != "" {
		if _, err := s.pool.Exec(ctx, `UPDATE governance_delegation_tasks SET intent_contract=jsonb_set(intent_contract,'{parent_task_id}',to_jsonb($2::text)) WHERE id=$1`, r.TaskID, parent); err != nil {
			t.Fatal(err)
		}
	}
	d, err := s.PrepareTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", PrepareTrustedDeliveryRequest{Kind: "agent", NodeID: r.NodeID, SessionRef: r.SessionRef}, true)
	if err != nil {
		t.Fatal(err)
	}
	effect := domain.DeliveryEffect{ID: "unknown-call", ContractDigest: d.ContractDigest, Capability: "connector:external", RequestDigest: strings.Repeat("b", 64), State: "pending"}
	if err = s.RecordDeliveryEffect(ctx, "realm", r.TaskID, r.RunID, effect); err != nil {
		t.Fatal(err)
	}
	r.State = "FAILED"
	d, err = s.SubmitTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", SubmitTrustedDeliveryRequest{ContractDigest: d.ContractDigest, Result: r, ExecutionStopped: true}, true)
	if err != nil {
		t.Fatal(err)
	}
	d, err = s.ResolveDeliveryEffects(ctx, "realm", r.TaskID, r.RunID, "manager", domain.DeliveryEffectResolution{ContractDigest: d.ContractDigest, InterruptionDigest: d.InterruptionDigest, Observations: []domain.DeliveryEffectObservation{{Capability: "connector:external", Disposition: "no_effect", Statement: "Independent provider audit confirms zero effects", ResourceRefs: []string{"audit://crm/1"}, Evidence: []domain.DeliveryEvidenceReference{{TaskID: evidence.TaskID, RunID: evidence.RunID, ArtifactID: evidence.ID, SHA256: evidence.SHA256}}}}})
	if err != nil {
		t.Fatal(err)
	}
	worker := "agent:tool-agent"
	if profile == "closed" {
		closed := seedReviewExecution(t, s, "closed-seed", "closed-agent", "model-a", true)
		worker, r.NodeID = "agent:closed-agent", closed.NodeID
	}
	next, err := s.CreateNextTaskRun(ctx, "realm", r.TaskID, domain.TaskRun{ID: "recovered-run-2", WorkerID: worker, State: "RUNNING", SchedulerTaskID: "recovered-run-2", AssignedNodeID: r.NodeID, SessionRef: "session-recovered-2"})
	if err != nil {
		t.Fatal(err)
	}
	r.RunID = next.ID
	r.SessionRef = next.SessionRef
	r.State = "COMPLETED"
	if profile == "closed" {
		prepared := prepareReviewExecution(t, s, r, "model-a")
		if prepared.Snapshot.OutputProfile != domain.ClosedTextOutputProfile {
			t.Fatal("recovery did not switch to a closed profile")
		}
		recordReviewExecution(t, s, r)
		reviewer := seedReviewExecution(t, s, "closed-reviewer", "reviewer-agent", "model-b", true)
		bound, err := s.BindRunReview(ctx, "realm", r.TaskID, r.RunID, reviewer.TaskID, reviewer.RunID, "manager")
		if err != nil {
			t.Fatal(err)
		}
		prepareReviewExecution(t, s, reviewer, "model-b")
		reviewer.Output = reviewVerdict(bound.ManifestDigest, "approve")
		recordReviewExecution(t, s, reviewer)
		reviewResult(t, s, r.TaskID)
		return r, d
	}
	d, err = s.PrepareTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", PrepareTrustedDeliveryRequest{Kind: "agent", NodeID: r.NodeID, SessionRef: r.SessionRef}, true)
	if err != nil {
		t.Fatal(err)
	}
	d, err = s.SubmitTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", SubmitTrustedDeliveryRequest{ContractDigest: d.ContractDigest, Result: r, EffectsComplete: true}, true)
	if err != nil {
		t.Fatal(err)
	}
	approveDelivery(t, s, d)
	reviewResult(t, s, r.TaskID)
	return r, d
}

func TestTrustedDeliveryRecoveryHistoryRecheckedForMemoryAndParent(t *testing.T) {
	for _, profile := range []string{"trusted", "closed"} {
		for _, failure := range []string{"retained-evidence", "withdrawn-evidence", "expired-current-review"} {
			if failure == "expired-current-review" && profile != "closed" {
				continue
			}
			for _, use := range []string{"memory", "parent"} {
				t.Run(profile+"/"+failure+"/"+use, func(t *testing.T) {
					ctx := context.Background()
					s, a, key := artifactLifecycle(t)
					if _, err := s.pool.Exec(ctx, `UPDATE governance_task_artifacts SET created_by='manager' WHERE id=$1`, a.ID); err != nil {
						t.Fatal(err)
					}
					evidence, err := s.CompleteTaskArtifact(ctx, "realm", a.TaskID, a.RunID, a.ID, key, strings.Repeat("a", 64), 123, "manager", false)
					if err != nil {
						t.Fatal(err)
					}
					if _, err = s.pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);CREATE TABLE IF NOT EXISTS project_members(project_id TEXT,user_id TEXT);CREATE TABLE project_spaces(realm TEXT,project_id TEXT,space_id TEXT,incarnation UUID);INSERT INTO projects VALUES('project','realm','active');INSERT INTO project_members VALUES('project','employee'),('project','manager');INSERT INTO project_spaces VALUES('realm','project','s','00000000-0000-4000-8000-000000000001')`); err != nil {
						t.Fatal(err)
					}
					parentID := ""
					var parentReq SubmitTrustedDeliveryRequest
					if use == "parent" {
						parentID = "parent"
						_, parentReq = prepareHumanTest(t, s, parentID, "")
					}
					r, _ := seedRecoveredTrustedHistory(t, s, evidence, parentID, profile)
					var memo domain.ProjectMemory
					if use == "memory" {
						memo, err = s.CreateProjectMemory(ctx, domain.ProjectMemory{ID: "memo", Realm: "realm", ProjectID: "project", SpaceID: "s", SpaceIncarnation: "00000000-0000-4000-8000-000000000001", TaskID: r.TaskID, RunID: r.RunID, Title: "Recovered task", Text: "accepted learning", CreatedBy: "employee"}, false)
						if err != nil {
							t.Fatal(err)
						}
					}
					if use == "parent" {
						d, e := s.SubmitTrustedDelivery(ctx, "realm", parentID, parentReq.Result.RunID, "employee", parentReq, false)
						if e != nil {
							t.Fatal(e)
						}
						approveDelivery(t, s, d)
						if _, e = s.TransitionBusinessTask(ctx, "realm", parentID, "submit_review", "manager", passingGate()); e != nil {
							t.Fatal(e)
						}
					}
					if failure == "withdrawn-evidence" {
						if err = s.WithdrawTaskArtifact(ctx, "realm", a.TaskID, a.RunID, a.ID, "manager", "Audit was invalid", evidence.SHA256, false); err != nil {
							t.Fatal(err)
						}
						tx, err := s.pool.Begin(ctx)
						if err != nil {
							t.Fatal(err)
						}
						_, historyErr := trustedDeliveryHistoryTx(ctx, tx, "realm", r.TaskID)
						tx.Rollback(ctx)
						if historyErr == nil {
							t.Fatal("fixture did not invalidate old recovery evidence")
						}
					}
					if failure == "expired-current-review" {
						if _, err = s.pool.Exec(ctx, `UPDATE governance_run_reviews SET expires_at=now()-interval '1 second' WHERE producer_run_id=$1`, r.RunID); err != nil {
							t.Fatal(err)
						}
					}
					if use == "memory" {
						_, err = s.TransitionProjectMemory(ctx, "realm", "project", memo.ID, "manager", "publish", "", memo.Revision, false)
					} else {
						_, err = s.TransitionBusinessTask(ctx, "realm", parentID, "complete", "manager", passingGate())
					}
					if failure == "retained-evidence" {
						if err != nil {
							t.Fatalf("valid %s history rejected %s: %v", profile, use, err)
						}
						return
					}
					if !errors.Is(err, ErrConflict) {
						t.Fatalf("%s accepted historical unknown execution after recovery evidence withdrawal: %v", use, err)
					}
				})
			}
		}
	}
}
