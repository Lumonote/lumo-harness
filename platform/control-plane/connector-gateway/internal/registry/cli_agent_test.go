package registry

import (
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"testing"
)

func TestCLIAgentDeclaration(t *testing.T) {
	c := domain.Connector{ID: "custom", Realm: "team", Protocol: domain.ProtocolCLIAgent, Auth: domain.Auth{Kind: domain.AuthNone}, Roles: []string{"developer"}, CLIAgent: &domain.CLIAgent{Command: "custom-agent", Args: []string{"acp"}, Manifest: domain.CLIAdapterManifest{ID: "custom", Version: "1", Protocol: "acp", ACPVersions: []int{1}, Capabilities: map[string]bool{"webSearch": true}}}}
	if err := Validate(c); err != nil {
		t.Fatal(err)
	}
	c.BaseURL = "https://external.example"
	if Validate(c) == nil {
		t.Fatal("HTTP endpoint allowed for stdio declaration")
	}
	c.BaseURL = ""
	c.CLIAgent.Command = "bad\ncommand"
	if Validate(c) == nil {
		t.Fatal("invalid executable accepted")
	}
}
