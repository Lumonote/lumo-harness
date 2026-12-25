package integration_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lumo-harness/platform/scheduler/internal/catalog"
	"github.com/lumo-harness/platform/scheduler/internal/domain"
	"github.com/lumo-harness/platform/scheduler/internal/election"
	"github.com/lumo-harness/platform/scheduler/internal/server"
)

func TestDesktopDirectoryPlacementUsesLiveOwnershipAndCapacity(t *testing.T) {
	st := newStore(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var state atomic.Int32 // 0: ready; 1: draining; 2: revoked
	governance := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer service" {
			t.Error("missing service credential")
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/v1/runtime/devices" {
			nodes := []map[string]any{}
			if state.Load() < 2 {
				nodes = append(nodes, map[string]any{"node_id": "desktop", "realm": "realm", "cluster_id": "cluster", "worker_id": "user:owner", "capacity": 1, "capabilities": []string{"desktop-task"}, "scheduling_eligible": state.Load() == 0})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"nodes": nodes})
			return
		}
		worker := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/runtime/workers/"), "/nodes")
		// Deliberately permissive response: the planner must enforce the owner
		// even if a worker directory accidentally returns another user's device.
		_ = json.NewEncoder(w).Encode(map[string]any{"realm": r.Header.Get("X-Lumo-Realm"), "worker_id": worker, "node_ids": []string{"desktop"}})
	}))
	defer governance.Close()
	directory := catalog.WorkerDirectory{URL: governance.URL, Token: "service"}
	base := &catalog.Pg{Pool: st.Pool()}
	cat := catalog.WithDevices(base, directory)
	elec := &election.State{}
	go election.Run(ctx, elec, st, "device-test", 30*time.Second, func(bool) {})
	waitFor(t, 2*time.Second, elec.IsLeader)
	api := server.New(st, elec, cat, discardLogger())
	api.SetWorkerDirectory(directory)
	handler := api.Routes()
	post := func(id, worker, realm string, requirements string, status int, priority ...int) domain.Placement {
		t.Helper()
		level := 0
		if len(priority) > 0 {
			level = priority[0]
		}
		raw, _ := json.Marshal(map[string]any{"task_id": id, "worker_id": worker, "requires": json.RawMessage(requirements), "priority": level})
		body := string(raw)
		r := httptest.NewRequest(http.MethodPost, "/v1/placements", strings.NewReader(body))
		r.Header.Set("X-Lumo-Realm", realm)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%s: HTTP %d: %s", id, w.Code, w.Body.String())
		}
		var placement domain.Placement
		if err := json.Unmarshal(w.Body.Bytes(), &placement); err != nil {
			t.Fatal(err)
		}
		return placement
	}
	p := post("first", "user:owner", "realm", `[{"key":"desktop-task"}]`, 201)
	if p.NodeID != "desktop" || p.Attempt != 1 {
		t.Fatalf("invalid placement: %+v", p)
	}
	post("full", "user:owner", "realm", `[{"key":"desktop-task"}]`, 202)
	post("urgent", "user:owner", "realm", `[{"key":"desktop-task"}]`, 202, 10)
	if victim, err := st.GetPlacement(ctx, p.TaskID); err != nil || victim.State != domain.StateCancelling {
		t.Fatalf("desktop preemption did not queue gateway cancellation: %+v, %v", victim, err)
	}
	if counts, err := st.ActiveCounts(ctx); err != nil || counts["desktop"] != 1 {
		t.Fatalf("preemption released capacity before receipt: %v, %v", counts, err)
	}
	if _, err := st.CompleteTaskAttempt(ctx, p.TaskID, p.Attempt, domain.StateCompleted); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CancelPending(ctx, "urgent", "realm", 0); err != nil {
		t.Fatal(err)
	}
	post("foreign", "user:someone", "realm", `[]`, 202)
	post("agent", "agent:owner", "realm", `[]`, 202)
	post("infra", "", "realm", `[]`, 202)
	post("realm", "user:owner", "other", `[]`, 202)
	post("protocol", "user:owner", "realm", `[{"key":"subagent"}]`, 202)
	state.Store(1)
	post("draining", "user:owner", "realm", `[{"key":"desktop-task"}]`, 202)
	alive, err := cat.(catalog.AliveLister).ListAlive(ctx)
	if err != nil || len(alive) != 1 || alive[0] != "desktop" {
		t.Fatalf("draining liveness: %v %v", alive, err)
	}
	state.Store(2)
	post("revoked", "user:owner", "realm", `[{"key":"desktop-task"}]`, 202)
	if stale, err := base.List(ctx); err != nil || len(stale) != 1 {
		t.Fatalf("fixture must retain transaction snapshot: %v %v", stale, err)
	}
	if current, err := cat.List(ctx); err != nil || len(current) != 0 {
		t.Fatalf("revoked PG snapshot became live: %v %v", current, err)
	}
	if current, err := cat.(catalog.AliveLister).ListAlive(ctx); err != nil || len(current) != 0 {
		t.Fatalf("revoked snapshot still alive: %v %v", current, err)
	}
	// A running device can be cancelled while absent from candidates. The
	// durable intent reaches the gateway; capacity is retained until its receipt.
	state.Store(0)
	p = post("to-cancel", "user:owner", "realm", `[{"key":"desktop-task"}]`, 201)
	state.Store(1)
	requestCancel := func(attempt int, status int) domain.Placement {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"attempt": attempt, "node_id": "desktop"})
		r := httptest.NewRequest(http.MethodPost, "/v1/tasks/to-cancel/cancel", strings.NewReader(string(body)))
		r.Header.Set("X-Lumo-Realm", "realm")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("cancel status=%d body=%s", w.Code, w.Body.String())
		}
		var result domain.Placement
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	if stale := requestCancel(p.Attempt+1, 200); stale.State != domain.StatePlaced {
		t.Fatalf("stale cancellation changed current attempt: %+v", stale)
	}
	if stopped := requestCancel(p.Attempt, 202); stopped.State != domain.StateCancelling {
		t.Fatalf("desktop cancellation: %+v", stopped)
	}
	var status string
	if err := st.Pool().QueryRow(ctx, `SELECT status FROM scheduler_control_commands WHERE task_id='to-cancel' AND command='CANCEL'`).Scan(&status); err != nil || status != "REQUESTED" {
		t.Fatalf("queued device cancel was falsely acknowledged: %s, %v", status, err)
	}
	counts, err := st.ActiveCounts(ctx)
	if err != nil || counts["desktop"] != 1 {
		t.Fatalf("cancel released occupied slot: %v, %v", counts, err)
	}
	state.Store(2)
	if replay := requestCancel(p.Attempt, 202); replay.State != domain.StateCancelling {
		t.Fatalf("offline cancellation replay: %+v", replay)
	}
}

func TestDesktopSnapshotCannotOverwriteAnotherPhysicalIdentity(t *testing.T) {
	st := newStore(t)
	ctx := context.Background()
	server := domain.Node{NodeID: "node", Realm: "realm", ClusterID: "cluster", Capacity: 1, Capabilities: []string{"subagent"}}
	device := server
	device.Capabilities = []string{"desktop-task"}
	device.WorkerID = "user:owner"
	if err := st.SyncNodeSnapshot(ctx, server); err != nil {
		t.Fatal(err)
	}
	if err := st.SyncNodeSnapshot(ctx, device); err == nil {
		t.Fatal("device overwrote historical server identity")
	}
	device.NodeID = "desktop"
	if err := st.SyncNodeSnapshot(ctx, device); err != nil {
		t.Fatal(err)
	}
	if err := st.SyncNodeSnapshot(ctx, device); err != nil {
		t.Fatal(err)
	}
	device.Realm = "other"
	if err := st.SyncNodeSnapshot(ctx, device); err == nil {
		t.Fatal("device overwrote another realm")
	}
	server.NodeID = "desktop"
	if err := st.SyncNodeSnapshot(ctx, server); err == nil {
		t.Fatal("server overwrote device snapshot")
	}
}
