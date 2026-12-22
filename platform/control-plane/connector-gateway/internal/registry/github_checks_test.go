package registry

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
)

func TestGitHubChecksManifest(t *testing.T) {
	data, err := os.ReadFile("../../../../shared/connectors/github.ci-checks.example.json")
	if err != nil {
		t.Fatal(err)
	}
	var c domain.Connector
	if err = json.Unmarshal(data, &c); err != nil {
		t.Fatal(err)
	}
	if err = Validate(c); err != nil {
		t.Fatal(err)
	}
	checks := c.Operations["get_ci_checks"]
	if checks.Adapter != domain.GitHubCIChecks || len(checks.AllowedQuery) != 2 || checks.AllowedQuery[1] != "candidate_kind" {
		t.Fatal("missing GitHub CI checks operation")
	}
	for name, edit := range map[string]func(*domain.Operation){
		"write":      func(op *domain.Operation) { op.Write = true },
		"method":     func(op *domain.Operation) { op.Method = "POST" },
		"headers":    func(op *domain.Operation) { op.AllowedHeaders = []string{"Accept"} },
		"path":       func(op *domain.Operation) { op.Path = "/repos/{owner}/{repo}/actions/runs/{run_id}" },
		"manual-run": func(op *domain.Operation) { op.AllowedQuery = []string{"workflow_id", "run_id"} },
		"manual-queue": func(op *domain.Operation) {
			op.AllowedQuery = []string{"workflow_id", "candidate_kind", "merge_group_sha"}
		},
		"unknown": func(op *domain.Operation) { op.Adapter = "other" },
	} {
		t.Run(name, func(t *testing.T) {
			op := checks
			edit(&op)
			c.Operations["get_ci_checks"] = op
			if err := Validate(c); err == nil {
				t.Fatal("invalid manifest accepted")
			}
		})
	}
	checks.AllowedQuery = []string{"workflow_id"}
	c.Operations["get_ci_checks"] = checks
	if err := Validate(c); err != nil {
		t.Fatalf("legacy push-only manifest: %v", err)
	}
}
