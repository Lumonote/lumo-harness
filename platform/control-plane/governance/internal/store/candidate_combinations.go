package store

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

// A group is resolved by immutable repository IDs inside a single plan. A
// missing or ambiguous repository is never replaced by a different task, a
// similarly named repository, an earlier attempt, or another plan's output.
func candidatePeersTx(ctx context.Context, tx pgx.Tx, anchor domain.CandidateTarget, actor string, lock bool) ([]domain.CandidateTarget, error) {
	if len(anchor.PeerIDs) == 0 || !anchor.Valid() {
		return nil, nil
	}
	admin, err := currentTaskAdmin(ctx, tx, anchor.Realm, actor)
	if err != nil {
		return nil, err
	}
	query := `SELECT c.repository_id,t.id,r.id,p.id,p.rev
	FROM governance_plan_bindings a
	JOIN governance_project_plans p ON p.id=a.plan_id AND p.realm=$1 AND p.project_id=$2
	JOIN governance_plan_bindings b ON b.plan_id=p.id
	JOIN governance_delegation_tasks t ON t.id=b.task_id AND t.realm=p.realm AND t.project_id=p.project_id
	JOIN LATERAL (SELECT id FROM governance_task_runs WHERE realm=t.realm AND task_id=t.id ORDER BY attempt DESC LIMIT 1) r ON true
	JOIN governance_run_output_manifests m ON m.realm=t.realm AND m.task_id=t.id AND m.run_id=r.id
	JOIN LATERAL (SELECT repository_id FROM governance_candidate_policies WHERE realm=t.realm AND project_id=t.project_id
	    AND lower(repository)=lower(m.manifest#>>'{repository,repository}') ORDER BY revision DESC LIMIT 1) c ON true
	WHERE a.task_id=$3 AND c.repository_id=ANY($4::text[]) AND m.manifest->>'scope'='platform-closed-repository-v1'
	ORDER BY c.repository_id,t.id`
	if lock {
		query += " FOR SHARE OF p,b,t"
	}
	ids := append([]string{anchor.RepositoryID}, anchor.PeerIDs...)
	rows, err := tx.Query(ctx, query, anchor.Realm, anchor.Project, anchor.Task, ids)
	if err != nil {
		return nil, err
	}
	type binding struct {
		id, task, run, plan string
		rev                 int64
	}
	bindings, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (binding, error) {
		var b binding
		err := row.Scan(&b.id, &b.task, &b.run, &b.plan, &b.rev)
		return b, err
	})
	if err != nil {
		return nil, err
	}
	if len(bindings) != len(ids) {
		return nil, nil
	}
	peers := make([]domain.CandidateTarget, 0, len(anchor.PeerIDs))
	seen := map[string]bool{}
	for _, b := range bindings {
		if seen[b.id] || b.plan != anchor.Plan || b.rev != anchor.PlanRevision {
			return nil, nil
		}
		seen[b.id] = true
		if b.id == anchor.RepositoryID {
			if b.task != anchor.Task || b.run != anchor.Run {
				return nil, nil
			}
			continue
		}
		if err := authorizeCollaborationTx(ctx, tx, anchor.Realm, b.task, actor, admin, false); err != nil {
			return nil, err
		}
		peer, err := loadCandidateTx(ctx, tx, anchor.Realm, b.task)
		if err != nil {
			return nil, err
		}
		if peer == nil || !peer.Valid() || peer.RepositoryID != b.id || peer.Run != b.run || peer.Project != anchor.Project ||
			peer.Plan != anchor.Plan || peer.PlanRevision != anchor.PlanRevision || len(peer.PeerIDs) > 0 {
			return nil, nil
		}
		var valid bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM governance_delegation_tasks t
		   JOIN governance_task_runs r ON r.realm=t.realm AND r.task_id=t.id AND r.id=$3
		   JOIN governance_task_results e ON e.realm=t.realm AND e.run_id=r.id AND e.task_id=t.id
		   WHERE t.realm=$1 AND t.id=$2 AND t.state='COMPLETED' AND r.state='COMPLETED'
		     AND t.business_state IN ('IN_REVIEW','DONE') AND e.payload->>'state'='COMPLETED'
		     AND e.payload->>'run_id'=r.id AND e.payload->>'task_id'=t.id)`, peer.Realm, peer.Task, peer.Run).Scan(&valid); err != nil {
			return nil, err
		}
		if !valid {
			return nil, nil
		}
		review, err := requireRunReviewTx(ctx, tx, peer.Realm, peer.Task)
		if err != nil {
			return nil, err
		}
		if review["producer_run_id"] != peer.Run || review["manifest_digest"] != peer.Manifest || review["scope"] != domain.ClosedRepositoryOutputProfile {
			return nil, nil
		}
		peers = append(peers, *peer)
	}
	if !seen[anchor.RepositoryID] {
		return nil, nil
	}
	return peers, nil
}

// Resolve before I/O and again in the write transaction. For plan reads the
// supplied proofs also have to come from the user's visible delivery rows.
func (s *Store) candidatePeers(ctx context.Context, target domain.CandidateTarget, actor string) ([]domain.CandidateTarget, error) {
	if len(target.PeerIDs) == 0 {
		return nil, nil
	}
	// requireRunReviewTx briefly takes a shared reviewer lock.
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	peers, err := candidatePeersTx(ctx, tx, target, actor, false)
	if err != nil {
		return nil, err
	}
	return peers, tx.Commit(ctx)
}

func (p *CandidateProof) bindPeers(targets []domain.CandidateTarget, visible map[string]*CandidateProof) {
	if p.Result.Cross == nil {
		return
	}
	p.Result.Cross = p.Target.Unknown().Cross
	if len(targets) != len(p.Target.PeerIDs) {
		return
	}
	if p.Result.CheckedAt == nil {
		if p.Result.State == "forbidden" {
			p.Result.Cross.State = "forbidden"
		}
		return
	}
	members := []domain.CrossMember{p.Target.Member(p.Result)}
	p.peers = make(map[string]*CandidateProof, len(targets))
	for _, t := range targets {
		peer := visible[t.Task]
		if peer == nil || !reflect.DeepEqual(peer.Target, t) {
			p.Result.Cross.State = "unverified"
			return
		}
		if peer.Result.CheckedAt == nil {
			if peer.Result.State == "forbidden" {
				p.Result.Cross.State = "forbidden"
			}
			return
		}
		if time.Since(*peer.Result.CheckedAt) > 30*time.Second {
			p.Result.Cross.State = "stale"
			return
		}
		members = append(members, t.Member(peer.Result))
		p.peers[t.Task] = peer
	}
	p.Result.Cross.Evaluate(members, p.jobs)
}

func (s *Store) BindCandidatePeers(ctx context.Context, p *CandidateProof, actor string, visible map[string]*CandidateProof) error {
	targets, err := s.candidatePeers(ctx, p.Target, actor)
	if err != nil {
		return p.peerError(err)
	}
	p.bindPeers(targets, visible)
	return nil
}

func (p *CandidateProof) peerError(err error) error {
	if p.Result.Cross != nil {
		switch {
		case errors.Is(err, ErrForbidden), errors.Is(err, ErrNotFound):
			p.Result.Cross.State = "forbidden"
			return nil
		case errors.Is(err, ErrConflict):
			p.Result.Cross.State = "stale"
			return nil
		}
	}
	return err
}

// All members share the same request deadline. Never hold DB transactions
// while contacting GitHub, and never take a caller's asserted combination.
func (s *Store) readCandidateGroup(ctx context.Context, anchor domain.CandidateTarget, actor string, reader CandidateReader) (*CandidateProof, error) {
	if len(anchor.PeerIDs) == 0 {
		p := ReadCandidateProof(ctx, anchor, reader)
		return &p, nil
	}
	targets, lookupErr := s.candidatePeers(ctx, anchor, actor)
	all := append([]domain.CandidateTarget{anchor}, targets...)
	proofs := make([]CandidateProof, len(all))
	var wg sync.WaitGroup
	for i := range all {
		wg.Add(1)
		go func(i int) { defer wg.Done(); proofs[i] = ReadCandidateProof(ctx, all[i], reader) }(i)
	}
	wg.Wait()
	p := &proofs[0]
	if lookupErr != nil {
		return p, p.peerError(lookupErr)
	}
	visible := map[string]*CandidateProof{}
	for i := 1; i < len(proofs); i++ {
		visible[all[i].Task] = &proofs[i]
	}
	p.bindPeers(targets, visible)
	return p, nil
}
