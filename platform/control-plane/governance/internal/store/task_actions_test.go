package store

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestTaskTransitionRechecksCurrentAuthority(t *testing.T) {
	for _, mutation := range []string{
		`DELETE FROM governance_user_roles WHERE user_id='manager'`,
		`DELETE FROM project_members WHERE user_id='manager'`,
		`UPDATE projects SET status='archived'`,
	} {
		t.Run(mutation, func(t *testing.T) {
			s := progressTestStore(t)
			ctx := context.Background()
			seedResultTask(t, s, "task", "")
			if _, err := s.RecordTaskResult(ctx, "realm", resultFor("task"), "runtime"); err != nil {
				t.Fatal(err)
			}
			if _, err := s.pool.Exec(ctx, `CREATE TABLE projects(id TEXT PRIMARY KEY,realm TEXT,status TEXT); CREATE TABLE project_members(project_id TEXT,user_id TEXT);
INSERT INTO projects VALUES('p','realm','active'); INSERT INTO project_members VALUES('p','manager');
UPDATE governance_delegation_tasks SET project_id='p' WHERE id='task';`+mutation); err != nil {
				t.Fatal(err)
			}
			if _, err := s.TransitionBusinessTask(ctx, "realm", "task", "submit_review", "manager", passingGate()); !errors.Is(err, ErrForbidden) {
				t.Fatalf("revoked authority changed task: %v", err)
			}
		})
	}
}

func TestTemporaryCollaboratorExpiresWhileWaitingForTaskLock(t *testing.T) {
	s := progressTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	seedResultTask(t, s, "parent", "")
	seedResultTask(t, s, "child", "parent")
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name)VALUES('realm','temporary','Temporary');
INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by)VALUES('realm','temporary','progress-writer','manager');
INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by,expires_at,reason)
VALUES('realm','parent','user','temporary','contributor','manager',clock_timestamp()+interval '750 milliseconds','等锁时到期')`); err != nil {
		t.Fatal(err)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	var blocker int32
	if err = tx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&blocker); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `SELECT id FROM governance_delegation_tasks WHERE id='child' FOR UPDATE`); err != nil {
		t.Fatal(err)
	}
	result := make(chan error, 1)
	go func() {
		_, err := s.RecordTaskProgress(ctx, "realm", "child", progressUpdate("child"), "temporary")
		result <- err
	}()
	for {
		var waiting, expired bool
		if err = s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))),
(SELECT expires_at<=clock_timestamp() FROM governance_task_collaborators WHERE task_id='parent' AND subject_id='temporary')`, blocker).Scan(&waiting, &expired); err != nil {
			t.Fatal(err)
		}
		if waiting && expired {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("write never reached lock before timeout")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err = <-result; !errors.Is(err, ErrForbidden) {
		t.Fatalf("expired grant wrote after waiting: %v", err)
	}
	view, err := s.TaskProgress(ctx, "realm", "child")
	if err != nil || view.Revision != 0 {
		t.Fatalf("rejected write persisted: %+v %v", view, err)
	}
}

func TestTaskAuthoritySourcesCurrentManagerAdminAndScope(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	seedResultTask(t, s, "parent", "")
	seedResultTask(t, s, "child", "parent")
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name)VALUES('realm','dept-lead','Lead'),('realm','admin-user','Admin'),('realm','outsider','Outsider');
INSERT INTO governance_roles(realm,id,name,status)VALUES('realm','dept_manager','Department manager','active'),('realm','realm_admin','Realm admin','active');
INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by)VALUES('realm','dept-lead','dept_manager','manager'),('realm','admin-user','realm_admin','manager');
INSERT INTO governance_departments(realm,id,name,manager_user_id,path,level)VALUES('realm','dept','Department','dept-lead','/dept/',0),('realm','other','Other','','/other/',0);
UPDATE governance_users SET primary_dept_id='dept' WHERE id='employee';
INSERT INTO governance_delegation_tasks(id,realm,title,intent,requester_user_id,assignee_user_id,state,business_state)VALUES('secret','realm','Unrelated','Unrelated','outsider','outsider','COMPLETED','DONE')`); err != nil {
		t.Fatal(err)
	}
	sources, err := s.TaskAuthoritySources(ctx, "realm", "child", "dept-lead")
	if err != nil || len(sources) != 2 {
		t.Fatalf("manager sources: %+v %v", sources, err)
	}
	for _, source := range sources {
		if source.Source != "department-manager" || source.Access != "viewer" || len(source.Actions) != 0 {
			t.Fatalf("manager escalated: %+v", source)
		}
	}
	if _, err = s.TaskAuthoritySources(ctx, "realm", "secret", "dept-lead"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("unrelated source leaked: %v", err)
	}
	sources, err = s.TaskAuthoritySources(ctx, "realm", "child", "admin-user")
	if err != nil || len(sources) != 1 || sources[0].Source != "realm-administrator" || sources[0].TaskID != "child" {
		t.Fatalf("admin source: %+v %v", sources, err)
	}
	if _, err = s.pool.Exec(ctx, `UPDATE governance_users SET primary_dept_id='other' WHERE id='employee'`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.TaskAuthoritySources(ctx, "realm", "child", "dept-lead"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("department move retained sources: %v", err)
	}
	if _, err = s.pool.Exec(ctx, `UPDATE governance_user_roles SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id='admin-user'`); err != nil {
		t.Fatal(err)
	}
	if _, err = s.TaskAuthoritySources(ctx, "realm", "child", "admin-user"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expired admin retained sources: %v", err)
	}
}

func TestTemporaryCollaboratorMigrationRetainsLegacyWithoutActions(t *testing.T) {
	s := progressTestStore(t)
	ctx := context.Background()
	seedResultTask(t, s, "task", "")
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name)VALUES('realm','legacy-reader','Legacy reader');
INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by)VALUES('realm','legacy-reader','progress-writer','manager');
ALTER TABLE governance_task_collaborators DROP COLUMN expires_at,DROP COLUMN source,DROP COLUMN reason,DROP COLUMN actions;
INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by)VALUES('realm','task','user','legacy-reader','viewer','manager')`); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := s.Init(ctx); err != nil {
			t.Fatal(err)
		}
	}
	grants, err := s.ListTaskCollaborators(ctx, "realm", "task")
	if err != nil || len(grants.Collaborators) != 1 || grants.Collaborators[0].ExpiresAt != nil || len(grants.Collaborators[0].Actions) != 0 || grants.Collaborators[0].Source != "task-owner" {
		t.Fatalf("legacy migration: %+v %v", grants, err)
	}
	for _, action := range []string{"review", "publish"} {
		if allowed, err := s.TaskActionAllowed(ctx, "realm", "task", "legacy-reader", action, false); err != nil || allowed {
			t.Fatalf("legacy %s escalated: %v %v", action, allowed, err)
		}
	}
}

func TestTaskReviewerCannotAcceptOwnResponsibility(t *testing.T) {
	s := deliveryTestStore(t)
	ctx := context.Background()
	d, req := prepareHumanTest(t, s, "task", "")
	out, err := s.SubmitTrustedDelivery(ctx, "realm", "task", d.Contract.RunID, "employee", req, false)
	if err != nil {
		t.Fatal(err)
	}
	approveDelivery(t, s, out)
	if _, err = s.pool.Exec(ctx, `INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by,actions,reason)
VALUES('realm','task','user','employee','viewer','manager',ARRAY['review'],'测试显式审核授权')`); err != nil {
		t.Fatal(err)
	}
	if allowed, err := s.TaskActionAllowed(ctx, "realm", "task", "employee", "review", false); err != nil || allowed {
		t.Fatalf("responsible actor offered review: %v %v", allowed, err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "task", "submit_review", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", "task", "complete", "employee", passingGate()); !errors.Is(err, ErrForbidden) {
		t.Fatalf("responsible actor accepted own task: %v", err)
	}
}

func TestDelegatedReviewerAcceptanceAndExpiry(t *testing.T) {
	for _, expired := range []bool{false, true} {
		t.Run(map[bool]string{false: "live", true: "expired"}[expired], func(t *testing.T) {
			s := deliveryTestStore(t)
			ctx := context.Background()
			d, req := prepareHumanTest(t, s, "task", "")
			out, err := s.SubmitTrustedDelivery(ctx, "realm", "task", d.Contract.RunID, "employee", req, false)
			if err != nil {
				t.Fatal(err)
			}
			approveDelivery(t, s, out)
			if _, err = s.pool.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name)VALUES('realm','reviewer','Reviewer');
INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by)VALUES('realm','reviewer','review-artifact-writer','manager');
INSERT INTO governance_task_collaborators(realm,task_id,subject_type,subject_id,access,created_by,actions,reason,expires_at)
VALUES('realm','task','user','reviewer','viewer','manager',ARRAY['review'],'独立业务验收',clock_timestamp()+interval '1 hour')`); err != nil {
				t.Fatal(err)
			}
			if _, err = s.TransitionBusinessTask(ctx, "realm", "task", "submit_review", "manager", passingGate()); err != nil {
				t.Fatal(err)
			}
			if expired {
				if _, err = s.pool.Exec(ctx, `UPDATE governance_task_collaborators SET expires_at=clock_timestamp()-interval '1 second'`); err != nil {
					t.Fatal(err)
				}
			}
			done, err := s.TransitionBusinessTask(ctx, "realm", "task", "complete", "reviewer", passingGate())
			if expired {
				if !errors.Is(err, ErrForbidden) {
					t.Fatalf("expired reviewer accepted: %v", err)
				}
			} else if err != nil || done.BusinessState != domain.BusinessDone {
				t.Fatalf("delegated review: %+v %v", done, err)
			}
		})
	}
}
