package store

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestDeliveryEvidenceChoicesRequireIndependentCurrentPinnedAuthority(t *testing.T) {
	ctx := context.Background()
	s, a, key := artifactLifecycle(t)
	if _, err := s.pool.Exec(ctx, `UPDATE governance_task_artifacts SET created_by='manager' WHERE id=$1`, a.ID); err != nil {
		t.Fatal(err)
	}
	evidence, err := s.CompleteTaskArtifact(ctx, "realm", a.TaskID, a.RunID, a.ID, key, strings.Repeat("a", 64), 123, "manager", false)
	if err != nil {
		t.Fatal(err)
	}
	delivery, _ := prepareHumanTest(t, s, "target", "")
	page, err := s.DeliveryEvidenceChoices(ctx, "realm", "target", delivery.Contract.RunID, "manager", "")
	if err != nil || len(page.Items) != 1 || page.Items[0].ArtifactID != a.ID || page.Items[0].SHA256 != evidence.SHA256 {
		t.Fatalf("current evidence: %+v %v", page, err)
	}
	next, err := s.DeliveryEvidenceChoices(ctx, "realm", "target", delivery.Contract.RunID, "manager", a.ID)
	if err != nil || len(next.Items) != 0 {
		t.Fatalf("cursor repeated evidence: %+v %v", next, err)
	}
	if _, err = s.DeliveryEvidenceChoices(ctx, "realm", "target", delivery.Contract.RunID, "employee", ""); !errors.Is(err, ErrForbidden) {
		t.Fatalf("producer catalog access: %v", err)
	}
	if _, err = s.DeliveryEvidenceChoices(ctx, "other", "target", delivery.Contract.RunID, "manager", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross realm catalog: %v", err)
	}
	if _, err = s.DeliveryEvidenceChoices(ctx, "realm", "target", "old-run", "manager", ""); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale target attempt: %v", err)
	}
	if _, err = s.DeliveryEvidenceChoices(ctx, "realm", "target", delivery.Contract.RunID, "manager", "invalid/cursor"); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("invalid cursor: %v", err)
	}
	if err = s.WithdrawTaskArtifact(ctx, "realm", a.TaskID, a.RunID, a.ID, "manager", "superseded audit", evidence.SHA256, false); err != nil {
		t.Fatal(err)
	}
	removed, err := s.DeliveryEvidenceChoices(ctx, "realm", "target", delivery.Contract.RunID, "manager", "")
	if err != nil || len(removed.Items) != 0 {
		t.Fatalf("withdrawn evidence offered: %+v %v", removed, err)
	}
}
