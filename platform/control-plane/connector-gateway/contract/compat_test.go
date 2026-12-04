package contract

import (
	"encoding/json"
	"testing"
)

func TestCompatibilityRespectsInputAndOutputVariance(t *testing.T) {
	old := map[string]Operation{"run": {InputSchema: json.RawMessage(`{"type":"object","properties":{"name":{"type":"string"}},"required":["name"],"additionalProperties":false}`), OutputSchema: json.RawMessage(`{"type":"number"}`), Effect: "read", Retry: "same_identity", Scopes: []string{"data:read"}}}
	next := map[string]Operation{"run": old["run"]}
	op := next["run"]
	op.OutputSchema = json.RawMessage(`{"type":"integer"}`)
	next["run"] = op
	if changes := Compare(old, next); len(changes) != 0 {
		t.Fatal(changes)
	}
	op.InputSchema = json.RawMessage(`{"type":"object","properties":{"name":{"type":"string","minLength":3}},"required":["name"],"additionalProperties":false}`)
	next["run"] = op
	if changes := Compare(old, next); len(changes) != 1 {
		t.Fatal("narrower input missed", changes)
	}
	op = old["run"]
	op.Scopes = []string{"data:read", "data:write"}
	op.Effect = "write"
	next["run"] = op
	if changes := Compare(old, next); len(changes) != 2 {
		t.Fatal("effect/permission escalation missed", changes)
	}
}
