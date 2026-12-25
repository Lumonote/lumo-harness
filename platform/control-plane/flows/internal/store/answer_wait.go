package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// This is a checkpoint between two gateway calls, not a general retry queue.
// Keep input and credentials out of it. The gateway must independently match
// its own unspent receipt and exact original route before admitting a retry.
const answerWaitDDL = `
CREATE TABLE IF NOT EXISTS flow_answer_waits(
 run_id BIGINT NOT NULL, node_id TEXT NOT NULL, attempt INT NOT NULL, generation BIGINT NOT NULL,
 operation TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL, receipt TEXT NOT NULL CHECK(receipt ~ '^[0-9a-f]{32}$'),
 automation_revision BIGINT NOT NULL, deadline TIMESTAMPTZ NOT NULL, recover_after TIMESTAMPTZ NOT NULL,
 PRIMARY KEY(run_id,node_id),
 FOREIGN KEY(run_id,node_id,attempt) REFERENCES flow_manual_node_attempts(run_id,node_id,attempt) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS flow_answer_waits_pending ON flow_answer_waits(recover_after);
`

type AnswerWait struct {
	NodeID, Operation, Fingerprint, Receipt string
	Deadline                                time.Time
}

type AnswerRecovery struct {
	Wait              AnswerWait
	Run               ManualRun
	Input, Definition json.RawMessage
}

// Only a validated gateway 425 gets here. Holding the run lock fences writes
// from superseded workers. Allow the current worker a short scheduling margin.
func (s *Store) ParkAnswer(ctx context.Context, runID, generation int64, wait AnswerWait, delay time.Duration) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = lockRun(ctx, tx, runID, generation); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO flow_answer_waits(run_id,node_id,attempt,generation,operation,fingerprint,receipt,deadline,recover_after,automation_revision)
 SELECT r.id,n.node_id,n.attempt,r.generation,$4,$5,$6,$7,clock_timestamp()+$8::bigint*interval '1 millisecond'+interval '2 seconds',
 COALESCE((to_jsonb(a)->>'revision')::bigint,1)
 FROM flow_runs r JOIN flow_manual_node_attempts n ON n.run_id=r.id AND n.generation=r.generation
 JOIN project_automations a ON a.automation_id=r.automation_id AND a.flow_ref=r.flow_id AND a.enabled
 WHERE r.id=$1 AND r.generation=$2 AND n.node_id=$3 AND n.operator='llm.answer' AND n.status='running'
 AND $7::timestamptz>clock_timestamp()+$8::bigint*interval '1 millisecond'`,
		runID, generation, wait.NodeID, wait.Operation, wait.Fingerprint, wait.Receipt, wait.Deadline, delay.Milliseconds())
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrRunFinalized
	}
	return tx.Commit(ctx)
}

// Consume before network I/O. A crash from this commit through the next
// proven 425 is ambiguous and deliberately leaves no recoverable checkpoint.
func (s *Store) ConsumeAnswerWait(ctx context.Context, runID, generation int64, wait AnswerWait) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = lockRun(ctx, tx, runID, generation); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM flow_answer_waits w USING flow_runs r,project_automations a
 WHERE w.run_id=$1 AND w.generation=$2 AND w.node_id=$3 AND w.operation=$4
 AND w.fingerprint=$5 AND w.receipt=$6 AND w.deadline>clock_timestamp()
 AND r.id=w.run_id AND r.generation=w.generation AND a.automation_id=r.automation_id AND a.enabled AND a.flow_ref=r.flow_id
 AND COALESCE((to_jsonb(a)->>'revision')::bigint,1)=w.automation_revision`, runID, generation, wait.NodeID, wait.Operation, wait.Fingerprint, wait.Receipt)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrRunFinalized
	}
	return tx.Commit(ctx)
}

// Compete with the original timer and other replicas under the same run lock.
// Keep the original node running, attempt identity and deadlines intact. A
// second crash before ConsumeAnswerWait can be recovered after the brief lease.
func (s *Store) ClaimAnswerWait(ctx context.Context) (*AnswerRecovery, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var c AnswerRecovery
	run, w := &c.Run, &c.Wait
	err = tx.QueryRow(ctx, `SELECT r.id,r.trigger_id,r.generation,r.flow_version,t.payload,v.definition,
 w.node_id,w.operation,w.fingerprint,w.receipt,w.deadline
 FROM flow_answer_waits w JOIN flow_runs r ON r.id=w.run_id AND r.generation=w.generation
 JOIN flow_versions v ON v.flow_id=r.flow_id AND v.version=r.flow_version
 JOIN flow_trigger_outbox t ON t.id=r.trigger_id AND t.bot_scope IS NULL AND t.replay_of_run_id IS NULL
 JOIN flow_manual_node_attempts n ON n.run_id=r.id AND n.generation=r.generation AND n.node_id=w.node_id AND n.attempt=w.attempt
 WHERE w.recover_after<=clock_timestamp() AND w.deadline>clock_timestamp()
 AND r.status='running' AND r.ledger_version=$1 AND n.operator='llm.answer' AND n.status='running'
 AND r.claimed_at>(EXTRACT(EPOCH FROM clock_timestamp())*1000)::bigint-$2
 AND NOT EXISTS(SELECT FROM flow_manual_requests m WHERE m.trigger_id=r.trigger_id)
 AND NOT EXISTS(SELECT FROM flow_manual_node_attempts sibling WHERE sibling.run_id=r.id
 AND (sibling.node_id<>n.node_id OR sibling.attempt<>n.attempt) AND sibling.status NOT IN ('succeeded','skipped'))
 ORDER BY w.recover_after,w.run_id LIMIT 1 FOR UPDATE OF r,w SKIP LOCKED`, durableLedgerVersion, RunExpiry.Milliseconds()).Scan(
		&run.ID, &run.TriggerID, &run.Generation, &run.FlowVersion, &c.Input, &c.Definition, &w.NodeID, &w.Operation, &w.Fingerprint, &w.Receipt, &w.Deadline)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	run.Generation++
	run.Status = "running"
	if _, err = tx.Exec(ctx, `UPDATE flow_runs SET generation=$2 WHERE id=$1`, run.ID, run.Generation); err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `UPDATE flow_manual_node_attempts SET generation=$2 WHERE run_id=$1 AND node_id=$3 AND status='running'`, run.ID, run.Generation, w.NodeID); err != nil {
		return nil, err
	}
	if _, err = tx.Exec(ctx, `UPDATE flow_answer_waits SET generation=$2,recover_after=clock_timestamp()+interval '5 seconds' WHERE run_id=$1 AND node_id=$3`, run.ID, run.Generation, w.NodeID); err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &c, nil
}
