package auth

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
)

// IdentityProvider is deployment-owned. Secrets are resolved from the existing
// secret-injection environment, never accepted through an administrative API.
type IdentityProvider struct {
	OIDC       OIDCConfig          `json:"oidc"`
	SCIMToken  string              `json:"-"`
	GroupRoles map[string][]string `json:"group_roles,omitempty"`
}

type identityProviderInput struct {
	Realm             string              `json:"realm"`
	Issuer            string              `json:"issuer"`
	ClientID          string              `json:"client_id"`
	ClientSecretEnv   string              `json:"client_secret_env"`
	RedirectURL       string              `json:"redirect_url"`
	DepartmentClaim   string              `json:"department_claim,omitempty"`
	DefaultDepartment string              `json:"default_department,omitempty"`
	AllowSignup       bool                `json:"allow_signup,omitempty"`
	AllowLoopbackHTTP bool                `json:"allow_loopback_http,omitempty"`
	SCIMTokenEnv      string              `json:"scim_token_env,omitempty"`
	GroupRoles        map[string][]string `json:"group_roles,omitempty"`
}

func ParseIdentityProviders(raw string, lookup func(string) string) ([]IdentityProvider, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var values []identityProviderInput
	d := json.NewDecoder(strings.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(&values); err != nil {
		return nil, errors.New("invalid identity provider configuration")
	}
	if d.Decode(new(any)) != io.EOF {
		return nil, errors.New("trailing identity provider configuration")
	}
	if len(values) > 100 {
		return nil, errors.New("too many identity providers")
	}
	out := make([]IdentityProvider, 0, len(values))
	for _, v := range values {
		if v.ClientSecretEnv == "" {
			return nil, errors.New("client_secret_env is required")
		}
		p := IdentityProvider{OIDC: OIDCConfig{Realm: v.Realm, Issuer: v.Issuer, ClientID: v.ClientID, ClientSecret: lookup(v.ClientSecretEnv), RedirectURL: v.RedirectURL, DepartmentClaim: v.DepartmentClaim, DefaultDepartment: v.DefaultDepartment, AllowSignup: v.AllowSignup, AllowLoopbackHTTP: v.AllowLoopbackHTTP}, GroupRoles: v.GroupRoles}
		if v.SCIMTokenEnv != "" {
			p.SCIMToken = lookup(v.SCIMTokenEnv)
			if len(p.SCIMToken) < 32 {
				return nil, errors.New("SCIM token requires at least 32 bytes")
			}
		}
		out = append(out, p)
	}
	return out, ValidateIdentityProviders(out, OIDCConfig{})
}

func ValidateIdentityProviders(values []IdentityProvider, legacy OIDCConfig) error {
	seen := map[string]bool{}
	if legacy.Enabled() {
		if err := legacy.Validate(); err != nil {
			return err
		}
		seen[legacy.Realm] = true
	}
	for _, p := range values {
		if !p.OIDC.Enabled() {
			return errors.New("identity provider issuer is required")
		}
		if err := p.OIDC.Validate(); err != nil {
			return err
		}
		if seen[p.OIDC.Realm] {
			return errors.New("duplicate realm identity provider")
		}
		seen[p.OIDC.Realm] = true
		if p.SCIMToken != "" && len(p.SCIMToken) < 32 {
			return errors.New("SCIM token requires at least 32 bytes")
		}
		for group, roles := range p.GroupRoles {
			if strings.TrimSpace(group) == "" || len(group) > 255 || len(roles) > 100 {
				return errors.New("invalid group mapping")
			}
			if p.SCIMToken == "" {
				return errors.New("group mappings require SCIM")
			}
			for _, role := range roles {
				if strings.TrimSpace(role) != role || role == "" || len(role) > 160 {
					return fmt.Errorf("invalid group role mapping")
				}
			}
		}
	}
	return nil
}
