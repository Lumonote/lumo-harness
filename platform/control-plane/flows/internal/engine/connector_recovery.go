package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/observability"
)

type connectorApproval struct {
	ID        string    `json:"id"`
	Realm     string    `json:"realm"`
	Requester string    `json:"requester_user_id"`
	Project   string    `json:"project_id"`
	Connector string    `json:"connector_id"`
	Operation string    `json:"operation"`
	Status    string    `json:"status"`
	ExpiresAt time.Time `json:"expires_at"`
}

var errApprovalMismatch = errors.New("mismatched connector approval receipt")

func recoveryReceipt(prior map[string]any, reason, execution string, renewable bool) map[string]any {
	out := map[string]any{}
	for k, v := range prior {
		out[k] = v
	}
	out["recovery"] = map[string]any{"reason": reason, "executionRef": execution, "renewableApproval": renewable}
	return out
}
func (c RuntimeConfig) connectorRead(ctx context.Context, identity observability.Identity, path string, target any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(c.ConnectorURL, "/")+path, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.ControlToken)
	req.Header.Set("X-Lumo-Realm", identity.Realm)
	req.Header.Set("X-Lumo-User", identity.UserID)
	req.Header.Set("X-Lumo-Project", identity.ProjectID)
	req.Header.Set("X-Lumo-Dept", identity.DeptID)
	req.Header.Set("X-Lumo-Roles", strings.Join(identity.Roles, ","))
	req.Header.Set("X-Lumo-Component", "flows")
	if len(identity.Roles) > 0 {
		req.Header.Set("X-Lumo-Role", identity.Roles[0])
	}
	res, err := c.Client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("connector recovery lookup returned HTTP %d", res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, (1<<20)+1))
	if err != nil {
		return err
	}
	if len(data) > 1<<20 {
		return fmt.Errorf("connector recovery receipt too large")
	}
	return json.Unmarshal(data, target)
}
func (c RuntimeConfig) approval(ctx context.Context, identity observability.Identity, node domain.FlowNode, id string) (connectorApproval, error) {
	var a connectorApproval
	if err := c.connectorRead(ctx, identity, "/approvals/"+url.PathEscape(id), &a); err != nil {
		return a, err
	}
	connector, _ := node.Config["connectorId"].(string)
	operation, _ := node.Config["operation"].(string)
	if a.ID != id || a.Realm != identity.Realm || a.Requester != identity.UserID || a.Project != identity.ProjectID || a.Connector != connector || a.Operation != operation || a.ExpiresAt.IsZero() {
		return a, errApprovalMismatch
	}
	if a.Status == "expired" && a.ExpiresAt.After(time.Now()) {
		return a, errApprovalMismatch
	}
	if (a.Status == "approved" || a.Status == "pending") && !a.ExpiresAt.After(time.Now()) {
		a.Status = "expired"
	}
	return a, nil
}
func (c RuntimeConfig) checkApproval(ctx context.Context, identity observability.Identity, node domain.FlowNode, prior map[string]any) (any, error) {
	stored, _ := prior["approval"].(map[string]any)
	id, _ := stored["id"].(string)
	if id == "" {
		return recoveryReceipt(prior, "approval_identity_missing", "", false), ErrUnknown
	}
	a, err := c.approval(ctx, identity, node, id)
	if err != nil {
		if errors.Is(err, errApprovalMismatch) {
			return recoveryReceipt(prior, "approval_receipt_mismatch", "", false), ErrUnknown
		}
		return recoveryReceipt(prior, "approval_status_unavailable", "", false), ErrWaiting
	}
	raw, _ := json.Marshal(a)
	var current map[string]any
	_ = json.Unmarshal(raw, &current)
	updated := recoveryReceipt(prior, "approval_"+a.Status, "", a.Status == "expired")
	updated["approval"] = current
	switch a.Status {
	case "pending":
		return updated, ErrWaiting
	case "expired":
		return updated, ErrWaiting
	case "rejected", "cancelled":
		return updated, fmt.Errorf("connector approval %s; create a new reviewed plan to change intent", a.Status)
	case "consumed":
		return updated, fmt.Errorf("%w: approval was consumed without a confirmed effect receipt", ErrUnknown)
	case "approved":
		return updated, nil
	default:
		return updated, ErrUnknown
	}
}
func (c RuntimeConfig) checkCompensation(ctx context.Context, identity observability.Identity, node domain.FlowNode, id string) (any, error) {
	var original struct {
		ID             string `json:"id"`
		ConnectorID    string `json:"connectorId"`
		State          string `json:"state"`
		Investigations []struct {
			Outcome string `json:"outcome"`
		} `json:"investigations"`
	}
	prior, _ := ctx.Value(nodeResumeKey{}).(map[string]any)
	pending := recoveryReceipt(prior, "compensation_investigation_required", id, false)
	if err := c.connectorRead(ctx, identity, "/executions/"+url.PathEscape(id), &original); err != nil {
		return pending, ErrWaiting
	}
	connector, _ := node.Config["connectorId"].(string)
	if original.ID != id || original.ConnectorID != connector || original.State != "completed" {
		return recoveryReceipt(nil, "compensation_source_mismatch", id, false), fmt.Errorf("compensation source does not match confirmed original effect")
	}
	if len(original.Investigations) == 0 || original.Investigations[len(original.Investigations)-1].Outcome != "effect_confirmed" {
		return pending, ErrWaiting
	}
	return nil, nil
}

// Approval renewal is a separate explicit intent. It never dispatches a write
// and cannot replace a rejected, cancelled or consumed approval.
func (e *Engine) CheckApprovalRenewal(ctx context.Context, node domain.FlowNode, prior json.RawMessage) (string, error) {
	identity, ok := ctx.Value(identityKey{}).(observability.Identity)
	if !ok || identity.UserID == "" || len(identity.Roles) == 0 {
		return "", fmt.Errorf("current execution identity required")
	}
	if node.Operator != "connector.invoke" && node.Operator != "tool.invoke" && node.Operator != "connector.compensate" {
		return "", fmt.Errorf("node is not a connector")
	}
	var output map[string]any
	if err := json.Unmarshal(prior, &output); err != nil {
		return "", err
	}
	stored, _ := output["approval"].(map[string]any)
	id, _ := stored["id"].(string)
	if id == "" {
		return "", fmt.Errorf("approval is absent")
	}
	a, err := e.runtime.approval(ctx, identity, node, id)
	if err != nil {
		return "", err
	}
	if a.Status != "expired" {
		return "", fmt.Errorf("only an expired, unconsumed approval can be renewed")
	}
	return id, nil
}
