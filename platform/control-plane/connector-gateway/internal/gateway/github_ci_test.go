package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/connector-gateway/internal/credentials"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
)

type ciCredentials struct{}

func (ciCredentials) Resolve(context.Context, string) (credentials.Secret, error) {
	return credentials.NewSecret("github-test-secret"), nil
}

func TestGitHubCIReadDownloadsLogsWithoutCredentialsAndRechecksHead(t *testing.T) {
	for _, mode := range []string{"ok", "stale", "evil-redirect", "redirect-again", "oversize", "revoked", "bad-job"} {
		t.Run(mode, func(t *testing.T) {
			sha := strings.Repeat("a", 40)
			calls := []string{}
			var registryRef *effectRegistry
			downloads := 0
			g, reg, _, caller, _ := effectGateway(func(req *http.Request) (*http.Response, error) {
				calls = append(calls, req.URL.Host+req.URL.Path)
				if req.Method != "GET" {
					t.Fatal("write sent")
				}
				if req.URL.Host == "productionresultssa0.blob.core.windows.net" {
					downloads++
					if req.Header.Get("Authorization") != "" || req.Header.Get("Cookie") != "" {
						t.Fatal("credentials leaked to logs")
					}
					if mode == "redirect-again" {
						return &http.Response{StatusCode: 302, Header: http.Header{"Location": []string{"https://evil.invalid"}}, Body: io.NopCloser(strings.NewReader(""))}, nil
					}
					body := "step failed\n"
					if mode == "oversize" {
						body = strings.Repeat("x", 2<<20+1)
					}
					return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
				}
				if req.URL.Host != "api.github.com" || req.Header.Get("Authorization") != "Bearer github-test-secret" {
					t.Fatal("wrong API origin or credentials")
				}
				switch req.URL.Path {
				case "/repos/owner/repo/actions/runs/123":
					return response(fmt.Sprintf(`{"id":123,"head_sha":%q,"head_branch":"main","repository":{"full_name":"owner/repo"},"head_repository":{"full_name":"owner/repo"},"pull_requests":[{"number":42}]}`, sha))
				case "/repos/owner/repo/git/ref/heads/main":
					if mode == "stale" {
						return response(`{"object":{"sha":"stale"}}`)
					}
					return response(fmt.Sprintf(`{"object":{"sha":%q}}`, sha))
				case "/repos/owner/repo/actions/runs/123/jobs":
					jobSHA := sha
					if mode == "bad-job" {
						jobSHA = "other"
					}
					return response(fmt.Sprintf(`{"total_count":1,"jobs":[{"id":456,"run_id":123,"head_sha":%q,"name":"tests","conclusion":"failure","steps":[{"name":"unit tests","number":3,"conclusion":"failure"}]}]}`, jobSHA))
				case "/repos/owner/repo/actions/jobs/456/logs":
					location := "https://productionresultssa0.blob.core.windows.net/logs/job?sig=temporary"
					if mode == "evil-redirect" {
						location = "https://evil.invalid/logs"
					}
					if mode == "revoked" {
						registryRef.conn.Version++
					}
					return &http.Response{StatusCode: 302, Header: http.Header{"Location": []string{location}}, Body: io.NopCloser(strings.NewReader(""))}, nil
				default:
					t.Fatalf("unexpected path %s", req.URL)
					return nil, nil
				}
			})
			registryRef = reg
			g.creds = ciCredentials{}
			reg.conn.BaseURL = "https://api.github.com"
			reg.conn.Auth = domain.Auth{Kind: domain.AuthBearer, CredentialRef: "vault:github"}
			reg.conn.Egress.AllowedHosts = []string{"api.github.com", "*.blob.core.windows.net"}
			reg.conn.Operations = map[string]domain.Operation{"get_ci_context": {Name: "get_ci_context", Adapter: "github-ci-context", Method: "GET", Path: "/repos/{owner}/{repo}/actions/runs/{run_id}", AllowedQuery: []string{"head_sha"}}}
			result, err := g.Invoke(context.Background(), caller, domain.Invocation{ConnectorID: "c", Operation: "get_ci_context", ExpectedConnectorVersion: 1, PathParams: map[string]string{"owner": "owner", "repo": "repo", "run_id": "123"}, Query: map[string]string{"head_sha": sha}})
			if mode == "ok" {
				if err != nil {
					t.Fatal(err)
				}
				var body map[string]any
				if json.Unmarshal(result.Body, &body) != nil || body["run_id"] != "workflow:123" || body["current_head_sha"] != sha || result.OperationContract == nil || result.OperationContract.Effect != "read" || downloads != 1 || len(calls) != 6 {
					t.Fatalf("invalid evidence %+v %v %v", result, body, calls)
				}
			} else if err == nil {
				t.Fatalf("accepted %s: %+v", mode, result)
			}
			if (mode == "evil-redirect" || mode == "revoked" || mode == "bad-job" || mode == "stale") && downloads != 0 {
				t.Fatal("unsafe download")
			}
		})
	}
}
func TestCILogDestinationRejectsCredentialAndOriginTricks(t *testing.T) {
	for _, target := range []string{"http://productionresultssa0.blob.core.windows.net/x", "https://evil.invalid/x", "https://productionresultssa0.blob.core.windows.net.evil.invalid/x", "https://user:pass@productionresultssa0.blob.core.windows.net/x", "https://productionresultssa0.blob.core.windows.net:443/x", "https://127.0.0.1/x", "https://a.b.blob.core.windows.net/x", "https://results-receiver.actions.githubusercontent.com/x#fragment"} {
		if _, err := allowedCILogURL(target); err == nil {
			t.Fatalf("accepted %s", target)
		}
	}
}
