package catalog

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"github.com/lumo-harness/platform/scheduler/internal/planner"
)

func deviceFixture() runtimeDevice {
	return runtimeDevice{NodeID: "desktop", Realm: "realm", ClusterID: "cluster", WorkerID: "user:owner",
		Capacity: 1, Capabilities: []string{domain.DesktopTaskCapability}, Residency: "local", SchedulingEligible: true}
}

func deviceDirectory(t *testing.T, body func() string) WorkerDirectory {
	t.Helper()
	return WorkerDirectory{URL: "https://governance.test", Token: "service-token", Client: &http.Client{
		Transport: workerTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path != "/v1/runtime/devices" || r.Header.Get("Authorization") != "Bearer service-token" {
				t.Fatalf("unscoped directory request: %s %s", r.URL.Path, r.Header.Get("Authorization"))
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body())), Header: http.Header{}}, nil
		}),
	}}
}

func deviceJSON(nodes ...runtimeDevice) string {
	if nodes == nil {
		nodes = []runtimeDevice{}
	}
	raw, _ := json.Marshal(map[string]any{"nodes": nodes})
	return string(raw)
}

func TestDeviceCatalogMergesLiveLeasesAndForgetsPGSnapshots(t *testing.T) {
	active, draining := deviceFixture(), deviceFixture()
	draining.NodeID, draining.SchedulingEligible = "draining", false
	body := deviceJSON(active, draining)
	base := &stubNodes{nodes: []domain.Node{
		{NodeID: "server", Realm: "realm", Capabilities: []string{"subagent"}},
		{NodeID: "revoked", Realm: "realm", Capabilities: []string{domain.DesktopTaskCapability}},
		{NodeID: "desktop", Realm: "realm", Capabilities: []string{domain.DesktopTaskCapability}},
	}}
	c := WithDevices(base, deviceDirectory(t, func() string { return body }))
	nodes, err := c.List(context.Background())
	if err != nil || len(nodes) != 2 || nodes[1].WorkerID != "user:owner" || nodes[1].ControlURL != "" {
		t.Fatalf("live directory merge: %+v, %v", nodes, err)
	}
	alive, err := c.(AliveLister).ListAlive(context.Background())
	if err != nil || !reflect.DeepEqual(alive, []string{"desktop", "draining"}) {
		t.Fatalf("draining liveness: %v, %v", alive, err)
	}
	body = deviceJSON()
	nodes, err = c.List(context.Background())
	if err != nil || len(nodes) != 1 || nodes[0].NodeID != "server" {
		t.Fatalf("stale device came back from PG: %+v, %v", nodes, err)
	}
	if nodes, err = WithDevices(base, WorkerDirectory{}).List(context.Background()); err != nil || len(nodes) != 1 {
		t.Fatalf("disabled directory revived PG devices: %+v, %v", nodes, err)
	}
}

func TestDeviceCatalogRetainsClusterGates(t *testing.T) {
	c := WithClusterStates(WithDevices(&stubNodes{}, deviceDirectory(t, func() string { return deviceJSON(deviceFixture()) })),
		&stubRegistry{clusters: []domain.Cluster{{ClusterID: "cluster", AgeMS: 100_000}}}, thresholds(), discard())
	nodes, err := c.List(context.Background())
	if err != nil || len(nodes) != 1 || !nodes[0].ClusterState.BlocksPlacement() {
		t.Fatalf("cluster annotation missed devices: %+v, %v", nodes, err)
	}
	if got := planner.Pick(domain.Task{Realm: "realm", WorkerID: "user:owner"}, nodes, nil); got != nil {
		t.Fatalf("dead cluster accepted work: %+v", got)
	}
	alive, err := c.(AliveLister).ListAlive(context.Background())
	if err != nil || len(alive) != 1 {
		t.Fatalf("cluster decorator lost alive set: %v, %v", alive, err)
	}
}

func TestDeviceCatalogRejectsMalformedOrAmbiguousDirectory(t *testing.T) {
	valid := deviceFixture()
	otherRealm := valid
	otherRealm.Realm = "another"
	bodies := []string{"{}", `{"nodes":null}`, deviceJSON(valid) + ` {}`, strings.Repeat("x", (1<<20)+1), deviceJSON(valid, otherRealm)}
	for _, mutate := range []func(*runtimeDevice){
		func(n *runtimeDevice) { n.WorkerID = "agent:owner" },
		func(n *runtimeDevice) { n.Capabilities = []string{"subagent"} },
		func(n *runtimeDevice) { n.Capabilities = append(n.Capabilities, "subagent") },
		func(n *runtimeDevice) { n.Capacity = 0 },
		func(n *runtimeDevice) { n.Capacity = 1025 },
		func(n *runtimeDevice) { n.Realm = "" },
		func(n *runtimeDevice) { n.NodeID = "../bad" },
	} {
		n := valid
		mutate(&n)
		bodies = append(bodies, deviceJSON(n))
	}
	for i, body := range bodies {
		c := WithDevices(&stubNodes{}, deviceDirectory(t, func() string { return body }))
		if _, err := c.List(context.Background()); err == nil {
			t.Fatalf("invalid candidate accepted at %d", i)
		}
		if _, err := c.(AliveLister).ListAlive(context.Background()); err == nil {
			t.Fatalf("invalid directory became empty liveness at %d", i)
		}
	}
}

func TestDeviceCatalogFailsClosedOnOutageAndRedirect(t *testing.T) {
	for _, status := range []int{401, 503, http.StatusTemporaryRedirect} {
		calls := 0
		d := WorkerDirectory{URL: "https://governance.test", Token: "token", Client: &http.Client{Transport: workerTransport(func(*http.Request) (*http.Response, error) {
			calls++
			return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader("")), Header: http.Header{"Location": {"https://other.test"}}}, nil
		})}}
		if _, err := d.devices(context.Background()); err == nil || calls != 1 {
			t.Fatalf("status %d calls=%d err=%v", status, calls, err)
		}
	}
	if _, err := (WorkerDirectory{URL: "https://governance.test"}).devices(context.Background()); err == nil {
		t.Fatal("missing service credential accepted")
	}
	boom := errors.New("unavailable")
	c := WithDevices(&stubNodes{err: boom}, WorkerDirectory{})
	if _, err := c.(AliveLister).ListAlive(context.Background()); !errors.Is(err, boom) {
		t.Fatalf("base outage hidden: %v", err)
	}
}

func TestDeviceCatalogRejectsPhysicalIdentityCollisionsAndDirectRegistration(t *testing.T) {
	directory := deviceDirectory(t, func() string { return deviceJSON(deviceFixture()) })
	for _, base := range []Catalog{&stubNodes{nodes: []domain.Node{{NodeID: "desktop"}}}, aliveStub{alive: []string{"desktop"}}} {
		c := WithDevices(base, directory)
		if _, err := c.List(context.Background()); err == nil {
			t.Fatal("device took a physical node identity")
		}
	}
	base := &stubNodes{nodes: []domain.Node{{NodeID: "old", Capabilities: []string{domain.DesktopTaskCapability}}}}
	c := WithDevices(base, directory)
	for _, n := range []domain.Node{
		{NodeID: "old"}, {NodeID: "desktop"}, {NodeID: "spoof", WorkerID: "user:owner"},
		{NodeID: "spoof", Capabilities: []string{domain.DesktopTaskCapability}},
	} {
		if err := c.Upsert(context.Background(), n); err == nil {
			t.Fatalf("direct registration accepted %+v", n)
		}
	}
	if base.upserts != 0 {
		t.Fatal("invalid registration reached physical catalog")
	}
	if err := c.Upsert(context.Background(), domain.Node{NodeID: "server"}); err != nil || base.upserts != 1 {
		t.Fatalf("normal registration blocked: %v", err)
	}
}
