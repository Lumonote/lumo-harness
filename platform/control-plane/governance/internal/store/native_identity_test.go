package store

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	authcrypto "github.com/lumo-harness/platform/governance/internal/auth"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestNativeLoginBindingsRotationExpiryAndRevocation(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	s.SetOIDCProvider("https://idp.example", "realm")
	cfg := authcrypto.OIDCConfig{Realm: "realm", Issuer: "https://idp.example", AllowSignup: true}
	login, err := s.CompleteOIDCLogin(ctx, cfg, authcrypto.OIDCIdentity{Subject: "native-user", DisplayName: "Native", ExpiresAt: time.Now().Add(time.Hour)}, "", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	opaque := func() string {
		v, e := authcrypto.RandomToken(32)
		if e != nil {
			t.Fatal(e)
		}
		return v
	}
	verifier := opaque()
	sum := sha256.Sum256([]byte(verifier))
	in := NativeLoginRequest{Realm: "realm", Origin: "https://server.example", WindowID: "window-a", RedirectURI: "http://127.0.0.1:34567/lumo-native/callback", State: opaque(), Challenge: base64.RawURLEncoding.EncodeToString(sum[:])}
	flow, err := s.PrepareNativeLogin(ctx, in, "config")
	if err != nil {
		t.Fatal(err)
	}
	browser := opaque()
	if err = s.BindNativeLogin(ctx, flow.ID, in.Realm, in.Origin, browser, "config"); err != nil {
		t.Fatal(err)
	}
	if err = s.BindNativeLogin(ctx, flow.ID, in.Realm, in.Origin, browser, "config"); err == nil {
		t.Fatal("flow rebound")
	}
	redirect, err := s.CompleteNativeBrowser(ctx, flow.ID, in.Realm, in.Origin, browser, login.Token, "config")
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(redirect)
	if u.Query().Get("state") != in.State {
		t.Fatal("state binding lost")
	}
	exchange := NativeTokenRequest{Realm: in.Realm, Origin: in.Origin, WindowID: in.WindowID, Code: u.Query().Get("code"), Verifier: verifier}
	bad := exchange
	bad.WindowID = "other"
	if _, e := s.ExchangeNativeLogin(ctx, bad, "config", ""); e == nil {
		t.Fatal("wrong window exchanged")
	}
	bad = exchange
	bad.Verifier = opaque()
	if _, e := s.ExchangeNativeLogin(ctx, bad, "config", ""); e == nil {
		t.Fatal("wrong PKCE exchanged")
	}
	tokens, err := s.ExchangeNativeLogin(ctx, exchange, "config", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, e := s.ExchangeNativeLogin(ctx, exchange, "config", ""); e == nil {
		t.Fatal("code replay")
	}
	if _, e := s.pool.Exec(ctx, `UPDATE governance_auth_sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1`, authcrypto.TokenHash(tokens.Token)); e != nil {
		t.Fatal(e)
	}
	fresh := New(s.pool)
	fresh.SetOIDCProvider(cfg.Issuer, cfg.Realm)
	refresh := NativeTokenRequest{Realm: in.Realm, Origin: in.Origin, WindowID: in.WindowID, RefreshToken: tokens.RefreshToken}
	var count atomic.Int32
	var wg sync.WaitGroup
	var rotated NativeTokenResult
	var mu sync.Mutex
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			out, e := fresh.RefreshNativeLogin(ctx, refresh, "config")
			if e == nil {
				count.Add(1)
				mu.Lock()
				rotated = out
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if count.Load() != 1 {
		t.Fatalf("refresh winners %d", count.Load())
	}
	if _, e := fresh.Session(ctx, tokens.Token); e == nil {
		t.Fatal("old access token valid")
	}
	if _, e := fresh.Session(ctx, rotated.Token); e != nil {
		t.Fatal(e)
	}
	refresh.RefreshToken = rotated.RefreshToken
	if e := fresh.Logout(ctx, rotated.Token); e != nil {
		t.Fatal(e)
	}
	if _, e := fresh.RefreshNativeLogin(ctx, refresh, "config"); e == nil {
		t.Fatal("logout revived session")
	}
}

func TestNativeLoginRejectsChangedConfigurationSourceAndExpiredRefresh(t *testing.T) {
	for _, kind := range []string{"origin", "config", "expired_flow", "source_revoked", "identity_unlinked", "refresh_expired", "provider_removed"} {
		t.Run(kind, func(t *testing.T) {
			s := taskTestStore(t)
			ctx := context.Background()
			cfg := authcrypto.OIDCConfig{Realm: "realm", Issuer: "https://idp.example", AllowSignup: true}
			s.SetOIDCProvider(cfg.Issuer, cfg.Realm)
			source, err := s.CompleteOIDCLogin(ctx, cfg, authcrypto.OIDCIdentity{Subject: "native", DisplayName: "Native", ExpiresAt: time.Now().Add(time.Hour)}, "", time.Hour)
			if err != nil {
				t.Fatal(err)
			}
			random := func() string {
				v, e := authcrypto.RandomToken(32)
				if e != nil {
					t.Fatal(e)
				}
				return v
			}
			verifier := random()
			sum := sha256.Sum256([]byte(verifier))
			in := NativeLoginRequest{Realm: cfg.Realm, Origin: "https://server.example", WindowID: "window", RedirectURI: "http://127.0.0.1:12345/lumo-native/callback", State: random(), Challenge: base64.RawURLEncoding.EncodeToString(sum[:])}
			flow, err := s.PrepareNativeLogin(ctx, in, "config")
			if err != nil {
				t.Fatal(err)
			}
			browser := random()
			if err = s.BindNativeLogin(ctx, flow.ID, in.Realm, in.Origin, browser, "config"); err != nil {
				t.Fatal(err)
			}
			redirect, err := s.CompleteNativeBrowser(ctx, flow.ID, in.Realm, in.Origin, browser, source.Token, "config")
			if err != nil {
				t.Fatal(err)
			}
			u, _ := url.Parse(redirect)
			ex := NativeTokenRequest{Realm: in.Realm, Origin: in.Origin, WindowID: in.WindowID, Code: u.Query().Get("code"), Verifier: verifier}
			config := "config"
			switch kind {
			case "origin":
				ex.Origin = "https://other.example"
			case "config":
				config = "changed"
			case "expired_flow":
				_, err = s.pool.Exec(ctx, `UPDATE governance_native_login_flows SET expires_at=now()-interval '1 second'`)
			case "source_revoked":
				err = s.Logout(ctx, source.Token)
			}
			if err != nil {
				t.Fatal(err)
			}
			tokens, err := s.ExchangeNativeLogin(ctx, ex, config, "")
			if kind == "origin" || kind == "config" || kind == "expired_flow" || kind == "source_revoked" {
				if err == nil {
					t.Fatal("invalid exchange accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err = s.Session(ctx, source.Token); err == nil {
				t.Fatal("native-only source session leaked")
			}
			err = nil
			switch kind {
			case "identity_unlinked":
				_, err = s.pool.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name,status) VALUES('realm','admin','Admin','active'); INSERT INTO governance_roles(realm,id,name,status) VALUES('realm','platform_admin','Admin','active'); INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES('realm','admin','platform_admin','test')`)
				if err != nil {
					t.Fatal(err)
				}
				err = s.UnlinkOIDCUser(ctx, in.Realm, tokens.Principal.UserID, "admin")
			case "refresh_expired":
				_, err = s.pool.Exec(ctx, `UPDATE governance_native_sessions SET expires_at=now()-interval '1 second'`)
			case "provider_removed":
				s.SetOIDCProvider("", "")
			}
			if err != nil {
				t.Fatal(err)
			}
			if _, err = s.RefreshNativeLogin(ctx, NativeTokenRequest{Realm: in.Realm, Origin: in.Origin, WindowID: in.WindowID, RefreshToken: tokens.RefreshToken}, "config"); err == nil {
				t.Fatal("revoked refresh revived")
			}
		})
	}
}
