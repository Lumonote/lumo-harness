package store_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/lumo-harness/platform/collaborator/internal/domain"
	"github.com/lumo-harness/platform/collaborator/internal/server"
	"github.com/lumo-harness/platform/collaborator/internal/store"
)

func auditCommand(thread domain.Thread) store.ThreadCommand {
	return store.ThreadCommand{ID: "cmd-" + thread.ID, Realm: thread.Realm, ThreadID: thread.ID, OwnerUserID: "owner", NodeID: thread.NodeID,
		CoordinatorSessionRef: thread.CoordinatorSessionRef, TaskID: thread.TaskID, Attempt: 1, Prompt: "secret-prompt",
		MeteringDelegation: "secret-grant", MeterSessionRef: "secret-meter-session"}
}

func enqueueAndClaim(t *testing.T, st *store.Store, thread domain.Thread) store.ThreadCommand {
	t.Helper()
	c := auditCommand(thread)
	if _, _, err := st.EnqueueThreadCommand(t.Context(), c); err != nil {
		t.Fatal(err)
	}
	claimed, err := st.ClaimThreadCommand(t.Context(), c.Realm, c.NodeID, c.OwnerUserID)
	if err != nil || claimed == nil || claimed.ID != c.ID || claimed.ClaimedAt == nil || claimed.AuthorizationExpiresAt == nil {
		t.Fatalf("claim: %+v %v", claimed, err)
	}
	return *claimed
}

func attention(t *testing.T, st *store.Store, want string) store.CommandAttention {
	t.Helper()
	p, err := st.ThreadCommandAttention(t.Context(), "realm", "owner", "project", "")
	if err != nil {
		t.Fatal(err)
	}
	if want == "" && len(p.Items) == 0 {
		return store.CommandAttention{}
	}
	if len(p.Items) != 1 || p.Items[0].Reason != want {
		t.Fatalf("want %q, got %+v", want, p)
	}
	return p.Items[0]
}

func TestThreadCommandConflictingFinishNeverBeatsSavedOutcome(t *testing.T) {
	for _, order := range []string{"legacy-first", "read-first", "concurrent"} {
		t.Run(order, func(t *testing.T) {
			ctx := t.Context()
			st, pool := roundStore(t)
			th := roundThread(t, st, "finish")
			c := enqueueAndClaim(t, st, th)
			r, ok, err := admitRound(st, th, 1, c.ID, roundIdentity())
			if err != nil || !ok {
				t.Fatal(err)
			}
			legacy := func() {
				_, err := st.FinishThreadCommand(ctx, c.Realm, c.ID, c.NodeID, "owner", c.ClaimToken, "failed", c.ID, "lost response")
				if !errors.Is(err, store.ErrThreadRoundConflict) {
					t.Error("accepted conflicting finish", err)
				}
			}
			read := func() {
				cmd, err := st.GetThreadCommand(ctx, c.Realm, c.ID, "owner")
				if err != nil || cmd.State != "completed" || cmd.RunID != c.ID || cmd.Summary != "persisted" {
					t.Error("lost saved result", cmd, err)
				}
			}
			legacy()
			if _, err := st.CheckpointThreadRound(ctx, th.Realm, th.ID, c.ID, r.Token, "completed", "persisted"); err != nil {
				t.Fatal(err)
			}
			legacy()
			if a := attention(t, st, "cleanup_pending"); a.ReconcileAvailable || a.State != "claimed" {
				t.Fatal(a)
			}
			if _, err := st.RecoverThreadRound(ctx, th.Realm, th.ID, c.ID, r.RequestHash); err != nil {
				t.Fatal(err)
			}
			if a := attention(t, st, "projection_pending"); !a.ReconcileAvailable {
				t.Fatal(a)
			}
			if _, err := st.FinishThreadCommand(ctx, c.Realm, c.ID, "wrong-node", "owner", c.ClaimToken, "completed", c.ID, "persisted"); !errors.Is(err, store.ErrThreadRoundConflict) {
				t.Fatal("wrong node", err)
			}
			if _, err := st.ReconcileThreadCommand(ctx, c.Realm, c.ID, "owner", th.ProjectID, "wrong-task"); !errors.Is(err, store.ErrThreadRoundNotFound) {
				t.Fatal("wrong task", err)
			}
			attention(t, st, "projection_pending")
			switch order {
			case "legacy-first":
				legacy()
				read()
			case "read-first":
				read()
				legacy()
			case "concurrent":
				var wg sync.WaitGroup
				barrier := make(chan struct{})
				for _, fn := range []func(){legacy, read, read} {
					wg.Add(1)
					go func() { defer wg.Done(); <-barrier; fn() }()
				}
				close(barrier)
				wg.Wait()
			}
			if _, err = st.FinishThreadCommand(ctx, c.Realm, c.ID, c.NodeID, "owner", c.ClaimToken, "completed", c.ID, "persisted"); err != nil {
				t.Fatal(err)
			}
			read()
			attention(t, st, "")
			var projections, conflicts int
			if err := pool.QueryRow(ctx, `SELECT count(*) FILTER(WHERE event='projected'),count(*) FILTER(WHERE event='finish_conflict') FROM thread_command_audit`).Scan(&projections, &conflicts); err != nil || projections != 1 || conflicts != 1 {
				t.Fatalf("audit projection=%d conflict=%d err=%v", projections, conflicts, err)
			}
		})
	}
}

func TestThreadCommandCancellationRetainsRoundReason(t *testing.T) {
	st, pool := roundStore(t)
	th := roundThread(t, st, "cancel")
	c := enqueueAndClaim(t, st, th)
	r, _, err := admitRound(st, th, 1, c.ID, roundIdentity())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.FinishThreadRound(t.Context(), th.Realm, th.ID, c.ID, r.Token, "cancelled", "user cancelled"); err != nil {
		t.Fatal(err)
	}
	got, err := st.FinishThreadCommand(t.Context(), c.Realm, c.ID, c.NodeID, "owner", c.ClaimToken, "failed", c.ID, "user cancelled")
	if err != nil || got.State != "failed" || got.Summary != "user cancelled" {
		t.Fatal(got, err)
	}
	var state string
	if err = pool.QueryRow(t.Context(), `SELECT round_state FROM thread_command_audit WHERE event='projected'`).Scan(&state); err != nil || state != "cancelled" {
		t.Fatal(state, err)
	}
}

func TestThreadCommandNoAutoReclaimAndHistoricalConflict(t *testing.T) {
	ctx := t.Context()
	st, pool := roundStore(t)
	th := roundThread(t, st, "audit")
	c := enqueueAndClaim(t, st, th)
	if _, err := pool.Exec(ctx, `UPDATE thread_commands SET created_at=now()-interval '7 minutes',claimed_at=now()-interval '6 minutes'`); err != nil {
		t.Fatal(err)
	}
	a := attention(t, st, "claim_unconfirmed")
	if a.ReviewAt == nil || a.ReconcileAvailable || a.ClaimedAt == nil {
		t.Fatal(a)
	}
	if _, err := st.ReconcileThreadCommand(ctx, c.Realm, c.ID, "owner", th.ProjectID, th.TaskID); err != nil {
		t.Fatal(err)
	}
	if fresh, err := st.ClaimThreadCommand(ctx, c.Realm, c.NodeID, "owner"); err != nil || fresh != nil {
		t.Fatal("reclaimed", fresh, err)
	}
	r, _, err := admitRound(st, th, 1, c.ID, roundIdentity())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.HoldThreadCommand(ctx, c.Realm, c.ID, "owner", c.NodeID, c.ClaimToken); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("admitted claim released", err)
	}
	if _, err := st.FinishThreadRound(ctx, th.Realm, th.ID, c.ID, r.Token, "completed", "done"); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `UPDATE thread_commands SET state='failed',summary='previous',run_id=id,finished_at=now()`); err != nil {
		t.Fatal(err)
	}
	next := auditCommand(th)
	next.ID = "next"
	next.Attempt = 2
	if _, _, err := st.EnqueueThreadCommand(ctx, next); err != nil {
		t.Fatal(err)
	}
	a = attention(t, st, "terminal_conflict")
	if a.ReconcileAvailable || !a.HasSuccessor {
		t.Fatal(a)
	}
	got, err := st.ReconcileThreadCommand(ctx, c.Realm, c.ID, "owner", th.ProjectID, th.TaskID)
	if err != nil || got.State != "failed" || got.Summary != "previous" {
		t.Fatal("rewrote history", got, err)
	}
}

type commandTestAuth struct{}

func (commandTestAuth) Authenticate(r *http.Request) (server.Identity, error) {
	if r.Header.Get("test-user") == "" {
		return server.Identity{}, errors.New("no identity")
	}
	return server.Identity{Realm: domain.RealmID("realm"), UserID: r.Header.Get("test-user")}, nil
}

func commandAPI(t *testing.T, st *store.Store) func(string, string, string, int) string {
	t.Helper()
	mux := server.New(nil, st, nil, commandTestAuth{}, slog.Default()).Routes()
	return func(user, path, body string, status int) string {
		t.Helper()
		method := "GET"
		if body != "" {
			method = "POST"
		}
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("test-user", user)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s => %d %s", path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
}

func TestThreadCommandScopedAttentionHTTP(t *testing.T) {
	st, _ := roundStore(t)
	th := roundThread(t, st, "attention")
	c := enqueueAndClaim(t, st, th)
	r, _, err := admitRound(st, th, 1, c.ID, roundIdentity())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = st.FinishThreadRound(t.Context(), th.Realm, th.ID, c.ID, r.Token, "completed", "secret-summary"); err != nil {
		t.Fatal(err)
	}
	call := commandAPI(t, st)
	path := "/thread-command-attention?project_id=project"
	call("", path, "", 401)
	call("owner", "/thread-command-attention", "", 400)
	for _, body := range []string{call("peer", path, "", 200), call("owner", path+"-other", "", 200)} {
		if strings.Contains(body, c.ID) {
			t.Fatal("out-of-scope attention", body)
		}
	}
	body := call("owner", path, "", 200)
	for _, private := range []string{"secret", c.ClaimToken, r.Token, "coordinator", "summary", "session_ref", "prompt", "delegation"} {
		if strings.Contains(body, private) {
			t.Fatal("leaked in attention response", body)
		}
	}
	if !strings.Contains(body, "projection_pending") {
		t.Fatal(body)
	}
	action := "/thread-command-attention/" + c.ID + "/reconcile"
	call("owner", action, `{"project_id":"project"}`, 400)
	call("peer", action, `{"project_id":"project","task_id":"task"}`, 404)
	call("owner", action, `{"project_id":"project","task_id":"wrong"}`, 404)
	attention(t, st, "projection_pending")
	result := call("owner", action, `{"project_id":"project","task_id":"task"}`, 200)
	var m map[string]string
	if json.Unmarshal([]byte(result), &m) != nil || len(m) != 2 || m["id"] != c.ID || m["state"] != "completed" {
		t.Fatal(result)
	}
	attention(t, st, "")
}

func TestThreadCommandAttentionCursor(t *testing.T) {
	st, pool := roundStore(t)
	ctx := t.Context()
	for i := 0; i < 51; i++ {
		th := roundThread(t, st, fmt.Sprintf("page-%02d", i))
		if _, _, err := st.EnqueueThreadCommand(ctx, auditCommand(th)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `UPDATE thread_commands SET authorization_expires_at=now()-interval '1 minute'`); err != nil {
		t.Fatal(err)
	}
	p, err := st.ThreadCommandAttention(ctx, "realm", "owner", "project", "")
	if err != nil || len(p.Items) != 50 || len(p.NextCursor) != 64 || strings.Contains(p.NextCursor, p.Items[49].ID) {
		t.Fatal(len(p.Items), p.NextCursor, err)
	}
	q, err := st.ThreadCommandAttention(ctx, "realm", "owner", "project", p.NextCursor)
	if err != nil || len(q.Items) != 1 || q.Items[0].ID <= p.Items[49].ID || q.NextCursor != "" {
		t.Fatal(q, err)
	}
	hidden, err := st.ThreadCommandAttention(ctx, "other", "owner", "project", p.NextCursor)
	if err != nil || len(hidden.Items) != 0 {
		t.Fatal(hidden, err)
	}
	// Retain the same command IDs, but move the fixture into a different
	// scope. A cursor based on only the last ID would still return page 2.
	if _, err := pool.Exec(ctx, `UPDATE threads SET project_id='second'`); err != nil {
		t.Fatal(err)
	}
	visible, err := st.ThreadCommandAttention(ctx, "realm", "owner", "second", "")
	if err != nil || len(visible.Items) != 50 || visible.NextCursor == p.NextCursor {
		t.Fatal("cursor was not bound to project", err)
	}
	hidden, err = st.ThreadCommandAttention(ctx, "realm", "owner", "second", p.NextCursor)
	if err != nil || len(hidden.Items) != 0 {
		t.Fatal("other project accepted a stale cursor", hidden, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE thread_commands SET owner_user_id='other'`); err != nil {
		t.Fatal(err)
	}
	hidden, err = st.ThreadCommandAttention(ctx, "realm", "other", "second", visible.NextCursor)
	if err != nil || len(hidden.Items) != 0 {
		t.Fatal("other owner accepted a stale cursor", hidden, err)
	}
}
