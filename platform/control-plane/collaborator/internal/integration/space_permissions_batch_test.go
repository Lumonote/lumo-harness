package integration_test

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/collaborator/internal/server"
)

func TestSpacePermissionsBatchScopeAndCurrentGrants(t *testing.T) {
	st, pool := newPGStore(t)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `CREATE TABLE projects(id text PRIMARY KEY,realm text NOT NULL,status text NOT NULL);
	 CREATE TABLE project_members(project_id text,user_id text,role text);
	 CREATE TABLE project_spaces(space_id text PRIMARY KEY,project_id text,realm text,incarnation uuid NOT NULL DEFAULT gen_random_uuid());
	 CREATE TABLE governance_users(realm text,id text,status text,PRIMARY KEY(realm,id));
	 INSERT INTO projects VALUES('p1','r1','active'),('p2','r1','active');
	 INSERT INTO project_spaces(space_id,project_id,realm) VALUES('s1','p1','r1'),('s2','p1','r1'),('other','p2','r1');
	 INSERT INTO governance_users VALUES('r1','alice','active'),('r1','bob','active');
	 INSERT INTO project_members VALUES('p1','alice','owner'),('p1','bob','viewer');
	 INSERT INTO collab_space_grants(realm,space,subject,permissions,revision,project_id,space_incarnation)
	 SELECT 'r1',space_id,'bob',ARRAY['read'],1,project_id,incarnation FROM project_spaces;`)
	if err != nil {
		t.Fatal(err)
	}
	inc := map[string]string{}
	for _, id := range []string{"s1", "s2", "other"} {
		var v string
		if err := pool.QueryRow(ctx, `SELECT incarnation::text FROM project_spaces WHERE space_id=$1`, id).Scan(&v); err != nil {
			t.Fatal(err)
		}
		inc[id] = v
	}
	api := server.New(nil, st, nil, threadRoundHTTPAuth{}, slog.Default())
	api.ConfigureSpaceAuthorization("token")
	call := func(token, realm, user, query, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/runtime/spaces/permissions"+query, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("X-Lumo-Realm", realm)
		r.Header.Set("X-Lumo-User", user)
		w := httptest.NewRecorder()
		api.Routes().ServeHTTP(w, r)
		return w
	}
	body := fmt.Sprintf(`{"project_id":"p1","spaces":[{"space_id":"s1","incarnation":%q},{"space_id":"s2","incarnation":%q},{"space_id":"other","incarnation":%q}]}`, inc["s1"], inc["s2"], inc["other"])
	check := func(realm, user string, want int) {
		t.Helper()
		w := call("token", realm, user, "", body)
		roundHTTPStatus(t, w, 200)
		var out struct {
			Realm   string `json:"realm"`
			Project string `json:"project_id"`
			User    string `json:"user_id"`
			Spaces  []struct {
				Space       string   `json:"space_id"`
				Inc         string   `json:"incarnation"`
				Permissions []string `json:"permissions"`
			} `json:"spaces"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.Realm != realm || out.Project != "p1" || out.User != user || len(out.Spaces) != 3 {
			t.Fatalf("batch binding: %s %v", w.Body, err)
		}
		allowed := 0
		for _, s := range out.Spaces {
			if s.Permissions == nil || inc[s.Space] != s.Inc {
				t.Fatalf("missing decision: %s", w.Body)
			}
			if len(s.Permissions) > 0 {
				allowed++
			}
		}
		if allowed != want {
			t.Fatalf("grants=%d want=%d: %s", allowed, want, w.Body)
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("permission response cached")
		}
	}
	check("r1", "bob", 2)
	check("r2", "bob", 0)
	check("r1", "alice", 0)
	if _, err = pool.Exec(ctx, `UPDATE collab_space_grants SET permissions='{}',revision=revision+1 WHERE space='s1'`); err != nil {
		t.Fatal(err)
	}
	check("r1", "bob", 1)
	if _, err = pool.Exec(ctx, `UPDATE project_spaces SET incarnation=gen_random_uuid() WHERE space_id='s2'`); err != nil {
		t.Fatal(err)
	}
	check("r1", "bob", 0)
	if _, err = pool.Exec(ctx, `UPDATE project_spaces SET incarnation=$1::uuid WHERE space_id='s2';`, inc["s2"]); err != nil {
		t.Fatal(err)
	}
	check("r1", "bob", 1)
	for _, mutation := range []string{`DELETE FROM project_members WHERE user_id='bob'`, `UPDATE governance_users SET status='disabled' WHERE id='bob'`, `UPDATE projects SET status='archived' WHERE id='p1'`} {
		if _, err = pool.Exec(ctx, mutation); err != nil {
			t.Fatal(err)
		}
		check("r1", "bob", 0)
		if _, err = pool.Exec(ctx, `INSERT INTO project_members(project_id,user_id,role) SELECT 'p1','bob','viewer' WHERE NOT EXISTS(SELECT 1 FROM project_members WHERE project_id='p1' AND user_id='bob');UPDATE governance_users SET status='active';UPDATE projects SET status='active'`); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		token, realm, user, query, body string
		status                          int
	}{
		{"bad", "r1", "bob", "", body, 401}, {"token", "", "bob", "", body, 401}, {"token", "r1", "", "", body, 401},
		{"token", "r1", "bob", "?user_id=alice", body, 400},
		{"token", "r1", "bob", "", `{"project_id":"p1","spaces":null}`, 400},
		{"token", "r1", "bob", "", `{"project_id":"p1","realm":"r2","spaces":[]}`, 400},
		{"token", "r1", "bob", "", `{"project_id":"p1","spaces":[{"space_id":"s1","incarnation":"bad"}]}`, 400},
		{"token", "r1", "bob", "", fmt.Sprintf(`{"project_id":"p1","spaces":[{"space_id":"s1","incarnation":%q},{"space_id":"s1","incarnation":%q}]}`, inc["s1"], inc["s1"]), 400},
		{"token", "r1", "bob", "", `{"project_id":"p1","spaces":[]} {}`, 400},
	} {
		roundHTTPStatus(t, call(tc.token, tc.realm, tc.user, tc.query, tc.body), tc.status)
	}
}
