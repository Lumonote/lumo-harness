package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/effects"
)

// QueryExecution reconciles via a declared read-only provider adapter. It
// never resends the original write, nor changes its immutable execution state.
func (g *Gateway) QueryExecution(ctx context.Context, caller domain.Caller, id string, allowed func(string, string) bool) (effects.Record, error) {
	original, err := g.Execution(ctx, caller, id)
	if err != nil {
		return effects.Record{}, err
	}
	if original.State == effects.RecordRunning {
		return effects.Record{}, domain.ErrExecutionPending
	}
	conn, err := g.lookupCurrent(ctx, caller.Realm, original.ConnectorID)
	if err != nil {
		return effects.Record{}, err
	}
	if conn.Version != original.ConnectorVersion {
		return effects.Record{}, domain.ErrIdempotencyConflict
	}
	adapter := conn.Operations[original.Operation].ResultQuery
	if adapter == nil || original.ProviderKey == "" {
		return effects.Record{}, fmt.Errorf("%w: result query adapter unavailable", domain.ErrOperation)
	}
	if allowed != nil && !allowed(conn.ID, adapter.Operation) {
		return effects.Record{}, domain.ErrForbidden
	}
	op, ok := conn.Operations[adapter.Operation]
	if !ok || op.Write || strings.ToUpper(op.Method) != "GET" {
		return effects.Record{}, domain.ErrOperation
	}
	caller.Approved = false
	result, err := g.InvokeVersion(ctx, caller, domain.Invocation{ConnectorID: conn.ID, Operation: adapter.Operation, Query: map[string]string{adapter.KeyParameter: original.ProviderKey}}, original.ConnectorVersion)
	if err != nil {
		return effects.Record{}, err
	}
	note := effects.Investigation{Outcome: "inconclusive", Evidence: "provider-query:" + id + ":" + adapter.Operation, Note: fmt.Sprintf("Provider query returned HTTP %d; resource not confirmed", result.Status)}
	if result.Status >= 200 && result.Status < 300 && result.Encoding == domain.EncodingJSON {
		var value any
		if json.Unmarshal(result.Body, &value) == nil {
			if resource, ok := jsonPointer(value, adapter.ResourceIDPointer).(string); ok && strings.TrimSpace(resource) != "" {
				note.Outcome = "effect_confirmed"
				note.ResourceID = resource
				note.Note = "Declared provider query confirmed the external resource"
			}
		}
	}
	// The read may race a connector policy change. Recheck before persisting or
	// returning provider evidence; failed lookup leaves the original unresolved.
	if _, err = g.Execution(ctx, caller, id); err != nil {
		return effects.Record{}, err
	}
	return g.effects.Investigate(ctx, caller, id, note)
}

func jsonPointer(value any, pointer string) any {
	if !strings.HasPrefix(pointer, "/") {
		return nil
	}
	for _, part := range strings.Split(pointer[1:], "/") {
		part = strings.ReplaceAll(strings.ReplaceAll(part, "~1", "/"), "~0", "~")
		switch object := value.(type) {
		case map[string]any:
			value = object[part]
		case []any:
			index, err := strconv.Atoi(part)
			if err != nil || index < 0 || index >= len(object) {
				return nil
			}
			value = object[index]
		default:
			return nil
		}
	}
	return value
}
