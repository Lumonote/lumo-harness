package domain

import (
	"regexp"
	"strconv"
	"strings"
	"time"
)

// CandidateTarget is computed from a frozen output manifest and a deployment
// policy. Never deserialize one from a user or an agent request.
type CandidateTarget struct {
	Plan                                                         string
	PlanRevision                                                 int64
	Realm, Project, Task, Run, Manifest                          string
	Attempt                                                      int
	Repository, RepositoryID, Pull, Base, BaseBranch, HeadBranch string
	Kind, Connector, Workflow                                    string
	ConnectorVersion                                             int
	Revision, FrozenRevision                                     string
	Required                                                     bool
	Jobs, PeerIDs                                                []string
	Files                                                        map[string]CandidateFile
}

type CandidateFile struct {
	Path   string `json:"path"`
	Before string `json:"before_sha256"`
	After  string `json:"after_sha256"`
}

type CandidateJob struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
}

// CandidateObservation is the bounded reply from the pinned GitHub read adapter.
type CandidateObservation struct {
	Kind         string          `json:"candidate_kind"`
	Group        string          `json:"merge_group_sha"`
	GroupRef     string          `json:"merge_group_ref"`
	QueueEntry   string          `json:"queue_entry_id"`
	Repository   string          `json:"repository"`
	RepositoryID string          `json:"repository_id"`
	Pull         string          `json:"pull_number"`
	Workflow     string          `json:"workflow_id"`
	Base         string          `json:"base_sha"`
	BaseBranch   string          `json:"base_branch"`
	Head         string          `json:"head_sha"`
	HeadBranch   string          `json:"head_branch"`
	Tested       string          `json:"tested_sha"`
	Run          string          `json:"run_id"`
	Attempt      int             `json:"run_attempt"`
	Status       string          `json:"status"`
	Conclusion   string          `json:"conclusion"`
	Files        []CandidateFile `json:"files"`
	Jobs         []CandidateJob  `json:"jobs"`
}

type CandidateCheck struct {
	Name  string `json:"name"`
	State string `json:"state"`
}

type CandidateVerification struct {
	RepositoryID string             `json:"repository_id,omitempty"`
	Group        string             `json:"merge_group_sha,omitempty"`
	GroupRef     string             `json:"merge_group_ref,omitempty"`
	QueueEntry   string             `json:"queue_entry_id,omitempty"`
	Cross        *CrossVerification `json:"cross_repository,omitempty"`
	Scope        string             `json:"scope"`
	Combination  string             `json:"combination_state"`
	EvidenceRef  string             `json:"evidence_ref,omitempty"`
	State        string             `json:"state"`
	Required     bool               `json:"required"`
	Repository   string             `json:"repository,omitempty"`
	Tested       string             `json:"tested_sha,omitempty"`
	Head         string             `json:"current_head_sha,omitempty"`
	Run          string             `json:"ci_run_id,omitempty"`
	Attempt      int                `json:"ci_attempt,omitempty"`
	Policy       string             `json:"policy_revision,omitempty"`
	CheckedAt    *time.Time         `json:"checked_at,omitempty"`
	URL          string             `json:"url,omitempty"`
	Checks       []CandidateCheck   `json:"checks,omitempty"`
}

var githubNumber = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)
var connectorName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`)

func (c CandidateTarget) Valid() bool {
	if (c.Kind != "" && c.Kind != "push" && c.Kind != "merge_group") || !c.validPeers() || !repositoryName.MatchString(c.Repository) || !githubNumber.MatchString(c.RepositoryID) ||
		!githubNumber.MatchString(c.Workflow) || !githubNumber.MatchString(c.Revision) ||
		!connectorName.MatchString(c.Connector) || c.ConnectorVersion <= 0 ||
		!githubNumber.MatchString(c.Pull) || !commitHash.MatchString(c.Base) || c.BaseBranch == "" || c.HeadBranch == "" ||
		len(c.Files) == 0 || len(c.Files) > MaxRepositoryFiles || len(c.Jobs) == 0 || len(c.Jobs) > 32 {
		return false
	}
	seen := map[string]bool{}
	for _, name := range c.Jobs {
		if strings.HasPrefix(name, CombinationJobPrefix) || seen[name] || strings.TrimSpace(name) != name || name == "" || len(name) > 200 || strings.ContainsAny(name, "\r\n") {
			return false
		}
		seen[name] = true
	}
	return true
}

func (c CandidateTarget) Unknown() CandidateVerification {
	v := CandidateVerification{Scope: "github_push_head", Combination: "unsupported", State: "unverified", Required: c.Required, Repository: c.Repository, RepositoryID: c.RepositoryID, Policy: c.Revision}
	if c.Kind == "merge_group" {
		v.Scope, v.Combination = "github_merge_group", v.State
	}
	if len(c.PeerIDs) > 0 {
		v.Cross = &CrossVerification{State: "unverified", Required: c.Required, Policy: c.Revision}
	}
	return v
}

// Evaluate binds the exact set of file bytes, both branches, stable repository
// identity and latest CI attempt. A job name is insufficient on its own.
func (c CandidateTarget) Evaluate(o CandidateObservation, now time.Time) (v CandidateVerification) {
	v = c.Unknown()
	defer func() {
		if c.Kind == "merge_group" {
			v.Combination = v.State
		}
	}()
	if !c.Valid() || o.Repository != c.Repository || o.RepositoryID != c.RepositoryID || o.Pull != c.Pull ||
		o.Workflow != c.Workflow || !commitHash.MatchString(o.Head) {
		return v
	}
	v.Head, v.CheckedAt = o.Head, &now
	if o.Base != c.Base || o.BaseBranch != c.BaseBranch || o.HeadBranch != c.HeadBranch || len(o.Files) != len(c.Files) {
		v.State = "stale"
		return v
	}
	seen := map[string]bool{}
	for _, f := range o.Files {
		expected, ok := c.Files[f.Path]
		if !ok || seen[f.Path] || f != expected {
			v.State = "stale"
			return v
		}
		seen[f.Path] = true
	}
	expected := o.Head
	if c.Kind == "merge_group" {
		if o.Kind != "merge_group" || !validQueue(o, c.BaseBranch) {
			return v
		}
		v.Group, v.GroupRef, v.QueueEntry = o.Group, o.GroupRef, o.QueueEntry
		expected = o.Group
	} else if (o.Kind != "" && o.Kind != "push") || o.Group != "" || o.GroupRef != "" || o.QueueEntry != "" {
		return v
	}
	if !commitHash.MatchString(o.Tested) || !githubNumber.MatchString(o.Run) || o.Attempt < 1 {
		return v
	}
	v.Tested, v.Run, v.Attempt = o.Tested, o.Run, o.Attempt
	v.URL = "https://github.com/" + c.Repository + "/actions/runs/" + v.Run + "/attempts/" + strconv.Itoa(v.Attempt)
	if o.Tested != expected {
		v.State = "stale"
		return v
	}
	known := map[string]string{}
	ids := map[string]bool{}
	for _, j := range o.Jobs {
		if j.Name == "" || !githubNumber.MatchString(j.ID) || ids[j.ID] || known[j.Name] != "" {
			return v
		}
		ids[j.ID] = true
		known[j.Name] = "pending"
		if j.Status == "completed" {
			known[j.Name] = "failed"
			if j.Conclusion == "success" {
				known[j.Name] = "passed"
			}
		}
	}
	v.State = "pending"
	if o.Status == "completed" {
		v.State = "failed"
		if o.Conclusion == "success" {
			v.State = "passed"
		}
	}
	for _, name := range c.Jobs {
		state := known[name]
		if state == "" {
			state = "missing"
		}
		if state == "failed" {
			v.State = "failed"
		} else if state != "passed" && v.State == "passed" {
			v.State = "unverified"
		}
		v.Checks = append(v.Checks, CandidateCheck{Name: name, State: state})
	}
	return v
}
