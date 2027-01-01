package store

import (
	"context"
	"encoding/json"
	"maps"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

// PlanDelivery is an index, never an approval. The transition endpoint remains
// authoritative and revalidates proofs, grants, effects and child deliveries.
type PlanDelivery struct {
	Costs        *PlanCosts                    `json:"costs,omitempty"`
	Node         string                        `json:"node"`
	Task         string                        `json:"task"`
	Run          string                        `json:"run"`
	Attempt      int                           `json:"attempt"`
	Worker       string                        `json:"worker"`
	State        string                        `json:"state"`
	Business     string                        `json:"business"`
	Receipt      string                        `json:"receipt,omitempty"`
	Manifest     string                        `json:"manifest,omitempty"`
	Entries      int                           `json:"entries"`
	Files        []DeliveryFile                `json:"files"`
	Truncated    bool                          `json:"truncated,omitempty"`
	Gate         string                        `json:"gate,omitempty"`
	GateAt       *time.Time                    `json:"gate_at,omitempty"`
	Actor        string                        `json:"actor,omitempty"`
	Reviewer     string                        `json:"reviewer,omitempty"`
	ReviewRun    string                        `json:"review_run,omitempty"`
	Verification *domain.CandidateVerification `json:"verification,omitempty"`
	Publication  string                        `json:"publication,omitempty"`
}

type DeliveryFile struct {
	Name       string `json:"name"`
	SHA256     string `json:"sha256"`
	Source     string `json:"source"`
	Repository string `json:"repository,omitempty"`
	Base       string `json:"base,omitempty"`
}

// The join is bounded by the 64 plan nodes, not historical attempts. Never
// project raw result, audit, credentials, storage keys or session references.
// Compare repository paths and after hashes, not generated repo-change-N names.
const planDeliveryQuery = `SELECT b.node_id,t.id,r.id,r.attempt,r.worker_id,r.state,coalesce(t.business_state,''),
 coalesce(e.payload->>'state',''), coalesce(nullif(d.manifest_digest,''),m.digest,''),
 coalesce(jsonb_array_length(nullif(m.manifest->'entries','null'::jsonb)),0),
 coalesce(a.files,'[]'),coalesce(f.files,'[]'),coalesce(jsonb_array_length(nullif(m.manifest->'files','null'::jsonb)),0),
 coalesce(g.verdict,''),g.created_at,coalesce(g.actor,''),coalesce(g.reviewer,''),coalesce(g.review_run,''),
 coalesce(pub.status,''),coalesce(m.manifest->>'scope',''),
 coalesce(ci.revision::text,''),coalesce(frozen.enforce,false),coalesce(ci.repository_id,''),
 CASE WHEN frozen.enforce AND frozen.candidate_kind='merge_group' THEN 'merge_group' ELSE coalesce(ci.candidate_kind,'push') END,
 CASE WHEN frozen.enforce AND cardinality(frozen.peer_repository_ids)>0 THEN frozen.peer_repository_ids ELSE coalesce(ci.peer_repository_ids,'{}'::text[]) END
 FROM governance_plan_bindings b
 JOIN governance_project_plans p ON p.id=b.plan_id AND p.rev=$4 AND p.realm=$1 AND p.project_id=$2
 JOIN governance_delegation_tasks t ON t.id=b.task_id AND t.realm=p.realm AND t.project_id=p.project_id
 JOIN governance_task_runs r ON r.realm=t.realm AND r.task_id=t.id AND r.id=t.scheduler_task_id
    AND r.id=r.scheduler_task_id AND r.worker_id=t.assignee_worker_id AND r.state=t.state
    AND r.attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=t.realm AND task_id=t.id)
 LEFT JOIN governance_task_results e ON e.realm=r.realm AND e.task_id=r.task_id AND e.run_id=r.id
    AND e.payload->>'run_id'=r.id AND e.payload->>'task_id'=t.id
 LEFT JOIN governance_run_output_manifests m ON m.run_id=r.id AND m.realm=r.realm AND m.task_id=t.id
    AND m.manifest->>'run_id'=r.id AND m.manifest->>'task_id'=t.id
 LEFT JOIN governance_trusted_deliveries d ON d.realm=r.realm AND d.task_id=t.id AND d.run_id=r.id
    AND d.contract->>'task_id'=t.id AND d.contract->>'run_id'=r.id AND d.manifest->>'contract_digest'=d.contract_digest
 LEFT JOIN governance_repository_publications pub ON pub.realm=r.realm AND pub.task_id=t.id
    AND pub.run_id=r.id AND pub.manifest_digest=m.digest
 LEFT JOIN LATERAL (
   SELECT revision,repository_id,candidate_kind,peer_repository_ids FROM governance_candidate_policies
   WHERE realm=t.realm AND project_id=t.project_id AND lower(repository)=lower(m.manifest#>>'{repository,repository}')
   ORDER BY revision DESC LIMIT 1
 ) ci ON true
 LEFT JOIN LATERAL (
   SELECT enforce,candidate_kind,peer_repository_ids FROM governance_candidate_policies
   WHERE realm=t.realm AND project_id=t.project_id AND lower(repository)=lower(m.manifest#>>'{repository,repository}')
     AND issued_at<=t.created_at ORDER BY revision DESC LIMIT 1
 ) frozen ON true
 LEFT JOIN LATERAL (
   SELECT jsonb_agg(jsonb_build_object('source','artifact','name',name,'sha256',sha256) ORDER BY created_at,id) files
   FROM (SELECT name,sha256,created_at,id FROM governance_task_artifacts
       WHERE realm=r.realm AND task_id=t.id AND run_id=r.id AND status='ready' AND revoked_at IS NULL
       ORDER BY created_at,id LIMIT 33) visible
 ) a ON true
 LEFT JOIN LATERAL (
   SELECT jsonb_agg(CASE WHEN m.manifest->>'scope'='platform-closed-repository-v1' THEN
     jsonb_build_object('source','repository','repository',m.manifest#>>'{repository,repository}',
       'base',m.manifest#>>'{repository,base_commit}', 'name',convert_from(v.body,'UTF8')::jsonb->>'path',
       'sha256',convert_from(v.body,'UTF8')::jsonb->>'after_sha256')
     ELSE jsonb_build_object('source','file','name',v.name,'sha256',v.sha256) END ORDER BY v.entry_id) files
   FROM governance_run_file_blobs v JOIN jsonb_array_elements(nullif(m.manifest->'files','null'::jsonb)) x
     ON v.entry_id=x->>'id' AND v.name=x->>'name' AND v.sha256=x->>'sha256' AND encode(sha256(v.body),'hex')=v.sha256
   WHERE v.realm=r.realm AND v.run_id=r.id
 ) f ON true
 LEFT JOIN LATERAL (
   SELECT created_at,actor,detail->>'integration_verdict' verdict,
     detail#>>'{independent_review,reviewer_user_id}' reviewer,
     detail#>>'{independent_review,review_run_id}' review_run
   FROM governance_task_audit
   WHERE realm=r.realm AND task_id=t.id AND event='complete' AND r.state='COMPLETED' AND e.payload->>'state'='COMPLETED'
     AND detail#>'{independent_review,verified}'='true'::jsonb AND detail#>>'{independent_review,producer_run_id}'=r.id
     AND detail#>>'{independent_review,manifest_digest}'=coalesce(nullif(d.manifest_digest,''),m.digest)
     AND detail->>'integration_verdict' IN ('pass','reject-batch')
   ORDER BY created_at DESC,id DESC LIMIT 1
 ) g ON true
 WHERE b.plan_id=$3 AND t.id=ANY($5::text[]) ORDER BY b.node_id`

// Inventory pages only need current delivery evidence, without historical costs.
func (s *Store) ReadPlanInventory(ctx context.Context, p *domain.ProjectPlan, user string, admin bool) ([]PlanDelivery, error) {
	return s.readPlanDelivery(ctx, p, user, admin, false)
}

func (s *Store) ReadPlanDelivery(ctx context.Context, p *domain.ProjectPlan, user string, admin bool) ([]PlanDelivery, error) {
	return s.readPlanDelivery(ctx, p, user, admin, true)
}

func (s *Store) readPlanDelivery(ctx context.Context, p *domain.ProjectPlan, user string, admin, detail bool) ([]PlanDelivery, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err := planRole(ctx, tx, p.Realm, p.Project, user, false); err != nil {
		return nil, err
	}
	if !admin {
		checked := *p
		checked.Bindings = maps.Clone(p.Bindings)
		if err := restrictPlanBindings(ctx, tx, p.Realm, user, []*domain.ProjectPlan{&checked}); err != nil {
			return nil, err
		}
		for node, b := range checked.Bindings {
			if b.Restricted != p.Bindings[node].Restricted {
				return nil, ErrForbidden
			}
		}
	}
	ids := []string{}
	for _, b := range p.Bindings {
		if !b.Restricted && b.Task != "" && b.Run != "" {
			ids = append(ids, b.Task)
		}
	}
	rows, err := tx.Query(ctx, planDeliveryQuery, p.Realm, p.Project, p.ID, p.Revision, ids)
	if err != nil {
		return nil, err
	}
	items := []PlanDelivery{}
	defer rows.Close()
	for rows.Next() {
		var item PlanDelivery
		var art, files []byte
		var count int
		var scope string
		var target domain.CandidateTarget
		if err := rows.Scan(&item.Node, &item.Task, &item.Run, &item.Attempt, &item.Worker, &item.State, &item.Business,
			&item.Receipt, &item.Manifest, &item.Entries, &art, &files, &count, &item.Gate, &item.GateAt, &item.Actor,
			&item.Reviewer, &item.ReviewRun, &item.Publication, &scope, &target.Revision, &target.Required, &target.RepositoryID, &target.Kind, &target.PeerIDs); err != nil {
			return nil, err
		}
		b := p.Bindings[item.Node]
		if b.Restricted || b.Task != item.Task || b.Run != item.Run || b.Attempt != item.Attempt || b.Worker != item.Worker ||
			b.State != item.State || b.Business != item.Business {
			return nil, ErrConflict
		}
		var artifacts []DeliveryFile
		if json.Unmarshal(art, &artifacts) != nil || json.Unmarshal(files, &item.Files) != nil || len(item.Files) != count {
			return nil, ErrConflict
		}
		if len(artifacts) > 32 {
			item.Truncated = true
			artifacts = artifacts[:32]
		}
		item.Files = append(item.Files, artifacts...)
		for _, file := range item.Files {
			if file.Name == "" || !taskArtifactHash.MatchString(file.SHA256) ||
				file.Source == "repository" && (file.Repository == "" || file.Base == "") {
				return nil, ErrConflict
			}
		}
		if item.Manifest != "" {
			item.Verification = &domain.CandidateVerification{State: "not_applicable", Scope: "not_applicable", Combination: "not_applicable"}
			if scope == domain.ClosedRepositoryOutputProfile {
				v := target.Unknown()
				item.Verification = &v
				if len(item.Files) > 0 {
					item.Verification.Repository = item.Files[0].Repository
				}
			}
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(items) != len(ids) {
		return nil, ErrConflict
	}
	if detail {
		fees, err := planCosts(ctx, tx, ids, true)
		if err != nil {
			return nil, err
		}
		for i := range items {
			c := fees[items[i].Task]
			items[i].Costs = &c
		}
	}
	return items, tx.Commit(ctx)
}
