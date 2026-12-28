package sandbox

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestDockerFileValidationBeforeExec(t *testing.T) {
	d, calls := fakeDocker(t, "exit 1")
	ctx := t.Context()
	for _, name := range []string{"", ".", "..", ".hidden", "-flag", "a/b", "a\\b", "a b", "/tmp/a", "a\n", "a\x00", "x;id", "中文", strings.Repeat("a", 97)} {
		if err := d.WriteFile(ctx, testContainer, name, "hello"); err != ErrInvalid {
			t.Fatalf("write %q: %v", name, err)
		}
		if data, err := d.ReadFile(ctx, testContainer, name); err != ErrInvalid || data != "" {
			t.Fatalf("read %q: %v", name, err)
		}
	}
	for _, text := range []string{"x\x00", "\xff", strings.Repeat("é", 16385)} {
		if err := d.WriteFile(ctx, testContainer, "doc.txt", text); err != ErrInvalid {
			t.Fatalf("invalid text: %v", err)
		}
	}
	if err := d.WriteFile(ctx, "--all", "doc.txt", "x"); err != ErrInvalid {
		t.Fatal(err)
	}
	if !validFileName("0"+strings.Repeat("X_.-a", 19)) || !validFileText(strings.Repeat("é", 16384)) {
		t.Fatal("rejected the boundary values")
	}
	if calls() != "" {
		t.Fatal("invalid inputs reached docker")
	}
}

func TestDockerFileRuntimeErrorsArePrivate(t *testing.T) {
	for _, action := range []string{
		"exit 0", "echo private-host-info; exit 1", "printf 'ok:'; echo private-host-info >&2",
		"echo private-host-info", "printf invalid; exit 127",
	} {
		d, _ := fakeDocker(t, action)
		if err := d.WriteFile(t.Context(), testContainer, "x", "hello"); err != ErrRuntime {
			t.Fatal(err)
		}
		if data, err := d.ReadFile(t.Context(), testContainer, "x"); err != ErrRuntime || data != "" {
			t.Fatalf("unexpected reply for %q: %v", action, err)
		}
	}
}

// Simulate only Docker's working directory and argument parsing. Execute the
// actual fixed Python helper on a disposable directory, never user code.
func TestDockerFileWorkspace(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 unavailable")
	}
	d, calls := fakeDocker(t, `test "$#" -eq 11
test "$1" = exec
test "$2" = --interactive
test "$3" = --user=10001:10001
test "$4" = --workdir=/work
test "$5" = `+testContainer+`
shift 5
test "$1" = python3
test "$2" = -I
test "$3" = -B
test "$4" = -c
cd "$dir/work"
exec "$@"`)
	work := filepath.Join(filepath.Dir(d.Binary), "work")
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	for name, text := range map[string]string{
		"doc.txt": "  private content '$HOME' $(id) 中文\r\n\n", "empty": "",
		"0-X_.1": strings.Repeat("é", 16384), "marker": "invalid",
	} {
		if err := d.WriteFile(ctx, testContainer, name, text); err != nil {
			t.Fatalf("write %q: %v", name, err)
		}
		if err := d.WriteFile(ctx, testContainer, name, "replace"); err != ErrInvalid {
			t.Fatalf("overwrote %q: %v", name, err)
		}
		if data, err := d.ReadFile(ctx, testContainer, name); err != nil || data != text {
			t.Fatalf("read %q: %d bytes, %v", name, len(data), err)
		}
	}
	trace := calls()
	if strings.Contains(trace, "private content") || !strings.Contains(trace, " doc.txt\n") {
		t.Fatal("payload in argv or filename missing")
	}
	if err := os.Symlink("doc.txt", filepath.Join(work, "link")); err != nil {
		t.Fatal(err)
	}
	if err := d.WriteFile(ctx, testContainer, "link", "replace"); err != ErrInvalid {
		t.Fatalf("write to symlink: %v", err)
	}
	if err := os.Mkdir(filepath.Join(work, "folder"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("mkfifo", filepath.Join(work, "pipe")).Run(); err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{"binary": "x\x00", "nonutf8": "\xff", "large": strings.Repeat("a", 32769)} {
		if err := os.WriteFile(filepath.Join(work, name), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"link", "missing", "folder", "pipe", "binary", "nonutf8", "large"} {
		readCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		data, err := d.ReadFile(readCtx, testContainer, name)
		cancel()
		if err != ErrInvalid || data != "" {
			t.Fatalf("read %q: %d bytes, %v", name, len(data), err)
		}
	}
}
