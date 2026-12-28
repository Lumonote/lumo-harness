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
)

// These examples expose upstream response bodies to the caller. Keep their
// resource scope fixed, especially for clusters and the Docker HTTPS proxy.
func TestReadonlyManifests(t *testing.T) {
	for _, tc := range []struct {
		source string
		header string
		paths  map[string]string
	}{
		{"zentao", "Token", map[string]string{
			"list_execution_tasks": "/zentao/api.php/v2/executions/123/tasks",
			"list_product_bugs":    "/zentao/api.php/v2/products/456/bugs",
		}},
		{"gitlab-self-managed", "PRIVATE-TOKEN", map[string]string{
			"list_issues":         "/api/v4/projects/123/issues",
			"list_merge_requests": "/api/v4/projects/123/merge_requests",
			"list_pipelines":      "/api/v4/projects/123/pipelines",
		}},
		{"zadig", "", map[string]string{
			"list_workflows":    "/openapi/workflows",
			"list_environments": "/openapi/environments",
		}},
		{"k8s", "", map[string]string{
			"list_pod_metrics":     "/apis/metrics.k8s.io/v1beta1/namespaces/team-a/pods",
			"list_resource_quotas": "/api/v1/namespaces/team-a/resourcequotas",
		}},
		{"docker", "", map[string]string{"ping": "/_ping", "get_version": "/version"}},
	} {
		t.Run(tc.source, func(t *testing.T) {
			data, err := os.ReadFile("../../../../shared/connectors/" + tc.source + ".readonly.example.json")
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
			if c.ID != tc.source+"-readonly" || c.Protocol != domain.ProtocolREST || c.Enabled || !c.Redaction.Response {
				t.Fatal("expected a disabled REST connector with response redaction")
			}
			u, err := url.Parse(c.BaseURL)
			if err != nil || u.Scheme != "https" || !strings.HasSuffix(u.Host, ".example.com") || u.User != nil ||
				u.RawQuery != "" || c.Egress.AllowPrivateNetwork || !slices.Equal(c.Egress.AllowedHosts, []string{u.Host}) {
				t.Fatal("expected a single HTTPS example host with private egress disabled")
			}
			kind := domain.AuthBearer
			if tc.header != "" {
				kind = domain.AuthHeader
			}
			if c.Auth.Kind != kind || c.Auth.HeaderName != tc.header || c.Auth.CredentialRef != "secret/data/lumo/connectors/"+c.ID+"/token" {
				t.Fatal("incorrect provider authentication or credential reference")
			}
			if len(c.Operations) != len(tc.paths) {
				t.Fatal("unexpected operation count")
			}
			for name, op := range c.Operations {
				if name != op.Name || op.Write || op.Method != "GET" || len(op.AllowedHeaders) != 0 || u.Path+op.Path != tc.paths[name] {
					t.Errorf("unexpected operation %s", name)
				}
				if contract.Validate(op.InputSchema, nil) != nil || contract.Validate(op.InputSchema, json.RawMessage(`{}`)) == nil {
					t.Errorf("%s must accept an omitted body and reject JSON objects", name)
				}
			}
		})
	}
}
