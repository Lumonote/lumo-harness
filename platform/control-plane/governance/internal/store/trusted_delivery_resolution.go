package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func deliveryObservableCapabilities(d domain.TrustedDelivery) map[string]bool {
	caps := map[string]bool{}
	for _, cap := range d.Contract.Capabilities {
		if !strings.HasPrefix(cap, "deliverable:") {
			caps[cap] = true
		}
	}
	if d.Contract.ExecutionContext != nil {
		for _, cap := range d.Contract.ExecutionContext.Capabilities {
			caps[cap] = true
		}
	}
	return caps
}

// Independent observations carry real pinned audit evidence for every actual
// capability frozen before execution. The observation is an accountable human
// assessment; it never relabels an unobserved native runtime as closed or sandboxed.
func verifyDeliveryObservationsTx(ctx context.Context, tx pgx.Tx, realm string, d domain.TrustedDelivery, r domain.DeliveryEffectResolution) error {
	if r.ContractDigest != d.ContractDigest || r.ManifestDigest != d.ManifestDigest || r.ReviewerUserID != d.Contract.ReviewerUserID || r.ReviewerUserID == d.Contract.ResponsibleUserID {
		return ErrForbidden
	}
	if r.InterruptionDigest != d.InterruptionDigest || (d.Manifest == nil && (d.Interruption == nil || r.InterruptionDigest == "")) {
		return ErrConflict
	}
	caps := deliveryObservableCapabilities(d)
	if len(r.Observations) != len(caps) || len(r.Observations) == 0 || len(r.Observations) > 256 {
		return fmt.Errorf("%w: every frozen capability requires independent observation", ErrConflict)
	}
	for _, o := range r.Observations {
		if !caps[o.Capability] || (o.Disposition != "no_effect" && o.Disposition != "reconciled") || strings.TrimSpace(o.Statement) == "" || len(o.Statement) > 8000 || len(o.ResourceRefs) == 0 || len(o.ResourceRefs) > 32 || len(o.Evidence) == 0 || len(o.Evidence) > 16 {
			return fmt.Errorf("%w: incomplete independent capability observation", ErrBadRequest)
		}
		delete(caps, o.Capability)
		for _, ref := range o.ResourceRefs {
			if strings.TrimSpace(ref) == "" || len(ref) > 2000 {
				return ErrBadRequest
			}
		}
		for _, e := range o.Evidence {
			if !validCollaborationID(e.TaskID, false) || !validCollaborationID(e.RunID, false) || !validCollaborationID(e.ArtifactID, false) || !taskArtifactHash.MatchString(e.SHA256) || e.TaskID == d.Contract.TaskID || e.RunID == d.Contract.RunID {
				return fmt.Errorf("%w: independent audit artifact required", ErrBadRequest)
			}
			// SKIP LOCKED prevents a cycle when a separate audit task also references
			// this task. A busy or withdrawn evidence source fails closed and is retryable.
			var id string
			err := tx.QueryRow(ctx, `SELECT id FROM governance_delegation_tasks WHERE realm=$1 AND id=$2 FOR SHARE SKIP LOCKED`, realm, e.TaskID).Scan(&id)
			if errors.Is(err, pgx.ErrNoRows) {
				return fmt.Errorf("%w: independent evidence task unavailable", ErrConflict)
			}
			if err != nil {
				return err
			}
			auth, err := deliveryAuthorizationTx(ctx, tx, realm, e.TaskID, r.ReviewerUserID)
			if err != nil {
				return err
			}
			if r.EvidenceAuthorizations[e.TaskID] != auth {
				return fmt.Errorf("%w: independent evidence authorization changed", ErrConflict)
			}

			var current bool
			if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_task_runs WHERE realm=$1 AND task_id=$2 AND id=$3 AND attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=$1 AND task_id=$2))`, realm, e.TaskID, e.RunID).Scan(&current); err != nil {
				return err
			}
			if !current {
				return ErrConflict
			}
			artifacts, err := deliveryArtifactsTx(ctx, tx, realm, e.TaskID, e.RunID)
			if err != nil {
				return err
			}
			found := false
			for _, a := range artifacts {
				if a.ID == e.ArtifactID && a.SHA256 == e.SHA256 && a.CreatedBy == r.ReviewerUserID {
					found = true
				}
			}
			if !found {
				return fmt.Errorf("%w: independent evidence must be current, immutable and authored by the reviewer", ErrConflict)
			}
		}
	}
	return nil
}

func verifyDeliveryResolutionTx(ctx context.Context, tx pgx.Tx, realm string, d domain.TrustedDelivery) error {
	if d.Resolution == nil || d.ResolutionDigest == "" || deliveryDigest(d.Resolution) != d.ResolutionDigest {
		return fmt.Errorf("%w: independent effect resolution required", ErrConflict)
	}
	r := *d.Resolution
	auth, err := deliveryAuthorizationTx(ctx, tx, realm, d.Contract.TaskID, r.ReviewerUserID)
	if err != nil {
		return err
	}
	if auth != r.AuthorizationRevision {
		return fmt.Errorf("%w: effect reviewer authorization changed", ErrConflict)
	}
	return verifyDeliveryObservationsTx(ctx, tx, realm, d, r)
}

func (s *Store) ResolveDeliveryEffects(ctx context.Context, realm, taskID, runID, actor string, req domain.DeliveryEffectResolution) (domain.TrustedDelivery, error) {
	var out domain.TrustedDelivery
	if !taskArtifactHash.MatchString(req.ContractDigest) || !((taskArtifactHash.MatchString(req.ManifestDigest) && req.InterruptionDigest == "") || (taskArtifactHash.MatchString(req.InterruptionDigest) && req.ManifestDigest == "")) {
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
	if err = validateDeliveryCurrentTx(ctx, tx, task, run, out); err != nil {
		return out, err
	}
	if out.Interruption != nil {
		if run.State != domain.DelegationFailed && run.State != domain.DelegationCancelled {
			return out, ErrConflict
		}
		if err = verifyDeliveryInterruptionTx(ctx, tx, realm, out); err != nil {
			return out, err
		}
	} else {
		if run.State != domain.DelegationCompleted || out.Manifest == nil || out.Manifest.EffectsState != "unobserved" {
			return out, ErrConflict
		}
		if err = verifyDeliveryEvidenceTx(ctx, tx, realm, out); err != nil {
			return out, err
		}
	}
	req.ReviewerUserID = actor
	req.AuthorizationRevision, err = deliveryAuthorizationTx(ctx, tx, realm, taskID, actor)
	if err != nil {
		return out, err
	}
	req.EvidenceAuthorizations = map[string]string{}
	for _, o := range req.Observations {
		for _, e := range o.Evidence {
			if _, exists := req.EvidenceAuthorizations[e.TaskID]; exists {
				continue
			}
			a, err := deliveryAuthorizationTx(ctx, tx, realm, e.TaskID, actor)
			if err != nil {
				return out, err
			}
			req.EvidenceAuthorizations[e.TaskID] = a
		}
	}
	if err = verifyDeliveryObservationsTx(ctx, tx, realm, out, req); err != nil {
		return out, err
	}
	if out.Resolution != nil {
		req.CreatedAt = out.Resolution.CreatedAt
		if deliveryDigest(req) != out.ResolutionDigest {
			return out, ErrConflict
		}
		return out, tx.Commit(ctx)
	}
	if out.Review != nil || task.BusinessState == domain.BusinessDone || task.BusinessState == domain.BusinessRejected || task.BusinessState == domain.BusinessArchived {
		return out, ErrConflict
	}
	if err = tx.QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&req.CreatedAt); err != nil {
		return out, err
	}
	raw, _ := json.Marshal(req)
	digest := deliveryDigest(req)
	if _, err = tx.Exec(ctx, `UPDATE governance_trusted_deliveries SET resolution=$3,resolution_digest=$4 WHERE realm=$1 AND run_id=$2`, realm, runID, raw, digest); err != nil {
		return out, err
	}
	if err = insertTaskAudit(ctx, tx, taskID, "delivery_effects_resolved", actor, raw); err != nil {
		return out, err
	}
	out.Resolution = &req
	out.ResolutionDigest = digest
	return out, tx.Commit(ctx)
}
