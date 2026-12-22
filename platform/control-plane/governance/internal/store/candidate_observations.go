package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

// An audit reader need not have permission to read the connector. Keep names,
// repository, branch, checks and links out of its history. A holder of the
// authorized response can match its evidence_ref to this audit event.
type candidateSummary struct {
	CrossState      string    `json:"cross_repository_state,omitempty"`
	CrossDigest     string    `json:"cross_repository_digest,omitempty"`
	Run             string    `json:"run_id"`
	Attempt         int       `json:"attempt"`
	Manifest        string    `json:"manifest_digest"`
	Policy          string    `json:"policy_revision"`
	Scope           string    `json:"scope"`
	Combination     string    `json:"combination_state"`
	State           string    `json:"state"`
	ObservedAt      time.Time `json:"observed_at"`
	CIAttempt       int       `json:"ci_attempt,omitempty"`
	CandidateDigest string    `json:"candidate_digest"`
}

// Record a distinct observed outcome once across readers and replicas. Reads
// cannot trigger any task transition. No audit is written for denied, absent,
// incomplete-identity or transport-only results.
func (s *Store) RecordCandidateObservation(ctx context.Context, actor string, target domain.CandidateTarget, v *domain.CandidateVerification) error {
	if v == nil || v.CheckedAt == nil || v.Head == "" || v.State == "forbidden" || !target.Valid() {
		return nil
	}
	identity, _ := json.Marshal([]any{target.Realm, target.Project, target.Plan, target.PlanRevision, target.Task, target.Run, target.Attempt, target.Manifest, target.RepositoryID, target.Pull, target.Base, target.Workflow, v.Head, v.Tested, v.Run, v.Attempt, v.Group, v.GroupRef, v.QueueEntry, v.Cross})
	candidate := sha256.Sum256(identity)
	summary := candidateSummary{
		Run: target.Run, Attempt: target.Attempt, Manifest: target.Manifest, Policy: v.Policy,
		Scope: v.Scope, Combination: v.Combination, State: v.State, CIAttempt: v.Attempt,
		CandidateDigest: hex.EncodeToString(candidate[:]),
	}
	if v.Cross != nil {
		summary.CrossState, summary.CrossDigest = v.Cross.State, v.Cross.Digest
	}
	stable, _ := json.Marshal([]any{summary, v.Checks})
	id := sha256.Sum256(stable)
	ref := hex.EncodeToString(id[:])
	summary.ObservedAt = *v.CheckedAt
	detail, _ := json.Marshal(summary)
	// An administrator with access to all member repositories can reconstruct
	// the observed set by reference. Never expose this restricted snapshot
	// through the general task audit or a child notification.
	var snapshot any
	if v.Group != "" || v.Cross != nil && len(v.Cross.Members) > 0 {
		snapshot, _ = json.Marshal(struct {
			Anchor   domain.CrossMember        `json:"anchor"`
			Cross    *domain.CrossVerification `json:"cross_repository,omitempty"`
			Plan     string                    `json:"plan,omitempty"`
			Revision int64                     `json:"plan_revision,omitempty"`
		}{target.Member(*v), v.Cross, target.Plan, target.PlanRevision})
	}
	var inserted bool
	err := s.pool.QueryRow(ctx, `WITH observed AS (
	 INSERT INTO governance_task_audit (id,realm,task_id,event,actor,detail)
	 SELECT $1,r.realm,r.task_id,'candidate_observed',$2,$3 FROM governance_task_runs r
	 JOIN governance_run_output_manifests m ON m.realm=r.realm AND m.task_id=r.task_id AND m.run_id=r.id
	 WHERE r.realm=$4 AND r.task_id=$5 AND r.id=$6 AND r.attempt=$7 AND m.digest=$8
	 ON CONFLICT(id) DO NOTHING RETURNING id
	 ), historical AS (
	 INSERT INTO governance_candidate_combination_history(evidence_ref,realm,project_id,task_id,run_id,observed_at,snapshot)
	 SELECT id,$4,$9,$5,$6,$10,$11::jsonb FROM observed WHERE $11::jsonb IS NOT NULL
	 ) SELECT EXISTS(SELECT 1 FROM observed)`, ref, actor, detail, target.Realm, target.Task, target.Run, target.Attempt, target.Manifest, target.Project, *v.CheckedAt, snapshot).Scan(&inserted)
	if err != nil {
		return err
	}
	if !inserted {
		// A repeated observation is legitimate, a disappeared run is not.
		var exists bool
		if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_task_audit
		 WHERE id=$1 AND realm=$2 AND task_id=$3 AND event='candidate_observed')`,
			ref, target.Realm, target.Task).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return ErrConflict
		}
	}
	v.EvidenceRef = ref
	return nil
}
