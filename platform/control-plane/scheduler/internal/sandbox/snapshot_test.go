//go:build linux || darwin

package sandbox

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func privateSnapshotDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestSnapshotCrossNodeRestoreWithSameOwnerPinnedProfile(t *testing.T) {
	dir := privateSnapshotDir(t)
	source, src := projectFixture(t)
	target, dst := projectFixture(t)
	if err := os.WriteFile(filepath.Join(src, "code.py"), []byte("print('ok')"), 0600); err != nil {
		t.Fatal(err)
	}
	p := projectProfile()
	p.Language, p.GPUs = "gpu", 1
	p.NodeSelector = map[string]string{"node": "one"}
	p.GPUDevices = []string{"0"}
	result, err := workspaceAction(t.Context(), source, Config{SnapshotDir: dir}.snapshots(), firstOwner, p, testContainer, Request{Action: "snapshot"})
	if err != nil {
		t.Fatal(err)
	}
	token := result.(map[string]string)["snapshot"]
	if !snapshotKeyPattern.MatchString(token) {
		t.Fatal("invalid token")
	}
	p.NodeSelector = map[string]string{"node": "two"}
	p.GPUDevices = []string{"2"}
	restore := func(owner Owner, profile Profile) error {
		_, err := workspaceAction(t.Context(), target, Config{SnapshotDir: dir}.snapshots(), owner, profile, "lumo-sb-"+strings.Repeat("a", 32), Request{Action: "restore", Snapshot: token})
		return err
	}
	for _, other := range []Owner{{"other", "user", "project"}, {"alpha", "other", "project"}, {"alpha", "user", "other"}} {
		if err := restore(other, p); err != ErrNotFound {
			t.Fatalf("other owner: %v", err)
		}
	}
	for _, change := range []func(*Profile){
		func(p *Profile) { p.ID = "other" },
		func(p *Profile) { p.Image = "dev@sha256:" + strings.Repeat("b", 64) },
		func(p *Profile) { p.CPUs++ },
		func(p *Profile) { p.GPUs++ },
		func(p *Profile) { p.Actions = []string{"read_file"} },
	} {
		other := p
		change(&other)
		if err := restore(firstOwner, other); err != ErrNotFound {
			t.Fatalf("different profile: %v", err)
		}
	}
	if entries, err := os.ReadDir(dst); err != nil || len(entries) != 0 {
		t.Fatal("unauthorized restore wrote to target")
	}
	if err := restore(firstOwner, p); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(filepath.Join(dst, "code.py")); err != nil || string(data) != "print('ok')" {
		t.Fatalf("lost contents: %v", err)
	}
	name := filepath.Join(dir, snapshotPrefix(firstOwner)+token)
	info, err := os.Stat(name)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("unsafe permissions")
	}
	if err := os.WriteFile(name, []byte(strings.Repeat("bad", 30)), 0600); err != nil {
		t.Fatal(err)
	}
	if err := restore(firstOwner, p); err != ErrNotFound {
		t.Fatalf("modified snapshot: %v", err)
	}
}

func TestSnapshotQuotaAtomicAndExpiredRecordsReaped(t *testing.T) {
	dir := privateSnapshotDir(t)
	p := projectProfile()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	type result struct {
		token string
		err   error
	}
	results := make(chan result, 12)
	for i := range cap(results) {
		go func() {
			owner := firstOwner
			if i%2 == 0 {
				owner.Project = "other"
			}
			id, err := (Config{SnapshotDir: dir}).snapshots().save(ctx, owner, p, "archive")
			results <- result{id, err}
		}()
	}
	var tokens []string
	for range cap(results) {
		r := <-results
		if r.err == nil {
			tokens = append(tokens, r.token)
		} else if r.err != ErrQuota {
			t.Fatal(r.err)
		}
	}
	if len(tokens) != snapshotsPerUser {
		t.Fatalf("quota admitted %d", len(tokens))
	}
	old := time.Now().Add(-25 * time.Hour)
	file := filepath.Join(dir, snapshotPrefix(firstOwner)+tokens[0])
	if err := os.Chtimes(file, old, old); err != nil {
		t.Fatal(err)
	}
	if _, err := (Config{SnapshotDir: dir}).snapshots().load(ctx, firstOwner, p, tokens[0]); err != ErrNotFound {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("expired snapshot not removed")
	}
	if _, err := (Config{SnapshotDir: dir}).snapshots().save(ctx, firstOwner, p, "archive"); err != nil {
		t.Fatal(err)
	}
	other := firstOwner
	other.User = "guest"
	if _, err := (Config{SnapshotDir: dir}).snapshots().save(ctx, other, p, "archive"); err != nil {
		t.Fatal(err)
	}
	if _, err := (Config{SnapshotDir: dir}).snapshots().load(ctx, firstOwner, p, "../../token"); err != ErrInvalid {
		t.Fatal(err)
	}
}

func TestSnapshotDirectoryAndLockRequirements(t *testing.T) {
	dir := privateSnapshotDir(t)
	if validateSnapshotDir("") != nil || validateSnapshotDir(dir) != nil || validateSnapshotDir("relative") == nil {
		t.Fatal("directory validation")
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	if validateSnapshotDir(link) == nil {
		t.Fatal("symlink accepted")
	}
	lock, err := lockSnapshots(t.Context(), filepath.Join(dir, ".snapshot.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	if _, err := (Config{SnapshotDir: dir}).snapshots().save(ctx, firstOwner, projectProfile(), "archive"); err != ErrTimeout {
		t.Fatalf("lease: %v", err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if validateSnapshotDir(dir) == nil {
		t.Fatal("world readable directory accepted")
	}
	if _, err := (Config{SnapshotDir: dir}).snapshots().save(t.Context(), firstOwner, projectProfile(), "archive"); err != ErrDenied {
		t.Fatal(err)
	}
}

func TestConfiguredSnapshotLimitsAndIdleCleanup(t *testing.T) {
	dir := privateSnapshotDir(t)
	m, _ := testPool(t)
	m.config.SnapshotDir = dir
	m.config.SnapshotPerUser = 1
	m.config.SnapshotCapacity = 2
	m.config.SnapshotTTLSeconds = 60
	store := m.config.snapshots()
	token, err := store.save(t.Context(), firstOwner, projectProfile(), "data")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.save(t.Context(), firstOwner, projectProfile(), "more"); err != ErrQuota {
		t.Fatal(err)
	}
	path := filepath.Join(dir, snapshotPrefix(firstOwner)+token)
	old := time.Now().Add(-61 * time.Second)
	if err = os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	m.ReapSnapshots(t.Context())
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("expired file still present")
	}
}
