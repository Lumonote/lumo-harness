package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func TestCandidateReadPinsGatewayContractAndIdentity(t *testing.T) {
	f := domain.CandidateFile{Path: "src/app.ts", Before: strings.Repeat("a", 64), After: strings.Repeat("b", 64)}
	target := domain.CandidateTarget{
		Realm: "r", Project: "p", Repository: "org/repo", RepositoryID: "12", Pull: "9", Workflow: "7", Connector: "source", ConnectorVersion: 2,
		Base: strings.Repeat("c", 40), BaseBranch: "main", HeadBranch: "lumo/review-123", Jobs: []string{"check"}, Files: map[string]domain.CandidateFile{f.Path: f}, Revision: "2", Required: true,
	}
	actor := caller{userID: "reviewer", realm: "r", roles: map[string]bool{"developer": true}}
	head := strings.Repeat("b", 40)
	for _, tc := range []struct {
		mode, want string
		invokes    int32
	}{
		{"valid", "passed", 1}, {"merge", "passed", 1}, {"legacy-for-merge", "unverified", 1}, {"denied", "forbidden", 0}, {"redirect", "unverified", 0}, {"registered-write", "unverified", 0},
		{"legacy-adapter", "unverified", 0}, {"wrong-contract", "unverified", 1}, {"stale", "stale", 1}, {"new-attempt", "pending", 1}, {"no-job", "unverified", 1},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			candidate := target
			merge := tc.mode == "merge" || tc.mode == "legacy-for-merge"
			if merge {
				candidate.Kind = "merge_group"
			}
			var invokes atomic.Int32
			gw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				for k, v := range map[string]string{"Authorization": "Bearer fixture", "X-Lumo-Realm": "r", "X-Lumo-User": "reviewer", "X-Lumo-Project": "p", "X-Lumo-Roles": "developer", "X-Lumo-Component": "governance"} {
					if r.Header.Get(k) != v {
						t.Errorf("identity header %s mismatch", k)
					}
				}
				if r.Method == "GET" && r.URL.Path == "/connectors" {
					switch tc.mode {
					case "denied":
						w.WriteHeader(403)
						return
					case "redirect":
						http.Redirect(w, r, "/other", 302)
						return
					}
					op := map[string]any{"name": "get_ci_checks", "method": "GET", "write": tc.mode == "registered-write", "adapter": "github-ci-checks"}
					if tc.mode == "legacy-adapter" {
						delete(op, "adapter")
					}
					json.NewEncoder(w).Encode(map[string]any{"connectors": []any{map[string]any{"id": "source", "version": 2, "enabled": true, "operations": []any{op}}}})
					return
				}
				invokes.Add(1)
				var input struct {
					Operation, ExpectedAdapter string
					ExpectedConnectorVersion   int
					PathParams, Query          map[string]string
				}
				if r.Method != "POST" || r.URL.Path != "/connectors/source/invoke" || json.NewDecoder(r.Body).Decode(&input) != nil ||
					input.ExpectedConnectorVersion != 2 || input.Operation != "get_ci_checks" || input.ExpectedAdapter != "github-ci-checks" ||
					input.PathParams["owner"] != "org" || input.PathParams["repo"] != "repo" || input.PathParams["pull_number"] != "9" || input.Query["workflow_id"] != "7" {
					t.Errorf("unexpected request: %s %s %+v", r.Method, r.URL, input)
					w.WriteHeader(400)
					return
				}
				if merge && input.Query["candidate_kind"] != "merge_group" || !merge && input.Query["candidate_kind"] != "" {
					t.Error("wrong queue trigger")
				}
				contract := map[string]any{"connectorId": "source", "connectorVersion": 2, "effect": "read", "operation": "get_ci_checks", "adapter": "github-ci-checks"}
				body := domain.CandidateObservation{
					Repository: "org/repo", RepositoryID: "12", Pull: "9", Workflow: "7", Base: target.Base, BaseBranch: "main", HeadBranch: target.HeadBranch, Head: head, Tested: head,
					Run: "125", Attempt: 3, Status: "completed", Conclusion: "success", Files: []domain.CandidateFile{f}, Jobs: []domain.CandidateJob{{ID: "8", Name: "check", Status: "completed", Conclusion: "success"}},
				}
				switch tc.mode {
				case "merge":
					body.Kind, body.Group, body.QueueEntry = "merge_group", strings.Repeat("d", 40), "QUEUE_x"
					body.Tested, body.GroupRef = body.Group, "refs/heads/gh-readonly-queue/main/pr-9-"+body.Head
				case "wrong-contract":
					contract["connectorVersion"] = 3
				case "stale":
					body.Head = strings.Repeat("f", 40)
				case "new-attempt":
					body.Attempt++
					body.Status = "queued"
					body.Jobs = nil
				case "no-job":
					body.Jobs = nil
				}
				json.NewEncoder(w).Encode(map[string]any{"operationContract": contract, "status": 200, "body": body})
			}))
			defer gw.Close()
			s := Server{cfg: Config{ConnectorGatewayURL: gw.URL, ControlPlaneToken: "fixture"}}
			result := store.ReadCandidateProof(context.Background(), candidate, s.candidateReader(actor)).Result
			scope, combination := "github_push_head", "unsupported"
			if merge {
				scope, combination = "github_merge_group", tc.want
			}
			if result.State != tc.want || result.Scope != scope || result.Combination != combination || invokes.Load() != tc.invokes {
				t.Fatalf("proof=%+v, invoked %d", result, invokes.Load())
			}
			if result.State == "passed" && (result.URL != "https://github.com/org/repo/actions/runs/125/attempts/3" || result.Head != head || result.Attempt != 3 || result.CheckedAt == nil || !result.Required || len(result.Checks) != 1) {
				t.Fatalf("partial candidate evidence: %+v", result)
			}
		})
	}
}
