package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/lumo-harness/platform/registry/internal/manifest"
)

func TestScaffoldContractTestsAndBreakingUpgradeDetection(t *testing.T) {
	var out bytes.Buffer
	if err := run([]string{"scaffold", "sample-component"}, &out); err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(t.TempDir(), "old.json")
	if err := os.WriteFile(old, out.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := run([]string{"test", old}, &out); err != nil || !strings.Contains(out.String(), `"validatedExamples": 1`) {
		t.Fatal(err, out.String())
	}
	m, err := load(old)
	if err != nil {
		t.Fatal(err)
	}
	op := m.Contract.Operations["lookup"]
	op.InputSchema = json.RawMessage(`{"type":"string","minLength":2}`)
	m.Contract.Operations["lookup"] = op
	next := filepath.Join(t.TempDir(), "next.json")
	raw, _ := json.Marshal(m)
	_ = os.WriteFile(next, raw, 0600)
	out.Reset()
	if err = run([]string{"diff", old, next}, &out); err == nil || !strings.Contains(out.String(), "input compatibility not proven") {
		t.Fatal("breaking upgrade missed", err, out.String())
	}
	// Widened input plus narrower output preserve existing clients.
	op.InputSchema = json.RawMessage(`{"type":"string"}`)
	m.Contract.Operations["lookup"] = op
	raw, _ = json.Marshal(m)
	_ = os.WriteFile(next, raw, 0600)
	out.Reset()
	if err = run([]string{"diff", old, next}, &out); err != nil {
		t.Fatal(err, out.String())
	}
}
func TestOpenAPIImportValidatesSchemasAndRejectsUnsupportedDefinitions(t *testing.T) {
	raw := []byte(`{"openapi":"3.1.0","paths":{"/items":{"post":{"operationId":"create","x-lumo-scopes":["data:write"],"requestBody":{"content":{"application/json":{"schema":{"type":"string"}}}},"responses":{"200":{"content":{"application/json":{"schema":{"type":"integer"}}}}}}}}}`)
	m, err := importOpenAPI(raw, "sample-component")
	if err != nil {
		t.Fatal(err)
	}
	if m.Contract.Operations["create"].Effect != "write" || m.Contract.Operations["create"].Retry != "never" {
		t.Fatal("unsafe write metadata")
	}
	encoded, _ := json.Marshal(m)
	if _, err = manifest.Parse(encoded); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{strings.Replace(string(raw), `"type":"string"`, `"$ref":"https://untrusted/schema"`, 1), strings.Replace(string(raw), `"x-lumo-scopes":["data:write"],`, "", 1), strings.Replace(string(raw), `"operationId":"create"`, `"operationId":"create","parameters":[{}]`, 1)} {
		if _, err = importOpenAPI([]byte(invalid), "sample-component"); err == nil {
			t.Fatal("unsupported import accepted", invalid)
		}
	}
}

func TestScaffoldBuildsAndRunsExamplesThroughSharedRuntime(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "sample")
	var out bytes.Buffer
	if err := run([]string{"scaffold", "sample-component", directory}, &out); err != nil {
		t.Fatal(err)
	}
	executable := filepath.Join(directory, "payload", "component")
	command := exec.Command(filepath.Join(runtime.GOROOT(), "bin", "go"), "build", "-o", executable, filepath.Join(directory, "component.go"))
	command.Env = append(os.Environ(), "GOTOOLCHAIN=local", "GOWORK=off")
	if data, err := command.CombinedOutput(); err != nil {
		t.Fatal(err, string(data))
	}
	if err := run([]string{"test", filepath.Join(directory, "manifest.json"), filepath.Join(directory, "payload")}, &out); err != nil {
		t.Fatal(err)
	}
	m, err := load(filepath.Join(directory, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	op := m.Contract.Operations["lookup"]
	op.Examples[0].Output = json.RawMessage(`false`)
	m.Contract.Operations["lookup"] = op
	if err = testImplementation(m, filepath.Join(directory, "payload"), false); err == nil {
		t.Fatal("example result mismatch accepted")
	}
	op.Effect = "write"
	m.Contract.Operations["lookup"] = op
	if err = testImplementation(m, filepath.Join(directory, "payload"), false); err == nil || !strings.Contains(err.Error(), "--allow-writes") {
		t.Fatal("write fixture ran without explicit flag", err)
	}
	if err := run([]string{"scaffold", "sample-component", directory}, &out); err == nil {
		t.Fatal("scaffold overwrote existing directory")
	}
}
