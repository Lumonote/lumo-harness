package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/observability"
)

var automationID = regexp.MustCompile(`^[A-Za-z0-9._:@/-]{1,200}$`)

// Reviewed flow configuration selects the binding; event input never chooses
// a runtime URL, user, Agent, tools, repair budget or project.
func (config RuntimeConfig) triggerAgent(ctx context.Context, identity observability.Identity, node domain.FlowNode, input any) (any, error) {
	binding, _ := node.Config["bindingId"].(string)
	project, _ := node.Config["projectId"].(string)
	key, _ := ctx.Value(executionKey{}).(string)
	if !automationID.MatchString(binding) || !automationID.MatchString(project) || project != identity.ProjectID || key == "" {
		return nil, fmt.Errorf("agent trigger requires reviewed bindingId, projectId and durable execution key")
	}
	raw, err := json.Marshal(input)
	if err != nil || len(raw) > 64<<10 {
		return nil, fmt.Errorf("invalid or oversized agent trigger input")
	}
	var event map[string]any
	if json.Unmarshal(raw, &event) != nil || event == nil {
		return nil, fmt.Errorf("agent trigger requires an object")
	}
	// Signed Bot ingress wraps the external payload; authority remains in context.
	if data, ok := event["data"].(map[string]any); ok {
		event = data
	}
	kind := "bot"
	if node.Operator == "agent.ci-repair" {
		kind = "ci-failure"
	}
	if node.Operator == "agent.ci-result" {
		kind = "ci-success"
	}
	eventID, _ := event["event_id"].(string)
	if eventID == "" {
		eventID = key
	}
	text, _ := event["text"].(string)
	if text == "" {
		text, _ = event["logs"].(string)
	}
	if kind == "bot" && text == "" {
		text = string(raw)
	}
	body := map[string]any{"binding_id": binding, "event_id": eventID, "kind": kind, "text": text}
	for _, field := range []string{"run_id", "session_ref", "memory_ref", "ci"} {
		if value, ok := event[field]; ok {
			body[field] = value
		}
	}
	if !automationID.MatchString(eventID) || utf8.RuneCountInString(text) > 32000 || kind != "ci-success" && strings.TrimSpace(text) == "" {
		return nil, fmt.Errorf("invalid agent trigger event or text")
	}
	for _, field := range []string{"run_id", "session_ref"} {
		if value, exists := body[field]; exists {
			str, ok := value.(string)
			if !ok || !automationID.MatchString(str) {
				return nil, fmt.Errorf("invalid agent trigger %s", field)
			}
		} else if kind != "bot" {
			return nil, fmt.Errorf("CI trigger requires run_id and session_ref")
		}
	}
	if kind == "ci-failure" && node.Config["ciContext"] != nil {
		evidence, contextErr := config.loadCIContext(ctx, identity, node, event)
		if contextErr != nil {
			return nil, contextErr
		}
		body["ci"] = evidence
	}
	encoded, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	timeout := config.AgentTriggerTimeout
	if timeout == 0 {
		timeout = 10 * time.Minute
	}
	if timeout < 0 || timeout > 30*time.Minute {
		return nil, fmt.Errorf("agent trigger timeout must be positive and at most 30m")
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(config.AgentTeamsURL, "/")+"/lumo/runtime/automation-triggers", bytes.NewReader(encoded))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+config.ControlToken)
	req.Header.Set("X-Lumo-Realm", identity.Realm)
	req.Header.Set("X-Lumo-User", identity.UserID)
	req.Header.Set("X-Lumo-Project", identity.ProjectID)
	client := http.Client{Timeout: timeout}
	if config.Client != nil {
		client = *config.Client
		client.Timeout = timeout
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: agent trigger response unavailable", ErrUnknown)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return nil, fmt.Errorf("%w: agent trigger HTTP %d; inspect the durable receipt before retrying", ErrUnknown, res.StatusCode)
	}
	resultBytes, err := io.ReadAll(io.LimitReader(res.Body, 128<<10+1))
	if err != nil || len(resultBytes) > 128<<10 {
		return nil, fmt.Errorf("%w: invalid agent trigger response", ErrUnknown)
	}
	var result map[string]any
	if json.Unmarshal(resultBytes, &result) != nil || result["event_id"] != eventID {
		return nil, fmt.Errorf("%w: inconsistent agent trigger receipt", ErrUnknown)
	}
	session, validSession := result["session_ref"].(string)
	attempt, validAttempt := result["attempt"].(float64)
	summary, validSummary := result["summary"].(string)
	if !validSession || !automationID.MatchString(session) || !validAttempt || math.IsNaN(attempt) || attempt < 0 || attempt > 2147483647 || math.Trunc(attempt) != attempt || !validSummary || len(summary) > 64<<10 {
		return nil, fmt.Errorf("%w: malformed agent trigger receipt", ErrUnknown)
	}
	if result["state"] == "completed" {
		runID, ok := result["run_id"].(string)
		if !ok || !automationID.MatchString(runID) || attempt < 1 {
			return nil, fmt.Errorf("%w: completed receipt lacks run identity", ErrUnknown)
		}
	}
	if kind == "bot" && result["state"] != "completed" || kind == "ci-success" && result["state"] != "ci-passed" {
		return nil, fmt.Errorf("%w: receipt state differs from trigger", ErrUnknown)
	}
	if ref, ok := body["session_ref"]; ok && result["session_ref"] != ref {
		return nil, fmt.Errorf("%w: receipt session differs", ErrUnknown)
	}
	switch result["state"] {
	case "completed", "ci-passed", "limit-reached":
		return result, nil
	}
	return nil, fmt.Errorf("%w: agent execution is not confirmed", ErrUnknown)
}
