package presence

import (
	"context"
	"crypto/rand"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/terminal-gateway/internal/capability"
)

func TestPGReplicaReconnectAndExpiry(t *testing.T) {
	dsn := os.Getenv("LUMO_TEST_PG_DSN")
	if dsn == "" {
		t.Skip("requires LUMO_TEST_PG_DSN")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	replica := func() *PGStore {
		s, err := NewPG(ctx, pool, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	a, b := replica(), replica()
	e := Entry{SessionRef: rand.Text(), TerminalID: "desktop", Kind: capability.KindWeb}
	old, err := a.Join(ctx, e)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Release(ctx)
	e.Kind = capability.KindMobile
	e.Renderers = []capability.RendererKey{capability.RendererJSON}
	now, err := b.Join(ctx, e)
	if err != nil {
		t.Fatal(err)
	}
	defer now.Release(ctx)
	if ok, err := old.Renew(ctx); ok || err != nil {
		t.Fatal(ok, err)
	}
	if err := old.Release(ctx); err != nil {
		t.Fatal(err)
	}
	if ok, err := now.Renew(ctx); !ok || err != nil {
		t.Fatal(ok, err)
	}
	if got, err := a.List(ctx, e.SessionRef); err != nil || len(got) != 1 || got[0].Kind != e.Kind || len(got[0].Renderers) != 1 {
		t.Fatal(got, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE terminal_presence SET expires_at=now() WHERE session_ref=$1`, e.SessionRef); err != nil {
		t.Fatal(err)
	}
	if ok, err := now.Renew(ctx); ok || err != nil {
		t.Fatal(ok, err)
	}
	if err := a.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	if got, err := b.List(ctx, e.SessionRef); err != nil || len(got) > 0 {
		t.Fatal(got, err)
	}
}
