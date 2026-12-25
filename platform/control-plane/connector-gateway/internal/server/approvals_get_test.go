package server_test

import (
	"context"
	"encoding/json"
	"github.com/lumo-harness/platform/connector-gateway/internal/approval"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/ratelimit"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestApprovalGetFindsOldRecordAndEnforcesVisibility(t *testing.T) {
	ts, pool, _ := setup(t, "http://127.0.0.1:1", domain.WebEgress{}, ratelimit.New(&fakeScripter{allow: 99}))
	ctx := context.Background()
	store := approval.NewPg(pool)
	old, err := store.Create(ctx, domain.Caller{UserID: "u1", Realm: "r1", ProjectID: "p1"}, domain.Invocation{ConnectorID: "issues", Operation: "create"}, 7, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `UPDATE connector_approvals SET created_at=clock_timestamp()-interval '1 day',expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, old.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `INSERT INTO connector_approvals(id,realm,requester_user_id,connector_id,connector_version,operation,request_hash,status,expires_at) SELECT 'newer-'||n,'r1','u1','issues',7,'create','hash','pending',clock_timestamp()+interval '1 hour' FROM generate_series(1,101) n`); err != nil {
		t.Fatal(err)
	}
	get := func(path string, headers map[string]string) (int, string) {
		t.Helper()
		r, _ := http.NewRequest("GET", ts.URL+path, nil)
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		response, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		b, _ := io.ReadAll(response.Body)
		if strings.HasPrefix(path, "/approvals/") && response.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("approval detail must not be cached")
		}
		return response.StatusCode, string(b)
	}
	if status, body := get("/approvals", idHeaders()); status != 200 || strings.Contains(body, old.ID) {
		t.Fatal("old record unexpectedly in recent queue", status, body)
	}
	status, body := get("/approvals/"+old.ID, idHeaders())
	var found approval.Request
	if status != 200 || json.Unmarshal([]byte(body), &found) != nil || found.ID != old.ID || found.Status != "expired" || found.ConnectorVersion != 7 || strings.Contains(body, "request_hash") {
		t.Fatal(status, body)
	}
	var storedStatus string
	if err = pool.QueryRow(ctx, `SELECT status FROM connector_approvals WHERE id=$1`, old.ID).Scan(&storedStatus); err != nil || storedStatus != "pending" {
		t.Fatal("GET mutated audit state", storedStatus, err)
	}
	for _, tc := range []struct {
		user, realm, role string
		want              int
	}{
		{"other", "r1", "operator", 404}, {"admin", "r1", "admin", 200}, {"admin", "other", "admin", 404},
	} {
		h := idHeaders()
		h["X-Lumo-User"] = tc.user
		h["X-Lumo-Realm"] = tc.realm
		h["X-Lumo-Roles"] = tc.role
		if status, body := get("/approvals/"+old.ID, h); status != tc.want {
			t.Fatal(tc, status, body)
		}
	}
	if status, _ := get("/approvals/missing", idHeaders()); status != 404 {
		t.Fatal(status)
	}
	if status, _ := get("/approvals/"+old.ID, nil); status != 401 {
		t.Fatal(status)
	}
}
