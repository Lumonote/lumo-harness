// Package adapters records short-lived, authenticated runtime observations.
// These are scheduling facts, not signed artifact installation authority.
package adapters

import (
	"fmt"
	"regexp"
	"strings"
	"time"
)

type Manifest struct {
	ID           string          `json:"id"`
	Version      string          `json:"version"`
	Protocol     string          `json:"protocol"`
	ACPVersions  []int           `json:"acpVersions"`
	Capabilities map[string]bool `json:"capabilities"`
	RateLimits   map[string]int  `json:"rateLimits,omitempty"`
}
type Registration struct {
	Realm     string    `json:"realm"`
	NodeID    string    `json:"node_id"`
	Manifest  Manifest  `json:"manifest"`
	ExpiresAt time.Time `json:"expires_at"`
}

var identifier = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
var scope = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)
var capabilities = map[string]bool{"codeEdit": true, "webSearch": true, "computerUse": true, "mcp": true, "loadSession": true, "image": true, "embeddedContext": true}

func (r Registration) Validate() error {
	m := r.Manifest
	if !scope.MatchString(r.Realm) || !scope.MatchString(r.NodeID) || !identifier.MatchString(m.ID) || strings.TrimSpace(m.Version) == "" || len(m.Version) > 128 || (m.Protocol != "acp" && m.Protocol != "codex-app-server") {
		return fmt.Errorf("invalid adapter identity")
	}
	if len(m.ACPVersions) == 0 || len(m.ACPVersions) > 16 || m.Capabilities == nil {
		return fmt.Errorf("invalid adapter protocol/capabilities")
	}
	for _, v := range m.ACPVersions {
		if v < 1 {
			return fmt.Errorf("invalid ACP version")
		}
	}
	for k := range m.Capabilities {
		if !capabilities[k] {
			return fmt.Errorf("unknown adapter capability %s", k)
		}
	}
	for k, v := range m.RateLimits {
		if (k != "requestsPerMinute" && k != "concurrentSessions") || v < 1 || v > 1000000 {
			return fmt.Errorf("invalid adapter rate limit")
		}
	}
	return nil
}
