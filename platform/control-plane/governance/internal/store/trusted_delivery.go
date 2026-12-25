package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/managedcontent"
)

const trustedDeliveryDDL = `
CREATE TABLE IF NOT EXISTS governance_trusted_deliveries (
 run_id TEXT PRIMARY KEY REFERENCES governance_task_runs(id),realm TEXT NOT NULL,
 task_id TEXT NOT NULL REFERENCES governance_delegation_tasks(id),
 contract JSONB NOT NULL,contract_digest TEXT NOT NULL CHECK(contract_digest ~ '^[0-9a-f]{64}$'),
 manifest JSONB,manifest_digest TEXT NOT NULL DEFAULT '',
 review JSONB,created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE governance_trusted_deliveries ADD COLUMN IF NOT EXISTS resolution JSONB;
ALTER TABLE governance_trusted_deliveries ADD COLUMN IF NOT EXISTS resolution_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE governance_trusted_deliveries ADD COLUMN IF NOT EXISTS interruption JSONB;
ALTER TABLE governance_trusted_deliveries ADD COLUMN IF NOT EXISTS interruption_digest TEXT NOT NULL DEFAULT '';
CREATE TABLE IF NOT EXISTS governance_delivery_effects (
 realm TEXT NOT NULL,run_id TEXT NOT NULL REFERENCES governance_trusted_deliveries(run_id),
 effect_id TEXT NOT NULL,payload JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(run_id,effect_id)
);`

func initTrustedDeliverySchema(ctx context.Context, tx pgx.Tx) error {
	if _, err := tx.Exec(ctx, trustedDeliveryDDL); err != nil {
		return fmt.Errorf("initialize trusted delivery: %w", err)
	}
	return nil
}

type PrepareTrustedDeliveryRequest struct {
	PresetRevision   int                              `json:"preset_revision,omitempty"`
	CommandID        string                           `json:"command_id,omitempty"`
	ExecutionContext *domain.DeliveryExecutionContext `json:"execution_context,omitempty"`
	Kind             string                           `json:"kind"`
	NodeID           string                           `json:"node_id"`
	SessionRef       string                           `json:"session_ref"`
	InputDigest      string                           `json:"input_digest,omitempty"`
}

type SubmitTrustedDeliveryRequest struct {
	ExecutionStopped bool              `json:"execution_stopped,omitempty"`
	ContractDigest   string            `json:"contract_digest"`
	Result           domain.TaskResult `json:"result"`
	// Only authenticated runtimes can close their mediated effect journal.
	EffectsComplete bool   `json:"effects_complete"`
	EffectsState    string `json:"effects_state,omitempty"`
}

func deliveryJSON(raw []byte) (any, error) {
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	err := decoder.Decode(&value)
	return value, err
}

func deliveryDigest(v any) string {
	b, _ := json.Marshal(v)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func trustedDeliveryTx(ctx context.Context, tx pgx.Tx, realm, runID string) (domain.TrustedDelivery, error) {
	var out domain.TrustedDelivery
	var contract, manifest, review, resolution, interruption []byte
	err := tx.QueryRow(ctx, `SELECT contract,contract_digest,manifest,manifest_digest,review,resolution,resolution_digest,interruption,interruption_digest FROM governance_trusted_deliveries WHERE realm=$1 AND run_id=$2`, realm, runID).Scan(&contract, &out.ContractDigest, &manifest, &out.ManifestDigest, &review, &resolution, &out.ResolutionDigest, &interruption, &out.InterruptionDigest)
	if err != nil {
		return out, err
	}
	if err = json.Unmarshal(contract, &out.Contract); err != nil {
		return out, err
	}
	if len(manifest) > 0 {
		if err = json.Unmarshal(manifest, &out.Manifest); err != nil {
			return out, err
		}
	}
	if len(review) > 0 {
		if err = json.Unmarshal(review, &out.Review); err != nil {
			return out, err
		}
	}
	if len(resolution) > 0 {
		if err = json.Unmarshal(resolution, &out.Resolution); err != nil {
			return out, err
		}
	}
	if len(interruption) > 0 {
		if err = json.Unmarshal(interruption, &out.Interruption); err != nil {
			return out, err
		}
	}
	if out.Contract.Version != domain.TrustedDeliveryVersion || deliveryDigest(out.Contract) != out.ContractDigest {
		return out, fmt.Errorf("%w: delivery contract integrity mismatch", ErrConflict)
	}
	return out, nil
}

func (s *Store) GetTrustedDelivery(ctx context.Context, realm, taskID, runID string) (domain.TrustedDelivery, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.TrustedDelivery{}, err
	}
	defer tx.Rollback(ctx)
	out, err := trustedDeliveryTx(ctx, tx, realm, runID)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	if out.Contract.TaskID != taskID {
		return domain.TrustedDelivery{}, ErrNotFound
	}
	return out, tx.Commit(ctx)
}

func deliveryTaskRunTx(ctx context.Context, tx pgx.Tx, realm, taskID, runID string) (domain.DelegatedTask, domain.TaskRun, error) {
	var task domain.DelegatedTask
	var run domain.TaskRun
	err := scanDelegatedTask(tx.QueryRow(ctx, delegationSelect+` WHERE t.realm=$1 AND t.id=$2 FOR UPDATE OF t`, realm, taskID), &task)
	if errors.Is(err, pgx.ErrNoRows) {
		return task, run, ErrNotFound
	}
	if err != nil {
		return task, run, err
	}
	err = scanTaskRun(tx.QueryRow(ctx, taskRunSelect+` WHERE realm=$1 AND task_id=$2 ORDER BY attempt DESC LIMIT 1 FOR UPDATE`, realm, taskID), &run)
	if errors.Is(err, pgx.ErrNoRows) {
		return task, run, ErrNotFound
	}
	if err != nil {
		return task, run, err
	}
	if run.ID != runID {
		return task, run, fmt.Errorf("%w: delivery attempt superseded", ErrConflict)
	}
	return task, run, nil
}

// The digest includes current role policy, membership and inherited task grants.
// It is an opaque authorization revision, not a claim made by the executor.
func deliveryAuthorizationTx(ctx context.Context, tx pgx.Tx, realm, taskID, actor string) (string, error) {

	// Ancestor collaborator replacement uses its own task lock. Lock the full
	// inherited grant chain so removal cannot race a child's approval or DONE.
	rows, lockErr := tx.Query(ctx, `WITH RECURSIVE a AS (SELECT id,intent_contract->>'parent_task_id' parent,ARRAY[id] visited FROM governance_delegation_tasks WHERE realm=$1 AND id=$2 UNION ALL SELECT t.id,t.intent_contract->>'parent_task_id',a.visited||t.id FROM governance_delegation_tasks t JOIN a ON t.realm=$1 AND t.id=a.parent WHERE NOT t.id=ANY(a.visited)) SELECT t.id,(SELECT count(*) FROM a) FROM governance_delegation_tasks t JOIN a ON a.id=t.id WHERE t.realm=$1 ORDER BY t.id FOR SHARE OF t SKIP LOCKED`, realm, taskID)
	if lockErr != nil {
		return "", lockErr
	}
	locked, total := 0, 0
	for rows.Next() {
		var id string
		if lockErr = rows.Scan(&id, &total); lockErr != nil {
			rows.Close()
			return "", lockErr
		}
		locked++
	}
	rows.Close()
	if lockErr = rows.Err(); lockErr != nil {
		return "", lockErr
	}
	if locked == 0 || locked != total {
		return "", fmt.Errorf("%w: inherited task authority is changing", ErrConflict)
	}
	if err := authorizeCollaborationTx(ctx, tx, realm, taskID, actor, false, true); err != nil {
		return "", err
	}
	var facts []byte
	err := tx.QueryRow(ctx, `WITH RECURSIVE a AS (
 SELECT id,requester_user_id,assignee_user_id,collaborators_revision,intent_contract->>'parent_task_id' parent,ARRAY[id] visited FROM governance_delegation_tasks WHERE realm=$1 AND id=$2
 UNION ALL SELECT t.id,t.requester_user_id,t.assignee_user_id,t.collaborators_revision,t.intent_contract->>'parent_task_id',a.visited||t.id FROM governance_delegation_tasks t JOIN a ON t.realm=$1 AND t.id=a.parent WHERE NOT t.id=ANY(a.visited))
 SELECT jsonb_build_object('user',(SELECT to_jsonb(u) FROM governance_users u WHERE realm=$1 AND id=$3),
 'roles',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.role_id) FROM governance_user_roles r WHERE realm=$1 AND user_id=$3 AND (expires_at IS NULL OR expires_at>clock_timestamp())),
 'policy',(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.id) FROM governance_roles p WHERE realm=$1),
 'permissions',(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.role_id,p.action) FROM governance_role_permissions p WHERE realm=$1),
 'departments',(SELECT jsonb_agg(to_jsonb(d) ORDER BY d.id) FROM governance_departments d WHERE realm=$1),
 'ancestors',(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM a))`, realm, taskID, actor).Scan(&facts)
	if err != nil {
		return "", err
	}
	v, err := deliveryJSON(facts)
	if err != nil {
		return "", err
	}
	var project string
	if err = tx.QueryRow(ctx, `SELECT project_id FROM governance_delegation_tasks WHERE realm=$1 AND id=$2`, realm, taskID).Scan(&project); err != nil {
		return "", err
	}
	var projectFacts, memberFacts []byte
	if project != "" {
		if err = tx.QueryRow(ctx, `SELECT to_jsonb(p) FROM projects p WHERE realm=$1 AND id=$2 AND status='active' FOR SHARE`, realm, project).Scan(&projectFacts); err != nil {
			return "", ErrForbidden
		}
		if err = tx.QueryRow(ctx, `SELECT to_jsonb(m) FROM project_members m WHERE project_id=$1 AND user_id=$2 FOR SHARE`, project, actor).Scan(&memberFacts); err != nil {
			return "", ErrForbidden
		}
	}
	var pf, mf any
	if len(projectFacts) > 0 {
		if pf, err = deliveryJSON(projectFacts); err != nil {
			return "", err
		}
	}
	if len(memberFacts) > 0 {
		if mf, err = deliveryJSON(memberFacts); err != nil {
			return "", err
		}
	}
	return deliveryDigest([]any{v, pf, mf}), nil
}

func deliveryCapabilitiesTx(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, run domain.TaskRun, kind string) ([]string, string, error) {
	caps := []string{"deliverable:text", "deliverable:file"}
	var facts any
	switch kind {
	case "human":
		if run.WorkerID != "user:"+task.AssigneeUserID {
			return nil, "", ErrForbidden
		}
		facts = []any{kind, run.WorkerID}
	case "device":
		if run.WorkerID != "user:"+task.AssigneeUserID {
			return nil, "", ErrForbidden
		}
		var raw []byte
		err := tx.QueryRow(ctx, `SELECT jsonb_build_object('capabilities',n.capabilities,'revision',d.revision,'owner',n.owner_user_id) FROM governance_desktop_nodes n JOIN governance_device_connections d ON d.realm=n.realm AND d.node_id=n.id WHERE n.realm=$1 AND n.id=$2 AND n.owner_user_id=$3 AND n.status<>'REVOKED' AND d.certificate_expires>now() AND d.connection_expires>now()`, task.Realm, run.AssignedNodeID, task.AssigneeUserID).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, "", ErrForbidden
		}
		if err != nil {
			return nil, "", err
		}
		if err = json.Unmarshal(raw, &facts); err != nil {
			return nil, "", err
		}
		caps = append(caps, "device:execution")
	case "agent":
		if !strings.HasPrefix(run.WorkerID, "agent:") {
			return nil, "", ErrForbidden
		}
		var p domain.AgentPreset
		err := scanAgentPreset(tx.QueryRow(ctx, agentPresetSelect+` WHERE realm=$1 AND id=$2 FOR SHARE`, task.Realm, strings.TrimPrefix(run.WorkerID, "agent:")), &p)
		if err != nil {
			return nil, "", err
		}
		if p.Status != "active" || p.OwnerUserID != task.AssigneeUserID || (p.ProjectID != "" && p.ProjectID != task.ProjectID) {
			return nil, "", ErrForbidden
		}
		for _, id := range p.ConnectorIDs {
			caps = append(caps, "connector:"+id)
		}
		for _, id := range p.KnowledgeSpaceIDs {
			caps = append(caps, "knowledge:"+id)
		}
		if p.SystemPromptRef != "" {
			caps = append(caps, "prompt:"+p.SystemPromptRef)
		}
		facts = p
	default:
		return nil, "", ErrBadRequest
	}
	sort.Strings(caps)
	return caps, deliveryDigest(facts), nil
}

func (s *Store) PrepareTrustedDelivery(ctx context.Context, realm, taskID, runID, actor string, req PrepareTrustedDeliveryRequest, runtime bool) (domain.TrustedDelivery, error) {
	var out domain.TrustedDelivery
	if len(req.SessionRef) > 160 || len(req.NodeID) > 160 || len(req.CommandID) > 200 {
		return out, ErrBadRequest
	}
	if req.SessionRef == "" || (req.Kind != "human" && req.Kind != "device" && !runtime) || (req.InputDigest != "" && !taskArtifactHash.MatchString(req.InputDigest)) {
		return out, ErrBadRequest
	}
	tx, err := s.beginOrganizationChange(ctx, realm)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	task, run, err := deliveryTaskRunTx(ctx, tx, realm, taskID, runID)
	if err != nil {
		return out, err
	}
	if !runtime && actor != task.AssigneeUserID {
		return out, ErrForbidden
	}
	if req.Kind == "human" {
		var delegatedDevice bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_device_commands WHERE realm=$1 AND run_id=$2 AND action='execute_task')`, realm, runID).Scan(&delegatedDevice); err != nil {
			return out, err
		}
		if delegatedDevice {
			return out, fmt.Errorf("%w: scheduled device execution requires its device contract", ErrConflict)
		}
	}
	if req.Kind == "device" {
		if req.CommandID == "" || req.ExecutionContext == nil || req.ExecutionContext.Engine == "" || len(req.ExecutionContext.Engine) > 160 || len(req.ExecutionContext.Model) > 160 || !taskArtifactHash.MatchString(req.ExecutionContext.ContextDigest) || len(req.ExecutionContext.Capabilities) == 0 || len(req.ExecutionContext.Capabilities) > 256 {
			return out, ErrBadRequest
		}
		for _, cap := range req.ExecutionContext.Capabilities {
			if len(cap) == 0 || len(cap) > 200 {
				return out, ErrBadRequest
			}
		}
		var node string
		err = tx.QueryRow(ctx, `SELECT q.node_id FROM governance_device_commands q
		  JOIN governance_device_connections d ON d.realm=q.realm AND d.node_id=q.node_id AND d.revision=q.revision
		  JOIN scheduler_tasks s ON s.realm=q.realm AND s.task_id=q.run_id AND s.attempt=q.attempt AND s.node_id=q.node_id
		  WHERE q.realm=$1 AND q.id=$2 AND q.run_id=$3 AND `+commandRunAttempt+`=to_jsonb($4::int)
		    AND q.session_ref=$5 AND q.action='execute_task' AND q.state='completed' AND s.worker_id=$6
		    AND d.connection_expires>now() AND d.certificate_expires>now()`, realm, req.CommandID, runID, run.Attempt, req.SessionRef, run.WorkerID).Scan(&node)
		if errors.Is(err, pgx.ErrNoRows) {
			return out, ErrForbidden
		}
		if err != nil {
			return out, err
		}
		if node != run.AssignedNodeID {
			return out, ErrForbidden
		}
		req.NodeID = node
	}

	if task.RequesterUserID == task.AssigneeUserID {
		return out, fmt.Errorf("%w: an independent responsible reviewer is required", ErrConflict)
	}
	if req.NodeID != run.AssignedNodeID || (run.SessionRef != "" && req.SessionRef != run.SessionRef) {
		return out, ErrConflict
	}
	auth, err := deliveryAuthorizationTx(ctx, tx, realm, taskID, task.AssigneeUserID)
	if err != nil {
		return out, err
	}
	caps, caprev, err := deliveryCapabilitiesTx(ctx, tx, task, run, req.Kind)
	if err != nil {
		return out, err
	}
	if req.Kind == "agent" && req.ExecutionContext != nil {
		var p domain.AgentPreset
		if err := scanAgentPreset(tx.QueryRow(ctx, agentPresetSelect+` WHERE realm=$1 AND id=$2 FOR SHARE`, realm, strings.TrimPrefix(run.WorkerID, "agent:")), &p); err != nil {
			return out, err
		}
		expected := []string{}
		for _, cap := range caps {
			if !strings.HasPrefix(cap, "deliverable:") {
				expected = append(expected, cap)
			}
		}
		if req.PresetRevision != p.Revision || req.ExecutionContext.Engine != p.Provider || req.ExecutionContext.Model != p.ModelRef || !taskArtifactHash.MatchString(req.ExecutionContext.ContextDigest) || deliveryDigest(req.ExecutionContext.Capabilities) != deliveryDigest(expected) {
			return out, fmt.Errorf("%w: executor context differs from the current Agent preset", ErrConflict)
		}
	}
	input := deliveryDigest([]any{task.Intent, task.IntentContract, task.ProjectID})
	if req.InputDigest != "" && req.InputDigest != input {
		return out, fmt.Errorf("%w: input digest differs", ErrConflict)
	}
	out, err = trustedDeliveryTx(ctx, tx, realm, runID)
	if err == nil {
		if out.Contract.Kind != req.Kind || out.Contract.SessionRef != req.SessionRef || out.Contract.NodeID != req.NodeID || out.Contract.AuthorizationRevision != auth || out.Contract.CapabilityRevision != caprev || out.Contract.InputDigest != input || deliveryDigest(out.Contract.ExecutionContext) != deliveryDigest(req.ExecutionContext) {
			return out, ErrConflict
		}
		return out, tx.Commit(ctx)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	if run.State != domain.DelegationRunning && run.State != domain.DelegationAssigned && run.State != domain.DelegationQueued {
		return out, ErrConflict
	}
	if !domain.DelegationStateActive(task.State) {
		return out, ErrConflict
	}
	var exists bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_task_results WHERE realm=$1 AND run_id=$2) OR EXISTS(SELECT 1 FROM governance_task_artifacts WHERE realm=$1 AND run_id=$2) OR EXISTS(SELECT 1 FROM governance_run_execution_snapshots WHERE realm=$1 AND run_id=$2)`, realm, runID).Scan(&exists); err != nil {
		return out, err
	}
	if exists {
		return out, fmt.Errorf("%w: delivery must be frozen before execution evidence", ErrConflict)
	}
	if req.Kind == "agent" {
		var live bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_worker_heartbeats h JOIN governance_agent_presets p ON p.realm=h.realm AND 'agent:'||p.id=h.worker_id AND p.revision=h.preset_revision WHERE h.realm=$1 AND h.worker_id=$2 AND h.node_id=$3 AND h.status='active' AND h.updated_at>now()-interval '30 seconds')`, realm, run.WorkerID, run.AssignedNodeID).Scan(&live); err != nil {
			return out, err
		}
		if !live {
			return out, ErrConflict
		}
	}
	out.Contract = domain.TrustedDeliveryContract{ExecutionContext: req.ExecutionContext, Version: 1, Realm: realm, TaskID: taskID, RunID: runID, Attempt: run.Attempt, Kind: req.Kind, ResponsibleUserID: task.AssigneeUserID, ReviewerUserID: task.RequesterUserID, WorkerID: run.WorkerID, NodeID: req.NodeID, SessionRef: req.SessionRef, InputDigest: input, AuthorizationRevision: auth, Capabilities: caps, CapabilityRevision: caprev, Intent: task.Intent, IntentContract: task.IntentContract}
	out.ContractDigest = deliveryDigest(out.Contract)
	raw, _ := json.Marshal(out.Contract)
	if _, err = tx.Exec(ctx, `INSERT INTO governance_trusted_deliveries(realm,task_id,run_id,contract,contract_digest) VALUES($1,$2,$3,$4,$5)`, realm, taskID, runID, raw, out.ContractDigest); err != nil {
		return out, err
	}
	if _, err = tx.Exec(ctx, `UPDATE governance_task_runs SET session_ref=$3 WHERE realm=$1 AND id=$2`, realm, runID, req.SessionRef); err != nil {
		return out, err
	}
	if err = insertTaskAudit(ctx, tx, taskID, "delivery_prepared", task.AssigneeUserID, raw); err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}

func validateDeliveryCurrentTx(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, run domain.TaskRun, d domain.TrustedDelivery) error {
	c := d.Contract
	if c.RunID != run.ID || c.Attempt != run.Attempt || c.WorkerID != run.WorkerID || c.NodeID != run.AssignedNodeID || c.SessionRef != run.SessionRef || c.ResponsibleUserID != task.AssigneeUserID || c.ReviewerUserID != task.RequesterUserID || c.InputDigest != deliveryDigest([]any{task.Intent, task.IntentContract, task.ProjectID}) {
		return fmt.Errorf("%w: delivery execution identity or input changed", ErrConflict)
	}
	auth, err := deliveryAuthorizationTx(ctx, tx, task.Realm, task.ID, c.ResponsibleUserID)
	if err != nil {
		return err
	}
	if auth != c.AuthorizationRevision {
		return fmt.Errorf("%w: delivery authorization changed", ErrConflict)
	}
	_, rev, err := deliveryCapabilitiesTx(ctx, tx, task, run, c.Kind)
	if err != nil {
		return err
	}
	if rev != c.CapabilityRevision {
		return fmt.Errorf("%w: delivery capabilities changed", ErrConflict)
	}
	return nil
}

// RecordDeliveryEffect is called by the authenticated effect mediator before
// invoking a tool and again with the immutable external receipt afterwards.
func (s *Store) RecordDeliveryEffect(ctx context.Context, realm, taskID, runID string, e domain.DeliveryEffect) error {
	if !validCollaborationID(e.ID, false) || !taskArtifactHash.MatchString(e.ContractDigest) || !taskArtifactHash.MatchString(e.RequestDigest) || (e.State != "pending" && e.State != "completed" && e.State != "failed") || len(e.ExternalID) > 2000 {
		return ErrBadRequest
	}
	if e.State == "pending" && (e.ReceiptDigest != "" || e.ExternalID != "") {
		return ErrBadRequest
	}
	if e.State != "pending" && (!taskArtifactHash.MatchString(e.ReceiptDigest) || e.ExternalID == "") {
		return ErrBadRequest
	}
	tx, err := s.beginOrganizationChange(ctx, realm)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	task, run, err := deliveryTaskRunTx(ctx, tx, realm, taskID, runID)
	if err != nil {
		return err
	}
	d, err := trustedDeliveryTx(ctx, tx, realm, runID)
	if err != nil {
		return err
	}
	if d.Contract.Kind == "human" || d.ContractDigest != e.ContractDigest {
		return ErrForbidden
	}
	if err = validateDeliveryCurrentTx(ctx, tx, task, run, d); err != nil {
		return err
	}
	allowed := false
	for _, c := range d.Contract.Capabilities {
		if c == e.Capability {
			allowed = true
		}
	}
	if !allowed || strings.HasPrefix(e.Capability, "deliverable:") {
		return ErrForbidden
	}
	var raw []byte
	err = tx.QueryRow(ctx, `SELECT payload FROM governance_delivery_effects WHERE realm=$1 AND run_id=$2 AND effect_id=$3`, realm, runID, e.ID).Scan(&raw)
	var prior domain.DeliveryEffect
	if err == nil {
		if err = json.Unmarshal(raw, &prior); err != nil {
			return err
		}
		if prior == e {
			return tx.Commit(ctx)
		}
		if prior.State != "pending" || e.State == "pending" || prior.Capability != e.Capability || prior.RequestDigest != e.RequestDigest || prior.ContractDigest != e.ContractDigest {
			return ErrConflict
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return err
	} else if e.State != "pending" {
		return fmt.Errorf("%w: effect must be registered before invocation", ErrConflict)
	}
	if d.Manifest != nil || run.State != domain.DelegationRunning {
		return ErrConflict
	}
	raw, _ = json.Marshal(e)
	if _, err = tx.Exec(ctx, `INSERT INTO governance_delivery_effects(realm,run_id,effect_id,payload) VALUES($1,$2,$3,$4) ON CONFLICT(run_id,effect_id) DO UPDATE SET payload=EXCLUDED.payload`, realm, runID, e.ID, raw); err != nil {
		return err
	}
	if err = insertTaskAudit(ctx, tx, taskID, "delivery_effect_"+e.State, "runtime", raw); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func deliveryArtifactsTx(ctx context.Context, tx pgx.Tx, realm, taskID, runID string) ([]domain.TaskArtifact, error) {
	rows, err := tx.Query(ctx, taskArtifactSelect+` WHERE realm=$1 AND task_id=$2 AND run_id=$3 AND revoked_at IS NULL ORDER BY id`, realm, taskID, runID)
	if err != nil {
		return nil, err
	}
	artifacts := []domain.TaskArtifact{}
	for rows.Next() {
		var a domain.TaskArtifact
		if err = scanTaskArtifact(rows, &a); err != nil {
			rows.Close()
			return nil, err
		}
		artifacts = append(artifacts, a)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	for _, a := range artifacts {
		id, digest, ok := managedcontent.Parse(realm, a.StorageKey)
		if !ok || digest != a.SHA256 || a.Status != "ready" {
			return nil, fmt.Errorf("%w: delivery requires complete managed artifacts", ErrConflict)
		}
		var ready bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM managed_content_objects o JOIN managed_content_references r ON r.realm=o.realm AND r.object_id=o.object_id WHERE o.realm=$1 AND o.object_id=$2::uuid AND o.state='ready' AND o.sha256=$3 AND o.byte_size=$4 AND o.object_key=$5 AND r.kind='task-artifact' AND r.reference_id=$6 AND r.released_at IS NULL)`, realm, id, a.SHA256, a.SizeBytes, a.StorageKey, a.ID).Scan(&ready); err != nil {
			return nil, err
		}
		if !ready {
			return nil, fmt.Errorf("%w: artifact bytes are not pinned", ErrConflict)
		}
	}
	return artifacts, nil
}

func deliveryEffectsTx(ctx context.Context, tx pgx.Tx, realm, runID string, allowPending ...bool) ([]domain.DeliveryEffect, error) {
	rows, err := tx.Query(ctx, `SELECT payload FROM governance_delivery_effects WHERE realm=$1 AND run_id=$2 ORDER BY effect_id`, realm, runID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	effects := []domain.DeliveryEffect{}
	for rows.Next() {
		var raw []byte
		var e domain.DeliveryEffect
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(raw, &e); err != nil {
			return nil, err
		}
		if e.State != "completed" && e.State != "failed" && !(len(allowPending) > 0 && allowPending[0] && e.State == "pending") {
			return nil, fmt.Errorf("%w: pending external effects cannot be certified", ErrConflict)
		}
		effects = append(effects, e)
	}
	return effects, rows.Err()
}

func buildDeliveryOutput(r domain.TaskResult) (domain.RunOutputManifest, error) {
	if len(r.Output) > 0 && r.Output[0] == '{' {
		var obj map[string]json.RawMessage
		if json.Unmarshal(r.Output, &obj) == nil && obj["trusted_delivery"] != nil {
			canonical, err := deliveryJSON(r.Output)
			if err != nil {
				return domain.RunOutputManifest{}, ErrBadRequest
			}
			raw, _ := json.Marshal(canonical)
			r.Output, _ = json.Marshal([]map[string]string{{"type": "text", "text": string(raw)}})
		}
	}
	if len(r.RepositoryFiles) > 0 || len(r.ReviewFileReceipts) > 0 {
		return domain.RunOutputManifest{}, ErrBadRequest
	}
	var m domain.RunOutputManifest
	var err error
	if len(r.Files) > 0 {
		m, _, err = domain.BuildRunTextFilesManifest(r)
	} else {
		m, _, err = domain.BuildRunOutputManifest(r)
	}
	if err != nil {
		return m, fmt.Errorf("%w: %v", ErrBadRequest, err)
	}
	return m, nil
}

func (s *Store) SubmitTrustedDelivery(ctx context.Context, realm, taskID, runID, actor string, req SubmitTrustedDeliveryRequest, runtime bool) (domain.TrustedDelivery, error) {
	var out domain.TrustedDelivery
	if runtime && (req.Result.State == domain.DelegationFailed || req.Result.State == domain.DelegationCancelled) {
		return s.recordInterruptedDelivery(ctx, realm, taskID, runID, actor, req)
	}
	if !taskArtifactHash.MatchString(req.ContractDigest) || req.Result.TaskID != taskID || req.Result.RunID != runID || req.Result.State != domain.DelegationCompleted {
		return out, ErrBadRequest
	}
	if err := req.Result.Validate(); err != nil {
		return out, ErrBadRequest
	}
	tx, err := s.beginOrganizationChange(ctx, realm)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	out, err = submitTrustedDeliveryTx(ctx, tx, realm, taskID, runID, actor, req, runtime)
	if err != nil {
		return out, err
	}
	return out, tx.Commit(ctx)
}
func submitTrustedDeliveryTx(ctx context.Context, tx pgx.Tx, realm, taskID, runID, actor string, req SubmitTrustedDeliveryRequest, runtime bool) (domain.TrustedDelivery, error) {
	var out domain.TrustedDelivery
	if req.EffectsState != "" && req.EffectsState != "complete" && req.EffectsState != "unobserved" {
		return out, ErrBadRequest
	}
	task, run, err := deliveryTaskRunTx(ctx, tx, realm, taskID, runID)
	if err != nil {
		return out, err
	}
	out, err = trustedDeliveryTx(ctx, tx, realm, runID)
	if err != nil {
		return out, err
	}
	if out.ContractDigest != req.ContractDigest {
		return out, ErrConflict
	}
	if (!runtime && (out.Contract.Kind != "human" || actor != out.Contract.ResponsibleUserID)) || (out.Contract.Kind != "human" && !req.EffectsComplete && req.EffectsState != "unobserved") {
		return out, ErrForbidden
	}
	if req.Result.NodeID != out.Contract.NodeID || req.Result.SessionRef != out.Contract.SessionRef {
		return out, ErrConflict
	}
	if err = validateDeliveryCurrentTx(ctx, tx, task, run, out); err != nil {
		return out, err
	}
	output, err := buildDeliveryOutput(req.Result)
	if err != nil {
		return out, err
	}
	artifacts, err := deliveryArtifactsTx(ctx, tx, realm, taskID, runID)
	if err != nil {
		return out, err
	}
	effects, err := deliveryEffectsTx(ctx, tx, realm, runID)
	if err != nil {
		return out, err
	}
	effectsState := "complete"
	if req.EffectsState == "unobserved" {
		effectsState = "unobserved"
	}
	m := domain.TrustedDeliveryManifest{EffectsState: effectsState, Version: 1, ContractDigest: out.ContractDigest, Output: output, Artifacts: artifacts, Effects: effects}
	digest := deliveryDigest(m)
	if out.Manifest != nil {
		if out.ManifestDigest != digest {
			return out, ErrConflict
		}
		if err = verifyDeliveryEvidenceTx(ctx, tx, realm, out); err != nil {
			return out, err
		}
		return out, nil
	}
	if !domain.DelegationStateActive(task.State) || !domain.DelegationStateActive(run.State) {
		return out, ErrConflict
	}
	raw, _ := json.Marshal(m)
	if _, err = tx.Exec(ctx, `UPDATE governance_trusted_deliveries SET manifest=$3,manifest_digest=$4 WHERE realm=$1 AND run_id=$2`, realm, runID, raw, digest); err != nil {
		return out, err
	}
	if err = persistRunFileBlobsTx(ctx, tx, realm, req.Result, output); err != nil {
		return out, err
	}
	outputRaw, _ := json.Marshal(output)
	if _, err = tx.Exec(ctx, `INSERT INTO governance_run_output_manifests(realm,task_id,run_id,manifest,digest) VALUES($1,$2,$3,$4,$5)`, realm, taskID, runID, outputRaw, deliveryDigest(output)); err != nil {
		return out, err
	}
	if actor == "" {
		actor = "runtime"
	}
	if err = recordTaskResultTx(ctx, tx, realm, &req.Result, actor, true); err != nil {
		return out, err
	}
	if err = insertTaskAudit(ctx, tx, taskID, "delivery_submitted", actor, raw); err != nil {
		return out, err
	}
	out.Manifest = &m
	out.ManifestDigest = digest
	return out, nil
}

func verifyDeliveryEvidenceTx(ctx context.Context, tx pgx.Tx, realm string, d domain.TrustedDelivery) error {
	if d.Manifest == nil || d.Manifest.Version != 1 || d.Manifest.ContractDigest != d.ContractDigest || deliveryDigest(d.Manifest) != d.ManifestDigest {
		return fmt.Errorf("%w: delivery manifest integrity mismatch", ErrConflict)
	}
	artifacts, err := deliveryArtifactsTx(ctx, tx, realm, d.Contract.TaskID, d.Contract.RunID)
	if err != nil {
		return err
	}
	if deliveryDigest(artifacts) != deliveryDigest(d.Manifest.Artifacts) {
		return fmt.Errorf("%w: delivery artifacts changed", ErrConflict)
	}
	effects, err := deliveryEffectsTx(ctx, tx, realm, d.Contract.RunID)
	if err != nil {
		return err
	}
	if deliveryDigest(effects) != deliveryDigest(d.Manifest.Effects) {
		return fmt.Errorf("%w: delivery effect receipts changed", ErrConflict)
	}
	if err = verifyRunBlobSetTx(ctx, tx, realm, d.Contract.RunID, d.Manifest.Output); err != nil {
		return err
	}
	var raw []byte
	if err = tx.QueryRow(ctx, `SELECT payload FROM governance_task_results WHERE realm=$1 AND task_id=$2 AND run_id=$3`, realm, d.Contract.TaskID, d.Contract.RunID).Scan(&raw); err != nil {
		return err
	}
	var result domain.TaskResult
	if err = json.Unmarshal(raw, &result); err != nil {
		return err
	}
	output, err := buildDeliveryOutput(result)
	if err != nil {
		return err
	}
	if result.State != domain.DelegationCompleted || result.NodeID != d.Contract.NodeID || result.SessionRef != d.Contract.SessionRef || deliveryDigest(output) != deliveryDigest(d.Manifest.Output) {
		return fmt.Errorf("%w: delivery output changed", ErrConflict)
	}
	return nil
}

func (s *Store) ReviewTrustedDelivery(ctx context.Context, realm, taskID, runID, actor string, req domain.TrustedDeliveryReview) (domain.TrustedDelivery, error) {
	var out domain.TrustedDelivery
	if !taskArtifactHash.MatchString(req.ContractDigest) || !taskArtifactHash.MatchString(req.ManifestDigest) || (req.Verdict != "approve" && req.Verdict != "reject") {
		return out, ErrBadRequest
	}
	tx, err := s.beginOrganizationChange(ctx, realm)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	task, run, err := deliveryTaskRunTx(ctx, tx, realm, taskID, runID)
	if err != nil {
		return out, err
	}
	out, err = trustedDeliveryTx(ctx, tx, realm, runID)
	if err != nil {
		return out, err
	}
	if actor != out.Contract.ReviewerUserID || actor == out.Contract.ResponsibleUserID {
		return out, ErrForbidden
	}
	if out.ContractDigest != req.ContractDigest || out.ManifestDigest != req.ManifestDigest || run.State != domain.DelegationCompleted {
		return out, ErrConflict
	}
	if err = validateDeliveryCurrentTx(ctx, tx, task, run, out); err != nil {
		return out, err
	}
	if err = verifyDeliveryEvidenceTx(ctx, tx, realm, out); err != nil {
		return out, err
	}
	if req.Verdict == "approve" && out.Manifest.EffectsState != "complete" {
		if req.ResolutionDigest != out.ResolutionDigest || req.ResolutionDigest == "" {
			return out, ErrConflict
		}
		if err = verifyDeliveryResolutionTx(ctx, tx, realm, out); err != nil {
			return out, err
		}
	}
	for _, a := range out.Manifest.Artifacts {
		if a.CreatedBy == actor {
			return out, fmt.Errorf("%w: contributor cannot approve their own artifact", ErrForbidden)
		}
	}
	auth, err := deliveryAuthorizationTx(ctx, tx, realm, taskID, actor)
	if err != nil {
		return out, err
	}
	if out.Review != nil {
		if out.Review.ContractDigest != req.ContractDigest || out.Review.ManifestDigest != req.ManifestDigest || out.Review.Verdict != req.Verdict || out.Review.ReviewerUserID != actor || out.Review.AuthorizationRevision != auth || out.Review.ResolutionDigest != req.ResolutionDigest {
			return out, ErrConflict
		}
		return out, tx.Commit(ctx)
	}
	if task.BusinessState == domain.BusinessDone || task.BusinessState == domain.BusinessRejected || task.BusinessState == domain.BusinessArchived {
		return out, ErrConflict
	}
	req.ReviewerUserID = actor
	req.AuthorizationRevision = auth
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&req.CreatedAt); err != nil {
		return out, err
	}
	raw, _ := json.Marshal(req)
	if _, err = tx.Exec(ctx, `UPDATE governance_trusted_deliveries SET review=$3 WHERE realm=$1 AND run_id=$2`, realm, runID, raw); err != nil {
		return out, err
	}
	if err = insertTaskAudit(ctx, tx, taskID, "delivery_reviewed", actor, raw); err != nil {
		return out, err
	}
	out.Review = &req
	return out, tx.Commit(ctx)
}

func requireTrustedDeliveryReviewTx(ctx context.Context, tx pgx.Tx, realm, taskID, runID string) (map[string]any, error) {
	d, err := trustedDeliveryTx(ctx, tx, realm, runID)
	if err != nil {
		return nil, err
	}
	var task domain.DelegatedTask
	var run domain.TaskRun
	if err = scanDelegatedTask(tx.QueryRow(ctx, delegationSelect+` WHERE t.realm=$1 AND t.id=$2`, realm, taskID), &task); err != nil {
		return nil, err
	}
	if err = scanTaskRun(tx.QueryRow(ctx, taskRunSelect+` WHERE realm=$1 AND id=$2`, realm, runID), &run); err != nil {
		return nil, err
	}
	if err = validateDeliveryCurrentTx(ctx, tx, task, run, d); err != nil {
		return nil, err
	}
	if err = verifyDeliveryEvidenceTx(ctx, tx, realm, d); err != nil {
		return nil, err
	}
	r := d.Review
	if r == nil || r.Verdict != "approve" || r.ContractDigest != d.ContractDigest || r.ManifestDigest != d.ManifestDigest || r.ReviewerUserID != d.Contract.ReviewerUserID || r.ReviewerUserID == d.Contract.ResponsibleUserID {
		return nil, fmt.Errorf("%w: independent exact-version delivery approval required", ErrConflict)
	}
	if d.Manifest.EffectsState != "complete" {
		if r.ResolutionDigest == "" || r.ResolutionDigest != d.ResolutionDigest {
			return nil, ErrConflict
		}
		if err = verifyDeliveryResolutionTx(ctx, tx, realm, d); err != nil {
			return nil, err
		}
	}
	for _, a := range d.Manifest.Artifacts {
		if a.CreatedBy == r.ReviewerUserID {
			return nil, ErrForbidden
		}
	}
	auth, err := deliveryAuthorizationTx(ctx, tx, realm, taskID, r.ReviewerUserID)
	if err != nil {
		return nil, err
	}
	if auth != r.AuthorizationRevision {
		return nil, fmt.Errorf("%w: reviewer authorization changed", ErrConflict)
	}
	return map[string]any{"verified": true, "scope": "trusted-delivery-v1", "producer_run_id": runID, "contract_digest": d.ContractDigest, "manifest_digest": d.ManifestDigest, "reviewer_user_id": r.ReviewerUserID, "resolution_digest": d.ResolutionDigest, "effects_state": d.Manifest.EffectsState}, nil
}

func trustedDeliveryHistoryTx(ctx context.Context, tx pgx.Tx, realm, taskID string) ([]string, error) {
	rows, err := tx.Query(ctx, `SELECT run_id FROM governance_trusted_deliveries WHERE realm=$1 AND task_id=$2 ORDER BY run_id`, realm, taskID)
	if err != nil {
		return nil, err
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return nil, err
	}
	for _, id := range ids {
		d, loadErr := trustedDeliveryTx(ctx, tx, realm, id)
		if loadErr != nil {
			return nil, loadErr
		}
		if d.Interruption != nil {
			var task domain.DelegatedTask
			if err = scanDelegatedTask(tx.QueryRow(ctx, delegationSelect+` WHERE t.realm=$1 AND t.id=$2`, realm, taskID), &task); err != nil {
				return nil, err
			}
			if err = requireNoEffectRestartTx(ctx, tx, task, d); err != nil {
				return nil, err
			}
			continue
		}
		if _, err = requireTrustedDeliveryReviewTx(ctx, tx, realm, taskID, id); err != nil {
			return nil, err
		}
	}
	return ids, nil
}

// Memory publication revalidates all trusted history and the current output,
// including when recovery switched the current run to a closed profile.
func requireCurrentTrustedMemorySourceTx(ctx context.Context, tx pgx.Tx, realm, taskID string) error {
	var trusted bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_trusted_deliveries WHERE realm=$1 AND task_id=$2)`, realm, taskID).Scan(&trusted); err != nil {
		return err
	}
	if !trusted {
		return nil
	}
	// memorySourceTx already checked the current completed source
	// under the task lock. Use the same complete-history gate as task acceptance.
	_, err := requireRunReviewTx(ctx, tx, realm, taskID)
	return err
}

// Aggregation must not inherit an old DONE stamp whose child evidence or
// reviewer authority has since changed.
func requireCurrentChildDeliveriesTx(ctx context.Context, tx pgx.Tx, realm, parentID string) error {
	rows, err := tx.Query(ctx, `WITH RECURSIVE children AS (SELECT id,ARRAY[id,$2] visited FROM governance_delegation_tasks WHERE realm=$1 AND intent_contract->>'parent_task_id'=$2 UNION ALL SELECT t.id,c.visited||t.id FROM governance_delegation_tasks t JOIN children c ON t.intent_contract->>'parent_task_id'=c.id WHERE t.realm=$1 AND NOT t.id=ANY(c.visited)) SELECT t.id FROM children c JOIN governance_delegation_tasks t ON t.realm=$1 AND t.id=c.id WHERE EXISTS(SELECT 1 FROM governance_trusted_deliveries d WHERE d.realm=t.realm AND d.task_id=t.id) ORDER BY t.id`, realm, parentID)
	if err != nil {
		return err
	}
	all := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		all = append(all, id)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for _, taskID := range all {
		var id string
		if err = tx.QueryRow(ctx, `SELECT id FROM governance_delegation_tasks WHERE realm=$1 AND id=$2 FOR SHARE SKIP LOCKED`, realm, taskID).Scan(&id); errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("%w: child delivery is changing", ErrConflict)
		} else if err != nil {
			return err
		}
		if _, err = requireRunReviewTx(ctx, tx, realm, taskID); err != nil {
			return err
		}
	}
	return nil
}
