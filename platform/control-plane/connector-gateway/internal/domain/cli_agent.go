package domain

// CLIAgent is an administrator-owned stdio launch declaration. It is discovered
// by a node's ACP host; connector-gateway never executes a caller's command.
type CLIAgent struct {
	Label    string             `json:"label"`
	Command  string             `json:"command"`
	Args     []string           `json:"args"`
	Manifest CLIAdapterManifest `json:"manifest"`
}
type CLIAdapterManifest struct {
	ID           string          `json:"id"`
	Version      string          `json:"version"`
	Protocol     string          `json:"protocol"`
	ACPVersions  []int           `json:"acpVersions"`
	Capabilities map[string]bool `json:"capabilities"`
	RateLimits   map[string]int  `json:"rateLimits,omitempty"`
}
