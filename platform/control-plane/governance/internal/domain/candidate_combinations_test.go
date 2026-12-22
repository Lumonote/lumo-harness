package domain

import (
	"crypto/sha256"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestCandidateMergeGroupSeparatesPRFromQueue(t *testing.T) {
	f := CandidateFile{Path: "src/app.ts", Before: strings.Repeat("e", 64), After: strings.Repeat("d", 64)}
	target := CandidateTarget{Kind: "merge_group", Repository: "org/repo", RepositoryID: "901", Revision: "4", Pull: "12", Base: strings.Repeat("a", 40),
		BaseBranch: "main", HeadBranch: "lumo/review-aa", Connector: "source", ConnectorVersion: 3, Workflow: "75", Jobs: []string{"test"}, Files: map[string]CandidateFile{f.Path: f}}
	head, group := strings.Repeat("b", 40), strings.Repeat("c", 40)
	good := CandidateObservation{Kind: "merge_group", Group: group, QueueEntry: "Q_x4", GroupRef: "refs/heads/gh-readonly-queue/main/pr-12-" + head,
		Base: target.Base, BaseBranch: target.BaseBranch, HeadBranch: target.HeadBranch, Repository: target.Repository, RepositoryID: target.RepositoryID,
		Workflow: target.Workflow, Pull: target.Pull, Head: head, Tested: group, Run: "206", Attempt: 2, Status: "completed", Conclusion: "success",
		Files: []CandidateFile{f}, Jobs: []CandidateJob{{ID: "9", Name: "test", Status: "completed", Conclusion: "success"}}}
	for _, tc := range []struct{ mode, want string }{
		{"valid", "passed"}, {"missing-entry", "unverified"}, {"different-pr", "unverified"}, {"wrong-base", "unverified"}, {"wrong-trigger", "unverified"},
		{"different-group", "stale"}, {"pr-tested", "stale"}, {"pr-as-group", "unverified"}, {"pending", "pending"}, {"failed", "failed"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			o := good
			switch tc.mode {
			case "missing-entry":
				o.QueueEntry = ""
			case "different-pr":
				o.GroupRef = strings.Replace(o.GroupRef, "pr-12-", "pr-13-", 1)
			case "wrong-base":
				o.GroupRef = strings.Replace(o.GroupRef, "main/", "release/", 1)
			case "wrong-trigger":
				o.Kind = "push"
			case "different-group":
				o.Group = strings.Repeat("e", 40)
			case "pr-tested":
				o.Tested = o.Head
			case "pr-as-group":
				o.Group = o.Head
				o.Tested = o.Head
			case "pending":
				o.Status = "queued"
			case "failed":
				o.Conclusion = "cancelled"
			}
			v := target.Evaluate(o, time.Now())
			if v.State != tc.want || v.Combination != tc.want || v.Scope != "github_merge_group" {
				t.Fatalf("candidate=%+v", v)
			}
			if v.State == "passed" && (v.Tested != group || v.Group != group || v.Head != head || v.QueueEntry != good.QueueEntry) {
				t.Fatal(v)
			}
		})
	}
	target.Kind = "push"
	if target.Evaluate(good, time.Now()).State == "passed" {
		t.Fatal("merge group replaced required push check")
	}
	for _, bad := range [][]string{{"901"}, {"9", "9"}, {"a/b"}, {"1", "2", "3", "4"}} {
		target.PeerIDs = bad
		if target.Valid() {
			t.Fatal("accepted invalid peer policy", bad)
		}
	}
}

func TestCandidateCombinationRequiresIndependentJob(t *testing.T) {
	a, b, c := strings.Repeat("a", 40), strings.Repeat("b", 40), strings.Repeat("c", 40)
	members := []CrossMember{{RepositoryID: "2", Head: b, Tested: b, State: "passed"}, {RepositoryID: "10", Head: a, Tested: c, State: "passed"}}
	raw := fmt.Sprintf("10:%s:%s\n2:%s:%s\n", a, c, b, b)
	expected := fmt.Sprintf("%x", sha256.Sum256([]byte(raw)))
	if CombinationDigest(members) != expected {
		t.Fatal("canonical checkout list changed")
	}
	j := CandidateJob{ID: "9", Name: CombinationJobPrefix + expected, Status: "completed", Conclusion: "success"}
	v := CrossVerification{}
	v.Evaluate(members, nil)
	if v.State == "passed" {
		t.Fatal("single-job successes accepted as integration evidence")
	}
	v.Evaluate(members, []CandidateJob{j})
	if v.State != "passed" || v.JobID != "9" || v.Digest != expected {
		t.Fatal(v)
	}
	v.Evaluate(members, []CandidateJob{j, j})
	if v.State != "stale" {
		t.Fatal("duplicate joint check", v)
	}
	members[0].Tested = b
	v.Evaluate(members, []CandidateJob{j})
	if v.State != "stale" {
		t.Fatal("old combination reused", v)
	}
	members[0].State = "forbidden"
	v.Evaluate(members, []CandidateJob{j})
	if v.State != "forbidden" || len(v.Members) != 0 || v.Digest != "" || v.JobID != "" {
		t.Fatal("revocation leaked prior members", v)
	}
}
