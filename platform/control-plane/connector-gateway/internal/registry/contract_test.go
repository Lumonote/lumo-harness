package registry

import (
	"encoding/json"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"strings"
	"testing"
)

func TestOperationContractValidation(t *testing.T) {
	valid := func() domain.Connector {
		return domain.Connector{ID: "sample", Realm: "r", Name: "sample", Protocol: domain.ProtocolREST, BaseURL: "https://api.example.test", Auth: domain.Auth{Kind: domain.AuthNone}, Roles: []string{"operator"}, Operations: map[string]domain.Operation{
			"create": {Name: "create", Method: "POST", Path: "/create", Write: true, InputSchema: json.RawMessage(`{"type":"string"}`), OutputSchema: json.RawMessage(`{"type":"boolean"}`), Examples: []domain.OperationExample{{Input: json.RawMessage(`"item"`), Output: json.RawMessage(`true`)}}, Idempotency: &domain.ProviderIdempotency{Header: "Idempotency-Key", RetentionSeconds: 60}, ResultQuery: &domain.ResultQuery{Operation: "lookup", KeyParameter: "key", ResourceIDPointer: "/id"}},
			"lookup": {Name: "lookup", Method: "GET", Path: "/lookup", AllowedQuery: []string{"key"}},
		}}
	}
	if err := Validate(valid()); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*domain.Operation){
		"example": func(o *domain.Operation) { o.Examples[0].Input = json.RawMessage(`123`) },
		"role":    func(o *domain.Operation) { o.Roles = []string{"root"} },
		"header":  func(o *domain.Operation) { o.Idempotency.Header = "Authorization" },
		"query":   func(o *domain.Operation) { o.ResultQuery.Operation = "create" },
		"error": func(o *domain.Operation) {
			o.ErrorSchemas = map[string]json.RawMessage{"200": json.RawMessage(`{"type":"string"}`)}
		},
		"retry": func(o *domain.Operation) { o.Retry = "unlimited" },
	} {
		t.Run(name, func(t *testing.T) {
			c := valid()
			op := c.Operations["create"]
			mutate(&op)
			c.Operations["create"] = op
			if err := Validate(c); err == nil {
				t.Fatal("invalid contract accepted")
			}
		})
	}
}

func TestProviderIdempotencyHeaderCannotOverlapAuthentication(t *testing.T) {
	for _, header := range []string{"Idempotency-Key", "X-Idempotency-Key"} {
		c := domain.Connector{ID: "sample", Realm: "r", Name: "sample", Protocol: domain.ProtocolREST, BaseURL: "https://api.example.test", Auth: domain.Auth{Kind: domain.AuthHeader, CredentialRef: "test-reference", HeaderName: strings.ToLower(header)}, Roles: []string{"operator"}, Operations: map[string]domain.Operation{"create": {Name: "create", Method: "POST", Path: "/create", Write: true, Idempotency: &domain.ProviderIdempotency{Header: header, RetentionSeconds: 60}}}}
		if err := Validate(c); err == nil || !strings.Contains(err.Error(), "conflicts with authentication") {
			t.Fatal("case-insensitive credential collision accepted", header, err)
		}
		c.Auth.HeaderName = "X-API-Key"
		if err := Validate(c); err != nil {
			t.Fatal("separate authentication header rejected", header, err)
		}
	}
}
