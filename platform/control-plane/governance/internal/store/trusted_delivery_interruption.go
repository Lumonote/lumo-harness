package store

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func interruptionDigest(i domain.DeliveryInterruption) (string, error) {
	result, err := deliveryJSON(i.Result)
	if err != nil {
		return "", err
	}
	return deliveryDigest([]any{i.ContractDigest, i.ExecutionStopped, result, i.Effects}), nil
}

// Only the authenticated Agent runtime may attest that all in-flight calls and
// Agent disposal have drained. A recovered process cannot manufacture this fact.
func (s *Store) recordInterruptedDelivery(ctx context.Context, realm, taskID, runID, actor string, req SubmitTrustedDeliveryRequest) (domain.TrustedDelivery, error) {
	var out domain.TrustedDelivery
	if !taskArtifactHash.MatchString(req.ContractDigest) || req.Result.TaskID != taskID || req.Result.RunID != runID || req.EffectsState != "" {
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
	_, run, err := deliveryTaskRunTx(ctx, tx, realm, taskID, runID)
	if err != nil {
		return out, err
	}
	out, err = trustedDeliveryTx(ctx, tx, realm, runID)
	if err != nil {
		return out, err
	}
	if out.Contract.Kind != "agent" || out.ContractDigest != req.ContractDigest || out.Manifest != nil || out.Contract.NodeID != req.Result.NodeID || out.Contract.SessionRef != req.Result.SessionRef {
		return out, ErrConflict
	}
	if !domain.DelegationStateActive(run.State) && run.State != req.Result.State {
		return out, ErrConflict
	}
	effects, err := deliveryEffectsTx(ctx, tx, realm, runID, true)
	if err != nil {
		return out, err
	}
	if err = recordTaskResultTx(ctx, tx, realm, &req.Result, actor, true); err != nil {
		return out, err
	}
	var result []byte
	if err = tx.QueryRow(ctx, `SELECT payload FROM governance_task_results WHERE realm=$1 AND run_id=$2`, realm, runID).Scan(&result); err != nil {
		return out, err
	}
	interruption := domain.DeliveryInterruption{ContractDigest: out.ContractDigest, ExecutionStopped: req.ExecutionStopped, Result: result, Effects: effects}
	digest, err := interruptionDigest(interruption)
	if err != nil {
		return out, err
	}
	if out.Interruption != nil {
		if out.InterruptionDigest != digest {
			return out, ErrConflict
		}
		return out, tx.Commit(ctx)
	}
	if out.Resolution != nil {
		return out, ErrConflict
	}
	raw, _ := json.Marshal(interruption)
	if _, err = tx.Exec(ctx, `UPDATE governance_trusted_deliveries SET interruption=$3,interruption_digest=$4 WHERE realm=$1 AND run_id=$2`, realm, runID, raw, digest); err != nil {
		return out, err
	}
	if err = insertTaskAudit(ctx, tx, taskID, "delivery_interrupted", actor, raw); err != nil {
		return out, err
	}
	out.Interruption = &interruption
	out.InterruptionDigest = digest
	return out, tx.Commit(ctx)
}

func verifyDeliveryInterruptionTx(ctx context.Context, tx pgx.Tx, realm string, d domain.TrustedDelivery) error {
	if d.Interruption == nil || d.Manifest != nil || !d.Interruption.ExecutionStopped || d.Interruption.ContractDigest != d.ContractDigest {
		return fmt.Errorf("%w: authenticated execution-stop evidence required", ErrConflict)
	}
	digest, err := interruptionDigest(*d.Interruption)
	if err != nil || digest != d.InterruptionDigest {
		return fmt.Errorf("%w: interruption evidence changed", ErrConflict)
	}
	var raw []byte
	if err = tx.QueryRow(ctx, `SELECT payload FROM governance_task_results WHERE realm=$1 AND run_id=$2`, realm, d.Contract.RunID).Scan(&raw); err != nil {
		return err
	}
	var result domain.TaskResult
	if err = json.Unmarshal(raw, &result); err != nil {
		return err
	}
	if result.State != domain.DelegationFailed && result.State != domain.DelegationCancelled {
		return ErrConflict
	}
	if result.NodeID != d.Contract.NodeID || result.SessionRef != d.Contract.SessionRef {
		return ErrConflict
	}
	effects, err := deliveryEffectsTx(ctx, tx, realm, d.Contract.RunID, true)
	if err != nil {
		return err
	}
	current := domain.DeliveryInterruption{ContractDigest: d.ContractDigest, ExecutionStopped: true, Result: raw, Effects: effects}
	actual, err := interruptionDigest(current)
	if err != nil || actual != digest {
		return fmt.Errorf("%w: interruption result or effect ledger changed", ErrConflict)
	}
	return nil
}

func requireNoEffectRestartTx(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask, d domain.TrustedDelivery) error {
	var run domain.TaskRun
	if err := scanTaskRun(tx.QueryRow(ctx, taskRunSelect+` WHERE realm=$1 AND id=$2`, task.Realm, d.Contract.RunID), &run); err != nil {
		return err
	}
	if run.State != domain.DelegationFailed && run.State != domain.DelegationCancelled {
		return ErrConflict
	}
	if err := validateDeliveryCurrentTx(ctx, tx, task, run, d); err != nil {
		return err
	}
	if err := verifyDeliveryInterruptionTx(ctx, tx, task.Realm, d); err != nil {
		return err
	}
	if err := verifyDeliveryResolutionTx(ctx, tx, task.Realm, d); err != nil {
		return err
	}
	for _, observation := range d.Resolution.Observations {
		if observation.Disposition != "no_effect" {
			return fmt.Errorf("%w: observed effects require a new business plan or independently authorized compensation; whole-run replay prohibited", ErrConflict)
		}
	}
	return nil
}

// The task row and organization lock fence reassign/retry against authority
// changes. Neither a new worker nor a later attempt erases historical impact.
func requireSafeDeliveryRestartTx(ctx context.Context, tx pgx.Tx, task domain.DelegatedTask) error {
	// Native failures may have only an authenticated operational receipt, with
	// neither an effect journal nor stop evidence. Missing observations cannot
	// certify that replay is safe, including failures before the first receipt.
	rows, err := tx.Query(ctx, `SELECT d.run_id FROM governance_trusted_deliveries d JOIN governance_task_runs r ON r.realm=d.realm AND r.id=d.run_id WHERE d.realm=$1 AND d.task_id=$2 AND (d.interruption IS NOT NULL OR (r.state IN ('FAILED','CANCELLED') AND d.contract->>'kind' IN ('agent','device')) OR EXISTS(SELECT 1 FROM governance_delivery_effects e WHERE e.realm=d.realm AND e.run_id=d.run_id AND (e.payload->>'state'='pending' OR r.state IN ('FAILED','CANCELLED')))) ORDER BY d.run_id`, task.Realm, task.ID)
	if err != nil {
		return err
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for _, id := range ids {
		d, err := trustedDeliveryTx(ctx, tx, task.Realm, id)
		if err != nil {
			return err
		}
		if err = requireNoEffectRestartTx(ctx, tx, task, d); err != nil {
			return fmt.Errorf("%w: unresolved external effects prohibit a new execution attempt: %v", ErrConflict, err)
		}
	}
	return nil
}
