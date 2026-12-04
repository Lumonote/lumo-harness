package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func collaborationRecordsFixture(t *testing.T, permissionHooks ...func()) (http.Handler, *pgxpool.Pool, *atomic.Value) {
	return collaborationRecordsPermissionFixture(t, nil, permissionHooks...)
}

func collaborationRecordsPermissionFixture(t *testing.T, override func(string, []string) []string, permissionHooks ...func()) (http.Handler, *pgxpool.Pool, *atomic.Value) {
	t.Helper()
	st, pool := receiptHTTPStore(t)
	_, err := pool.Exec(context.Background(), `
CREATE TABLE projects(id TEXT PRIMARY KEY,realm TEXT NOT NULL,status TEXT NOT NULL);
CREATE TABLE project_members(project_id TEXT,user_id TEXT,PRIMARY KEY(project_id,user_id));
CREATE TABLE project_spaces(space_id TEXT PRIMARY KEY,project_id TEXT,realm TEXT,incarnation UUID NOT NULL DEFAULT gen_random_uuid());
INSERT INTO projects VALUES('p1','r1','active'),('p2','r1','active');
INSERT INTO project_members VALUES('p1','u1'),('p1','u2'),('p1','worker');
INSERT INTO project_spaces(space_id,project_id,realm) VALUES('space-1','p1','r1'),('space-other','p2','r1');
INSERT INTO governance_roles(realm,id,name,status) VALUES('r1','manager','Manager','active');
INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES('r1','u1','manager','fixture'),('r1','u2','manager','fixture'),('r1','worker','manager','fixture');
INSERT INTO governance_delegation_tasks(id,realm,title,intent,project_id,requester_user_id,assignee_user_id,state,business_state)
VALUES('task-1','r1','Shared work','Produce facts','p1','u1','worker','COMPLETED','DONE');
INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state,session_ref,assigned_node_id)
VALUES('run-1','r1','task-1',1,'user:worker','COMPLETED','session-1','node-1');
INSERT INTO governance_task_results(run_id,realm,task_id,payload)
VALUES('run-1','r1','task-1','{"task_id":"task-1","run_id":"run-1","state":"COMPLETED","session_ref":"session-1","summary":"Verified project fact"}');
INSERT INTO governance_task_artifacts(id,realm,task_id,run_id,name,content_type,sha256,created_by,status)
VALUES('artifact-1','r1','task-1','run-1','fact.txt','text/plain',repeat('a',64),'worker','ready');
INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by)
VALUES('r1','task-1','user','u2','viewer','u1');`)
	if err != nil {
		t.Fatal(err)
	}
	permissions := &atomic.Value{}
	permissions.Store([]string{"read", "edit", "publish"})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, hook := range permissionHooks {
			hook()
		}
		allowed := func(space string) []string {
			value := permissions.Load().([]string)
			if override != nil {
				return override(space, value)
			}
			return value
		}
		if r.URL.Path == "/v1/runtime/spaces/permissions" {
			var input struct {
				ProjectID string `json:"project_id"`
				Spaces    []struct {
					SpaceID     string `json:"space_id"`
					Incarnation string `json:"incarnation"`
				} `json:"spaces"`
			}
			if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&input) != nil {
				http.Error(w, "invalid batch", 400)
				return
			}
			facts := []map[string]any{}
			for _, space := range input.Spaces {
				facts = append(facts, map[string]any{"space_id": space.SpaceID, "incarnation": space.Incarnation, "permissions": allowed(space.SpaceID)})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"realm": r.Header.Get("X-Lumo-Realm"), "project_id": input.ProjectID, "user_id": r.Header.Get("X-Lumo-User"), "spaces": facts})
			return
		}
		parts := strings.Split(r.URL.Path, "/")
		_ = json.NewEncoder(w).Encode(map[string]any{"realm": r.Header.Get("X-Lumo-Realm"), "space_id": parts[len(parts)-2], "user_id": r.Header.Get("X-Lumo-User"), "permissions": allowed(parts[len(parts)-2])})
	}))
	t.Cleanup(upstream.Close)
	s, err := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), CollaboratorURL: upstream.URL, ControlPlaneToken: "fixture-service"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	s.Register(mux)
	return mux, pool, permissions
}

func collaborationRequest(h http.Handler, method, path, user, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("X-Lumo-Realm", "r1")
	r.Header.Set("X-Lumo-User", user)
	r.Header.Set("X-Lumo-Roles", "manager")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestCollaborationLinksPersistAndReauthorize(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	body := `{"conversation_kind":"room","conversation_id":"room-1","role_id":"reviewer","task_id":"task-1","visibility":"project"}`
	for i := 0; i < 2; i++ {
		w := collaborationRequest(h, "POST", "/v1/collaboration/links", "u1", body)
		if w.Code != 200 && w.Code != 201 {
			t.Fatalf("save link: %d %s", w.Code, w.Body)
		}
	}
	check := func(user, path string, want int) {
		t.Helper()
		w := collaborationRequest(h, "GET", path, user, "")
		var out struct {
			Links []json.RawMessage `json:"links"`
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.Links) != want {
			t.Fatalf("links for %s: %d %s", user, w.Code, w.Body)
		}
	}
	check("u1", "/v1/collaboration/links?conversation_kind=room&conversation_id=room-1&role_id=reviewer", 1)
	check("u2", "/v1/collaboration/links", 0)
	check("u2", "/v1/collaboration/links?project_id=p1", 1)
	if _, err := pool.Exec(context.Background(), `DELETE FROM governance_task_collaborators WHERE subject_id='u2'`); err != nil {
		t.Fatal(err)
	}
	check("u2", "/v1/collaboration/links?project_id=p1", 0)
	if _, err := pool.Exec(context.Background(), `DELETE FROM project_members WHERE user_id='u1'`); err != nil {
		t.Fatal(err)
	}
	check("u1", "/v1/collaboration/links", 0)
}

func TestProjectMemoryCandidatePublishReadRevoke(t *testing.T) {
	h, pool, permissions := collaborationRecordsFixture(t)
	root := "/v1/projects/p1/memories"
	body := `{"task_id":"task-1","run_id":"run-1","artifact_id":"artifact-1","space_id":"space-1","title":"Verified fact","text":"Project fact from accepted evidence"}`
	created := collaborationRequest(h, "POST", root, "u1", body)
	var memory struct {
		ID           string `json:"id"`
		Revision     int    `json:"revision"`
		State        string `json:"state"`
		SourceSHA256 string `json:"source_sha256"`
		Author       string `json:"author"`
	}
	if created.Code != 201 || json.Unmarshal(created.Body.Bytes(), &memory) != nil || memory.ID == "" || memory.State != "candidate" || memory.Author != "worker" || memory.SourceSHA256 != strings.Repeat("a", 64) {
		t.Fatalf("candidate: %d %s", created.Code, created.Body)
	}
	check := func(want int) {
		t.Helper()
		w := collaborationRequest(h, "GET", root, "u2", "")
		var out struct {
			Memories []json.RawMessage `json:"memories"`
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.Memories) != want {
			t.Fatalf("memory query: %d %s", w.Code, w.Body)
		}
	}
	check(0)
	if _, err := pool.Exec(context.Background(), `UPDATE governance_delegation_tasks SET business_state='IN_REVIEW' WHERE id='task-1'`); err != nil {
		t.Fatal(err)
	}
	blocked := collaborationRequest(h, "POST", root+"/"+memory.ID+"/publish", "u1", `{"expected_revision":1}`)
	if blocked.Code != 409 {
		t.Fatalf("unaccepted task publication: %d %s", blocked.Code, blocked.Body)
	}
	if _, err := pool.Exec(context.Background(), `UPDATE governance_delegation_tasks SET business_state='DONE' WHERE id='task-1'`); err != nil {
		t.Fatal(err)
	}
	self := collaborationRequest(h, "POST", root+"/"+memory.ID+"/publish", "worker", `{"expected_revision":1}`)
	if self.Code != 403 {
		t.Fatalf("source author self-publication: %d %s", self.Code, self.Body)
	}
	permissions.Store([]string{"read", "edit"})
	denied := collaborationRequest(h, "POST", root+"/"+memory.ID+"/publish", "u1", `{"expected_revision":1}`)
	if denied.Code != 403 {
		t.Fatalf("publish without grant: %d %s", denied.Code, denied.Body)
	}
	permissions.Store([]string{"read", "edit", "publish"})
	published := collaborationRequest(h, "POST", root+"/"+memory.ID+"/publish", "u1", `{"expected_revision":1}`)
	if published.Code != 200 {
		t.Fatalf("publish: %d %s", published.Code, published.Body)
	}
	stale := collaborationRequest(h, "POST", root+"/"+memory.ID+"/publish", "u1", `{"expected_revision":1}`)
	if stale.Code != 409 {
		t.Fatalf("stale publish: %d %s", stale.Code, stale.Body)
	}
	permissions.Store([]string{"read"})
	check(1)
	permissions.Store([]string{})
	check(0)
	permissions.Store([]string{"read"})
	check(1)
	if _, err := pool.Exec(context.Background(), `UPDATE governance_task_artifacts SET revoked_at=now() WHERE id='artifact-1'`); err != nil {
		t.Fatal(err)
	}
	check(0)
	permissions.Store([]string{"read", "publish"})
	withdrawn := collaborationRequest(h, "POST", root+"/"+memory.ID+"/withdraw", "u1", `{"expected_revision":2,"reason":"source withdrawn"}`)
	if withdrawn.Code != 200 {
		t.Fatalf("withdraw invalidated source: %d %s", withdrawn.Code, withdrawn.Body)
	}
}

func TestCollaborationLinksPrivatePaginationAndScope(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	for _, id := range []string{"one", "two", "three"} {
		w := collaborationRequest(h, "POST", "/v1/collaboration/links", "u1", `{"conversation_kind":"session","conversation_id":"`+id+`","task_id":"task-1"}`)
		if w.Code != 201 {
			t.Fatalf("create: %d %s", w.Code, w.Body)
		}
	}
	page := func(path, user string) ([]string, string) {
		t.Helper()
		w := collaborationRequest(h, "GET", path, user, "")
		var out struct {
			Links []struct {
				ID string `json:"id"`
			} `json:"links"`
			Next string `json:"next_cursor"`
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("page: %d %s", w.Code, w.Body)
		}
		ids := []string{}
		for _, l := range out.Links {
			ids = append(ids, l.ID)
		}
		return ids, out.Next
	}
	first, cursor := page("/v1/collaboration/links?limit=2", "u1")
	if len(first) != 2 || cursor == "" {
		t.Fatalf("first page: %v %s", first, cursor)
	}
	second, next := page("/v1/collaboration/links?limit=2&cursor="+url.QueryEscape(cursor), "u1")
	if len(second) != 1 || next != "" || second[0] == first[0] || second[0] == first[1] {
		t.Fatalf("second page: %v %s", second, next)
	}
	if ids, _ := page("/v1/collaboration/links?project_id=p1", "u2"); len(ids) != 0 {
		t.Fatalf("private links shared: %v", ids)
	}
	for _, path := range []string{"/v1/collaboration/links?limit=0", "/v1/collaboration/links?cursor=" + url.QueryEscape(cursor) + "&project_id=p1"} {
		w := collaborationRequest(h, "GET", path, "u1", "")
		if w.Code != 400 {
			t.Fatalf("bad page accepted: %d %s", w.Code, w.Body)
		}
	}
	w := collaborationRequest(h, "GET", "/v1/collaboration/links?cursor="+url.QueryEscape(cursor), "u2", "")
	if w.Code != 400 {
		t.Fatalf("cross-user cursor: %d %s", w.Code, w.Body)
	}
	if _, err := pool.Exec(context.Background(), `DELETE FROM governance_user_roles WHERE user_id='u1'`); err != nil {
		t.Fatal(err)
	}
	w = collaborationRequest(h, "GET", "/v1/collaboration/links", "u1", "")
	if w.Code != 403 {
		t.Fatalf("stale role headers remain authorized: %d %s", w.Code, w.Body)
	}
}

func TestProjectMemorySupersessionExpiryAndLiveMembership(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	root := "/v1/projects/p1/memories"
	create := func(title, extra string) string {
		t.Helper()
		w := collaborationRequest(h, "POST", root, "u1", `{"task_id":"task-1","run_id":"run-1","space_id":"space-1","title":"`+title+`","text":"accepted fact"`+extra+`}`)
		var m struct {
			ID           string `json:"id"`
			SourceSHA256 string `json:"source_sha256"`
		}
		if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &m) != nil || len(m.SourceSHA256) != 64 {
			t.Fatalf("candidate: %d %s", w.Code, w.Body)
		}
		return m.ID
	}
	publish := func(id string) {
		t.Helper()
		w := collaborationRequest(h, "POST", root+"/"+id+"/publish", "u1", `{"expected_revision":1}`)
		if w.Code != 200 {
			t.Fatalf("publish: %d %s", w.Code, w.Body)
		}
	}
	first := create("original", "")
	publish(first)
	replacement := create("corrected", `,"supersedes_id":"`+first+`"`)
	publish(replacement)
	query := func(want int) {
		t.Helper()
		w := collaborationRequest(h, "GET", root+"?q=accepted", "u2", "")
		var out struct {
			Memories []struct {
				ID string `json:"id"`
			} `json:"memories"`
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil || len(out.Memories) != want {
			t.Fatalf("query: %d %s", w.Code, w.Body)
		}
		if want == 1 && out.Memories[0].ID != replacement {
			t.Fatalf("superseded memory visible: %s", w.Body)
		}
	}
	query(1)
	if _, err := pool.Exec(context.Background(), `DELETE FROM governance_task_collaborators WHERE subject_id='u2'`); err != nil {
		t.Fatal(err)
	}
	query(0)
	if _, err := pool.Exec(context.Background(), `INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by) VALUES('r1','task-1','user','u2','viewer','u1')`); err != nil {
		t.Fatal(err)
	}
	query(1)
	if _, err := pool.Exec(context.Background(), `UPDATE governance_project_memories SET expires_at=now()-interval '1 second' WHERE id=$1`, replacement); err != nil {
		t.Fatal(err)
	}
	query(0)
	if _, err := pool.Exec(context.Background(), `DELETE FROM project_members WHERE user_id='u2'`); err != nil {
		t.Fatal(err)
	}
	w := collaborationRequest(h, "GET", root, "u2", "")
	if w.Code != 403 {
		t.Fatalf("revoked project membership: %d %s", w.Code, w.Body)
	}
	wrong := collaborationRequest(h, "POST", root, "u1", `{"task_id":"task-1","run_id":"run-1","space_id":"space-other","title":"bad","text":"bad"}`)
	if wrong.Code != 403 {
		t.Fatalf("cross-project Space accepted: %d %s", wrong.Code, wrong.Body)
	}
}

func TestProjectMemorySupersessionReauthorizesPriorTask(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	ctx := context.Background()
	_, err := pool.Exec(ctx, `
UPDATE governance_task_collaborators SET actions=ARRAY['publish'],reason='审核并纠正已有结论' WHERE task_id='task-1' AND subject_id='u2';
INSERT INTO governance_delegation_tasks(id,realm,title,intent,project_id,requester_user_id,assignee_user_id,state,business_state)
VALUES('task-2','r1','New evidence','Correct facts','p1','u2','worker','COMPLETED','DONE');
INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state,session_ref,assigned_node_id)
VALUES('run-2','r1','task-2',1,'user:worker','COMPLETED','session-2','node-1');
INSERT INTO governance_task_results(run_id,realm,task_id,payload)
VALUES('run-2','r1','task-2','{"task_id":"task-2","run_id":"run-2","state":"COMPLETED","session_ref":"session-2","summary":"Correction"}');`)
	if err != nil {
		t.Fatal(err)
	}
	root := "/v1/projects/p1/memories"
	create := func(user, task, run, prior string, want int) string {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"task_id": task, "run_id": run, "space_id": "space-1", "title": "Fact", "text": "Evidence summary", "supersedes_id": prior})
		w := collaborationRequest(h, "POST", root, user, string(body))
		var out struct {
			ID string `json:"id"`
		}
		if w.Code != want || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("create as %s: %d %s", user, w.Code, w.Body)
		}
		return out.ID
	}
	publish := func(user, id string, want int) {
		t.Helper()
		w := collaborationRequest(h, "POST", root+"/"+id+"/publish", user, `{"expected_revision":1}`)
		if w.Code != want {
			t.Fatalf("publish as %s: %d %s", user, w.Code, w.Body)
		}
	}
	prior := create("u1", "task-1", "run-1", "", 201)
	publish("u1", prior, 200)
	replacement := create("u2", "task-2", "run-2", prior, 201)
	if _, err = pool.Exec(ctx, `DELETE FROM governance_task_collaborators WHERE task_id='task-1' AND subject_id='u2'`); err != nil {
		t.Fatal(err)
	}
	create("u2", "task-2", "run-2", prior, 403)
	publish("u2", replacement, 403)
	var state string
	if err = pool.QueryRow(ctx, `SELECT state FROM governance_project_memories WHERE id=$1`, prior).Scan(&state); err != nil || state != "published" {
		t.Fatalf("prior memory was retired without source task access: %q %v", state, err)
	}
	if _, err = pool.Exec(ctx, `INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by,actions,reason) VALUES('r1','task-1','user','u2','viewer','u1',ARRAY['publish'],'恢复纠正结论授权')`); err != nil {
		t.Fatal(err)
	}
	publish("u2", replacement, 200)
	var audited bool
	if err = pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_task_audit WHERE task_id='task-1' AND event='memory_superseded' AND actor='u2' AND detail->>'replacement_id'=$1)`, replacement).Scan(&audited); err != nil || !audited {
		t.Fatalf("prior task supersession audit missing: %v %v", audited, err)
	}
}

func TestProjectMemoryCandidateRequestIdempotency(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	root := "/v1/projects/p1/memories"
	body := `{"task_id":"task-1","run_id":"run-1","space_id":"space-1","title":"Fact","text":"Evidence summary","request_key":"retry-one"}`
	post := func(payload string, want int) string {
		t.Helper()
		w := collaborationRequest(h, "POST", root, "u1", payload)
		var out struct {
			ID string `json:"id"`
		}
		if w.Code != want || json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("candidate request: %d %s", w.Code, w.Body)
		}
		return out.ID
	}
	first := post(body, 201)
	if second := post(body, 201); second != first {
		t.Fatalf("retry created another candidate: %s != %s", first, second)
	}
	post(strings.Replace(body, "Evidence summary", "Changed summary", 1), 409)
	post(strings.Replace(body, "retry-one", "retry-two", 1), 201)
	responses := make(chan *httptest.ResponseRecorder, 6)
	for range 6 {
		go func() {
			responses <- collaborationRequest(h, "POST", root, "u1", strings.Replace(body, "retry-one", "concurrent-retry", 1))
		}()
	}
	var concurrentID string
	for range 6 {
		w := <-responses
		var out struct {
			ID string `json:"id"`
		}
		if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &out) != nil || out.ID == "" {
			t.Fatalf("concurrent retry: %d %s", w.Code, w.Body)
		}
		if concurrentID != "" && concurrentID != out.ID {
			t.Fatalf("concurrent retry created multiple candidates: %s != %s", concurrentID, out.ID)
		}
		concurrentID = out.ID
	}
	var count int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM governance_project_memories`).Scan(&count); err != nil || count != 3 {
		t.Fatalf("candidate count %d: %v", count, err)
	}
	if _, err := pool.Exec(context.Background(), `DELETE FROM project_members WHERE user_id='u1'`); err != nil {
		t.Fatal(err)
	}
	post(body, 403)
}
