//go:build linux || darwin

package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type idleEngine struct {
	*poolEngine
	exports atomic.Int32
}

func (e *idleEngine) RunTool(_ context.Context, _ string, argv []string, _ string, _ int) (string, error) {
	if argv[0] == "nvidia-smi" {
		return "GPU-12345678-1234-1234-1234-123456789010", nil
	}
	if argv[len(argv)-1] != "export_zip" {
		return "", ErrInvalid
	}
	e.exports.Add(1)
	return "ok:PK\x03\x04private-archive", nil
}

func snapshotPool(t *testing.T, config Config) (*Manager, *idleEngine, *bytes.Buffer) {
	t.Helper()
	engine := &idleEngine{poolEngine: &poolEngine{files: map[string]string{}}}
	var logs bytes.Buffer
	m, err := New(engine, config, slog.New(slog.NewJSONHandler(&logs, nil)))
	if err != nil {
		t.Fatal(err)
	}
	return m, engine, &logs
}

func managementConfig(t *testing.T) Config {
	p := projectProfile()
	p.MemoryMB, p.CPUs, p.Pids, p.WorkMB = 512, 1, 64, 16
	p.Actions = []string{"create", "restore", "pause", "destroy", "snapshot", "delete_snapshot"}
	p.Roles = []string{"creator"}
	return Config{Profiles: []Profile{p}, Capacity: 4, PerUser: 2, TimeoutSeconds: 5, IdleSeconds: 30,
		SnapshotDir: privateSnapshotDir(t), SnapshotTTLSeconds: 600, SnapshotPerUser: 4, SnapshotCapacity: 8, AutoSnapshotOnIdle: true}
}

func TestSnapshotManagementScopeAndV1Compatibility(t *testing.T) {
	cfg := managementConfig(t)
	ctx := withRoles(t.Context(), []string{"creator"})
	m, _, _ := snapshotPool(t, cfg)
	legacy := cfg
	legacy.Profiles = []Profile{cfg.Profiles[0]}
	legacy.Profiles[0].Actions = legacy.Profiles[0].Actions[:5]
	old, _, _ := snapshotPool(t, legacy)
	store := cfg.snapshots()
	p := old.profiles["project-dev"]
	save := func(owner Owner, data string) string {
		t.Helper()
		id, err := store.save(ctx, owner, p, data)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	first := save(firstOwner, "first")
	past := time.Now().Add(-time.Minute)
	if err := os.Chtimes(filepath.Join(store.dir, snapshotPrefix(firstOwner)+first), past, past); err != nil {
		t.Fatal(err)
	}
	second := save(firstOwner, "second")
	otherProject := firstOwner
	otherProject.Project = "another"
	save(otherProject, "other project data")
	list := Request{Action: "list_snapshots", Profile: p.ID}
	remove := Request{Action: "delete_snapshot", Profile: p.ID, Snapshot: first, Confirmed: true}
	if _, err := old.Do(ctx, firstOwner, remove); err != ErrDenied {
		t.Fatal("delete permission was implicit", err)
	}
	for _, req := range []Request{list, remove} {
		if _, err := m.Do(t.Context(), firstOwner, req); err != ErrDenied {
			t.Fatal("role check missing", err)
		}
	}
	for _, owner := range []Owner{otherProject, {"alpha", "guest", "project"}, {"other", "user", "project"}} {
		if _, err := m.Do(ctx, owner, remove); err != ErrNotFound {
			t.Fatal("out-of-scope delete", err)
		}
		items, err := m.Do(ctx, owner, list)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range items.(snapshotList).Snapshots {
			if item.Snapshot == first || item.Snapshot == second {
				t.Fatal("out-of-scope inventory")
			}
		}
	}
	// Tokens must remain invisible and undeletable after a runtime change.
	changed := p
	changed.Image = "new@sha256:" + strings.Repeat("b", 64)
	if entries, err := store.list(ctx, firstOwner, changed); err != nil || len(entries.Snapshots) != 0 {
		t.Fatal(entries, err)
	}
	if err := store.remove(ctx, firstOwner, changed, first); err != ErrNotFound {
		t.Fatal(err)
	}
	result, err := m.Do(ctx, firstOwner, list)
	if err != nil {
		t.Fatal(err)
	}
	got := result.(snapshotList)
	if got.PerUser != 4 || got.Available != 1 || got.TTLSeconds != 600 || len(got.Snapshots) != 2 ||
		got.Snapshots[0].Snapshot != second || got.Snapshots[1].Snapshot != first || got.Snapshots[1].Bytes != 5 ||
		got.Snapshots[0].Profile != p.ID || got.Snapshots[0].ExpiresAt.Sub(got.Snapshots[0].CreatedAt) != 600*time.Second {
		t.Fatal(got)
	}
	if data, err := store.load(ctx, firstOwner, m.profiles[p.ID], first); err != nil || data != "first" {
		t.Fatal("legacy file lost", err)
	}
	before := remove
	before.Confirmed = false
	if _, err := m.Do(ctx, firstOwner, before); err != ErrInvalid {
		t.Fatal("missing confirmation", err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() { _, err := m.Do(ctx, firstOwner, remove); results <- err }()
	}
	a, b := <-results, <-results
	if !(a == nil && b == ErrNotFound || b == nil && a == ErrNotFound) {
		t.Fatal("non-atomic delete", a, b)
	}
	if entries, err := store.list(ctx, firstOwner, p); err != nil || len(entries.Snapshots) != 1 || entries.Available != 2 {
		t.Fatal(entries, err)
	}
}

func TestAutoSnapshotRequiresConsentAndTemplatePermission(t *testing.T) {
	ctx := withRoles(t.Context(), []string{"creator"})
	req := Request{Action: "create", Profile: "project-dev", Confirmed: true, AutoSnapshot: true}
	cfg := managementConfig(t)
	cfg.AutoSnapshotOnIdle = false
	m, engine, _ := snapshotPool(t, cfg)
	if _, err := m.Do(ctx, firstOwner, req); err != ErrDenied || engine.created != 0 {
		t.Fatal("pool policy ignored", err)
	}
	cfg.AutoSnapshotOnIdle = true
	cfg.Profiles[0].Actions = []string{"create", "restore"}
	m, engine, _ = snapshotPool(t, cfg)
	if _, err := m.Do(ctx, firstOwner, req); err != ErrDenied || engine.created != 0 {
		t.Fatal("template permission ignored", err)
	}
	if _, err := m.Do(ctx, firstOwner, Request{Action: "list_snapshots", Profile: req.Profile}); err != nil {
		t.Fatal("restore-only list denied", err)
	}
	cfg.Profiles[0].Actions = []string{"create", "delete_snapshot"}
	if _, err := New(engine, cfg, m.log); err != ErrInvalid {
		t.Fatal("delete without snapshot", err)
	}
	cfg.SnapshotDir = ""
	cfg.Profiles[0].Actions = []string{"create"}
	if _, err := New(engine, cfg, m.log); err != ErrInvalid {
		t.Fatal("auto save without store", err)
	}
}

func TestResidentOccupancyExcludesPrewarming(t *testing.T) {
	cfg := managementConfig(t)
	cfg.Profiles[0].Warm = 1
	m, _, _ := snapshotPool(t, cfg)
	now := time.Now()
	m.now = func() time.Time { return now }
	ctx := withRoles(t.Context(), []string{"creator"})
	m.Replenish(ctx)
	now = now.Add(10 * time.Minute)
	for i := 0; i < 2; i++ {
		result, err := m.Do(ctx, firstOwner, Request{Action: "create", Profile: "project-dev", Confirmed: true})
		if err != nil || result.(CreateResult).Prewarmed != (i == 0) {
			t.Fatal(result, err)
		}
	}
	now = now.Add(8 * time.Second)
	list := m.list(ctx, firstOwner)
	if len(list.Residents) != 2 {
		t.Fatal(list)
	}
	for _, item := range list.Residents {
		if item.OccupiedSeconds == nil || *item.OccupiedSeconds != 8 {
			t.Fatal(item)
		}
	}
	now = now.Add(-9 * time.Second)
	if m.list(ctx, firstOwner).Residents[0].OccupiedSeconds != nil {
		t.Fatal("cannot estimate occupancy when the clock went backwards")
	}
}

func TestAutoSnapshotIdleReaper(t *testing.T) {
	for _, mode := range []string{"warm", "cold", "gpu", "paused", "destroy", "no opt-in", "retry cleanup", "quota full"} {
		t.Run(mode, func(t *testing.T) {
			cfg := managementConfig(t)
			if mode == "warm" {
				cfg.Profiles[0].Warm = 1
			}
			if mode == "gpu" {
				cfg.Profiles[0].Language = "gpu"
				cfg.Profiles[0].GPUs = 1
				cfg.GPUDevices = []string{"0"}
			}
			if mode == "quota full" {
				cfg.SnapshotPerUser = 1
			}
			m, engine, logs := snapshotPool(t, cfg)
			now := time.Now()
			m.now = func() time.Time { return now }
			ctx := withRoles(t.Context(), []string{"creator"})
			m.Replenish(ctx)
			create := Request{Action: "create", Profile: "project-dev", Confirmed: true, AutoSnapshot: mode != "no opt-in"}
			if mode == "quota full" {
				if _, err := cfg.snapshots().save(ctx, firstOwner, m.profiles[create.Profile], "old"); err != nil {
					t.Fatal(err)
				}
			}
			res, err := m.Do(ctx, firstOwner, create)
			if err != nil {
				t.Fatal(err)
			}
			r := res.(CreateResult)
			if r.Prewarmed != (mode == "warm") || r.Resident.AutoSnapshot != create.AutoSnapshot || !m.list(ctx, firstOwner).AutoSnapshotOnIdle {
				t.Fatal(r)
			}
			switch mode {
			case "paused", "destroy":
				action := "pause"
				if mode == "destroy" {
					action = "destroy"
				}
				if _, err := m.Do(ctx, firstOwner, Request{Action: action, ID: r.Resident.ID, Confirmed: true}); err != nil {
					t.Fatal(err)
				}
			case "retry cleanup":
				engine.failRemove = true
			}
			m.Reap()
			if engine.exports.Load() != 0 {
				t.Fatal("saved before expiration")
			}
			now = now.Add(31 * time.Second)
			m.Reap()
			engine.failRemove = false
			m.Reap()
			wantSave := mode != "paused" && mode != "destroy" && mode != "no opt-in"
			if engine.removed != 1 || m.list(ctx, firstOwner).Used != 0 || engine.exports.Load() > 1 || (engine.exports.Load() == 1) != wantSave {
				t.Fatal("unexpected lifecycle", engine.removed, engine.exports.Load())
			}
			if mode == "gpu" && *m.list(ctx, firstOwner).Profiles[0].GPUAvailable != 1 {
				t.Fatal("GPU quota not returned")
			}
			out, err := cfg.snapshots().list(ctx, firstOwner, m.profiles[create.Profile])
			if err != nil || (len(out.Snapshots) == 1) != wantSave {
				t.Fatal(out, err)
			}
			if !wantSave {
				return
			}
			snapshot := out.Snapshots[0].Snapshot
			if !strings.Contains(logs.String(), "sandbox.auto_snapshot") || strings.Contains(logs.String(), "private-archive") || strings.Contains(logs.String(), snapshot) {
				t.Fatal("invalid audit log")
			}
			want := "PK\x03\x04private-archive"
			if mode == "quota full" {
				want = "old"
				if !strings.Contains(logs.String(), "sandbox_quota") {
					t.Fatal("quota failure not audited")
				}
			}
			if data, err := cfg.snapshots().load(ctx, firstOwner, m.profiles[create.Profile], snapshot); err != nil || data != want {
				t.Fatal("archive changed", err)
			}
		})
	}
}

func TestSnapshotManagementProtocol(t *testing.T) {
	h := Handler(httpManagerFunc(func(_ context.Context, _ Owner, r Request) (any, error) {
		if r.Action == "list_snapshots" {
			items := make([]snapshotInfo, 4096)
			for i := range items {
				items[i] = snapshotInfo{Snapshot: "snap-" + strings.Repeat("a", 32), Profile: r.Profile, Bytes: projectArchiveLimit}
			}
			return snapshotList{Snapshots: items}, nil
		}
		return map[string]bool{"ok": true}, nil
	}), gatewayTestToken, slog.New(slog.DiscardHandler))
	for _, tc := range []struct {
		payload string
		status  int
	}{
		{`{"action":"list_snapshots","profile":"project"}`, 200},
		{`{"action":"list_snapshots"}`, 400},
		{`{"action":"list_snapshots","profile":"project","confirmed":true}`, 400},
		{`{"action":"create","profile":"project","confirmed":true,"auto_snapshot":true}`, 200},
		{`{"action":"create","profile":"project","confirmed":true,"auto_snapshot":"true"}`, 400},
		{`{"action":"list","auto_snapshot":false}`, 400},
		{`{"action":"delete_snapshot","profile":"project","snapshot":"snap-11111111111111111111111111111111"}`, 400},
		{`{"action":"delete_snapshot","profile":"project","snapshot":"../bad","confirmed":true}`, 400},
		{`{"action":"delete_snapshot","profile":"project","snapshot":"snap-11111111111111111111111111111111","confirmed":true,"auto_snapshot":true}`, 400},
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, sandboxRequest(tc.payload))
		if w.Code != tc.status || !json.Valid(w.Body.Bytes()) {
			t.Fatal(tc.payload, w.Code)
		}
		if tc.status == 200 && strings.Contains(tc.payload, "list_snapshots") && w.Body.Len() <= maxResponseBytes {
			t.Fatal("fixture did not exercise the larger response budget")
		}
	}
}
