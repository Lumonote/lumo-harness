package sandbox

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

type verifiedRoles struct{}

// Only called by the authenticated gateway transport. Roles are reevaluated
// for each action; they are not part of the durable owner key.
func withRoles(ctx context.Context, roles []string) context.Context {
	return context.WithValue(ctx, verifiedRoles{}, slices.Clone(roles))
}

func requestRoles(ctx context.Context) []string {
	roles, _ := ctx.Value(verifiedRoles{}).([]string)
	return roles
}

func normalizePolicy(p *Profile, poolTimeout int) bool {
	if p.Workspace == "" {
		p.Workspace = "scratch"
	}
	if p.Isolation == "" {
		p.Isolation = "default"
	}
	if p.Network == "" {
		p.Network = "none"
	}
	if p.TimeoutSeconds == 0 {
		p.TimeoutSeconds = poolTimeout
	}
	if p.OutputKB == 0 {
		p.OutputKB = 64
	}
	if !validDockerProfile(*p) || p.TimeoutSeconds < 1 || p.TimeoutSeconds > poolTimeout || p.OutputKB < 1 || p.OutputKB > 64 {
		return false
	}
	if p.Actions == nil {
		p.Actions = []string{"temporary", "create", "run", "destroy"}
		if p.Language == "browser" {
			p.Actions = []string{"create", "browser", "destroy"}
		}
	}
	p.Actions = slices.Clone(p.Actions)
	p.Users = slices.Clone(p.Users)
	p.Roles = slices.Clone(p.Roles)
	p.Realms = slices.Clone(p.Realms)
	p.Projects = slices.Clone(p.Projects)
	for _, ids := range [][]string{p.Users, p.Roles, p.Realms, p.Projects} {
		for _, id := range ids {
			if !ownerKey.MatchString(id) {
				return false
			}
		}
	}
	for _, role := range p.Roles {
		if len(role) > 64 {
			return false
		}
	}
	for i, a := range p.Actions {
		if slices.Contains(p.Actions[:i], a) {
			return false
		}
		switch a {
		case "create", "destroy", "pause", "resume":
		case "temporary", "run":
			if p.Language == "browser" {
				return false
			}
		case "browser":
			if p.Language != "browser" {
				return false
			}
		case "snapshot", "restore", "delete_snapshot", "tree", "import_zip", "export_zip":
			if !p.projectWorkspace() {
				return false
			}
		case "write_file", "read_file":
			if p.Workspace != "scratch" || p.Language == "browser" {
				return false
			}
		default:
			return false
		}
	}
	// An internal network may connect peer containers. Only an explicitly
	// restricted profile can opt into this shared trust zone.
	if p.Network != "none" && (len(p.Roles) == 0 || len(p.Realms) != 1) {
		return false
	}
	return true
}

func (p Profile) public() Profile {
	p.Image = ""
	p.Users, p.NodeSelector, p.GPUDevices = nil, nil, nil
	p.BrowserHosts = slices.Clone(p.BrowserHosts)
	p.Roles, p.Realms, p.Projects = nil, nil, nil
	if p.Network != "none" {
		p.Network = "internal"
	}
	p.Actions = slices.Clone(p.Actions)
	return p
}

func (p Profile) visible(ctx context.Context, owner Owner) bool {
	if len(p.Actions) == 0 || (p.Realms != nil && !slices.Contains(p.Realms, owner.Realm)) ||
		(p.Projects != nil && !slices.Contains(p.Projects, owner.Project)) {
		return false
	}
	if (p.Roles == nil && p.Users == nil) || slices.Contains(p.Users, owner.User) {
		return true
	}
	for _, role := range requestRoles(ctx) {
		if slices.Contains(p.Roles, role) {
			return true
		}
	}
	return false
}

func (p Profile) allows(ctx context.Context, owner Owner, action string) bool {
	return p.visible(ctx, owner) && slices.Contains(p.Actions, action)
}

// The container pipes have their own absolute limit; apply the template's
// smaller display budget to the combined stdout and stderr without splitting UTF-8.
func (o *Output) limit(remaining int) {
	for _, field := range []*string{&o.Stdout, &o.Stderr} {
		s := strings.ToValidUTF8(*field, "�")
		if len(s) > remaining {
			o.Truncated = true
			s = s[:remaining]
			for !utf8.ValidString(s) {
				s = s[:len(s)-1]
			}
		}
		*field = s
		remaining -= len(s)
	}
}

// claim() has already taken the resident's exclusive lease. If Docker stops
// responding its actual state is ambiguous, so quarantine it instead of reuse.
func (m *Manager) control(ctx context.Context, s *slot, r Request, p Profile) (any, error) {
	if r.Action != "pause" && r.Action != "resume" && (p.projectWorkspace() || p.Language == "browser") {
		return m.toolControl(ctx, s, r, p)
	}
	if (r.Action == "read_file" || r.Action == "write_file") && !validFileName(r.Filename) {
		m.settle(s, "ready")
		return nil, ErrInvalid
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(min(10, p.TimeoutSeconds))*time.Second)
	defer cancel()
	var err error
	var text string
	state := "ready"
	switch r.Action {
	case "pause":
		state = "paused"
		err = m.engine.Pause(ctx, s.ID)
	case "resume":
		err = m.engine.Resume(ctx, s.ID)
	case "read_file":
		text, err = m.engine.ReadFile(ctx, s.ID, r.Filename)
	case "write_file":
		err = m.engine.WriteFile(ctx, s.ID, r.Filename, *r.Text)
	default:
		err = ErrInvalid
	}
	if errors.Is(err, ErrBusy) && (r.Action == "pause" || r.Action == "resume") {
		if r.Action == "pause" {
			m.settle(s, "ready")
		} else {
			m.settle(s, "paused")
		}
		return nil, ErrBusy
	}
	if ctx.Err() != nil || (err != nil && !errors.Is(err, ErrInvalid)) {
		expired := ctx.Err() != nil
		_ = m.remove(s, "control_aborted")
		if expired {
			return nil, ErrTimeout
		}
		return nil, ErrRuntime
	}
	resident := m.settle(s, state)
	if err != nil {
		return nil, err
	}
	switch r.Action {
	case "read_file":
		return map[string]string{"text": text}, nil
	case "write_file":
		return map[string]bool{"written": true}, nil
	default:
		return map[string]Resident{"resident": resident}, nil
	}
}
