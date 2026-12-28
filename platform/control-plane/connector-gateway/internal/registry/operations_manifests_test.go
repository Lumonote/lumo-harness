package registry

import (
	"bytes"
	"encoding/json"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/connector-gateway/internal/contract"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/policy"
)

func TestOperationsManifests(t *testing.T) {
	const deployment = "/apis/apps/v1/namespaces/team-a/deployments/checkout-api/scale"
	scale := func(replicas string) string {
		return `{"apiVersion":"autoscaling/v1","kind":"Scale","metadata":{"name":"checkout-api","namespace":"team-a","resourceVersion":"1234"},"spec":{"replicas":` + replicas + `}}`
	}
	workflow := func(key string) string {
		return `{"project_key":"checkout","workflow_key":"` + key + `","inputs":[]}`
	}
	type example struct {
		method, path string
		adminOnly    bool
		valid        string
		reject       []string
	}
	for source, examples := range map[string]map[string]example{
		"zentao": {
			"create_task": {"POST", "/zentao/api.php/v2/tasks", false, `{"executionID":123,"name":"修复登录"}`,
				[]string{`{"executionID":124,"name":"修复登录"}`, `{"executionID":123,"name":""}`}},
			"assign_task": {"PUT", "/zentao/api.php/v2/tasks/789", false, `{"assignedTo":"dev-a"}`,
				[]string{`{"assignedTo":"admin"}`}},
			"rename_task": {"PUT", "/zentao/api.php/v2/tasks/789", false, `{"name":"更新文档"}`,
				[]string{`{"name":"` + strings.Repeat("x", 101) + `"}`}},
		},
		"gitlab-self-managed": {
			"trigger_pipeline": {"POST", "/api/v4/projects/123/pipeline", false, `{"ref":"main"}`,
				[]string{`{"ref":"release-v1.2.3"}`, `{"ref":"main","variables":[]}`}},
			"trigger_release": {"POST", "/api/v4/projects/123/pipeline", true, `{"ref":"release-v1.2.3"}`,
				[]string{`{"ref":"main"}`}},
			"trigger_rollback": {"POST", "/api/v4/projects/123/pipeline", true, `{"ref":"rollback-v1.2.2"}`,
				[]string{`{"ref":"release-v1.2.3"}`}},
		},
		"zadig": {
			"trigger_workflow": {"POST", "/openapi/workflows/custom/task", false, workflow("build"),
				[]string{workflow("release-staging-v1-2-3"), strings.Replace(workflow("build"), "[]", "[{}]", 1)}},
			"trigger_release": {"POST", "/openapi/workflows/custom/task", true, workflow("release-staging-v1-2-3"),
				[]string{workflow("release-production")}},
			"trigger_rollback": {"POST", "/openapi/workflows/custom/task", true, workflow("rollback-staging-v1-2-2"),
				[]string{workflow("build")}},
		},
		"k8s": {
			"get_scale": {"GET", deployment, false, "", nil},
			"scale_deployment": {"PUT", deployment, false, scale("2"),
				[]string{scale("0"), scale("9"), scale("2.5"), strings.Replace(scale("2"), "team-a", "team-b", 1),
					strings.Replace(scale("2"), `,"resourceVersion":"1234"`, "", 1), strings.Replace(scale("2"), `"replicas":`, `"image":"x","replicas":`, 1)}},
			"stop_deployment": {"PUT", deployment, true, scale("0"), []string{scale("1"), scale("-1")}},
		},
		"docker": {
			"start_container":   {"POST", "/containers/checkout-api/start", false, "", nil},
			"stop_container":    {"POST", "/containers/checkout-api/stop", true, "", nil},
			"restart_container": {"POST", "/containers/checkout-api/restart", true, "", nil},
		},
	} {
		t.Run(source, func(t *testing.T) {
			data, err := os.ReadFile("../../../../shared/connectors/" + source + ".operations.example.json")
			if err != nil {
				t.Fatal(err)
			}
			var c domain.Connector
			decoder := json.NewDecoder(bytes.NewReader(data))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(&c); err != nil {
				t.Fatal(err)
			}
			if err := Validate(c); err != nil {
				t.Fatal(err)
			}
			if c.ID != source+"-operations" || c.Protocol != domain.ProtocolREST || c.Enabled || !c.Redaction.Response ||
				c.Auth.CredentialRef != "secret/data/lumo/connectors/"+c.ID+"/token" || len(c.Operations) != len(examples) ||
				c.Limits.MaxRequestBytes <= 0 || c.Limits.MaxRequestBytes > 1024 {
				t.Fatal("unexpected operations connector scope, credential or request limit")
			}
			u, err := url.Parse(c.BaseURL)
			if err != nil || u.Scheme != "https" || !strings.HasSuffix(u.Host, ".example.com") || u.User != nil ||
				u.RawQuery != "" || c.Egress.AllowPrivateNetwork || !slices.Equal(c.Egress.AllowedHosts, []string{u.Host}) {
				t.Fatal("expected a single HTTPS example host with private egress disabled")
			}
			for name, ex := range examples {
				t.Run(name, func(t *testing.T) {
					op := c.Operations[name]
					if op.Name != name || op.Method != ex.method || u.Path+op.Path != ex.path || op.Retry != "never" ||
						len(op.AllowedHeaders) != 0 || len(op.AllowedQuery) != 0 || len(op.Roles) == 0 {
						t.Fatal("unexpected operation or caller-controlled target")
					}
					if int64(len(ex.valid)) > c.Limits.MaxRequestBytes || contract.Validate(op.InputSchema, json.RawMessage(ex.valid)) != nil {
						t.Fatalf("expected example to pass request contract: %s", ex.valid)
					}
					invalid := append(ex.reject, `{}`, `{"command":"other"}`)
					if ex.valid != "" {
						invalid = append(invalid, "", strings.TrimSuffix(ex.valid, "}")+`,"url":"https://other.example.com"}`)
					}
					for _, body := range invalid {
						if contract.Validate(op.InputSchema, json.RawMessage(body)) == nil {
							t.Errorf("accepted unexpected body: %s", body)
						}
					}
					write := ex.method != "GET"
					if op.Write != write || write && op.Sensitivity != "high" {
						t.Fatal("all mutations must be high-sensitivity writes")
					}
					for _, role := range []string{"member", "operator", "realm_admin"} {
						for _, approved := range []bool{false, true} {
							caller := domain.Caller{Realm: c.Realm, Roles: []string{role}, Approved: approved}
							decision, err := policy.DefaultRules().Evaluate(t.Context(), policy.Request{
								Caller: caller, Connector: c, Operation: op, Host: u.Host,
							})
							allow := role == "realm_admin" || role == "operator" && !ex.adminOnly
							if err != nil || decision.Allow != allow || decision.RequireApproval != (allow && write && !approved) {
								t.Errorf("role=%s approved=%t decision=%+v err=%v", role, approved, decision, err)
							}
						}
					}
				})
			}
		})
	}
}
