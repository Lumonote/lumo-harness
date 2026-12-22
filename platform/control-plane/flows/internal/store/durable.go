package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/flows/internal/domain"
)

// The historical table name is retained to migrate existing manual receipts in
// place. Every source now shares this ledger; no successful row is replayed.
const durableDDL = `
ALTER TABLE flow_runs ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1;
ALTER TABLE flow_runs ADD COLUMN IF NOT EXISTS execution_user_id TEXT NOT NULL DEFAULT '';
-- Keep the default at zero: historical rows and old binaries cannot assert
-- that absent node receipts prove no dispatch. New creators opt in explicitly.
ALTER TABLE flow_runs ADD COLUMN IF NOT EXISTS ledger_version INT NOT NULL DEFAULT 0 CHECK (ledger_version >= 0);
ALTER TABLE flow_runs DROP CONSTRAINT IF EXISTS flow_runs_status_check;
ALTER TABLE flow_runs ADD CONSTRAINT flow_runs_status_check CHECK(status IN ('running','waiting','succeeded','failed'));
ALTER TABLE flow_manual_node_attempts DROP CONSTRAINT IF EXISTS flow_manual_node_attempts_attempt_check;
ALTER TABLE flow_manual_node_attempts ADD CONSTRAINT flow_manual_node_attempts_attempt_check CHECK(attempt BETWEEN 1 AND 5);
ALTER TABLE flow_manual_node_attempts DROP CONSTRAINT IF EXISTS flow_manual_node_attempts_status_check;
ALTER TABLE flow_manual_node_attempts ADD CONSTRAINT flow_manual_node_attempts_status_check CHECK(status IN ('ready','running','waiting','succeeded','skipped','failed','unknown'));
ALTER TABLE flow_manual_node_attempts ADD COLUMN IF NOT EXISTS generation BIGINT NOT NULL DEFAULT 1;
ALTER TABLE flow_manual_node_attempts ADD COLUMN IF NOT EXISTS decision JSONB;
CREATE TABLE IF NOT EXISTS flow_run_decisions (
 run_id BIGINT NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,node_id TEXT NOT NULL,attempt INT NOT NULL,
 actor TEXT NOT NULL,decision TEXT NOT NULL,value JSONB,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(run_id,node_id,attempt)
);
CREATE TABLE IF NOT EXISTS flow_approval_renewals (
 run_id BIGINT NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,node_id TEXT NOT NULL,attempt INT NOT NULL,
 approval_id TEXT NOT NULL,actor TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 PRIMARY KEY(run_id,node_id,attempt,approval_id)
);
UPDATE flow_runs r SET execution_user_id=m.user_id FROM flow_manual_requests m WHERE m.trigger_id=r.trigger_id AND r.execution_user_id='';
UPDATE flow_runs r SET execution_user_id=f.author FROM flows f WHERE f.id=r.flow_id AND r.execution_user_id='';
`

var ErrResumeConflict = errors.New("run cannot resume; check node receipts and current authority")
var ErrUnsupportedRunLedger = fmt.Errorf("%w: run has no supported durable execution protocol; inspect historical effects before creating a new reviewed run", ErrResumeConflict)

const durableLedgerVersion = 1

type RunExecution struct {
	ManualRun
	Manual     bool            `json:"manual"`
	FlowID     string          `json:"flowId"`
	Executor   string          `json:"executor"`
	Input      json.RawMessage `json:"-"`
	Definition json.RawMessage `json:"-"`
	BotScope   json.RawMessage `json:"-"`
}

func lockRun(ctx context.Context, tx pgx.Tx, id, generation int64) error {
	var found int64
	err := tx.QueryRow(ctx, `SELECT id FROM flow_runs WHERE id=$1 AND generation=$2 AND status='running' AND ledger_version=$4
 AND claimed_at>(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint-$3 FOR UPDATE`, id, generation, RunExpiry.Milliseconds(), durableLedgerVersion).Scan(&found)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrRunFinalized
	}
	return err
}
func (s *Store) StartNode(ctx context.Context, runID, generation int64, nodeID, operator string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = lockRun(ctx, tx, runID, generation); err != nil {
		return err
	}
	var attempt int
	var status string
	err = tx.QueryRow(ctx, `SELECT attempt,status FROM flow_manual_node_attempts WHERE run_id=$1 AND node_id=$2 ORDER BY attempt DESC LIMIT 1`, runID, nodeID).Scan(&attempt, &status)
	if err == nil {
		if status != "ready" {
			return ErrRunFinalized
		}
		_, err = tx.Exec(ctx, `UPDATE flow_manual_node_attempts SET status='running',generation=$3,started_at=clock_timestamp() WHERE run_id=$1 AND node_id=$2 AND attempt=$4`, runID, nodeID, generation, attempt)
	} else if errors.Is(err, pgx.ErrNoRows) {
		_, err = tx.Exec(ctx, `INSERT INTO flow_manual_node_attempts(run_id,node_id,operator,status,generation) VALUES($1,$2,$3,'running',$4)`, runID, nodeID, operator, generation)
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
func (s *Store) FinishNode(ctx context.Context, runID, generation int64, nodeID, status string, output json.RawMessage, nodeErr error) error {
	if status != "succeeded" && status != "failed" && status != "unknown" && status != "waiting" && status != "skipped" {
		return fmt.Errorf("invalid node status")
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = lockRun(ctx, tx, runID, generation); err != nil {
		return err
	}
	var message *string
	if nodeErr != nil {
		v := nodeErr.Error()
		message = &v
	}
	tag, err := tx.Exec(ctx, `UPDATE flow_manual_node_attempts SET status=$4,output=$5,error=$6,finished_at=CASE WHEN $4='waiting' THEN NULL ELSE clock_timestamp() END WHERE run_id=$1 AND node_id=$2 AND generation=$3 AND status='running'`, runID, nodeID, generation, status, output, message)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrRunFinalized
	}
	if status != "succeeded" {
		if _, err = tx.Exec(ctx, `DELETE FROM flow_answer_waits WHERE run_id=$1 AND generation=$2 AND node_id=$3`, runID, generation, nodeID); err != nil {
			return err
		}
	}
	if status == "succeeded" {
		if err = recordNodeOutput(ctx, tx, runID, nodeID, output); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
func recordNodeOutput(ctx context.Context, tx pgx.Tx, id int64, node string, output json.RawMessage) error {
	_, err := tx.Exec(ctx, `UPDATE flow_runs SET output=jsonb_build_object('outputs',COALESCE(output->'outputs','{}'::jsonb)||jsonb_build_object($2::text,$3::jsonb),'order',COALESCE(output->'order','[]'::jsonb)||jsonb_build_array($2::text)) WHERE id=$1`, id, node, output)
	return err
}
func (s *Store) FinishRun(ctx context.Context, id, generation int64, status string, runErr error) (ManualRun, error) {
	if status != "succeeded" && status != "failed" && status != "waiting" {
		return ManualRun{}, fmt.Errorf("invalid run status")
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ManualRun{}, err
	}
	defer tx.Rollback(ctx)
	if err = lockRun(ctx, tx, id, generation); err != nil {
		return ManualRun{}, err
	}
	var message *string
	if runErr != nil {
		v := runErr.Error()
		message = &v
	}
	tag, err := tx.Exec(ctx, `UPDATE flow_manual_node_attempts SET status='unknown',finished_at=clock_timestamp(),error='node outcome was not durably confirmed; inspect effects before recovery' WHERE run_id=$1 AND status='running'`, id)
	if err != nil {
		return ManualRun{}, err
	}
	if tag.RowsAffected() > 0 {
		status = "failed"
		v := "node outcome was not durably confirmed; inspect effects before recovery"
		message = &v
	}
	_, err = tx.Exec(ctx, `UPDATE flow_runs SET status=$3,error=$4,finished_at=CASE WHEN $3='waiting' THEN NULL ELSE clock_timestamp() END WHERE id=$1 AND generation=$2`, id, generation, status, message)
	if err != nil {
		return ManualRun{}, err
	}
	run, err := scanManualRun(tx.QueryRow(ctx, `SELECT `+manualRunColumns+` FROM flow_runs r WHERE r.id=$1`, id))
	if err != nil {
		return run, err
	}
	return run, tx.Commit(ctx)
}
func (s *Store) RunExecution(ctx context.Context, realm, flow string, id int64) (RunExecution, error) {
	var out RunExecution
	if err := s.expireManualRuns(ctx, flow); err != nil {
		return out, err
	}
	run, err := scanManualRun(s.pool.QueryRow(ctx, `SELECT `+manualRunColumns+` FROM flow_runs r JOIN flows f ON f.id=r.flow_id WHERE f.realm=$1 AND f.id=$2 AND r.id=$3`, realm, flow, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	out.ManualRun = run
	out.FlowID = flow
	err = s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM flow_manual_requests m WHERE m.trigger_id=r.trigger_id),r.execution_user_id,o.payload,v.definition,o.bot_scope FROM flow_runs r JOIN flow_trigger_outbox o ON o.id=r.trigger_id JOIN flow_versions v ON v.flow_id=r.flow_id AND v.version=r.flow_version WHERE r.id=$1`, id).Scan(&out.Manual, &out.Executor, &out.Input, &out.Definition, &out.BotScope)
	return out, err
}
func (s *Store) TriggerRun(ctx context.Context, triggerID uint64, automation string) (ManualRun, error) {
	return scanManualRun(s.pool.QueryRow(ctx, `SELECT `+manualRunColumns+` FROM flow_runs r WHERE trigger_id=$1 AND automation_id=$2`, triggerID, automation))
}
func (s *Store) NodeSnapshot(ctx context.Context, id, generation int64) ([]ManualNodeAttempt, error) {
	var actual int64
	var status string
	var ledgerVersion int
	if err := s.pool.QueryRow(ctx, `SELECT generation,status,ledger_version FROM flow_runs WHERE id=$1`, id).Scan(&actual, &status, &ledgerVersion); err != nil {
		return nil, err
	}
	if ledgerVersion != durableLedgerVersion {
		return nil, ErrUnsupportedRunLedger
	}
	if actual != generation || status != "running" {
		return nil, ErrRunFinalized
	}
	run, err := scanManualRun(s.pool.QueryRow(ctx, `SELECT `+manualRunColumns+` FROM flow_runs r WHERE id=$1`, id))
	return run.Nodes, err
}
func (s *Store) ResumeRun(ctx context.Context, realm, user, flow string, id int64) (RunExecution, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return RunExecution{}, err
	}
	defer tx.Rollback(ctx)
	var status string
	var generation int64
	var ledgerVersion int
	err = tx.QueryRow(ctx, `SELECT r.status,r.generation,r.ledger_version FROM flow_runs r JOIN flows f ON f.id=r.flow_id JOIN projects p ON p.id=f.project_id AND p.realm=f.realm JOIN project_members m ON m.project_id=p.id AND m.user_id=$2 AND m.role IN ('owner','editor') WHERE f.realm=$1 AND f.id=$3 AND r.id=$4 AND r.execution_user_id=$2 AND f.status IN ('published','targeted') AND p.status='active' FOR UPDATE OF r FOR SHARE OF f,p,m`, realm, user, flow, id).Scan(&status, &generation, &ledgerVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return RunExecution{}, ErrManagementForbidden
	}
	if err != nil {
		return RunExecution{}, err
	}
	if ledgerVersion != durableLedgerVersion {
		return RunExecution{}, ErrUnsupportedRunLedger
	}
	if status != "waiting" && status != "failed" {
		return RunExecution{}, ErrResumeConflict
	}
	var blocked bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM (SELECT DISTINCT ON(node_id) status,operator,output FROM flow_manual_node_attempts WHERE run_id=$1 ORDER BY node_id,attempt DESC) latest WHERE status NOT IN ('succeeded','skipped','ready') AND NOT(status='waiting' AND operator IN ('connector.invoke','tool.invoke','connector.compensate') AND (COALESCE(output->'approval'->>'id','')<>'' OR (operator='connector.compensate' AND COALESCE(output->'recovery'->>'reason','')='compensation_investigation_required'))))`, id).Scan(&blocked)
	if err != nil {
		return RunExecution{}, err
	}
	if blocked {
		return RunExecution{}, ErrResumeConflict
	}
	_, err = tx.Exec(ctx, `UPDATE flow_manual_node_attempts SET status='ready' WHERE run_id=$1 AND status='waiting' AND operator IN ('connector.invoke','tool.invoke','connector.compensate')`, id)
	if err != nil {
		return RunExecution{}, err
	}
	_, err = tx.Exec(ctx, `UPDATE flow_runs SET status='running',generation=generation+1,claimed_at=(extract(epoch FROM clock_timestamp())*1000)::bigint,finished_at=NULL,error=NULL WHERE id=$1`, id)
	if err != nil {
		return RunExecution{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return RunExecution{}, err
	}
	return s.RunExecution(ctx, realm, flow, id)
}
func (s *Store) DecideNode(ctx context.Context, realm, user, flow string, id int64, node domain.FlowNode, attempt int, decision string, value json.RawMessage) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var executor, status string
	var ledgerVersion int
	err = tx.QueryRow(ctx, `SELECT r.execution_user_id,r.status,r.ledger_version FROM flow_runs r JOIN flows f ON f.id=r.flow_id JOIN projects p ON p.id=f.project_id AND p.realm=f.realm JOIN project_members m ON m.project_id=p.id AND m.user_id=$2 AND m.role IN ('owner','editor') WHERE f.realm=$1 AND f.id=$3 AND r.id=$4 AND f.status IN ('published','targeted') AND p.status='active' FOR UPDATE OF r FOR SHARE OF f,p,m`, realm, user, flow, id).Scan(&executor, &status, &ledgerVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrManagementForbidden
	}
	if err != nil {
		return err
	}
	if executor == user {
		return ErrManagementForbidden
	}
	if ledgerVersion != durableLedgerVersion {
		return ErrUnsupportedRunLedger
	}
	if status != "waiting" && status != "failed" {
		return ErrResumeConflict
	}
	allowed := false
	users, _ := node.Config["approverUsers"].([]any)
	for _, u := range users {
		if u == user {
			allowed = true
		}
	}
	if !allowed {
		return ErrManagementForbidden
	}
	var current string
	var original json.RawMessage
	err = tx.QueryRow(ctx, `SELECT status,output FROM flow_manual_node_attempts WHERE run_id=$1 AND node_id=$2 AND attempt=$3`, id, node.ID, attempt).Scan(&current, &original)
	if err != nil {
		return ErrResumeConflict
	}
	if current != "waiting" {
		return ErrResumeConflict
	}
	if node.Operator == "human.approval" {
		if decision != "approve" && decision != "reject" {
			return ErrResumeConflict
		}
		value = original
	} else if node.Operator != "human.input" || decision != "complete" || !json.Valid(value) {
		return ErrResumeConflict
	}
	receipt, _ := json.Marshal(map[string]any{"actor": user, "decision": decision})
	outcome := "succeeded"
	if decision == "reject" {
		outcome = "failed"
	}
	_, err = tx.Exec(ctx, `INSERT INTO flow_run_decisions(run_id,node_id,attempt,actor,decision,value) VALUES($1,$2,$3,$4,$5,$6)`, id, node.ID, attempt, user, decision, value)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE flow_manual_node_attempts SET status=$4,output=$5,decision=$6,finished_at=clock_timestamp(),error=NULL WHERE run_id=$1 AND node_id=$2 AND attempt=$3`, id, node.ID, attempt, outcome, value, receipt)
	if err != nil {
		return err
	}
	if outcome == "succeeded" {
		if err = recordNodeOutput(ctx, tx, id, node.ID, value); err != nil {
			return err
		}
	} else {
		_, err = tx.Exec(ctx, `UPDATE flow_runs SET status='failed',finished_at=clock_timestamp(),error='human decision rejected' WHERE id=$1`, id)
		if err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
func (s *Store) RetryNode(ctx context.Context, realm, user, flow string, id int64, node domain.FlowNode, attempt, maxAttempts int) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var status string
	var ledgerVersion int
	err = tx.QueryRow(ctx, `SELECT r.status,r.ledger_version FROM flow_runs r JOIN flows f ON f.id=r.flow_id JOIN projects p ON p.id=f.project_id AND p.realm=f.realm JOIN project_members m ON m.project_id=p.id AND m.user_id=$2 AND m.role IN ('owner','editor') WHERE f.realm=$1 AND f.id=$3 AND r.id=$4 AND r.execution_user_id=$2 AND f.status IN ('published','targeted') AND p.status='active' FOR UPDATE OF r FOR SHARE OF f,p,m`, realm, user, flow, id).Scan(&status, &ledgerVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrManagementForbidden
	}
	if err != nil {
		return err
	}
	if ledgerVersion != durableLedgerVersion {
		return ErrUnsupportedRunLedger
	}
	if status != "failed" || attempt < 1 || attempt >= maxAttempts {
		return ErrResumeConflict
	}
	var latest int
	var nodeStatus string
	err = tx.QueryRow(ctx, `SELECT attempt,status FROM flow_manual_node_attempts WHERE run_id=$1 AND node_id=$2 ORDER BY attempt DESC LIMIT 1`, id, node.ID).Scan(&latest, &nodeStatus)
	if err != nil || latest != attempt || nodeStatus != "failed" {
		return ErrResumeConflict
	}
	_, err = tx.Exec(ctx, `INSERT INTO flow_manual_node_attempts(run_id,node_id,attempt,operator,status,decision) VALUES($1,$2,$3,$4,'ready',jsonb_build_object('actor',$5::text,'decision','retry'))`, id, node.ID, attempt+1, node.Operator, user)
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Membership and flow lifecycle are checked immediately before admitting each
// node, including nodes after a durable human wait. Gateways recheck effect grants.
func (s *Store) CheckRunAuthority(ctx context.Context, id int64) error {
	var allowed bool
	err := s.pool.QueryRow(ctx, `SELECT true FROM flow_runs r JOIN flows f ON f.id=r.flow_id JOIN projects p ON p.id=f.project_id AND p.realm=f.realm JOIN project_members m ON m.project_id=p.id AND m.user_id=r.execution_user_id AND m.role IN ('owner','editor') WHERE r.id=$1 AND f.status IN ('published','targeted') AND p.status='active'`, id).Scan(&allowed)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrManagementForbidden
	}
	return err
}

// Automatic authority is refreshed before every node. Manual runs retain the
// authenticated request identity while checking current project membership.
func (s *Store) AutomaticRun(ctx context.Context, id int64) (bool, string, string, string, error) {
	var manual bool
	var realm, flow, executor string
	err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM flow_manual_requests m WHERE m.trigger_id=r.trigger_id),f.realm,f.id,r.execution_user_id FROM flow_runs r JOIN flows f ON f.id=r.flow_id WHERE r.id=$1`, id).Scan(&manual, &realm, &flow, &executor)
	return !manual, realm, flow, executor, err
}

// CheckAnswerNode fences capacity waits to the original automatic running
// attempt. Replays, revoked/cancelled generations and expired runs cannot send.
func (s *Store) CheckAnswerNode(ctx context.Context, runID, generation int64, nodeID, executor string) error {
	var active bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM flow_runs r JOIN flow_manual_node_attempts n
 ON n.run_id=r.id AND n.generation=r.generation AND n.status='running' AND n.operator='llm.answer'
 JOIN flows f ON f.id=r.flow_id AND f.version=r.flow_version AND f.author=r.execution_user_id AND f.status IN ('published','targeted')
 JOIN flow_trigger_outbox t ON t.id=r.trigger_id AND t.realm=f.realm AND t.bot_scope IS NULL AND t.replay_of_run_id IS NULL
 JOIN project_automations a ON a.automation_id=r.automation_id AND a.project_id=f.project_id AND a.flow_ref=f.id AND a.enabled
 WHERE r.id=$1 AND r.generation=$2 AND n.node_id=$3 AND r.execution_user_id=$4
 AND ((to_jsonb(a)->>'stop_at') IS NULL OR (to_jsonb(a)->>'stop_at')::timestamptz>clock_timestamp())
 AND r.status='running' AND r.ledger_version=$5
 AND r.claimed_at>(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint-$6
 AND NOT EXISTS(SELECT FROM flow_manual_requests m WHERE m.trigger_id=r.trigger_id))`, runID, generation, nodeID, executor, durableLedgerVersion, RunExpiry.Milliseconds()).Scan(&active)
	if err != nil {
		return err
	}
	if !active {
		return ErrRunFinalized
	}
	return nil
}
