// Package engine executes a validated flow DAG.
// Operators are injected: the engine owns topology, ordering and failure
// propagation; components own business behavior.
package engine

import (
	"context"
	"fmt"
	"sort"

	"github.com/lumo-harness/platform/flows/internal/domain"
)

type Operator func(context.Context, any) (any, error)

type Engine struct {
	runtime     RuntimeConfig
	operators   map[string]Operator
	unavailable map[string]string
}

type Result struct {
	Outputs map[string]any `json:"outputs"`
	Order   []string       `json:"order"`
}

// NodeRecorder must durably acknowledge a node before execution and before its
// dependants can start. Finished must be able to record an expired execution's
// outcome, using an independently bounded context where necessary.
type NodeRecorder interface {
	Started(context.Context, domain.FlowNode) error
	Finished(context.Context, domain.FlowNode, any, error) error
}

func New(configs ...RuntimeConfig) *Engine {
	e := &Engine{operators: map[string]Operator{}, unavailable: map[string]string{}}
	e.Register("identity", func(_ context.Context, input any) (any, error) { return input, nil })
	e.Register("echo", func(_ context.Context, input any) (any, error) { return input, nil })
	var config RuntimeConfig
	if len(configs) > 0 {
		config = configs[0]
	}
	e.registerRuntime(config)
	e.registerControl()
	return e
}

func (e *Engine) Register(name string, op Operator) {
	if name != "" && op != nil {
		e.operators[name] = op
		delete(e.unavailable, name)
	}
}

func (e *Engine) Run(ctx context.Context, def *domain.Definition, input any) (*Result, error) {
	return e.RunWithRecorder(ctx, def, input, nil)
}

func (e *Engine) RunWithRecorder(ctx context.Context, def *domain.Definition, input any, recorder NodeRecorder) (*Result, error) {
	return e.runControlled(ctx, def, input, recorder)
}

func (e *Engine) Validate(def *domain.Definition) error {
	if err := domain.ValidateDefinition(def); err != nil {
		return err
	}
	for _, node := range def.Nodes {
		if node.Operator == "subflow" {
			if err := e.Validate(node.Subflow); err != nil {
				return err
			}
			continue
		}
		if node.Retry != nil && node.Retry.MaxAttempts > 1 && !RetrySafe(node.Operator) {
			return fmt.Errorf("operator %q is not safe for retry", node.Operator)
		}
		if _, ok := e.operators[node.Operator]; !ok {
			return fmt.Errorf("unregistered operator %q at node %s", node.Operator, node.ID)
		}
		if reason := e.unavailable[node.Operator]; reason != "" {
			return fmt.Errorf("operator %q at node %s is unavailable: %s", node.Operator, node.ID, reason)
		}
	}
	return nil
}

type OperatorInfo struct {
	Name      string `json:"name"`
	Available bool   `json:"available"`
	Reason    string `json:"reason,omitempty"`
	RetrySafe bool   `json:"retrySafe"`
	Effect    string `json:"effect"`
}

func (e *Engine) Catalog() []OperatorInfo {
	result := make([]OperatorInfo, 0, len(e.operators))
	for name := range e.operators {
		result = append(result, OperatorInfo{Name: name, Available: e.unavailable[name] == "", Reason: e.unavailable[name], RetrySafe: RetrySafe(name), Effect: OperatorEffect(name)})
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result
}
