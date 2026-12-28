package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func TestDesktopHandoffsClusterAndCallerRequired(t *testing.T) {
	ready := Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady}
	degraded := ready
	degraded.Health = &mutableHealth{}
	for _, tc := range []struct {
		name string
		cfg  Config
		user string
		want int
	}{
		{"local", Config{DeploymentMode: domain.ModeLocal}, "alice", http.StatusForbidden},
		{"degraded", degraded, "alice", http.StatusServiceUnavailable},
		{"no user", ready, "", http.StatusUnauthorized},
		{"admin still needs node", ready, "alice", http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mux := http.NewServeMux()
			newTestServer(t, tc.cfg).Register(mux)
			r := httptest.NewRequest(http.MethodPost, "/v1/desktop-handoffs", strings.NewReader(`{"action":"list"}`))
			r.Header.Set("X-Lumo-Realm", "demo")
			r.Header.Set("X-Lumo-User", tc.user)
			r.Header.Set("X-Lumo-Roles", "realm_admin")
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			if w.Code != tc.want || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status %d, headers %v, body %s", w.Code, w.Header(), w.Body)
			}
		})
	}
}

func TestDesktopHandoffsOnlyOwnerCanActForNode(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO governance_desktop_nodes
			(realm,id,cluster_id,owner_user_id,display_name,os,arch,client_version,capacity,status,scheduling_eligible)
			VALUES ('r1','desk-a','cluster','u1','Desktop A','macos','amd64','1.0.0',4,'ONLINE',false),
			       ('r1','desk-b','cluster','u2','Desktop B','linux','amd64','1.0.0',4,'OFFLINE',false);
		INSERT INTO governance_device_connections
			(realm,node_id,revision,public_key_hash,certificate_serial,certificate_expires)
			VALUES ('r1','desk-a',1,'key-a','aa',now() + interval '1 hour'),
			       ('r1','desk-b',1,'key-b','bb',now() + interval '1 hour')`); err != nil {
		t.Fatal(err)
	}
	handler := receiptHTTPHandler(t, st)
	request := func(user, body string, want int) store.HandoffResponse {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "/v1/desktop-handoffs", strings.NewReader(body))
		r.Header.Set("X-Lumo-Realm", "r1")
		r.Header.Set("X-Lumo-User", user)
		r.Header.Set("X-Lumo-Roles", "platform_admin")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		var res store.HandoffResponse
		if w.Code != want || json.Unmarshal(w.Body.Bytes(), &res) != nil {
			t.Fatalf("status %d, want %d, body %s", w.Code, want, w.Body)
		}
		return res
	}
	nodes := request("u1", `{"action":"nodes"}`, 200)
	if len(nodes.Devices) != 1 || nodes.Devices[0].NodeID != "desk-a" {
		t.Fatalf("wrong node selection %+v", nodes.Devices)
	}
	request("u1", `{"action":"list","node_id":"desk-b"}`, 403)
	sent := request("u1", `{"action":"send","node_id":"desk-a","target_id":"desk-b","request_id":"4738dc50-2d26-46df-a72e-010b064a2adc","kind":"conversation","title":"进度","messages":[{"role":"user","text":"继续处理"}]}`, 200)
	if sent.Item == nil || sent.Item.ID == "" {
		t.Fatal("missing handoff ID")
	}
	get := `{"action":"get","node_id":"desk-b","id":"` + sent.Item.ID + `"}`
	request("u1", get, 403)
	received := request("u2", get, 200)
	if received.Item == nil || len(received.Item.Messages) != 1 || received.Item.Messages[0].Text != "继续处理" {
		t.Fatalf("missing conversation %+v", received.Item)
	}
}
