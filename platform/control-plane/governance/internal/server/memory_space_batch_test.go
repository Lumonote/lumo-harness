package server

import (
	"context"
	"encoding/json"
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestMemoryBatchRechecksEarlierSpaceGrants(t *testing.T) {
	for _, crossSpace := range []bool{false, true} {
		for _, mode := range []string{"resolve", "list"} {
			t.Run(fmt.Sprintf("cross_space=%v/%s", crossSpace, mode), func(t *testing.T) {
				var armed atomic.Bool
				var calls atomic.Int32
				var firstSpace atomic.Value
				firstSpace.Store("")
				h, pool, _ := collaborationRecordsPermissionFixture(t, func(space string, value []string) []string {
					if armed.Load() {
						if firstSpace.Load().(string) == "" {
							firstSpace.Store(space)
						}
						if calls.Load() >= 2 && space == firstSpace.Load().(string) {
							return []string{}
						}
					}
					return value
				}, func() {
					if armed.Load() {
						calls.Add(1)
					}
				})
				if _, err := pool.Exec(context.Background(), `INSERT INTO project_spaces(space_id,project_id,realm) VALUES('space-2','p1','r1')`); err != nil {
					t.Fatal(err)
				}
				root := "/v1/projects/p1/memories"
				memories := []domain.ProjectMemory{}
				for i := 0; i < 2; i++ {
					space := "space-1"
					if crossSpace && i == 1 {
						space = "space-2"
					}
					body := fmt.Sprintf(`{"request_key":"space-recheck-%d","task_id":"task-1","run_id":"run-1","artifact_id":"artifact-1","space_id":%q,"title":"Fact %d","text":"Different assertion %d"}`, i, space, i, i)
					w := collaborationRequest(h, "POST", root, "u1", body)
					var m domain.ProjectMemory
					if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &m) != nil {
						t.Fatalf("create: %d %s", w.Code, w.Body)
					}
					w = collaborationRequest(h, "POST", root+"/"+m.ID+"/publish", "u1", `{"expected_revision":1}`)
					if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &m) != nil {
						t.Fatalf("publish: %d %s", w.Code, w.Body)
					}
					memories = append(memories, m)
				}
				armed.Store(true)
				method, path, body := "GET", root+"?state=published", ""
				if mode == "resolve" {
					method, path, body = "POST", root+"/resolve", fmt.Sprintf(`{"candidates":[{"id":%q,"revision":%d},{"id":%q,"revision":%d}]}`, memories[0].ID, memories[0].Revision, memories[1].ID, memories[1].Revision)
				}
				w := collaborationRequest(h, method, path, "u2", body)
				if calls.Load() < 2 {
					t.Fatal("later remote permission call did not occur")
				}
				var out struct {
					Memories []domain.ProjectMemory `json:"memories"`
				}
				if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &out) != nil {
					t.Fatalf("query: %d %s", w.Code, w.Body)
				}
				want := 0
				if crossSpace {
					want = 1
				}
				if len(out.Memories) != want {
					t.Fatalf("old Space grant survived later revocation: %s", w.Body)
				}
				for _, m := range out.Memories {
					if m.SpaceID == firstSpace.Load().(string) {
						t.Fatalf("revoked Space body returned: %s", w.Body)
					}
				}
			})
		}
	}
}
