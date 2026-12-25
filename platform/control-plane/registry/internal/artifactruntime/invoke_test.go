package artifactruntime

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/lumo-harness/platform/registry/internal/manifest"
)

func invocationSpec(t *testing.T, output string) Spec {
	t.Helper()
	dir := t.TempDir()
	executable := filepath.Join(dir, "run")
	script := "#!/bin/sh\nprintf ran >> marker\nprintf '%s' '" + output + "'\n"
	if err := os.WriteFile(executable, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	return Spec{ID: "test@1.0.0", Executable: executable, Dir: dir, LogPath: filepath.Join(dir, "log"), Protocol: "stdio-json", Contract: &manifest.Contract{Version: "lumo.io/v1", Operations: map[string]manifest.ContractOperation{
		"lookup": {InputSchema: json.RawMessage(`{"type":"string"}`), OutputSchema: json.RawMessage(`{"type":"boolean"}`), Scopes: []string{"data:read"}, Effect: "read", Retry: "same_identity", Errors: map[string]json.RawMessage{"unavailable": json.RawMessage(`{"type":"string"}`)}, Examples: []manifest.ContractExample{{Input: json.RawMessage(`"x"`), Output: json.RawMessage(`true`)}}},
	}}}
}
func TestInvocationValidatesInputBeforeExecutionAndBothOutputVariants(t *testing.T) {
	spec := invocationSpec(t, `{"output":true}`)
	if _, err := Invoke(context.Background(), spec, Invocation{Operation: "lookup", Input: json.RawMessage(`12`)}); err == nil {
		t.Fatal("invalid input accepted")
	}
	if _, err := os.Stat(filepath.Join(spec.Dir, "marker")); !os.IsNotExist(err) {
		t.Fatal("invalid input started process", err)
	}
	result, err := Invoke(context.Background(), spec, Invocation{Operation: "lookup", Input: json.RawMessage(`"x"`)})
	if err != nil || string(result.Output) != "true" {
		t.Fatal(result, err)
	}
	if _, err = TestConnection(context.Background(), spec, "lookup"); err != nil {
		t.Fatal(err)
	}
	declared := invocationSpec(t, `{"error":{"code":"unavailable","details":"offline"}}`)
	result, err = Invoke(context.Background(), declared, Invocation{Operation: "lookup", Input: json.RawMessage(`"x"`)})
	if err != nil || result.Error == nil || result.Error.Code != "unavailable" {
		t.Fatal(result, err)
	}
}
func TestInvalidWriteOutputIsUnknownAndNeverAutomaticallyRepeated(t *testing.T) {
	for _, output := range []string{`{"output":"wrong"}`, `{"output":true,"error":{"code":"unavailable","details":"x"}}`, `{"error":{"code":"forged","details":true}}`, `{"output":true} {}`} {
		spec := invocationSpec(t, output)
		op := spec.Contract.Operations["lookup"]
		op.Effect = "write"
		spec.Contract.Operations["lookup"] = op
		_, err := Invoke(context.Background(), spec, Invocation{Operation: "lookup", Input: json.RawMessage(`"x"`)})
		var failure *InvocationError
		if !errors.As(err, &failure) || !failure.Unknown {
			t.Fatal("write uncertainty lost", err)
		}
		marker, _ := os.ReadFile(filepath.Join(spec.Dir, "marker"))
		if string(marker) != "ran" {
			t.Fatal("unexpected dispatch", string(marker))
		}
		if _, err = TestConnection(context.Background(), spec, "lookup"); err == nil {
			t.Fatal("write allowed as connection test")
		}
	}
}
