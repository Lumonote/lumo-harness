package gateway

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
)

// ciRead is bound to the approved, metered GitHub API reader. None of these
// routines takes a URL, repository credentials, run ID or check result from a user.
type ciRead func(string, any) error

type ciRepo struct {
	ID   int64  `json:"id"`
	Name string `json:"full_name"`
}

type ciRef struct {
	Repo   ciRepo `json:"repo"`
	SHA    string `json:"sha"`
	Branch string `json:"ref"`
}

type ciPull struct {
	Number  int64  `json:"number"`
	State   string `json:"state"`
	Changed int    `json:"changed_files"`
	Base    ciRef  `json:"base"`
	Head    ciRef  `json:"head"`
}

type ciRun struct {
	ID         int64  `json:"id"`
	Workflow   int64  `json:"workflow_id"`
	Number     int64  `json:"run_number"`
	Attempt    int    `json:"run_attempt"`
	Repo       ciRepo `json:"repository"`
	HeadRepo   ciRepo `json:"head_repository"`
	SHA        string `json:"head_sha"`
	Branch     string `json:"head_branch"`
	Event      string `json:"event"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
	CreatedAt  string `json:"created_at"`
}

type ciCheckJob struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
}

func ciID(raw string) (int64, bool) {
	n, err := strconv.ParseInt(raw, 10, 64)
	return n, err == nil && n > 0 && raw == strconv.FormatInt(n, 10)
}

func readGitHubChecks(api ciRead, inv domain.Invocation, repository string, started time.Time) (domain.Result, error) {
	pr, validPR := ciID(inv.PathParams["pull_number"])
	workflow, validWorkflow := ciID(inv.Query["workflow_id"])
	kind, explicit := inv.Query["candidate_kind"]
	if !validPR || !validWorkflow || (explicit && kind != "merge_group" && kind != "push") {
		return domain.Result{}, domain.ErrOperation
	}
	base := "/repos/" + repository
	prPath := base + "/pulls/" + inv.PathParams["pull_number"]
	var pull ciPull
	if err := api(prPath, &pull); err != nil {
		return domain.Result{}, err
	}
	if pull.Number != pr || pull.State != "open" || pull.Changed < 1 || pull.Changed > 8 ||
		pull.Base.Repo.ID < 1 || pull.Base.Repo.Name != repository || pull.Head.Repo != pull.Base.Repo ||
		!ciCommit.MatchString(pull.Base.SHA) || !ciCommit.MatchString(pull.Head.SHA) || pull.Head.SHA == pull.Base.SHA ||
		pull.Base.Branch == "" || !strings.HasPrefix(pull.Head.Branch, "lumo/review-") || len(pull.Head.Branch) > 200 {
		return domain.Result{}, fmt.Errorf("CI requires the same open controlled repository pull request")
	}
	var group ciQueueCandidate
	var err error
	if kind == "merge_group" {
		group, err = ciMergeGroup(api, base, pull)
		if err != nil {
			return domain.Result{}, err
		}
	}
	files, err := ciChanges(api, base, pull, group)
	if err != nil {
		return domain.Result{}, err
	}

	// A pull_request event may check out a different synthetic commit.
	// A push check can never satisfy a merge_group requirement, or vice versa.
	readRun := func() (ciRun, error) { return latestCIRun(api, base, pull.Head, workflow, group) }
	run, err := readRun()
	if err != nil {
		return domain.Result{}, err
	}
	jobs := []ciCheckJob{}
	runID := ""
	if run.ID != 0 {
		runID = strconv.FormatInt(run.ID, 10)
		jobs, err = ciAttemptJobs(api, base, run)
		if err != nil {
			return domain.Result{}, err
		}
	}
	// Neither the PR nor the latest attempt may have changed during collection.
	// An incomplete observation is not a successful check.
	last, err := readRun()
	if err != nil {
		return domain.Result{}, err
	}
	var current ciPull
	if err = api(prPath, &current); err != nil {
		return domain.Result{}, err
	}
	if last != run || current != pull {
		return domain.Result{}, fmt.Errorf("CI candidate or latest attempt changed during verification")
	}
	checks := map[string]any{
		"repository": repository, "repository_id": strconv.FormatInt(pull.Base.Repo.ID, 10),
		"pull_number": inv.PathParams["pull_number"], "workflow_id": inv.Query["workflow_id"],
		"base_branch": pull.Base.Branch, "head_branch": pull.Head.Branch,
		"base_sha": pull.Base.SHA, "head_sha": pull.Head.SHA, "tested_sha": run.SHA,
		"files": files, "run_id": runID, "run_attempt": run.Attempt, "status": run.Status, "conclusion": run.Conclusion, "jobs": jobs,
	}
	if explicit {
		checks["candidate_kind"] = kind
	}
	if kind == "merge_group" {
		currentGroup, err := ciMergeGroup(api, base, current)
		if err != nil {
			return domain.Result{}, err
		}
		if currentGroup != group {
			return domain.Result{}, fmt.Errorf("CI merge queue changed during verification")
		}
		checks["merge_group_sha"] = group.SHA
		checks["merge_group_ref"] = group.Ref
		checks["queue_entry_id"] = group.EntryID
	}
	body, err := json.Marshal(checks)
	if err != nil || len(body) > 64000 {
		return domain.Result{}, domain.ErrTooLarge
	}
	return domain.Result{Status: 200, Body: body, Encoding: domain.EncodingJSON, ContentType: "application/json", DurationMS: time.Since(started).Milliseconds(), Redacted: true}, nil
}

func latestCIRun(api ciRead, base string, head ciRef, workflow int64, group ciQueueCandidate) (ciRun, error) {
	event := "push"
	if group.SHA != "" {
		event = "merge_group"
		head.Branch = strings.TrimPrefix(group.Ref, "refs/heads/")
		head.SHA = group.SHA
	}
	query := url.Values{"branch": {head.Branch}, "head_sha": {head.SHA}, "event": {event}, "per_page": {"100"}, "exclude_pull_requests": {"true"}}
	var list struct {
		Total *int    `json:"total_count"`
		Runs  []ciRun `json:"workflow_runs"`
	}
	if err := api(base+"/actions/workflows/"+strconv.FormatInt(workflow, 10)+"/runs?"+query.Encode(), &list); err != nil {
		return ciRun{}, err
	}
	if list.Total == nil || list.Runs == nil || *list.Total != len(list.Runs) || len(list.Runs) > 100 {
		return ciRun{}, fmt.Errorf("incomplete workflow run listing")
	}
	seenIDs, seenNumbers := map[int64]bool{}, map[int64]bool{}
	var latest ciRun
	for _, run := range list.Runs {
		if run.ID < 1 || seenIDs[run.ID] || run.Number < 1 || seenNumbers[run.Number] || run.Attempt < 1 || run.Workflow != workflow ||
			run.Repo != head.Repo || run.HeadRepo != head.Repo || run.Event != event || run.Branch != head.Branch || run.SHA != head.SHA ||
			run.Status == "" || (run.Status == "completed" && run.Conclusion == "") {
			return ciRun{}, fmt.Errorf("CI workflow identity or status mismatch")
		}
		seenIDs[run.ID], seenNumbers[run.Number] = true, true
		if event == "merge_group" {
			created, err := time.Parse(time.RFC3339, run.CreatedAt)
			if err != nil {
				return ciRun{}, fmt.Errorf("CI merge queue run creation time missing")
			}
			if created.Before(group.EnqueuedAt) {
				continue
			}
		}
		if run.Number > latest.Number {
			latest = run
		}
	}
	return latest, nil
}

func ciAttemptJobs(api ciRead, base string, run ciRun) ([]ciCheckJob, error) {
	var list struct {
		Total *int `json:"total_count"`
		Jobs  []struct {
			ID         int64  `json:"id"`
			RunID      int64  `json:"run_id"`
			Attempt    *int   `json:"run_attempt"`
			SHA        string `json:"head_sha"`
			Name       string `json:"name"`
			Status     string `json:"status"`
			Conclusion string `json:"conclusion"`
		} `json:"jobs"`
	}
	path := fmt.Sprintf("%s/actions/runs/%d/attempts/%d/jobs?per_page=100", base, run.ID, run.Attempt)
	if err := api(path, &list); err != nil {
		return nil, err
	}
	if list.Total == nil || list.Jobs == nil || *list.Total != len(list.Jobs) || len(list.Jobs) > 100 {
		return nil, fmt.Errorf("incomplete CI attempt job listing")
	}
	jobs := make([]ciCheckJob, 0, len(list.Jobs))
	ids, names := map[int64]bool{}, map[string]bool{}
	for _, job := range list.Jobs {
		if job.ID < 1 || ids[job.ID] || job.RunID != run.ID || job.SHA != run.SHA || (job.Attempt != nil && *job.Attempt != run.Attempt) ||
			job.Name == "" || len(job.Name) > 500 || names[job.Name] || job.Status == "" || job.Status == "completed" && job.Conclusion == "" {
			return nil, fmt.Errorf("CI attempt job identity or status mismatch")
		}
		ids[job.ID], names[job.Name] = true, true
		jobs = append(jobs, ciCheckJob{ID: strconv.FormatInt(job.ID, 10), Name: job.Name, Status: job.Status, Conclusion: job.Conclusion})
	}
	return jobs, nil
}
