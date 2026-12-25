package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

const memoryIncarnationPath = "/v1/projects/p1/memories"
const memoryIncarnationBody = `{"task_id":"task-1","run_id":"run-1","space_id":"space-1","title":"Fact","text":"Original Space evidence","request_key":"space-draft"}`
const recreateMemorySpace = `DELETE FROM project_spaces WHERE space_id='space-1'; INSERT INTO project_spaces(space_id,project_id,realm) VALUES('space-1','p1','r1')`

func createIncarnationMemory(t *testing.T, h http.Handler, body string) string {
	t.Helper()
	w := collaborationRequest(h, "POST", memoryIncarnationPath, "u1", body)
	var m domain.ProjectMemory
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &m) != nil || m.ID == "" {
		t.Fatalf("create memory: %d %s", w.Code, w.Body)
	}
	return m.ID
}

func checkIncarnationMemoryPage(t *testing.T, h http.Handler, state string, want int) {
	t.Helper()
	w := collaborationRequest(h, "GET", memoryIncarnationPath+"?state="+state, "u1", "")
	var page struct {
		Memories []domain.ProjectMemory `json:"memories"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil || len(page.Memories) != want {
		t.Fatalf("%s memory page: %d %s", state, w.Code, w.Body)
	}
}

func TestProjectMemorySpaceRecreationDoesNotReviveRecords(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	ctx := context.Background()
	published := createIncarnationMemory(t, h, memoryIncarnationBody)
	w := collaborationRequest(h, "POST", memoryIncarnationPath+"/"+published+"/publish", "u1", `{"expected_revision":1}`)
	if w.Code != 200 {
		t.Fatalf("publish original: %d %s", w.Code, w.Body)
	}
	candidate := createIncarnationMemory(t, h, strings.Replace(memoryIncarnationBody, "space-draft", "candidate-draft", 1))
	checkIncarnationMemoryPage(t, h, "published", 1)
	checkIncarnationMemoryPage(t, h, "candidate", 1)
	// The permission fixture continues granting read/edit/publish, equivalent
	// to an explicit regrant for the recreated Space. It cannot revive evidence.
	if _, err := pool.Exec(ctx, recreateMemorySpace); err != nil {
		t.Fatal(err)
	}
	checkIncarnationMemoryPage(t, h, "published", 0)
	checkIncarnationMemoryPage(t, h, "candidate", 0)
	for _, id := range []string{published, candidate} {
		for _, action := range []string{"publish", "withdraw"} {
			w = collaborationRequest(h, "POST", memoryIncarnationPath+"/"+id+"/"+action, "u1", `{"expected_revision":1,"reason":"retire"}`)
			if w.Code != 403 {
				t.Fatalf("old generation %s: %d %s", action, w.Code, w.Body)
			}
		}
	}
	w = collaborationRequest(h, "POST", memoryIncarnationPath, "u1", memoryIncarnationBody)
	if w.Code != 409 {
		t.Fatalf("same request key rebound old evidence: %d %s", w.Code, w.Body)
	}
	fresh := createIncarnationMemory(t, h, strings.Replace(memoryIncarnationBody, "space-draft", "fresh-draft", 1))
	var bound, distinct bool
	if err := pool.QueryRow(ctx, `SELECT n.space_incarnation=ps.incarnation,n.space_incarnation<>old.space_incarnation FROM governance_project_memories n JOIN project_spaces ps ON ps.space_id=n.space_id JOIN governance_project_memories old ON old.id=$2 WHERE n.id=$1`, fresh, published).Scan(&bound, &distinct); err != nil || !bound || !distinct {
		t.Fatalf("fresh candidate generation: %v %v %v", bound, distinct, err)
	}
	supersede := strings.Replace(memoryIncarnationBody, "space-draft", "replacement-draft", 1)
	supersede = strings.TrimSuffix(supersede, "}") + `,"supersedes_id":"` + published + `"}`
	w = collaborationRequest(h, "POST", memoryIncarnationPath, "u1", supersede)
	if w.Code != 409 {
		t.Fatalf("new Space retired old Space evidence: %d %s", w.Code, w.Body)
	}
	checkIncarnationMemoryPage(t, h, "candidate", 1)
}

func TestProjectMemoryLegacyMigrationKeepsUnknownIncarnationIsolated(t *testing.T) {
	h, pool, _ := collaborationRecordsFixture(t)
	ctx := context.Background()
	published := createIncarnationMemory(t, h, memoryIncarnationBody)
	w := collaborationRequest(h, "POST", memoryIncarnationPath+"/"+published+"/publish", "u1", `{"expected_revision":1}`)
	if w.Code != 200 {
		t.Fatalf("publish original: %d %s", w.Code, w.Body)
	}
	candidate := createIncarnationMemory(t, h, strings.Replace(memoryIncarnationBody, "space-draft", "candidate-draft", 1))
	// Simulate records from the old schema. A current same-ID Space proves
	// nothing about which incarnation those historical records belonged to.
	if _, err := pool.Exec(ctx, `ALTER TABLE governance_project_memories DROP COLUMN space_incarnation`); err != nil {
		t.Fatal(err)
	}
	ddl, err := os.ReadFile("../../../../deploy/migrations/051_collaboration_records.sql")
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err = pool.Exec(ctx, string(ddl)); err != nil {
			t.Fatal(err)
		}
		if err = store.New(pool).Init(ctx); err != nil {
			t.Fatal(err)
		}
	}
	var legacy int
	if err = pool.QueryRow(ctx, `SELECT count(*) FROM governance_project_memories WHERE space_incarnation IS NULL`).Scan(&legacy); err != nil || legacy != 2 {
		t.Fatalf("migration guessed historical generation: %d %v", legacy, err)
	}
	checkIncarnationMemoryPage(t, h, "published", 0)
	checkIncarnationMemoryPage(t, h, "candidate", 0)
	w = collaborationRequest(h, "POST", memoryIncarnationPath+"/"+candidate+"/publish", "u1", `{"expected_revision":1}`)
	if w.Code != 403 {
		t.Fatalf("legacy candidate published without generation: %d %s", w.Code, w.Body)
	}
	w = collaborationRequest(h, "POST", memoryIncarnationPath, "u1", memoryIncarnationBody)
	if w.Code != 409 {
		t.Fatalf("idempotent replay rebound legacy generation: %d %s", w.Code, w.Body)
	}
	createIncarnationMemory(t, h, strings.Replace(memoryIncarnationBody, "space-draft", "new-draft", 1))
	checkIncarnationMemoryPage(t, h, "candidate", 1)
}

func TestProjectMemorySpaceRecreationDuringAuthorization(t *testing.T) {
	for _, action := range []string{"create", "publish", "read"} {
		t.Run(action, func(t *testing.T) {
			_, pool, _ := collaborationRecordsFixture(t)
			var recreate atomic.Bool
			permissions := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if recreate.Swap(false) {
					if _, err := pool.Exec(r.Context(), recreateMemorySpace); err != nil {
						t.Errorf("recreate during authorization: %v", err)
						w.WriteHeader(500)
						return
					}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"realm": "r1", "space_id": "space-1", "user_id": r.Header.Get("X-Lumo-User"), "permissions": []string{"read", "edit", "publish"}})
			}))
			t.Cleanup(permissions.Close)
			s, err := New(store.New(pool), Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), CollaboratorURL: permissions.URL, ControlPlaneToken: "fixture-service"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			h := http.NewServeMux()
			s.Register(h)
			id := ""
			if action != "create" {
				id = createIncarnationMemory(t, h, memoryIncarnationBody)
			}
			recreate.Store(true)
			switch action {
			case "create":
				w := collaborationRequest(h, "POST", memoryIncarnationPath, "u1", memoryIncarnationBody)
				if w.Code != 403 {
					t.Fatalf("creation crossed Space generations: %d %s", w.Code, w.Body)
				}
			case "publish":
				w := collaborationRequest(h, "POST", memoryIncarnationPath+"/"+id+"/publish", "u1", `{"expected_revision":1}`)
				if w.Code != 403 {
					t.Fatalf("publication crossed Space generations: %d %s", w.Code, w.Body)
				}
			case "read":
				checkIncarnationMemoryPage(t, h, "candidate", 0)
			}
			var writes int
			if err = pool.QueryRow(context.Background(), `SELECT count(*) FROM governance_project_memories WHERE state='published' OR space_incarnation=(SELECT incarnation FROM project_spaces WHERE space_id='space-1')`).Scan(&writes); err != nil || writes != 0 {
				t.Fatalf("authorization race wrote new-generation evidence: %d %v", writes, err)
			}
		})
	}
}
