package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestTrustedDeliveryIndependentResolutionCoversFrozenCapabilities(t *testing.T) {
	for _, failure := range []string{"", "missing-capability", "wrong-reviewer", "forged-hash", "unmanaged", "revoked-evidence", "changed-review-identity", "evidence-grant-changed"} {
		t.Run(map[bool]string{true: "success", false: failure}[failure == ""], func(t *testing.T) {
			ctx := context.Background()
			s, a, key := artifactLifecycle(t)
			if _, err := s.pool.Exec(ctx, `UPDATE governance_task_artifacts SET created_by='manager' WHERE id=$1`, a.ID); err != nil {
				t.Fatal(err)
			}
			evidence, err := s.CompleteTaskArtifact(ctx, "realm", a.TaskID, a.RunID, a.ID, key, strings.Repeat("a", 64), 123, "manager", false)
			if err != nil {
				t.Fatal(err)
			}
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
			d, err = s.GetTrustedDelivery(ctx, "realm", "device", r.RunID)
			if err != nil {
				t.Fatal(err)
			}
			resolution := domain.DeliveryEffectResolution{ContractDigest: d.ContractDigest, ManifestDigest: d.ManifestDigest}
			for _, cap := range []string{"device:execution", "native:tools"} {
				resolution.Observations = append(resolution.Observations, domain.DeliveryEffectObservation{Capability: cap, Disposition: "reconciled", Statement: "Inspected workspace diff and external operation audit; all observed changes reconciled.", ResourceRefs: []string{"engine://session-a", "repo://project/commit"}, Evidence: []domain.DeliveryEvidenceReference{{TaskID: a.TaskID, RunID: a.RunID, ArtifactID: a.ID, SHA256: evidence.SHA256}}})
			}
			actor := "manager"
			switch failure {
			case "missing-capability":
				resolution.Observations = resolution.Observations[:1]
			case "wrong-reviewer":
				actor = "employee"
			case "forged-hash":
				resolution.Observations[0].Evidence[0].SHA256 = strings.Repeat("b", 64)
			case "unmanaged":
				if _, err = s.pool.Exec(ctx, `UPDATE governance_task_artifacts SET storage_key='legacy' WHERE id=$1`, a.ID); err != nil {
					t.Fatal(err)
				}
			}
			d, err = s.ResolveDeliveryEffects(ctx, "realm", "device", r.RunID, actor, resolution)
			if failure == "missing-capability" || failure == "wrong-reviewer" || failure == "forged-hash" || failure == "unmanaged" {
				if err == nil {
					t.Fatalf("%s resolution accepted", failure)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			replay, err := s.ResolveDeliveryEffects(ctx, "realm", "device", r.RunID, actor, resolution)
			if err != nil || replay.ResolutionDigest != d.ResolutionDigest {
				t.Fatalf("resolution replay: %+v %v", replay, err)
			}
			if _, err = s.ReviewTrustedDelivery(ctx, "realm", "device", r.RunID, "manager", domain.TrustedDeliveryReview{ContractDigest: d.ContractDigest, ManifestDigest: d.ManifestDigest, Verdict: "approve"}); !errors.Is(err, ErrConflict) {
				t.Fatalf("resolution omitted from approval: %v", err)
			}
			review := domain.TrustedDeliveryReview{ContractDigest: d.ContractDigest, ManifestDigest: d.ManifestDigest, ResolutionDigest: d.ResolutionDigest, Verdict: "approve"}
			if _, err = s.ReviewTrustedDelivery(ctx, "realm", "device", r.RunID, "manager", review); err != nil {
				t.Fatal(err)
			}
			if failure == "revoked-evidence" {
				if err = s.WithdrawTaskArtifact(ctx, "realm", a.TaskID, a.RunID, a.ID, "manager", "Audit evidence withdrawn", evidence.SHA256, false); err != nil {
					t.Fatal(err)
				}
			}
			if failure == "evidence-grant-changed" {
				if _, err = s.pool.Exec(ctx, `UPDATE governance_delegation_tasks SET collaborators_revision=collaborators_revision+1 WHERE id=$1`, a.TaskID); err != nil {
					t.Fatal(err)
				}
			}
			if failure == "changed-review-identity" {
				if _, err = s.pool.Exec(ctx, `UPDATE governance_trusted_deliveries SET resolution=jsonb_set(resolution,'{reviewer_user_id}','"employee"') WHERE run_id=$1`, r.RunID); err != nil {
					t.Fatal(err)
				}
			}
			if _, err = s.TransitionBusinessTask(ctx, "realm", "device", "submit_review", "manager", passingGate()); err != nil {
				t.Fatal(err)
			}
			done, err := s.TransitionBusinessTask(ctx, "realm", "device", "complete", "manager", passingGate())
			if failure != "" {
				if err == nil {
					t.Fatalf("%s evidence completed %+v", failure, done)
				}
			} else if err != nil || done.BusinessState != "DONE" {
				t.Fatalf("resolved delivery did not complete: %+v %v", done, err)
			}
		})
	}
}

func TestTrustedDeliveryInterruptedAgentIndependentNoEffectRecovery(t *testing.T) {
	for _, scenario := range []string{"success", "cancelled", "human-takeover", "reconciled", "not-stopped", "wrong-reviewer", "wrong-digest", "evidence-revoked", "evidence-grant-changed", "run-ledger-changed", "reviewer-revoked", "producer-revoked"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			s, a, key := artifactLifecycle(t)
			if _, err := s.pool.Exec(ctx, `UPDATE governance_task_artifacts SET created_by='manager' WHERE id=$1`, a.ID); err != nil {
				t.Fatal(err)
			}
			evidence, err := s.CompleteTaskArtifact(ctx, "realm", a.TaskID, a.RunID, a.ID, key, strings.Repeat("a", 64), 123, "manager", false)
			if err != nil {
				t.Fatal(err)
			}
			r := seedReviewExecution(t, s, "interrupted", "tool-agent", "model-a", false)
			if _, err = s.pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);CREATE TABLE IF NOT EXISTS project_members(project_id TEXT,user_id TEXT);INSERT INTO projects VALUES('project','realm','active');INSERT INTO project_members VALUES('project','employee'),('project','manager')`); err != nil {
				t.Fatal(err)
			}
			d, err := s.PrepareTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", PrepareTrustedDeliveryRequest{Kind: "agent", NodeID: r.NodeID, SessionRef: r.SessionRef}, true)
			if err != nil {
				t.Fatal(err)
			}
			effect := domain.DeliveryEffect{ID: "call", ContractDigest: d.ContractDigest, Capability: "connector:external", RequestDigest: strings.Repeat("b", 64), State: "pending"}
			if err = s.RecordDeliveryEffect(ctx, "realm", r.TaskID, r.RunID, effect); err != nil {
				t.Fatal(err)
			}
			r.State = domain.DelegationFailed
			if scenario == "cancelled" {
				r.State = domain.DelegationCancelled
			}
			req := SubmitTrustedDeliveryRequest{ContractDigest: d.ContractDigest, Result: r, ExecutionStopped: scenario != "not-stopped"}
			d, err = s.SubmitTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", req, true)
			if err != nil {
				t.Fatal(err)
			}
			if d.Manifest != nil || d.Interruption == nil || d.InterruptionDigest == "" || d.Interruption.Effects[0].State != "pending" {
				t.Fatalf("interruption converted to delivery: %+v", d)
			}
			if replay, err := s.SubmitTrustedDelivery(ctx, "realm", r.TaskID, r.RunID, "runtime", req, true); err != nil || replay.InterruptionDigest != d.InterruptionDigest {
				t.Fatalf("interruption replay: %v", err)
			}
			next := domain.TaskRun{ID: "interrupted-run-2", WorkerID: "agent:tool-agent", State: domain.DelegationAssigned}
			if _, err = s.CreateNextTaskRun(ctx, "realm", r.TaskID, next); !errors.Is(err, ErrConflict) {
				t.Fatalf("retry before resolution: %v", err)
			}
			takeover := func() (domain.TaskRun, error) {
				task, err := s.GetDelegationTask(ctx, "realm", r.TaskID)
				if err != nil {
					t.Fatal(err)
				}
				decision := RecoveryDecision{Observed: task, Actor: "manager", Reason: "handoff after independent review"}
				human := TaskRunAssignment{WorkerID: "user:employee", UserID: "employee"}
				return s.RecoverTaskRun(ctx, decision, next.ID, human.WorkerID, &human)
			}
			if scenario == "human-takeover" || scenario == "not-stopped" {
				if _, err := takeover(); !errors.Is(err, ErrConflict) {
					t.Fatalf("human takeover before resolution: %v", err)
				}
			}
			resolution := domain.DeliveryEffectResolution{ContractDigest: d.ContractDigest, InterruptionDigest: d.InterruptionDigest, Observations: []domain.DeliveryEffectObservation{{Capability: "connector:external", Disposition: "no_effect", Statement: "Checked the provider audit log and resource version; request never applied.", ResourceRefs: []string{"audit://crm/version-123"}, Evidence: []domain.DeliveryEvidenceReference{{TaskID: a.TaskID, RunID: a.RunID, ArtifactID: a.ID, SHA256: evidence.SHA256}}}}}
			actor := "manager"
			if scenario == "wrong-reviewer" {
				actor = "employee"
			}
			if scenario == "wrong-digest" {
				resolution.InterruptionDigest = strings.Repeat("e", 64)
			}
			if scenario == "reconciled" {
				resolution.Observations[0].Disposition = "reconciled"
			}
			d, err = s.ResolveDeliveryEffects(ctx, "realm", r.TaskID, r.RunID, actor, resolution)
			if scenario == "wrong-reviewer" || scenario == "wrong-digest" || scenario == "not-stopped" {
				if err == nil {
					t.Fatal("invalid resolution accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if replay, err := s.ResolveDeliveryEffects(ctx, "realm", r.TaskID, r.RunID, actor, resolution); err != nil || replay.ResolutionDigest != d.ResolutionDigest {
				t.Fatalf("resolution replay: %v", err)
			}
			if scenario == "human-takeover" {
				run, err := takeover()
				if err != nil || run.ID != next.ID || run.WorkerID != "user:employee" || run.Attempt != 2 {
					t.Fatalf("human takeover: %+v %v", run, err)
				}
				if _, err := takeover(); !errors.Is(err, ErrConflict) {
					t.Fatalf("duplicate takeover: %v", err)
				}
				events, err := s.ListTaskAudit(ctx, "realm", r.TaskID)
				if err != nil {
					t.Fatal(err)
				}
				var trace []string
				for _, event := range events {
					switch event.Event {
					case "delivery_interrupted":
						var stop domain.DeliveryInterruption
						if json.Unmarshal(event.Detail, &stop) != nil || !stop.ExecutionStopped || stop.ContractDigest != d.ContractDigest {
							t.Fatal("missing stop proof")
						}
					case "delivery_effects_resolved":
						var record domain.DeliveryEffectResolution
						if json.Unmarshal(event.Detail, &record) != nil || record.InterruptionDigest != d.InterruptionDigest {
							t.Fatal("missing link to interruption")
						}
					case "reassigned":
						var record map[string]any
						if json.Unmarshal(event.Detail, &record) != nil || record["from_run_id"] != r.RunID ||
							record["run_id"] != run.ID || record["from_worker_id"] != "agent:tool-agent" ||
							record["to_worker_id"] != run.WorkerID || record["reason"] != "handoff after independent review" {
							t.Fatal("missing takeover history", record)
						}
					default:
						continue
					}
					trace = append(trace, event.Event+"/"+event.Actor)
				}
				if strings.Join(trace, ",") != "delivery_interrupted/runtime,delivery_effects_resolved/manager,reassigned/manager" {
					t.Fatal("unexpected audit trace", trace)
				}
				return
			}
			switch scenario {
			case "evidence-revoked":
				_, err = s.pool.Exec(ctx, `UPDATE governance_task_artifacts SET revoked_at=now() WHERE id=$1`, a.ID)
			case "evidence-grant-changed":
				_, err = s.pool.Exec(ctx, `UPDATE governance_delegation_tasks SET collaborators_revision=collaborators_revision+1 WHERE id=$1`, a.TaskID)
			case "run-ledger-changed":
				_, err = s.pool.Exec(ctx, `UPDATE governance_delivery_effects SET payload=jsonb_set(payload,'{request_digest}',to_jsonb($2::text)) WHERE run_id=$1`, r.RunID, strings.Repeat("f", 64))
			case "reviewer-revoked":
				_, err = s.pool.Exec(ctx, `UPDATE governance_users SET status='disabled' WHERE realm='realm' AND id='manager'`)
			case "producer-revoked":
				_, err = s.pool.Exec(ctx, `UPDATE governance_users SET status='disabled' WHERE realm='realm' AND id='employee'`)
			}
			if err != nil {
				t.Fatal(err)
			}
			_, err = s.CreateNextTaskRun(ctx, "realm", r.TaskID, next)
			if scenario != "success" && scenario != "cancelled" {
				if err == nil {
					t.Fatalf("%s allowed replay", scenario)
				}
				return
			}
			if err != nil {
				t.Fatalf("independent no-effect evidence did not release retry: %v", err)
			}
			var state string
			if err = s.pool.QueryRow(ctx, `SELECT payload->>'state' FROM governance_delivery_effects WHERE run_id=$1`, r.RunID).Scan(&state); err != nil || state != "pending" {
				t.Fatalf("historical unknown rewritten: %s %v", state, err)
			}
			tx, err := s.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(ctx)
			if _, err = trustedDeliveryHistoryTx(ctx, tx, "realm", r.TaskID); err != nil {
				t.Fatalf("resolved history blocked later acceptance: %v", err)
			}
		})
	}
}
