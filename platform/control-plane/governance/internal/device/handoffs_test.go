package device

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/store"
)

type handoffRecorder struct {
	realm, owner, nodeID, serial string
	req                          store.HandoffRequest
	response                     store.HandoffResponse
}

func (st *handoffRecorder) DeviceHandoff(_ context.Context, realm, owner, nodeID, serial string, req store.HandoffRequest) (store.HandoffResponse, error) {
	st.realm, st.owner, st.nodeID, st.serial, st.req = realm, owner, nodeID, serial, req
	return st.response, nil
}

func TestManagedHandoffSelection(t *testing.T) {
	const valid = `{"node_id":"desk-a","action":"send","target_id":"desk-b","messages":[{"role":"user","text":"接着处理"}]}`
	for _, tc := range []struct {
		name, body, wantNode string
	}{
		{"own nodes", `{"action":"nodes"}`, ""},
		{"selected node", valid, "desk-a"},
		{"at byte limit", valid + strings.Repeat(" ", handoffRequestLimit-len(valid)), "desk-a"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := new(handoffRecorder)
			w := httptest.NewRecorder()
			r := httptest.NewRequest(http.MethodPost, "/v1/desktop-handoffs", strings.NewReader(tc.body))
			ServeManagedHandoffs(w, r, st, "demo", "alice")
			if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || !json.Valid(w.Body.Bytes()) {
				t.Fatalf("status %d, body %s", w.Code, w.Body)
			}
			if st.owner != "alice" || st.realm != "demo" || st.nodeID != tc.wantNode || st.serial != "" {
				t.Fatalf("unexpected caller %+v", st)
			}
			if tc.wantNode != "" && (st.req.TargetID != "desk-b" || len(st.req.Messages) != 1 || st.req.Messages[0].Text != "接着处理") {
				t.Fatalf("unexpected payload %+v", st.req)
			}
		})
	}
}

func TestHandoffRejectsMalformedBody(t *testing.T) {
	const valid = `{"node_id":"desk-a","action":"list"}`
	for _, tc := range []struct {
		name, body string
		want       int
	}{
		{"null", "null", 400},
		{"missing action", `{"node_id":"desk-a"}`, 400},
		{"invalid node", `{"action":"list","node_id":"../desk-a"}`, 400},
		{"selector on nodes", `{"action":"nodes","node_id":"desk-a"}`, 400},
		{"spoofed caller", `{"action":"nodes","owner":"secret"}`, 400},
		{"nested field", `{"action":"send","node_id":"desk-a","messages":[{"secret":true}]}`, 400},
		{"trailing object", valid + "{}", 400},
		{"trailing garbage", valid + "secret", 400},
		{"oversize", valid + strings.Repeat(" ", handoffRequestLimit-len(valid)+1), 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			r := httptest.NewRequest(http.MethodPost, "/v1/desktop-handoffs", strings.NewReader(tc.body))
			ServeManagedHandoffs(w, r, nil, "demo", "alice")
			if w.Code != tc.want || strings.Contains(w.Body.String(), "secret") {
				t.Fatalf("status %d, body %s", w.Code, w.Body)
			}
		})
	}
}

func TestHandoffRedactsErrorsAndOversizedResponses(t *testing.T) {
	for err, status := range map[error]int{store.ErrBadRequest: 400, store.ErrForbidden: 403,
		store.ErrNotFound: 404, store.ErrConflict: 409, errors.New("database"): 500} {
		w := httptest.NewRecorder()
		handoffError(w, fmt.Errorf("secret: %w", err))
		if w.Code != status || strings.Contains(w.Body.String(), "secret") {
			t.Errorf("status %d for %v, body %s", w.Code, err, w.Body)
		}
	}
	st := &handoffRecorder{response: store.HandoffResponse{Item: &store.HandoffItem{Text: strings.Repeat("x", handoffResponseLimit)}}}
	w := httptest.NewRecorder()
	r := httptest.NewRequest(http.MethodPost, "/v1/desktop-handoffs", strings.NewReader(`{"action":"get","node_id":"desk-a"}`))
	ServeManagedHandoffs(w, r, st, "demo", "alice")
	if w.Code != 500 || w.Body.Len() >= handoffResponseLimit {
		t.Fatalf("oversized response status %d, length %d", w.Code, w.Body.Len())
	}
}

func TestDeviceHandoffRequiresVerifiedCertificate(t *testing.T) {
	for _, state := range []*tls.ConnectionState{nil, {PeerCertificates: []*x509.Certificate{{}}}} {
		r := httptest.NewRequest(http.MethodPost, "/device/handoffs", strings.NewReader(`{"action":"list"}`))
		r.TLS = state
		r.Header.Set("X-Lumo-User", "alice")
		w := httptest.NewRecorder()
		(&Gateway{}).handoffs(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatalf("status %d, body %s", w.Code, w.Body)
		}
	}
}

func TestDeviceHandoffUsesOnlyCurrentDevice(t *testing.T) {
	st, pool := gatewayStore(t)
	ctx := context.Background()
	cert := &x509.Certificate{SerialNumber: big.NewInt(123), RawSubjectPublicKeyInfo: []byte("desk-a"),
		URIs: []*url.URL{{Scheme: "spiffe", Host: "lumo-device", Path: "/realm/demo/node/desk-a"}}}
	keyHash := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	if _, err := pool.Exec(ctx, `
		INSERT INTO governance_users (realm,id,display_name,status) VALUES ('demo','alice','Alice','active');
		INSERT INTO governance_desktop_nodes
			(realm,id,cluster_id,owner_user_id,display_name,os,arch,client_version,capacity,status,scheduling_eligible)
			VALUES ('demo','desk-a','cluster','alice','Desktop','macos','amd64','1.0.0',4,'ONLINE',false)`); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `INSERT INTO governance_device_connections
		(realm,node_id,revision,public_key_hash,certificate_serial,certificate_expires)
		VALUES ('demo','desk-a',1,$1,$2,now() + interval '1 hour')`, hex.EncodeToString(keyHash[:]), cert.SerialNumber.Text(16)); err != nil {
		t.Fatal(err)
	}
	g := &Gateway{options: Options{Store: st}}
	request := func(body, query, origin string, want int) {
		t.Helper()
		r := httptest.NewRequest(http.MethodPost, "/device/handoffs"+query, strings.NewReader(body))
		r.TLS = &tls.ConnectionState{PeerCertificates: []*x509.Certificate{cert}, VerifiedChains: [][]*x509.Certificate{{cert}}}
		r.Header.Set("X-Lumo-User", "mallory")
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		g.handoffs(w, r)
		if w.Code != want {
			t.Fatalf("status %d, want %d, body %s", w.Code, want, w.Body)
		}
		if want == http.StatusOK {
			var out store.HandoffResponse
			if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.Self == nil || out.Self.NodeID != "desk-a" || out.Self.OwnerUserID != "alice" {
				t.Fatalf("unexpected handoff response %s, %v", w.Body, err)
			}
		}
	}
	const list = `{"action":"list"}`
	request(list, "", "", 200)
	request(list, "", "https://external.example", 403)
	request(list, "?node_id=desk-b", "", 400)
	request(`{"action":"list","node_id":"desk-a"}`, "", "", 400)
	request(`{"action":"list","node_id":null}`, "", "", 400)
	request(`{"action":"nodes"}`, "", "", 403)
	if _, err := pool.Exec(ctx, `UPDATE governance_device_connections SET certificate_serial='new', previous_certificate_serial=certificate_serial`); err != nil {
		t.Fatal(err)
	}
	request(list, "", "", 403)
}
