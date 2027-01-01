// Package sandbox manages a single cluster execution pool on its own host.
// A resident is explicitly addressed and never transferred between owners.
package sandbox

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"log/slog"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

var (
	ErrInvalid  = errors.New("invalid sandbox request")
	ErrDenied   = errors.New("sandbox access denied")
	ErrBusy     = errors.New("sandbox busy")
	ErrQuota    = errors.New("pool quota exceeded")
	ErrRuntime  = errors.New("sandbox runtime unavailable")
	ErrTimeout  = errors.New("sandbox deadline exceeded")
	ErrNotFound = errors.New("sandbox unavailable")
	handoffKey  = regexp.MustCompile("^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$")
	ownerKey    = regexp.MustCompile("^[A-Za-z0-9._:-]{1,128}$")
)

type Profile struct {
	GPUs           int               `json:"gpus,omitempty"`
	GPUDevices     []string          `json:"-"`
	NodeSelector   map[string]string `json:"node_selector,omitempty"`
	BrowserHosts   []string          `json:"browser_hosts,omitempty"`
	Users          []string          `json:"users,omitempty"`
	WarmReady      int               `json:"warm_ready"`
	GPUAvailable   *int              `json:"gpu_available,omitempty"`
	Isolation      string            `json:"isolation,omitempty"`
	Workspace      string            `json:"workspace,omitempty"`
	Network        string            `json:"network,omitempty"`
	TimeoutSeconds int               `json:"timeout_seconds,omitempty"`
	OutputKB       int               `json:"output_kb,omitempty"`
	Actions        []string          `json:"actions"`
	Roles          []string          `json:"roles,omitempty"`
	Realms         []string          `json:"realms,omitempty"`
	Projects       []string          `json:"projects,omitempty"`
	Warm           int               `json:"warm,omitempty"`
	ID             string            `json:"id"`
	Image          string            `json:"image,omitempty"`
	Language       string            `json:"language"`
	CPUs           int               `json:"cpus"`
	MemoryMB       int               `json:"memory_mb"`
	Pids           int               `json:"pids"`
	WorkMB         int               `json:"work_mb"`
}

type Output struct {
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr"`
	ExitCode  int    `json:"exit_code"`
	Truncated bool   `json:"truncated"`
}

type Config struct {
	AutoSnapshotOnIdle bool      `json:"auto_snapshot_on_idle,omitempty"`
	SnapshotTTLSeconds int       `json:"snapshot_ttl_seconds,omitempty"`
	SnapshotCapacity   int       `json:"snapshot_capacity,omitempty"`
	SnapshotPerUser    int       `json:"snapshot_per_user,omitempty"`
	SnapshotDir        string    `json:"snapshot_dir,omitempty"`
	GPUDevices         []string  `json:"gpu_devices,omitempty"`
	StartupSeconds     int       `json:"startup_seconds,omitempty"`
	Profiles           []Profile `json:"profiles"`
	Capacity           int       `json:"capacity"`
	PerUser            int       `json:"per_user"`
	IdleSeconds        int       `json:"idle_seconds"`
	TimeoutSeconds     int       `json:"timeout_seconds"`
}
type Owner struct{ Realm, User, Project string }

func (owner Owner) valid() bool {
	return ownerKey.MatchString(owner.Realm) && ownerKey.MatchString(owner.User) && (owner.Project == "" || ownerKey.MatchString(owner.Project))
}

type Request struct {
	AutoSnapshot bool    `json:"auto_snapshot,omitempty"`
	Event        string  `json:"event,omitempty"`
	X            int     `json:"x,omitempty"`
	Y            int     `json:"y,omitempty"`
	Snapshot     string  `json:"snapshot,omitempty"`
	Archive      string  `json:"archive,omitempty"`
	Filename     string  `json:"filename,omitempty"`
	Text         *string `json:"text,omitempty"`
	Action       string  `json:"action"`
	ID           string  `json:"id,omitempty"`
	Profile      string  `json:"profile,omitempty"`
	Code         string  `json:"code,omitempty"`
	Confirmed    bool    `json:"confirmed,omitempty"`
	HandoffID    string  `json:"handoff_id,omitempty"`
}

func (r Request) valid() bool {
	if r.AutoSnapshot && r.Action != "create" && r.Action != "restore" {
		return false
	}
	if r.Action == "list" {
		return r == (Request{Action: "list"})
	}
	if r.Action == "list_snapshots" {
		return dockerKey.MatchString(r.Profile) && r == (Request{Action: r.Action, Profile: r.Profile})
	}
	if !r.Confirmed {
		return false
	}
	named := dockerName.MatchString(r.ID) && r.Profile == ""
	fresh := dockerKey.MatchString(r.Profile) && r.ID == ""
	if r.Action == "restore" || r.Action == "delete_snapshot" {
		return fresh && snapshotKeyPattern.MatchString(r.Snapshot) && r == (Request{Action: r.Action, Confirmed: true, Profile: r.Profile, Snapshot: r.Snapshot, AutoSnapshot: r.AutoSnapshot})
	}
	if r.Snapshot != "" {
		return false
	}
	if r.Action == "import_zip" {
		return named && len(r.Archive) > 0 && len(r.Archive) <= base64.StdEncoding.EncodedLen(projectArchiveLimit) && r == (Request{Action: r.Action, Confirmed: true, ID: r.ID, Archive: r.Archive})
	}
	if r.Archive != "" {
		return false
	}
	if r.Action == "browser" {
		return named && r.Filename == "" && r.Code == "" && r.HandoffID == "" && validBrowser(r)
	}
	if r.Event != "" || r.X != 0 || r.Y != 0 {
		return false
	}
	if r.Action == "read_file" || r.Action == "write_file" {
		if !named || !validProjectPath(r.Filename) || r.Code != "" || r.HandoffID != "" {
			return false
		}
		if r.Action == "write_file" {
			return r.Text != nil && validFileText(*r.Text)
		}
		return r.Text == nil
	}
	if r.Filename != "" || r.Text != nil {
		return false
	}
	switch r.Action {
	case "create":
		return fresh && r.Code == "" && r.HandoffID == ""
	case "destroy", "pause", "resume", "tree", "export_zip", "snapshot":
		return named && r.Code == "" && r.HandoffID == ""
	case "run":
		return (named || fresh) && (r.HandoffID == "" || handoffKey.MatchString(r.HandoffID)) &&
			len(r.Code) <= 32<<10 && utf8.ValidString(r.Code) && strings.TrimSpace(r.Code) != "" && !strings.ContainsRune(r.Code, 0)
	}
	return false
}

type Resident struct {
	OccupiedSeconds *int64    `json:"occupied_seconds,omitempty"`
	AutoSnapshot    bool      `json:"auto_snapshot,omitempty"`
	ID              string    `json:"id"`
	Profile         string    `json:"profile"`
	State           string    `json:"state"`
	CreatedAt       time.Time `json:"created_at"`
	ExpiresAt       time.Time `json:"expires_at"`
}
type CreateResult struct {
	Prewarmed bool     `json:"prewarmed"`
	Resident  Resident `json:"resident"`
	StartupMS int64    `json:"startup_ms"`
}
type RunResult struct {
	Prewarmed bool `json:"prewarmed"`
	Output
	ID          string `json:"id"`
	StartupMS   int64  `json:"startup_ms"`
	ExecutionMS int64  `json:"execution_ms"`
	Reused      bool   `json:"reused"`
}
type Listing struct {
	AutoSnapshotOnIdle bool       `json:"auto_snapshot_on_idle,omitempty"`
	Backend            string     `json:"backend"`
	Available          int        `json:"available"`
	ReadyWarm          int        `json:"ready_warm"`
	Profiles           []Profile  `json:"profiles"`
	Residents          []Resident `json:"residents"`
	IdleSeconds        int        `json:"idle_seconds"`
	TimeoutSeconds     int        `json:"timeout_seconds"`
	Capacity           int        `json:"capacity"`
	Used               int        `json:"used"`
}

type toolRunner interface {
	RunTool(context.Context, string, []string, string, int) (string, error)
}

// Engine provides both the execution and the reconciliation operations needed by a gateway.
type Engine interface {
	runtime
	toolRunner
	Check(context.Context) error
	Cleanup(context.Context) error
}

type enginePolicy interface {
	Backend() string
	ValidateProfile(Profile) error
}
type runtime interface {
	Pause(context.Context, string) error
	Resume(context.Context, string) error
	ReadFile(context.Context, string, string) (string, error)
	WriteFile(context.Context, string, string, string) error
	Create(context.Context, string, Profile) error
	Exec(context.Context, string, Profile, string) (Output, error)
	Remove(context.Context, string) error
}
type slot struct {
	assignedAt time.Time
	devices    []string
	prewarmed  bool
	Resident
	owner     Owner
	ephemeral bool
	retry     bool
}

type Manager struct {
	backend  string
	engine   runtime
	config   Config
	profiles map[string]Profile
	log      *slog.Logger
	now      func() time.Time
	mu       sync.Mutex
	slots    map[string]*slot
	nextWarm int
}

func New(engine runtime, cfg Config, log *slog.Logger) (*Manager, error) {
	if engine == nil || log == nil || cfg.Capacity < 1 || cfg.Capacity > 256 || cfg.PerUser < 1 || cfg.PerUser > cfg.Capacity ||
		cfg.TimeoutSeconds < 1 || cfg.TimeoutSeconds > 600 || cfg.IdleSeconds < 1 || cfg.IdleSeconds > 86400 ||
		len(cfg.Profiles) == 0 || len(cfg.Profiles) > 64 {
		return nil, ErrInvalid
	}
	if !cfg.snapshots().valid() || (cfg.AutoSnapshotOnIdle && cfg.SnapshotDir == "") {
		return nil, ErrInvalid
	}
	backend := "docker"
	if policy, ok := engine.(enginePolicy); ok {
		backend = policy.Backend()
	}
	if cfg.StartupSeconds == 0 {
		cfg.StartupSeconds = 12
		if backend == "kubernetes" {
			cfg.StartupSeconds = 90
		}
	}
	if cfg.StartupSeconds < 1 || cfg.StartupSeconds > 120 || !validDevices(cfg.GPUDevices) ||
		(backend == "kubernetes" && len(cfg.GPUDevices) > 0) || validateSnapshotDir(cfg.SnapshotDir) != nil {
		return nil, ErrInvalid
	}
	cfg.GPUDevices = append([]string(nil), cfg.GPUDevices...)
	profiles := make(map[string]Profile)
	cfg.Profiles = append([]Profile(nil), cfg.Profiles...)
	warm := 0
	for i, p := range cfg.Profiles {
		if p.Warm < 0 || p.Warm > cfg.Capacity/2 {
			return nil, ErrInvalid
		}
		warm += p.Warm
		if warm > cfg.Capacity/2 {
			return nil, ErrInvalid
		}
		if !dockerKey.MatchString(p.ID) || profiles[p.ID].ID != "" || (p.Language != "browser" && interpreter(p.Language) == nil) ||
			len(p.Image) < 1 || len(p.Image) > 512 || strings.ContainsAny(p.Image, " \t\r\n\x00") || strings.HasPrefix(p.Image, "-") ||
			p.CPUs < 1 || p.CPUs > 128 || p.MemoryMB < 32 || p.MemoryMB > 1048576 || p.Pids < 8 || p.Pids > 4096 || p.WorkMB < 1 || p.WorkMB >= p.MemoryMB {
			return nil, ErrInvalid
		}
		if !normalizePolicy(&p, cfg.TimeoutSeconds) || !validateCapabilities(&p, cfg, engine) {
			return nil, ErrInvalid
		}
		profiles[p.ID] = p
		cfg.Profiles[i] = p.public()
	}
	return &Manager{backend: backend, engine: engine, config: cfg, profiles: profiles, log: log, now: time.Now, slots: map[string]*slot{}}, nil
}

func (m *Manager) list(ctx context.Context, owner Owner) Listing {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := Listing{Backend: m.backend, Available: m.config.PerUser, Profiles: []Profile{}, Residents: []Resident{}, IdleSeconds: m.config.IdleSeconds,
		TimeoutSeconds: m.config.TimeoutSeconds, Capacity: m.config.Capacity, Used: len(m.slots), AutoSnapshotOnIdle: m.config.AutoSnapshotOnIdle}
	warm := make(map[string]int)
	for _, s := range m.slots {
		if s.owner.Realm == owner.Realm && s.owner.User == owner.User {
			out.Available--
		}
		if s.State == "warm" && s.ExpiresAt.After(m.now()) {
			warm[s.Profile]++
		}
	}
	available := len(m.freeGPUs())
	visible := map[string]bool{}
	for _, p := range m.config.Profiles {
		if m.profiles[p.ID].visible(ctx, owner) {
			visible[p.ID] = true
			p.WarmReady = warm[p.ID]
			if p.GPUs > 0 && m.backend == "docker" {
				p.GPUAvailable = &available
			}
			out.Profiles = append(out.Profiles, p)
		}
	}
	now := m.now()
	for _, s := range m.slots {
		if !visible[s.Profile] {
			continue
		}
		if s.State == "warm" && s.ExpiresAt.After(m.now()) {
			out.ReadyWarm++
		}
		if !s.ephemeral && s.owner == owner {
			// CreatedAt governs the container's lifetime. Prewarming is not
			// time occupied by this user. Keep the estimate out of slot state.
			item := s.Resident
			if !s.assignedAt.IsZero() && !now.Before(s.assignedAt) {
				seconds := int64(now.Sub(s.assignedAt) / time.Second)
				item.OccupiedSeconds = &seconds
			}
			out.Residents = append(out.Residents, item)
		}
	}
	sort.Slice(out.Residents, func(i, j int) bool { return out.Residents[i].CreatedAt.Before(out.Residents[j].CreatedAt) })
	return out
}

func (m *Manager) expiry(s *slot) time.Time {
	idle := m.now().Add(time.Duration(m.config.IdleSeconds) * time.Second)
	// PID 1 expires after a day even during a control plane outage.
	deadline := s.CreatedAt.Add(24 * time.Hour)
	if idle.Before(deadline) {
		return idle
	}
	return deadline
}

// Admission and claiming are atomic. Never hold the lock over Docker I/O.
// Charge quotas across projects, but scope capability to the exact project.
func (m *Manager) claim(ctx context.Context, owner Owner, r Request) (*slot, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if r.ID != "" {
		s := m.slots[r.ID]
		if s == nil || s.ephemeral || s.owner != owner {
			return nil, ErrNotFound
		}
		if !m.profiles[s.Profile].allows(ctx, owner, r.Action) {
			return nil, ErrDenied
		}
		switch s.State {
		case "ready":
			if r.Action == "resume" {
				return nil, ErrBusy
			}
		case "paused":
			if r.Action != "resume" && r.Action != "destroy" {
				return nil, ErrBusy
			}
		default:
			return nil, ErrBusy
		}
		if r.Action == "destroy" {
			s.State = "removing"
		} else {
			if !s.ExpiresAt.After(m.now()) {
				return nil, ErrNotFound
			}
			s.State = "running"
		}
		return s, nil
	}
	p, ok := m.profiles[r.Profile]
	if !ok {
		return nil, ErrInvalid
	}
	action := r.Action
	if action == "run" {
		action = "temporary"
	}
	if !p.allows(ctx, owner, action) || (action == "restore" && !p.allows(ctx, owner, "create")) ||
		(r.AutoSnapshot && (!m.config.AutoSnapshotOnIdle || !p.allows(ctx, owner, "snapshot"))) {
		return nil, ErrDenied
	}
	count := 0
	for _, s := range m.slots {
		if s.owner.Realm == owner.Realm && s.owner.User == owner.User {
			count++
		}
	}
	if count >= m.config.PerUser {
		return nil, ErrQuota
	}
	for _, s := range m.slots {
		if s.State == "warm" && s.Profile == r.Profile && s.ExpiresAt.After(m.now()) {
			s.owner = owner
			s.assignedAt = m.now()
			s.ephemeral = r.Action == "run"
			s.AutoSnapshot = r.AutoSnapshot
			s.State = "running"
			s.prewarmed = true
			return s, nil
		}
	}
	if len(m.slots) >= m.config.Capacity {
		return nil, ErrQuota
	}
	var devices []string
	if p.GPUs > 0 && m.backend == "docker" {
		free := m.freeGPUs()
		if len(free) < p.GPUs {
			return nil, ErrQuota
		}
		devices = free[:p.GPUs]
	}
	s := m.reserve(owner, r.Profile, r.Action == "run")
	s.assignedAt = s.CreatedAt
	s.devices = devices
	s.AutoSnapshot = r.AutoSnapshot
	return s, nil
}

func (m *Manager) reserve(owner Owner, profile string, temporary bool) *slot {
	var raw [16]byte
	rand.Read(raw[:])
	s := &slot{Resident: Resident{ID: "lumo-sb-" + hex.EncodeToString(raw[:]), Profile: profile, State: "creating", CreatedAt: m.now()},
		owner: owner, ephemeral: temporary}
	s.ExpiresAt = m.expiry(s)
	m.slots[s.ID] = s
	return s
}

func (m *Manager) settle(s *slot, state string) Resident {
	m.mu.Lock()
	defer m.mu.Unlock()
	s.State = state
	s.ExpiresAt = m.expiry(s)
	return s.Resident
}

// Cleanup is independent of the HTTP deadline. A failed removal still counts
// toward quota and cannot be checked out again. Reap retries those removals.
func (m *Manager) remove(s *slot, reason string) error {
	m.mu.Lock()
	s.State = "removing"
	m.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	err := m.engine.Remove(ctx, s.ID)
	m.mu.Lock()
	if err == nil {
		delete(m.slots, s.ID)
	} else {
		s.retry = true
	}
	m.mu.Unlock()
	m.log.Info("sandbox.cleanup", "id", s.ID, "reason", reason, "removed", err == nil, "realm", s.owner.Realm, "user", s.owner.User, "project", s.owner.Project)
	if err != nil {
		return ErrRuntime
	}
	return nil
}

func (m *Manager) Reap() {
	m.mu.Lock()
	type cleanup struct {
		slot *slot
		save bool
	}
	var expired []cleanup
	for _, s := range m.slots {
		if s.retry || ((s.State == "ready" || s.State == "paused" || s.State == "warm") && !s.ExpiresAt.After(m.now())) {
			// Reserve the slot before doing any I/O. Never thaw a paused
			// workspace, and never save a second copy on a cleanup retry.
			save := s.State == "ready" && s.AutoSnapshot && !s.ephemeral && !s.retry
			expired = append(expired, cleanup{s, save})
			s.retry = false
			s.State = "removing"
		}
	}
	m.mu.Unlock()
	var wg sync.WaitGroup
	workers := make(chan struct{}, 8)
	for _, task := range expired {
		workers <- struct{}{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-workers }()
			if task.save {
				m.saveOnIdle(task.slot)
			}
			_ = m.remove(task.slot, "expired_or_retry")
		}()
	}
	wg.Wait()
}

func (m *Manager) Do(ctx context.Context, owner Owner, r Request) (any, error) {
	if !owner.valid() {
		return nil, ErrDenied
	}
	if !r.valid() {
		return nil, ErrInvalid
	}
	if r.Action == "list" {
		return m.list(ctx, owner), nil
	}
	if ctx.Err() != nil {
		return nil, ErrTimeout
	}
	if r.Action == "list_snapshots" || r.Action == "delete_snapshot" {
		return m.manageSnapshots(ctx, owner, r)
	}
	s, err := m.claim(ctx, owner, r)
	if err != nil {
		return nil, err
	}
	if r.Action == "destroy" {
		if err := m.remove(s, "destroy"); err != nil {
			return nil, err
		}
		return map[string]bool{"removed": true}, nil
	}
	profile := m.profiles[s.Profile]
	profile.GPUDevices = s.devices
	if r.Action != "run" && r.Action != "create" && r.Action != "restore" {
		return m.control(ctx, s, r, profile)
	}
	var startup int64
	if r.ID == "" && !s.prewarmed {
		start := m.now()
		initCtx, cancel := context.WithTimeout(ctx, time.Duration(m.config.StartupSeconds)*time.Second)
		err = m.start(initCtx, s.ID, profile)
		expired := initCtx.Err() != nil
		cancel()
		startup = m.now().Sub(start).Milliseconds()
		if err != nil || expired {
			_ = m.remove(s, "startup_failed")
			if expired {
				return nil, ErrTimeout
			}
			return nil, ErrRuntime
		}
	}
	if r.Action == "restore" {
		if _, err := m.runTool(ctx, s, r, profile); err != nil {
			_ = m.remove(s, "restore_failed")
			return nil, err
		}
	}
	if r.Action == "create" || r.Action == "restore" {
		return CreateResult{Resident: m.settle(s, "ready"), StartupMS: startup, Prewarmed: s.prewarmed}, nil
	}
	start := m.now()
	runCtx, cancel := context.WithTimeout(ctx, time.Duration(profile.TimeoutSeconds)*time.Second)
	out, err := m.engine.Exec(runCtx, s.ID, profile, r.Code)
	expired := runCtx.Err() != nil
	cancel()
	elapsed := m.now().Sub(start).Milliseconds()
	if expired || err != nil {
		_ = m.remove(s, "execution_aborted")
		if expired {
			return nil, ErrTimeout
		}
		return nil, ErrRuntime
	}
	if s.ephemeral {
		if err := m.remove(s, "temporary"); err != nil {
			return nil, err
		}
	} else {
		m.settle(s, "ready")
	}
	out.limit(profile.OutputKB * 1024)
	return RunResult{Prewarmed: r.ID == "" && s.prewarmed, Output: out, ID: s.ID, StartupMS: startup, ExecutionMS: elapsed, Reused: r.ID != ""}, nil
}

// Replenish starts at most one clean container per call. No user data or
// user-owned slot can enter this inventory, even after a successful run.
// Keep one slot available for a cold miss under mixed-profile workloads.
func (m *Manager) Replenish(ctx context.Context) {
	m.mu.Lock()
	if len(m.slots) >= m.config.Capacity-1 || ctx.Err() != nil {
		m.mu.Unlock()
		return
	}
	counts := map[string]int{}
	for _, s := range m.slots {
		if s.owner == (Owner{}) {
			counts[s.Profile]++
		}
	}
	var s *slot
	// A missing image in one template should not starve the other pools.
	for offset := range m.config.Profiles {
		index := (m.nextWarm + offset) % len(m.config.Profiles)
		p := m.config.Profiles[index]
		if counts[p.ID] < p.Warm && len(p.Actions) != 0 {
			m.nextWarm = (index + 1) % len(m.config.Profiles)
			s = m.reserve(Owner{}, p.ID, true)
			break
		}
	}
	m.mu.Unlock()
	if s == nil {
		return
	}
	start := m.now()
	initCtx, cancel := context.WithTimeout(ctx, time.Duration(m.config.StartupSeconds)*time.Second)
	defer cancel()
	err := m.start(initCtx, s.ID, m.profiles[s.Profile])
	if err != nil || initCtx.Err() != nil {
		_ = m.remove(s, "prewarm_failed")
		return
	}
	m.mu.Lock()
	s.State = "warm"
	s.ExpiresAt = s.CreatedAt.Add(time.Hour)
	m.mu.Unlock()
	m.log.Info("sandbox.prewarm", "profile", s.Profile, "id", s.ID, "startup_ms", m.now().Sub(start).Milliseconds())
}
