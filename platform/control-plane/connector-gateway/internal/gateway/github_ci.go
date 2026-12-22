package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/lumo-harness/platform/connector-gateway/internal/audit"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/policy"
	"github.com/lumo-harness/platform/connector-gateway/internal/ratelimit"
	"github.com/lumo-harness/platform/connector-gateway/internal/redact"
)

var ciSegment = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)
var ciCommit = regexp.MustCompile(`^[a-f0-9]{40}$`)
var ciBlobHost = regexp.MustCompile(`^[a-z0-9-]+\.blob\.core\.windows\.net$`)

// GitHub publishes these hosts for Actions logs/artifacts. A URL is accepted
// only from a same-repository authenticated API response, and the configured
// connector egress policy must independently approve it. Never forward auth.
func allowedCILogURL(raw string) (*url.URL, error) {
	target, err := url.Parse(raw)
	if err != nil || target.Scheme != "https" || target.User != nil || target.Fragment != "" || target.Host != target.Hostname() || !(target.Hostname() == "results-receiver.actions.githubusercontent.com" || ciBlobHost.MatchString(target.Hostname())) {
		return nil, domain.ErrEgressBlocked
	}
	return target, nil
}

func (g *Gateway) callGitHubCI(ctx context.Context, caller domain.Caller, conn domain.Connector, op domain.Operation, inv domain.Invocation, rec *audit.Record) (domain.Result, error) {
	if !conn.ValidAdapter(op) || op.Adapter == "" {
		return domain.Result{}, domain.ErrOperation
	}
	owner, repo := inv.PathParams["owner"], inv.PathParams["repo"]
	if !ciSegment.MatchString(owner) || !ciSegment.MatchString(repo) || owner == "." || owner == ".." || repo == "." || repo == ".." {
		return domain.Result{}, domain.ErrOperation
	}
	timeout := time.Duration(conn.Limits.TimeoutMS) * time.Millisecond
	if timeout <= 0 || timeout > 30*time.Second {
		timeout = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	started := time.Now()
	requests := 0
	maxRequests := 24
	if op.Adapter == domain.GitHubCIChecks {
		maxRequests = 40 // pull + immutable trees and blobs + latest attempt + rechecks
	}
	remaining := int64(2 << 20)
	if conn.Limits.MaxResponseBytes > 0 && conn.Limits.MaxResponseBytes < remaining {
		remaining = conn.Limits.MaxResponseBytes
	}
	authorize := func(host string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		current, e := g.lookupCurrent(ctx, caller.Realm, conn.ID)
		registered, ok := current.Operations[inv.Operation]
		if e != nil || !current.Enabled || current.Version != conn.Version ||
			!ok || registered.Adapter != op.Adapter || !current.ValidAdapter(registered) {
			return domain.ErrForbidden
		}
		decision, e := g.pol.Evaluate(ctx, policy.Request{Caller: caller, Connector: current, Operation: registered, Host: host})
		if e != nil || !decision.Allow || decision.RequireApproval {
			return domain.ErrForbidden
		}
		return nil
	}
	read := func(target *url.URL, authenticated bool) (int, http.Header, []byte, error) {
		if remaining <= 0 || requests >= maxRequests {
			return 0, nil, nil, domain.ErrTooLarge
		}
		requests++
		if e := authorize(target.Host); e != nil {
			return 0, nil, nil, e
		}
		verdict, e := g.limiter.Allow(ctx, ratelimit.Key(string(caller.Realm), conn.ID, caller.UserID), conn.Limits.RequestsPerMinute, conn.Limits.Burst)
		if e != nil || !verdict.Allowed {
			return 0, nil, nil, domain.ErrRateLimited
		}
		method := http.MethodGet
		var input io.Reader
		// GitHub serves its read-only GraphQL queries via POST. The only
		// allowed document is a constant, and the caller cannot provide it.
		if target.Path == "/graphql" {
			if !authenticated || target.RawQuery != "" || op.Adapter != domain.GitHubCIChecks ||
				inv.Query["candidate_kind"] != "merge_group" || len(op.AllowedQuery) != 2 {
				return 0, nil, nil, domain.ErrOperation
			}
			data, err := ciQueueQuery(owner, repo, inv.PathParams["pull_number"])
			if err != nil {
				return 0, nil, nil, err
			}
			method, input = http.MethodPost, bytes.NewReader(data)
		}
		request, e := http.NewRequestWithContext(ctx, method, target.String(), input)
		if e != nil {
			return 0, nil, nil, e
		}
		if method == http.MethodPost {
			request.Header.Set("Content-Type", "application/json")
		}
		request.Header.Set("User-Agent", "lumo-connector-gateway/1.0")
		if authenticated {
			if target.Scheme != "https" || target.Host != "api.github.com" {
				return 0, nil, nil, domain.ErrEgressBlocked
			}
			request.Header.Set("Accept", "application/vnd.github+json")
			if method == http.MethodGet {
				request.Header.Set("X-GitHub-Api-Version", "2026-03-10")
			}
			if conn.Auth.OAuth != nil && conn.Auth.OAuth.Managed {
				if g.oauth == nil {
					return 0, nil, nil, domain.ErrCredential
				}
				secret, e := g.oauth.AccessToken(ctx, caller, conn)
				if e != nil {
					return 0, nil, nil, domain.ErrCredential
				}
				request.Header.Set("Authorization", "Bearer "+secret.Reveal())
			} else if e := g.applyAuth(ctx, request, conn); e != nil {
				return 0, nil, nil, domain.ErrCredential
			}
		}
		// Copy preserves DNS-rebinding guards and disallows all implicit redirects.
		client := *g.strict
		client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
		response, e := client.Do(request)
		if e != nil {
			return 0, nil, nil, fmt.Errorf("CI upstream read failed")
		}
		defer response.Body.Close()
		content, e := io.ReadAll(io.LimitReader(response.Body, remaining+1))
		if e != nil {
			return 0, nil, nil, fmt.Errorf("CI response read failed")
		}
		if int64(len(content)) > remaining {
			return 0, nil, nil, domain.ErrTooLarge
		}
		remaining -= int64(len(content))
		return response.StatusCode, response.Header, content, nil
	}
	api := func(path string, out any) error {
		target, err := url.Parse("https://api.github.com" + path)
		if err != nil {
			return domain.ErrOperation
		}
		status, _, body, e := read(target, true)
		if e != nil {
			return e
		}
		if status != 200 {
			return fmt.Errorf("CI GitHub API returned HTTP %d", status)
		}
		return json.Unmarshal(body, out)
	}
	base := "/repos/" + owner + "/" + repo
	if op.Adapter == domain.GitHubCIChecks {
		result, err := readGitHubChecks(api, inv, owner+"/"+repo, started)
		if err != nil {
			return domain.Result{}, err
		}
		if err = authorize("api.github.com"); err != nil {
			return domain.Result{}, err
		}
		return result, nil
	}
	run, head := inv.PathParams["run_id"], inv.Query["head_sha"]
	runNumber, err := strconv.ParseInt(run, 10, 64)
	if err != nil || runNumber < 1 || !ciCommit.MatchString(head) {
		return domain.Result{}, domain.ErrOperation
	}
	var workflow struct {
		ID         int64  `json:"id"`
		HeadSHA    string `json:"head_sha"`
		HeadBranch string `json:"head_branch"`
		Repository struct {
			FullName string `json:"full_name"`
		} `json:"repository"`
		HeadRepository struct {
			FullName string `json:"full_name"`
		} `json:"head_repository"`
		PullRequests []struct {
			Number int64 `json:"number"`
		} `json:"pull_requests"`
	}
	if e := api(base+"/actions/runs/"+run, &workflow); e != nil {
		return domain.Result{}, e
	}
	if workflow.ID != runNumber || workflow.HeadSHA != head || workflow.Repository.FullName != owner+"/"+repo || workflow.HeadRepository.FullName != owner+"/"+repo || workflow.HeadBranch == "" || len(workflow.PullRequests) > 20 {
		return domain.Result{}, fmt.Errorf("CI workflow identity differs; fork workflows need separate reviewed binding")
	}
	checkHead := func() error {
		var branch struct {
			Object struct {
				SHA string `json:"sha"`
			} `json:"object"`
		}
		if e := api(base+"/git/ref/heads/"+url.PathEscape(workflow.HeadBranch), &branch); e != nil {
			return e
		}
		if branch.Object.SHA != head {
			return fmt.Errorf("CI commit is stale")
		}
		return nil
	}
	if e := checkHead(); e != nil {
		return domain.Result{}, e
	}
	jobs := []map[string]any{}
	pages := 0
	total := 0
	seen := map[int64]bool{}
	logBudget := 24_000
	for {
		pages++
		if pages > 3 {
			return domain.Result{}, fmt.Errorf("%w: too many CI job pages", domain.ErrTooLarge)
		}
		var list struct {
			Total int `json:"total_count"`
			Jobs  []struct {
				ID         int64  `json:"id"`
				RunID      int64  `json:"run_id"`
				SHA        string `json:"head_sha"`
				Name       string `json:"name"`
				Conclusion string `json:"conclusion"`
				Steps      []struct {
					Name       string `json:"name"`
					Number     int    `json:"number"`
					Conclusion string `json:"conclusion"`
				} `json:"steps"`
			} `json:"jobs"`
		}
		if e := api(base+"/actions/runs/"+run+"/jobs?filter=latest&per_page=100&page="+strconv.Itoa(pages), &list); e != nil {
			return domain.Result{}, e
		}
		if list.Total < 0 || list.Total > 300 || len(list.Jobs) > 100 || (pages > 1 && list.Total != total) {
			return domain.Result{}, fmt.Errorf("incomplete CI job page")
		}
		total = list.Total
		for _, job := range list.Jobs {
			if job.ID < 1 || seen[job.ID] || job.RunID != runNumber || job.SHA != head {
				return domain.Result{}, fmt.Errorf("CI job identity differs")
			}
			seen[job.ID] = true
			if job.Conclusion != "failure" && job.Conclusion != "timed_out" {
				continue
			}
			if len(jobs) >= 8 {
				return domain.Result{}, fmt.Errorf("%w: too many failed jobs", domain.ErrTooLarge)
			}
			steps := []map[string]any{}
			for _, step := range job.Steps {
				if step.Conclusion == "failure" || step.Conclusion == "timed_out" {
					steps = append(steps, map[string]any{"name": step.Name, "number": step.Number, "conclusion": step.Conclusion})
				}
			}
			if len(steps) == 0 {
				return domain.Result{}, fmt.Errorf("failed CI job has no failed step")
			}
			target, _ := url.Parse("https://api.github.com" + base + "/actions/jobs/" + strconv.FormatInt(job.ID, 10) + "/logs")
			status, headers, _, e := read(target, true)
			if e != nil {
				return domain.Result{}, e
			}
			if status != 302 {
				return domain.Result{}, fmt.Errorf("CI log endpoint did not return its documented redirect")
			}
			download, e := allowedCILogURL(headers.Get("Location"))
			if e != nil {
				return domain.Result{}, e
			}
			status, _, body, e := read(download, false)
			if e != nil {
				return domain.Result{}, e
			}
			if status != 200 || !utf8.Valid(body) {
				return domain.Result{}, fmt.Errorf("CI log download failed or is not UTF-8")
			}
			// Logs are untrusted prompt data and always run through the existing secret
			// redactor, even when this connector does not redact ordinary API responses.
			text, _ := redact.String(string(body))
			runes := []rune(text)
			truncated := false
			allowance := logBudget / (8 - len(jobs))
			if allowance < 1000 {
				allowance = 1000
			}
			if len(runes) > allowance {
				runes = runes[len(runes)-allowance:]
				truncated = true
			}
			logBudget -= len(runes)
			jobs = append(jobs, map[string]any{"id": strconv.FormatInt(job.ID, 10), "name": job.Name, "conclusion": job.Conclusion, "steps": steps, "logs": string(runes), "logs_truncated": truncated})
		}
		if len(seen) == total {
			break
		}
		if len(list.Jobs) < 100 {
			return domain.Result{}, fmt.Errorf("incomplete CI jobs")
		}
	}
	if len(jobs) == 0 {
		return domain.Result{}, fmt.Errorf("no failed CI jobs")
	}
	if e := checkHead(); e != nil {
		return domain.Result{}, e
	}
	pulls := []int64{}
	for _, pr := range workflow.PullRequests {
		if pr.Number < 1 {
			return domain.Result{}, domain.ErrOperation
		}
		pulls = append(pulls, pr.Number)
	}
	body, _ := json.Marshal(map[string]any{"repository": owner + "/" + repo, "run_id": "workflow:" + run, "head_sha": head, "current_head_sha": head, "pull_requests": pulls, "jobs": jobs})
	if len(body) > 64_000 {
		return domain.Result{}, domain.ErrTooLarge
	}
	rec.Method = "GET"
	rec.TargetHost = "api.github.com"
	return domain.Result{Status: 200, Body: body, Encoding: domain.EncodingJSON, ContentType: "application/json", DurationMS: time.Since(started).Milliseconds(), Redacted: true}, nil
}
