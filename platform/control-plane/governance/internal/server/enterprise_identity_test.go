package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	authcrypto "github.com/lumo-harness/platform/governance/internal/auth"
	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func identityHandler(t *testing.T, st *store.Store, providers []authcrypto.IdentityProvider) http.Handler {
	t.Helper()
	s, e := New(st, Config{DeploymentMode: domain.ModeCluster, ClusterStatus: domain.ClusterReady, Health: healthyCluster(), IdentityProviders: providers}, nil)
	if e != nil {
		t.Fatal(e)
	}
	mux := http.NewServeMux()
	s.Register(mux)
	return mux
}
func identityRequest(t *testing.T, h http.Handler, method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	raw, e := json.Marshal(body)
	if e != nil {
		t.Fatal(e)
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(raw))
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
func identityProvider(realm, issuer string) authcrypto.IdentityProvider {
	return authcrypto.IdentityProvider{OIDC: authcrypto.OIDCConfig{Realm: realm, Issuer: issuer, ClientID: realm, ClientSecret: "secret-" + realm, RedirectURL: "https://" + realm + ".example/auth/oidc/callback", AllowSignup: true, AllowLoopbackHTTP: true}, SCIMToken: strings.Repeat(realm, 32)}
}
func TestSCIMHTTPPatchETagRealmBoundaryAndDeactivation(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	p := identityProvider("a", "https://a.idp.example")
	other := identityProvider("b", "https://b.idp.example")
	p.GroupRoles = map[string][]string{"writers": {"writer"}}
	if _, err := pool.Exec(context.Background(), `INSERT INTO governance_roles(realm,id,name,status) VALUES('a','writer','Writer','active')`); err != nil {
		t.Fatal(err)
	}
	h := identityHandler(t, st, []authcrypto.IdentityProvider{p, other})
	headers := map[string]string{"X-Lumo-SCIM-Token": p.SCIMToken}
	read := func(w *httptest.ResponseRecorder, status int) store.DirectoryResource {
		t.Helper()
		if w.Code != status || w.Header().Get("Content-Type") != "application/scim+json" {
			t.Fatalf("HTTP %d %s %s", w.Code, w.Header(), w.Body)
		}
		var v store.DirectoryResource
		if status != 204 {
			if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
				t.Fatal(err)
			}
		}
		return v
	}
	u := read(identityRequest(t, h, "POST", "/v1/scim/a/Users", map[string]any{"externalId": "subject", "userName": "alice", "displayName": "Alice", "active": true}, headers), 201)
	denied := identityRequest(t, h, "GET", "/v1/scim/b/Users", nil, headers)
	if denied.Code != 401 {
		t.Fatal(denied.Code)
	}
	headers["X-Lumo-SCIM-Token"] = other.SCIMToken
	if w := identityRequest(t, h, "GET", "/v1/scim/b/Users/"+u.ID, nil, headers); w.Code != 404 {
		t.Fatal(w.Code)
	}
	headers["X-Lumo-SCIM-Token"] = p.SCIMToken
	g := read(identityRequest(t, h, "POST", "/v1/scim/a/Groups", map[string]any{"externalId": "writers", "displayName": "Writers"}, headers), 201)
	patch := func(path string, operations []map[string]any) *httptest.ResponseRecorder {
		return identityRequest(t, h, "PATCH", path, map[string]any{"schemas": []string{"urn:ietf:params:scim:api:messages:2.0:PatchOp"}, "Operations": operations}, headers)
	}
	headers["If-Match"] = g.Meta.Version
	g = read(patch("/v1/scim/a/Groups/"+g.ID, []map[string]any{{"op": "add", "value": map[string]any{"members": []map[string]string{{"value": u.ID}}}}}), 200)
	login, err := st.CompleteOIDCLogin(context.Background(), p.OIDC, authcrypto.OIDCIdentity{Subject: "subject", ExpiresAt: time.Now().Add(time.Hour)}, "", time.Hour)
	if err != nil || len(login.Principal.Roles) != 1 {
		t.Fatalf("login: %v %v", login.Principal, err)
	}
	if w := patch("/v1/scim/a/Groups/"+g.ID, []map[string]any{{"op": "remove", "path": "members"}}); w.Code != 412 || !strings.Contains(w.Body.String(), "urn:ietf:params:scim:api:messages:2.0:Error") {
		t.Fatalf("stale PATCH %d %s", w.Code, w.Body)
	}
	headers["If-Match"] = g.Meta.Version
	read(patch("/v1/scim/a/Groups/"+g.ID, []map[string]any{{"op": "remove", "path": "members[value eq \"" + u.ID + "\"]"}}), 200)
	if _, err = st.Session(context.Background(), login.Token); err == nil {
		t.Fatal("group removal retained session")
	}
	w := identityRequest(t, h, "GET", "/v1/scim/a/Users?filter="+url.QueryEscape(`externalId eq "subject"`), nil, headers)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"totalResults":1`) {
		t.Fatalf("filter %d %s", w.Code, w.Body)
	}
	headers["If-Match"] = u.Meta.Version
	u = read(patch("/v1/scim/a/Users/"+u.ID, []map[string]any{{"op": "replace", "value": map[string]any{"active": false, "displayName": "Disabled"}}}), 200)
	if _, err = st.CompleteOIDCLogin(context.Background(), p.OIDC, authcrypto.OIDCIdentity{Subject: "subject", ExpiresAt: time.Now().Add(time.Hour)}, "", time.Hour); err == nil {
		t.Fatal("inactive login accepted")
	}
	headers["If-Match"] = u.Meta.Version
	read(identityRequest(t, h, "DELETE", "/v1/scim/a/Users/"+u.ID, nil, headers), 204)
	if w := identityRequest(t, h, "GET", "/v1/scim/a/Users/"+u.ID, nil, headers); w.Code != 404 {
		t.Fatal(w.Code)
	}
}

func TestEnterpriseOIDCHTTPNativePKCEAndTwoRealmIsolation(t *testing.T) {
	st, pool := receiptHTTPStore(t)
	signing, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	type grant struct{ nonce, challenge, realm, redirect string }
	grants := map[string]grant{}
	var grantLock sync.Mutex
	var idp *httptest.Server
	idp = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		realm := parts[0]
		issuer := idp.URL + "/" + realm
		switch {
		case strings.HasSuffix(r.URL.Path, "/.well-known/openid-configuration"):
			writeJSON(w, 200, map[string]any{"issuer": issuer, "authorization_endpoint": issuer + "/authorize", "token_endpoint": issuer + "/token", "jwks_uri": issuer + "/jwks", "code_challenge_methods_supported": []string{"S256"}, "token_endpoint_auth_methods_supported": []string{"client_secret_basic"}})
		case strings.HasSuffix(r.URL.Path, "/jwks"):
			writeJSON(w, 200, map[string]any{"keys": []any{map[string]string{"kid": "signing", "kty": "RSA", "alg": "RS256", "use": "sig", "n": base64.RawURLEncoding.EncodeToString(signing.N.Bytes()), "e": "AQAB"}}})
		case strings.HasSuffix(r.URL.Path, "/token"):
			_ = r.ParseForm()
			grantLock.Lock()
			defer grantLock.Unlock()
			g, ok := grants[r.Form.Get("code")]
			client, secret, _ := r.BasicAuth()
			digest := sha256.Sum256([]byte(r.Form.Get("code_verifier")))
			if !ok || g.realm != realm || client != realm || secret != "secret-"+realm || g.redirect != r.Form.Get("redirect_uri") || base64.RawURLEncoding.EncodeToString(digest[:]) != g.challenge {
				w.WriteHeader(401)
				return
			}
			delete(grants, r.Form.Get("code"))
			token := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"iss": issuer, "aud": realm, "sub": "same-subject", "nonce": g.nonce, "iat": time.Now().Unix(), "exp": time.Now().Add(time.Hour).Unix(), "name": "Alice"})
			token.Header["kid"] = "signing"
			signed, e := token.SignedString(signing)
			if e != nil {
				t.Error(e)
			}
			writeJSON(w, 200, map[string]string{"id_token": signed, "token_type": "Bearer", "access_token": "ignored"})
		default:
			w.WriteHeader(404)
		}
	}))
	defer idp.Close()
	providers := []authcrypto.IdentityProvider{identityProvider("a", idp.URL+"/a"), identityProvider("b", idp.URL+"/b")}
	h := identityHandler(t, st, providers)
	opaque := func() string {
		v, e := authcrypto.RandomToken(32)
		if e != nil {
			t.Fatal(e)
		}
		return v
	}
	expect := func(w *httptest.ResponseRecorder, status int) map[string]any {
		t.Helper()
		if w.Code != status {
			t.Fatalf("HTTP %d: %s", w.Code, w.Body)
		}
		out := map[string]any{}
		if e := json.Unmarshal(w.Body.Bytes(), &out); e != nil {
			t.Fatal(e)
		}
		return out
	}
	oidcLogin := func(realm string) store.LoginResult {
		t.Helper()
		browser := opaque()
		start := expect(identityRequest(t, h, "POST", "/v1/auth/oidc/start", map[string]string{"realm": realm, "browser": browser}, nil), 200)
		u, _ := url.Parse(start["authorization_url"].(string))
		q := u.Query()
		code := opaque()
		grantLock.Lock()
		grants[code] = grant{q.Get("nonce"), q.Get("code_challenge"), realm, q.Get("redirect_uri")}
		grantLock.Unlock()
		w := identityRequest(t, h, "POST", "/v1/auth/oidc/callback", map[string]string{"realm": realm, "browser": browser, "state": q.Get("state"), "code": code}, nil)
		expect(w, 200)
		var out store.LoginResult
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return out
	}
	// HTTP token endpoint validates both realm-specific client auth and PKCE.
	a, b := oidcLogin("a"), oidcLogin("b")
	if a.Principal.UserID == b.Principal.UserID || a.Principal.Realm == b.Principal.Realm {
		t.Fatal("same subject crossed realms")
	}
	verifier, state, browser := opaque(), opaque(), opaque()
	sum := sha256.Sum256([]byte(verifier))
	origin := "https://a.example"
	base := map[string]string{"realm": "a", "origin": origin, "window_id": "window"}
	prepare := map[string]string{}
	for k, v := range base {
		prepare[k] = v
	}
	prepare["state"] = state
	prepare["challenge"] = base64.RawURLEncoding.EncodeToString(sum[:])
	prepare["redirect_uri"] = "http://127.0.0.1:12345/lumo-native/callback"
	flow := expect(identityRequest(t, h, "POST", "/v1/auth/native/prepare", prepare, nil), 200)
	bind := map[string]string{"realm": "a", "origin": origin, "id": flow["id"].(string), "browser": browser}
	expect(identityRequest(t, h, "POST", "/v1/auth/native/bind", bind, nil), 200)
	bind["token"] = b.Token
	expect(identityRequest(t, h, "POST", "/v1/auth/native/complete", bind, nil), 401)
	bind["token"] = a.Token
	completed := expect(identityRequest(t, h, "POST", "/v1/auth/native/complete", bind, nil), 200)
	redirect, _ := url.Parse(completed["redirect_uri"].(string))
	if redirect.Query().Get("state") != state || strings.Contains(redirect.String(), a.Token) {
		t.Fatal("callback token/state leak")
	}
	base["code"] = redirect.Query().Get("code")
	base["verifier"] = verifier
	token := expect(identityRequest(t, h, "POST", "/v1/auth/native/exchange", base, nil), 200)
	expect(identityRequest(t, h, "POST", "/v1/auth/native/exchange", base, nil), 401)
	refresh := map[string]string{"realm": "a", "origin": origin, "window_id": "window", "refresh_token": token["refresh_token"].(string)}
	// Recreate the server/store to prove persistence rather than process memory.
	fresh := store.New(pool)
	h = identityHandler(t, fresh, providers)
	rotated := expect(identityRequest(t, h, "POST", "/v1/auth/native/refresh", refresh, nil), 200)
	refresh["refresh_token"] = rotated["refresh_token"].(string)
	h = identityHandler(t, fresh, nil)
	expect(identityRequest(t, h, "POST", "/v1/auth/native/revoke", refresh, nil), 200)
	h = identityHandler(t, fresh, providers)
	expect(identityRequest(t, h, "POST", "/v1/auth/native/refresh", refresh, nil), 401)
}
