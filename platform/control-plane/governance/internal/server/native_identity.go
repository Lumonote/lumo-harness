package server

import (
	"errors"
	"github.com/lumo-harness/platform/governance/internal/store"
	"net/http"
)

func (s *Server) registerNativeIdentityRoutes(mux *http.ServeMux) {
	for _, action := range []string{"prepare", "bind", "complete", "exchange", "refresh", "revoke"} {
		mux.HandleFunc("POST /v1/auth/native/"+action, s.nativeIdentity)
	}
}
func (s *Server) nativeIdentity(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var in struct {
		store.NativeLoginRequest
		Code         string `json:"code"`
		Verifier     string `json:"verifier"`
		RefreshToken string `json:"refresh_token"`
		ID           string `json:"id"`
		Browser      string `json:"browser"`
		Token        string `json:"token"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	action := r.URL.Path[len("/v1/auth/native/"):]
	token := store.NativeTokenRequest{Realm: in.Realm, Origin: in.Origin, WindowID: in.WindowID, Code: in.Code, Verifier: in.Verifier, RefreshToken: in.RefreshToken}
	// Revocation uses the stored binding and remains available after an IdP
	// configuration is removed or changed, allowing pending offline logout.
	if action == "revoke" {
		if !store.NativeOrigin(in.Origin) {
			writeError(w, 400, "invalid_native_origin", "Server origin mismatch")
			return
		}
		if err := s.store.RevokeNativeLogin(r.Context(), token); err != nil {
			s.respondStoreError(w, err)
			return
		}
		writeJSON(w, 200, map[string]bool{"revoked": true})
		return
	}
	cfg, ok := s.oidcConfig(in.Realm)
	if !ok {
		writeError(w, 503, "oidc_unavailable", "企业登录尚未配置")
		return
	}
	// A native flow is bound to the public server origin configured for its IdP.
	if !store.NativeOrigin(in.Origin) || cfg.RedirectURL != in.Origin+"/auth/oidc/callback" {
		writeError(w, 400, "invalid_native_origin", "Server origin mismatch")
		return
	}
	var result any
	var err error
	switch action {
	case "prepare":
		result, err = s.store.PrepareNativeLogin(r.Context(), in.NativeLoginRequest, cfg.Fingerprint())
	case "bind":
		err = s.store.BindNativeLogin(r.Context(), in.ID, in.Realm, in.Origin, in.Browser, cfg.Fingerprint())
		result = map[string]bool{"bound": err == nil}
	case "complete":
		var destination string
		destination, err = s.store.CompleteNativeBrowser(r.Context(), in.ID, in.Realm, in.Origin, in.Browser, in.Token, cfg.Fingerprint())
		result = map[string]string{"redirect_uri": destination}
	case "exchange":
		result, err = s.store.ExchangeNativeLogin(r.Context(), token, cfg.Fingerprint(), r.Header.Get("X-Lumo-Client-IP"))
	case "refresh":
		result, err = s.store.RefreshNativeLogin(r.Context(), token, cfg.Fingerprint())
	}
	if errors.Is(err, store.ErrInvalidLogin) {
		writeError(w, 401, "invalid_native_login", "桌面登录已失效，请重新登录")
		return
	}
	if err != nil {
		s.respondStoreError(w, err)
		return
	}
	writeJSON(w, 200, result)
}
