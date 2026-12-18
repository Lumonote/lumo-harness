package store

import (
	"context"
	"errors"
	"strings"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

// Evidence choices use exactly the same authorization and managed-byte checks
// as resolution. Selecting a choice grants no authority; submission rechecks it.
type DeliveryEvidenceChoice struct {
	domain.DeliveryEvidenceReference
	Name      string `json:"name"`
	TaskTitle string `json:"task_title"`
}
type DeliveryEvidencePage struct {
	Items      []DeliveryEvidenceChoice `json:"items"`
	NextCursor string                   `json:"next_cursor"`
}

func (s *Store) DeliveryEvidenceChoices(ctx context.Context, realm, taskID, runID, actor, cursor string) (DeliveryEvidencePage, error) {
	out := DeliveryEvidencePage{Items: []DeliveryEvidenceChoice{}}
	// This cursor is one artifact ID. Other collaboration references may
	// contain path separators, but an artifact page never emits a path.
	if !validCollaborationID(cursor, true) || strings.ContainsAny(cursor, `/\`) {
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
	d, err := trustedDeliveryTx(ctx, tx, realm, runID)
	if err != nil {
		return out, err
	}
	if d.Contract.TaskID != taskID || d.Contract.ReviewerUserID != actor || d.Contract.ResponsibleUserID == actor {
		return out, ErrForbidden
	}
	if err = validateDeliveryCurrentTx(ctx, tx, task, run, d); err != nil {
		return out, err
	}
	if _, err = deliveryAuthorizationTx(ctx, tx, realm, taskID, actor); err != nil {
		return out, err
	}
	rows, err := tx.Query(ctx, `SELECT a.id,a.task_id,a.run_id,t.title FROM governance_task_artifacts a
 JOIN governance_delegation_tasks t ON t.realm=a.realm AND t.id=a.task_id
 JOIN governance_task_runs r ON r.realm=a.realm AND r.task_id=a.task_id AND r.id=a.run_id
 WHERE a.realm=$1 AND a.created_by=$2 AND a.task_id<>$3 AND a.run_id<>$4 AND a.id>$5
 AND a.status='ready' AND a.revoked_at IS NULL
 AND r.attempt=(SELECT max(attempt) FROM governance_task_runs WHERE realm=a.realm AND task_id=a.task_id)
 ORDER BY a.id LIMIT 101`, realm, actor, taskID, runID, cursor)
	if err != nil {
		return out, err
	}
	type candidate struct{ id, task, run, title string }
	candidates := []candidate{}
	for rows.Next() {
		var c candidate
		if err = rows.Scan(&c.id, &c.task, &c.run, &c.title); err != nil {
			rows.Close()
			return out, err
		}
		candidates = append(candidates, c)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return out, err
	}
	if len(candidates) > 100 {
		candidates = candidates[:100]
		out.NextCursor = candidates[99].id
	}
	for _, c := range candidates {
		if _, err = deliveryAuthorizationTx(ctx, tx, realm, c.task, actor); err != nil {
			if errors.Is(err, ErrForbidden) || errors.Is(err, ErrConflict) || errors.Is(err, ErrNotFound) {
				continue
			}
			return out, err
		}
		artifacts, e := deliveryArtifactsTx(ctx, tx, realm, c.task, c.run)
		if e != nil {
			if errors.Is(e, ErrConflict) {
				continue
			}
			return out, e
		}
		for _, a := range artifacts {
			if a.ID == c.id && a.CreatedBy == actor {
				out.Items = append(out.Items, DeliveryEvidenceChoice{DeliveryEvidenceReference: domain.DeliveryEvidenceReference{TaskID: c.task, RunID: c.run, ArtifactID: a.ID, SHA256: a.SHA256}, Name: a.Name, TaskTitle: c.title})
			}
		}
	}
	return out, tx.Commit(ctx)
}
