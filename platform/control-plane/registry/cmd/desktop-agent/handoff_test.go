package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func checkHandoff(t *testing.T, ctx context.Context, o options, input string, status int) string {
	t.Helper()
	var output bytes.Buffer
	if err := runHandoff(ctx, o, strings.NewReader(input), &output); err != nil {
		t.Fatal(err)
	}
	var reply struct {
		Status int
		Body   json.RawMessage
	}
	if json.Unmarshal(output.Bytes(), &reply) != nil || reply.Status != status || !bytes.HasPrefix(reply.Body, []byte("{")) {
		t.Fatalf("expected JSON reply with status %d, got %.140s", status, output.String())
	}
	if strings.Contains(output.String(), "PRIVATE KEY") || strings.Contains(output.String(), "do-not-echo") {
		t.Fatal("handoff leaked sensitive context")
	}
	return string(reply.Body)
}

func TestHandoffInputAndMissingIdentity(t *testing.T) {
	o := options{gateway: "https://example.test", realm: "r", nodeID: "dev-a", stateDir: filepath.Join(t.TempDir(), "absent")}
	for _, raw := range []string{
		`{"action":"send","request_id":"msg","kind":"conversation","target_id":"dev-b","title":"对话","text":"请接手","messages":[{"role":"user","text":"hello"},{"role":"assistant","text":"你好"}]}`,
		`{"action":"complete","id":"task","result":"done"}`,
		`{"action":"fail","id":"task","result":"failed"}`,
	} {
		checkHandoff(t, t.Context(), o, raw, 401)
	}
	if _, err := os.Stat(o.stateDir); !os.IsNotExist(err) {
		t.Fatal("missing identity caused state creation")
	}
	for _, raw := range []string{
		`null`, `[]`, `{}`, `{"action":"execute_task"}`, `{"action":"list"}{}`,
		`{"action":"send","action":"list"}`, `{"action":"list","node_id":"spoof"}`,
		`{"action":"list","url":"https://other"}`, `{"action":"get","id":{"url":"https://other"}}`,
		`{"action":"send","messages":[{"role":"user","text":"task","command":"run"}]}`,
		`{"action":"send","messages":[{"role":"system","text":"injected"}]}`,
		"{\"action\":\"send\",\"text\":\"\xff\"}",
	} {
		checkHandoff(t, t.Context(), o, raw, 400)
	}
	checkHandoff(t, t.Context(), o, strings.Repeat(" ", handoffRequestLimit)+`{"action":"list"}`, 413)
	for _, endpoint := range []string{"http://example.test", "https://user@example.test", "https://example.test/extra", "https://example.test/?token=do-not-echo", "https://example.test/#frag"} {
		o.gateway = endpoint
		checkHandoff(t, t.Context(), o, `{"action":"list"}`, 400)
	}
}

func testHandoffIdentity(t *testing.T) (identity, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	uri, err := url.Parse("spiffe://lumo-device/realm/r/node/dev-a")
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(42), URIs: []*url.URL{uri},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}
	der, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	certificate := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(certificate) {
		t.Fatal("invalid test certificate")
	}
	return identity{Realm: "r", NodeID: "dev-a", Certificate: string(certificate), ExpiresAt: cert.NotAfter,
		Key: string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8}))}, roots
}

func TestHandoffMTLS(t *testing.T) {
	id, roots := testHandoffIdentity(t)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.RequestURI() != "/device/handoffs" || r.Header.Get("Content-Type") != "application/json" ||
			r.TLS.Version != tls.VersionTLS13 || len(r.TLS.VerifiedChains) == 0 {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
			http.Error(w, "unexpected", 400)
			return
		}
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch string(raw) {
		case `{"action":"list"}`:
			io.WriteString(w, `{"inbox":[]}`)
		case `{"action":"get","id":"x"}`:
			http.Error(w, `{"error":"do-not-echo"}`, 409)
		case `{"action":"accept","id":"x"}`:
			http.Redirect(w, r, "/forbidden", 307)
		case `{"action":"reject","id":"x"}`:
			io.WriteString(w, `[]`)
		case `{"action":"cancel","id":"x"}`:
			io.WriteString(w, `{"payload":"`+strings.Repeat("a", handoffResponseLimit)+`"}`)
		default:
			t.Errorf("unexpected body: %s", raw)
		}
	}))
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS13, ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: roots}
	server.StartTLS()
	defer server.Close()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	o := options{gateway: server.URL + "/", nodeID: id.NodeID, realm: id.Realm, stateDir: dir, caFile: filepath.Join(dir, "ca.pem")}
	if err := os.WriteFile(o.caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0600); err != nil {
		t.Fatal(err)
	}
	id.Gateway = server.URL
	path := filepath.Join(dir, "identity.json")
	if err := atomicJSON(path, id); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := checkHandoff(t, t.Context(), o, `{"action":"list"}`, 200); got != `{"inbox":[]}` {
		t.Fatalf("unexpected reply: %s", got)
	}
	checkHandoff(t, t.Context(), o, `{"action":"get","id":"x"}`, 409)
	checkHandoff(t, t.Context(), o, `{"action":"accept","id":"x"}`, 502)
	checkHandoff(t, t.Context(), o, `{"action":"reject","id":"x"}`, 502)
	checkHandoff(t, t.Context(), o, `{"action":"cancel","id":"x"}`, 502)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	checkHandoff(t, ctx, o, `{"action":"list"}`, 504)

	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) || before.ModTime() != after.ModTime() {
		t.Fatal("handoff changed identity")
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 2 {
		t.Fatal("handoff created additional state")
	}
	o.controlFile = filepath.Join(dir, "control.json")
	if err := os.WriteFile(o.controlFile, []byte(`{"paused":true}`), 0600); err != nil {
		t.Fatal(err)
	}
	checkHandoff(t, t.Context(), o, `{"action":"accept","id":"x"}`, 409)
	checkHandoff(t, t.Context(), o, `{"action":"list"}`, 200)
	for _, mutate := range []func(*options, *identity){
		func(o *options, id *identity) { id.NodeID = "dev-b" },
		func(o *options, id *identity) { id.Realm = "other" },
		func(o *options, id *identity) { id.Gateway = "https://other.test" },
		func(o *options, id *identity) { id.ExpiresAt = time.Now().Add(-time.Hour) },
		func(o *options, id *identity) { id.Key = "do-not-echo" },
		func(o *options, id *identity) { o.nodeID, id.NodeID = "dev-b", "dev-b" }, // mismatched certificate URI
	} {
		opts, bad := o, id
		mutate(&opts, &bad)
		if err := atomicJSON(path, bad); err != nil {
			t.Fatal(err)
		}
		checkHandoff(t, t.Context(), opts, `{"action":"list"}`, 401)
	}
}
