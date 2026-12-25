package store

import (
	"context"
	"testing"
)

func TestDelegationPagesInheritDepartmentManagerVisibility(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	seedResultTask(t, s, "parent", "")
	seedResultTask(t, s, "child", "parent")
	seedResultTask(t, s, "grandchild", "child")
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name)
VALUES('realm','lead','Lead'),('realm','other','Other');
INSERT INTO governance_roles(realm,id,name,status)VALUES('realm','dept_manager','Department manager','active');
INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by)VALUES('realm','lead','dept_manager','manager');
INSERT INTO governance_departments(realm,id,name,manager_user_id,path,level)VALUES('realm','managed','Managed','lead','/managed/',0);
UPDATE governance_users SET primary_dept_id='managed' WHERE realm='realm' AND id='employee';
UPDATE governance_delegation_tasks SET requester_user_id='other',assignee_user_id='other',assignee_worker_id='user:other' WHERE realm='realm' AND id IN ('child','grandchild');
INSERT INTO governance_delegation_tasks(id,realm,title,intent,requester_user_id,assignee_user_id,state,intent_contract)VALUES
('unrelated','realm','Unrelated','Work','other','other','QUEUED',NULL),
('foreign-root','foreign','Foreign','Work','manager','employee','QUEUED',NULL),
('foreign-edge','realm','Foreign edge','Work','other','other','QUEUED','{"parent_task_id":"foreign-root"}')`); err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	cursor := ""
	for {
		rows, next, err := s.ListDelegationTasksPage(ctx, "realm", "lead", false, true, cursor, 1)
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range rows {
			if seen[row.ID] {
				t.Fatalf("duplicate department page: %s", row.ID)
			}
			seen[row.ID] = true
			access, err := s.TaskAccess(ctx, "realm", row.ID, "lead")
			if err != nil || access != "viewer" {
				t.Fatalf("list/detail differ for %s: %q %v", row.ID, access, err)
			}
		}
		if next == "" {
			break
		}
		cursor = next
	}
	for _, id := range []string{"parent", "child", "grandchild"} {
		if !seen[id] {
			t.Fatalf("inherited department task absent: %s, seen=%v", id, seen)
		}
	}
	if len(seen) != 3 {
		t.Fatalf("unrelated/cross-realm task leaked: %v", seen)
	}
	for _, id := range []string{"child", "grandchild"} {
		sources, err := s.TaskAuthoritySources(ctx, "realm", id, "lead")
		if err != nil || len(sources) != 1 || !sources[0].Inherited || sources[0].TaskID != "parent" || sources[0].Source != "department-manager" || len(sources[0].Actions) != 0 {
			t.Fatalf("invalid inherited manager source for %s: %+v %v", id, sources, err)
		}
	}
	legacy, err := s.ListDelegationTasks(ctx, "realm", "lead", false, true)
	if err != nil || len(legacy) != 3 {
		t.Fatalf("legacy list differs: %d %v", len(legacy), err)
	}
	rows, _, err := s.ListDelegationTasksPage(ctx, "realm", "lead", false, false, "", 100)
	if err != nil || len(rows) != 0 {
		t.Fatalf("department scope false granted access: %d %v", len(rows), err)
	}
	for _, mutation := range []struct{ name, revoke, restore string }{
		{"expired role", `UPDATE governance_user_roles SET expires_at=clock_timestamp()-interval '1 second' WHERE realm='realm' AND user_id='lead'`, `UPDATE governance_user_roles SET expires_at=NULL WHERE realm='realm' AND user_id='lead'`},
		{"disabled role", `UPDATE governance_roles SET status='disabled' WHERE realm='realm' AND id='dept_manager'`, `UPDATE governance_roles SET status='active' WHERE realm='realm' AND id='dept_manager'`},
		{"disabled manager", `UPDATE governance_users SET status='disabled' WHERE realm='realm' AND id='lead'`, `UPDATE governance_users SET status='active' WHERE realm='realm' AND id='lead'`},
		{"participant department moved", `UPDATE governance_users SET primary_dept_id='' WHERE realm='realm' AND id='employee'`, `UPDATE governance_users SET primary_dept_id='managed' WHERE realm='realm' AND id='employee'`},
	} {
		t.Run(mutation.name, func(t *testing.T) {
			if _, err := s.pool.Exec(ctx, mutation.revoke); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if _, err := s.pool.Exec(ctx, mutation.restore); err != nil {
					t.Error(err)
				}
			}()
			rows, _, err := s.ListDelegationTasksPage(ctx, "realm", "lead", false, true, "", 100)
			if err != nil || len(rows) != 0 {
				t.Fatalf("revoked manager retained list: %d %v", len(rows), err)
			}
			access, err := s.TaskAccess(ctx, "realm", "grandchild", "lead")
			if err != nil || access != "" {
				t.Fatalf("revoked manager retained detail: %q %v", access, err)
			}
		})
	}
}
