package store

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestPublishedMemoryRetrievalRechecksTrustedApprovalAfterPublication(t *testing.T) {
	for _, mutation := range []string{
		`UPDATE governance_delegation_tasks SET collaborators_revision=collaborators_revision+1 WHERE id='memory'`,
		`DELETE FROM governance_user_roles WHERE user_id='manager'`,
	} {
		t.Run(mutation, func(t *testing.T) {
			ctx := context.Background()
			s := deliveryTestStore(t)
			seedResultTask(t, s, "memory", "")
			const incarnation = "00000000-0000-4000-8000-000000000001"
			if _, err := s.pool.Exec(ctx, `CREATE TABLE projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);CREATE TABLE project_members(project_id TEXT,user_id TEXT);CREATE TABLE project_spaces(realm TEXT,project_id TEXT,space_id TEXT,incarnation UUID);INSERT INTO projects VALUES('p','realm','active');INSERT INTO project_members VALUES('p','employee'),('p','manager');INSERT INTO project_spaces VALUES('realm','p','s','00000000-0000-4000-8000-000000000001');UPDATE governance_delegation_tasks SET project_id='p' WHERE id='memory'`); err != nil {
				t.Fatal(err)
			}
			d, err := s.PrepareTrustedDelivery(ctx, "realm", "memory", "memory-run-1", "employee", PrepareTrustedDeliveryRequest{Kind: "human", NodeID: "device-a", SessionRef: "memory-session"}, false)
			if err != nil {
				t.Fatal(err)
			}
			r := resultFor("memory")
			r.Output = json.RawMessage(`[{"type":"text","text":"accepted learning"}]`)
			d, err = s.SubmitTrustedDelivery(ctx, "realm", "memory", r.RunID, "employee", SubmitTrustedDeliveryRequest{ContractDigest: d.ContractDigest, Result: r}, false)
			if err != nil {
				t.Fatal(err)
			}
			approveDelivery(t, s, d)
			reviewResult(t, s, "memory")
			m, err := s.CreateProjectMemory(ctx, domain.ProjectMemory{ID: "memo", Realm: "realm", ProjectID: "p", SpaceID: "s", SpaceIncarnation: incarnation, TaskID: "memory", RunID: r.RunID, Title: "Learning", Text: "Accepted learning", CreatedBy: "employee"}, false)
			if err != nil {
				t.Fatal(err)
			}
			m, err = s.TransitionProjectMemory(ctx, "realm", "p", m.ID, "manager", "publish", "", m.Revision, false)
			if err != nil {
				t.Fatal(err)
			}
			got, err := s.ResolvePublishedMemory(ctx, "realm", "p", "employee", m.ID, m.Revision, false)
			if err != nil || got == nil {
				t.Fatalf("published memory: %+v %v", got, err)
			}
			if _, err = s.pool.Exec(ctx, mutation); err != nil {
				t.Fatal(err)
			}
			got, err = s.ResolvePublishedMemory(ctx, "realm", "p", "employee", m.ID, m.Revision, false)
			if err != nil || got != nil {
				t.Fatalf("stale trusted source: %+v %v", got, err)
			}
		})
	}
}

func TestMemorySnapshotReleasesOrganizationLock(t *testing.T) {
	for _, mode := range []string{"commit", "cancel", "query-error", "connection-closed", "cancel-lock-wait"} {
		t.Run(mode, func(t *testing.T) {
			s := taskTestStore(t)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if mode == "cancel-lock-wait" {
				blocker, err := s.beginOrganizationChange(context.Background(), "realm")
				if err != nil {
					t.Fatal(err)
				}
				defer blocker.Rollback(context.Background())
				done := make(chan error, 1)
				go func() {
					_, cleanup, err := s.beginMemoryReadSnapshot(ctx, "realm")
					if cleanup != nil {
						cleanup()
					}
					done <- err
				}()
				deadline := time.Now().Add(3 * time.Second)
				waiting := false
				for time.Now().Before(deadline) {
					err = s.pool.QueryRow(context.Background(), `SELECT EXISTS(SELECT 1 FROM pg_locks l WHERE l.locktype='advisory' AND NOT l.granted AND $1::integer=ANY(pg_blocking_pids(l.pid)))`, blocker.Conn().PgConn().PID()).Scan(&waiting)
					if err != nil {
						t.Fatal(err)
					}
					if waiting {
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
				if !waiting {
					t.Fatal("reader did not wait on the held organization lock")
				}
				cancel()
				select {
				case err := <-done:
					if !errors.Is(err, context.Canceled) {
						t.Fatalf("cancelled lock wait: %v", err)
					}
				case <-time.After(6 * time.Second):
					t.Fatal("cancelled lock wait did not clean up")
				}
				if err = blocker.Commit(context.Background()); err != nil {
					t.Fatal(err)
				}
			} else {
				tx, cleanup, err := s.beginMemoryReadSnapshot(ctx, "realm")
				if err != nil {
					t.Fatal(err)
				}
				switch mode {
				case "commit":
					err = tx.Commit(ctx)
				case "cancel":
					cancel()
				case "query-error":
					_, queryErr := tx.Exec(ctx, `SELECT 1/0`)
					if queryErr == nil {
						t.Fatal("expected failed transaction")
					}
				case "connection-closed":
					err = tx.Conn().Close(context.Background())
				}
				cleanup()
				if err != nil {
					t.Fatal(err)
				}
			}
			// A separate pool ensures a leaked lock cannot look reacquirable
			// merely because PostgreSQL session advisory locks are reentrant.
			observer, err := pgxpool.NewWithConfig(context.Background(), s.pool.Config())
			if err != nil {
				t.Fatal(err)
			}
			defer observer.Close()
			tx, err := observer.Begin(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback(context.Background())
			var acquired bool
			if err = tx.QueryRow(context.Background(), `SELECT pg_try_advisory_xact_lock(hashtextextended('lumo:organization:' || $1, 0))`, "realm").Scan(&acquired); err != nil {
				t.Fatal(err)
			}
			if !acquired {
				t.Fatal("memory reader leaked the organization lock")
			}
			if s.pool.Stat().AcquiredConns() != 0 {
				t.Fatalf("memory reader leaked a pool connection: %d", s.pool.Stat().AcquiredConns())
			}
		})
	}
}
