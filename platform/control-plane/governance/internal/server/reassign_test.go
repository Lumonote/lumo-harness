package server

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestSelectReassignmentCandidateExcludesPriorAndIneligibleWorkers(t *testing.T) {
	candidates := []domain.DelegationCandidate{
		{UserID: "prior", WorkerID: "user:prior", Eligible: true},
		{UserID: "busy", WorkerID: "user:busy", Eligible: false},
		{UserID: "next", WorkerID: "agent:next", Eligible: true},
	}

	chosen := selectReassignmentCandidate(candidates, "user:prior", "", "")
	if chosen == nil || chosen.WorkerID != "agent:next" {
		t.Fatalf("chosen = %#v, want agent:next", chosen)
	}
	if chosen := selectReassignmentCandidate(candidates, "user:prior", "prior", ""); chosen != nil {
		t.Fatalf("prior worker must not be reassignable: %#v", chosen)
	}
	chosen = selectReassignmentCandidate(candidates, "user:prior", "next", "")
	if chosen == nil || chosen.UserID != "next" {
		t.Fatalf("requested candidate = %#v, want next", chosen)
	}
	if selectReassignmentCandidate(candidates, "user:prior", "busy", "agent:next") != nil {
		t.Fatal("mismatched user and worker IDs")
	}
}

func TestProjectPlanRecoverySchedule(t *testing.T) {
	task := domain.DelegatedTask{Schedule: json.RawMessage(`{"requires":[{"key":"desktop-task"}],"cluster_id":"west","queue":"customer","residency":"cn","avoid_nodes":["retired"]}`)}
	for _, avoid := range []string{"lost", "lost", "retired", ""} {
		s, err := runSchedule(task, avoid)
		want := []string{"retired"}
		if avoid == "lost" {
			want = append(want, avoid)
		}
		if err != nil || !slices.Equal(s.AvoidNodes, want) || s.Queue != "customer" || s.ClusterID != "west" || s.Residency != "cn" || s.Requires[0].Key != "desktop-task" {
			t.Fatalf("delivery altered original snapshot: %+v %v", s, err)
		}
	}
	if s, err := runSchedule(domain.DelegatedTask{}, "lost"); err != nil || !slices.Equal(s.AvoidNodes, []string{"lost"}) {
		t.Fatal(s, err)
	}
	if _, err := runSchedule(domain.DelegatedTask{Schedule: json.RawMessage(`{"requires":false}`)}, "lost"); err == nil {
		t.Fatal("corrupt schedule ignored")
	}
}

func TestProjectPlanRecoveryAdmission(t *testing.T) {
	for _, state := range []string{"RUNNING", "CANCELLING", "QUEUED", "ASSIGNED", "COMPLETED", "FAILED", "CANCELLED", "BLOCKED"} {
		for _, business := range []string{"ASSIGNED", "EXECUTING", "VERIFYING", "IN_REVIEW", "DONE", "REJECTED", "ARCHIVED"} {
			want := (state == "FAILED" || state == "BLOCKED" || state == "CANCELLED") && (business == "EXECUTING" || business == "ASSIGNED")
			if (domain.DelegatedTask{State: state, BusinessState: business}).Recoverable() != want {
				t.Fatal(state, business)
			}
		}
	}
}
