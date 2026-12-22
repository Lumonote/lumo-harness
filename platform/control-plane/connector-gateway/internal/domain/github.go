package domain

const GitHubCIChecks = "github-ci-checks"

// ValidAdapter is checked both on registration and at dispatch, including
// manifests persisted by earlier versions of the gateway.
func (c Connector) ValidAdapter(op Operation) bool {
	if op.Adapter == "" {
		return true
	}
	if c.BaseURL != "https://api.github.com" || c.Egress.AllowPrivateNetwork || op.Write || op.Method != "GET" {
		return false
	}
	switch op.Adapter {
	case "github-ci-context":
		return op.Path == "/repos/{owner}/{repo}/actions/runs/{run_id}"
	case GitHubCIChecks:
		return c.Protocol == ProtocolREST && c.Auth.Kind == AuthBearer &&
			op.Path == "/repos/{owner}/{repo}/pulls/{pull_number}" &&
			(len(op.AllowedQuery) == 1 || len(op.AllowedQuery) == 2 && op.AllowedQuery[1] == "candidate_kind") &&
			op.AllowedQuery[0] == "workflow_id" &&
			len(op.AllowedHeaders) == 0 && op.Idempotency == nil
	default:
		return false
	}
}
