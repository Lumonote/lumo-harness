package store

import (
	"context"
	"testing"
)

func seedRuntimeDevice(t *testing.T, s *Store) {
	t.Helper()
	_, err := s.pool.Exec(context.Background(), `INSERT INTO governance_desktop_nodes
	 (realm,id,cluster_id,owner_user_id,display_name,os,arch,client_version,capacity,capabilities,residency,status,scheduling_eligible)
	 VALUES ('realm','desktop','cluster','employee','Desktop','macos','arm64','1.0.0',8,'["subagent","gpu"]','local','ONLINE',true);
	 INSERT INTO governance_device_connections
	 (realm,node_id,revision,policy,public_key_hash,certificate_serial,certificate_expires,connection_id,connection_expires,applied_revision,task_runner_ready)
	 VALUES ('realm','desktop',1,'{"client_version":"1.0.0","artifacts":[{"name":"runner","version":"1","digest":"sha256:test","payload_digest":"sha256:payload"}]}','key','serial',now()+interval '1 hour','connection',now()+interval '30 seconds',1,true)`)
	if err != nil {
		t.Fatal(err)
	}
}

func TestRuntimeDevicesSeparateLivenessFromSchedulingAndDeclaredCapabilities(t *testing.T) {
	s := taskTestStore(t)
	seedRuntimeDevice(t, s)
	ctx := context.Background()
	for _, tc := range []struct {
		name, mutation  string
		alive, eligible bool
	}{
		{"ready", "SELECT 1", true, true},
		{"draining", "UPDATE governance_desktop_nodes SET status='DRAINING'", true, false},
		{"paused", "UPDATE governance_device_connections SET task_runner_ready=false", true, false},
		{"no eligibility", "UPDATE governance_desktop_nodes SET scheduling_eligible=false", true, false},
		{"policy changed", "UPDATE governance_device_connections SET applied_revision=0", true, false},
		{"report error", "UPDATE governance_device_connections SET report_error='install_failed'", true, false},
		{"reconciling", "UPDATE governance_desktop_nodes SET status='PENDING_ACTIVATION'", true, false},
		{"offline", "UPDATE governance_desktop_nodes SET status='OFFLINE'", false, false},
		{"revoked", "UPDATE governance_desktop_nodes SET status='REVOKED'", false, false},
		{"old heartbeat", "UPDATE governance_desktop_nodes SET last_seen_at=now()-interval '31 seconds'", false, false},
		{"no connection", "UPDATE governance_device_connections SET connection_id=''", false, false},
		{"expired connection", "UPDATE governance_device_connections SET connection_expires=now()-interval '1 second'", false, false},
		{"expired certificate", "UPDATE governance_device_connections SET certificate_expires=now()-interval '1 second'", false, false},
		{"inactive owner", "UPDATE governance_users SET status='disabled' WHERE id='employee'", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := s.pool.Exec(ctx, `UPDATE governance_users SET status='active';
			 UPDATE governance_desktop_nodes SET status='ONLINE',scheduling_eligible=true,last_seen_at=now();
			 UPDATE governance_device_connections SET applied_revision=1,report_error='',connection_id='connection',
			 connection_expires=now()+interval '30 seconds',certificate_expires=now()+interval '1 hour',task_runner_ready=true`)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.pool.Exec(ctx, tc.mutation); err != nil {
				t.Fatal(err)
			}
			nodes, err := s.RuntimeDevices(ctx)
			if err != nil || (len(nodes) == 1) != tc.alive {
				t.Fatalf("live devices: %+v, %v", nodes, err)
			}
			if tc.alive {
				n := nodes[0]
				if n.SchedulingEligible != tc.eligible || n.WorkerID != "user:employee" || n.Capacity != 1 || n.Residency != "local" || len(n.Capabilities) != 1 || n.Capabilities[0] != "desktop-task" {
					t.Fatalf("unsafe projection: %+v", n)
				}
			}
			ids, err := s.WorkerNodes(ctx, "realm", "user:employee", "")
			if err != nil || (len(ids) == 1) != tc.eligible {
				t.Fatalf("worker candidates: %v, %v", ids, err)
			}
			ids, err = s.WorkerNodes(ctx, "realm", "user:manager", "")
			if err != nil || len(ids) != 0 {
				t.Fatalf("foreign owner: %v, %v", ids, err)
			}
		})
	}
}

func TestDeviceHeartbeatRequiresFreshRunnerReadiness(t *testing.T) {
	s := taskTestStore(t)
	seedRuntimeDevice(t, s)
	ctx := context.Background()
	for _, ready := range []bool{false, true, false, true} {
		d, err := s.DeviceHeartbeat(ctx, "realm", "desktop", "key", "serial", "connection", 1, []DeviceArtifact{{Name: "runner", Version: "1", Digest: "sha256:test", PayloadDigest: "sha256:payload"}}, "", "1.0.0", "macos", "arm64", ready)
		if err != nil || d.TaskRunnerReady != ready {
			t.Fatalf("heartbeat %v: %+v, %v", ready, d, err)
		}
		nodes, err := s.RuntimeDevices(ctx)
		if err != nil || len(nodes) != 1 || nodes[0].SchedulingEligible != ready {
			t.Fatalf("readiness not refreshed: %+v, %v", nodes, err)
		}
	}
	if _, err := s.pool.Exec(ctx, "UPDATE governance_desktop_nodes SET status='DRAINING'"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DeviceHeartbeat(ctx, "realm", "desktop", "key", "serial", "connection", 1, []DeviceArtifact{{Name: "runner", Version: "1", Digest: "sha256:test", PayloadDigest: "sha256:payload"}}, "", "1.0.0", "macos", "arm64", true); err != nil {
		t.Fatal(err)
	}
	nodes, err := s.RuntimeDevices(ctx)
	if err != nil || len(nodes) != 1 || nodes[0].SchedulingEligible {
		t.Fatalf("draining heartbeat accepted work: %+v, %v", nodes, err)
	}
	if _, err := s.DeviceHeartbeat(ctx, "realm", "desktop", "key", "serial", "stale-connection", 1, []DeviceArtifact{{Name: "runner", Version: "1", Digest: "sha256:test", PayloadDigest: "sha256:payload"}}, "", "1.0.0", "macos", "arm64", true); err == nil {
		t.Fatal("stale connection changed readiness")
	}
}

func TestDeviceDispatchWaitsForRunnerReadiness(t *testing.T) {
	s := taskTestStore(t)
	seedRuntimeDevice(t, s)
	seedResultTask(t, s, "task", "")
	ctx := context.Background()
	_, err := s.pool.Exec(ctx, `CREATE TABLE scheduler_tasks(task_id TEXT PRIMARY KEY,realm TEXT,worker_id TEXT,node_id TEXT,attempt INT,state TEXT,deadline_ms BIGINT);
	 CREATE TABLE scheduler_dispatch_outbox(id BIGSERIAL PRIMARY KEY,task_id TEXT,attempt INT,node_id TEXT,delivered_at BIGINT,claimed_by TEXT,claimed_at BIGINT);
	 INSERT INTO scheduler_tasks VALUES('task-run-1','realm','user:employee','desktop',1,'PLACED',0);
	 INSERT INTO scheduler_dispatch_outbox(task_id,attempt,node_id) VALUES('task-run-1',1,'desktop');
	 UPDATE governance_delegation_tasks SET state='ASSIGNED',business_state='ASSIGNED',scheduler_task_id='task-run-1',assigned_node_id='desktop';
	 UPDATE governance_task_runs SET state='ASSIGNED',scheduler_task_id=id,assigned_node_id='desktop',session_ref='';
	 UPDATE governance_device_connections SET task_runner_ready=false;`)
	if err != nil {
		t.Fatal(err)
	}
	if n, err := s.DispatchDeviceTasks(ctx, 1); err != nil || n != 0 {
		t.Fatalf("unready device dispatched: %d %v", n, err)
	}
	if _, err := s.pool.Exec(ctx, "UPDATE governance_device_connections SET task_runner_ready=true"); err != nil {
		t.Fatal(err)
	}
	if n, err := s.DispatchDeviceTasks(ctx, 1); err != nil || n != 1 {
		t.Fatalf("ready device not dispatched: %d %v", n, err)
	}
	if n := countRows(t, s, `SELECT count(*) FROM governance_device_commands WHERE node_id='desktop' AND action='execute_task' AND run_id='task-run-1' AND state='queued' AND session_ref<>''`); n != 1 {
		t.Fatalf("durable device commands=%d", n)
	}
}
