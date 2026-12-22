package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

var queueEntry = regexp.MustCompile(`^[A-Za-z0-9_+/=-]{1,128}$`)

func validQueue(o CandidateObservation, branch string) bool {
	prefix := "refs/heads/gh-readonly-queue/" + branch + "/pr-" + o.Pull + "-"
	return commitHash.MatchString(o.Group) && o.Group != o.Head && o.Group != o.Base &&
		queueEntry.MatchString(o.QueueEntry) && strings.HasPrefix(o.GroupRef, prefix) &&
		commitHash.MatchString(strings.TrimPrefix(o.GroupRef, prefix))
}

func (c CandidateTarget) validPeers() bool {
	if len(c.PeerIDs) > 3 {
		return false
	}
	seen := map[string]bool{c.RepositoryID: true}
	for _, id := range c.PeerIDs {
		if !githubNumber.MatchString(id) || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}

// CrossVerification is separate from the result of the anchor workflow and
// from a single repository's queue candidate. Passing individual checks does
// not assert that the actual combination was exercised.
type CrossVerification struct {
	JobID    string        `json:"job_id,omitempty"`
	State    string        `json:"state"`
	Required bool          `json:"required"`
	Digest   string        `json:"digest,omitempty"`
	Policy   string        `json:"policy_revision"`
	Job      string        `json:"job,omitempty"`
	Members  []CrossMember `json:"members,omitempty"`
}

type CrossMember struct {
	Base         string `json:"base_sha"`
	Pull         string `json:"pull_number"`
	Workflow     string `json:"workflow_id"`
	Task         string `json:"task"`
	Run          string `json:"run"`
	Attempt      int    `json:"attempt"`
	Manifest     string `json:"manifest"`
	Repository   string `json:"repository"`
	RepositoryID string `json:"repository_id"`
	Head         string `json:"current_head_sha"`
	Tested       string `json:"tested_sha"`
	CIRun        string `json:"ci_run_id"`
	CIAttempt    int    `json:"ci_attempt"`
	Scope        string `json:"scope"`
	State        string `json:"state"`
	Policy       string `json:"policy_revision"`
	Group        string `json:"merge_group_sha,omitempty"`
	GroupRef     string `json:"merge_group_ref,omitempty"`
	QueueEntry   string `json:"queue_entry_id,omitempty"`
}

func (c CandidateTarget) Member(v CandidateVerification) CrossMember {
	return CrossMember{
		Base: c.Base, Pull: c.Pull, Workflow: c.Workflow,
		Task: c.Task, Run: c.Run, Attempt: c.Attempt, Manifest: c.Manifest, Repository: c.Repository, RepositoryID: c.RepositoryID,
		Head: v.Head, Tested: v.Tested, CIRun: v.Run, CIAttempt: v.Attempt, Scope: v.Scope, State: v.State, Policy: c.Revision,
		Group: v.Group, GroupRef: v.GroupRef, QueueEntry: v.QueueEntry,
	}
}

// Use a language-independent digest so the independently managed CI workflow
// can report exactly the checkout list it tested. Task IDs, manifests, policy
// revisions and CI attempts are bound separately by the governance audit.
func CombinationDigest(members []CrossMember) string {
	sort.Slice(members, func(i, j int) bool { return members[i].RepositoryID < members[j].RepositoryID })
	hash := sha256.New()
	for _, m := range members {
		if !githubNumber.MatchString(m.RepositoryID) || !commitHash.MatchString(m.Head) || !commitHash.MatchString(m.Tested) {
			return ""
		}
		fmt.Fprintf(hash, "%s:%s:%s\n", m.RepositoryID, m.Head, m.Tested)
	}
	return hex.EncodeToString(hash.Sum(nil))
}

const CombinationJobPrefix = "lumo-combination-"

func (v *CrossVerification) Evaluate(members []CrossMember, jobs []CandidateJob) {
	v.State, v.Digest, v.Job, v.JobID, v.Members = "unverified", "", "", "", nil
	if len(members) < 2 || len(members) > 4 {
		return
	}
	for _, m := range members {
		if m.State == "forbidden" {
			v.State = "forbidden"
			return
		}
	}
	v.Members = members
	v.Digest = CombinationDigest(members)
	// Never let one missing or newer member be hidden by another one's good CI.
	for _, state := range []string{"stale", "failed", "pending", "unverified"} {
		for _, m := range members {
			if m.State == state {
				v.State = state
				return
			}
		}
	}
	if v.Digest == "" {
		return
	}
	for i, m := range members {
		if m.State != "passed" || (i > 0 && m.RepositoryID == members[i-1].RepositoryID) {
			return
		}
	}
	v.Job = CombinationJobPrefix + v.Digest
	var matched *CandidateJob
	for i := range jobs {
		if !strings.HasPrefix(jobs[i].Name, CombinationJobPrefix) {
			continue
		}
		if matched != nil || jobs[i].Name != v.Job {
			v.State = "stale"
			return
		}
		matched = &jobs[i]
	}
	if matched == nil || !githubNumber.MatchString(matched.ID) {
		return
	}
	v.JobID = matched.ID
	v.State = "pending"
	if matched.Status == "completed" {
		v.State = "failed"
		if matched.Conclusion == "success" {
			v.State = "passed"
		}
	}
}
