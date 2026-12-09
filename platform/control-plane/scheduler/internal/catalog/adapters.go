package catalog

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/lumo-harness/platform/observability"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"
)

type AdapterDirectory struct {
	URL, Token string
	Client     *http.Client
}
type adapterCatalog struct {
	Catalog
	directory AdapterDirectory
}

func WithAdapters(inner Catalog, directory AdapterDirectory) Catalog {
	if directory.URL == "" {
		return inner
	}
	return adapterCatalog{Catalog: inner, directory: directory}
}
func (c adapterCatalog) ListAlive(ctx context.Context) ([]string, error) {
	if alive, ok := c.Catalog.(AliveLister); ok {
		return alive.ListAlive(ctx)
	}
	return nil, nil
}
func (c adapterCatalog) List(ctx context.Context) ([]domain.Node, error) {
	nodes, err := c.Catalog.List(ctx)
	if err != nil {
		return nil, err
	}
	// Strip reserved keys: only a fresh Registry handshake report may supply them.
	for i := range nodes {
		filtered := []string{}
		for _, cap := range nodes[i].Capabilities {
			if !strings.HasPrefix(cap, "adapter.") {
				filtered = append(filtered, cap)
			}
		}
		nodes[i].Capabilities = filtered
		nodes[i].AdapterLimits = map[string]domain.AdapterLimit{}
	}
	if c.directory.Token == "" {
		return nil, fmt.Errorf("adapter directory requires service token")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", strings.TrimRight(c.directory.URL, "/")+"/v1/adapters", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.directory.Token)
	configured := c.directory.Client
	if configured == nil {
		configured = observability.ConfiguredHTTPClient(5 * time.Second)
	}
	client := *configured
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("adapter directory returned %d", res.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, (4<<20)+1))
	if err != nil || len(raw) > 4<<20 {
		return nil, fmt.Errorf("invalid adapter directory response")
	}
	var body struct {
		Items []struct {
			Realm     string    `json:"realm"`
			NodeID    string    `json:"node_id"`
			ExpiresAt time.Time `json:"expires_at"`
			Manifest  struct {
				ID           string          `json:"id"`
				Capabilities map[string]bool `json:"capabilities"`
				RateLimits   map[string]int  `json:"rateLimits"`
			} `json:"manifest"`
		} `json:"items"`
	}
	if json.Unmarshal(raw, &body) != nil {
		return nil, fmt.Errorf("invalid adapter directory response")
	}
	idPattern := regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,127}$`)
	for _, r := range body.Items {
		if !idPattern.MatchString(r.Manifest.ID) {
			return nil, fmt.Errorf("invalid adapter directory identifier")
		}
		for key, value := range r.Manifest.RateLimits {
			if (key != "requestsPerMinute" && key != "concurrentSessions") || value < 1 || value > 1000000 {
				return nil, fmt.Errorf("invalid adapter directory limits")
			}
		}
		if !r.ExpiresAt.After(time.Now()) {
			continue
		}
		for i := range nodes {
			if nodes[i].Realm != r.Realm || nodes[i].NodeID != r.NodeID {
				continue
			}
			if _, duplicate := nodes[i].AdapterLimits[r.Manifest.ID]; duplicate {
				return nil, fmt.Errorf("duplicate adapter directory registration")
			}
			nodes[i].AdapterLimits[r.Manifest.ID] = domain.AdapterLimit{RequestsPerMinute: r.Manifest.RateLimits["requestsPerMinute"], ConcurrentSessions: r.Manifest.RateLimits["concurrentSessions"], ExpiresAt: r.ExpiresAt}
			prefix := "adapter." + r.Manifest.ID
			nodes[i].Capabilities = append(nodes[i].Capabilities, prefix)
			for key, on := range r.Manifest.Capabilities {
				if on {
					nodes[i].Capabilities = append(nodes[i].Capabilities, prefix+"."+key)
				}
			}
		}
	}
	return nodes, nil
}
