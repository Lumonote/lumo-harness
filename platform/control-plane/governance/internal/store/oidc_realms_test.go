package store

import (
	"context"
	authcrypto "github.com/lumo-harness/platform/governance/internal/auth"
	"testing"
	"time"
)

func TestOIDCProvidersIsolateRealmsAndRevokeRemovedProvider(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	s.SetOIDCProvider("https://a.example", "a")
	s.SetOIDCProvider("https://b.example", "b")
	login := func(realm, issuer string) LoginResult {
		t.Helper()
		result, err := s.CompleteOIDCLogin(ctx, authcrypto.OIDCConfig{Realm: realm, Issuer: issuer, AllowSignup: true}, authcrypto.OIDCIdentity{Subject: "same-subject", Username: "same-user", DisplayName: "Name", ExpiresAt: time.Now().Add(time.Hour)}, "127.0.0.1", time.Hour)
		if err != nil {
			t.Fatalf("login realm %s: %v", realm, err)
		}
		return result
	}
	a, b := login("a", "https://a.example"), login("b", "https://b.example")
	if a.Principal.Realm != "a" || b.Principal.Realm != "b" || a.Principal.UserID == b.Principal.UserID {
		t.Fatal("realm identities mixed")
	}
	if _, err := s.Session(ctx, a.Token); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CompleteOIDCLogin(ctx, authcrypto.OIDCConfig{Realm: "a", Issuer: "https://b.example", AllowSignup: true}, authcrypto.OIDCIdentity{Subject: "same-subject", DisplayName: "Name", ExpiresAt: time.Now().Add(time.Hour)}, "", time.Hour); err == nil {
		t.Fatal("cross issuer login accepted")
	}
	s.SetOIDCProvider("", "")
	s.SetOIDCProvider("https://b.example", "b")
	if _, err := s.Session(ctx, a.Token); err == nil {
		t.Fatal("removed provider session still valid")
	}
	if _, err := s.Session(ctx, b.Token); err != nil {
		t.Fatal(err)
	}
}
