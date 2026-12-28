// The gateway owns a dedicated Linux Docker daemon. Only the gateway controls
// the executable, runtime and local images. Request data goes on exec's stdin.
package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type Docker struct {
	BrowserSeccomp string
	Binary         string
	Runtime        string
	Gateway        string
}

const (
	dockerUser      = "10001:10001"
	gatewayLabel    = "io.lumo.sandbox.gateway="
	dockerMaxOutput = 64 << 10
)

var (
	dockerName = regexp.MustCompile(`^lumo-sb-[0-9a-f]{32}$`)
	dockerKey  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$`)
	dockerID   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	errDocker  = errors.New("sandbox runtime unavailable")
)

// Keep draining both pipes after the output limit. A small tail of stderr
// identifies the interpreter's exit status even after truncation.
type dockerCapture struct {
	limit int
	buf   bytes.Buffer
	tail  [5]byte
}

func (b *dockerCapture) Write(p []byte) (int, error) {
	n := len(p)
	if n < len(b.tail) {
		copy(b.tail[:], b.tail[n:])
		copy(b.tail[len(b.tail)-n:], p)
	} else {
		copy(b.tail[:], p[n-len(b.tail):])
	}
	// Allow the stderr framing plus a byte for overflow detection.
	limit := b.limit
	if limit == 0 {
		limit = dockerMaxOutput + 10
	}
	if remaining := limit + 1 - b.buf.Len(); remaining > 0 {
		b.buf.Write(p[:min(n, remaining)])
	}
	return n, nil
}

func (d Docker) run(ctx context.Context, stdin string, args ...string) (*dockerCapture, *dockerCapture, error) {
	return d.runBounded(ctx, stdin, 0, args...)
}

func (d Docker) runBounded(ctx context.Context, stdin string, limit int, args ...string) (*dockerCapture, *dockerCapture, error) {
	if !dockerKey.MatchString(d.Gateway) || (d.Runtime != "" && !dockerKey.MatchString(d.Runtime)) {
		return nil, nil, errDocker
	}
	binary := d.Binary
	if binary == "" {
		binary = "docker"
	}
	// An operator's normal CLI config can silently inject authenticated proxy
	// URLs into containers. Do not read it or pass the gateway's credentials.
	env := []string{"PATH=/usr/local/bin:/usr/bin:/bin"}
	if host := os.Getenv("DOCKER_HOST"); host != "" {
		path, ok := strings.CutPrefix(host, "unix://")
		if !ok || !filepath.IsAbs(path) {
			return nil, nil, errDocker
		}
		env = append(env, "DOCKER_HOST="+host)
	}
	dir, err := os.MkdirTemp("", "lumo-sandbox-client-")
	if err != nil {
		return nil, nil, errDocker
	}
	defer os.RemoveAll(dir)
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.Env = append(env, "HOME="+dir, "DOCKER_CONFIG="+dir)
	cmd.WaitDelay = time.Second
	stdout, stderr := new(dockerCapture), new(dockerCapture)
	stdout.limit = limit
	cmd.Stdout, cmd.Stderr = stdout, stderr
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	err = cmd.Run()
	if ctx.Err() != nil {
		return nil, nil, ctx.Err()
	}
	if err != nil {
		return nil, nil, errDocker
	}
	return stdout, stderr, nil
}

func (d Docker) control(ctx context.Context, args ...string) (string, error) {
	out, diag, err := d.run(ctx, "", args...)
	if err != nil {
		return "", err
	}
	// A daemon that cannot enforce requested resource limits may only warn.
	if diag.buf.Len() != 0 || out.buf.Len() > dockerMaxOutput {
		return "", errDocker
	}
	return strings.TrimSpace(out.buf.String()), nil
}

func interpreter(language string) []string {
	switch language {
	case "python", "gpu":
		return []string{"python3", "-u", "-"}
	case "node":
		return []string{"node", "-"}
	case "shell", "project":
		return []string{"/bin/sh", "-s"}
	default:
		return extraInterpreter(language)
	}
}

func validDockerProfile(p Profile) bool {
	switch p.Isolation {
	case "", "default", "container", "gvisor", "kata":
	default:
		return false
	}
	switch p.Workspace {
	case "", "scratch", "readonly":
	default:
		return false
	}
	if p.Network == "" || p.Network == "none" {
		return true
	}
	switch strings.ToLower(p.Network) {
	case "none", "default", "host", "bridge", "docker_gwbridge", "ingress", "container", "null":
		return false
	}
	return p.Warm == 0 && dockerKey.MatchString(p.Network)
}

// Omit the list of connected containers so inspection stays bounded even on
// busy bridges. Template fields are JSON encoded by the Docker CLI.
const networkFormat = `{"Name":{{json .Name}},"Id":{{json .ID}},"Scope":{{json .Scope}},` +
	`"Driver":{{json .Driver}},"Internal":{{json .Internal}},"Labels":{{json .Labels}},"Options":{{json .Options}}}`

// An internal Docker bridge is a shared trust zone. Its members can reach
// each other and potentially services on the host gateway address. Resolve
// the operator's labelled network on every cold start and pin its full ID.
func (d Docker) networkID(ctx context.Context, name string) (string, error) {
	if name == "" || name == "none" {
		return "none", nil
	}
	raw, err := d.control(ctx, "network", "inspect", "--format", networkFormat, "--", name)
	if err != nil {
		return "", err
	}
	var network struct {
		Name, ID, Driver, Scope string
		Internal                bool
		Labels, Options         map[string]string
	}
	if json.Unmarshal([]byte(raw), &network) != nil || network.Name != name ||
		!dockerID.MatchString(network.ID) || network.Scope != "local" || network.Driver != "bridge" ||
		!network.Internal || network.Labels["io.lumo.sandbox.network"] != d.Gateway ||
		network.Options["com.docker.network.bridge.default_bridge"] == "true" {
		return "", errDocker
	}
	return network.ID, nil
}

func (d Docker) Create(ctx context.Context, id string, profile Profile) error {
	if !dockerName.MatchString(id) || !validDockerProfile(profile) || (profile.Language != "browser" && interpreter(profile.Language) == nil) || profile.Image == "" ||
		profile.CPUs < 1 || profile.Pids < 1 || profile.MemoryMB < 1 || profile.WorkMB < 1 || profile.WorkMB > profile.MemoryMB {
		return errDocker
	}
	runtimeName := d.Runtime
	switch profile.Isolation {
	case "container":
		runtimeName = "runc"
	case "gvisor":
		runtimeName = "runsc"
	case "kata":
		runtimeName = "io.containerd.kata.v2"
	}
	workspace := "rw,nosuid,nodev,noexec,mode=0700,uid=10001,gid=10001"
	if profile.Language == "project" {
		workspace = strings.Replace(workspace, "noexec", "exec", 1)
	}
	if profile.Workspace == "readonly" {
		workspace = "ro,nosuid,nodev,noexec,mode=0555,uid=0,gid=0"
	}
	network, err := d.networkID(ctx, profile.Network)
	if err != nil {
		return err
	}
	// Never pull and never allow an image-declared VOLUME to introduce a
	// writable host-backed volume. Pin the inspected content even for a tag.
	image, err := d.control(ctx, "image", "inspect", "--format", "{{if not .Config.Volumes}}{{.ID}}{{end}}", "--", profile.Image)
	if err != nil {
		return err
	}
	if !strings.HasPrefix(image, "sha256:") || !dockerID.MatchString(strings.TrimPrefix(image, "sha256:")) {
		return errDocker
	}
	memory := strconv.Itoa(profile.MemoryMB) + "m"
	args := []string{
		"run", "--detach", "--rm", "--pull=never", "--name=" + id, "--label=" + gatewayLabel + d.Gateway,
		"--network=" + network, "--ipc=none", "--read-only", "--user=" + dockerUser,
		"--security-opt=no-new-privileges", "--cap-drop=ALL", "--no-healthcheck", "--log-driver=none",
		"--cpus=" + strconv.Itoa(profile.CPUs), "--memory=" + memory, "--memory-swap=" + memory,
		"--pids-limit=" + strconv.Itoa(profile.Pids), "--ulimit=core=0:0", "--ulimit=nofile=1024:1024",
		fmt.Sprintf("--tmpfs=/work:%s,size=%dm", workspace, profile.WorkMB),
		"--workdir=/work", "--env=HOME=/work", "--env=TMPDIR=/work",
	}
	if profile.Language == "browser" {
		args = append(args, "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=256m,mode=1777")
		if d.BrowserSeccomp != "" {
			if !filepath.IsAbs(d.BrowserSeccomp) {
				return errDocker
			}
			args = append(args, "--security-opt=seccomp="+d.BrowserSeccomp)
		}
	}
	if profile.Language == "gpu" {
		if !validDevices(profile.GPUDevices) || profile.GPUs < 1 || len(profile.GPUDevices) != profile.GPUs {
			return errDocker
		}
		// Docker parses --gpus as CSV, including the device list inside a single field.
		args = append(args, "--gpus="+strconv.Quote("device="+strings.Join(profile.GPUDevices, ",")), "--env=NVIDIA_DRIVER_CAPABILITIES=compute,utility", "--env=NVIDIA_VISIBLE_DEVICES="+strings.Join(profile.GPUDevices, ","))
	} else {
		args = append(args, "--env=NVIDIA_VISIBLE_DEVICES=void")
	}
	args = append(args, "--init", "--entrypoint=/bin/sh")
	if runtimeName != "" {
		args = append(args, "--runtime="+runtimeName)
	}
	// Running containers expire even after gateway loss. Frozen containers
	// still require the manager's TTL or startup cleanup.
	args = append(args, image, "-c", "exec sleep 86400")
	cid, err := d.control(ctx, args...)
	if err == nil && dockerID.MatchString(cid) {
		return nil
	}
	// A cancelled or failed CLI can still have created the container.
	cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = d.Remove(cleanup, id)
	if err != nil {
		return err
	}
	return errDocker
}

// Only this fixed script runs in the container's wrapper shell. Code never
// reaches argv. Separate CLI failures from user exits (including 125-127).
const dockerRunner = `command -v "$1" >/dev/null || exit 125
printf 'l:1: ' >&2
"$@"
printf '|%03d!' "$?" >&2`

func (d Docker) Exec(ctx context.Context, id string, profile Profile, code string) (Output, error) {
	command := interpreter(profile.Language)
	if !dockerName.MatchString(id) || command == nil {
		return Output{}, errDocker
	}
	args := []string{"exec", "--interactive", "--user=" + dockerUser, "--workdir=/work", id, "/bin/sh", "-c", dockerRunner, "lumo"}
	out, diag, err := d.run(ctx, code, append(args, command...)...)
	if err != nil {
		return Output{}, err
	}
	return parseExecOutput(out, diag)
}

func parseExecOutput(out, diag *dockerCapture) (Output, error) {
	if diag.buf.Len() < 10 || !bytes.HasPrefix(diag.buf.Bytes(), []byte("l:1: ")) || diag.tail[0] != '|' || diag.tail[4] != '!' {
		return Output{}, errDocker
	}
	exit, err := strconv.ParseUint(string(diag.tail[1:4]), 10, 8)
	if err != nil {
		return Output{}, errDocker
	}
	stdout := out.buf.Bytes()[:min(out.buf.Len(), dockerMaxOutput)]
	stderr := diag.buf.Bytes()[5 : diag.buf.Len()-5]
	return Output{
		ExitCode:  int(exit),
		Stdout:    string(stdout),
		Stderr:    string(stderr[:min(len(stderr), dockerMaxOutput-len(stdout))]),
		Truncated: out.buf.Len()+len(stderr) > dockerMaxOutput,
	}, nil
}

// Only gateway-defined helpers can supply argv. Binary archives and private
// text travel on stdin, never in an invocation trace or the gateway's logs.
func (d Docker) RunTool(ctx context.Context, id string, argv []string, stdin string, limit int) (string, error) {
	if !dockerName.MatchString(id) || len(argv) == 0 || limit <= 0 || limit > 8<<20 || len(stdin) > 8<<20 {
		return "", ErrInvalid
	}
	args := []string{"exec", "--interactive", "--user=" + dockerUser, "--workdir=/work", id}
	out, diag, err := d.runBounded(ctx, stdin, limit, append(args, argv...)...)
	if err != nil || diag.buf.Len() != 0 || out.buf.Len() > limit {
		return "", ErrRuntime
	}
	return out.buf.String(), nil
}

func (d Docker) Pause(ctx context.Context, id string) error {
	return d.changePause(ctx, id, "pause", "paused")
}

func (d Docker) Resume(ctx context.Context, id string) error {
	return d.changePause(ctx, id, "unpause", "running")
}

func (d Docker) changePause(ctx context.Context, id, verb, target string) error {
	if !dockerName.MatchString(id) {
		return errDocker
	}
	if _, err := d.control(ctx, verb, id); err != nil {
		// Some runtimes cannot freeze. Keep a verified, unchanged resident
		// available instead of discarding its workspace on an unsupported action.
		state, probeErr := d.control(ctx, "inspect", "--type=container", "--format", "{{.State.Status}}", id)
		if probeErr != nil || (state != "running" && state != "paused") {
			return err
		}
		if state != target {
			return ErrBusy
		}
	}
	return nil
}

func (d Docker) Remove(ctx context.Context, id string) error {
	if !dockerName.MatchString(id) {
		return errDocker
	}
	return d.removeOwned(ctx, "--filter=name=^/"+id+"$")
}

// Cleanup runs only on startup, before the gateway admits new work. Gateways
// sharing a daemon must have unique, stable labels and one owner per label.
func (d Docker) Cleanup(ctx context.Context) error {
	return d.removeOwned(ctx)
}

func (d Docker) removeOwned(ctx context.Context, filter ...string) error {
	args := []string{"ps", "--all", "--quiet", "--no-trunc", "--filter=label=" + gatewayLabel + d.Gateway}
	ids, err := d.control(ctx, append(args, filter...)...)
	if err != nil {
		return err
	}
	for _, cid := range strings.Fields(ids) {
		if !dockerID.MatchString(cid) {
			return errDocker
		}
		// Use the immutable ID, never a potentially rebound container name.
		if _, err := d.control(ctx, "rm", "--force", "--volumes", cid); err != nil {
			return err
		}
	}
	return nil
}

// Refuse a daemon that would silently ignore cgroup flags. In rootless mode
// Docker requires cgroup v2 and systemd delegation for these controls.
func (d Docker) Check(ctx context.Context) error {
	const format = "{{.OSType}} {{.CgroupDriver}} {{.CgroupVersion}} {{.MemoryLimit}} {{.SwapLimit}} {{.CPUCfsQuota}} {{.PidsLimit}} {{json .SecurityOptions}}"
	info, err := d.control(ctx, "info", "--format", format)
	values := strings.SplitN(info, " ", 8)
	if err != nil || len(values) != 8 || values[0] != "linux" || (values[1] != "systemd" && values[1] != "cgroupfs") ||
		values[2] != "2" || strings.Join(values[3:7], " ") != "true true true true" ||
		(strings.Contains(values[7], "name=rootless") && values[1] != "systemd") {
		return errors.New("sandbox needs Linux, cgroup v2, CPU quota, memory, swap and PID controllers")
	}
	return nil
}
