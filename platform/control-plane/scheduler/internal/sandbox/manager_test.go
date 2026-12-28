package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type poolEngine struct {
	mu                     sync.Mutex
	files                  map[string]string
	created, removed       int
	failCreate, failRemove bool
	run                    func(context.Context) error
}

func (f *poolEngine) Create(_ context.Context, id string, p Profile) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if p.Image == "" {
		panic("image lost")
	}
	f.created++
	f.files[id] = ""
	if f.failCreate {
		return errors.New("failed")
	}
	return nil
}
func (f *poolEngine) Remove(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failRemove {
		return ErrRuntime
	}
	delete(f.files, id)
	f.removed++
	return nil
}
func (f *poolEngine) Exec(ctx context.Context, id string, p Profile, code string) (Output, error) {
	if f.run != nil {
		if err := f.run(ctx); err != nil {
			return Output{}, err
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	previous, ok := f.files[id]
	if !ok {
		return Output{}, ErrRuntime
	}
	f.files[id] = code
	return Output{Stdout: previous}, nil
}

var firstOwner = Owner{"alpha", "user", "project"}
var newResident = Request{Action: "create", Profile: "py", Confirmed: true}
var oneShot = Request{Action: "run", Profile: "py", Code: "hidden data", Confirmed: true}

func testPool(t *testing.T) (*Manager, *poolEngine) {
	t.Helper()
	f := &poolEngine{files: map[string]string{}}
	cfg := Config{Capacity: 4, PerUser: 1, IdleSeconds: 120, TimeoutSeconds: 10, Profiles: []Profile{
		{ID: "py", Language: "python", Image: "private/py:1", CPUs: 1, MemoryMB: 256, Pids: 32, WorkMB: 32, Warm: 1},
		{ID: "js", Language: "node", Image: "private/js:1", CPUs: 2, MemoryMB: 512, Pids: 64, WorkMB: 64},
	}}
	m, err := New(f, cfg, slog.New(slog.NewJSONHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	return m, f
}

func TestPoolLifecycleAndOwnership(t *testing.T) {
	m, f := testPool(t)
	now := time.Now()
	m.now = func() time.Time { return now }
	ctx := t.Context()
	m.Replenish(ctx)
	m.Replenish(ctx)
	if l := m.list(t.Context(), firstOwner); l.Used != 1 || l.ReadyWarm != 1 || len(l.Residents) != 0 || l.Profiles[0].Image != "" {
		t.Fatalf("%+v", l)
	}
	result, err := m.Do(ctx, firstOwner, newResident)
	if err != nil || !result.(CreateResult).Prewarmed || f.created != 1 {
		t.Fatal(result, err)
	}
	id := result.(CreateResult).Resident.ID
	r := Request{Action: "run", ID: id, Code: "work", Confirmed: true}
	for _, other := range []Owner{{"other", "user", "project"}, {"alpha", "guest", "project"}, {"alpha", "user", "different"}} {
		if _, err := m.Do(ctx, other, r); !errors.Is(err, ErrNotFound) || len(m.list(t.Context(), other).Residents) != 0 {
			t.Fatal("scope violation", other, err)
		}
		if _, err := m.Do(ctx, other, Request{Action: "destroy", ID: id, Confirmed: true}); err != ErrNotFound {
			t.Fatal(err)
		}
	}
	if _, err := m.Do(ctx, Owner{"alpha", "user", "another"}, oneShot); err != ErrQuota {
		t.Fatal("per-user quota across projects", err)
	}
	for _, saved := range []string{"", "work"} {
		now = now.Add(time.Minute)
		v, err := m.Do(ctx, firstOwner, r)
		if err != nil || !v.(RunResult).Reused || v.(RunResult).Prewarmed || v.(RunResult).Stdout != saved {
			t.Fatal(v, err)
		}
		m.Reap()
	}
	if f.created != 1 || f.removed != 0 {
		t.Fatal("resident was not reused")
	}
	now = now.Add(121 * time.Second)
	if _, err = m.Do(ctx, firstOwner, r); err != ErrNotFound {
		t.Fatal("expired resident accepted")
	}
	m.Reap()
	if m.list(t.Context(), firstOwner).Used != 0 || f.removed != 1 {
		t.Fatal("idle cleanup")
	}
}

func TestPoolSingleUseWarmAndCold(t *testing.T) {
	m, f := testPool(t)
	ctx := t.Context()
	m.Replenish(ctx)
	js := oneShot
	js.Profile = "js"
	out, err := m.Do(ctx, firstOwner, js)
	if err != nil || out.(RunResult).Prewarmed || m.list(t.Context(), firstOwner).ReadyWarm != 1 {
		t.Fatal("wrong profile", out, err)
	}
	seen := map[string]bool{}
	for i, owner := range []Owner{firstOwner, {"alpha", "other", "project"}} {
		out, err := m.Do(ctx, owner, oneShot)
		if err != nil {
			t.Fatal(err)
		}
		r := out.(RunResult)
		if seen[r.ID] || r.Stdout != "" || r.Reused || r.Prewarmed != (i == 0) || len(f.files) != 0 {
			t.Fatal("dirty or reused", r)
		}
		seen[r.ID] = true
	}
	if f.created != 3 || f.removed != 3 {
		t.Fatal(f.created, f.removed)
	}
}

func TestPoolConcurrentClaimAndAbort(t *testing.T) {
	m, f := testPool(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	result, _ := m.Do(ctx, firstOwner, newResident)
	id := result.(CreateResult).Resident.ID
	entered := make(chan struct{})
	f.run = func(ctx context.Context) error { close(entered); <-ctx.Done(); return ctx.Err() }
	r := Request{Action: "run", ID: id, Confirmed: true, Code: "long"}
	done := make(chan error, 1)
	go func() { _, err := m.Do(ctx, firstOwner, r); done <- err }()
	<-entered
	if _, err := m.Do(ctx, firstOwner, r); err != ErrBusy {
		t.Fatal(err)
	}
	if _, err := m.Do(ctx, firstOwner, Request{Action: "destroy", ID: id, Confirmed: true}); err != ErrBusy {
		t.Fatal(err)
	}
	m.Reap()
	if m.list(t.Context(), firstOwner).Residents[0].State != "running" {
		t.Fatal("in-flight execution lost")
	}
	cancel()
	if err := <-done; err != ErrTimeout || len(f.files) != 0 {
		t.Fatal("abort did not destroy", err)
	}
}

func TestPoolRemovalFailureRetainsQuota(t *testing.T) {
	m, f := testPool(t)
	f.failRemove = true
	if _, err := m.Do(t.Context(), firstOwner, oneShot); err != ErrRuntime {
		t.Fatal(err)
	}
	if _, err := m.Do(t.Context(), firstOwner, oneShot); err != ErrQuota {
		t.Fatal("quota lost")
	}
	f.failRemove = false
	m.Reap()
	f.failCreate = true
	if _, err := m.Do(t.Context(), firstOwner, newResident); err != ErrRuntime || len(f.files) != 0 {
		t.Fatal("create failure", err)
	}
	f.failCreate = false
	out, _ := m.Do(t.Context(), firstOwner, newResident)
	if _, err := m.Do(t.Context(), firstOwner, Request{Action: "destroy", ID: out.(CreateResult).Resident.ID, Confirmed: true}); err != nil || len(f.files) != 0 {
		t.Fatal("destroy", err)
	}
}

func TestPoolGatewayContract(t *testing.T) {
	m, f := testPool(t)
	token := strings.Repeat("p", 36)
	h := Handler(m, token, m.log)
	invoke := func(body string, status int) string {
		req := httptest.NewRequest(http.MethodPost, "/v1/sandboxes", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Lumo-Realm", "r")
		req.Header.Set("X-Lumo-User", "u")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatal(w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	for _, body := range []string{
		`{"action":"create","profile":"py"}`,
		`{"action":"run","profile":"py","code":"x"}`,
		`{"action":"run","profile":"missing","confirmed":true,"code":"x"}`,
		`{"action":"run","profile":"py","confirmed":true,"code":"x","image":"unapproved"}`,
	} {
		invoke(body, 400)
	}
	if f.created != 0 {
		t.Fatal("invalid request reached engine")
	}
	var created CreateResult
	if err := json.Unmarshal([]byte(invoke(`{"action":"create","profile":"py","confirmed":true}`, 200)), &created); err != nil {
		t.Fatal(err)
	}
	if !dockerName.MatchString(created.Resident.ID) {
		t.Fatal(created)
	}
	if strings.Contains(invoke(`{"action":"list"}`, 200), "private/") {
		t.Fatal("inventory disclosed private registry")
	}
	body := `{"action":"run","id":"` + created.Resident.ID + `","code":"x","confirmed":true,"handoff_id":"example-task"}`
	if !strings.Contains(invoke(body, 200), `"reused":true`) {
		t.Fatal("resident not reused")
	}
}
