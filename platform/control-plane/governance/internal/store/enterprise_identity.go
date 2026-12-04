package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	authcrypto "github.com/lumo-harness/platform/governance/internal/auth"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

var ErrDirectoryPrecondition = fmt.Errorf("%w: directory version mismatch", ErrConflict)

const enterpriseIdentityDDL = `
CREATE TABLE IF NOT EXISTS governance_directory_resources (
 realm TEXT NOT NULL, issuer TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('Users','Groups')),
 id TEXT NOT NULL, external_id TEXT NOT NULL, resource JSONB NOT NULL, revision BIGINT NOT NULL DEFAULT 1,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(realm,issuer,kind,id), UNIQUE(realm,issuer,kind,external_id)
);
ALTER TABLE governance_directory_resources ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS governance_directory_role_grants (
 realm TEXT NOT NULL, issuer TEXT NOT NULL, user_id TEXT NOT NULL, role_id TEXT NOT NULL,
 PRIMARY KEY(realm,issuer,user_id,role_id)
);
`

func initEnterpriseIdentitySchema(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, enterpriseIdentityDDL+nativeIdentityDDL)
	return err
}

type DirectoryResource struct {
	Schemas     []string             `json:"schemas"`
	ID          string               `json:"id,omitempty"`
	ExternalID  string               `json:"externalId"`
	UserName    string               `json:"userName,omitempty"`
	DisplayName string               `json:"displayName"`
	Active      *bool                `json:"active,omitempty"`
	Enterprise  *DirectoryEnterprise `json:"urn:ietf:params:scim:schemas:extension:enterprise:2.0:User,omitempty"`
	Members     []DirectoryMember    `json:"members,omitempty"`
	Meta        DirectoryMeta        `json:"meta"`
}
type DirectoryEnterprise struct {
	Department string `json:"department,omitempty"`
}
type DirectoryMember struct {
	Value string `json:"value"`
}
type DirectoryMeta struct {
	ResourceType string    `json:"resourceType"`
	Version      string    `json:"version"`
	LastModified time.Time `json:"lastModified"`
}

func directoryID(realm, issuer, kind, external string) string {
	sum := sha256.Sum256([]byte(realm + "\x00" + issuer + "\x00" + kind + "\x00" + external))
	return "scim_" + hex.EncodeToString(sum[:20])
}
func directoryVersion(revision int64) string { return fmt.Sprintf(`W/"%d"`, revision) }
func scanDirectory(row rowScanner) (DirectoryResource, error) {
	var out DirectoryResource
	var raw []byte
	var revision int64
	var updated time.Time
	err := row.Scan(&raw, &revision, &updated)
	if err != nil {
		return out, err
	}
	err = json.Unmarshal(raw, &out)
	out.Meta.Version = directoryVersion(revision)
	out.Meta.LastModified = updated
	return out, err
}
func (s *Store) DirectoryResource(ctx context.Context, realm, issuer, kind, id string) (DirectoryResource, error) {
	v, e := scanDirectory(s.pool.QueryRow(ctx, `SELECT resource,revision,updated_at FROM governance_directory_resources WHERE realm=$1 AND issuer=$2 AND kind=$3 AND id=$4 AND NOT deleted`, realm, issuer, kind, id))
	if errors.Is(e, pgx.ErrNoRows) {
		e = ErrNotFound
	}
	return v, e
}
func (s *Store) DirectoryResources(ctx context.Context, realm, issuer, kind string) ([]DirectoryResource, error) {
	rows, err := s.pool.Query(ctx, `SELECT resource,revision,updated_at FROM governance_directory_resources WHERE realm=$1 AND issuer=$2 AND kind=$3 AND NOT deleted ORDER BY id LIMIT 10001`, realm, issuer, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DirectoryResource{}
	for rows.Next() {
		v, e := scanDirectory(rows)
		if e != nil {
			return nil, e
		}
		out = append(out, v)
	}
	if len(out) > 10000 {
		return nil, ErrConflict
	}
	return out, rows.Err()
}

// SCIM owns only subjects provisioned by this issuer. It cannot claim a local
// account by matching an email/name, nor remove role grants it did not create.
func (s *Store) WriteDirectoryResource(ctx context.Context, p authcrypto.IdentityProvider, kind, id, expected string, input DirectoryResource, remove bool) (DirectoryResource, error) {
	realm, issuer := p.OIDC.Realm, p.OIDC.Issuer
	if s.oidcProviders[realm] != issuer || p.SCIMToken == "" || (kind != "Users" && kind != "Groups") {
		return input, ErrForbidden
	}
	tx, err := s.beginOrganizationChange(ctx, realm)
	if err != nil {
		return input, err
	}
	defer tx.Rollback(ctx)
	before, err := s.activeAdminCount(ctx, tx, realm)
	if err != nil {
		return input, err
	}
	var prior DirectoryResource
	var revision int64
	if id != "" {
		prior, err = scanDirectory(tx.QueryRow(ctx, `SELECT resource,revision,updated_at FROM governance_directory_resources WHERE realm=$1 AND issuer=$2 AND kind=$3 AND id=$4 AND NOT deleted FOR UPDATE`, realm, issuer, kind, id))
		if errors.Is(err, pgx.ErrNoRows) {
			return input, ErrNotFound
		}
		if err != nil {
			return input, err
		}
		if expected == "" || expected != prior.Meta.Version {
			return input, ErrDirectoryPrecondition
		}
		if err = tx.QueryRow(ctx, `SELECT revision FROM governance_directory_resources WHERE realm=$1 AND issuer=$2 AND kind=$3 AND id=$4 AND NOT deleted`, realm, issuer, kind, id).Scan(&revision); err != nil {
			return input, err
		}
		if remove {
			input = prior
			if kind == "Users" {
				off := false
				input.Active = &off
			} else {
				input.Members = nil
			}
		}
		if input.ExternalID != prior.ExternalID {
			return input, ErrBadRequest
		}
	} else if remove {
		return input, ErrBadRequest
	}
	if strings.TrimSpace(input.ExternalID) == "" || len(input.ExternalID) > 255 || strings.ContainsAny(input.ExternalID, "\x00\r\n") || strings.TrimSpace(input.DisplayName) == "" || len(input.DisplayName) > 240 {
		return input, ErrBadRequest
	}
	if id == "" {
		id = directoryID(realm, issuer, kind, input.ExternalID)
	}
	input.ID = id
	input.Meta.ResourceType = strings.TrimSuffix(kind, "s")
	input.Schemas = []string{"urn:ietf:params:scim:schemas:core:2.0:" + input.Meta.ResourceType}
	if kind == "Users" {
		if input.UserName == "" || len(input.UserName) > 255 || input.Active == nil || len(input.Members) > 0 {
			return input, ErrBadRequest
		}
		dept := ""
		if input.Enterprise != nil {
			dept = input.Enterprise.Department
			input.Schemas = append(input.Schemas, "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User")
		}
		user := domain.User{ID: id, Realm: realm, DisplayName: input.DisplayName, PrimaryDeptID: dept, Source: "scim", Status: "active"}
		if !*input.Active {
			user.Status = "disabled"
		}
		if err = checkUserDepartment(ctx, tx, user); err != nil {
			return input, err
		}
		if revision == 0 {
			// An existing linked subject remains independently managed.
			var linked string
			e := tx.QueryRow(ctx, `SELECT user_id FROM governance_auth_oidc_identities WHERE realm=$1 AND issuer=$2 AND subject=$3`, realm, issuer, input.ExternalID).Scan(&linked)
			if e == nil {
				return input, fmt.Errorf("%w: subject already belongs to an independently managed account", ErrConflict)
			}
			if !errors.Is(e, pgx.ErrNoRows) {
				return input, e
			}
		}
		userWrite, e := tx.Exec(ctx, `INSERT INTO governance_users(realm,id,display_name,primary_dept_id,status,source) VALUES($1,$2,$3,$4,$5,'scim') ON CONFLICT(realm,id) DO UPDATE SET display_name=EXCLUDED.display_name,primary_dept_id=EXCLUDED.primary_dept_id,status=EXCLUDED.status,updated_at=now() WHERE governance_users.source='scim'`, realm, id, user.DisplayName, dept, user.Status)
		if e != nil {
			return input, e
		}
		if userWrite.RowsAffected() != 1 {
			return input, ErrConflict
		}
		identityWrite, e := tx.Exec(ctx, `INSERT INTO governance_auth_oidc_identities(realm,issuer,subject,user_id,username,enabled) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(realm,issuer,subject) DO UPDATE SET username=EXCLUDED.username,enabled=EXCLUDED.enabled WHERE governance_auth_oidc_identities.user_id=EXCLUDED.user_id`, realm, issuer, input.ExternalID, id, input.UserName, *input.Active)
		if e != nil {
			return input, e
		}
		if identityWrite.RowsAffected() != 1 {
			return input, ErrConflict
		}
		if revision > 0 {
			if _, err = tx.Exec(ctx, `DELETE FROM governance_auth_sessions WHERE realm=$1 AND user_id=$2`, realm, id); err != nil {
				return input, err
			}
		}
	} else {
		if len(input.Members) > 1000 || input.UserName != "" || input.Active != nil || input.Enterprise != nil {
			return input, ErrBadRequest
		}
		seen := map[string]bool{}
		for _, m := range input.Members {
			if seen[m.Value] {
				return input, ErrBadRequest
			}
			seen[m.Value] = true
			var exists bool
			if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_directory_resources WHERE realm=$1 AND issuer=$2 AND kind='Users' AND id=$3 AND NOT deleted)`, realm, issuer, m.Value).Scan(&exists); err != nil {
				return input, err
			}
			if !exists {
				return input, ErrBadRequest
			}
		}
	}
	input.Meta.Version = ""
	input.Meta.LastModified = time.Time{}
	raw, _ := json.Marshal(input)
	if revision == 0 {
		_, err = tx.Exec(ctx, `INSERT INTO governance_directory_resources(realm,issuer,kind,id,external_id,resource) VALUES($1,$2,$3,$4,$5,$6)`, realm, issuer, kind, id, input.ExternalID, raw)
	} else {
		_, err = tx.Exec(ctx, `UPDATE governance_directory_resources SET resource=$5,revision=revision+1,updated_at=clock_timestamp() WHERE realm=$1 AND issuer=$2 AND kind=$3 AND id=$4 AND NOT deleted`, realm, issuer, kind, id, raw)
	}
	if isUniqueViolation(err) {
		return input, ErrConflict
	}
	if err != nil {
		return input, err
	}
	if remove {
		if _, err = tx.Exec(ctx, `UPDATE governance_directory_resources SET deleted=true WHERE realm=$1 AND issuer=$2 AND kind=$3 AND id=$4`, realm, issuer, kind, id); err != nil {
			return input, err
		}
	}
	if remove && kind == "Users" {
		// SCIM user deletion also removes references from provisioned groups.
		// Advance group ETags so a stale group write cannot restore membership.
		if _, err = tx.Exec(ctx, `UPDATE governance_directory_resources g SET resource=jsonb_set(g.resource,'{members}',COALESCE((SELECT jsonb_agg(m) FROM jsonb_array_elements(COALESCE(g.resource->'members','[]'::jsonb)) m WHERE m->>'value'<>$3),'[]'::jsonb)),revision=revision+1,updated_at=clock_timestamp() WHERE realm=$1 AND issuer=$2 AND kind='Groups' AND NOT deleted AND EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(g.resource->'members','[]'::jsonb)) m WHERE m->>'value'=$3)`, realm, issuer, id); err != nil {
			return input, err
		}
	}
	if err = s.reconcileDirectoryRoles(ctx, tx, p); err != nil {
		return input, err
	}
	if err = s.preserveActiveAdmin(ctx, tx, realm, before); err != nil {
		return input, err
	}
	event := "user_updated"
	if kind == "Groups" {
		event = "role_updated"
	}
	if err = recordUserAdminEvent(ctx, tx, realm, id, event, "scim:"+issuer, map[string]any{"directory": true, "kind": kind, "external_id": input.ExternalID, "removed": remove, "revision": revision + 1}); err != nil {
		return input, err
	}
	if err = tx.Commit(ctx); err != nil {
		return input, err
	}
	if remove {
		return input, nil
	}
	return s.DirectoryResource(ctx, realm, issuer, kind, id)
}

func (s *Store) reconcileDirectoryRoles(ctx context.Context, tx pgx.Tx, p authcrypto.IdentityProvider) error {
	realm, issuer := p.OIDC.Realm, p.OIDC.Issuer
	desired := map[string][]string{}
	rows, err := tx.Query(ctx, `SELECT resource FROM governance_directory_resources WHERE realm=$1 AND issuer=$2 AND kind='Groups' AND NOT deleted`, realm, issuer)
	if err != nil {
		return err
	}
	for rows.Next() {
		var raw []byte
		var g DirectoryResource
		if err = rows.Scan(&raw); err != nil {
			rows.Close()
			return err
		}
		if err = json.Unmarshal(raw, &g); err != nil {
			rows.Close()
			return err
		}
		for _, m := range g.Members {
			for _, role := range p.GroupRoles[g.ExternalID] {
				if !slices.Contains(desired[m.Value], role) {
					desired[m.Value] = append(desired[m.Value], role)
				}
			}
		}
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	type pair struct{ user, role string }
	owned := []pair{}
	rows, err = tx.Query(ctx, `SELECT user_id,role_id FROM governance_directory_role_grants WHERE realm=$1 AND issuer=$2`, realm, issuer)
	if err != nil {
		return err
	}
	for rows.Next() {
		var x pair
		if err = rows.Scan(&x.user, &x.role); err != nil {
			rows.Close()
			return err
		}
		owned = append(owned, x)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for user := range desired {
		var activeUser bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_directory_resources d JOIN governance_users u ON u.realm=d.realm AND u.id=d.id WHERE d.realm=$1 AND d.issuer=$2 AND d.kind='Users' AND d.id=$3 AND NOT d.deleted AND u.status='active')`, realm, issuer, user).Scan(&activeUser); err != nil {
			return err
		}
		if !activeUser {
			delete(desired, user)
			continue
		}
	}
	changed := map[string]bool{}
	for _, x := range owned {
		if !slices.Contains(desired[x.user], x.role) {
			if _, err = tx.Exec(ctx, `DELETE FROM governance_user_roles WHERE realm=$1 AND user_id=$2 AND role_id=$3 AND granted_by=$4`, realm, x.user, x.role, "scim:"+issuer); err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `DELETE FROM governance_directory_role_grants WHERE realm=$1 AND issuer=$2 AND user_id=$3 AND role_id=$4`, realm, issuer, x.user, x.role); err != nil {
				return err
			}
			changed[x.user] = true
		}
	}
	for user, roles := range desired {
		for _, role := range roles {
			var active bool
			if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_roles WHERE realm=$1 AND id=$2 AND status='active')`, realm, role).Scan(&active); err != nil {
				return err
			}
			if !active {
				return fmt.Errorf("%w: mapped role must exist and be active", ErrBadRequest)
			}
			tag, e := tx.Exec(ctx, `INSERT INTO governance_user_roles(realm,user_id,role_id,granted_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, realm, user, role, "scim:"+issuer)
			if e != nil {
				return e
			}
			if tag.RowsAffected() > 0 {
				changed[user] = true
				if _, err = tx.Exec(ctx, `INSERT INTO governance_directory_role_grants(realm,issuer,user_id,role_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, realm, issuer, user, role); err != nil {
					return err
				}
			}
		}
	}
	for user := range changed {
		if _, err = tx.Exec(ctx, `DELETE FROM governance_auth_sessions WHERE realm=$1 AND user_id=$2`, realm, user); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) ReconcileDirectoryProvider(ctx context.Context, p authcrypto.IdentityProvider) error {

	tx, err := s.beginOrganizationChange(ctx, p.OIDC.Realm)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	before, err := s.activeAdminCount(ctx, tx, p.OIDC.Realm)
	if err != nil {
		return err
	}
	if err = s.reconcileDirectoryRoles(ctx, tx, p); err != nil {
		return err
	}
	if err = s.preserveActiveAdmin(ctx, tx, p.OIDC.Realm, before); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
