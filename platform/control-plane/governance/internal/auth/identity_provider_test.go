package auth

import (
	"strings"
	"testing"
)

func TestIdentityProviderConfigurationSeparatesRealmsAndRejectsTrailingInput(t *testing.T) {
	raw := `[{"realm":"a","issuer":"https://a.idp.example","client_id":"client-a","client_secret_env":"SECRET_A","redirect_url":"https://a.example/auth/oidc/callback","scim_token_env":"SCIM_A","group_roles":{"writers":["writer"]}},{"realm":"b","issuer":"https://b.idp.example","client_id":"client-b","client_secret_env":"SECRET_B","redirect_url":"https://b.example/auth/oidc/callback"}]`
	lookup := func(key string) string {
		if key == "SCIM_A" {
			return strings.Repeat("s", 32)
		}
		return key + "-value"
	}
	values, err := ParseIdentityProviders(raw, lookup)
	if err != nil || len(values) != 2 || values[0].OIDC.ClientSecret == values[1].OIDC.ClientSecret {
		t.Fatalf("config: %v %v", values, err)
	}
	for _, bad := range []string{raw + ` {}`, strings.Replace(raw, `"realm":"b"`, `"realm":"a"`, 1), strings.Replace(raw, `"client_id"`, `"unknown"`, 1)} {
		if _, err := ParseIdentityProviders(bad, lookup); err == nil {
			t.Fatal("accepted invalid configuration")
		}
	}
	if _, err := ParseIdentityProviders(raw, func(string) string { return "short" }); err == nil {
		t.Fatal("short provisioning token")
	}
}
