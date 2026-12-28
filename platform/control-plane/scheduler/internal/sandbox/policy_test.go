package sandbox

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func (f *poolEngine) Pause(context.Context, string) error  { return nil }
func (f *poolEngine) Resume(context.Context, string) error { return nil }
func (f *poolEngine) ReadFile(_ context.Context, id, _ string) (string, error) {
	return f.files[id], nil
}
func (f *poolEngine) WriteFile(_ context.Context, id, _, text string) error {
	f.files[id] = text
	return nil
}

func sandboxPolicy(t *testing.T) (*Manager, *poolEngine) {
	t.Helper()
	m, f := testPool(t)
	cfg := m.config
	profile := m.profiles["py"]
	profile.Roles = []string{"analyst"}
	profile.Realms = []string{firstOwner.Realm}
	profile.Projects = []string{firstOwner.Project}
	profile.Actions = []string{"create", "run", "destroy", "pause", "resume", "write_file", "read_file"}
	profile.Isolation = "gvisor"
	profile.TimeoutSeconds = 3
	profile.OutputKB = 1
	cfg.Profiles = []Profile{profile}
	m, err := New(f, cfg, m.log)
	if err != nil {
		t.Fatal(err)
	}
	return m, f
}
func TestPolicyChecksIdentityBeforeEveryAction(t *testing.T) {
	m, f := sandboxPolicy(t)
	ctx := withRoles(t.Context(), []string{"analyst"})
	m.Replenish(ctx)
	for _, tc := range []struct {
		ctx  context.Context
		user Owner
	}{
		{withRoles(ctx, []string{"admin"}), firstOwner},
		{ctx, Owner{firstOwner.Realm, "user", "unrelated"}},
		{ctx, Owner{"unrelated", "user", firstOwner.Project}},
		{t.Context(), firstOwner},
	} {
		l := m.list(tc.ctx, tc.user)
		if len(l.Profiles) != 0 || l.ReadyWarm != 0 {
			t.Fatal("private profile disclosed", l)
		}
		if _, err := m.Do(tc.ctx, tc.user, newResident); err != ErrDenied {
			t.Fatal(err)
		}
	}
	if _, err := m.Do(ctx, firstOwner, oneShot); err != ErrDenied {
		t.Fatal("temporary bypass", err)
	}
	listing := m.list(ctx, firstOwner)
	if len(listing.Profiles) != 1 || listing.ReadyWarm != 1 {
		t.Fatal(listing)
	}
	buf, _ := json.Marshal(listing)
	for _, secret := range []string{"analyst", "private/py", "projects", "realms", "roles"} {
		if strings.Contains(string(buf), secret) {
			t.Fatal("sensitive policy details", string(buf))
		}
	}
	out, err := m.Do(ctx, firstOwner, newResident)
	if err != nil {
		t.Fatal(err)
	}
	id := out.(CreateResult).Resident.ID
	if _, err = m.Do(t.Context(), firstOwner, Request{Action: "destroy", ID: id, Confirmed: true}); err != ErrDenied {
		t.Fatal("lost role", err)
	}
	if len(m.list(t.Context(), firstOwner).Residents) > 0 || len(f.files) != 1 {
		t.Fatal("resident exposure")
	}
}

func TestResidentPauseResumeAndWorkspacePolicy(t *testing.T) {
	m, f := sandboxPolicy(t)
	ctx := withRoles(t.Context(), []string{"analyst"})
	now := time.Now()
	m.now = func() time.Time { return now }
	out, err := m.Do(ctx, firstOwner, newResident)
	if err != nil {
		t.Fatal(err)
	}
	id := out.(CreateResult).Resident.ID
	text := strings.Repeat("数据", 600)
	write := Request{ID: id, Action: "write_file", Filename: "data.txt", Text: &text, Confirmed: true}
	read := Request{ID: id, Action: "read_file", Filename: "data.txt", Confirmed: true}
	invoke := func(req Request, expected error) any {
		t.Helper()
		value, err := m.Do(ctx, firstOwner, req)
		if err != expected {
			t.Fatal(req.Action, err, "expected", expected)
		}
		return value
	}
	invoke(write, nil)
	pause, resume := Request{ID: id, Action: "pause", Confirmed: true}, Request{ID: id, Action: "resume", Confirmed: true}
	invoke(resume, ErrBusy)
	invoke(pause, nil)
	if len(f.files) != 1 || m.list(ctx, firstOwner).Residents[0].State != "paused" {
		t.Fatal("paused workspace lost")
	}
	invoke(pause, ErrBusy)
	invoke(read, ErrBusy)
	invoke(write, ErrBusy)
	invoke(resume, nil)
	if invoke(read, nil).(map[string]string)["text"] != text {
		t.Fatal("text did not survive pause")
	}
	run := Request{ID: id, Action: "run", Code: "print(1)", Confirmed: true}
	result := invoke(run, nil).(RunResult)
	if !result.Truncated || len(result.Stdout) > 1024 || strings.Contains(result.Stdout, "�") {
		t.Fatal("byte quota")
	}
	invoke(pause, nil)
	now = now.Add(130 * time.Second)
	m.Reap()
	if len(f.files) != 0 {
		t.Fatal("paused container not released")
	}
}

func TestSandboxPolicyFailClosed(t *testing.T) {
	m, f := testPool(t)
	for _, bad := range []func(*Profile){
		func(p *Profile) { p.Actions = []string{"terminal"} },
		func(p *Profile) { p.OutputKB = 65 },
		func(p *Profile) { p.TimeoutSeconds = m.config.TimeoutSeconds + 1 },
		func(p *Profile) { p.Isolation = "host" },
		func(p *Profile) { p.Workspace = "readonly"; p.Actions = []string{"create", "write_file"} },
		func(p *Profile) { p.Network = "host" },
		func(p *Profile) { p.Network = "my-bridge"; p.Warm = 0 },
		func(p *Profile) { p.Actions = []string{"run", "run"} },
	} {
		cfg := m.config
		p := m.profiles["py"]
		bad(&p)
		cfg.Profiles = []Profile{p}
		if _, err := New(f, cfg, m.log); err != ErrInvalid {
			t.Fatal("invalid policy accepted", p)
		}
	}
	id := "lumo-sb-" + strings.Repeat("1", 32)
	for _, req := range []Request{
		{Action: "run", Profile: "py", Code: "1", Filename: "data", Confirmed: true},
		{Action: "read_file", ID: id, Confirmed: true, Filename: "../path"},
		{Action: "read_file", ID: id, Filename: "x"},
		{Action: "write_file", ID: id, Confirmed: true, Filename: "x"},
		{Action: "pause", ID: id, Confirmed: true, Code: "x"},
	} {
		if req.valid() {
			t.Fatal("invalid control allowed", req)
		}
	}
	p := m.profiles["py"]
	p.Network = "internal-42"
	p.Warm = 0
	p.Roles = []string{"team"}
	p.Realms = []string{"alpha"}
	if !normalizePolicy(&p, m.config.TimeoutSeconds) || p.public().Network != "internal" {
		t.Fatal("internal network policy", p)
	}
	p.Roles = []string{}
	if p.visible(t.Context(), firstOwner) {
		t.Fatal("empty role allowlist permits access")
	}
}
