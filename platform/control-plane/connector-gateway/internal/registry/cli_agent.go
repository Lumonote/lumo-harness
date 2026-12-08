package registry

import (
	"fmt"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"regexp"
	"strings"
)

var cliID = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

func validateCLIAgent(c domain.Connector) error {
	a := c.CLIAgent
	if a == nil || !cliID.MatchString(a.Manifest.ID) || a.Manifest.Protocol != "acp" || strings.TrimSpace(a.Manifest.Version) == "" || len(a.Manifest.Version) > 128 || len(a.Manifest.ACPVersions) == 0 || len(a.Manifest.ACPVersions) > 16 || len(c.Roles) == 0 {
		return fmt.Errorf("invalid CLI agent manifest")
	}
	if c.BaseURL != "" || len(c.Operations) != 0 || c.Auth.Kind != domain.AuthNone || c.Auth.CredentialRef != "" || c.Auth.OAuth != nil {
		return fmt.Errorf("CLI agents use node stdio discovery, not HTTP operations or credentials")
	}
	if a.Command == "" || len(a.Command) > 4096 || strings.ContainsAny(a.Command, "\x00\r\n") || len(a.Args) > 128 {
		return fmt.Errorf("invalid CLI agent command")
	}
	for _, v := range a.Args {
		if len(v) > 8192 || strings.ContainsRune(v, 0) {
			return fmt.Errorf("invalid CLI agent argument")
		}
	}
	for _, v := range a.Manifest.ACPVersions {
		if v < 1 {
			return fmt.Errorf("invalid ACP version")
		}
	}
	allowed := map[string]bool{"codeEdit": true, "webSearch": true, "computerUse": true, "mcp": true, "loadSession": true, "image": true, "embeddedContext": true}
	if a.Manifest.Capabilities == nil {
		return fmt.Errorf("CLI agent capabilities are required")
	}
	for k := range a.Manifest.Capabilities {
		if !allowed[k] {
			return fmt.Errorf("unknown CLI agent capability")
		}
	}
	for k, v := range a.Manifest.RateLimits {
		if (k != "requestsPerMinute" && k != "concurrentSessions") || v < 1 || v > 1000000 {
			return fmt.Errorf("invalid CLI agent rate limit")
		}
	}
	return nil
}
