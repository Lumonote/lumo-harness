package server

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestTaskCollaboratorsRevisionPreventsLostUpdates(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	const path = "/v1/tasks/task-1/collaborators"
	read := func() domain.TaskCollaboratorSet {
		t.Helper()
		w := collaborationRequest(h, "GET", path, "u1", "")
		if w.Code != http.StatusOK {
			t.Fatalf("get: %d %s", w.Code, w.Body.String())
		}
		var set domain.TaskCollaboratorSet
		if err := json.Unmarshal(w.Body.Bytes(), &set); err != nil {
			t.Fatal(err)
		}
		return set
	}
	initial := read()
	if initial.Revision != 0 || len(initial.Collaborators) != 1 {
		t.Fatalf("initial snapshot: %+v", initial)
	}
	for _, body := range []string{`{"collaborators":[]}`, `{"collaborators":[],"expected_revision":-1}`} {
		w := collaborationRequest(h, "PUT", path, "u1", body)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("missing/invalid revision: %d %s", w.Code, w.Body.String())
		}
	}
	// Two editors loaded revision 0. Only one may commit its replacement.
	var wg sync.WaitGroup
	ready := make(chan struct{})
	codes := make(chan int, 2)
	for _, body := range []string{`{"collaborators":[],"expected_revision":0}`, `{"collaborators":[{"subject_type":"user","subject_id":"u2","access":"contributor"}],"expected_revision":0}`} {
		wg.Add(1)
		go func(body string) {
			defer wg.Done()
			<-ready
			codes <- collaborationRequest(h, "PUT", path, "u1", body).Code
		}(body)
	}
	close(ready)
	wg.Wait()
	close(codes)
	counts := map[int]int{}
	for code := range codes {
		counts[code]++
	}
	if counts[http.StatusOK] != 1 || counts[http.StatusConflict] != 1 {
		t.Fatalf("concurrent response codes: %v", counts)
	}
	current := read()
	if current.Revision != 1 {
		t.Fatalf("revision after concurrent writes: %d", current.Revision)
	}
	// Revoke at the current version, then replay a stale edit that would resurrect access.
	w := collaborationRequest(h, "PUT", path, "u1", `{"collaborators":[],"expected_revision":1}`)
	if w.Code != http.StatusOK {
		t.Fatalf("revoke: %d %s", w.Code, w.Body.String())
	}
	w = collaborationRequest(h, "PUT", path, "u1", `{"collaborators":[{"subject_type":"user","subject_id":"u2","access":"contributor"}],"expected_revision":1}`)
	if w.Code != http.StatusConflict {
		t.Fatalf("stale restore: %d %s", w.Code, w.Body.String())
	}
	final := read()
	if final.Revision != 2 || len(final.Collaborators) != 0 {
		t.Fatalf("stale write changed grants: %+v", final)
	}
	var audits int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM governance_task_audit WHERE task_id='task-1' AND event='collaborators_replaced'`).Scan(&audits); err != nil {
		t.Fatal(err)
	}
	if audits != 2 {
		t.Fatalf("rejected writes must not create audit records: %d", audits)
	}
	w = collaborationRequest(h, "GET", path, "u2", "")
	if w.Code != http.StatusForbidden && w.Code != http.StatusNotFound {
		t.Fatalf("revoked user retains access: %d %s", w.Code, w.Body.String())
	}
}
