package engine

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/observability"
)

type answerAuthorityKey struct{}
type answerAuthority func(context.Context) error
type answerRecorderKey struct{}
type recoveredAnswerKey struct{}

func recoveredAnswerNode(ctx context.Context) string {
	wait, _ := ctx.Value(recoveredAnswerKey{}).(store.AnswerWait)
	return wait.NodeID
}

// This authority exists only in the automatic durable recorder. Refresh all
// membership, run, generation and operator predicates before each admission.
func (m DurableRecorder) answerAuthority(node domain.FlowNode, initial observability.Identity, flow string) answerAuthority {
	return func(ctx context.Context) error {
		current, err := m.Store.AutomationIdentity(ctx, initial.Realm, flow)
		if err != nil {
			return err
		}
		if current.UserID != initial.UserID || current.DeptID != initial.DeptID || current.ProjectID != initial.ProjectID || !slices.Equal(current.Roles, initial.Roles) {
			return store.ErrManagementForbidden
		}
		return m.Store.CheckAnswerNode(ctx, m.RunID, m.Generation, node.ID, initial.UserID)
	}
}

func (config RuntimeConfig) answerCapacityEligible(ctx context.Context, node domain.FlowNode) bool {
	enabled, _ := node.Config["waitForCapacity"].(bool)
	_, automatic := ctx.Value(answerAuthorityKey{}).(answerAuthority)
	trace, _ := ctx.Value(wakeTraceKey{}).(string)
	scope, _ := ctx.Value(executionKey{}).(string)
	return enabled && automatic && trace != "" && scope != "" && config.Capacity.Mode != "" && node.Operator == "llm.answer"
}

// The trigger is data, never a source for model options or retry policy.
func answerCapacityArgs(node domain.FlowNode, input any) (map[string]any, error) {
	model, _ := node.Config["model"].(string)
	if strings.TrimSpace(model) == "" {
		return nil, fmt.Errorf("scheduled answer requires a configured model")
	}
	out := map[string]any{"model": model, "stream": false}
	for k, v := range node.Config {
		switch k {
		case "waitForCapacity", "model", "instruction":
		case "max_tokens", "max_completion_tokens", "temperature":
			out[k] = v
		default:
			return nil, fmt.Errorf("unsupported scheduled answer option %s", k)
		}
	}
	content, ok := input.(string)
	if !ok {
		raw, err := json.Marshal(input)
		if err != nil {
			return nil, err
		}
		content = string(raw)
	}
	messages := []map[string]string{}
	if instruction, ok := node.Config["instruction"].(string); ok && strings.TrimSpace(instruction) != "" {
		messages = append(messages, map[string]string{"role": "system", "content": instruction})
	}
	out["messages"] = append(messages, map[string]string{"role": "user", "content": content})
	return out, nil
}

func (config RuntimeConfig) invokeAnswer(ctx context.Context, req *http.Request, payload []byte, id observability.Identity, node domain.FlowNode) (*http.Response, error) {
	authorize, _ := ctx.Value(answerAuthorityKey{}).(answerAuthority)
	if authorize == nil || !config.answerCapacityEligible(ctx, node) {
		return nil, store.ErrManagementForbidden
	}
	scope, _ := ctx.Value(executionKey{}).(string)
	trace, _ := ctx.Value(wakeTraceKey{}).(string)
	raw, _ := json.Marshal([]string{id.Realm, scope, node.ID})
	sum := sha256.Sum256(raw)
	operation := hex.EncodeToString(sum[:])
	deadline := time.Now().Add(5 * time.Minute)
	scopeData, _ := json.Marshal([]any{id, trace, json.RawMessage(payload)})
	digest := sha256.Sum256(scopeData)
	fingerprint := hex.EncodeToString(digest[:])
	recorder, durable := ctx.Value(answerRecorderKey{}).(DurableRecorder)
	wait := store.AnswerWait{NodeID: node.ID, Operation: operation, Fingerprint: fingerprint}
	if previous, ok := ctx.Value(recoveredAnswerKey{}).(store.AnswerWait); ok && previous.NodeID == node.ID {
		if !durable || !observability.ValidCapacityReceipt(previous.Receipt) || previous.Operation != operation || previous.Fingerprint != fingerprint {
			return nil, store.ErrResumeConflict
		}
		wait = previous
		deadline = previous.Deadline
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("scheduled answer capacity wait expired before dispatch")
		}
		if err := authorize(ctx); err != nil {
			return nil, err
		}
		attempt := req.Clone(ctx)
		attempt.Body = io.NopCloser(bytes.NewReader(payload))
		if wait.Receipt != "" {
			attempt.URL.Path = observability.FlowAnswerResumePath
			attempt.URL.RawPath = ""
		}
		if err := config.Capacity.SignAnswerAttempt(attempt, payload, id, trace, operation, wait.Receipt); err != nil {
			return nil, err
		}
		if wait.Receipt != "" && durable {
			if err := recorder.Store.ConsumeAnswerWait(ctx, recorder.RunID, recorder.Generation, wait); err != nil {
				return nil, err
			}
		}
		res, err := config.Client.Do(attempt)
		// Network errors, ambiguous writes and provider rejections never permit
		// automatic replay. The gateway alone produces this pre-dispatch receipt.
		if err != nil {
			return nil, fmt.Errorf("%w: scheduled answer transport failed: %v", ErrUnknown, err)
		}
		if config.Capacity.Mode != "auto" || res.StatusCode != http.StatusTooEarly || res.Header.Get("X-Lumo-Capacity") != "not-dispatched" {
			return res, nil
		}
		var receipt struct {
			Error string `json:"error"`
		}
		raw, readErr := io.ReadAll(io.LimitReader(res.Body, 1025))
		res.Body.Close()
		seconds, err := strconv.Atoi(res.Header.Get("Retry-After"))
		token := res.Header.Get(observability.CapacityReceiptHeader)
		if readErr != nil || len(raw) > 1024 || json.Unmarshal(raw, &receipt) != nil || receipt.Error != "capacity_wait" || err != nil || seconds < 1 || seconds > 300 || !observability.ValidCapacityReceipt(token) || wait.Receipt == token {
			return nil, fmt.Errorf("%w: invalid capacity receipt", ErrUnknown)
		}
		delay := time.Duration(seconds)*time.Second + time.Duration(rand.IntN(500))*time.Millisecond
		if waitDeadline, ok := ctx.Deadline(); ok && waitDeadline.Before(deadline) {
			deadline = waitDeadline
		}
		if time.Until(deadline) <= delay {
			return nil, fmt.Errorf("scheduled answer capacity unavailable before deadline")
		}
		wait.Receipt, wait.Deadline = token, deadline
		if durable {
			if err := recorder.Store.ParkAnswer(ctx, recorder.RunID, recorder.Generation, wait, delay); err != nil {
				return nil, err
			}
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
}
