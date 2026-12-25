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

func TestQuestionHTTPIdentityAndHandoff(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	ctx := context.Background()
	_, _, err := st.CreateDelegatedTaskWithRun(ctx, domain.DelegatedTask{
		ID: "clarify", Realm: "r1", Title: "Test scope", Intent: "Review", RequesterUserID: "u1", AssigneeUserID: "worker", AssigneeWorkerID: "user:worker",
		State: domain.DelegationRunning, BusinessState: domain.BusinessExecuting,
	}, domain.TaskRun{ID: "human-run", WorkerID: "user:worker", State: domain.DelegationRunning})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, `INSERT INTO governance_roles(realm,id,name,status) VALUES ('r1','operator','Operator','active');
        INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES ('r1','u1','operator','u1'),('r1','u2','operator','u1'),('r1','worker','operator','u1');`); err != nil {
		t.Fatal(err)
	}
	const taskPath = "/v1/tasks/clarify/questions"
	const inboxPath = "/v1/workforce/questions"
	call := func(actor, path, body string, code int) string {
		t.Helper()
		method := http.MethodGet
		if body != "" {
			method = http.MethodPost
		}
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("X-Lumo-Realm", "r1")
		req.Header.Set("X-Lumo-User", actor)
		req.Header.Set("X-Lumo-Roles", "operator")
		w := httptest.NewRecorder()
		receiptHTTPHandler(t, store.New(pool)).ServeHTTP(w, req)
		if w.Code != code || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s %s got %d %s", method, path, actor, w.Code, w.Body)
		}
		return w.Body.String()
	}
	var page domain.QuestionPage
	if json.Unmarshal([]byte(call("worker", taskPath, "", 200)), &page) != nil || !page.CanAsk || page.Attempt != 1 || page.Requester != "u1" {
		t.Fatal(page)
	}
	ask := `{"realm":"r1","user":"worker","operation_id":"5c490d62-36b1-4416-84b3-5129000cee0f","action":"ask","expected_revision":0,"run_id":"human-run","attempt":1,"text":"What width?"}`
	call("worker", taskPath, ask+"{}", 400)
	call("worker", taskPath, strings.Replace(ask, "ask", "approve", 1), 400)
	call("u1", taskPath, ask, 409)
	call("u2", taskPath, "", 403)
	var receipt domain.QuestionReceipt
	if json.Unmarshal([]byte(call("worker", taskPath, ask, 200)), &receipt) != nil || receipt.Revision != 1 {
		t.Fatal(receipt)
	}
	if got := call("u2", inboxPath, "", 200); strings.Contains(got, "What width?") {
		t.Fatal("cross-user question", got)
	}
	if got := call("u1", inboxPath, "", 200); !strings.Contains(got, "What width?") || !strings.Contains(got, `"answer"`) {
		t.Fatal(got)
	}
	answer := `{"realm":"r1","user":"u1","operation_id":"e7ac3353-e312-4712-bf47-8ce17e5f74ac","action":"answer","expected_revision":1,"run_id":"human-run","attempt":1,"id":"` + receipt.ID + `","text":"390 CSS pixels"}`
	if call("u1", taskPath, answer, 200) != call("u1", taskPath, answer, 200) {
		t.Fatal("replay returned different receipt")
	}
	call("u1", taskPath, strings.Replace(answer, "390", "412", 1), 409)
	if got := call("worker", inboxPath, "", 200); !strings.Contains(got, `"actions":["claim"]`) || !strings.Contains(got, "390 CSS pixels") {
		t.Fatal(got)
	}
	if _, err = pool.Exec(ctx, `DELETE FROM governance_user_roles WHERE user_id='u1'`); err != nil {
		t.Fatal(err)
	}
	call("u1", taskPath, answer, 403)
	call("u1", inboxPath, "", 403)
}
