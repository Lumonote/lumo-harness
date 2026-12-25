package catalog

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/lumo-harness/platform/observability"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
)

type runtimeDevice struct {
	NodeID             string   `json:"node_id"`
	Realm              string   `json:"realm"`
	ClusterID          string   `json:"cluster_id"`
	WorkerID           string   `json:"worker_id"`
	Capacity           int      `json:"capacity"`
	Capabilities       []string `json:"capabilities"`
	Residency          string   `json:"residency,omitempty"`
	SchedulingEligible bool     `json:"scheduling_eligible"`
}

type deviceCatalog struct {
	inner     Catalog
	directory WorkerDirectory
}

// WithDevices merges authenticated outbound device leases into the physical
// catalog. Install before WithClusterStates so devices retain all cluster
// gates. Even when the directory is disabled, old PG device snapshots must not
// become independent placement/liveness facts.
func WithDevices(inner Catalog, directory WorkerDirectory) Catalog {
	return deviceCatalog{inner: inner, directory: directory}
}

var runtimeDeviceID = regexp.MustCompile(`^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$`)

func (d WorkerDirectory) devices(ctx context.Context) ([]runtimeDevice, error) {
	if strings.TrimSpace(d.URL) == "" {
		return nil, nil
	}
	if d.Token == "" {
		return nil, fmt.Errorf("device directory requires a service token")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(d.URL, "/")+"/v1/runtime/devices", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+d.Token)
	configured := d.Client
	if configured == nil {
		configured = observability.ConfiguredHTTPClient(5 * time.Second)
	}
	client := *configured
	client.CheckRedirect = func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("device directory unavailable: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("device directory returned HTTP %d", res.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, (1<<20)+1))
	if err != nil {
		return nil, fmt.Errorf("read device directory: %w", err)
	}
	if len(body) > 1<<20 {
		return nil, fmt.Errorf("device directory response exceeds 1 MiB")
	}
	var response struct {
		Nodes *[]runtimeDevice `json:"nodes"`
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&response); err != nil {
		return nil, fmt.Errorf("invalid device directory: %w", err)
	}
	if response.Nodes == nil || decoder.Decode(new(any)) != io.EOF {
		return nil, fmt.Errorf("invalid device directory envelope")
	}
	seen := map[string]bool{}
	for _, n := range *response.Nodes {
		if !runtimeDeviceID.MatchString(n.NodeID) || !runtimeDeviceID.MatchString(n.ClusterID) ||
			n.Realm == "" || len(n.Realm) > 160 || strings.TrimSpace(n.Realm) != n.Realm ||
			!strings.HasPrefix(n.WorkerID, "user:") || !runtimeDeviceID.MatchString(strings.TrimPrefix(n.WorkerID, "user:")) ||
			n.Capacity < 1 || n.Capacity > 1024 || len(n.Residency) > 256 ||
			len(n.Capabilities) != 1 || n.Capabilities[0] != domain.DesktopTaskCapability || seen[n.NodeID] {
			return nil, fmt.Errorf("invalid or ambiguous device directory identity %q", n.NodeID)
		}
		seen[n.NodeID] = true
	}
	return *response.Nodes, nil
}

func isDevice(n domain.Node) bool {
	if n.WorkerID != "" {
		return true
	}
	for _, cap := range n.Capabilities {
		if cap == domain.DesktopTaskCapability || strings.HasPrefix(cap, domain.DesktopTaskCapability+"=") {
			return true
		}
	}
	return false
}

func (c deviceCatalog) snapshot(ctx context.Context) ([]domain.Node, []string, error) {
	base, err := c.inner.List(ctx)
	if err != nil {
		return nil, nil, err
	}
	var alive []string
	if lister, ok := c.inner.(AliveLister); ok {
		alive, err = lister.ListAlive(ctx)
		if err != nil {
			return nil, nil, err
		}
	}
	devices, err := c.directory.devices(ctx)
	if err != nil {
		// Returning an error, rather than an empty set, preserves the previous
		// liveness snapshot and prevents outages from reaping active tasks.
		return nil, nil, err
	}
	nodes := make([]domain.Node, 0, len(base)+len(devices))
	stale, occupied := map[string]bool{}, map[string]bool{}
	for _, n := range base {
		if isDevice(n) {
			stale[n.NodeID] = true
			continue
		}
		nodes = append(nodes, n)
		occupied[n.NodeID] = true
	}
	aliveIDs := make([]string, 0, len(alive)+len(devices))
	for _, id := range alive {
		if !stale[id] {
			occupied[id] = true
			aliveIDs = append(aliveIDs, id)
		}
	}
	for _, d := range devices {
		if occupied[d.NodeID] {
			return nil, nil, fmt.Errorf("device %q collides with a physical node", d.NodeID)
		}
		aliveIDs = append(aliveIDs, d.NodeID)
		if d.SchedulingEligible {
			nodes = append(nodes, domain.Node{NodeID: d.NodeID, Realm: d.Realm, ClusterID: d.ClusterID,
				WorkerID: d.WorkerID, Capacity: d.Capacity, Capabilities: d.Capabilities, Residency: d.Residency})
		}
	}
	return nodes, aliveIDs, nil
}

func (c deviceCatalog) List(ctx context.Context) ([]domain.Node, error) {
	nodes, _, err := c.snapshot(ctx)
	return nodes, err
}

func (c deviceCatalog) ListAlive(ctx context.Context) ([]string, error) {
	_, alive, err := c.snapshot(ctx)
	return alive, err
}

func (c deviceCatalog) Upsert(ctx context.Context, n domain.Node) error {
	if isDevice(n) {
		return fmt.Errorf("desktop nodes must be enrolled through governance")
	}
	devices, err := c.directory.devices(ctx)
	if err != nil {
		return err
	}
	for _, d := range devices {
		if n.NodeID == d.NodeID {
			return fmt.Errorf("node identity belongs to a governed device")
		}
	}
	base, err := c.inner.List(ctx)
	if err != nil {
		return err
	}
	for _, old := range base {
		if old.NodeID == n.NodeID && isDevice(old) {
			return fmt.Errorf("node identity belongs to a governed device snapshot")
		}
	}
	return c.inner.Upsert(ctx, n)
}
