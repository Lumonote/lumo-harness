package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func TestRuntimeDeviceDirectoryRequiresServiceCredentialAndClusterMode(t *testing.T) {
	mux := http.NewServeMux()
	newTestServer(t, Config{DeploymentMode: domain.ModeLocal, ControlPlaneToken: "internal"}).Register(mux)
	for _, token := range []string{"", "Bearer employee-session", "Bearer internal"} {
		r := httptest.NewRequest(http.MethodGet, "/v1/runtime/devices", nil)
		r.Header.Set("Authorization", token)
		r.Header.Set("X-Lumo-Roles", "admin")
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, r)
		want := http.StatusUnauthorized
		if token == "Bearer internal" {
			want = http.StatusForbidden
		}
		if res.Code != want {
			t.Fatalf("token %q: status %d want %d", token, res.Code, want)
		}
	}
}

func TestPlaceRunSelectsTheWorkersExecutionProtocolAndPreservesRequirements(t *testing.T) {
	var received struct {
		WorkerID string                 `json:"worker_id"`
		Requires []schedulerRequirement `json:"requires"`
	}
	scheduler := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&received); err != nil {
			t.Error(err)
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"node_id":"desktop","attempt":1,"state":"PLACED"}`))
	}))
	defer scheduler.Close()
	s := newTestServer(t, Config{DeploymentMode: domain.ModeCluster, SchedulerURL: scheduler.URL})
	for _, tc := range []struct {
		worker   domain.DelegatedTask
		schedule *delegationSchedule
		want     []schedulerRequirement
	}{
		{domain.DelegatedTask{AssigneeWorkerID: "user:employee"}, nil, []schedulerRequirement{{Key: "desktop-task"}}},
		{domain.DelegatedTask{AssigneeUserID: "employee"}, nil, []schedulerRequirement{{Key: "desktop-task"}}},
		{domain.DelegatedTask{AssigneeWorkerID: "agent:analyst"}, nil, []schedulerRequirement{{Key: "subagent"}}},
		{domain.DelegatedTask{AssigneeWorkerID: "user:employee"}, &delegationSchedule{Requires: []schedulerRequirement{{Key: "desktop-task"}, {Key: "gpu"}}}, []schedulerRequirement{{Key: "desktop-task"}, {Key: "gpu"}}},
	} {
		if _, err := s.placeRun(context.Background(), "realm", "run", tc.schedule, tc.worker); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(received.Requires, tc.want) {
			t.Fatalf("worker %s requirements = %+v, want %+v", received.WorkerID, received.Requires, tc.want)
		}
	}
}
