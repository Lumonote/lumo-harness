//go:build thread_http

package store_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/collaborator/internal/server"
	"github.com/lumo-harness/platform/collaborator/internal/store"
)

// The real dispatcher runs in a different process from the real HTTP router.
// Test-only credentials, model adapter and local meter never access a provider.
type wireAuth struct{}

func (wireAuth) Authenticate(r *http.Request) (server.Identity, error) {
	if r.Header.Get("Authorization") != "Bearer loopback-test-only" ||
		r.Header.Get("X-Lumo-User") != "owner" || r.Header.Get("X-Lumo-Realm") != "realm" {
		return server.Identity{}, errors.New("missing fixture credentials")
	}
	return server.Identity{Realm: "realm", UserID: "owner"}, nil
}

type wireFault struct {
	next http.Handler
	mode string
	mu   sync.Mutex

	claim   store.ThreadCommand
	dropped int
	finish  int
	reads   int
}

// ErrAbortHandler closes the actual socket without issuing an HTTP error.
// For post-commit faults retain the response in memory until the handler
// returns. No fabricated fetch result is visible to the dispatcher.
func (f *wireFault) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	path := r.URL.Path
	command := strings.HasPrefix(path, "/thread-commands/")
	isFinish := command && strings.HasSuffix(path, "/finish")
	if isFinish {
		f.finish++
		if f.mode == "finish-request" || f.mode == "finish-outage" {
			f.dropped++
			panic(http.ErrAbortHandler)
		}
	}
	if command && r.Method == http.MethodGet {
		f.reads++
		if f.mode == "finish-outage" {
			f.dropped++
			panic(http.ErrAbortHandler)
		}
	}

	rec := httptest.NewRecorder()
	f.next.ServeHTTP(rec, r)
	if rec.Code == http.StatusOK || rec.Code == http.StatusCreated {
		var drop bool
		switch {
		case path == "/thread-commands/claim":
			var envelope struct{ Command *store.ThreadCommand }
			if json.Unmarshal(rec.Body.Bytes(), &envelope) == nil && envelope.Command != nil {
				f.claim = *envelope.Command
				drop = f.mode == "claim-reply"
			}
		case strings.HasSuffix(path, "/rounds") && r.Method == http.MethodPost:
			drop = f.mode == "admission-reply"
		case strings.Contains(path, "/rounds/") && strings.HasSuffix(path, "/finish"):
			var round store.ThreadRoundReceipt
			if json.Unmarshal(rec.Body.Bytes(), &round) == nil {
				drop = f.mode == "checkpoint-reply" && round.CleanupPending ||
					(f.mode == "round-reply" || f.mode == "legacy-first") && round.State == "completed"
			}
		case isFinish:
			drop = f.mode == "finish-reply"
		}
		if drop {
			f.dropped++
			panic(http.ErrAbortHandler)
		}
	}
	for key, values := range rec.Header() {
		w.Header()[key] = values
	}
	w.WriteHeader(rec.Code)
	_, _ = w.Write(rec.Body.Bytes())
}

type wireStats struct {
	Starts, ModelCalls, Warnings int
	Reason, State                string
}

func runWireDispatcher(t *testing.T, phase, baseURL, root string) wireStats {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--import", "tsx", "__tests__/thread-dispatch-http.ts", phase, baseURL, root)
	cmd.Dir = filepath.Join("..", "..", "..", "..", "dsh-plugins", "agent-teams")
	// Never pass the PG DSN, proxy or any real service credentials to Node.
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + root, "TMPDIR=" + root}
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("Node %s failed: %v\n%s", phase, err, output)
	}
	data, err := os.ReadFile(filepath.Join(root, phase+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var stats wireStats
	if err := json.Unmarshal(data, &stats); err != nil {
		t.Fatal(err)
	}
	return stats
}

func sendLegacyFailure(t *testing.T, srv *httptest.Server, claim store.ThreadCommand) {
	t.Helper()
	body, err := json.Marshal(map[string]string{
		"node_id": claim.NodeID, "claim_token": claim.ClaimToken, "run_id": claim.ID,
		"state": "failed", "summary": "lost transport response",
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		srv.URL+"/thread-commands/"+claim.ID+"/finish", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer loopback-test-only")
	req.Header.Set("X-Lumo-User", "owner")
	req.Header.Set("X-Lumo-Realm", "realm")
	req.Header.Set("Content-Type", "application/json")
	res, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusConflict {
		t.Fatalf("legacy failed receipt: HTTP %d, expected 409", res.StatusCode)
	}
}

// Read the tables directly. A normal command GET can itself project a final
// receipt and would hide the very failure that this test needs to observe.
func wireSnapshot(t *testing.T, pool *pgxpool.Pool, wantState, wantRound string, wantProjections, wantConflicts int) {
	t.Helper()
	var state, round string
	var claims, projections, conflicts, rounds int
	var exact bool
	err := pool.QueryRow(t.Context(), `
 SELECT c.state,
   CASE WHEN r.cleanup_pending THEN 'checkpoint' ELSE coalesce(r.state,'missing') END,
   (SELECT count(*) FROM thread_rounds),
   (SELECT count(*) FROM thread_command_audit WHERE event='claimed'),
   (SELECT count(*) FROM thread_command_audit WHERE event='projected'),
   (SELECT count(*) FROM thread_command_audit WHERE event='finish_conflict'),
   CASE WHEN c.state='completed' THEN c.run_id=c.id AND c.summary='saved deliverable' AND c.summary=r.summary
        ELSE c.run_id='' AND c.summary='' END
 FROM thread_commands c LEFT JOIN thread_rounds r ON r.realm=c.realm AND r.run_id=c.id
 WHERE c.thread_id='wire' AND c.attempt=1`).Scan(&state, &round, &rounds, &claims, &projections, &conflicts, &exact)
	if err != nil {
		t.Fatal(err)
	}
	wantRounds := 1
	if wantRound == "missing" {
		wantRounds = 0
	}
	if state != wantState || round != wantRound || !exact || rounds != wantRounds ||
		claims != 1 || projections != wantProjections || conflicts != wantConflicts {
		t.Fatalf("command=%s round=%s exact=%t rounds=%d claims=%d projections=%d conflicts=%d",
			state, round, exact, rounds, claims, projections, conflicts)
	}
}

func TestThreadDispatchNetworkFaults(t *testing.T) {
	dsn := os.Getenv("LUMO_TEST_PG_DSN")
	if dsn == "" {
		t.Fatal("thread_http requires an isolated local LUMO_TEST_PG_DSN")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal("invalid local LUMO_TEST_PG_DSN")
	}
	local := func(host string) bool {
		return host == "127.0.0.1" || host == "::1" || host == "localhost" || filepath.IsAbs(host)
	}
	if !local(cfg.ConnConfig.Host) {
		t.Fatal("thread_http requires a loopback or Unix socket PostgreSQL endpoint")
	}
	for _, fallback := range cfg.ConnConfig.Fallbacks {
		if !local(fallback.Host) {
			t.Fatal("thread_http disallows non-local PostgreSQL fallbacks")
		}
	}
	for _, tc := range []struct {
		mode, round, reason string
		starts, calls       int
	}{
		{"healthy", "completed", "", 1, 1},
		{"read-first", "completed", "", 1, 1},
		{"finish-request", "completed", "", 1, 1},
		{"finish-reply", "completed", "", 1, 1},
		{"finish-outage", "completed", "projection_pending", 1, 1},
		{"round-reply", "completed", "projection_pending", 1, 1},
		{"legacy-first", "completed", "", 1, 1},
		{"checkpoint-reply", "checkpoint", "cleanup_pending", 1, 1},
		{"admission-reply", "running", "", 1, 0},
		{"claim-reply", "missing", "", 0, 0},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			st, pool := roundStore(t)
			roundThread(t, st, "wire")
			root := t.TempDir()
			routes := server.New(nil, st, nil, wireAuth{}, slog.Default()).Routes()
			f := &wireFault{next: routes, mode: tc.mode}
			original := func() wireStats {
				first := httptest.NewServer(f)
				defer first.Close()
				phase := "execute"
				if tc.mode == "read-first" {
					phase = "read-first"
				}
				return runWireDispatcher(t, phase, first.URL, root)
			}()
			if len(f.claim.ClaimToken) != 64 || original.Starts != tc.starts || original.ModelCalls != tc.calls {
				t.Fatalf("unexpected claim or execution counts: %+v", original)
			}
			wantFinish, wantReads, wantWarnings, wantDrops := 0, 0, 1, 1
			switch tc.mode {
			case "healthy":
				wantFinish, wantWarnings, wantDrops = 1, 0, 0
			case "read-first":
				wantFinish, wantReads, wantWarnings, wantDrops = 1, 1, 0, 0
			case "finish-request", "finish-reply":
				wantFinish, wantReads = 1, 1
			case "finish-outage":
				// A GET may be retried once internally by the HTTP transport.
				if f.reads < 1 || f.reads > 2 {
					t.Fatalf("unexpected number of disconnected reads: %d", f.reads)
				}
				wantFinish, wantReads, wantWarnings, wantDrops = 1, f.reads, 2, 1+f.reads
			}
			if f.finish != wantFinish || f.reads != wantReads || original.Warnings != wantWarnings || f.dropped != wantDrops {
				t.Fatalf("finish=%d reads=%d warnings=%d dropped=%d", f.finish, f.reads, original.Warnings, f.dropped)
			}
			before, beforeCount := "claimed", 0
			if tc.round == "completed" && tc.reason == "" && tc.mode != "legacy-first" {
				before, beforeCount = "completed", 1
			}
			wireSnapshot(t, pool, before, tc.round, beforeCount, 0)

			// New listener, new TS process, same durable records. Repeat the
			// explicit reconcile, then send a late contradictory legacy finish.
			second := httptest.NewServer(routes)
			defer second.Close()
			conflicts := 0
			if tc.mode == "legacy-first" {
				sendLegacyFailure(t, second, f.claim)
				conflicts++
				wireSnapshot(t, pool, "completed", tc.round, 1, conflicts)
			}
			recovered := runWireDispatcher(t, "recover", second.URL, root)
			after, afterCount := "claimed", 0
			if tc.round == "completed" {
				after, afterCount = "completed", 1
			}
			if recovered != (wireStats{Reason: tc.reason, State: after}) {
				t.Fatalf("unexpected recovery: %+v", recovered)
			}
			wireSnapshot(t, pool, after, tc.round, afterCount, conflicts)
			sendLegacyFailure(t, second, f.claim)
			wireSnapshot(t, pool, after, tc.round, afterCount, conflicts+afterCount)
			t.Logf("dropped=%d finish=%d reads=%d starts=%d+%d model_calls=%d+%d round=%s command=%s->%s projections=%d->%d legacy=409",
				f.dropped, f.finish, f.reads, original.Starts, recovered.Starts, original.ModelCalls, recovered.ModelCalls,
				tc.round, before, after, beforeCount, afterCount)
		})
	}
}
