package store

import (
	"context"
	"errors"
	authcrypto "github.com/lumo-harness/platform/governance/internal/auth"
	"testing"
	"time"
)

func TestDirectoryRoleChangesRevokeSessionsAndPreserveManualGrants(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	p := authcrypto.IdentityProvider{OIDC: authcrypto.OIDCConfig{Realm: "realm", Issuer: "https://issuer.example"}, SCIMToken: "12345678901234567890123456789012ab", GroupRoles: map[string][]string{"writers": {"writer", "manual"}}}
	s.SetOIDCProvider(p.OIDC.Issuer, p.OIDC.Realm)
	if _, e := s.pool.Exec(ctx, `INSERT INTO governance_roles(realm,id,name,status) VALUES('realm','writer','Writer','active'),('realm','manual','Manual','active')`); e != nil {
		t.Fatal(e)
	}
	active := true
	u, err := s.WriteDirectoryResource(ctx, p, "Users", "", "", DirectoryResource{ExternalID: "sub-1", UserName: "alice", DisplayName: "Alice", Active: &active}, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, e := s.pool.Exec(ctx, `INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES('realm',$1,'manual','manager')`, u.ID); e != nil {
		t.Fatal(e)
	}
	g, err := s.WriteDirectoryResource(ctx, p, "Groups", "", "", DirectoryResource{ExternalID: "writers", DisplayName: "Writers", Members: []DirectoryMember{{Value: u.ID}}}, false)
	if err != nil {
		t.Fatal(err)
	}
	login, err := s.CompleteOIDCLogin(ctx, p.OIDC, authcrypto.OIDCIdentity{Subject: "sub-1", Username: "alice", DisplayName: "Alice", ExpiresAt: time.Now().Add(time.Hour)}, "", time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if len(login.Principal.Roles) != 2 {
		t.Fatalf("roles %v", login.Principal.Roles)
	}
	g.Members = nil
	updated, err := s.WriteDirectoryResource(ctx, p, "Groups", g.ID, g.Meta.Version, g, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, e := s.Session(ctx, login.Token); e == nil {
		t.Fatal("role removal retained session")
	}
	if _, e := s.WriteDirectoryResource(ctx, p, "Groups", g.ID, g.Meta.Version, g, false); !errors.Is(e, ErrConflict) {
		t.Fatalf("stale ETag: %v", e)
	}
	var roles []string
	if e := s.pool.QueryRow(ctx, `SELECT array_agg(role_id ORDER BY role_id) FROM governance_user_roles WHERE realm='realm' AND user_id=$1`, u.ID).Scan(&roles); e != nil || len(roles) != 1 || roles[0] != "manual" {
		t.Fatalf("manual role lost %v %v", roles, e)
	}
	if updated.Meta.Version == g.Meta.Version {
		t.Fatal("version did not advance")
	}
	u, err = s.WriteDirectoryResource(ctx, p, "Users", u.ID, u.Meta.Version, u, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, e := s.CompleteOIDCLogin(ctx, p.OIDC, authcrypto.OIDCIdentity{Subject: "sub-1", ExpiresAt: time.Now().Add(time.Hour)}, "", time.Hour); !errors.Is(e, ErrInvalidLogin) {
		t.Fatalf("disabled user login: %v", e)
	}
	other := p
	other.OIDC.Realm = "other"
	s.SetOIDCProvider(other.OIDC.Issuer, "other")
	if _, e := s.DirectoryResource(ctx, "other", p.OIDC.Issuer, "Users", u.ID); !errors.Is(e, ErrNotFound) {
		t.Fatalf("cross realm resource: %v", e)
	}
}

func TestDirectoryRestartMappingDepartmentAndDeletedMemberRevocation(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	p := authcrypto.IdentityProvider{OIDC: authcrypto.OIDCConfig{Realm: "realm", Issuer: "https://idp.example"}, SCIMToken: "12345678901234567890123456789012ab", GroupRoles: map[string][]string{"group": {"reader"}}}
	s.SetOIDCProvider(p.OIDC.Issuer, p.OIDC.Realm)
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_roles(realm,id,name,status) VALUES('realm','reader','Reader','active'); INSERT INTO governance_departments(realm,id,name,status,path,level) VALUES('realm','d1','One','active','/d1',1),('realm','d2','Two','active','/d2',1)`); err != nil {
		t.Fatal(err)
	}
	active := true
	u, err := s.WriteDirectoryResource(ctx, p, "Users", "", "", DirectoryResource{ExternalID: "sub", UserName: "user", DisplayName: "User", Active: &active, Enterprise: &DirectoryEnterprise{Department: "d1"}}, false)
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.WriteDirectoryResource(ctx, p, "Groups", "", "", DirectoryResource{ExternalID: "group", DisplayName: "Group", Members: []DirectoryMember{{Value: u.ID}}}, false)
	if err != nil {
		t.Fatal(err)
	}
	login := func() LoginResult {
		t.Helper()
		x, e := s.CompleteOIDCLogin(ctx, p.OIDC, authcrypto.OIDCIdentity{Subject: "sub", ExpiresAt: time.Now().Add(time.Hour)}, "", time.Hour)
		if e != nil {
			t.Fatal(e)
		}
		return x
	}
	session := login()
	u.Enterprise.Department = "d2"
	u, err = s.WriteDirectoryResource(ctx, p, "Users", u.ID, u.Meta.Version, u, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Session(ctx, session.Token); err == nil {
		t.Fatal("department update retained old session")
	}
	next := login()
	if next.Principal.PrimaryDeptID != "d2" {
		t.Fatalf("department %v", next.Principal)
	}
	// A process restart with a changed operator mapping revokes earlier grants.
	fresh := New(s.pool)
	fresh.SetOIDCProvider(p.OIDC.Issuer, p.OIDC.Realm)
	p.GroupRoles = nil
	if err = fresh.ReconcileDirectoryProvider(ctx, p); err != nil {
		t.Fatal(err)
	}
	if _, err = fresh.Session(ctx, next.Token); err == nil {
		t.Fatal("configuration reload retained role session")
	}
	p.GroupRoles = map[string][]string{"group": {"reader"}}
	if err = fresh.ReconcileDirectoryProvider(ctx, p); err != nil {
		t.Fatal(err)
	}
	if _, err = fresh.WriteDirectoryResource(ctx, p, "Users", u.ID, u.Meta.Version, u, true); err != nil {
		t.Fatal(err)
	}
	var grants int
	if err = s.pool.QueryRow(ctx, `SELECT count(*) FROM governance_user_roles WHERE realm='realm' AND user_id=$1`, u.ID).Scan(&grants); err != nil || grants != 0 {
		t.Fatalf("deleted user grants=%d err=%v", grants, err)
	}
	if _, err = fresh.DirectoryResource(ctx, "realm", p.OIDC.Issuer, "Users", u.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("tombstone: %v", err)
	}
	if _, err = fresh.WriteDirectoryResource(ctx, p, "Users", "", "", u, false); !errors.Is(err, ErrConflict) {
		t.Fatalf("resurrection: %v", err)
	}
}

func TestDirectoryDoesNotClaimCollidingIndependentAccount(t *testing.T) {
	s := taskTestStore(t)
	ctx := context.Background()
	p := authcrypto.IdentityProvider{OIDC: authcrypto.OIDCConfig{Realm: "realm", Issuer: "https://issuer.example"}, SCIMToken: "12345678901234567890123456789012ab"}
	s.SetOIDCProvider(p.OIDC.Issuer, p.OIDC.Realm)
	id := directoryID("realm", p.OIDC.Issuer, "Users", "subject")
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name,status,source) VALUES('realm',$1,'Independent','active','local')`, id); err != nil {
		t.Fatal(err)
	}
	active := true
	if _, err := s.WriteDirectoryResource(ctx, p, "Users", "", "", DirectoryResource{ExternalID: "subject", UserName: "name", DisplayName: "SCIM", Active: &active}, false); !errors.Is(err, ErrConflict) {
		t.Fatalf("independent account claimed: %v", err)
	}
	var name string
	var count int
	if err := s.pool.QueryRow(ctx, `SELECT display_name FROM governance_users WHERE realm='realm' AND id=$1`, id).Scan(&name); err != nil || name != "Independent" {
		t.Fatalf("profile overwritten: %s %v", name, err)
	}
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM governance_auth_oidc_identities WHERE realm='realm' AND user_id=$1`, id).Scan(&count); err != nil || count != 0 {
		t.Fatalf("identity attached: %d %v", count, err)
	}
}
