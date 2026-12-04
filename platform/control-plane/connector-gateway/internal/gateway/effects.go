package gateway

import (
	"context"
	"errors"
	"fmt"
	"net/url"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/effects"
	"github.com/lumo-harness/platform/connector-gateway/internal/policy"
)

// Receipt reads are access checks, not dispatch approval. Never set Approved
// to read a previous result: current policy must independently still allow it.
func (g *Gateway) lookupCurrent(ctx context.Context, realm domain.RealmID, id string) (domain.Connector, error) {
	if reg, ok := g.reg.(interface {
		LookupCurrent(context.Context, domain.RealmID, string) (domain.Connector, error)
	}); ok {
		return reg.LookupCurrent(ctx, realm, id)
	}
	return g.reg.Lookup(ctx, realm, id)
}
func executionStoreError(err error) error {
	if errors.Is(err, domain.ErrIdempotencyConflict) || errors.Is(err, domain.ErrOperation) || errors.Is(err, domain.ErrContract) {
		return err
	}
	return domain.ErrExecutionUnavailable
}
func replayResult(r effects.Record) (domain.Result, error) {
	result := domain.Result{Execution: &domain.ExecutionRef{ID: r.ID, State: r.State, Replayed: true}}
	switch r.State {
	case effects.RecordCompleted:
		if r.Result == nil {
			return result, domain.ErrOutcomeUnknown
		}
		result = *r.Result
		result.Execution = &domain.ExecutionRef{ID: r.ID, State: r.State, Replayed: true}
		return result, nil
	case effects.RecordRunning:
		return result, domain.ErrExecutionPending
	default:
		return result, domain.ErrOutcomeUnknown
	}
}

// Replay is used before consuming an approval, so a consumed approval is never
// needed again merely to return an already stored result. A miss cannot execute.
func (g *Gateway) Replay(ctx context.Context, caller domain.Caller, inv domain.Invocation) (domain.Result, bool, error) {
	if inv.IdempotencyKey == "" {
		return domain.Result{}, false, nil
	}
	if g.effects == nil {
		return domain.Result{}, false, domain.ErrExecutionUnavailable
	}
	conn, err := g.lookupCurrent(ctx, caller.Realm, inv.ConnectorID)
	if err != nil {
		return domain.Result{}, false, err
	}
	if inv.ExpectedConnectorVersion < 0 || inv.ExpectedConnectorVersion > 0 && conn.Version != inv.ExpectedConnectorVersion {
		return domain.Result{}, false, domain.ErrOperation
	}
	op, ok := conn.Operations[inv.Operation]
	if !ok {
		return domain.Result{}, false, domain.ErrOperation
	}
	target, err := buildURL(conn, op, inv)
	if err != nil {
		return domain.Result{}, false, domain.ErrOperation
	}
	caller.Approved = false
	decision, err := g.pol.Evaluate(ctx, policy.Request{Caller: caller, Connector: conn, Operation: op, Host: target.Host})
	if err != nil || !decision.Allow {
		return domain.Result{}, false, domain.ErrForbidden
	}
	record, err := g.effects.Lookup(ctx, caller, conn, inv)
	if errors.Is(err, domain.ErrNotFound) {
		return domain.Result{}, false, nil
	}
	if err != nil {
		return domain.Result{}, false, executionStoreError(err)
	}
	result, err := replayResult(record)
	return result, true, err
}

func (g *Gateway) Execution(ctx context.Context, caller domain.Caller, id string) (effects.Record, error) {
	if g.effects == nil {
		return effects.Record{}, domain.ErrExecutionUnavailable
	}
	r, err := g.effects.Get(ctx, caller, id)
	if err != nil {
		return r, err
	}
	conn, err := g.lookupCurrent(ctx, caller.Realm, r.ConnectorID)
	if err != nil {
		return effects.Record{}, err
	}
	op, ok := conn.Operations[r.Operation]
	if !ok {
		return effects.Record{}, domain.ErrOperation
	}
	target, err := url.Parse(conn.BaseURL)
	if err != nil {
		return effects.Record{}, domain.ErrForbidden
	}
	caller.Approved = false
	decision, err := g.pol.Evaluate(ctx, policy.Request{Caller: caller, Connector: conn, Operation: op, Host: target.Host})
	if err != nil || !decision.Allow {
		return effects.Record{}, domain.ErrForbidden
	}
	return r, nil
}
func (g *Gateway) Investigate(ctx context.Context, caller domain.Caller, id string, note effects.Investigation) (effects.Record, error) {
	if _, err := g.Execution(ctx, caller, id); err != nil {
		return effects.Record{}, err
	}
	return g.effects.Investigate(ctx, caller, id, note)
}

func (g *Gateway) Unresolved(ctx context.Context, caller domain.Caller, cursor string, limit int) (effects.Page, error) {
	if g.effects == nil {
		return effects.Page{}, domain.ErrExecutionUnavailable
	}
	page, err := g.effects.Unresolved(ctx, caller, cursor, limit)
	if err != nil {
		return page, err
	}
	visible := make([]effects.Record, 0, len(page.Items))
	for _, candidate := range page.Items {
		current, err := g.Execution(ctx, caller, candidate.ID)
		if errors.Is(err, domain.ErrForbidden) || errors.Is(err, domain.ErrNotFound) || errors.Is(err, domain.ErrOperation) {
			continue
		}
		if err != nil {
			return effects.Page{}, err
		}
		visible = append(visible, current)
	}
	page.Items = visible
	return page, nil
}

// OwnedExecution recovers an execution using the immutable consumed receipt ID.
// Authority/lease and the current operation grant are checked by the owned route.
func (g *Gateway) OwnedExecution(ctx context.Context, caller domain.Caller, connectorID, operation, receiptID string, version int) (effects.Record, error) {
	if g.effects == nil {
		return effects.Record{}, domain.ErrExecutionUnavailable
	}
	r, err := g.effects.Find(ctx, caller, domain.Connector{ID: connectorID, Version: version}, domain.Invocation{Operation: operation, IdempotencyKey: "owned:" + receiptID})
	if err != nil {
		return r, err
	}
	return g.Execution(ctx, caller, r.ID)
}
func (g *Gateway) validateCompensation(ctx context.Context, caller domain.Caller, conn domain.Connector, op domain.Operation, inv domain.Invocation, requireIdentity bool) error {
	if inv.Compensates == "" {
		if op.Compensates != "" {
			return fmt.Errorf("%w: compensation requires original execution", domain.ErrOperation)
		}
		return nil
	}
	if requireIdentity && inv.IdempotencyKey == "" || op.Compensates == "" || !op.Write {
		return fmt.Errorf("%w: compensation requires a declared write operation and new idempotency identity", domain.ErrOperation)
	}
	original, err := g.Execution(ctx, caller, inv.Compensates)
	if err != nil {
		return err
	}
	if original.ConnectorID != conn.ID || original.Operation != op.Compensates || original.State == effects.RecordRunning || len(original.Investigations) == 0 {
		return fmt.Errorf("%w: compensation requires matching, investigated original effect", domain.ErrOperation)
	}
	if original.Investigations[len(original.Investigations)-1].Outcome != "effect_confirmed" {
		return fmt.Errorf("%w: compensation requires evidence that the original effect occurred", domain.ErrOperation)
	}
	return nil
}
