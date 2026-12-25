package memsync

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// These tests exercise PG.Push itself with independent database sessions. A
// trigger pauses the first writer after nextval, so both races are deterministic
// and cannot be hidden by the in-memory backend's mutex.
type pgFixture struct {
	ctx    context.Context
	admin  *pgxpool.Pool
	config *pgxpool.Config
	schema string
}

func newPGFixture(t *testing.T) *pgFixture {
	t.Helper()
	dsn := os.Getenv("LUMO_TEST_PG_DSN")
	if dsn == "" {
		t.Skip("LUMO_TEST_PG_DSN is required for real PostgreSQL memory sync tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	schema := fmt.Sprintf("memsync_%d", time.Now().UnixNano())
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{schema}.Sanitize()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := admin.Exec(cleanup, "DROP SCHEMA "+pgx.Identifier{schema}.Sanitize()+" CASCADE"); err != nil {
			t.Errorf("drop fixture schema: %v", err)
		}
	})
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	f := &pgFixture{ctx: ctx, admin: admin, config: cfg, schema: schema}
	if err := f.store(t, "setup").Init(ctx); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *pgFixture) store(t *testing.T, name string) *PG {
	t.Helper()
	cfg := f.config.Copy()
	cfg.ConnConfig.RuntimeParams["application_name"] = f.schema + "_" + name
	pool, err := pgxpool.NewWithConfig(f.ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return NewPG(pool)
}

func (f *pgFixture) writerWaiting(t *testing.T, name string) bool {
	t.Helper()
	var waiting bool
	if err := f.admin.QueryRow(f.ctx, `SELECT EXISTS (
SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock')`, f.schema+"_"+name).Scan(&waiting); err != nil {
		t.Fatal(err)
	}
	return waiting
}

func (f *pgFixture) waitUntilBlocked(t *testing.T, name string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if f.writerWaiting(t, name) {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("writer %s did not reach the database lock", name)
}

func (f *pgFixture) holdFirstWrite(t *testing.T) func() {
	t.Helper()
	pool := f.store(t, "gate").pool
	// A session lock held by the test blocks only the fixture's first device.
	gate := time.Now().UnixNano()
	conn, err := pool.Acquire(f.ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(f.ctx, `SELECT pg_advisory_lock($1)`, gate); err != nil {
		conn.Release()
		t.Fatal(err)
	}
	released := false
	release := func() {
		if released {
			return
		}
		released = true
		cleanup, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := conn.Exec(cleanup, `SELECT pg_advisory_unlock($1)`, gate); err != nil {
			t.Errorf("release write gate: %v", err)
		}
		conn.Release()
	}
	t.Cleanup(release)
	_, err = pool.Exec(f.ctx, fmt.Sprintf(`CREATE FUNCTION hold_first_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.device = 'hold-first' THEN PERFORM pg_advisory_xact_lock(%d::bigint); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hold_first_write AFTER INSERT OR UPDATE ON memory_sync_items
FOR EACH ROW EXECUTE FUNCTION hold_first_write();`, gate))
	if err != nil {
		t.Fatal(err)
	}
	return release
}

type pushReply struct {
	results []Result
	err     error
}

func pushAsync(p *PG, ctx context.Context, scope Scope, device string, change Change) <-chan pushReply {
	ch := make(chan pushReply, 1)
	go func() {
		results, err := p.Push(ctx, scope, device, []Change{change})
		ch <- pushReply{results, err}
	}()
	return ch
}

func receivePush(t *testing.T, ch <-chan pushReply) []Result {
	t.Helper()
	select {
	case reply := <-ch:
		if reply.err != nil {
			t.Fatal(reply.err)
		}
		return reply.results
	case <-time.After(5 * time.Second):
		t.Fatal("push did not finish")
		return nil
	}
}

func fixtureChange(id, payload string) Change {
	return Change{ID: id, Kind: "card", Payload: payload, HLC: "1764000000000-0001-device"}
}

func TestPGConcurrentFirstInsertConflicts(t *testing.T) {
	for _, isolation := range []string{"read committed", "repeatable read"} {
		t.Run(isolation, func(t *testing.T) {
			testPGConcurrentFirstInsertConflicts(t, isolation)
		})
	}
}

func testPGConcurrentFirstInsertConflicts(t *testing.T, isolation string) {
	f := newPGFixture(t)
	// The store must not inherit a repeatable-read snapshot established before
	// its scope lock became available, even when that is the server default.
	f.config.ConnConfig.RuntimeParams["default_transaction_isolation"] = isolation
	a, b := f.store(t, "first"), f.store(t, "second")
	release := f.holdFirstWrite(t)
	scope := Scope{"realm-a", "alice", ws}
	first := pushAsync(a, f.ctx, scope, "hold-first", fixtureChange(id1, "version-a"))
	f.waitUntilBlocked(t, "first")
	second := pushAsync(b, f.ctx, scope, "second-device", fixtureChange(id1, "version-b"))
	f.waitUntilBlocked(t, "second")
	release()
	if got := receivePush(t, first); len(got) != 1 || got[0].Outcome != Accepted {
		t.Fatalf("first create: %+v", got)
	}
	got := receivePush(t, second)
	if len(got) != 1 || got[0].Outcome != Conflict || got[0].Current == nil || got[0].Current.Payload != "version-a" {
		t.Fatalf("competing create must expose the committed version as a conflict: %+v", got)
	}
	items, _, err := a.Pull(f.ctx, scope, 0, MaxPull)
	if err != nil || len(items) != 1 || items[0].Payload != "version-a" {
		t.Fatalf("first writer was overwritten: %+v, %v", items, err)
	}
}

func TestPGIncrementalCursorCannotSkipLateCommit(t *testing.T) {
	f := newPGFixture(t)
	a, b, reader := f.store(t, "first"), f.store(t, "second"), f.store(t, "reader")
	release := f.holdFirstWrite(t)
	scope := Scope{"realm-a", "alice", ws}
	id2 := "22222222-2222-4333-8444-555555555555"
	first := pushAsync(a, f.ctx, scope, "hold-first", fixtureChange(id1, "late-commit"))
	f.waitUntilBlocked(t, "first")
	second := pushAsync(b, f.ctx, scope, "second-device", fixtureChange(id2, "later-sequence"))
	// On the old implementation, the second write can commit and advance a
	// reader's cursor past the first uncommitted sequence. It must now wait.
	deadline := time.Now().Add(5 * time.Second)
	blocked := false
	for time.Now().Before(deadline) {
		select {
		case reply := <-second:
			t.Fatalf("later sequence committed before earlier write: %+v, %v", reply.results, reply.err)
		default:
		}
		if f.writerWaiting(t, "second") {
			blocked = true
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !blocked {
		t.Fatal("second writer did not serialize behind the first commit")
	}
	items, cursor, err := reader.Pull(f.ctx, scope, 0, 1)
	if err != nil || len(items) != 0 || cursor != 0 {
		t.Fatalf("cursor advanced over an uncommitted write: %+v, %d, %v", items, cursor, err)
	}
	release()
	firstResult, secondResult := receivePush(t, first), receivePush(t, second)
	if firstResult[0].Seq >= secondResult[0].Seq {
		t.Fatalf("sequences out of commit order: %+v, %+v", firstResult, secondResult)
	}
	for _, id := range []string{id1, id2} {
		items, cursor, err = reader.Pull(f.ctx, scope, cursor, 1)
		if err != nil || len(items) != 1 || items[0].ID != id {
			t.Fatalf("incremental pagination skipped %s: %+v, %d, %v", id, items, cursor, err)
		}
	}
	items, finalCursor, err := reader.Pull(f.ctx, scope, cursor, 1)
	if err != nil || len(items) != 0 || finalCursor != cursor {
		t.Fatalf("final cursor: %+v, %d, %v", items, finalCursor, err)
	}
}

func TestPGOtherScopesProceedWhileWriterBlocked(t *testing.T) {
	f := newPGFixture(t)
	a, b := f.store(t, "first"), f.store(t, "other")
	release := f.holdFirstWrite(t)
	firstScope := Scope{"realm-a", "alice", ws}
	first := pushAsync(a, f.ctx, firstScope, "hold-first", fixtureChange(id1, "alice-private"))
	f.waitUntilBlocked(t, "first")
	for _, scope := range []Scope{
		{"realm-b", "alice", ws},
		{"realm-a", "bob", ws},
		{"realm-a", "alice", strings.Repeat("b", 64)},
	} {
		got := receivePush(t, pushAsync(b, f.ctx, scope, "other", fixtureChange(id1, "separate")))
		if got[0].Outcome != Accepted {
			t.Fatalf("independent scope blocked/conflicted: %+v", got)
		}
	}
	release()
	receivePush(t, first)
	items, _, err := b.Pull(f.ctx, firstScope, 0, MaxPull)
	if err != nil || len(items) != 1 || items[0].Payload != "alice-private" {
		t.Fatalf("scope isolation: %+v, %v", items, err)
	}
}

func TestPGHTTPFlowIsolationAndConflict(t *testing.T) {
	f := newPGFixture(t)
	testHTTPFlowIsolationAndConflict(t, f.store(t, "http"))
}

func TestPGDuplicateDeleteAndReconnect(t *testing.T) {
	f := newPGFixture(t)
	store := f.store(t, "initial")
	scope := Scope{"realm-a", "alice", ws}
	change := fixtureChange(id1, "initial")
	created := receivePush(t, pushAsync(store, f.ctx, scope, "one", change))[0]
	duplicate := receivePush(t, pushAsync(store, f.ctx, scope, "two", change))[0]
	if duplicate.Outcome != Duplicate || duplicate.Seq != created.Seq {
		t.Fatalf("duplicate changed version: %+v, %+v", created, duplicate)
	}
	change.BaseSeq, change.Deleted, change.Payload = created.Seq, true, ""
	deleted := receivePush(t, pushAsync(store, f.ctx, scope, "one", change))[0]
	if deleted.Outcome != Accepted || deleted.Seq <= created.Seq {
		t.Fatalf("delete: %+v", deleted)
	}
	// A fresh pool simulates reconnect/restart; tombstones must remain in the
	// incremental view and stale edits must not resurrect a deleted card.
	restarted := f.store(t, "reconnected")
	items, cursor, err := restarted.Pull(f.ctx, scope, created.Seq, MaxPull)
	if err != nil || len(items) != 1 || !items[0].Deleted || cursor != deleted.Seq {
		t.Fatalf("lost tombstone after reconnect: %+v, %d, %v", items, cursor, err)
	}
	stale := fixtureChange(id1, "stale")
	stale.BaseSeq = created.Seq
	if got := receivePush(t, pushAsync(restarted, f.ctx, scope, "two", stale))[0]; got.Outcome != Conflict || got.Current == nil || !got.Current.Deleted {
		t.Fatalf("stale edit resurrected card: %+v", got)
	}
}

func TestPGCancelledWaitDoesNotWriteOrHoldScope(t *testing.T) {
	f := newPGFixture(t)
	a, b := f.store(t, "first"), f.store(t, "cancelled")
	release := f.holdFirstWrite(t)
	scope := Scope{"realm-a", "alice", ws}
	first := pushAsync(a, f.ctx, scope, "hold-first", fixtureChange(id1, "first"))
	f.waitUntilBlocked(t, "first")
	ctx, cancel := context.WithCancel(f.ctx)
	defer cancel()
	id2 := "22222222-2222-4333-8444-555555555555"
	second := pushAsync(b, ctx, scope, "second", fixtureChange(id2, "cancelled"))
	f.waitUntilBlocked(t, "cancelled")
	cancel()
	select {
	case result := <-second:
		if result.err == nil {
			t.Fatalf("cancelled lock wait succeeded: %+v", result.results)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled lock wait did not return")
	}
	release()
	receivePush(t, first)
	got := receivePush(t, pushAsync(b, f.ctx, scope, "resumed", fixtureChange(id2, "resumed")))
	if got[0].Outcome != Accepted {
		t.Fatalf("cancelled wait left a write/lock behind: %+v", got)
	}
}

func TestPGFailedBatchRollsBackAndReleasesScope(t *testing.T) {
	f := newPGFixture(t)
	store := f.store(t, "batch")
	scope := Scope{"realm-a", "alice", ws}
	valid := fixtureChange(id1, "must-rollback")
	// A database error after the first insert must undo the whole batch and
	// release the advisory lock. HTTP rejects this input before reaching PG.
	if _, err := store.Push(f.ctx, scope, "one", []Change{valid, fixtureChange("invalid-uuid", "invalid")}); err == nil {
		t.Fatal("invalid second item was accepted")
	}
	items, cursor, err := store.Pull(f.ctx, scope, 0, MaxPull)
	if err != nil || len(items) != 0 || cursor != 0 {
		t.Fatalf("failed batch partly committed: %+v, %d, %v", items, cursor, err)
	}
	got := receivePush(t, pushAsync(f.store(t, "retry"), f.ctx, scope, "two", valid))[0]
	if got.Outcome != Accepted {
		t.Fatalf("failed batch retained a lock or row: %+v", got)
	}
	items, cursor, err = store.Pull(f.ctx, scope, 0, MaxPull)
	if err != nil || len(items) != 1 || cursor != got.Seq {
		t.Fatalf("sequence gap after rollback broke pull: %+v, %d, %v", items, cursor, err)
	}
}
