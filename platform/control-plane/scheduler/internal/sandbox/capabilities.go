package sandbox

import (
	"context"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"
)

var (
	snapshotKeyPattern  = regexp.MustCompile("^snap-[0-9a-f]{32}$")
	pinnedSnapshotImage = regexp.MustCompile("@sha256:[0-9a-f]{64}$")
	gpuIdentifier       = regexp.MustCompile("^(0|[1-9][0-9]{0,3}|GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$")
)

// Never mix UUIDs and ordinals: two spellings could refer to the same card.
func validDevices(ids []string) bool {
	if len(ids) > 128 {
		return false
	}
	for i, id := range ids {
		if !gpuIdentifier.MatchString(id) || slices.Contains(ids[:i], id) || strings.HasPrefix(ids[0], "GPU-") != strings.HasPrefix(id, "GPU-") {
			return false
		}
	}
	return true
}

// Called under m.mu. A failed remove retains the device reservation until the
// runtime confirms the container has gone, including paused and starting slots.
func (m *Manager) freeGPUs() []string {
	free := slices.Clone(m.config.GPUDevices)
	for _, s := range m.slots {
		for _, id := range s.devices {
			if i := slices.Index(free, id); i >= 0 {
				free = slices.Delete(free, i, i+1)
			}
		}
	}
	return free
}

func (p Profile) projectWorkspace() bool { return p.Language == "project" || p.Language == "gpu" }

func validateCapabilities(p *Profile, c Config, engine runtime) bool {
	if p.WarmReady != 0 || p.GPUAvailable != nil || len(p.GPUDevices) != 0 {
		return false
	}
	p.NodeSelector = maps.Clone(p.NodeSelector)
	p.BrowserHosts = slices.Clone(p.BrowserHosts)
	if p.Language == "gpu" {
		if p.GPUs < 1 || p.GPUs > 128 || p.Warm != 0 {
			return false
		}
	} else if p.GPUs != 0 {
		return false
	}
	if p.Language == "browser" {
		if !validBrowserHosts(p.BrowserHosts) || (p.Network == "none") != (len(p.BrowserHosts) == 0) {
			return false
		}
	} else if len(p.BrowserHosts) > 0 {
		return false
	}
	if p.Language == "browser" || p.projectWorkspace() {
		if _, ok := engine.(toolRunner); !ok || p.Workspace != "scratch" {
			return false
		}
	}
	if slices.Contains(p.Actions, "snapshot") || slices.Contains(p.Actions, "restore") {
		if c.SnapshotDir == "" || !pinnedSnapshotImage.MatchString(p.Image) {
			return false
		}
	}
	if slices.Contains(p.Actions, "restore") && !slices.Contains(p.Actions, "create") {
		return false
	}
	if slices.Contains(p.Actions, "delete_snapshot") && !slices.Contains(p.Actions, "snapshot") {
		return false
	}
	if k, ok := engine.(enginePolicy); ok {
		return k.ValidateProfile(*p) == nil
	}
	return len(p.NodeSelector) == 0 && p.GPUs <= len(c.GPUDevices)
}

func (m *Manager) runTool(ctx context.Context, s *slot, r Request, p Profile) (any, error) {
	runner, ok := m.engine.(toolRunner)
	if !ok {
		return nil, ErrRuntime
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(p.TimeoutSeconds)*time.Second)
	defer cancel()
	var result any
	var err error
	switch {
	case r.Action == "browser" && p.Language == "browser":
		result, err = browserAction(ctx, runner, p, s.ID, r)
	case p.projectWorkspace():
		result, err = workspaceAction(ctx, runner, m.config.snapshots(), s.owner, p, s.ID, r)
	default:
		return nil, ErrDenied
	}
	if ctx.Err() != nil {
		return nil, ErrTimeout
	}
	return result, err
}

// Validation failures and storage quotas must not discard the user's work.
// An interrupted exec can leave a background process mutating the workspace.
func (m *Manager) toolControl(ctx context.Context, s *slot, r Request, p Profile) (any, error) {
	result, err := m.runTool(ctx, s, r, p)
	if errors.Is(err, ErrTimeout) {
		_ = m.remove(s, "tool_timeout")
	} else {
		m.settle(s, "ready")
	}
	return result, err
}

// A running sleep process does not imply that the selected capability works.
// Check before publishing a resident or counting a prewarmed slot as ready.
func (m *Manager) start(ctx context.Context, id string, p Profile) error {
	if err := m.engine.Create(ctx, id, p); err != nil {
		return err
	}
	switch p.Language {
	case "browser":
		_, err := browserAction(ctx, m.engine.(toolRunner), p, id, Request{Event: "screenshot"})
		return err
	case "gpu":
		out, err := m.engine.(toolRunner).RunTool(ctx, id, []string{"nvidia-smi", "--query-gpu=uuid", "--format=csv,noheader"}, "", 8192)
		cards := strings.Fields(out)
		if err != nil || len(cards) != p.GPUs || !validDevices(cards) || !strings.HasPrefix(cards[0], "GPU-") {
			return ErrRuntime
		}
		for _, device := range p.GPUDevices {
			if strings.HasPrefix(device, "GPU-") && !slices.Contains(cards, device) {
				return ErrRuntime
			}
		}
	}
	return nil
}
