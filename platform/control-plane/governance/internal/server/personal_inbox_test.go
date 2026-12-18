package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func TestPersonalInboxPersistsReadsAndRechecksCurrentVisibility(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx := context.Background()
	for _, id := range []string{"shared", "private"} {
		_, _, err := st.CreateDelegatedTaskWithRun(ctx, domain.DelegatedTask{ID: id, Realm: "r1", Title: id, Intent: id, RequesterUserID: "u1", AssigneeUserID: "worker", AssigneeWorkerID: "user:worker", State: domain.DelegationRunning, BusinessState: domain.BusinessExecuting}, domain.TaskRun{ID: id + "-run", WorkerID: "user:worker", State: domain.DelegationRunning})
		if err != nil {
			t.Fatal(err)
		}
	}
	if _, err := pool.Exec(ctx, `INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by) VALUES('r1','shared','user','u2','viewer','u1'); UPDATE governance_delegation_tasks SET state='BLOCKED' WHERE id='shared'`); err != nil {
		t.Fatal(err)
	}
	call := func(method, path, user, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("X-Lumo-Realm", "r1")
		r.Header.Set("X-Lumo-User", user)
		r.Header.Set("X-Lumo-Roles", "manager")
		w := httptest.NewRecorder()
		// A fresh store/handler models another process or device using the same DB.
		receiptHTTPHandler(t, store.New(pool)).ServeHTTP(w, r)
		return w
	}
	var page struct {
		Items []struct {
			ID, Revision, Category string
			Read                   bool
		}
		Total, Unread int
		NextCursor    string `json:"next_cursor"`
	}
	list := func(user, query string) {
		t.Helper()
		w := call("GET", "/v1/workforce/inbox"+query, user, "")
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil {
			t.Fatalf("list: %d %s", w.Code, w.Body)
		}
	}
	list("u2", "")
	if len(page.Items) != 1 || page.Items[0].ID != "shared" || page.Items[0].Category != "help" || page.Total != 1 || page.Unread != 1 {
		t.Fatalf("visibility: %+v", page)
	}
	revision := page.Items[0].Revision
	body, _ := json.Marshal(map[string]string{"revision": revision})
	for i := 0; i < 2; i++ {
		if w := call("PUT", "/v1/workforce/inbox/shared/read", "u2", string(body)); w.Code != 200 {
			t.Fatalf("read: %d %s", w.Code, w.Body)
		}
	}
	// Upgrade the original one-marker-per-task schema without losing its read.
	if _, err := pool.Exec(ctx, `ALTER TABLE governance_inbox_reads DROP CONSTRAINT governance_inbox_reads_pkey;
ALTER TABLE governance_inbox_reads ADD PRIMARY KEY(realm,user_id,task_id)`); err != nil {
		t.Fatal(err)
	}
	if err := st.Init(ctx); err != nil {
		t.Fatal(err)
	}
	list("u2", "")
	if !page.Items[0].Read || page.Unread != 0 {
		t.Fatalf("read not persisted: %+v", page)
	}
	list("worker", "?category=assigned&limit=1")
	if page.Total != 2 || page.Unread != 2 || page.NextCursor == "" {
		t.Fatalf("reads crossed identity or missing page: %+v", page)
	}
	list("worker", "?summary=1")
	if page.Total != 2 || page.Unread != 2 || len(page.Items) != 0 || page.NextCursor != "" {
		t.Fatalf("expected totals only: %+v", page)
	}
	if w := call("GET", "/v1/workforce/inbox?summary=1&cursor=invalid", "worker", ""); w.Code != http.StatusBadRequest {
		t.Fatalf("unexpected filter accepted for totals: %d", w.Code)
	}
	if _, err := pool.Exec(ctx, `UPDATE governance_delegation_tasks SET title='updated',updated_at=clock_timestamp() WHERE id='shared'`); err != nil {
		t.Fatal(err)
	}
	list("u2", "")
	if page.Items[0].Read || page.Items[0].Revision == revision {
		t.Fatalf("changed revision stayed read: %+v", page)
	}
	if w := call("PUT", "/v1/workforce/inbox/shared/read", "u2", string(body)); w.Code != http.StatusConflict {
		t.Fatalf("stale read: %d %s", w.Code, w.Body)
	}
	if _, err := pool.Exec(ctx, `DELETE FROM governance_task_collaborators WHERE task_id='shared'`); err != nil {
		t.Fatal(err)
	}
	list("u2", "")
	if len(page.Items) != 0 || page.Total != 0 {
		t.Fatalf("revocation retained task: %+v", page)
	}
	if w := call("PUT", "/v1/workforce/inbox/shared/read", "u2", string(body)); w.Code != http.StatusNotFound {
		t.Fatalf("revoked mark: %d %s", w.Code, w.Body)
	}
	for _, query := range []string{"?category=bad", "?limit=201", "?limit=1&limit=2", "?user_id=worker", "?cursor=invalid"} {
		if w := call("GET", "/v1/workforce/inbox"+query, "u2", ""); w.Code != 400 {
			t.Fatalf("invalid query %s: %d %s", query, w.Code, w.Body)
		}
	}
}

func TestPersonalInboxLateOldReadDoesNotUndoNewRead(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx := context.Background()
	_, _, err := st.CreateDelegatedTaskWithRun(ctx, domain.DelegatedTask{ID: "late", Realm: "r1", Title: "old", Intent: "old", RequesterUserID: "u1", AssigneeUserID: "worker", AssigneeWorkerID: "user:worker", State: domain.DelegationRunning, BusinessState: domain.BusinessExecuting}, domain.TaskRun{ID: "late-run", WorkerID: "user:worker", State: domain.DelegationRunning})
	if err != nil {
		t.Fatal(err)
	}
	normal := receiptHTTPHandler(t, st)
	call := func(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("X-Lumo-Realm", "r1")
		r.Header.Set("X-Lumo-User", "worker")
		r.Header.Set("X-Lumo-Roles", "manager")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	readPage := func() store.InboxEntry {
		w := call(normal, "GET", "/v1/workforce/inbox", "")
		var page struct{ Items []store.InboxEntry }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil || len(page.Items) != 1 {
			t.Fatalf("page: %d %s", w.Code, w.Body)
		}
		return page.Items[0]
	}
	old := readPage()
	oldBody, _ := json.Marshal(map[string]string{"revision": old.Revision})
	paused, release := make(chan struct{}), make(chan struct{})
	policy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(paused)
		<-release
		_, _ = w.Write([]byte(`{"result":true}`))
	}))
	defer policy.Close()
	server, err := New(st, Config{PermissionPolicyURL: policy.URL + "/v1/data/lumo/governance/allow", DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster()}, nil)
	if err != nil {
		t.Fatal(err)
	}
	blocked := http.NewServeMux()
	server.Register(blocked)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- call(blocked, "PUT", "/v1/workforce/inbox/late/read", string(oldBody)) }()
	<-paused
	if _, err = pool.Exec(ctx, `UPDATE governance_delegation_tasks SET title='new',updated_at=clock_timestamp() WHERE id='late'`); err != nil {
		close(release)
		t.Fatal(err)
	}
	newer := readPage()
	newBody, _ := json.Marshal(map[string]string{"revision": newer.Revision})
	if newer.Revision == old.Revision {
		close(release)
		t.Fatal("revision did not change")
	}
	w := call(normal, "PUT", "/v1/workforce/inbox/late/read", string(newBody))
	if w.Code != 200 {
		close(release)
		t.Fatalf("new read: %d %s", w.Code, w.Body)
	}
	if !readPage().Read {
		close(release)
		t.Fatal("new read not persisted")
	}
	close(release)
	w = <-done
	if w.Code != 200 && w.Code != 409 {
		t.Fatalf("old read: %d %s", w.Code, w.Body)
	}
	if !readPage().Read {
		t.Fatal("late old revision read overwrote newer acknowledged read")
	}
}
