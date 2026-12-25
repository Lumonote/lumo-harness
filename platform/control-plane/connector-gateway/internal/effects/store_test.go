package effects

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
)

func TestBindingSeparatesIdentityAndCanonicalizesPayload(t *testing.T) {
	caller := domain.Caller{Realm: "r", UserID: "u", ProjectID: "p", SessionID: "s"}
	conn := domain.Connector{ID: "c", Version: 2}
	inv := domain.Invocation{ConnectorID: "c", Operation: "write", IdempotencyKey: "key", Body: json.RawMessage(`{"b":2,"a":1.00}`)}
	key, digest, err := Binding(caller, conn, inv)
	if err != nil {
		t.Fatal(err)
	}
	inv.Body = json.RawMessage(`{"a":1e0,"b":2}`)
	inv.CorrelationID = "other trace"
	key2, digest2, _ := Binding(caller, conn, inv)
	if key != key2 || digest != digest2 {
		t.Fatal("equivalent JSON and audit-only trace changed binding")
	}
	inv.Body = json.RawMessage(`{"a":2}`)
	key2, digest2, _ = Binding(caller, conn, inv)
	if key != key2 || digest == digest2 {
		t.Fatal("payload change must conflict under same key")
	}
	caller.SessionID = "another"
	key2, _, _ = Binding(caller, conn, inv)
	if key == key2 {
		t.Fatal("session identities collided")
	}
}

func TestBindingUpgradeConflictsInsteadOfCreatingAnotherDispatch(t *testing.T) {
	caller := domain.Caller{Realm: "r", UserID: "u", ProjectID: "p", SessionID: "s"}
	conn := domain.Connector{ID: "c", Version: 1}
	inv := domain.Invocation{ConnectorID: "c", Operation: "write", IdempotencyKey: "business-request", Body: json.RawMessage(`{"id":1}`)}
	key, digest, err := Binding(caller, conn, inv)
	if err != nil {
		t.Fatal(err)
	}
	conn.Version = 2
	upgradedKey, upgradedDigest, err := Binding(caller, conn, inv)
	if err != nil {
		t.Fatal(err)
	}
	if key != upgradedKey || digest == upgradedDigest {
		t.Fatal("manifest upgrade must conflict under the original dispatch identity")
	}
}

func testStore(t *testing.T) *Store {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		dsn = os.Getenv("LUMO_TEST_PG_DSN")
	}
	if dsn == "" {
		t.Skip("LUMO_TEST_PG_DSN or TEST_DATABASE_URL required for durable multi-connection verification")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	schema := "connector_effects_" + randomID()
	if _, err = admin.Exec(ctx, "CREATE SCHEMA "+pgx.Identifier{schema}.Sanitize()); err != nil {
		admin.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		defer admin.Close()
		if _, err := admin.Exec(ctx, "DROP SCHEMA "+pgx.Identifier{schema}.Sanitize()+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	store := New(pool)
	if err = store.Init(ctx); err != nil {
		t.Fatal(err)
	}
	return store
}

func TestPostgresConcurrentClaimReplayAndInvestigation(t *testing.T) {
	store := testStore(t)
	ctx := context.Background()
	caller := domain.Caller{Realm: domain.RealmID("effect-test-" + randomID()), UserID: "owner", ProjectID: "p", SessionID: "s"}
	conn := domain.Connector{ID: "c", Version: 1}
	inv := domain.Invocation{ConnectorID: "c", Operation: "write", IdempotencyKey: "same", Body: json.RawMessage(`{"a":1}`)}
	var claims atomic.Int32
	var wg sync.WaitGroup
	ids := make(chan string, 12)
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, claimed, err := store.Claim(ctx, caller, conn, inv)
			if err != nil {
				t.Error(err)
				return
			}
			if claimed {
				claims.Add(1)
			}
			ids <- r.ID
		}()
	}
	wg.Wait()
	close(ids)
	if claims.Load() != 1 {
		t.Fatalf("%d owners", claims.Load())
	}
	id := <-ids
	if err := store.Finish(ctx, id, RecordUnknown, nil); err != nil {
		t.Fatal(err)
	}
	r, claimed, err := store.Claim(ctx, caller, conn, inv)
	if err != nil || claimed || r.State != RecordUnknown {
		t.Fatalf("unknown was reclaimable: %+v %v %v", r, claimed, err)
	}
	inv.Body = json.RawMessage(`{"a":2}`)
	if _, _, err = store.Claim(ctx, caller, conn, inv); !errors.Is(err, domain.ErrIdempotencyConflict) {
		t.Fatal("expected conflict", err)
	}
	caller.UserID = "other"
	if _, err = store.Get(ctx, caller, id); !errors.Is(err, domain.ErrNotFound) {
		t.Fatal("cross-owner visibility", err)
	}
	caller.UserID = "owner"
	note := Investigation{Outcome: "effect_confirmed", Evidence: "ticket:confirmed-123", Note: "Provider confirmed the write"}
	if _, err = store.Investigate(ctx, caller, id, note); err != nil {
		t.Fatal(err)
	}
	r, err = store.Get(ctx, caller, id)
	if err != nil || r.State != RecordUnknown || len(r.Investigations) != 1 {
		t.Fatal("investigation changed original effect finality", r, err)
	}
}

func TestUnresolvedPaginationUsesOpaqueCallerBoundCursor(t *testing.T) {
	store := testStore(t)
	ctx := context.Background()
	caller := domain.Caller{Realm: "r", UserID: "owner", ProjectID: "p", SessionID: "s"}
	conn := domain.Connector{ID: "c", Version: 1}
	for _, key := range []string{"first", "second", "third"} {
		r, claimed, err := store.Claim(ctx, caller, conn, domain.Invocation{Operation: "write", IdempotencyKey: key})
		if err != nil || !claimed {
			t.Fatal(r, claimed, err)
		}
		if err = store.Finish(ctx, r.ID, RecordUnknown, nil); err != nil {
			t.Fatal(err)
		}
	}
	page, err := store.Unresolved(ctx, caller, "", 1)
	if err != nil || len(page.Items) != 1 || len(page.NextCursor) != 64 || page.NextCursor == page.Items[0].ID {
		t.Fatalf("unsafe first page %+v %v", page, err)
	}
	next, err := store.Unresolved(ctx, caller, page.NextCursor, 1)
	if err != nil || len(next.Items) != 1 || next.Items[0].ID == page.Items[0].ID {
		t.Fatalf("invalid next page %+v %v", next, err)
	}
	other := caller
	other.UserID = "other"
	if _, err = store.Unresolved(ctx, other, page.NextCursor, 1); !errors.Is(err, domain.ErrNotFound) {
		t.Fatal("foreign cursor accepted", err)
	}
	if _, err = store.Unresolved(ctx, caller, page.Items[0].ID, 1); !errors.Is(err, domain.ErrNotFound) {
		t.Fatal("raw record ID accepted as cursor", err)
	}
	if _, err = store.Investigate(ctx, caller, next.Items[0].ID, Investigation{Outcome: "effect_absent", Evidence: "provider-search:empty", Note: "Provider confirmed no resource"}); err != nil {
		t.Fatal(err)
	}
	tail, err := store.Unresolved(ctx, caller, next.NextCursor, 1)
	if err != nil || len(tail.Items) != 1 || tail.NextCursor != "" {
		t.Fatalf("cursor stopped after resolution: %+v %v", tail, err)
	}
}

func TestReservationIsAtomicAndDispatchTokenIsOneUse(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	caller := domain.Caller{Realm: "r", UserID: "u"}
	conn := domain.Connector{ID: "c", Version: 1}
	inv := domain.Invocation{Operation: "write", IdempotencyKey: "reserved"}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = ReserveTx(ctx, tx, caller, conn, inv, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Find(ctx, caller, conn, inv); !errors.Is(err, domain.ErrNotFound) {
		t.Fatal("rolled-back reservation visible", err)
	}
	tx, err = s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	r, token, err := ReserveTx(ctx, tx, caller, conn, inv, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if _, owner, err := s.Claim(ctx, caller, conn, inv); err != nil || owner {
		t.Fatal("reserved execution reclaimed without token", owner, err)
	}
	inv.DispatchToken = token
	if _, owner, err := s.Claim(ctx, caller, conn, inv); err != nil || !owner {
		t.Fatal("token could not dispatch", owner, err)
	}
	if _, owner, err := s.Claim(ctx, caller, conn, inv); err != nil || owner {
		t.Fatal("token reused", owner, err)
	}
	if _, err = s.pool.Exec(ctx, `UPDATE connector_executions SET deadline=clock_timestamp()-interval '1 second' WHERE id=$1`, r.ID); err != nil {
		t.Fatal(err)
	}
	page, err := s.Unresolved(ctx, caller, "", 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].ID != r.ID || page.Items[0].State != "unknown" {
		t.Fatal(page, err)
	}
	if _, owner, err := s.Claim(ctx, caller, conn, inv); err != nil || owner {
		t.Fatal("expired execution reclaimed", owner, err)
	}
}
