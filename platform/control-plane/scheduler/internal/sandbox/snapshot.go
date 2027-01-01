package sandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"hash"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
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

type snapshotLease struct {
	*os.File
	tokens    []string
	available int
}

// One lock spans quota accounting and atomic publication across all nodes.
// Expiration is enforced on reads too. Only our own filenames are swept.
func (s snapshotStore) lease(ctx context.Context, prefix string, creating bool) (*snapshotLease, error) {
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
	lease := &snapshotLease{File: lock}
	total, mine := 0, 0
	for _, entry := range entries {
		if ctx.Err() != nil {
			lock.Close()
			return nil, ErrTimeout
		}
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
		if prefix != "" && strings.HasPrefix(name, prefix) {
			mine++
			if !creating {
				lease.tokens = append(lease.tokens, strings.TrimPrefix(name, prefix))
			}
		}
	}
	lease.available = max(0, min(s.perUser-mine, s.capacity-total))
	if creating && lease.available == 0 {
		lock.Close()
		return nil, ErrQuota
	}
	return lease, nil
}

func snapshotPrefix(owner Owner) string {
	sum := sha256.Sum256([]byte(owner.Realm + "\x00" + owner.User))
	return hex.EncodeToString(sum[:]) + "."
}

// Store only a versioned checksum and the opaque ZIP. The private directory
// is the trust boundary. A wrong owner, project, profile or pinned image
// produces the same response as an unknown token. Placement can change.
func snapshotHash(owner Owner, p Profile, token string) hash.Hash {
	p.NodeSelector, p.GPUDevices = nil, nil
	// This administrative permission changes neither workspace contents
	// nor the runtime. Existing v1 snapshots remain valid after opting in.
	if i := slices.Index(p.Actions, "delete_snapshot"); i >= 0 {
		p.Actions = slices.Delete(slices.Clone(p.Actions), i, i+1)
	}
	h := sha256.New()
	io.WriteString(h, "lumo-workspace-v1\x00")
	enc := json.NewEncoder(h)
	_ = enc.Encode(owner)
	_ = enc.Encode(p)
	io.WriteString(h, token)
	return h
}

func snapshotChecksum(owner Owner, p Profile, token, data string) []byte {
	h := snapshotHash(owner, p, token)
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
	if !snapshotKeyPattern.MatchString(token) {
		return "", ErrInvalid
	}
	lock, err := s.lease(ctx, "", false)
	if err != nil {
		return "", err
	}
	defer lock.Close()
	var archive strings.Builder
	if _, err := s.inspect(owner, p, token, &archive); err != nil {
		return "", err
	}
	return archive.String(), nil
}

type snapshotInfo struct {
	Snapshot  string    `json:"snapshot"`
	Profile   string    `json:"profile"`
	Bytes     int64     `json:"bytes"`
	CreatedAt time.Time `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

// The filename is scoped to an account, not a project. Verify the complete
// v1 binding before disclosing even metadata or permitting deletion. Stream
// directly through the digest for callers that do not need archive bytes.
func (s snapshotStore) inspect(owner Owner, p Profile, token string, archive io.Writer) (snapshotInfo, error) {
	f, err := openSnapshot(filepath.Join(s.dir, snapshotPrefix(owner)+token))
	if err != nil {
		return snapshotInfo{}, ErrNotFound
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || !snapshotOwned(info) || info.Mode().Perm() != 0600 ||
		time.Since(info.ModTime()) >= s.ttl || info.Size() <= sha256.Size || info.Size() > projectArchiveLimit+sha256.Size {
		return snapshotInfo{}, ErrNotFound
	}
	var digest [sha256.Size]byte
	if _, err := io.ReadFull(f, digest[:]); err != nil {
		return snapshotInfo{}, ErrNotFound
	}
	h := snapshotHash(owner, p, token)
	var dst io.Writer = h
	if archive != nil {
		dst = io.MultiWriter(h, archive)
	}
	n, err := io.Copy(dst, io.LimitReader(f, projectArchiveLimit+1))
	if err != nil || n != info.Size()-sha256.Size || !bytes.Equal(digest[:], h.Sum(nil)) {
		return snapshotInfo{}, ErrNotFound
	}
	created := info.ModTime().UTC()
	return snapshotInfo{Snapshot: token, Profile: p.ID, Bytes: n, CreatedAt: created, ExpiresAt: created.Add(s.ttl)}, nil
}

type snapshotList struct {
	Snapshots  []snapshotInfo `json:"snapshots"`
	PerUser    int            `json:"per_user"`
	Available  int            `json:"available"`
	TTLSeconds int            `json:"ttl_seconds"`
}

func (s snapshotStore) list(ctx context.Context, owner Owner, p Profile) (snapshotList, error) {
	lease, err := s.lease(ctx, snapshotPrefix(owner), false)
	if err != nil {
		return snapshotList{}, err
	}
	// Records are immutable after publication. Release the directory lock
	// before hashing, so listing a large account cannot stall other nodes.
	lease.Close()
	out := snapshotList{Snapshots: []snapshotInfo{}, PerUser: s.perUser, Available: lease.available, TTLSeconds: int(s.ttl / time.Second)}
	for _, token := range lease.tokens {
		if ctx.Err() != nil {
			return snapshotList{}, ErrTimeout
		}
		if item, err := s.inspect(owner, p, token, nil); err == nil {
			out.Snapshots = append(out.Snapshots, item)
		}
	}
	sort.SliceStable(out.Snapshots, func(i, j int) bool {
		return out.Snapshots[i].CreatedAt.After(out.Snapshots[j].CreatedAt)
	})
	return out, nil
}

func (s snapshotStore) remove(ctx context.Context, owner Owner, p Profile, token string) error {
	if !snapshotKeyPattern.MatchString(token) {
		return ErrInvalid
	}
	lease, err := s.lease(ctx, "", false)
	if err != nil {
		return err
	}
	defer lease.Close()
	if _, err := s.inspect(owner, p, token, nil); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ErrTimeout
	}
	if err := os.Remove(filepath.Join(s.dir, snapshotPrefix(owner)+token)); err != nil {
		return ErrRuntime
	}
	return nil
}

func (m *Manager) manageSnapshots(ctx context.Context, owner Owner, r Request) (any, error) {
	p, ok := m.profiles[r.Profile]
	if !ok || !p.projectWorkspace() || (!p.allows(ctx, owner, "snapshot") && !p.allows(ctx, owner, "restore")) {
		return nil, ErrDenied
	}
	store := m.config.snapshots()
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	if r.Action == "list_snapshots" {
		return store.list(ctx, owner, p)
	}
	if r.Action != "delete_snapshot" || !p.allows(ctx, owner, "snapshot") || !p.allows(ctx, owner, "delete_snapshot") {
		return nil, ErrDenied
	}
	if err := store.remove(ctx, owner, p, r.Snapshot); err != nil {
		return nil, err
	}
	return map[string]bool{"removed": true}, nil
}

// An opted-in resident is granted one bounded save at admission under the
// immutable pool policy. Never retain roles, archive bytes or tokens in logs.
func (m *Manager) saveOnIdle(s *slot) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err := m.runTool(ctx, s, Request{Action: "snapshot"}, m.profiles[s.Profile])
	log := m.log.With("id", s.ID, "profile", s.Profile, "realm", s.owner.Realm, "user", s.owner.User, "project", s.owner.Project)
	if err != nil {
		_, code, _ := sandboxError(err)
		log.Warn("sandbox.auto_snapshot", "saved", false, "code", code)
		return
	}
	log.Info("sandbox.auto_snapshot", "saved", true)
}
