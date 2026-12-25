package contract

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestContractValidatesNestedPayloadAndRejectsUnknownSchemaKeywords(t *testing.T) {
	schema := json.RawMessage(`{"type":"object","properties":{"items":{"type":"array","items":{"type":"integer"},"maxItems":2}},"required":["items"],"additionalProperties":false}`)
	if err := Validate(schema, json.RawMessage(`{"items":[1,2]}`)); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{`{}`, `{"items":[1,"2"]}`, `{"items":[1,2,3]}`, `{"items":[],"secret":true}`, `{"items":[],"items":["bad"]}`} {
		if Validate(schema, json.RawMessage(body)) == nil {
			t.Fatalf("accepted invalid payload %s", body)
		}
	}
	for _, raw := range []string{`{"type":"object","$ref":"https://example.com/schema"}`, `{"type":"string","pattern":".*"}`, `{"type":"array"}`, `{"type":"string","minLength":-1}`} {
		if Check(json.RawMessage(raw)) == nil {
			t.Fatalf("accepted unsupported schema %s", raw)
		}
	}
	if err := Validate(nil, nil); err != nil {
		t.Fatal("legacy operations must remain valid", err)
	}
}

func TestCanonicalJSONIsOrderIndependentAndBounded(t *testing.T) {
	a, err := Canonical(json.RawMessage(`{"b":2,"a":{"z":1,"x":1.00}}`))
	if err != nil {
		t.Fatal(err)
	}
	b, err := Canonical(json.RawMessage(` {"a":{"x":1e0,"z":1},"b":2} `))
	if err != nil {
		t.Fatal(err)
	}
	if string(a) != string(b) {
		t.Fatalf("canonical mismatch %s %s", a, b)
	}
	for _, raw := range []string{`{"a":1,"a":2}`, `{} {}`, strings.Repeat("[", 66) + "0" + strings.Repeat("]", 66)} {
		if _, err := Canonical(json.RawMessage(raw)); err == nil {
			t.Fatalf("accepted ambiguous or unbounded JSON %s", raw)
		}
	}
}

func TestDecimalIntegerSchemaBoundsAreNotRewrittenAsExponentTokens(t *testing.T) {
	schema := json.RawMessage(`{"type":"string","minLength":10,"maxLength":100}`)
	if err := Validate(schema, json.RawMessage(`"abcdefghij"`)); err != nil {
		t.Fatal(err)
	}
	if err := Validate(schema, json.RawMessage(`"short"`)); err == nil {
		t.Fatal("short string accepted")
	}
}

func TestSchemaRejectsQuotedBoundsNullKeywordsAndImpossibleEnums(t *testing.T) {
	for _, raw := range []string{
		`{"type":"number","minimum":"invalid"}`,
		`{"type":"number","maximum":"1e99999999"}`,
		`{"type":"string","maxLength":null}`,
		`{"type":"array","items":null}`,
		`{"type":"integer","enum":["wrong"]}`,
		`{"type":"integer","enum":[1,1.0]}`,
		`{"type":"string","minLength":3,"enum":["x"]}`,
	} {
		if err := Check(json.RawMessage(raw)); err == nil {
			t.Fatalf("accepted invalid contract %s", raw)
		}
	}
}
