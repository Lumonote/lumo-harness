package integration_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/observability"
	"github.com/lumo-harness/platform/scheduler/internal/catalog"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"github.com/lumo-harness/platform/scheduler/internal/election"
	"github.com/lumo-harness/platform/scheduler/internal/server"
)

func TestRequiredNodeHTTPQueueDrainAndAuthentication(t *testing.T) {
	st := newStore(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	nodeN1(t, st)
	elec := &election.State{}
	go election.Run(ctx, elec, st, "required-http", 10*time.Second, func(bool) {})
	waitFor(t, 2*time.Second, elec.IsLeader)
	srv := server.New(st, elec, &catalog.Pg{Pool: st.Pool()}, discardLogger())
	handler := observability.RequireControlPlaneToken("service")(srv.Routes())
	post := func(body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/placements", strings.NewReader(body))
		r.Header.Set("X-Lumo-Realm", "r1")
		r.Header.Set("Authorization", "Bearer service")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if w := post(`{"task_id":"invalid","required_node_id":"../../host"}`); w.Code != 400 {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := post(`{"task_id":"pinned-http","required_node_id":"original"}`); w.Code != 202 {
		t.Fatal("unknown original must queue", w.Code, w.Body.String())
	}
	if w := post(`{"task_id":"pinned-http","required_node_id":"N1"}`); w.Code != 409 {
		t.Fatal("rebind must conflict", w.Code, w.Body.String())
	}
	if n := outboxCount(t, st, "pinned-http"); n != 0 {
		t.Fatal("fallback dispatched", n)
	}
	if err := (&catalog.Pg{Pool: st.Pool()}).Upsert(ctx, domain.Node{NodeID: "original", Realm: "r1", Capacity: 2}); err != nil {
		t.Fatal(err)
	}
	lease, err := st.Acquire(ctx, "required-http", 10000)
	if err != nil {
		t.Fatal(err)
	}
	srv.Drain(ctx, lease, server.DrainOptions{Batch: 5, Backoff: time.Millisecond, MaxBackoff: time.Second})
	placed, err := st.GetPlacement(ctx, "pinned-http")
	if err != nil || placed.NodeID != "original" || placed.State != domain.StatePlaced {
		t.Fatal("drain lost pin", placed, err)
	}
	for _, token := range []string{"", "Bearer wrong", "Bearer service"} {
		r := httptest.NewRequest(http.MethodGet, "/v1/adapter-capacity", nil)
		r.Header.Set("Authorization", token)
		r.Header.Set("X-Lumo-Realm", "r1")
		r.Header.Set("X-Lumo-User", "user")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if token == "Bearer service" {
			if w.Code != 200 || !strings.Contains(w.Body.String(), `"items":[]`) {
				t.Fatal(w.Code, w.Body.String())
			}
		} else if w.Code != 401 {
			t.Fatal("unauthenticated status", w.Code)
		}
	}
}

func TestAdapterQuotaSelectionChoosesAvailableAlternative(t *testing.T) {
	st := newStore(t)
	ctx := context.Background()
	first := adapterNode()
	second := adapterNode()
	second.NodeID = "z-alternative"
	for _, node := range []domain.Node{first, second} {
		if err := st.SyncNodeSnapshot(ctx, node); err != nil {
			t.Fatal(err)
		}
	}
	lease, err := st.Acquire(ctx, "quota-selection", 30000)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.PlaceTask(ctx, lease, adapterTask("occupied"), first.NodeID); err != nil {
		t.Fatal(err)
	}
	srv := server.New(st, &election.State{}, nil, discardLogger())
	task := adapterTask("waiting")
	nodes := []domain.Node{first, second}
	pick := srv.PickPrepared(ctx, task, nodes, map[string]int{})
	if pick == nil || pick.NodeID != second.NodeID {
		t.Fatal("blocked best node starved alternative", pick)
	}
	task.RequiredNodeID = first.NodeID
	if pick := srv.PickPrepared(ctx, task, nodes, map[string]int{}); pick != nil {
		t.Fatal("quota filtering violated pinned node", pick)
	}
}
