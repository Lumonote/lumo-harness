package server

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	authcrypto "github.com/lumo-harness/platform/governance/internal/auth"
	"github.com/lumo-harness/platform/governance/internal/store"
)

func (s *Server) registerEnterpriseIdentityRoutes(mux *http.ServeMux) {
	s.registerNativeIdentityRoutes(mux)
	mux.HandleFunc("GET /v1/identity-provider", s.identityProvider)
	for _, kind := range []string{"Users", "Groups"} {
		mux.HandleFunc("/v1/scim/{realm}/"+kind, s.scimResources)
		mux.HandleFunc("/v1/scim/{realm}/"+kind+"/{resourceID}", s.scimResources)
	}
	mux.HandleFunc("GET /v1/scim/{realm}/ServiceProviderConfig", s.scimConfiguration)
}
func (s *Server) identityProvider(w http.ResponseWriter, r *http.Request) {
	c, ok := s.caller(w, r)
	if !ok || !requireRealmAdmin(w, c) {
		return
	}
	cfg, enabled := s.oidcConfig(c.realm)
	out := map[string]any{"enabled": enabled, "realm": c.realm}
	if enabled {
		out["issuer"] = cfg.Issuer
		out["client_id"] = cfg.ClientID
		out["redirect_url"] = cfg.RedirectURL
		out["allow_signup"] = cfg.AllowSignup
		for _, p := range s.cfg.IdentityProviders {
			if p.OIDC.Realm == c.realm {
				out["scim_enabled"] = p.SCIMToken != ""
				out["group_roles"] = p.GroupRoles
			}
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, 200, out)
}
func (s *Server) scimProvider(w http.ResponseWriter, r *http.Request) (authcrypto.IdentityProvider, bool) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/scim+json")
	realm := r.PathValue("realm")
	_, enabled := s.oidcConfig(realm)
	for _, p := range s.cfg.IdentityProviders {
		if enabled && p.OIDC.Realm == realm && p.SCIMToken != "" && subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Lumo-SCIM-Token")), []byte(p.SCIMToken)) == 1 {
			return p, true
		}
	}
	scimError(w, 401, "invalidToken", "Provisioning identity is invalid")
	return authcrypto.IdentityProvider{}, false
}
func scimError(w http.ResponseWriter, status int, kind, message string) {
	writeSCIM(w, status, map[string]any{"schemas": []string{"urn:ietf:params:scim:api:messages:2.0:Error"}, "status": strconv.Itoa(status), "scimType": kind, "detail": message})
}
func (s *Server) scimConfiguration(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.scimProvider(w, r); !ok {
		return
	}
	writeSCIM(w, 200, map[string]any{"schemas": []string{"urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"}, "patch": map[string]bool{"supported": true}, "bulk": map[string]bool{"supported": false}, "filter": map[string]any{"supported": true, "maxResults": 10000}, "sort": map[string]bool{"supported": false}, "etag": map[string]bool{"supported": true}, "authenticationSchemes": []any{map[string]string{"type": "oauthbearertoken", "name": "Realm provisioning token", "description": "Operator-provisioned secret"}}})
}
func (s *Server) scimResources(w http.ResponseWriter, r *http.Request) {
	p, ok := s.scimProvider(w, r)
	if !ok {
		return
	}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) < 4 {
		scimError(w, 400, "invalidPath", "Invalid path")
		return
	}
	kind := parts[3]
	id := r.PathValue("resourceID")
	if r.Method == http.MethodGet {
		if id != "" {
			v, err := s.store.DirectoryResource(r.Context(), p.OIDC.Realm, p.OIDC.Issuer, kind, id)
			if err != nil {
				scimStoreError(w, err)
				return
			}
			w.Header().Set("ETag", v.Meta.Version)
			writeSCIM(w, 200, v)
			return
		}
		items, err := s.store.DirectoryResources(r.Context(), p.OIDC.Realm, p.OIDC.Issuer, kind)
		if err != nil {
			scimStoreError(w, err)
			return
		}
		if f := r.URL.Query().Get("filter"); f != "" {
			at := strings.Index(f, " eq ")
			if at < 1 {
				scimError(w, 400, "invalidFilter", "Only exact equality filters are supported")
				return
			}
			field := f[:at]
			value, e := strconv.Unquote(f[at+4:])
			if e != nil || (field != "externalId" && field != "userName" && field != "displayName") {
				scimError(w, 400, "invalidFilter", "Unsupported filter")
				return
			}
			out := []store.DirectoryResource{}
			for _, v := range items {
				actual := v.ExternalID
				if field == "userName" {
					actual = v.UserName
				}
				if field == "displayName" {
					actual = v.DisplayName
				}
				if actual == value {
					out = append(out, v)
				}
			}
			items = out
		}
		start, count := 1, 100
		if raw := r.URL.Query().Get("startIndex"); raw != "" {
			start, err = strconv.Atoi(raw)
			if err != nil || start < 1 {
				scimError(w, 400, "invalidValue", "Invalid startIndex")
				return
			}
		}
		if raw := r.URL.Query().Get("count"); raw != "" {
			count, err = strconv.Atoi(raw)
			if err != nil || count < 0 || count > 200 {
				scimError(w, 400, "invalidValue", "Invalid count")
				return
			}
		}
		total := len(items)
		lo := min(start-1, total)
		items = items[lo:min(lo+count, total)]
		writeSCIM(w, 200, map[string]any{"schemas": []string{"urn:ietf:params:scim:api:messages:2.0:ListResponse"}, "totalResults": total, "startIndex": start, "itemsPerPage": len(items), "Resources": items})
		return
	}
	if (r.Method != http.MethodPost || id != "") && (r.Method != http.MethodPut || id == "") && (r.Method != http.MethodDelete || id == "") && (r.Method != http.MethodPatch || id == "") {
		scimError(w, 405, "invalidValue", "Use POST to create, PUT with If-Match to update, or DELETE with If-Match to deactivate")
		return
	}
	var input store.DirectoryResource
	if r.Method == http.MethodPatch {
		var err error
		input, err = s.store.DirectoryResource(r.Context(), p.OIDC.Realm, p.OIDC.Issuer, kind, id)
		if err != nil {
			scimStoreError(w, err)
			return
		}
		if !applySCIMPatch(w, r, kind, &input) {
			return
		}
	}
	if r.Method != http.MethodDelete && r.Method != http.MethodPatch && !decodeSCIM(w, r, &input) {
		return
	}
	result, err := s.store.WriteDirectoryResource(r.Context(), p, kind, id, r.Header.Get("If-Match"), input, r.Method == http.MethodDelete)
	if err != nil {
		scimStoreError(w, err)
		return
	}
	w.Header().Set("ETag", result.Meta.Version)
	if r.Method == http.MethodDelete {
		w.WriteHeader(204)
		return
	}
	status := 200
	if id == "" {
		status = 201
	}
	writeSCIM(w, status, result)
}

func writeSCIM(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/scim+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func decodeSCIM(w http.ResponseWriter, r *http.Request, target any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20))
	d.DisallowUnknownFields()
	if d.Decode(target) != nil || d.Decode(new(any)) != io.EOF {
		scimError(w, 400, "invalidSyntax", "Invalid JSON document")
		return false
	}
	return true
}
func scimStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrDirectoryPrecondition):
		scimError(w, 412, "invalidVers", "Resource version mismatch; use the current ETag")
	case errors.Is(err, store.ErrNotFound):
		scimError(w, 404, "noTarget", "Resource not found")
	case errors.Is(err, store.ErrConflict):
		scimError(w, 409, "uniqueness", "Resource conflicts with existing identity")
	case errors.Is(err, store.ErrBadRequest):
		scimError(w, 400, "invalidValue", "Unsupported or invalid resource")
	case errors.Is(err, store.ErrForbidden):
		scimError(w, 403, "sensitive", "Directory change is forbidden")
	default:
		scimError(w, 500, "", "Directory operation failed")
	}
}
