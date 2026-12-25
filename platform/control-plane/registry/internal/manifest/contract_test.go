package manifest_test

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/registry/internal/manifest"
)

func contractManifest(t *testing.T) map[string]any {
	t.Helper()
	var value map[string]any
	if err := json.Unmarshal(good(), &value); err != nil {
		t.Fatal(err)
	}
	value["contract"] = map[string]any{"version": "lumo.io/v1", "operations": map[string]any{
		"create": map[string]any{
			"inputSchema":  map[string]any{"type": "object", "properties": map[string]any{"title": map[string]any{"type": "string", "minLength": 1, "maxLength": 100}}, "required": []string{"title"}, "additionalProperties": false},
			"outputSchema": map[string]any{"type": "integer"}, "scopes": []string{"kb:query"}, "effect": "write", "retry": "same_identity", "resultQuery": "find",
			"examples": []any{map[string]any{"input": map[string]any{"title": "issue"}, "output": 42}},
		},
		"find":   map[string]any{"inputSchema": map[string]any{"type": "integer"}, "outputSchema": map[string]any{"type": "boolean"}, "scopes": []string{"kb:query"}, "effect": "read", "retry": "same_identity"},
		"cancel": map[string]any{"inputSchema": map[string]any{"type": "integer"}, "outputSchema": map[string]any{"type": "null"}, "scopes": []string{"kb:query"}, "effect": "write", "retry": "never", "compensates": "create"},
	}}
	return value
}

func TestComponentContractIsAcceptedAndPreservedByStrictParser(t *testing.T) {
	value := contractManifest(t)
	raw, _ := json.Marshal(value)
	m, err := manifest.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	if m.Contract == nil || m.Contract.Version != "lumo.io/v1" || len(m.Contract.Operations) != 3 || m.Contract.Operations["cancel"].Compensates != "create" {
		t.Fatalf("lost signed contract %+v", m.Contract)
	}
	if m.Contract.Operations["create"].ResultQuery != "find" || len(m.Contract.Operations["create"].Examples) != 1 {
		t.Fatal("metadata lost")
	}
}

func TestComponentContractRejectsUnusableOrAmbiguousDefinitions(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(map[string]any, map[string]any, map[string]any)
		want   string
	}{
		{"other kind", func(m, c, o map[string]any) { m["kind"] = "Skill" }, "仅允许 Component"},
		{"unknown version", func(m, c, o map[string]any) { c["version"] = "lumo.io/v2" }, "version"},
		{"missing operations", func(m, c, o map[string]any) { delete(c, "operations") }, "operations"},
		{"missing input", func(m, c, o map[string]any) { delete(o, "inputSchema") }, "inputSchema"},
		{"missing output", func(m, c, o map[string]any) { delete(o, "outputSchema") }, "outputSchema"},
		{"external ref", func(m, c, o map[string]any) {
			o["inputSchema"] = map[string]any{"type": "object", "$ref": "https://example.com/schema"}
		}, "inputSchema"},
		{"scope escalation", func(m, c, o map[string]any) { o["scopes"] = []string{"admin:write"} }, "scopes"},
		{"duplicate scope", func(m, c, o map[string]any) { o["scopes"] = []string{"kb:query", "kb:query"} }, "scopes"},
		{"implicit retry", func(m, c, o map[string]any) { delete(o, "retry") }, "retry"},
		{"automatic retry", func(m, c, o map[string]any) { o["retry"] = "always" }, "retry"},
		{"missing effect", func(m, c, o map[string]any) { delete(o, "effect") }, "effect"},
		{"query writes", func(m, c, o map[string]any) { o["resultQuery"] = "cancel" }, "resultQuery"},
		{"self compensation", func(m, c, o map[string]any) { o["compensates"] = "create" }, "compensates"},
		{"unknown metadata", func(m, c, o map[string]any) { o["executeCode"] = "unsafe" }, "executeCode"},
		{"bad example", func(m, c, o map[string]any) {
			o["examples"] = []any{map[string]any{"input": map[string]any{"title": 12}, "output": 42}}
		}, "examples[0].input"},
		{"missing example input", func(m, c, o map[string]any) { o["examples"] = []any{map[string]any{"output": 42}} }, "examples[0]"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			value := contractManifest(t)
			c := value["contract"].(map[string]any)
			op := c["operations"].(map[string]any)["create"].(map[string]any)
			tc.change(value, c, op)
			raw, _ := json.Marshal(value)
			_, err := manifest.Parse(raw)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("expected %q, got %v", tc.want, err)
			}
		})
	}
}

func TestManifestRejectsDuplicateKeysAndTrailingJSON(t *testing.T) {
	for _, raw := range []string{string(good()) + ` {}`, strings.Replace(string(good()), `"kind": "Component"`, `"kind":"Skill","kind":"Component"`, 1)} {
		if _, err := manifest.Parse([]byte(raw)); err == nil {
			t.Fatal("accepted ambiguous signed manifest")
		}
	}
}

func TestComponentContractSchemaFieldsMatchParser(t *testing.T) {
	raw, err := os.ReadFile("../../../../shared/manifests/component.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema map[string]any
	if err = json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	contract := schema["properties"].(map[string]any)["contract"].(map[string]any)
	operation := contract["properties"].(map[string]any)["operations"].(map[string]any)["additionalProperties"].(map[string]any)
	for _, pair := range []struct {
		typ    reflect.Type
		schema map[string]any
	}{{reflect.TypeOf(manifest.Contract{}), contract}, {reflect.TypeOf(manifest.ContractOperation{}), operation}} {
		properties := pair.schema["properties"].(map[string]any)
		if len(properties) != pair.typ.NumField() {
			t.Fatalf("schema properties drift: %+v", properties)
		}
		for i := 0; i < pair.typ.NumField(); i++ {
			key := strings.Split(pair.typ.Field(i).Tag.Get("json"), ",")[0]
			if _, ok := properties[key]; !ok {
				t.Fatalf("schema missing %s", key)
			}
		}
	}
}
