package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/llm-gateway/internal/domain"
)

// The canonical DDL is control-plane/metering-schema/settlement.sql.
// A pending intent is durable before any upstream dispatch; unknown usage retains liability.
type IntentInput struct {
	Realm                                            string
	Context                                          domain.Attribution
	TraceID, LogicalModel, ActualModel, DeploymentID string
	RateIn, RateOut                                  float64
	MaxTokens                                        int64
	Strict                                           bool
}
type Observation struct {
	RateIn            *float64 `json:"rateIn,omitempty"`
	RateOut           *float64 `json:"rateOut,omitempty"`
	State             string   `json:"state"`
	InputTokens       int64    `json:"inputTokens"`
	OutputTokens      int64    `json:"outputTokens"`
	ActualModel       string   `json:"actualModel,omitempty"`
	UpstreamRequestID string   `json:"upstreamRequestId,omitempty"`
}
type PendingIntent struct {
	TraceID           string             `json:"traceId"`
	Strict            bool               `json:"strict"`
	ReservedTokens    int64              `json:"reservedTokens"`
	ReservedCents     float64            `json:"reservedCents"`
	RateIn            *float64           `json:"rateIn"`
	RateOut           *float64           `json:"rateOut"`
	Observed          json.RawMessage    `json:"observed"`
	CreatedAt         time.Time          `json:"createdAt"`
	UpdatedAt         time.Time          `json:"updatedAt"`
	ID                string             `json:"id"`
	Context           domain.Attribution `json:"context"`
	LogicalModel      string             `json:"logicalModel"`
	ActualModel       string             `json:"actualModel"`
	DeploymentID      string             `json:"deploymentId"`
	Phase             string             `json:"phase"`
	UsageState        string             `json:"usageState"`
	UpstreamRequestID string             `json:"upstreamRequestId"`
}

func (s *Store) BeginIntent(ctx context.Context, in IntentInput) (ReserveResult, string, error) {
	if err := s.ExpirePrepared(ctx); err != nil {
		return ReserveResult{}, "", err
	}
	need := int64(1)
	cents := float64(0)
	if in.Strict {
		if in.MaxTokens <= 0 || math.IsNaN(in.RateIn) || math.IsNaN(in.RateOut) || math.IsInf(in.RateIn, 0) || math.IsInf(in.RateOut, 0) || in.RateIn < 0 || in.RateOut < 0 {
			return ReserveResult{}, "", errors.New("strict reservation requires bounded tokens and rates")
		}
		need = in.MaxTokens
		cents = float64(need) * math.Max(in.RateIn, in.RateOut) / 1e4
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ReserveResult{}, "", err
	}
	defer tx.Rollback(ctx)
	scopeRef, err := delegatedScope(ctx, tx, in.Context, in.Realm)
	if err != nil {
		return ReserveResult{}, "", err
	}
	worst := domain.StateWithin
	for _, key := range []struct{ kind, id, field string }{{"user", in.Context.UserID, "userId"}, {"project", in.Context.ProjectID, "projectId"}} {
		row, e := treeRow(ctx, tx, key.kind, key.id)
		if e != nil {
			return ReserveResult{}, "", e
		}
		var held int64
		e = tx.QueryRow(ctx, `SELECT coalesce(sum(greatest(reserved_tokens-coalesce(accounted_tokens,0),0)),0) FROM llm_meter_intents WHERE strict AND phase IN ('prepared','dispatched','pending') AND context->>$1=$2`, key.field, key.id).Scan(&held)
		if e != nil {
			return ReserveResult{}, "", e
		}
		state := domain.StateOfTree(row, need+held)
		worst = domain.WorseOf(worst, state)
		if state == domain.StateHard {
			return ReserveResult{false, "denied-" + key.kind + "-budget", state}, "", nil
		}
	}
	var cap, spent float64
	err = tx.QueryRow(ctx, `SELECT cap_cents,spent_cents FROM budget_scope_caps WHERE scope='governed-run' AND id=$1 FOR UPDATE`, scopeRef).Scan(&cap, &spent)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return ReserveResult{}, "", err
	}
	if err == nil {
		var held float64
		if err = tx.QueryRow(ctx, `SELECT coalesce(sum(reserved_cents),0) FROM llm_meter_intents WHERE strict AND phase IN ('prepared','dispatched','pending') AND scope_ref=$1`, scopeRef).Scan(&held); err != nil {
			return ReserveResult{}, "", err
		}
		if spent+held >= cap || spent+held+cents > cap {
			return ReserveResult{false, "denied-scope-budget", domain.StateHard}, "", nil
		}
	}
	raw, _ := json.Marshal(in.Context)
	var id string
	reserved := int64(0)
	if in.Strict {
		reserved = need
	}
	err = tx.QueryRow(ctx, `INSERT INTO llm_meter_intents(id,context,trace_id,logical_model,actual_model,deployment_id,rate_in,rate_out,strict,reserved_tokens,reserved_cents,scope_ref,realm)
 VALUES(gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`, raw, in.TraceID, in.LogicalModel, in.ActualModel, in.DeploymentID, in.RateIn, in.RateOut, in.Strict, reserved, cents, scopeRef, in.Realm).Scan(&id)
	if err != nil {
		return ReserveResult{}, "", err
	}
	err = tx.Commit(ctx)
	return ReserveResult{true, "ok", worst}, id, err
}
func (s *Store) DispatchIntent(ctx context.Context, id string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var realm, scopeRef string
	var raw []byte
	if err = tx.QueryRow(ctx, `SELECT context,realm,coalesce(scope_ref,context->>'sessionRef') FROM llm_meter_intents WHERE id=$1 FOR UPDATE`, id).Scan(&raw, &realm, &scopeRef); err != nil {
		return err
	}
	var a domain.Attribution
	if err = json.Unmarshal(raw, &a); err != nil {
		return err
	}
	currentScope, err := delegatedScope(ctx, tx, a, realm)
	if err != nil {
		return err
	}
	if currentScope != scopeRef {
		return errors.New("delegated monetary pool changed before dispatch")
	}

	r, err := tx.Exec(ctx, `UPDATE llm_meter_intents SET phase='dispatched',updated_at=now() WHERE id=$1 AND phase='prepared' AND prepared_expires_at>clock_timestamp() AND created_at>clock_timestamp()-interval '2 minutes'`, id)
	if err != nil {
		return err
	}
	if r.RowsAffected() != 1 {
		return errors.New("intent is not dispatchable")
	}
	return tx.Commit(ctx)
}

func (s *Store) ReleaseIntent(ctx context.Context, id string) error {
	_, err := s.pool.Exec(ctx, `UPDATE llm_meter_intents SET phase='released',updated_at=now() WHERE id=$1 AND phase='prepared'`, id)
	return err
}
func (s *Store) ObserveIntent(ctx context.Context, id string, o Observation) error {
	raw, err := json.Marshal(o)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `UPDATE llm_meter_intents SET observed=$2,usage_state=$3,upstream_request_id=$4,phase='pending',updated_at=now() WHERE id=$1 AND phase IN ('dispatched','pending')`, id, raw, o.State, o.UpstreamRequestID)
	if err != nil {
		return err
	}
	if o.State == "known" {
		_, err = s.SettleIntent(ctx, id, nil, "", "")
	}
	return err
}

// SettleIntent is exactly once: intent state, budget deduction and outbox entry share a transaction.
// Operator overrides need evidence and identity; caller must be an authenticated control-plane admin.
func (s *Store) SettleIntent(ctx context.Context, id string, override *Observation, actor, evidence string) (bool, error) {
	if override != nil && (strings.TrimSpace(actor) == "" || strings.TrimSpace(evidence) == "" || override.State != "known") {
		return false, errors.New("reconciliation requires known usage, actor and evidence")
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var raw, observed []byte
	var phase, trace, logical, actual, deployment, requestID, scopeRef, realm string
	var rateIn, rateOut *float64
	var accountedTokens *int64
	err = tx.QueryRow(ctx, `SELECT context,observed,phase,trace_id,logical_model,actual_model,deployment_id,upstream_request_id,rate_in,rate_out,coalesce(scope_ref,context->>'sessionRef'),accounted_tokens,realm FROM llm_meter_intents WHERE id=$1 FOR UPDATE`, id).Scan(&raw, &observed, &phase, &trace, &logical, &actual, &deployment, &requestID, &rateIn, &rateOut, &scopeRef, &accountedTokens, &realm)
	if err != nil {
		return false, err
	}
	if phase == "settled" || phase == "released" {
		return false, nil
	}
	var a domain.Attribution
	if err = json.Unmarshal(raw, &a); err != nil {
		return false, err
	}
	a.Realm = realm
	var o Observation
	if override != nil {
		o = *override
	} else if len(observed) > 0 {
		if err = json.Unmarshal(observed, &o); err != nil {
			return false, err
		}
	}
	if override != nil {
		// Fill only missing prices. Keep any rate captured at admission, even
		// when a client submits both fields while reconciling a partial quote.
		if rateIn == nil {
			rateIn = override.RateIn
		}
		if rateOut == nil {
			rateOut = override.RateOut
		}
		o.RateIn, o.RateOut = rateIn, rateOut
	}
	if o.State != "known" {
		return false, nil
	}
	if o.InputTokens < 0 || o.OutputTokens < 0 || o.InputTokens > math.MaxInt64-o.OutputTokens {
		return false, errors.New("invalid usage")
	}
	tokens := o.InputTokens + o.OutputTokens
	delta := tokens
	if accountedTokens != nil {
		delta -= *accountedTokens
	}
	for _, key := range []struct{ kind, id string }{{"user", a.UserID}, {"project", a.ProjectID}} {
		if _, err = tx.Exec(ctx, `UPDATE budget_trees SET budget=budget-$3 WHERE kind=$1 AND id=$2`, key.kind, key.id, delta); err != nil {
			return false, err
		}
	}
	observed, _ = json.Marshal(o)
	if _, err = tx.Exec(ctx, `UPDATE llm_meter_intents SET accounted_tokens=$2,observed=$3,usage_state='known',updated_at=now() WHERE id=$1`, id, tokens, observed); err != nil {
		return false, err
	}
	if rateIn == nil || rateOut == nil {
		return false, tx.Commit(ctx)
	}
	if math.IsNaN(*rateIn) || math.IsNaN(*rateOut) || math.IsInf(*rateIn, 0) || math.IsInf(*rateOut, 0) || *rateIn < 0 || *rateOut < 0 {
		return false, errors.New("invalid rate")
	}
	cost := (float64(o.InputTokens)**rateIn + float64(o.OutputTokens)**rateOut) / 1e6
	if math.IsNaN(cost) || math.IsInf(cost, 0) || cost < 0 {
		return false, errors.New("invalid cost")
	}
	if _, err = tx.Exec(ctx, `UPDATE budget_scope_caps SET spent_cents=spent_cents+$2 WHERE scope='governed-run' AND id=$1`, scopeRef, cost*100); err != nil {
		return false, err
	}
	if o.ActualModel != "" {
		actual = o.ActualModel
	}
	if o.UpstreamRequestID != "" {
		requestID = o.UpstreamRequestID
	}
	event := map[string]any{"context": a, "costType": "llm.tokens", "qty": tokens, "unit": "tokens", "traceId": trace, "emitter": "llm-gateway", "costUsd": cost, "tokens": tokens, "model": actual, "logicalModel": logical, "deploymentId": deployment, "usageState": "known", "upstreamRequestId": requestID, "rateIn": *rateIn, "rateOut": *rateOut, "intentId": id}
	payload, _ := json.Marshal(event)
	observed, _ = json.Marshal(o)
	if _, err = tx.Exec(ctx, `INSERT INTO usage_event_outbox(event_key,payload) VALUES($1,$2)`, "llm:"+id, payload); err != nil {
		return false, err
	}
	if _, err = tx.Exec(ctx, `UPDATE llm_meter_intents SET phase='settled',usage_state='known',observed=$2,settlement=$3,actor=$4,evidence=$5,upstream_request_id=$6,rate_in=$7,rate_out=$8,updated_at=now() WHERE id=$1`, id, observed, payload, actor, evidence, requestID, rateIn, rateOut); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}
func (s *Store) PendingIntents(ctx context.Context) ([]PendingIntent, error) {
	rows, err := s.pool.Query(ctx, `SELECT id,context,logical_model,actual_model,deployment_id,phase,usage_state,upstream_request_id,trace_id,strict,reserved_tokens,reserved_cents,rate_in,rate_out,observed,created_at,updated_at FROM llm_meter_intents WHERE phase IN ('prepared','dispatched','pending') ORDER BY created_at LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []PendingIntent{}
	for rows.Next() {
		var in PendingIntent
		var raw []byte
		if err = rows.Scan(&in.ID, &raw, &in.LogicalModel, &in.ActualModel, &in.DeploymentID, &in.Phase, &in.UsageState, &in.UpstreamRequestID, &in.TraceID, &in.Strict, &in.ReservedTokens, &in.ReservedCents, &in.RateIn, &in.RateOut, &in.Observed, &in.CreatedAt, &in.UpdatedAt); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(raw, &in.Context); err != nil {
			return nil, err
		}
		result = append(result, in)
	}
	return result, rows.Err()
}
func (s *Store) ExpirePrepared(ctx context.Context) error {
	_, err := s.pool.Exec(ctx, `UPDATE llm_meter_intents SET phase='released',updated_at=now(),evidence='prepared lease expired before dispatch' WHERE phase='prepared' AND (prepared_expires_at<=clock_timestamp() OR created_at<=clock_timestamp()-interval '2 minutes')`)
	return err
}
func (s *Store) RetrySettlements(ctx context.Context) error {
	if err := s.ExpirePrepared(ctx); err != nil {
		return err
	}
	rows, err := s.pool.Query(ctx, `SELECT id FROM llm_meter_intents WHERE phase='pending' AND usage_state='known' AND (accounted_tokens IS NULL OR (rate_in IS NOT NULL AND rate_out IS NOT NULL)) ORDER BY created_at LIMIT 100`)
	if err != nil {
		return err
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err = s.SettleIntent(ctx, id, nil, "", ""); err != nil {
			return fmt.Errorf("retry %s: %w", id, err)
		}
	}
	return nil
}

// Only a persisted, adopted capability may map a remote child to its parent pool.
// No client-selected header or request field can name a different monetary scope.
func delegatedScope(ctx context.Context, tx pgx.Tx, a domain.Attribution, realm string) (string, error) {
	var raw []byte
	var active bool
	var grantRealm string
	err := tx.QueryRow(ctx, `WITH RECURSIVE chain AS (
 SELECT id,parent_id,attribution,revoked_at,expires_at,adopted_at FROM llm_meter_delegations WHERE child_session=$1
 UNION ALL SELECT p.id,p.parent_id,p.attribution,p.revoked_at,p.expires_at,p.adopted_at FROM llm_meter_delegations p JOIN chain c ON p.id=c.parent_id
 ) SELECT d.realm,d.attribution,(SELECT bool_and(revoked_at IS NULL AND expires_at>clock_timestamp() AND adopted_at IS NOT NULL) FROM chain)
 FROM llm_meter_delegations d WHERE child_session=$1`, a.SessionRef).Scan(&grantRealm, &raw, &active)
	if errors.Is(err, pgx.ErrNoRows) {
		return a.SessionRef, nil
	}
	if err != nil {
		return "", err
	}
	var grant struct {
		Context struct {
			UserID    string `json:"userId"`
			ProjectID string `json:"projectId"`
		} `json:"context"`
		BudgetScopeRef string `json:"budgetScopeRef"`
	}
	if err = json.Unmarshal(raw, &grant); err != nil {
		return "", err
	}
	if !active || grantRealm != realm || grant.Context.UserID != a.UserID || grant.Context.ProjectID != a.ProjectID || grant.BudgetScopeRef == "" {
		return "", errors.New("invalid delegated metering authority")
	}
	return grant.BudgetScopeRef, nil
}
