package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func TestProjectPlanDeliveryProjection(t *testing.T) {
	ctx := context.Background()
	st, pool := receiptHTTPStore(t)
	exec := func(sql string) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql); err != nil {
			t.Fatal(err)
		}
	}
	exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT);
 CREATE TABLE project_members(project_id TEXT,user_id TEXT,role TEXT,PRIMARY KEY(project_id,user_id));
 INSERT INTO projects VALUES('p1','r1','active');
 INSERT INTO project_members VALUES('p1','u1','owner'),('p1','u2','viewer'),('p1','worker','editor');
 INSERT INTO governance_roles(realm,id,name,status) VALUES('r1','manager','Manager','active');
 INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES('r1','u1','manager','fixture'),('r1','u2','manager','fixture');`)
	s, err := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), SchedulerURL: "http://scheduler.invalid"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := http.NewServeMux()
	s.Register(h)
	path := "/v1/projects/p1/plans"
	body := `{"action":"create","expected_realm":"r1","expected_user":"u1","source":"demo","spec":{"title":"Release","parallel":1,"reminder_hours":12,"nodes":[{"id":"A","title":"Report","instruction":"report","worker":"user:worker","criteria":["OK"],"policy":"accepted"}]}}`
	w := collaborationRequest(h, "POST", path, "u1", body)
	var created struct{ ID string }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &created) != nil || created.ID == "" {
		t.Fatal(w.Code, w.Body)
	}
	if w = collaborationRequest(h, "POST", path, "u1", `{"action":"start","expected_realm":"r1","expected_user":"u1","id":"`+created.ID+`","expected":1}`); w.Code != 200 {
		t.Fatal(w.Code, w.Body)
	}
	plans, err := st.PendingPlans(ctx)
	if err != nil || len(plans) != 1 {
		t.Fatal(err, len(plans))
	}
	s.advancePlans(ctx, plans)
	url := path + "?delivery=1&id=" + created.ID
	read := func(user string) []store.PlanDelivery {
		t.Helper()
		w := collaborationRequest(h, "GET", url, user, "")
		var response struct{ Items []store.PlanDelivery }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &response) != nil || response.Items == nil || strings.Contains(w.Body.String(), "hidden-") {
			t.Fatal(w.Code, w.Body)
		}
		return response.Items
	}
	if w = collaborationRequest(h, "GET", url+"&events=1", "u1", ""); w.Code != 400 {
		t.Fatal(w.Code, w.Body)
	}
	if got := read("u1"); len(got) != 1 || got[0].Run == "" || got[0].Gate != "" || got[0].Costs == nil || got[0].Costs.Available {
		t.Fatal(got, collaborationRequest(h, "GET", path+"?id="+created.ID, "u1", "").Body)
	}
	exec(`CREATE TABLE usage_ledger(realm text, project_id text, session_ref text, cost_usd numeric);
 UPDATE governance_task_runs SET session_ref='original';
 INSERT INTO usage_ledger VALUES('r1','p1','original',0.3),('r1','p1','original',0.2),('r1','foreign','original',77),('r2','p1','original',90);`)
	checkCosts := func() domain.PlanBinding {
		t.Helper()
		ps, _, _, err := st.ProjectPlans(ctx, "r1", "p1", "u1", created.ID, "", 0, true)
		if err != nil || len(ps) != 1 {
			t.Fatal(err, ps)
		}
		return ps[0].Bindings["A"]
	}
	if b := checkCosts(); b.Cost == nil || *b.Cost != 0.5 || b.RunCost == nil || *b.RunCost != 0.5 || b.RetryCost != nil || b.FailedCost != nil {
		t.Fatalf("first run costs %+v", b)
	}
	if got := read("u1"); len(got) != 1 || got[0].Costs == nil || !got[0].Costs.Available || got[0].Costs.USD == nil ||
		*got[0].Costs.USD != 0.5 || len(got[0].Costs.Runs) != 1 || got[0].Costs.Runs[0].Run != got[0].Run ||
		got[0].Costs.Runs[0].Source != "session" || got[0].Costs.Runs[0].Tokens != nil {
		t.Fatalf("delivery costs %+v", got)
	}
	exec(`UPDATE governance_delegation_tasks SET business_state='DONE',state='COMPLETED';
 UPDATE governance_task_runs SET state='COMPLETED';
 INSERT INTO governance_task_artifacts(id,realm,task_id,run_id,name,sha256,content_type,storage_key,created_by,status)
 SELECT 'attached',realm,task_id,id,'report.pdf',repeat('d',64),'application/pdf','hidden-path','worker','ready' FROM governance_task_runs;
 INSERT INTO governance_task_results(run_id,realm,task_id,payload)
 SELECT id,realm,task_id,jsonb_build_object('state','COMPLETED','run_id',id,'task_id',task_id,'summary','hidden-result') FROM governance_task_runs;
 INSERT INTO governance_run_output_manifests(run_id,realm,task_id,digest,manifest)
 SELECT id,realm,task_id,repeat('e',64),jsonb_build_object('task_id',task_id,'run_id',id,'entries','[]'::jsonb,'scope','platform-closed-repository-v1','repository',jsonb_build_object('repository','a/b','base_commit',repeat('c',40))) FROM governance_task_runs;
 INSERT INTO governance_run_file_blobs(realm,run_id,entry_id,name,media_type,bytes,sha256,body)
 SELECT realm,id,'key','change.json','application/json',octet_length(raw),encode(sha256(raw),'hex'),raw FROM governance_task_runs,
 (SELECT convert_to(jsonb_build_object('path','src/file.ts','after_sha256',repeat('d',64),'after','hidden-after')::text,'UTF8') raw) body;
 UPDATE governance_run_output_manifests m SET manifest=manifest||jsonb_build_object('files',jsonb_build_array(jsonb_build_object('name',f.name,'id',f.entry_id,'sha256',f.sha256)))
 FROM governance_run_file_blobs f WHERE f.run_id=m.run_id;
 INSERT INTO governance_task_audit(id,realm,task_id,event,actor,detail)
 SELECT 'complete',realm,task_id,'complete','approver',jsonb_build_object('independent_review',jsonb_build_object('verified',true,'producer_run_id',id,'manifest_digest',repeat('e',64),'review_run_id','review'),'integration_verdict','pass','note','hidden-review')
 FROM governance_task_runs;`)
	if got := read("u1"); len(got) != 1 || got[0].Gate != "pass" || got[0].Actor != "approver" || got[0].ReviewRun != "review" || len(got[0].Files) != 2 || got[0].Files[0].Name != "src/file.ts" || got[0].Files[1].Name != "report.pdf" ||
		got[0].Verification == nil || got[0].Verification.State != "unverified" || got[0].Verification.Combination != "unsupported" {
		t.Fatal(got)
	}
	if got := read("u2"); len(got) != 0 {
		t.Fatal(got)
	}
	for _, user := range []string{"u1", "u2"} {
		w = collaborationRequest(h, "GET", path+"?delivery=page&offset=0", user, "")
		var page struct {
			Plans []struct {
				Titles  map[string]string
				Items   []store.PlanDelivery
				Limited bool
			}
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil || len(page.Plans) != 1 ||
			strings.Contains(w.Body.String(), "hidden-") {
			t.Fatal(w.Code, w.Body)
		}
		visible := page.Plans[0]
		if user == "u1" && (len(visible.Items) != 1 || visible.Items[0].Costs != nil || visible.Titles["A"] != "Report" || visible.Limited) ||
			user == "u2" && (len(visible.Items) != 0 || len(visible.Titles) != 0 || !visible.Limited) {
			t.Fatal(w.Body)
		}
	}
	exec(`UPDATE governance_task_artifacts SET revoked_at=now();
 UPDATE governance_task_audit SET detail=jsonb_set(detail,'{independent_review,producer_run_id}','"other"') WHERE event='complete';`)
	if got := read("u1"); len(got) != 1 || got[0].Gate != "" || len(got[0].Files) != 1 {
		t.Fatal(got)
	}
	exec(`INSERT INTO governance_task_runs(id,realm,task_id,attempt,worker_id,state,session_ref)
 SELECT 'failed-retry',realm,task_id,2,worker_id,'FAILED','another' FROM governance_task_runs;
 INSERT INTO usage_ledger VALUES('r1','p1','another',0.75);`)
	if b := checkCosts(); b.Cost == nil || *b.Cost != 1.25 || b.RetryCost == nil || *b.RetryCost != 0.75 || b.FailedCost == nil || *b.FailedCost != 0.75 {
		t.Fatalf("retry costs %+v", b)
	}
	exec(`UPDATE governance_task_runs SET session_ref='original' WHERE id='failed-retry'`)
	if b := checkCosts(); b.Cost == nil || *b.Cost != 0.5 || b.RunCost != nil || b.RetryCost != nil || b.FailedCost != nil {
		t.Fatalf("ambiguous session %+v", b)
	}
	exec(`DELETE FROM project_members WHERE user_id='u1'`)
	if w = collaborationRequest(h, "GET", url, "u1", ""); w.Code != 403 {
		t.Fatal(w.Code, w.Body)
	}
}
