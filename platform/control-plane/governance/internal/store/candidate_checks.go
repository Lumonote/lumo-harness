package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Deployment-owned, append-only policy versions. Enforcement follows the
// revision in effect when the task was created. Recheck the active workflow
// and required jobs even for older tasks; never reuse a prior green check.
const candidateChecksDDL = `
CREATE TABLE IF NOT EXISTS governance_candidate_policies (
 revision BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 realm TEXT NOT NULL CHECK (realm<>''),
 project_id TEXT NOT NULL CHECK (project_id<>''),
 repository TEXT NOT NULL CHECK (repository ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
 repository_id TEXT NOT NULL CHECK (repository_id ~ '^[1-9][0-9]{0,19}$'),
 connector_id TEXT NOT NULL CHECK (connector_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
 connector_version INTEGER NOT NULL CHECK (connector_version>0),
 workflow_id TEXT NOT NULL CHECK (workflow_id ~ '^[1-9][0-9]{0,19}$'),
 required_jobs TEXT[] NOT NULL CHECK (cardinality(required_jobs) BETWEEN 1 AND 32 AND array_position(required_jobs,NULL) IS NULL),
 enforce BOOLEAN NOT NULL DEFAULT false,
 issued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS governance_candidate_policy_lookup
 ON governance_candidate_policies(realm, project_id, lower(repository), revision DESC);
`

const candidateCombinationsDDL = `
ALTER TABLE governance_candidate_policies
 ADD COLUMN IF NOT EXISTS candidate_kind TEXT NOT NULL DEFAULT 'push'
   CHECK (candidate_kind IN ('push','merge_group')),
 ADD COLUMN IF NOT EXISTS peer_repository_ids TEXT[] NOT NULL DEFAULT '{}'
   CHECK (cardinality(peer_repository_ids)<=3 AND array_position(peer_repository_ids,NULL) IS NULL);

CREATE TABLE IF NOT EXISTS governance_candidate_combination_history (
 evidence_ref TEXT PRIMARY KEY CHECK (evidence_ref ~ '^[a-f0-9]{64}$'),
 realm TEXT NOT NULL,
 project_id TEXT NOT NULL,
 task_id TEXT NOT NULL,
 run_id TEXT NOT NULL,
 observed_at TIMESTAMPTZ NOT NULL,
 snapshot JSONB NOT NULL CHECK (jsonb_typeof(snapshot)='object')
);
CREATE INDEX IF NOT EXISTS governance_candidate_combination_history_task
 ON governance_candidate_combination_history(realm,project_id,task_id,observed_at DESC);
`

type CandidateReader func(context.Context, domain.CandidateTarget) (domain.CandidateObservation, error)

type CandidateProof struct {
	Target domain.CandidateTarget
	Result domain.CandidateVerification
	jobs   []domain.CandidateJob
	peers  map[string]*CandidateProof
}

// loadCandidateTx returns nil for tasks outside the rollout. The latest
// attempt is selected BEFORE filtering by output kind or publication.
func loadCandidateTx(ctx context.Context, tx pgx.Tx, realm, task string) (*domain.CandidateTarget, error) {
	var t domain.CandidateTarget
	var raw []byte
	var url, publication string
	var changedIdentity bool
	err := tx.QueryRow(ctx, `SELECT t.project_id,r.id,r.attempt,m.digest,m.manifest,
	 coalesce(p.url,''),coalesce(p.id::text,''),a.revision::text,a.repository_id,a.connector_id,
	 a.connector_version,a.workflow_id,a.required_jobs,coalesce(f.revision::text,''),coalesce(f.enforce,false),
	 CASE WHEN f.enforce AND f.candidate_kind='merge_group' THEN 'merge_group' ELSE a.candidate_kind END,
	 CASE WHEN f.enforce AND cardinality(f.peer_repository_ids)>0 THEN f.peer_repository_ids ELSE a.peer_repository_ids END,
	 coalesce(f.enforce AND f.repository_id<>a.repository_id,false),coalesce(plan.id,''),coalesce(plan.rev,0)
	 FROM governance_delegation_tasks t
	 LEFT JOIN governance_plan_bindings binding ON binding.task_id=t.id
	 LEFT JOIN governance_project_plans plan ON plan.id=binding.plan_id AND plan.realm=t.realm AND plan.project_id=t.project_id
	 JOIN LATERAL (SELECT id,attempt FROM governance_task_runs WHERE realm=t.realm AND task_id=t.id ORDER BY attempt DESC LIMIT 1) r ON true
	 JOIN governance_run_output_manifests m ON m.realm=t.realm AND m.run_id=r.id AND m.task_id=t.id
	 JOIN LATERAL (SELECT * FROM governance_candidate_policies WHERE realm=t.realm AND project_id=t.project_id
	    AND lower(repository)=lower(m.manifest#>>'{repository,repository}') ORDER BY revision DESC LIMIT 1) a ON true
	 LEFT JOIN LATERAL (SELECT revision,enforce,candidate_kind,peer_repository_ids,repository_id FROM governance_candidate_policies WHERE realm=t.realm AND project_id=t.project_id
	    AND lower(repository)=lower(a.repository) AND issued_at<=t.created_at ORDER BY revision DESC LIMIT 1) f ON true
	 LEFT JOIN governance_repository_publications p ON p.realm=t.realm AND p.run_id=r.id AND p.task_id=t.id
	    AND p.manifest_digest=m.digest AND p.status='draft'
	 WHERE t.realm=$1 AND t.id=$2 AND m.manifest->>'scope'='platform-closed-repository-v1'`, realm, task).Scan(
		&t.Project, &t.Run, &t.Attempt, &t.Manifest, &raw, &url, &publication, &t.Revision, &t.RepositoryID, &t.Connector,
		&t.ConnectorVersion, &t.Workflow, &t.Jobs, &t.FrozenRevision, &t.Required, &t.Kind, &t.PeerIDs, &changedIdentity, &t.Plan, &t.PlanRevision)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if changedIdentity {
		return nil, ErrConflict
	}
	var m domain.RunOutputManifest
	if json.Unmarshal(raw, &m) != nil || m.Repository == nil || m.RunID != t.Run || m.TaskID != task || verifyManifestDigest(m, t.Manifest) != nil {
		return nil, ErrConflict
	}
	if err = verifyRunBlobSetTx(ctx, tx, realm, t.Run, m); err != nil {
		return nil, err
	}
	t.Realm, t.Task, t.Repository, t.Base, t.BaseBranch = realm, task, m.Repository.Repository, m.Repository.BaseCommit, m.Repository.BaseBranch
	if url == "" {
		return &t, nil
	}
	prefix := "https://github.com/" + t.Repository + "/pull/"
	if !strings.HasPrefix(url, prefix) || !repositoryPublicationID.MatchString(publication) {
		return nil, ErrConflict
	}
	t.Pull = strings.TrimPrefix(url, prefix)
	t.HeadBranch = "lumo/review-" + publication
	t.Files = make(map[string]domain.CandidateFile, len(m.Files))
	for _, entry := range m.Files {
		blob, err := verifiedRunBlobTx(ctx, tx, realm, t.Run, entry)
		if err != nil {
			return nil, err
		}
		var change domain.RepositoryChange
		if json.Unmarshal([]byte(blob.Text), &change) != nil {
			return nil, ErrConflict
		}
		t.Files[change.Path] = domain.CandidateFile{Path: change.Path, Before: change.BeforeSHA256, After: change.AfterSHA256}
	}
	return &t, nil
}

// A network call must never run in an authorization or task transaction.
func (s *Store) Candidate(ctx context.Context, realm, task string) (*domain.CandidateTarget, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	t, err := loadCandidateTx(ctx, tx, realm, task)
	if err != nil {
		return nil, err
	}
	return t, tx.Commit(ctx)
}

func ReadCandidateProof(ctx context.Context, t domain.CandidateTarget, reader CandidateReader) CandidateProof {
	p := CandidateProof{Target: t, Result: t.Unknown()}
	if !t.Valid() || reader == nil {
		return p
	}
	o, err := reader(ctx, t)
	switch {
	case errors.Is(err, ErrForbidden):
		p.Result.State = "forbidden"
		if t.Kind == "merge_group" {
			p.Result.Combination = p.Result.State
		}
	case err == nil:
		p.Result = t.Evaluate(o, time.Now().UTC())
		p.jobs = o.Jobs
	}
	return p
}

// Authorization, the actual current run, reviewed bytes, publication, and
// policy are checked again under the task lock after connector I/O.
func enforceCandidateTx(ctx context.Context, tx pgx.Tx, realm, task, actor string, review map[string]any, proof *CandidateProof, fields map[string]any) error {
	if review["scope"] != domain.ClosedRepositoryOutputProfile {
		return nil
	}
	current, err := loadCandidateTx(ctx, tx, realm, task)
	if err != nil {
		return err
	}
	if current == nil {
		fields["candidate_verification"] = map[string]any{"result": domain.CandidateTarget{}.Unknown()}
		return nil
	}
	result := current.Unknown()
	if proof != nil && reflect.DeepEqual(proof.Target, *current) && current.Run == review["producer_run_id"] && current.Manifest == review["manifest_digest"] &&
		(proof.Result.CheckedAt == nil || time.Since(*proof.Result.CheckedAt) <= 30*time.Second) {
		result = proof.Result
		if result.Cross != nil && result.Cross.State == "passed" {
			targets, err := candidatePeersTx(ctx, tx, *current, actor, true)
			if err != nil {
				return err
			}
			// Recompute from the exact pinned member runs, latest policies and files.
			visible := proof.peers
			proof.bindPeers(targets, visible)
			if !reflect.DeepEqual(result.Cross, proof.Result.Cross) {
				result = current.Unknown()
			}
		}
	}
	if current.Required && len(current.PeerIDs) > 0 && (result.Cross == nil || result.Cross.State != "passed") {
		return fmt.Errorf("%w: current cross-repository combination requires independent verification", ErrConflict)
	}
	if current.Required && (result.State != "passed" || result.CheckedAt == nil || result.EvidenceRef == "") {
		return fmt.Errorf("%w: current repository candidate requires verified CI checks", ErrConflict)
	}
	// Audit and child notifications can reach people without the connector
	// grant. Keep the bound identifiers, but strip names, links and job labels.
	result.Repository, result.URL, result.Checks = "", "", nil
	result.GroupRef, result.QueueEntry = "", ""
	if result.Cross != nil {
		summary := *result.Cross
		summary.Members = nil
		result.Cross = &summary
	}
	fields["candidate_verification"] = map[string]any{"run_id": current.Run, "attempt": current.Attempt, "manifest_digest": current.Manifest,
		"frozen_revision": current.FrozenRevision, "connector_version": current.ConnectorVersion, "result": result}
	return nil
}
