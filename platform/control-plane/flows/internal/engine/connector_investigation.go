package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/observability"
)

// InspectConnectorEffect binds recovery to the recorded execution receipt. A
// client cannot supply a different receipt, connector, project or identity.
func (e *Engine) InspectConnectorEffect(ctx context.Context, node domain.FlowNode, prior json.RawMessage, action string, body json.RawMessage) (json.RawMessage, error) {
	identity, ok := ctx.Value(identityKey{}).(observability.Identity)
	if !ok || identity.UserID == "" || identity.ProjectID == "" {
		return nil, fmt.Errorf("current execution identity required")
	}
	if node.Operator != "connector.invoke" && node.Operator != "tool.invoke" && node.Operator != "connector.compensate" {
		return nil, fmt.Errorf("node has no connector effect")
	}
	var output struct {
		Execution struct {
			ID string `json:"id"`
		} `json:"execution"`
		Recovery struct {
			ExecutionRef string `json:"executionRef"`
		} `json:"recovery"`
	}
	if err := json.Unmarshal(prior, &output); err != nil {
		return nil, err
	}
	id := output.Recovery.ExecutionRef
	if id == "" {
		id = output.Execution.ID
	}
	if id == "" || len(id) > 256 {
		return nil, fmt.Errorf("no verifiable external receipt; inspect provider records before making a new plan")
	}
	connector, _ := node.Config["connectorId"].(string)
	var recorded struct {
		ID          string `json:"id"`
		ConnectorID string `json:"connectorId"`
	}
	if err := e.runtime.connectorRead(ctx, identity, "/executions/"+url.PathEscape(id), &recorded); err != nil {
		return nil, err
	}
	if connector == "" || recorded.ID != id || recorded.ConnectorID != connector {
		return nil, fmt.Errorf("external receipt does not match frozen connector")
	}
	path, method := "/executions/"+url.PathEscape(id), http.MethodGet
	switch action {
	case "read":
	case "query", "investigate":
		path += "/" + action
		method = http.MethodPost
	default:
		return nil, fmt.Errorf("invalid investigation action")
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(e.runtime.ConnectorURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+e.runtime.ControlToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Lumo-Realm", identity.Realm)
	req.Header.Set("X-Lumo-User", identity.UserID)
	req.Header.Set("X-Lumo-Project", identity.ProjectID)
	req.Header.Set("X-Lumo-Dept", identity.DeptID)
	req.Header.Set("X-Lumo-Roles", strings.Join(identity.Roles, ","))
	req.Header.Set("X-Lumo-Component", "flows")
	if len(identity.Roles) > 0 {
		req.Header.Set("X-Lumo-Role", identity.Roles[0])
	}
	res, err := e.runtime.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("external investigation returned HTTP %d", res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, (1<<20)+1))
	if err != nil {
		return nil, err
	}
	if len(data) > 1<<20 || !json.Valid(data) {
		return nil, fmt.Errorf("invalid external receipt")
	}
	var current struct {
		ID          string `json:"id"`
		ConnectorID string `json:"connectorId"`
	}
	if json.Unmarshal(data, &current) != nil || current.ID != id || current.ConnectorID != connector {
		return nil, fmt.Errorf("external investigation receipt mismatch")
	}
	return data, nil
}
