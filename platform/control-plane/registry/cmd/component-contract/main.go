// component-contract is the local authoring and verification tool for signed
// Component contracts. It never publishes or executes imported OpenAPI URLs.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"

	ioContract "github.com/lumo-harness/platform/connector-gateway/contract"
	"github.com/lumo-harness/platform/registry/internal/manifest"
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func load(path string) (*manifest.Manifest, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	m, err := manifest.Parse(raw)
	if err == nil && m.Contract == nil {
		return nil, errors.New("component contract required")
	}
	return m, err
}
func operations(m *manifest.Manifest) map[string]ioContract.Operation {
	out := map[string]ioContract.Operation{}
	for name, op := range m.Contract.Operations {
		out[name] = ioContract.Operation{InputSchema: op.InputSchema, OutputSchema: op.OutputSchema, Scopes: op.Scopes, Effect: op.Effect, Retry: op.Retry, Compensates: op.Compensates, ResultQuery: op.ResultQuery, Errors: op.Errors}
	}
	return out
}
func run(args []string, out io.Writer) error {
	if len(args) == 0 {
		return errors.New("usage: component-contract {scaffold|check|test|diff|import-openapi} ...")
	}
	encode := func(value any) error { e := json.NewEncoder(out); e.SetIndent("", "  "); return e.Encode(value) }
	switch args[0] {
	case "scaffold":
		if len(args) != 2 && len(args) != 3 {
			return errors.New("scaffold requires component-name [new-directory]")
		}
		m := skeleton(args[1])
		raw, _ := json.Marshal(m)
		if _, err := manifest.Parse(raw); err != nil {
			return err
		}
		if len(args) == 3 {
			return scaffoldDirectory(m, args[2], out)
		}
		return encode(m)
	case "check", "test":
		if len(args) < 2 || len(args) > 4 || args[0] == "check" && len(args) != 2 || len(args) == 4 && args[3] != "--allow-writes" {
			return errors.New("check requires manifest.json; test accepts manifest.json [payload-directory [--allow-writes]]")
		}
		m, err := load(args[1])
		if err != nil {
			return err
		}
		count := 0
		for name, op := range m.Contract.Operations {
			count += len(op.Examples)
			if args[0] == "test" && len(op.Examples) == 0 {
				return fmt.Errorf("%s requires a contract example", name)
			}
		}
		if len(args) >= 3 {
			if err := testImplementation(m, args[2], len(args) == 4); err != nil {
				return err
			}
		}
		return encode(map[string]any{"valid": true, "operations": len(m.Contract.Operations), "validatedExamples": count, "executedExamples": len(args) >= 3})
	case "diff":
		if len(args) != 3 {
			return errors.New("diff requires old.json new.json")
		}
		old, err := load(args[1])
		if err != nil {
			return err
		}
		next, err := load(args[2])
		if err != nil {
			return err
		}
		issues := ioContract.Compare(operations(old), operations(next))
		if old.Name != next.Name {
			issues = append(issues, "component identity changed")
		}
		if err = encode(map[string]any{"compatible": len(issues) == 0, "changes": issues}); err != nil {
			return err
		}
		if len(issues) > 0 {
			return errors.New("breaking or unproven compatibility changes")
		}
		return nil
	case "import-openapi":
		if len(args) != 3 {
			return errors.New("import-openapi requires input.json component-name")
		}
		raw, err := os.ReadFile(args[1])
		if err != nil {
			return err
		}
		m, err := importOpenAPI(raw, args[2])
		if err != nil {
			return err
		}
		return encode(m)
	default:
		return errors.New("unknown component-contract command")
	}
}
func skeleton(name string) *manifest.Manifest {
	return &manifest.Manifest{APIVersion: manifest.APIVersion, Kind: manifest.KindComponent, Name: name, Version: "0.1.0", Publisher: "replace-me", Scopes: []string{"data:read"}, Contract: &manifest.Contract{Version: "lumo.io/v1", Operations: map[string]manifest.ContractOperation{
		"lookup": {InputSchema: json.RawMessage(`{"type":"string","minLength":1}`), OutputSchema: json.RawMessage(`{"type":"boolean"}`), Scopes: []string{"data:read"}, Effect: "read", Retry: "same_identity", Examples: []manifest.ContractExample{{Input: json.RawMessage(`"item-1"`), Output: json.RawMessage(`true`)}}},
	}}}
}

type media struct {
	Schema json.RawMessage `json:"schema"`
}
type apiOperation struct {
	Ref         string                     `json:"$ref"`
	OperationID string                     `json:"operationId"`
	Parameters  []json.RawMessage          `json:"parameters"`
	Scopes      []string                   `json:"x-lumo-scopes"`
	Examples    []manifest.ContractExample `json:"x-lumo-examples"`
	Security    []json.RawMessage          `json:"security"`
	RequestBody struct {
		Content map[string]media `json:"content"`
		Ref     string           `json:"$ref"`
	} `json:"requestBody"`
	Responses map[string]struct {
		Content map[string]media `json:"content"`
		Ref     string           `json:"$ref"`
	} `json:"responses"`
}

func importOpenAPI(raw []byte, name string) (*manifest.Manifest, error) {
	if _, err := ioContract.Canonical(raw); err != nil {
		return nil, err
	}
	var doc struct {
		OpenAPI  string                                `json:"openapi"`
		Paths    map[string]map[string]json.RawMessage `json:"paths"`
		Security []json.RawMessage                     `json:"security"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	if !strings.HasPrefix(doc.OpenAPI, "3.") {
		return nil, errors.New("OpenAPI 3 JSON required")
	}
	if len(doc.Security) > 0 {
		return nil, errors.New("OpenAPI security requires explicit adapter/authentication review before contract import")
	}
	m := skeleton(name)
	m.Contract.Operations = map[string]manifest.ContractOperation{}
	scopeSet := map[string]bool{}
	for path, items := range doc.Paths {
		for method, data := range items {
			if strings.Contains(path, "{") {
				return nil, fmt.Errorf("%s: path placeholders require explicit conversion", path)
			}
			if method == "parameters" || method == "$ref" {
				return nil, fmt.Errorf("%s: path parameters/references require explicit conversion", path)
			}
			if method != "get" && method != "post" && method != "put" && method != "patch" && method != "delete" && method != "head" {
				continue
			}
			var op apiOperation
			if err := json.Unmarshal(data, &op); err != nil {
				return nil, err
			}
			if op.OperationID == "" || len(op.Parameters) > 0 || op.RequestBody.Ref != "" || op.Ref != "" {
				return nil, fmt.Errorf("%s: operationId required; parameters/references are unsupported", path)
			}
			if len(op.Security) > 0 {
				return nil, errors.New("operation security requires explicit adapter/authentication review")
			}
			if _, exists := m.Contract.Operations[op.OperationID]; exists {
				return nil, errors.New("duplicate operationId")
			}
			if len(op.Scopes) == 0 {
				return nil, fmt.Errorf("%s: x-lumo-scopes must declare reviewed permissions", op.OperationID)
			}
			input := json.RawMessage(`{"type":"null"}`)
			if len(op.RequestBody.Content) > 0 {
				entry, ok := op.RequestBody.Content["application/json"]
				if !ok || len(op.RequestBody.Content) != 1 {
					return nil, errors.New("only application/json request bodies supported")
				}
				input = entry.Schema
			}
			var output json.RawMessage
			errorsByCode := map[string]json.RawMessage{}
			for code, res := range op.Responses {
				if res.Ref != "" {
					return nil, errors.New("response references require explicit conversion")
				}
				status, err := strconv.Atoi(code)
				if err != nil || status < 200 || status >= 600 || status >= 300 && status < 400 {
					return nil, errors.New("response status requires explicit 2xx or 4xx/5xx contract")
				}
				if status >= 400 {
					schema := json.RawMessage(`{"type":"null"}`)
					if len(res.Content) > 0 {
						schema = res.Content["application/json"].Schema
						if len(schema) == 0 || len(res.Content) != 1 {
							return nil, errors.New("one JSON error response schema required")
						}
					}
					errorsByCode["http_"+code] = schema
				}
				if status >= 200 && status < 300 {
					if output != nil {
						return nil, errors.New("multiple success schemas require explicit conversion")
					}
					if code == "204" {
						output = json.RawMessage(`{"type":"null"}`)
					} else {
						if len(res.Content) != 1 {
							return nil, errors.New("one JSON success response schema required")
						}
						output = res.Content["application/json"].Schema
					}
					if len(output) == 0 {
						return nil, errors.New("JSON success response schema required")
					}
				}
			}
			if output == nil {
				return nil, errors.New("success response required")
			}
			effect, retry := "write", "never"
			if method == "get" || method == "head" {
				effect, retry = "read", "same_identity"
			}
			m.Contract.Operations[op.OperationID] = manifest.ContractOperation{InputSchema: input, OutputSchema: output, Scopes: op.Scopes, Effect: effect, Retry: retry, Examples: op.Examples, Errors: errorsByCode}
			for _, s := range op.Scopes {
				scopeSet[s] = true
			}
		}
	}
	m.Scopes = nil
	for s := range scopeSet {
		m.Scopes = append(m.Scopes, s)
	}
	sort.Strings(m.Scopes)
	encoded, _ := json.Marshal(m)
	if _, err := manifest.Parse(encoded); err != nil {
		return nil, err
	}
	return m, nil
}
