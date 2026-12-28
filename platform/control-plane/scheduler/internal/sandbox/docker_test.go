package sandbox

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"testing"
	"time"
)

const (
	testContainer = "lumo-sb-12345678901234567890123456789012"
	testCID       = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testImageID   = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

func fakeDocker(t *testing.T, actions string) (Docker, func() string) {
	t.Helper()
	if goruntime.GOOS == "windows" {
		t.Skip("sandbox gateway runs on Linux")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "fake docker")
	script := `#!/bin/sh
set -eu
dir=${0%/*}
test -z "${GATEWAY_SECRET:-}"
test "$DOCKER_HOST" = unix:///test/sandbox.sock
test -d "$DOCKER_CONFIG"
test ! -e "$DOCKER_CONFIG/config.json"
printf '%s\n' "$*" >> "$dir/calls"
` + actions
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GATEWAY_SECRET", "do-not-forward")
	t.Setenv("DOCKER_HOST", "unix:///test/sandbox.sock")
	return Docker{Binary: path, Gateway: "gpu-01", Runtime: "runsc"}, func() string {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(dir, "calls"))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Fatal(err)
		}
		return string(data)
	}
}

func dockerProfile() Profile {
	return Profile{ID: "shell", Language: "shell", Image: "trusted:latest", CPUs: 2, MemoryMB: 512, Pids: 32, WorkMB: 128}
}

func TestDockerCreateHardened(t *testing.T) {
	d, calls := fakeDocker(t, `case "$1" in
image) echo `+testImageID+` ;;
run) echo `+testCID+` ;;
*) exit 1 ;;
esac`)
	if err := d.Create(t.Context(), testContainer, dockerProfile()); err != nil {
		t.Fatal(err)
	}
	trace := calls()
	for _, option := range []string{
		"image inspect --format {{if not .Config.Volumes}}{{.ID}}{{end}} -- trusted:latest",
		"run --detach --rm --pull=never --name=" + testContainer,
		"--label=io.lumo.sandbox.gateway=gpu-01", "--network=none", "--ipc=none", "--read-only",
		"--user=10001:10001", "--security-opt=no-new-privileges", "--cap-drop=ALL", "--no-healthcheck", "--log-driver=none",
		"--cpus=2", "--memory=512m", "--memory-swap=512m", "--pids-limit=32",
		"--tmpfs=/work:rw,nosuid,nodev,noexec,mode=0700,uid=10001,gid=10001,size=128m",
		"--workdir=/work", "--env=HOME=/work", "--env=TMPDIR=/work",
		"--init --entrypoint=/bin/sh --runtime=runsc " + testImageID + " -c exec sleep 86400",
	} {
		if !strings.Contains(trace, option) {
			t.Fatalf("missing %q in %q", option, trace)
		}
	}
	for _, bad := range []string{"--privileged", "--volume", "--mount", "--device=", "--env-file"} {
		if strings.Contains(trace, bad) {
			t.Fatal(trace)
		}
	}
}

func TestDockerFailedCreateReapsOnlyOwnedContainer(t *testing.T) {
	for _, mode := range []string{"exit 125", "echo " + testCID} {
		d, calls := fakeDocker(t, `case "$1" in
image) echo `+testImageID+` ;;
run) echo 'resource warning' >&2; `+mode+` ;;
ps) echo `+testCID+` ;;
rm) exit 0 ;;
esac`)
		if err := d.Create(t.Context(), testContainer, dockerProfile()); !errors.Is(err, errDocker) {
			t.Fatalf("unexpected %v", err)
		}
		if !strings.HasSuffix(calls(), "ps --all --quiet --no-trunc --filter=label=io.lumo.sandbox.gateway=gpu-01 --filter=name=^/"+testContainer+"$\nrm --force --volumes "+testCID+"\n") {
			t.Fatal(calls())
		}
	}
}

func TestDockerRefusesImageWithVolumes(t *testing.T) {
	d, calls := fakeDocker(t, `test "$1" = image`)
	if err := d.Create(t.Context(), testContainer, dockerProfile()); err == nil || strings.Contains(calls(), "run ") {
		t.Fatalf("%v %v", err, calls())
	}
}

func TestDockerRemoveAndCleanup(t *testing.T) {
	d, calls := fakeDocker(t, `if [ "$1" = ps ] && [ "$#" -eq 5 ]; then
 echo `+testCID+`
 echo `+strings.Repeat("c", 64)+`
fi`)
	if err := d.Remove(t.Context(), testContainer); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(calls(), "rm ") {
		t.Fatalf("absent container should not be removed: %s", calls())
	}
	if err := d.Cleanup(t.Context()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(calls(), "ps --all --quiet --no-trunc --filter=label=io.lumo.sandbox.gateway=gpu-01\n") ||
		strings.Count(calls(), "rm --force --volumes ") != 2 {
		t.Fatal(calls())
	}
}

func TestDockerExecCodeStaysOnStdin(t *testing.T) {
	for language, argv := range map[string]string{"python": "python3 -u -", "node": "node -", "shell": "/bin/sh -s"} {
		d, calls := fakeDocker(t, `printf 'l:1: ' >&2
cat
printf '|000!' >&2`)
		code := "hello $HOME; '中文'\n"
		output, err := d.Exec(t.Context(), testContainer, Profile{Language: language}, code)
		if err != nil || output.Stdout != code || output.Stderr != "" || output.Truncated ||
			!strings.HasPrefix(calls(), "exec --interactive --user=10001:10001 --workdir=/work "+testContainer+" /bin/sh -c ") ||
			!strings.HasSuffix(calls(), "lumo "+argv+"\n") || strings.Contains(calls(), code) {
			t.Fatalf("%+v %v %v", output, err, calls())
		}
	}
}

// This mock invokes only our fixed in-container wrapper and known fixture code.
func TestDockerExecShellExitAndOutput(t *testing.T) {
	d, _ := fakeDocker(t, `test "$1" = exec
shift 5
exec "$@"`)
	for _, code := range []string{
		"printf 'out'; printf 'err' >&2; exit 125",
		"printf 'out'; printf '%065536d' 0 >&2; exit 125",
		"printf '%0100000d' 0; printf 'err' >&2; exit 125",
	} {
		output, err := d.Exec(t.Context(), testContainer, dockerProfile(), code)
		if err != nil || output.ExitCode != 125 {
			t.Fatalf("exit=%d err=%v", output.ExitCode, err)
		}
		if strings.Contains(code, "%0") {
			if !output.Truncated || len(output.Stdout)+len(output.Stderr) != dockerMaxOutput {
				t.Fatalf("output incorrectly bounded: %d + %d", len(output.Stdout), len(output.Stderr))
			}
		} else if output.Truncated || output.Stdout != "out" || output.Stderr != "err" {
			t.Fatalf("%+v", output)
		}
	}
}

func TestDockerExecRedactsHostFailure(t *testing.T) {
	for _, script := range []string{`echo "sensitive" >&2; exit 1`, `echo "sensitive" >&2`, `printf 'l:1: sensitive' >&2`} {
		d, _ := fakeDocker(t, script)
		out, err := d.Exec(t.Context(), testContainer, dockerProfile(), "test")
		if !errors.Is(err, errDocker) || out.Stderr != "" || out.Stdout != "" || strings.Contains(err.Error(), "sensitive") {
			t.Fatal(err, out)
		}
	}
}

func TestDockerExecTimeout(t *testing.T) {
	d, _ := fakeDocker(t, `exec sleep 10`)
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if _, err := d.Exec(ctx, testContainer, dockerProfile(), "test"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

func TestDockerRejectsInvalidSelectors(t *testing.T) {
	d, calls := fakeDocker(t, "exit 1")
	if err := d.Remove(t.Context(), "--all"); err == nil {
		t.Fatal("unscoped remove")
	}
	if _, err := d.Exec(t.Context(), testContainer, Profile{Language: "sh -c"}, "test"); err == nil {
		t.Fatal("unknown language")
	}
	p := dockerProfile()
	p.WorkMB = p.MemoryMB + 1
	if err := d.Create(t.Context(), testContainer, p); err == nil {
		t.Fatal("unbounded workspace")
	}
	other := d
	other.Gateway = "--other"
	if err := other.Cleanup(t.Context()); err == nil {
		t.Fatal("invalid gateway")
	}
	t.Setenv("DOCKER_HOST", "tcp://remote.example:1234")
	if err := d.Cleanup(t.Context()); err == nil {
		t.Fatal("remote daemon")
	}
	if calls() != "" {
		t.Fatal(calls())
	}
}
func TestDockerNeedsResourceControllers(t *testing.T) {
	for _, tc := range []struct {
		info string
		ok   bool
	}{
		{"linux systemd 2 true true true true [\"name=rootless\"]", true},
		{"linux cgroupfs 2 true true true true []", true},
		{"linux cgroupfs 2 true true true true [\"name=rootless\"]", false},
		{"linux none 2 true true true true []", false},
		{"linux systemd 2 true false true true []", false},
		{"linux systemd 2 true true false true []", false},
		{"linux systemd 2 true true true false []", false},
	} {
		d, _ := fakeDocker(t, "echo '"+tc.info+"'")
		if (d.Check(t.Context()) == nil) != tc.ok {
			t.Fatal(tc.info)
		}
	}
}
