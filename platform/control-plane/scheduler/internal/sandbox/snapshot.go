package sandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	snapshotTTL      = 24 * time.Hour
	snapshotsPerUser = 8
	snapshotCapacity = 256
)

var (
	snapshotRecord  = regexp.MustCompile(`^[a-f0-9]{64}\.snap-[a-f0-9]{32}$`)
	snapshotPending = regexp.MustCompile(`^\.snapshot-tmp-snap-[a-f0-9]{32}$`)
)

// Operators provision the same private, locking-capable filesystem on all
// participating gateways. Never create or relax permissions on their behalf.
func validateSnapshotDir(dir string) error {
	if dir == "" {
		return nil
	}
	if !filepath.IsAbs(dir) || dir != filepath.Clean(dir) || dir == filepath.Dir(dir) {
		return ErrInvalid
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0700 || !snapshotOwned(info) {
		return ErrInvalid
	}
	return nil
}

type snapshotStore struct {
	dir               string
	ttl               time.Duration
	perUser, capacity int
}

func (c Config) snapshots() snapshotStore {
	ttl, perUser, capacity := snapshotTTL, c.SnapshotPerUser, c.SnapshotCapacity
	if c.SnapshotTTLSeconds != 0 {
		if c.SnapshotTTLSeconds < 1 || c.SnapshotTTLSeconds > 30*86400 {
			ttl = -1
		} else {
			ttl = time.Duration(c.SnapshotTTLSeconds) * time.Second
		}
	}
	if perUser == 0 {
		perUser = snapshotsPerUser
	}
	if capacity == 0 {
		capacity = snapshotCapacity
	}
	return snapshotStore{c.SnapshotDir, ttl, perUser, capacity}
}
func (s snapshotStore) valid() bool {
	return s.ttl > 0 && s.perUser >= 1 && s.perUser <= s.capacity && s.capacity <= 4096
}

// Sweep expired records even when nobody reads or writes the shared store.
func (m *Manager) ReapSnapshots(ctx context.Context) {
	s := m.config.snapshots()
	if s.dir == "" {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	lease, err := s.lease(ctx, "", false)
	if err != nil {
		m.log.Warn("sandbox.snapshot_cleanup_failed")
		return
	}
	lease.Close()
}

// One lock spans quota accounting and atomic publication across all nodes.
// Expiration is enforced on reads too. Only our own filenames are swept.
func (s snapshotStore) lease(ctx context.Context, prefix string, creating bool) (*os.File, error) {
	dir := s.dir
	if dir == "" || validateSnapshotDir(dir) != nil {
		return nil, ErrDenied
	}
	lock, err := lockSnapshots(ctx, filepath.Join(dir, ".snapshot.lock"))
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		lock.Close()
		return nil, ErrRuntime
	}
	now := time.Now()
	total, mine := 0, 0
	for _, entry := range entries {
		name := entry.Name()
		record := snapshotRecord.MatchString(name)
		if !record && !snapshotPending.MatchString(name) {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() || !snapshotOwned(info) {
			lock.Close()
			return nil, ErrRuntime
		}
		// No writer can be active under this lease. Pending files are
		// leftovers from processes terminated before publishing a record.
		if !record || now.Sub(info.ModTime()) >= s.ttl {
			if os.Remove(filepath.Join(dir, name)) != nil {
				lock.Close()
				return nil, ErrRuntime
			}
			continue
		}
		total++
		if strings.HasPrefix(name, prefix) {
			mine++
		}
	}
	if creating && (mine >= s.perUser || total >= s.capacity) {
		lock.Close()
		return nil, ErrQuota
	}
	return lock, nil
}

func snapshotPrefix(owner Owner) string {
	sum := sha256.Sum256([]byte(owner.Realm + "\x00" + owner.User))
	return hex.EncodeToString(sum[:]) + "."
}

// Store only a versioned checksum and the opaque ZIP. The private directory
// is the trust boundary. A wrong owner, project, profile or pinned image
// produces the same response as an unknown token. Placement can change.
func snapshotChecksum(owner Owner, p Profile, token, data string) []byte {
	p.NodeSelector, p.GPUDevices = nil, nil
	h := sha256.New()
	io.WriteString(h, "lumo-workspace-v1\x00")
	enc := json.NewEncoder(h)
	_ = enc.Encode(owner)
	_ = enc.Encode(p)
	io.WriteString(h, token)
	io.WriteString(h, data)
	return h.Sum(nil)
}

func (s snapshotStore) save(ctx context.Context, owner Owner, p Profile, data string) (string, error) {
	dir := s.dir
	if len(data) == 0 || len(data) > projectArchiveLimit {
		return "", ErrInvalid
	}
	prefix := snapshotPrefix(owner)
	lock, err := s.lease(ctx, prefix, true)
	if err != nil {
		return "", err
	}
	defer lock.Close()
	var random [16]byte
	rand.Read(random[:])
	token := "snap-" + hex.EncodeToString(random[:])
	dest := filepath.Join(dir, prefix+token)
	if _, err := os.Lstat(dest); !os.IsNotExist(err) {
		return "", ErrRuntime
	}
	tmp, err := os.OpenFile(filepath.Join(dir, ".snapshot-tmp-"+token), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", ErrRuntime
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(snapshotChecksum(owner, p, token, data))
	if err == nil {
		_, err = tmp.WriteString(data)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if tmp.Close() != nil || err != nil {
		return "", ErrRuntime
	}
	if ctx.Err() != nil {
		return "", ErrTimeout
	}
	if os.Rename(tmp.Name(), dest) != nil {
		return "", ErrRuntime
	}
	return token, nil
}

func (s snapshotStore) load(ctx context.Context, owner Owner, p Profile, token string) (string, error) {
	dir := s.dir
	if !snapshotKeyPattern.MatchString(token) {
		return "", ErrInvalid
	}
	prefix := snapshotPrefix(owner)
	lock, err := s.lease(ctx, prefix, false)
	if err != nil {
		return "", err
	}
	defer lock.Close()
	f, err := openSnapshot(filepath.Join(dir, prefix+token))
	if err != nil {
		return "", ErrNotFound
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !snapshotOwned(info) || info.Mode().Perm() != 0600 ||
		time.Since(info.ModTime()) >= s.ttl || info.Size() > projectArchiveLimit+sha256.Size {
		return "", ErrNotFound
	}
	raw, err := io.ReadAll(io.LimitReader(f, projectArchiveLimit+sha256.Size+1))
	if err != nil || len(raw) <= sha256.Size || int64(len(raw)) != info.Size() {
		return "", ErrNotFound
	}
	data := string(raw[sha256.Size:])
	if !bytes.Equal(raw[:sha256.Size], snapshotChecksum(owner, p, token, data)) {
		return "", ErrNotFound
	}
	return data, nil
}
