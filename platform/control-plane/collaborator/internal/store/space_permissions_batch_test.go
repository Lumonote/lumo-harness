package store

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestProjectSpacePermissionsRejectsUnboundedOrAmbiguousReferences(t *testing.T) {
	s := &Store{}
	ref := PermissionSpaceRef{SpaceID: "s1", Incarnation: "11111111-1111-1111-1111-111111111111"}
	for _, refs := range [][]PermissionSpaceRef{nil, make([]PermissionSpaceRef, 201), {ref, ref}, {{SpaceID: "", Incarnation: ref.Incarnation}}, {{SpaceID: strings.Repeat("x", 257), Incarnation: ref.Incarnation}}, {{SpaceID: "s1", Incarnation: "not-a-generation"}}} {
		if _, err := s.ProjectSpacePermissions(context.Background(), "r1", "p1", "alice", refs); !errors.Is(err, ErrSpaceGrantBadRequest) {
			t.Fatalf("invalid references: %v", err)
		}
	}
	for _, scope := range [][3]string{{"", "p1", "alice"}, {"r1", "", "alice"}, {"r1", "p1", ""}, {"r1", strings.Repeat("p", 257), "alice"}} {
		if _, err := s.ProjectSpacePermissions(context.Background(), scope[0], scope[1], scope[2], []PermissionSpaceRef{}); !errors.Is(err, ErrSpaceGrantBadRequest) {
			t.Fatalf("invalid scope: %v", err)
		}
	}
	got, err := s.ProjectSpacePermissions(context.Background(), "r1", "p1", "alice", []PermissionSpaceRef{})
	if err != nil || got == nil || len(got) != 0 {
		t.Fatalf("empty permission batch: %v %v", got, err)
	}
}
