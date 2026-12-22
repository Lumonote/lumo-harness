package store_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/collaborator/internal/store"
)

func renewed(c store.ThreadCommand) store.CommandRenewal {
	return store.CommandRenewal{
		Previous: c.MeteringDelegation, Grant: "new-grant", Session: "thread-authority-" + c.ID + "-23cd74b9-98ae-4b06-a1bd-51a958bd5800",
		ExpiresAt: time.Now().UTC().Add(9 * time.Minute).Truncate(time.Microsecond)}
}

func TestThreadCommandSignalDoesNotRenewExpiredAuthority(t *testing.T) {
	ctx := t.Context()
	st, _ := roundStore(t)
	th := roundThread(t, st, "long-wait")
	c := auditCommand(th)
	deadline := time.Now().UTC().Add(2 * time.Hour)
	expired := time.Now().UTC().Add(-time.Minute)
	c.AuthorizationExpiresAt = &expired
	c.WakeDeadline = &deadline
	c.WakeKey = "signal"
	saved, created, err := st.EnqueueThreadCommand(ctx, c)
	if err != nil || !created || saved.WaitingReason != "waiting_authorization" || saved.State != "waiting" {
		t.Fatal(saved, err)
	}
	got, err := st.WakeThreadCommand(ctx, c.Realm, c.ID, "owner", "signal", "event")
	if err != nil || got.WaitingReason != "waiting_authorization" || got.State != "pending" || got.EventID != "event" {
		t.Fatal(got, err)
	}
	if claim, err := st.ClaimThreadCommand(ctx, c.Realm, c.NodeID, "owner"); err != nil || claim != nil {
		t.Fatal("expired authority claimed", claim, err)
	}
	if _, _, err := admitRound(st, th, 1, c.ID, roundIdentity()); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("held command bypassed", err)
	}
	a := attention(t, st, "waiting_authorization")
	if a.WakeDeadline == nil || a.AuthorizationExpiresAt == nil || a.ReconcileAvailable {
		t.Fatal(a)
	}
	api := commandAPI(t, st)
	path := "/thread-command-attention/" + c.ID + "?project_id=project&task_id=task"
	api("peer", path, "", 404)
	api("owner", path+"-wrong", "", 404)
	if body := api("owner", path, "", 200); !strings.Contains(body, c.MeteringDelegation) {
		t.Fatal("coordinator cannot read old grant")
	}
	req := renewed(c)
	bad := req
	bad.Previous = "wrong-grant"
	if _, err = st.ReauthorizeThreadCommand(ctx, c.Realm, c.ID, "owner", bad); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("stale grant", err)
	}
	bad = req
	bad.ExpiresAt = expired
	if _, err = st.ReauthorizeThreadCommand(ctx, c.Realm, c.ID, "owner", bad); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("expired grant", err)
	}
	raw, _ := json.Marshal(req)
	endpoint := "/thread-commands/" + c.ID + "/reauthorize"
	api("peer", endpoint, string(raw), 404)
	for i := 0; i < 2; i++ {
		var result store.ThreadCommand
		if err = json.Unmarshal([]byte(api("owner", endpoint, string(raw), 200)), &result); err != nil || result.AuthorizationRevision != 1 ||
			result.WaitingReason != "" || result.MeteringDelegation != req.Grant || result.EventID != "event" || result.Prompt != c.Prompt ||
			result.ID != c.ID || result.MeterSessionRef != req.Session || result.ClaimToken != "" {
			t.Fatal(result, err)
		}
	}
	api("owner", path, "", 404)
	attention(t, st, "")
	fresh, err := st.ClaimThreadCommand(ctx, c.Realm, c.NodeID, "owner")
	if err != nil || fresh == nil || fresh.MeteringDelegation != req.Grant {
		t.Fatal("must claim renewed authority", fresh, err)
	}
	if dup, err := st.ClaimThreadCommand(ctx, c.Realm, c.NodeID, "owner"); err != nil || dup != nil {
		t.Fatal(dup, err)
	}
	bad = req
	bad.Grant = "stale-renewal"
	if _, err = st.ReauthorizeThreadCommand(ctx, c.Realm, c.ID, "owner", bad); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("changed grant after claim", err)
	}
}

func TestThreadCommandHoldOnlyBeforeAdmission(t *testing.T) {
	ctx := t.Context()
	st, pool := roundStore(t)
	th := roundThread(t, st, "renew")
	c := enqueueAndClaim(t, st, th)
	// Exercise a pre-migration command before the recipient rejects adoption.
	if _, err := pool.Exec(ctx, `UPDATE thread_commands SET authorization_expires_at=NULL WHERE realm=$1 AND id=$2`, c.Realm, c.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.HoldThreadCommand(ctx, c.Realm, c.ID, "owner", c.NodeID, strings.Repeat("0", 64)); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("wrong token", err)
	}
	api := commandAPI(t, st)
	body, _ := json.Marshal(map[string]string{"node_id": c.NodeID, "claim_token": c.ClaimToken})
	held := api("owner", "/thread-commands/"+c.ID+"/hold", string(body), 200)
	if !strings.Contains(held, "waiting_authorization") || strings.Contains(held, c.ClaimToken) {
		t.Fatal(held)
	}
	if item := attention(t, st, "waiting_authorization"); item.AuthorizationExpiresAt == nil {
		t.Fatal("missing explicit hold time on legacy command")
	}
	if dup, err := st.ClaimThreadCommand(ctx, c.Realm, c.NodeID, "owner"); err != nil || dup != nil {
		t.Fatal("claim escaped hold", dup, err)
	}
	if _, _, err := admitRound(st, th, 1, c.ID, roundIdentity()); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("hold bypassed", err)
	}
	if _, err := st.ReauthorizeThreadCommand(ctx, c.Realm, c.ID, "owner", renewed(c)); err != nil {
		t.Fatal(err)
	}
	next, err := st.ClaimThreadCommand(ctx, c.Realm, c.NodeID, "owner")
	if err != nil || next == nil || next.ClaimToken == c.ClaimToken || next.AuthorizationRevision != 1 {
		t.Fatal(next, err)
	}
	if _, err := st.HoldThreadCommand(ctx, c.Realm, c.ID, "owner", c.NodeID, c.ClaimToken); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("stale token", err)
	}
	if _, ok, err := admitRound(st, th, 1, c.ID, roundIdentity()); err != nil || !ok {
		t.Fatal(err)
	}
	if _, err := st.HoldThreadCommand(ctx, c.Realm, c.ID, "owner", c.NodeID, next.ClaimToken); !errors.Is(err, store.ErrThreadRoundConflict) {
		t.Fatal("released admitted round", err)
	}
	var events string
	if err := pool.QueryRow(ctx, `SELECT string_agg(event,',' ORDER BY seq) FROM thread_command_audit`).Scan(&events); err != nil || events != "claimed,authorization_blocked,reauthorized,claimed" {
		t.Fatal(events, err)
	}
}
