package meteringschema

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func settlementTestConnection(t *testing.T) (*pgx.Conn, context.Context) {
	t.Helper()
	dsn := os.Getenv("LUMO_TEST_PG_DSN")
	if dsn == "" {
		t.Skip("LUMO_TEST_PG_DSN is required for canonical metering schema tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	schema := pgx.Identifier{fmt.Sprintf("metering_schema_%d", time.Now().UnixNano())}.Sanitize()
	t.Cleanup(func() {
		cleanup, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		defer conn.Close(cleanup)
		if _, err := conn.Exec(cleanup, "DROP SCHEMA IF EXISTS "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	if _, err := conn.Exec(ctx, "CREATE SCHEMA "+schema+"; SET search_path TO "+schema); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, Settlement); err != nil {
		t.Fatal(err)
	}
	return conn, ctx
}

func TestSettlementSchemaUpgradeIsIdempotent(t *testing.T) {
	conn, ctx := settlementTestConnection(t)
	_, err := conn.Exec(ctx, `INSERT INTO llm_meter_intents
		(id,context,trace_id,logical_model,actual_model,deployment_id,strict,reserved_tokens,reserved_cents,phase)
		VALUES ('intent','{"sessionRef":"parent-budget"}','trace','logical','actual','deployment',true,123,1.25,'pending')`)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := conn.Exec(ctx, Settlement); err != nil {
			t.Fatal(err)
		}
	}
	var scope, phase string
	var reserved int64
	var cents string
	var accounted *int64
	var expiresAfterCreation bool
	if err := conn.QueryRow(ctx, `SELECT scope_ref,phase,reserved_tokens,reserved_cents::text,
		accounted_tokens,prepared_expires_at>created_at FROM llm_meter_intents WHERE id='intent'`).
		Scan(&scope, &phase, &reserved, &cents, &accounted, &expiresAfterCreation); err != nil {
		t.Fatal(err)
	}
	if scope != "parent-budget" || phase != "pending" || reserved != 123 || cents != "1.25000000" || accounted != nil || !expiresAfterCreation {
		t.Fatalf("migration changed pending intent: scope=%q phase=%q reserved=%d cents=%q accounted=%v expires=%v", scope, phase, reserved, cents, accounted, expiresAfterCreation)
	}
	if _, err := conn.Exec(ctx, `UPDATE llm_meter_intents SET scope_ref='explicit-shared-budget',accounted_tokens=0 WHERE id='intent'`); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, Settlement); err != nil {
		t.Fatal(err)
	}
	if err := conn.QueryRow(ctx, `SELECT scope_ref,accounted_tokens FROM llm_meter_intents WHERE id='intent'`).Scan(&scope, &accounted); err != nil {
		t.Fatal(err)
	}
	if scope != "explicit-shared-budget" || accounted == nil || *accounted != 0 {
		t.Fatalf("migration overwrote explicit attribution or zero observation: %q %v", scope, accounted)
	}
}

func TestSettlementSchemaRejectsInvalidFinancialState(t *testing.T) {
	conn, ctx := settlementTestConnection(t)
	_, err := conn.Exec(ctx, `INSERT INTO llm_meter_intents (id,context,trace_id,logical_model,actual_model,deployment_id)
		VALUES ('intent','{}','trace','logical','actual','deployment')`)
	if err != nil {
		t.Fatal(err)
	}
	for _, change := range []string{
		"reserved_tokens=-1", "reserved_cents=-0.01", "accounted_tokens=-1", "phase='unknown'", "usage_state='ignored'",
	} {
		t.Run(change, func(t *testing.T) {
			_, err := conn.Exec(ctx, "UPDATE llm_meter_intents SET "+change+" WHERE id='intent'")
			var pgErr *pgconn.PgError
			if !errors.As(err, &pgErr) || pgErr.Code != "23514" {
				t.Fatalf("invalid financial state was not rejected by a CHECK constraint: %v", err)
			}
		})
	}
	var phase, state string
	if err := conn.QueryRow(ctx, `SELECT phase,usage_state FROM llm_meter_intents WHERE id='intent'`).Scan(&phase, &state); err != nil {
		t.Fatal(err)
	}
	if phase != "prepared" || state != "unknown" {
		t.Fatalf("rejected writes changed the initial intent: %q %q", phase, state)
	}
}

func TestSettlementSchemaBindsDelegationParentAndChild(t *testing.T) {
	conn, ctx := settlementTestConnection(t)
	if _, err := conn.Exec(ctx, `INSERT INTO llm_meter_delegations (id,realm,parent_session,child_session,attribution)
		VALUES ('parent','realm','root','child','{}')`); err != nil {
		t.Fatal(err)
	}
	cases := []struct{ name, query, code string }{
		{"cross_realm_child_collision", `INSERT INTO llm_meter_delegations (id,realm,parent_session,child_session,attribution)
		 VALUES ('collision','other-realm','other-parent','child','{}')`, "23505"},
		{"unknown_parent", `INSERT INTO llm_meter_delegations (id,realm,parent_session,child_session,attribution,parent_id)
		 VALUES ('orphan','realm','child','grandchild','{}','missing')`, "23503"},
	}
	for _, tt := range cases {
		t.Run(tt.name, func(t *testing.T) {
			_, err := conn.Exec(ctx, tt.query)
			var pgErr *pgconn.PgError
			if !errors.As(err, &pgErr) || pgErr.Code != tt.code {
				t.Fatalf("delegation integrity check = %v, want SQLSTATE %s", err, tt.code)
			}
		})
	}
	if _, err := conn.Exec(ctx, `INSERT INTO llm_meter_delegations (id,realm,parent_session,child_session,attribution,parent_id)
		VALUES ('child','realm','child','grandchild','{}','parent')`); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Exec(ctx, Settlement); err != nil {
		t.Fatal(err)
	}
	var parent string
	if err := conn.QueryRow(ctx, `SELECT parent_id FROM llm_meter_delegations WHERE id='child'`).Scan(&parent); err != nil || parent != "parent" {
		t.Fatalf("migration lost delegation ancestry: %q %v", parent, err)
	}
}
