package manifest

import (
	"encoding/json"
	"fmt"
	"regexp"

	ioContract "github.com/lumo-harness/platform/connector-gateway/contract"
)

// Contract is signed capability metadata. The stdio-json process adapter checks
// every invocation against these same schemas before launch and after completion.
type Contract struct {
	Version    string                       `json:"version"`
	Operations map[string]ContractOperation `json:"operations"`
}

type ContractOperation struct {
	InputSchema  json.RawMessage            `json:"inputSchema"`
	OutputSchema json.RawMessage            `json:"outputSchema"`
	Scopes       []string                   `json:"scopes"`
	Effect       string                     `json:"effect"`
	Retry        string                     `json:"retry"`
	Compensates  string                     `json:"compensates,omitempty"`
	ResultQuery  string                     `json:"resultQuery,omitempty"`
	Examples     []ContractExample          `json:"examples,omitempty"`
	Errors       map[string]json.RawMessage `json:"errors,omitempty"`
}

type ContractExample struct {
	Input  json.RawMessage `json:"input"`
	Output json.RawMessage `json:"output"`
}

var operationName = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,63}$`)

func (m *Manifest) validateContract() error {
	if m.Contract == nil {
		return nil
	}
	if m.Kind != KindComponent {
		return fmt.Errorf("registry: contract 仅允许 Component 制品声明")
	}
	if m.Contract.Version != "lumo.io/v1" {
		return fmt.Errorf("registry: contract.version 必须是 lumo.io/v1")
	}
	ops := m.Contract.Operations
	if len(ops) == 0 || len(ops) > 64 {
		return fmt.Errorf("registry: contract.operations 必须有 1-64 项")
	}
	declared := map[string]bool{}
	for _, scope := range m.Scopes {
		declared[scope] = true
	}
	for name, op := range ops {
		fail := func(reason string) error { return fmt.Errorf("registry: contract.operations.%s: %s", name, reason) }
		if !operationName.MatchString(name) {
			return fail("操作名非法")
		}
		for label, schema := range map[string]json.RawMessage{"inputSchema": op.InputSchema, "outputSchema": op.OutputSchema} {
			if len(schema) == 0 {
				return fail(label + " 必填")
			}
			if err := ioContract.Check(schema); err != nil {
				return fail(label + ": " + err.Error())
			}
		}
		if op.Effect != "read" && op.Effect != "write" {
			return fail("effect 必须是 read 或 write")
		}
		if op.Retry != "never" && op.Retry != "same_identity" {
			return fail("retry 必须是 never 或 same_identity")
		}
		if len(op.Scopes) == 0 {
			return fail("scopes 必须声明操作权限")
		}
		seen := map[string]bool{}
		for _, scope := range op.Scopes {
			if !declared[scope] || seen[scope] {
				return fail("scopes 必须是 manifest.scopes 的无重复子集")
			}
			seen[scope] = true
		}
		if len(op.Examples) > 16 {
			return fail("examples 最多 16 项")
		}
		if len(op.Errors) > 32 {
			return fail("errors 最多 32 项")
		}
		for code, schema := range op.Errors {
			if !operationName.MatchString(code) {
				return fail("errors code 非法")
			}
			if len(schema) == 0 {
				return fail("errors schema 必填")
			}
			if err := ioContract.Check(schema); err != nil {
				return fail("errors: " + err.Error())
			}
		}
		for i, example := range op.Examples {
			if len(example.Input) == 0 || len(example.Output) == 0 {
				return fail(fmt.Sprintf("examples[%d] 缺少 input/output", i))
			}
			if err := ioContract.Validate(op.InputSchema, example.Input); err != nil {
				return fail(fmt.Sprintf("examples[%d].input: %v", i, err))
			}
			if err := ioContract.Validate(op.OutputSchema, example.Output); err != nil {
				return fail(fmt.Sprintf("examples[%d].output: %v", i, err))
			}
		}
	}
	// Validate references only after every operation has valid local fields.
	for name, op := range ops {
		fail := func(reason string) error { return fmt.Errorf("registry: contract.operations.%s: %s", name, reason) }
		if op.Compensates != "" {
			original, ok := ops[op.Compensates]
			if !ok || name == op.Compensates || op.Effect != "write" || original.Effect != "write" || original.Compensates != "" {
				return fail("compensates 必须引用另一个原始写操作")
			}
		}
		if op.ResultQuery != "" {
			query, ok := ops[op.ResultQuery]
			if !ok || name == op.ResultQuery || op.Effect != "write" || query.Effect != "read" {
				return fail("resultQuery 必须引用一个只读操作")
			}
		}
	}
	return nil
}
