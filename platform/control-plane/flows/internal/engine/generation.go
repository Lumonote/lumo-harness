package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"github.com/lumo-harness/platform/flows/internal/domain"
	"strings"
)

// GenerateDefinition makes one metered model call using the authenticated caller.
// It returns candidate source only: no generated operator is ever dispatched.
func (e *Engine) GenerateDefinition(ctx context.Context, model, instruction, project string) ([]byte, error) {
	if reason := e.unavailable["llm.chat"]; reason != "" {
		return nil, fmt.Errorf("generation unavailable: %s", reason)
	}
	catalog, _ := json.Marshal(e.Catalog())
	system := `Produce exactly one JSON Flow Definition, without prose or code fences. This is an editable unpublished draft, never an executed or authorized plan.
Definition fields: nodes (nonempty array), edges (array), parallelism (integer 1..8).
Node fields: id, operator, config (object), inputMapping (object mapping named fields to {source,path}), inputSchema/outputSchema (JSON schema), timeoutMs (integer), retry ({maxAttempts:1..5}), subflow (inline Definition).
Edge fields: from,to,type(optional),when(optional boolean, only from a condition).
Graph must be acyclic. Input mappings may read only input or ancestors; path is a JSON pointer. Use join to combine parallel branches. Human nodes require config.title and config.approverUsers (explicit user IDs). condition requires config.path and config.equals. connector.invoke/tool.invoke requires config.connectorId and config.operation. knowledge.query/kb.query requires config.text. llm.chat/llm.answer requires config.model. delegation.create requires config.projectId, assigneeWorkerId and intent. agent.trigger, agent.ci-repair and agent.ci-result require reviewed config.bindingId and config.projectId; Bot-driven execution also requires config.assigneeWorkerId (agent:<id>), config.teamId and config.captainSessionRef. CI input must include event_id, run_id, session_ref and text, and cannot select runtime authority. To fetch real CI logs, agent.ci-repair config.ciContext must contain reviewed connectorId, operation (get_ci_context for the GitHub adapter), connectorVersion and repository (owner/repo). The signed event must include ci.repository, ci.run_id and ci.head_sha. Never infer connector versions or repository authority. Never invent target IDs or approver identities: the user's instruction must supply them. Compensation requires an ancestor connector sourceNode and direct human.approval, and a separate gateway investigation and authorization at execution time. Retrying effectful operators is forbidden. Do not include credentials, headers, roles, realm, userId, approvalId, idempotencyKey or compensates in any node config; those are trusted runtime values. Node config.body is business data. Use only available operators from this catalog: ` + string(catalog) + "\nThe only permitted projectId is " + project + "."
	node := domain.FlowNode{ID: "draft-generation", Operator: "llm.chat", Config: map[string]any{"model": model, "messages": []map[string]string{{"role": "system", "content": system}, {"role": "user", "content": instruction}}}}
	result, err := e.runtime.invoke(context.WithValue(ctx, nodeKey{}, node), "llm", e.runtime.LLMURL, nil)
	if err != nil {
		return nil, err
	}
	envelope, ok := result.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("model response must be an object")
	}
	choices, ok := envelope["choices"].([]any)
	if !ok || len(choices) != 1 {
		return nil, fmt.Errorf("model must return one complete choice")
	}
	choice, ok := choices[0].(map[string]any)
	if !ok || choice["finish_reason"] != "stop" {
		return nil, fmt.Errorf("model did not finish a complete definition")
	}
	message, _ := choice["message"].(map[string]any)
	content, ok := message["content"].(string)
	if !ok || strings.TrimSpace(content) == "" || len(content) > 1<<20 {
		return nil, fmt.Errorf("model returned no bounded definition")
	}
	return []byte(content), nil
}
