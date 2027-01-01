package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
)

type deviceEngine struct {
	*poolEngine
	devices     map[string][]string
	hideDevices bool
}

func (d *deviceEngine) Create(ctx context.Context, id string, p Profile) error {
	d.devices[id] = slices.Clone(p.GPUDevices)
	return d.poolEngine.Create(ctx, id, p)
}
func (d *deviceEngine) RunTool(_ context.Context, id string, argv []string, _ string, _ int) (string, error) {
	if argv[0] != "nvidia-smi" || d.hideDevices {
		return "", ErrRuntime
	}
	var lines []string
	for _, device := range d.devices[id] {
		lines = append(lines, "GPU-12345678-1234-1234-1234-12345678901"+device)
	}
	return strings.Join(lines, "\n"), nil
}
func hardwarePool() (*deviceEngine, Config) {
	return &deviceEngine{poolEngine: &poolEngine{files: map[string]string{}}, devices: map[string][]string{}}, Config{
		GPUDevices: []string{"0", "1"}, Capacity: 5, PerUser: 4, IdleSeconds: 300, TimeoutSeconds: 180,
		Profiles: []Profile{{ID: "cuda", Language: "gpu", Image: "sandbox/cuda:1", GPUs: 1, CPUs: 2, Pids: 256, MemoryMB: 4096, WorkMB: 512, Users: []string{firstOwner.User}}},
	}
}
func TestGPUReservationAndFailedStartup(t *testing.T) {
	d, cfg := hardwarePool()
	m, err := New(d, cfg, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	create := Request{Action: "create", Profile: "cuda", Confirmed: true}
	if _, err = m.Do(ctx, Owner{firstOwner.Realm, "unauthorized", ""}, create); err != ErrDenied {
		t.Fatal(err)
	}
	if _, err = m.Do(ctx, firstOwner, create); err != nil {
		t.Fatal(err)
	}
	second, err := m.Do(ctx, firstOwner, create)
	if err != nil {
		t.Fatal(err)
	}
	secondID := second.(CreateResult).Resident.ID
	if !slices.Equal(d.devices[secondID], []string{"1"}) {
		t.Fatal("same card assigned twice")
	}
	inventory := m.list(ctx, firstOwner)
	if *inventory.Profiles[0].GPUAvailable != 0 || inventory.Available != 2 || inventory.Profiles[0].Users != nil {
		t.Fatal(inventory)
	}
	if _, err = m.Do(ctx, firstOwner, create); err != ErrQuota {
		t.Fatal(err)
	}
	d.failRemove = true
	if _, err = m.Do(ctx, firstOwner, Request{Action: "destroy", ID: secondID, Confirmed: true}); err != ErrRuntime {
		t.Fatal(err)
	}
	if _, err = m.Do(ctx, firstOwner, create); err != ErrQuota {
		t.Fatal("reassigned card before cleanup", err)
	}
	d.failRemove = false
	m.Reap()
	d.hideDevices = true
	if _, err = m.Do(ctx, firstOwner, create); err != ErrRuntime {
		t.Fatal("missing device not detected", err)
	}
	if l := m.list(ctx, firstOwner); *l.Profiles[0].GPUAvailable != 1 || l.Used != 1 {
		t.Fatal(l)
	}
}
func TestCapabilitiesFailClosed(t *testing.T) {
	for i, change := range []func(*Config, *Profile){
		func(c *Config, p *Profile) { c.GPUDevices = []string{"0", "0"} },
		func(c *Config, p *Profile) { c.GPUDevices = []string{"0", "GPU-12345678-1234-1234-1234-123456789012"} },
		func(c *Config, p *Profile) { c.GPUDevices = []string{"all"} },
		func(c *Config, p *Profile) { p.GPUs = 0 },
		func(c *Config, p *Profile) { p.GPUs = 3 },
		func(c *Config, p *Profile) { p.Warm = 1 },
		func(c *Config, p *Profile) { p.Language = "python" },
		func(c *Config, p *Profile) { p.NodeSelector = map[string]string{"team": "a"} },
		func(c *Config, p *Profile) { p.Actions = []string{"snapshot"} },
		func(c *Config, p *Profile) { p.Actions = []string{"browser"} },
		func(c *Config, p *Profile) { p.Language = "browser"; p.GPUs = 0; p.Actions = []string{"run"} },
		func(c *Config, p *Profile) {
			p.Language = "browser"
			p.GPUs = 0
			p.BrowserHosts = []string{"example.com"}
		},
		func(c *Config, p *Profile) { p.Language = "shell"; p.GPUs = 0; p.Actions = []string{"tree"} },
		func(c *Config, p *Profile) { c.StartupSeconds = 121 },
		func(c *Config, p *Profile) { p.Users = []string{"*"} },
	} {
		d, cfg := hardwarePool()
		change(&cfg, &cfg.Profiles[0])
		if _, err := New(d, cfg, slog.New(slog.DiscardHandler)); err == nil {
			t.Errorf("accepted invalid config %d", i)
		}
	}
}
func TestDockerAcceleratorsAndWorkspaces(t *testing.T) {
	d, calls := fakeDocker(t, `case "$1" in
image) echo `+testImageID+` ;;
run) echo `+testCID+` ;;
*) exit 1 ;;
esac`)
	for _, language := range []string{"browser", "project", "gpu"} {
		p := dockerProfile()
		p.Language = language
		if language == "gpu" {
			p.GPUs = 2
			p.GPUDevices = []string{"1", "3"}
		}
		if err := d.Create(t.Context(), testContainer, p); err != nil {
			t.Fatal(language, err)
		}
	}
	for _, opt := range []string{`--gpus="device=1,3"`, "--env=NVIDIA_VISIBLE_DEVICES=1,3", "--tmpfs=/tmp:rw,nosuid,nodev,noexec", "--tmpfs=/work:rw,nosuid,nodev,exec"} {
		if !strings.Contains(calls(), opt) {
			t.Fatal("missing", opt)
		}
	}
}
func TestSandboxProtocolExtensions(t *testing.T) {
	var logs bytes.Buffer
	h := Handler(httpManagerFunc(func(_ context.Context, o Owner, r Request) (any, error) {
		if r.Action == "export_zip" {
			return map[string]string{"archive": strings.Repeat("a", maxResponseBytes+1)}, nil
		}
		return map[string]bool{"ok": true}, nil
	}), gatewayTestToken, slog.New(slog.NewJSONHandler(&logs, nil)))
	for _, tc := range []struct {
		args   string
		status int
	}{
		{`"action":"browser","event":"click","x":0,"y":0`, 200},
		{`"action":"browser","event":"click","x":1`, 400},
		{`"action":"browser","event":"click","x":0,"y":640`, 400},
		{`"action":"browser","event":"type","text":"sensitive-data"`, 200},
		{`"action":"browser","event":"screenshot","x":0,"y":0`, 400},
		{`"action":"browser","event":"click","x":1.5,"y":1`, 400},
		{`"action":"browser","event":"eval","text":"invalid"`, 400},
		{`"action":"browser","event":"click","x":3,"x":0,"y":0`, 400},
		{`"action":"export_zip"`, 200},
		{`"action":"tree","archive":"sensitive-data"`, 400},
		{`"action":"write_file","filename":"src/home.ts","text":"sensitive-data"`, 200},
		{`"action":"import_zip","archive":"` + strings.Repeat("A", maxRequestBytes+16) + `"`, 200},
	} {
		w := httptest.NewRecorder()
		r := sandboxRequest(fmt.Sprintf(`{"id":"%s","confirmed":true,%s}`, testContainer, tc.args))
		h.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatalf("%s got %d", tc.args[:min(len(tc.args), 60)], w.Code)
		}
	}
	if strings.Contains(logs.String(), "sensitive-data") {
		t.Fatal("private input in audit log")
	}
}

type nodeFixture struct {
	*poolEngine
	runner Docker
}

func (n nodeFixture) RunTool(ctx context.Context, id string, argv []string, stdin string, limit int) (string, error) {
	return n.runner.RunTool(ctx, id, argv, stdin, limit)
}

// Exercise two independent authenticated HTTP gateways and their managers,
// sharing only the snapshot volume. The fixed ZIP/file helpers run in Python.
func TestTwoGatewayWorkspaceTransfer(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if validateSnapshotDir(dir) != nil {
		t.Skip("requires POSIX snapshot volume")
	}
	node := func() func(Request, int) map[string]any {
		d, _ := projectFixture(t)
		engine := nodeFixture{&poolEngine{files: map[string]string{}}, d}
		p := projectProfile()
		p.MemoryMB, p.CPUs, p.Pids, p.WorkMB = 1024, 2, 64, 256
		p.Actions = []string{"create", "tree", "write_file", "read_file", "snapshot", "restore", "destroy", "delete_snapshot"}
		m, err := New(engine, Config{SnapshotDir: dir, AutoSnapshotOnIdle: true, Capacity: 4, PerUser: 2, TimeoutSeconds: 12, IdleSeconds: 60, Profiles: []Profile{p}}, slog.New(slog.DiscardHandler))
		if err != nil {
			t.Fatal(err)
		}
		h := Handler(m, gatewayTestToken, slog.New(slog.DiscardHandler))
		return func(r Request, status int) map[string]any {
			t.Helper()
			r.Confirmed = r.Action != "list" && r.Action != "list_snapshots"
			data, _ := json.Marshal(r)
			req := sandboxRequest(string(data))
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			body := map[string]any{}
			if w.Code != status || json.NewDecoder(w.Body).Decode(&body) != nil {
				t.Fatalf("%s: %d", r.Action, w.Code)
			}
			return body
		}
	}
	a, b := node(), node()
	create := Request{Action: "create", Profile: "project-dev"}
	id := a(create, 200)["resident"].(map[string]any)["id"].(string)
	code := "console.log(42)"
	a(Request{ID: id, Action: "write_file", Filename: "demo/src/main.js", Text: &code}, 200)
	token := a(Request{ID: id, Action: "snapshot"}, 200)["snapshot"].(string)
	list := Request{Action: "list_snapshots", Profile: "project-dev"}
	items := b(list, 200)["snapshots"].([]any)
	if len(items) != 1 || items[0].(map[string]any)["snapshot"] != token {
		t.Fatal("shared snapshot missing", items)
	}
	restore := Request{Action: "restore", Profile: "project-dev", Snapshot: token, AutoSnapshot: true}
	result := b(restore, 200)["resident"].(map[string]any)
	if result["auto_snapshot"] != true {
		t.Fatal("restore lost save preference")
	}
	restored := result["id"].(string)
	if restored == id {
		t.Fatal("reused identity")
	}
	if b(Request{ID: restored, Action: "read_file", Filename: "demo/src/main.js"}, 200)["text"] != code {
		t.Fatal("workspace missing")
	}
	b(Request{ID: id, Action: "tree"}, 404)
	restore.Snapshot = "snap-" + strings.Repeat("0", 32)
	b(restore, 404)
	if n := len(b(Request{Action: "list"}, 200)["residents"].([]any)); n != 1 {
		t.Fatal("failed restore leaked a resident", n)
	}
	if a(Request{ID: id, Action: "read_file", Filename: "demo/src/main.js"}, 200)["text"] != code {
		t.Fatal("damaged source")
	}
	remove := Request{Action: "delete_snapshot", Profile: "project-dev", Snapshot: token}
	if b(remove, 200)["removed"] != true || len(a(list, 200)["snapshots"].([]any)) != 0 {
		t.Fatal("snapshot not removed on both gateways")
	}
	a(remove, 404)
	restore.Snapshot = token
	a(restore, 404)
	if b(Request{ID: restored, Action: "read_file", Filename: "demo/src/main.js"}, 200)["text"] != code {
		t.Fatal("deletion affected already restored workspace")
	}
}
