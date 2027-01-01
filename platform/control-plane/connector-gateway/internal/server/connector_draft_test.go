package server_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/registry"
	"github.com/lumo-harness/platform/connector-gateway/internal/server"
)

const draftInput = `{"id":"wrong","realm":"wrong","version":0,"enabled":true,"roles":["operator"],"name":"sample","protocol":"rest","auth":{"kind":"none"},"baseUrl":"https://example.test","operations":{"read":{"name":"read","method":"GET","path":"/"}}}`

func catalogCall(t *testing.T, h http.Handler, role, method, path, body string, status int) string {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if role != "" {
		req.Header.Set("X-Lumo-User", "admin-user")
		req.Header.Set("X-Lumo-Realm", "tenant")
		req.Header.Set("X-Lumo-Roles", role)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != status {
		t.Fatalf("%s %s: got %d, want %d, body %s", method, path, w.Code, status, w.Body.String())
	}
	return w.Body.String()
}

func TestConnectorAdministrationRequiresExplicitReviewedVersion(t *testing.T) {
	reg := &catalogRegistry{}
	h := server.New(server.Options{Auth: testAuth{}, Registry: reg}).Routes()
	if !strings.Contains(catalogCall(t, h, "admin", "GET", "/capabilities", "", 200), `"draftRegistration":true`) {
		t.Fatal("missing draft capability")
	}
	for _, target := range []struct{ method, path string }{
		{"POST", "/connectors/c/validate"}, {"PUT", "/connectors/c/draft"},
		{"PUT", "/connectors/c"}, {"POST", "/connectors/c/enable-reviewed"}, {"POST", "/connectors/c/enable"},
	} {
		catalogCall(t, h, "", target.method, target.path, draftInput, 401)
		catalogCall(t, h, "operator", target.method, target.path, draftInput, 403)
	}
	for _, body := range []string{`{}`, `{"protocol":"invalid"}`, draftInput + "{}", strings.Replace(draftInput, "https", "http", 1)} {
		catalogCall(t, h, "admin", "POST", "/connectors/c/validate", body, 400)
	}
	response := catalogCall(t, h, "admin", "POST", "/connectors/c/validate", draftInput, 200)
	if reg.saved != nil || !strings.Contains(response, `"valid":true`) {
		t.Fatal("dry run saved a draft or returned invalid response", response)
	}
	for _, path := range []string{"/connectors/c/enable", "/connectors/c/enable-reviewed"} {
		for _, bad := range []string{"", `{}`, `{"expectedVersion":0}`, `{"expectedVersion":-1}`, `{"expectedVersion":1.5}`, `{"expectedVersion":"1"}`, `{"expectedVersion":1}{}`, `{"expectedVersion":1,"extra":true}`} {
			catalogCall(t, h, "admin", "POST", path, bad, 400)
		}
	}
	response = catalogCall(t, h, "admin", "PUT", "/connectors/c/draft", draftInput, 200)
	if reg.enabledID != "" || reg.saved == nil || reg.saved.Enabled || reg.saved.ID != "c" || reg.saved.Realm != "tenant" || !strings.Contains(response, `"enabled":false`) || !strings.Contains(response, `"version":1`) {
		t.Fatalf("unexpected save: %s %+v", response, reg)
	}
}

func TestShippedTemplatesPassDraftValidation(t *testing.T) {
	h := server.New(server.Options{Auth: testAuth{}}).Routes()
	files, err := filepath.Glob("../../../../shared/connectors/*.example.json")
	if err != nil || len(files) == 0 {
		t.Fatalf("connector templates missing: %v", err)
	}
	for _, path := range files {
		t.Run(filepath.Base(path), func(t *testing.T) {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			catalogCall(t, h, "admin", "POST", "/connectors/c/validate", string(raw), 200)
		})
	}
}

func TestConnectorDraftLifecyclePostgres(t *testing.T) {
	ctx := context.Background()
	_, pool, reg := setup(t, "", domain.WebEgress{}, nil)
	h := server.New(server.Options{Auth: testAuth{}, Registry: reg}).Routes()
	request := func(method, path, body string, status int) string {
		t.Helper()
		return catalogCall(t, h, "admin", method, "/connectors/c"+path, body, status)
	}
	check := func(version int, enabled bool) {
		t.Helper()
		var manifest domain.Connector
		if err := json.Unmarshal([]byte(request("GET", "/manifest", "", 200)), &manifest); err != nil || manifest.ID != "c" || manifest.Realm != "tenant" || manifest.Version != version || manifest.Enabled != enabled {
			t.Fatalf("wrong stored revision: %+v %v", manifest, err)
		}
		list, err := reg.List(ctx, "tenant")
		if err != nil || (len(list) == 1) != enabled {
			t.Fatal("unexpected public catalog", list, err)
		}
		value, err := reg.Lookup(ctx, "tenant", "c")
		if enabled && (err != nil || !value.Enabled || value.Version != version) || !enabled && !errors.Is(err, domain.ErrNotFound) {
			t.Fatal("wrong lookup visibility", value, err)
		}
	}
	v1 := strings.Replace(draftInput, `"version":0`, `"version":1`, 1)
	v2 := strings.Replace(draftInput, `"version":0`, `"version":2`, 1)
	request("PUT", "/draft", v1, 409) // A missing update target must not create a draft.
	request("PUT", "/draft", draftInput, 200)
	request("PUT", "/draft", draftInput, 409)
	check(1, false)
	if err := reg.Enable(ctx, "other", "c", 1); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("cross-realm activation: %v", err)
	}
	request("POST", "/enable-reviewed", `{"expectedVersion":1}`, 204)
	check(1, true)
	request("PUT", "/draft", strings.Replace(v1, "https", "http", 1), 400)
	check(1, true)
	request("PUT", "/draft", v1, 200)
	check(2, false)
	request("POST", "/enable-reviewed", `{"expectedVersion":1}`, 409)
	request("PUT", "/draft", v1, 409)
	request("POST", "/enable", `{"expectedVersion":2}`, 204)
	check(2, true)
	request("DELETE", "", "", 204)
	check(2, false)
	request("PUT", "/draft", v2, 200)
	check(3, false)

	// Even an old row that no longer passes today's policy cannot go live.
	if _, err := pool.Exec(ctx, `UPDATE connectors SET manifest=jsonb_set(manifest,'{baseUrl}','"http://example.test"') WHERE id='c'`); err != nil {
		t.Fatal(err)
	}
	request("POST", "/enable-reviewed", `{"expectedVersion":3}`, 400)
	check(3, false)
	// Previously unversioned rows remain recoverable after the upgrade.
	if _, err := pool.Exec(ctx, `UPDATE connectors SET version=0 WHERE id='c'`); err != nil {
		t.Fatal(err)
	}
	if err := registry.NewPg(pool, 0).Init(ctx); err != nil {
		t.Fatal(err)
	}
	check(1, false)
	// Existing v1 imports submitted to the legacy endpoint still land disabled.
	catalogCall(t, h, "admin", "PUT", "/connectors/legacy", v1, 200)
	if _, err := reg.Lookup(ctx, "tenant", "legacy"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("legacy import enabled: %v", err)
	}
}

// Exercise an activation racing an edit on a second gateway. If activation
// wins the lock, the subsequent edit still has to leave the new draft disabled.
func TestConcurrentDraftAndReviewPostgres(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_, pool, first := setup(t, "", domain.WebEgress{}, nil)
	second := registry.NewPg(pool, 0)
	var c domain.Connector
	if err := json.Unmarshal([]byte(draftInput), &c); err != nil {
		t.Fatal(err)
	}
	if err := first.Upsert(ctx, c); err != nil {
		t.Fatal(err)
	}
	c.Version = 1
	edited := c
	edited.Name = "edited"
	start := make(chan struct{})
	writes := make(chan error, 2)
	review := make(chan error, 1)
	go func() { <-start; writes <- first.Upsert(ctx, c) }()
	go func() { <-start; writes <- second.Upsert(ctx, edited) }()
	go func() { <-start; review <- second.Enable(ctx, c.Realm, c.ID, c.Version) }()
	close(start)
	a, b := <-writes, <-writes
	if !(a == nil && errors.Is(b, registry.ErrVersionConflict) || b == nil && errors.Is(a, registry.ErrVersionConflict)) {
		t.Fatalf("expected one edit, one conflict, got %v / %v", a, b)
	}
	if err := <-review; err != nil && !errors.Is(err, registry.ErrVersionConflict) {
		t.Fatal(err)
	}
	rows, err := first.ListAll(ctx, c.Realm)
	if err != nil || len(rows) != 1 || rows[0].Version != 2 || rows[0].Enabled {
		t.Fatalf("approval crossed versions: %+v %v", rows, err)
	}
}
