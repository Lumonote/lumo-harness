package artifactruntime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"time"

	ioContract "github.com/lumo-harness/platform/connector-gateway/contract"
)

type Invocation struct {
	Operation string          `json:"operation"`
	Input     json.RawMessage `json:"input"`
}
type ComponentError struct {
	Code    string          `json:"code"`
	Details json.RawMessage `json:"details"`
}
type InvocationResult struct {
	Output json.RawMessage `json:"output,omitempty"`
	Error  *ComponentError `json:"error,omitempty"`
}
type InvocationError struct {
	Code    string
	Unknown bool
}

func (e *InvocationError) Error() string { return e.Code }

// Invoke implements the sole supported Component I/O transport, stdio-json.
// The existing Unix controller's filesystem ACL supplies operator authority;
// name/version are resolved by Provisioner before this function receives Spec.
// It executes once and never retries, including when the contract says callers
// may retry using a separately managed execution identity.
func Invoke(ctx context.Context, spec Spec, in Invocation) (InvocationResult, error) {
	invalid := func(code string) (InvocationResult, error) { return InvocationResult{}, &InvocationError{Code: code} }
	if err := validateSpec(spec); err != nil {
		return invalid("runtime_invalid")
	}
	if spec.Protocol != "stdio-json" || spec.Contract == nil {
		return invalid("runtime_protocol_unsupported")
	}
	op, ok := spec.Contract.Operations[in.Operation]
	if !ok {
		return invalid("operation_invalid")
	}
	if len(in.Input) == 0 {
		return invalid("input_required")
	}
	if err := ioContract.Validate(op.InputSchema, in.Input); err != nil {
		return invalid("input_contract_invalid")
	}
	info, err := os.Lstat(spec.Executable)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return invalid("runtime_entrypoint_invalid")
	}
	if err = os.Chmod(spec.Executable, info.Mode()|0500); err != nil {
		return invalid("runtime_entrypoint_invalid")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	raw, err := json.Marshal(in)
	if err != nil {
		return invalid("input_contract_invalid")
	}
	cmd := exec.CommandContext(ctx, spec.Executable, spec.Args...)
	cmd.Dir = spec.Dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LANG=C.UTF-8"}
	cmd.Stdin = bytes.NewReader(append(raw, '\n'))
	cmd.WaitDelay = time.Second
	out := &boundedOutput{limit: 1 << 20}
	stderr := &boundedOutput{limit: 64 << 10}
	cmd.Stdout = out
	cmd.Stderr = stderr
	if err = cmd.Start(); err != nil {
		return invalid("runtime_start_failed")
	}
	failure := func(code string) (InvocationResult, error) {
		return InvocationResult{}, &InvocationError{Code: code, Unknown: op.Effect == "write"}
	}
	if err = cmd.Wait(); err != nil {
		return failure("runtime_execution_failed")
	}
	if _, err = ioContract.Canonical(out.Bytes()); err != nil {
		return failure("output_contract_invalid")
	}
	var result InvocationResult
	d := json.NewDecoder(bytes.NewReader(out.Bytes()))
	d.DisallowUnknownFields()
	if d.Decode(&result) != nil || (len(result.Output) > 0) == (result.Error != nil) {
		return failure("output_contract_invalid")
	}
	if result.Error != nil {
		schema, ok := op.Errors[result.Error.Code]
		if !ok || len(result.Error.Details) == 0 {
			return failure("error_contract_invalid")
		}
		if err = ioContract.Validate(schema, result.Error.Details); err != nil {
			return failure("error_contract_invalid")
		}
	} else if err = ioContract.Validate(op.OutputSchema, result.Output); err != nil {
		return failure("output_contract_invalid")
	}
	return result, nil
}

type boundedOutput struct {
	bytes.Buffer
	limit int
}

func (w *boundedOutput) Write(p []byte) (int, error) {
	if len(p) > w.limit-w.Len() {
		return 0, errors.New("runtime output limit exceeded")
	}
	return w.Buffer.Write(p)
}

// TestConnection runs an explicit read-only contract example through the same
// execution path used by the Unix controller. It cannot be used to probe writes.
func TestConnection(ctx context.Context, spec Spec, operation string) (InvocationResult, error) {
	if spec.Contract == nil {
		return InvocationResult{}, fmt.Errorf("contract required")
	}
	op, ok := spec.Contract.Operations[operation]
	if !ok || op.Effect != "read" || len(op.Examples) == 0 {
		return InvocationResult{}, fmt.Errorf("connection test requires a read operation with an example")
	}
	result, err := Invoke(ctx, spec, Invocation{Operation: operation, Input: op.Examples[0].Input})
	if err != nil {
		return result, err
	}
	if result.Error != nil {
		return result, fmt.Errorf("connection test returned declared error %s", result.Error.Code)
	}
	return result, nil
}

var _ io.Writer = (*boundedOutput)(nil)
