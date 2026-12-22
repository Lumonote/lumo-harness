package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lumo-harness/platform/connector-gateway/contract"
	"github.com/lumo-harness/platform/flows/internal/domain"
)

type nodeResumeKey struct{}
type compensationSourceKey struct{}

var ErrWaiting = errors.New("flow waiting for durable human decision")
var ErrSkipped = errors.New("flow branch not selected")
var ErrUnknown = errors.New("external outcome unknown; inspect evidence before recovery")

type NodeSnapshot struct {
	Status  string
	Output  json.RawMessage
	Attempt int
}
type ResumableRecorder interface {
	NodeRecorder
	Snapshot(context.Context) (map[string]NodeSnapshot, error)
}

func RetrySafe(name string) bool {
	switch name {
	case "identity", "echo", "condition", "join", "knowledge.query", "kb.query", "decisions.consolidate":
		return true
	}
	return false
}
func OperatorEffect(name string) string {
	if RetrySafe(name) {
		return "read"
	}
	if name == "human.approval" || name == "human.input" {
		return "human"
	}
	if name == "subflow" {
		return "composite"
	}
	return "external"
}
func (e *Engine) registerControl() {
	e.Register("join", func(_ context.Context, in any) (any, error) { return in, nil })
	e.Register("condition", func(ctx context.Context, in any) (any, error) {
		node, _ := ctx.Value(nodeKey{}).(domain.FlowNode)
		path, _ := node.Config["path"].(string)
		value, err := pointer(in, path)
		if err != nil {
			return nil, err
		}
		a, _ := json.Marshal(value)
		b, _ := json.Marshal(node.Config["equals"])
		return string(a) == string(b), nil
	})
	for _, name := range []string{"human.approval", "human.input"} {
		e.Register(name, func(_ context.Context, in any) (any, error) { return in, ErrWaiting })
	}
	e.Register("subflow", func(context.Context, any) (any, error) { return nil, fmt.Errorf("subflow must be expanded") })
}
func pointer(value any, path string) (any, error) {
	if path == "" {
		return value, nil
	}
	if !strings.HasPrefix(path, "/") {
		return nil, fmt.Errorf("invalid JSON pointer")
	}
	for _, key := range strings.Split(path[1:], "/") {
		key = strings.ReplaceAll(strings.ReplaceAll(key, "~1", "/"), "~0", "~")
		switch current := value.(type) {
		case map[string]any:
			var ok bool
			value, ok = current[key]
			if !ok {
				return nil, fmt.Errorf("input path %q missing", path)
			}
		case []any:
			i, err := strconv.Atoi(key)
			if err != nil || i < 0 || i >= len(current) {
				return nil, fmt.Errorf("input array path %q missing", path)
			}
			value = current[i]
		default:
			return nil, fmt.Errorf("input path %q is not a container", path)
		}
	}
	return value, nil
}
func normalized(input any) (any, error) {
	raw, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	var out any
	err = json.Unmarshal(raw, &out)
	return out, err
}
func (e *Engine) runControlled(ctx context.Context, def *domain.Definition, input any, recorder NodeRecorder) (*Result, error) {
	if err := e.Validate(def); err != nil {
		return nil, err
	}
	flat, err := expand(def)
	if err != nil {
		return nil, err
	}
	input, err = normalized(input)
	if err != nil {
		return nil, fmt.Errorf("invalid flow input: %w", err)
	}
	result := &Result{Outputs: map[string]any{}, Order: []string{}}
	resumeReceipts := map[string]any{}
	states := map[string]string{}
	nodes := map[string]domain.FlowNode{}
	incoming := map[string][]domain.FlowEdge{}
	for _, n := range flat.Nodes {
		nodes[n.ID] = n
	}
	for _, edge := range flat.Edges {
		incoming[edge.To] = append(incoming[edge.To], edge)
	}
	if r, ok := recorder.(ResumableRecorder); ok {
		snapshots, err := r.Snapshot(ctx)
		if err != nil {
			return result, err
		}
		for id, s := range snapshots {
			node, exists := nodes[id]
			if !exists {
				return result, fmt.Errorf("receipt references unknown node %s", id)
			}
			_ = node
			switch s.Status {
			case "succeeded":
				var value any
				if err := json.Unmarshal(s.Output, &value); err != nil {
					return result, err
				}
				result.Outputs[id] = value
				states[id] = s.Status
			case "skipped", "waiting":
				states[id] = s.Status
			case "ready":
				var value any
				if len(s.Output) > 0 {
					if err := json.Unmarshal(s.Output, &value); err != nil {
						return result, err
					}
					resumeReceipts[id] = value
				}
			case "unknown", "running":
				return result, fmt.Errorf("node %s: %w", id, ErrUnknown)
			case "failed":
				return result, fmt.Errorf("node %s failed; explicit safe retry required", id)
			default:
				return result, fmt.Errorf("invalid node receipt status")
			}
		}
	}
	// Reconstruct deterministic topology order for persisted successes.
	for _, id := range ordered(flat) {
		if states[id] == "succeeded" {
			result.Order = append(result.Order, id)
		}
	}
	parallel := def.Parallelism
	if parallel == 0 {
		parallel = 1
	}
	for {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		ready := []string{}
		complete := 0
		for id := range nodes {
			if states[id] == "succeeded" || states[id] == "skipped" {
				complete++
				continue
			}
			if states[id] != "" {
				continue
			}
			available := true
			for _, edge := range incoming[id] {
				if states[edge.From] != "succeeded" && states[edge.From] != "skipped" {
					available = false
					break
				}
			}
			if available {
				ready = append(ready, id)
			}
		}
		if complete == len(nodes) {
			return result, nil
		}
		// On crash recovery the only permitted first action is the exact
		// deferred answer. Never start a sibling on an unverified checkpoint.
		if target := recoveredAnswerNode(ctx); target != "" && states[target] != "succeeded" {
			found := false
			for _, id := range ready {
				if id == target {
					found = true
					break
				}
			}
			if !found {
				return result, ErrUnknown
			}
			ready = []string{target}
		}
		if len(ready) == 0 {
			return result, ErrWaiting
		}
		sort.Strings(ready)
		if len(ready) > parallel {
			ready = ready[:parallel]
		}
		type outcome struct {
			value  any
			err    error
			status string
		}
		outcomes := make([]outcome, len(ready))
		var wg sync.WaitGroup
		type admission struct {
			node   domain.FlowNode
			input  any
			active bool
			err    error
		}
		admissions := make([]admission, len(ready))
		for i, id := range ready {
			node := nodes[id]
			nodeInput, active, prepareErr := prepareNodeInput(node, incoming[id], nodes, states, result.Outputs, input)
			admissions[i] = admission{node: node, input: nodeInput, active: active, err: prepareErr}

		}
		for i, a := range admissions {
			wg.Add(1)
			go func(i int, node domain.FlowNode, nodeInput any, active bool, prepareErr error) {
				defer wg.Done()
				status := "succeeded"
				var value any
				failure := prepareErr
				if strings.HasPrefix(node.Operator, "human.") {
					if _, ok := recorder.(ResumableRecorder); !ok {
						outcomes[i] = outcome{err: fmt.Errorf("human wait requires durable recorder")}
						return
					}
				}
				if recorder != nil {
					if err := recorder.Started(ctx, node); err != nil {
						outcomes[i] = outcome{err: fmt.Errorf("record node %s start: %w", node.ID, err)}
						return
					}
				}
				if failure != nil {
					status = "failed"
				} else if !active {
					status = "skipped"
					failure = ErrSkipped
				} else {
					if len(node.InputSchema) > 0 {
						raw, _ := json.Marshal(nodeInput)
						failure = contract.Validate(node.InputSchema, raw)
					}
					if failure == nil {
						runCtx := context.WithValue(ctx, nodeKey{}, node)
						if receipt := resumeReceipts[node.ID]; receipt != nil {
							runCtx = context.WithValue(runCtx, nodeResumeKey{}, receipt)
						}
						if source, ok := node.Config["sourceNode"].(string); ok && node.Operator == "connector.compensate" {
							runCtx = context.WithValue(runCtx, compensationSourceKey{}, result.Outputs[source])
						}
						cancel := func() {}
						if node.TimeoutMS > 0 {
							runCtx, cancel = context.WithTimeout(runCtx, time.Duration(node.TimeoutMS)*time.Millisecond)
						}
						if contexts, ok := recorder.(interface {
							NodeContext(context.Context, domain.FlowNode) (context.Context, error)
						}); ok {
							runCtx, failure = contexts.NodeContext(runCtx, node)
						}
						if failure == nil {
							value, failure = e.operators[node.Operator](runCtx, nodeInput)
						}
						if failure == nil && runCtx.Err() != nil {
							failure = runCtx.Err()
						}
						cancel()
					}
					if (failure == nil || errors.Is(failure, ErrWaiting) && node.Operator == "human.approval") && len(node.OutputSchema) > 0 {
						raw, merr := json.Marshal(value)
						if merr != nil {
							failure = merr
						} else {
							if schemaErr := contract.Validate(node.OutputSchema, raw); schemaErr != nil {
								failure = schemaErr
							}
						}
					}
					if errors.Is(failure, ErrWaiting) {
						status = "waiting"
					} else if failure != nil {
						status = "failed"
					}
				}
				if recorder != nil {
					if receiptErr := recorder.Finished(ctx, node, value, failure); receiptErr != nil {
						outcomes[i] = outcome{err: fmt.Errorf("node %s outcome could not be recorded; inspect effects before retry: %w", node.ID, receiptErr)}
						return
					}
				}
				outcomes[i] = outcome{value, failure, status}
			}(i, a.node, a.input, a.active, a.err)
		}
		wg.Wait()
		var firstErr error
		for i, id := range ready {
			out := outcomes[i]
			if out.status != "" {
				states[id] = out.status
			}
			if out.status == "succeeded" {
				result.Outputs[id] = out.value
				result.Order = append(result.Order, id)
			}
			if out.err != nil && !errors.Is(out.err, ErrWaiting) && !errors.Is(out.err, ErrSkipped) && firstErr == nil {
				firstErr = fmt.Errorf("node %s: %w", id, out.err)
			}
		}
		if firstErr != nil {
			return result, firstErr
		}
	}
}
func ordered(d *domain.Definition) []string {
	indeg := map[string]int{}
	adj := map[string][]string{}
	for _, n := range d.Nodes {
		indeg[n.ID] = 0
	}
	for _, e := range d.Edges {
		indeg[e.To]++
		adj[e.From] = append(adj[e.From], e.To)
	}
	out := []string{}
	for len(out) < len(indeg) {
		ready := []string{}
		for id, v := range indeg {
			if v == 0 {
				ready = append(ready, id)
			}
		}
		if len(ready) == 0 {
			break
		}
		sort.Strings(ready)
		for _, id := range ready {
			indeg[id] = -1
			out = append(out, id)
			for _, next := range adj[id] {
				indeg[next]--
			}
		}
	}
	return out
}
func expand(d *domain.Definition) (*domain.Definition, error) {
	out := &domain.Definition{Parallelism: d.Parallelism}
	entry := map[string]string{}
	for _, n := range d.Nodes {
		entry[n.ID] = n.ID
		if n.Operator == "subflow" {
			entry[n.ID] = n.ID + "::entry"
		}
	}
	for _, edge := range d.Edges {
		edge.To = entry[edge.To]
		out.Edges = append(out.Edges, edge)
	}
	for _, n := range d.Nodes {
		if n.Operator != "subflow" {
			out.Nodes = append(out.Nodes, n)
			continue
		}
		nested, err := expand(n.Subflow)
		if err != nil {
			return nil, err
		}
		prefix := n.ID + "::node::"
		entryID := entry[n.ID]
		out.Nodes = append(out.Nodes, domain.FlowNode{ID: entryID, Operator: "identity", InputMapping: n.InputMapping, InputSchema: n.InputSchema}, domain.FlowNode{ID: n.ID, Operator: "join", OutputSchema: n.OutputSchema})
		hasIn, hasOut := map[string]bool{}, map[string]bool{}
		for _, edge := range nested.Edges {
			hasIn[edge.To] = true
			hasOut[edge.From] = true
			edge.From = prefix + edge.From
			edge.To = prefix + edge.To
			out.Edges = append(out.Edges, edge)
		}
		for _, child := range nested.Nodes {
			old := child.ID
			child.ID = prefix + old
			if child.Operator == "connector.compensate" {
				config := map[string]any{}
				for k, v := range child.Config {
					config[k] = v
				}
				if source, ok := config["sourceNode"].(string); ok {
					config["sourceNode"] = prefix + source
				}
				child.Config = config
			}
			mapping := map[string]domain.InputBinding{}
			for key, b := range child.InputMapping {
				if b.Source == "input" {
					b.Source = entryID
				} else {
					b.Source = prefix + b.Source
				}
				mapping[key] = b
			}
			child.InputMapping = mapping
			out.Nodes = append(out.Nodes, child)
			if !hasIn[old] {
				out.Edges = append(out.Edges, domain.FlowEdge{From: entryID, To: child.ID})
			}
			if !hasOut[old] {
				out.Edges = append(out.Edges, domain.FlowEdge{From: child.ID, To: n.ID})
			}
		}
	}
	if len(out.Nodes) > 1024 {
		return nil, fmt.Errorf("expanded flow exceeds 1024 nodes")
	}
	return out, nil
}

// NodeFor resolves frozen nested nodes for decision/retry authorization.
func NodeFor(d *domain.Definition, id string) (domain.FlowNode, bool) {
	expanded, err := expand(d)
	if err != nil {
		return domain.FlowNode{}, false
	}
	for _, n := range expanded.Nodes {
		if n.ID == id {
			return n, true
		}
	}
	return domain.FlowNode{}, false
}

func prepareNodeInput(node domain.FlowNode, parents []domain.FlowEdge, nodes map[string]domain.FlowNode, states map[string]string, outputs map[string]any, input any) (any, bool, error) {
	active := len(parents) == 0
	values := map[string]any{}
	for _, edge := range parents {
		if states[edge.From] != "succeeded" {
			continue
		}
		if edge.When != nil {
			v, ok := outputs[edge.From].(bool)
			if !ok {
				return nil, false, fmt.Errorf("conditional edge output is not boolean")
			}
			if v != *edge.When {
				continue
			}
		}
		active = true
		values[edge.From] = outputs[edge.From]
	}
	// Ordinary nodes require every dependency to have selected the branch.
	// Only explicit joins merge partially selected branches.
	if len(parents) > 0 && node.Operator != "join" {
		active = len(values) == len(parents)
	}
	if active && node.Operator == "connector.compensate" {
		source, _ := node.Config["sourceNode"].(string)
		approved := false
		for _, edge := range parents {
			if nodes[edge.From].Operator == "human.approval" && states[edge.From] == "succeeded" {
				approved = true
			}
		}
		if states[source] != "succeeded" || !approved {
			return nil, false, fmt.Errorf("compensation requires confirmed source and explicit human approval")
		}
	}
	nodeInput := input
	if len(parents) > 0 {
		if len(values) == 1 {
			for _, v := range values {
				nodeInput = v
			}
		} else {
			nodeInput = values
		}
	}
	if active && len(node.InputMapping) > 0 {
		mapped := map[string]any{}
		for name, binding := range node.InputMapping {
			source := input
			if binding.Source != "input" {
				var ok bool
				source, ok = outputs[binding.Source]
				if !ok {
					return nil, active, fmt.Errorf("mapped source %s was not executed", binding.Source)
				}
			}
			v, err := pointer(source, binding.Path)
			if err != nil {
				return nil, active, err
			}
			mapped[name] = v
		}
		nodeInput = mapped
	}
	value, err := normalized(nodeInput)
	return value, active, err
}
