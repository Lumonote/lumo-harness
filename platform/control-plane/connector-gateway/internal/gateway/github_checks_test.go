package gateway

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
)

func checksFixture(transport roundTrip) (*Gateway, *effectRegistry, domain.Caller, domain.Invocation) {
	g, reg, _, caller, _ := effectGateway(transport)
	reg.conn.Protocol = domain.ProtocolREST
	reg.conn.BaseURL = "https://api.github.com"
	reg.conn.Auth = domain.Auth{Kind: domain.AuthBearer, CredentialRef: "vault:github"}
	g.creds = ciCredentials{}
	op := domain.Operation{Name: "get_ci_checks", Adapter: domain.GitHubCIChecks, Method: "GET", Path: "/repos/{owner}/{repo}/pulls/{pull_number}", AllowedQuery: []string{"workflow_id"}}
	reg.conn.Operations = map[string]domain.Operation{op.Name: op}
	caller.ProjectID = "test"
	return g, reg, caller, domain.Invocation{ConnectorID: reg.conn.ID, Operation: op.Name, ExpectedAdapter: domain.GitHubCIChecks, ExpectedConnectorVersion: 1, PathParams: map[string]string{"owner": "org", "repo": "repo", "pull_number": "12"}, Query: map[string]string{"workflow_id": "45"}}
}

func TestGitHubChecksCannotSelectEvidenceOrUnpinnedAdapter(t *testing.T) {
	cases := map[string]func(*domain.Invocation, *domain.Operation, *domain.Caller){
		"unpinned":        func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) { i.ExpectedConnectorVersion = 0 },
		"version":         func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) { i.ExpectedConnectorVersion = 2 },
		"missing-adapter": func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) { i.ExpectedAdapter = "" },
		"wrong-adapter":   func(_ *domain.Invocation, o *domain.Operation, _ *domain.Caller) { o.Adapter = "" },
		"write":           func(_ *domain.Invocation, o *domain.Operation, _ *domain.Caller) { o.Write = true },
		"method":          func(_ *domain.Invocation, o *domain.Operation, _ *domain.Caller) { o.Method = "POST" },
		"body": func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) {
			i.Body = json.RawMessage(`{"conclusion":"success"}`)
		},
		"manual-run": func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) { i.Query["run_id"] = "123" },
		"legacy-queue": func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) {
			i.Query["candidate_kind"] = "merge_group"
		},
		"unknown-kind": func(i *domain.Invocation, o *domain.Operation, _ *domain.Caller) {
			o.AllowedQuery = []string{"workflow_id", "candidate_kind"}
			i.Query["candidate_kind"] = "pull_request"
		},
		"user-supplied-group": func(i *domain.Invocation, o *domain.Operation, _ *domain.Caller) {
			o.AllowedQuery = []string{"workflow_id", "candidate_kind"}
			i.Query["candidate_kind"], i.Query["merge_group_sha"] = "merge_group", strings.Repeat("c", 40)
		},
		"idempotency":   func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) { i.IdempotencyKey = "replay" },
		"unauthorized":  func(_ *domain.Invocation, _ *domain.Operation, c *domain.Caller) { c.Roles = []string{"ungranted"} },
		"workflow-path": func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) { i.Query["workflow_id"] = "../x" },
		"invalid-pr":    func(i *domain.Invocation, _ *domain.Operation, _ *domain.Caller) { i.PathParams["pull_number"] = "0" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			g, reg, caller, inv := checksFixture(func(*http.Request) (*http.Response, error) { t.Fatal("unexpected outgoing request"); return nil, nil })
			op := reg.conn.Operations[inv.Operation]
			mutate(&inv, &op, &caller)
			reg.conn.Operations[inv.Operation] = op
			if _, err := g.Invoke(context.Background(), caller, inv); err == nil {
				t.Fatal("accepted invalid verification")
			}
		})
	}
}

func TestGitHubChecksBindExactFilesAndLatestAttempt(t *testing.T) {
	const (
		// Values below are from git hash-object over (old|new) file plus a
		// newline and the corresponding src/result.txt Git trees.
		oldRoot = "2cad6f5dbaab922f41db64ee97daec9a1864715f"
		oldLeaf = "26cb14040d0409caf38ae44020092e897977277e"
		oldBlob = "0d30f1c3752decd1663cf9e66daf69b3bff712a7"
		newRoot = "19cda39b2a35c7e8632f39bcc02110217c100361"
		newLeaf = "700511432d1868f8ae07bac865087c75db7db84a"
		newBlob = "fa49b077972391ad58037050f2a75f74e3671e92"
	)
	modes := []string{
		"pass", "no-run", "failed", "pending", "no-jobs",
		"stale-head", "stale-base", "new-attempt", "wrong-workflow", "wrong-repo",
		"fork", "wrong-event", "missing-files", "truncated-tree", "wrong-blob", "wrong-parent",
		"wrong-job", "prior-attempt", "partial-jobs", "duplicate-name", "partial-runs",
		"redirect", "timeout", "revoked", "revoked-at-end", "large",
		"group-pass", "group-no-run", "group-old-run", "group-no-jobs", "group-failed",
		"group-pending", "group-new-attempt", "group-prior-attempt", "group-duplicate-name",
		"group-wrong-event", "group-wrong-workflow", "group-wrong-repo", "group-stale-head",
		"group-use-pr", "group-use-push", "group-changed-entry", "group-changed-ref",
		"group-wrong-parent", "group-overwritten-file", "group-workflow-tree",
		"group-partial-graphql", "group-dequeued", "group-revoked-at-end",
	}
	for _, mode := range modes {
		t.Run(mode, func(t *testing.T) {
			group := strings.HasPrefix(mode, "group-")
			mode := strings.TrimPrefix(mode, "group-")
			repo := ciRepo{ID: 7, Name: "org/repo"}
			base, head := strings.Repeat("a", 40), strings.Repeat("b", 40)
			pull := ciPull{Number: 12, State: "open", Changed: 1, Base: ciRef{Repo: repo, SHA: base, Branch: "main"}, Head: ciRef{Repo: repo, SHA: head, Branch: "lumo/review-123"}}
			run := ciRun{ID: 101, Workflow: 45, Number: 12, Attempt: 2, Repo: repo, HeadRepo: repo, SHA: head, Branch: pull.Head.Branch, Event: "push", Status: "completed", Conclusion: "success"}
			tested := head
			branch := "gh-readonly-queue/main/pr-12-" + base
			workflowTree := queueWorkflowTree(newLeaf)
			if group {
				tested = strings.Repeat("d", 40)
				run.Event, run.SHA, run.Branch = "merge_group", tested, branch
				run.CreatedAt = "2026-11-01T00:04:01Z"
			}
			var live *effectRegistry
			var pulls, runs, jobs, graphs, refs int
			g, reg, caller, inv := checksFixture(func(r *http.Request) (*http.Response, error) {
				if r.Header.Get("Authorization") != "Bearer github-test-secret" || r.URL.Host != "api.github.com" || r.URL.Scheme != "https" {
					t.Fatalf("bad request %s %s", r.Method, r.URL)
				}
				jsonResponse := func(v any) (*http.Response, error) {
					b, err := json.Marshal(v)
					if err != nil {
						t.Fatal(err)
					}
					return response(string(b))
				}
				const path = "/repos/org/repo"
				if group && r.URL.Path == "/graphql" {
					graphs++
					requireQueueDocument(t, r)
					id := "MQE_abc"
					if graphs > 1 && mode == "changed-entry" {
						id = "MQE_new"
					}
					doc := queueDocument(pull, tested, id)
					if mode == "partial-graphql" {
						doc.Errors = []json.RawMessage{json.RawMessage(`{"message":"private"}`)}
					}
					if graphs > 1 && mode == "dequeued" {
						doc.Data.Repository.Pull.InQueue = false
					}
					return jsonResponse(doc)
				}
				if r.Method != "GET" || r.Body != nil {
					t.Fatalf("expected a bodyless GET for %s", r.URL)
				}
				if group && r.URL.Path == path+"/git/matching-refs/heads/gh-readonly-queue/main/pr-12-" {
					refs++
					value := tested
					if refs > 1 && mode == "changed-ref" {
						value = head
					}
					return response(fmt.Sprintf(`[{"ref":"refs/heads/%s","object":{"type":"commit","sha":%q}}]`, branch, value))
				}
				if group && r.URL.Path == path+"/git/commits/"+tested {
					tree, parent := newRoot, base
					switch mode {
					case "overwritten-file":
						tree = oldRoot
					case "wrong-parent":
						parent = head
					case "workflow-tree":
						tree = workflowTree.SHA
					}
					return response(fmt.Sprintf(`{"sha":%q,"tree":{"sha":%q},"parents":[{"sha":%q}]}`, tested, tree, parent))
				}
				if group && mode == "workflow-tree" && r.URL.Path == path+"/git/trees/"+workflowTree.SHA {
					return jsonResponse(workflowTree)
				}
				switch r.URL.Path {
				case path + "/pulls/12":
					pulls++
					if mode == "redirect" {
						return &http.Response{StatusCode: 302, Header: http.Header{"Location": {"https://other.invalid"}}, Body: io.NopCloser(strings.NewReader(""))}, nil
					}
					if mode == "timeout" {
						<-r.Context().Done()
						return nil, r.Context().Err()
					}
					if mode == "revoked" || (mode == "revoked-at-end" && pulls == 2) {
						live.conn.Enabled = false
					}
					if mode == "large" {
						return response(strings.Repeat("x", 2<<20+1))
					}
					if mode == "fork" {
						pull.Head.Repo.ID++
					}
					if mode == "missing-files" {
						pull.Changed = 2
					}
					if pulls > 1 && mode == "stale-head" {
						pull.Head.SHA = strings.Repeat("c", 40)
					}
					if pulls > 1 && mode == "stale-base" {
						pull.Base.SHA = strings.Repeat("c", 40)
					}
					return jsonResponse(pull)
				case path + "/git/commits/" + base:
					return response(fmt.Sprintf(`{"sha":%q,"tree":{"sha":%q}}`, base, oldRoot))
				case path + "/git/commits/" + head:
					parent := base
					if mode == "wrong-parent" && !group {
						parent = head
					}
					return response(fmt.Sprintf(`{"sha":%q,"tree":{"sha":%q},"parents":[{"sha":%q}]}`, head, newRoot, parent))
				case path + "/git/trees/" + oldRoot, path + "/git/trees/" + newRoot, path + "/git/trees/" + oldLeaf, path + "/git/trees/" + newLeaf:
					sha := strings.TrimPrefix(r.URL.Path, path+"/git/trees/")
					next := map[string]string{oldRoot: oldLeaf, oldLeaf: oldBlob, newRoot: newLeaf, newLeaf: newBlob}[sha]
					entry := ciEntry{Name: "src", Type: "tree", Mode: "040000", SHA: next}
					if sha == oldLeaf || sha == newLeaf {
						entry = ciEntry{Name: "result.txt", Type: "blob", Mode: "100644", SHA: next}
					}
					return jsonResponse(map[string]any{"sha": sha, "tree": []ciEntry{entry}, "truncated": mode == "truncated-tree"})
				case path + "/git/blobs/" + oldBlob, path + "/git/blobs/" + newBlob:
					sha := strings.TrimPrefix(r.URL.Path, path+"/git/blobs/")
					content := "old file\n"
					if sha == newBlob && mode != "wrong-blob" {
						content = "new file\n"
					}
					return jsonResponse(map[string]any{"sha": sha, "size": len(content), "encoding": "base64", "content": base64.StdEncoding.EncodeToString([]byte(content))})
				case path + "/actions/workflows/45/runs":
					runs++
					expectedEvent := "push"
					if group {
						expectedEvent = "merge_group"
					}
					if q := r.URL.Query(); q.Get("event") != expectedEvent || q.Get("branch") != run.Branch || q.Get("head_sha") != tested {
						t.Fatalf("incorrect run filter %s", r.URL)
					}
					if mode == "no-run" {
						return response(`{"total_count":0,"workflow_runs":[]}`)
					}
					prior := run
					prior.ID, prior.Number = 99, 11
					if mode == "new-attempt" && runs > 1 {
						run.Attempt++
					}
					if mode == "wrong-workflow" {
						run.Workflow++
					}
					if mode == "wrong-repo" {
						run.HeadRepo.ID++
					}
					if mode == "wrong-event" {
						run.Event = "pull_request"
					}
					if mode == "use-push" {
						run.Event = "push"
					}
					if mode == "use-pr" {
						run.SHA = head
					}
					if mode == "old-run" {
						run.CreatedAt, prior.CreatedAt = "2026-10-30T00:00:00Z", "2026-10-29T00:00:00Z"
					}
					if mode == "pending" {
						run.Status = "in_progress"
						run.Conclusion = ""
					}
					if mode == "failed" {
						run.Conclusion = "failure"
					}
					count := 2
					if mode == "partial-runs" {
						count = 3
					}
					return jsonResponse(map[string]any{"total_count": count, "workflow_runs": []ciRun{prior, run}})
				case path + "/actions/runs/101/attempts/2/jobs":
					jobs++
					job := map[string]any{"id": 1001, "run_id": 101, "run_attempt": 2, "head_sha": tested, "name": "test", "status": run.Status, "conclusion": run.Conclusion}
					if mode == "wrong-job" {
						job["head_sha"] = base
					}
					if mode == "prior-attempt" {
						job["run_attempt"] = 1
					}
					data := []map[string]any{job}
					if mode == "no-jobs" {
						data = []map[string]any{}
					}
					if mode == "duplicate-name" {
						data = append(data, map[string]any{"id": 1002, "run_id": 101, "head_sha": tested, "name": "test", "status": "completed", "conclusion": "success"})
					}
					count := len(data)
					if mode == "partial-jobs" {
						count++
					}
					return jsonResponse(map[string]any{"total_count": count, "jobs": data})
				default:
					t.Fatalf("unexpected GitHub endpoint %s", r.URL)
					return nil, nil
				}
			})
			live = reg
			if group {
				op := reg.conn.Operations[inv.Operation]
				op.AllowedQuery = []string{"workflow_id", "candidate_kind"}
				reg.conn.Operations[inv.Operation] = op
				inv.Query["candidate_kind"] = "merge_group"
			}
			if mode == "timeout" {
				reg.conn.Limits.TimeoutMS = 10
			}
			result, err := g.Invoke(context.Background(), caller, inv)
			switch mode {
			case "pass", "pending", "failed", "no-run", "no-jobs", "old-run":
				if err != nil {
					t.Fatal(err)
				}
			default:
				if err == nil || result.OperationContract != nil || len(result.Body) > 0 {
					t.Fatalf("invalid checks returned %+v", result)
				}
				if mode == "revoked" && !errors.Is(err, domain.ErrForbidden) {
					t.Fatal(err)
				}
				return
			}
			if c := result.OperationContract; c == nil || c.Adapter != domain.GitHubCIChecks || c.Effect != "read" || c.ConnectorVersion != 1 || c.Operation != inv.Operation || c.ConnectorID != "c" {
				t.Fatalf("contract %v", c)
			}
			var data map[string]any
			if err := json.Unmarshal(result.Body, &data); err != nil {
				t.Fatal(err)
			}
			if pulls != 2 || runs != 2 || data["base_sha"] != base || data["head_sha"] != head || data["repository_id"] != "7" || data["workflow_id"] != "45" || data["pull_number"] != "12" || data["head_branch"] != pull.Head.Branch || data["base_branch"] != "main" {
				t.Fatalf("identity mismatch %+v", data)
			}
			gotFiles := data["files"].([]any)
			if len(gotFiles) != 1 {
				t.Fatal(gotFiles)
			}
			f := gotFiles[0].(map[string]any)
			if f["path"] != "src/result.txt" || f["before_sha256"] != "c3de8104ca64edea31dc31ea80ff55b40f46df73231a64adfbebfcd241f0b002" || f["after_sha256"] != "0f15384d18789b1ebf3043dc7b6bc27273c8576373fbeb6f3e15854b588141c0" || len(f) != 3 {
				t.Fatal(f)
			}
			gotJobs := data["jobs"].([]any)
			if group && (graphs != 2 || refs != 2 || data["candidate_kind"] != "merge_group" ||
				data["queue_entry_id"] != "MQE_abc" || data["merge_group_ref"] != "refs/heads/"+branch || data["merge_group_sha"] != tested) {
				t.Fatalf("group binding mismatch: %+v", data)
			}
			if !group && (data["candidate_kind"] != nil || data["queue_entry_id"] != nil) {
				t.Fatal("legacy push contract changed")
			}
			if mode == "no-run" || mode == "old-run" {
				if jobs != 0 || len(gotJobs) != 0 || data["tested_sha"] != "" || data["run_attempt"] != float64(0) || data["run_id"] != "" {
					t.Fatal(data)
				}
				return
			}
			if jobs != 1 || data["tested_sha"] != tested || data["run_attempt"] != float64(2) || data["run_id"] != "101" || data["status"] != run.Status || data["conclusion"] != run.Conclusion {
				t.Fatal(data)
			}
			if mode == "no-jobs" {
				if len(gotJobs) != 0 {
					t.Fatal(data)
				}
				return
			}
			if len(gotJobs) != 1 || gotJobs[0].(map[string]any)["id"] != "1001" || gotJobs[0].(map[string]any)["name"] != "test" {
				t.Fatal(data)
			}
		})
	}
}
