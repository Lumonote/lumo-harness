package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	ioContract "github.com/lumo-harness/platform/connector-gateway/contract"
	"github.com/lumo-harness/platform/registry/internal/artifactruntime"
	"github.com/lumo-harness/platform/registry/internal/manifest"
)

const sampleImplementation = `package main

import (
 "encoding/json"
 "fmt"
 "io"
 "os"
)

// The runtime validates this envelope against the signed manifest before launch.
func main() {
 var request struct { Operation string ` + "`json:\"operation\"`" + `; Input string ` + "`json:\"input\"`" + ` }
 decoder:=json.NewDecoder(io.LimitReader(os.Stdin,1<<20)); decoder.DisallowUnknownFields()
 if decoder.Decode(&request)!=nil || request.Operation!="lookup" || request.Input=="" { fmt.Fprintln(os.Stderr,"invalid input");os.Exit(1) }
 // Replace this sample lookup with the component's implementation.
 if err:=json.NewEncoder(os.Stdout).Encode(map[string]any{"output":request.Input=="item-1"});err!=nil {os.Exit(1)}
}
`

func scaffoldDirectory(m *manifest.Manifest, directory string, out io.Writer) error {
	m.Runtime = &manifest.Runtime{Type: "process", Entrypoint: "component", Protocol: "stdio-json"}
	// Authoring placeholder only; artifact publishing must replace it with the
	// digest of the built payload before signing or installation can succeed.
	m.PayloadDigest = "sha256:" + strings.Repeat("0", 64)
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	if _, err = manifest.Parse(raw); err != nil {
		return err
	}
	directory, err = filepath.Abs(directory)
	if err != nil {
		return err
	}
	if err = os.Mkdir(directory, 0700); err != nil {
		return fmt.Errorf("new scaffold directory required: %w", err)
	}
	files := map[string]string{
		"manifest.json": string(raw) + "\n",
		"component.go":  sampleImplementation,
		"README.md":     "# " + m.Name + "\n\nBuild and test the sample locally:\n\n```sh\ngo build -o payload/component component.go\ncomponent-contract test manifest.json payload\n```\n\nThe payload binary speaks one stdio-json invocation per process. Keep diagnostics on stderr. Replace publisher, implementation, and the zero payload_digest placeholder with the built payload digest; update schemas and examples, then package/sign the manifest and payload through artifact-publisher. Test writes only against isolated fixtures: runtime contract tests require --allow-writes to execute declared write operations.\n",
	}
	for name, data := range files {
		if err = os.WriteFile(filepath.Join(directory, name), []byte(data), 0600); err != nil {
			return err
		}
	}
	if err = os.Mkdir(filepath.Join(directory, "payload"), 0700); err != nil {
		return err
	}
	return json.NewEncoder(out).Encode(map[string]string{"directory": directory, "manifest": filepath.Join(directory, "manifest.json")})
}

func testImplementation(m *manifest.Manifest, directory string, allowWrites bool) error {
	if m.Runtime == nil || m.Runtime.Protocol != "stdio-json" {
		return errors.New("runtime tests require stdio-json manifest")
	}
	directory, err := filepath.Abs(directory)
	if err != nil {
		return err
	}
	for name, op := range m.Contract.Operations {
		if op.Effect == "write" && !allowWrites {
			return fmt.Errorf("%s is a write: use an isolated fixture and explicitly pass --allow-writes", name)
		}
	}
	spec := artifactruntime.Spec{ID: m.Name + "@" + m.Version, Executable: filepath.Join(directory, m.Runtime.Entrypoint), Dir: directory, LogPath: filepath.Join(directory, "contract-test.log"), Args: m.Runtime.Args, Protocol: m.Runtime.Protocol, Contract: m.Contract}
	for name, op := range m.Contract.Operations {
		for i, example := range op.Examples {
			result, err := artifactruntime.Invoke(context.Background(), spec, artifactruntime.Invocation{Operation: name, Input: example.Input})
			if err != nil {
				return fmt.Errorf("%s example %d: %w", name, i, err)
			}
			if result.Error != nil {
				return fmt.Errorf("%s example %d: unexpected component error %s", name, i, result.Error.Code)
			}
			actual, err := ioContract.Canonical(result.Output)
			if err != nil {
				return err
			}
			expected, err := ioContract.Canonical(example.Output)
			if err != nil {
				return err
			}
			if string(actual) != string(expected) {
				return fmt.Errorf("%s example %d: output differs from contract example", name, i)
			}
		}
	}
	return nil
}
