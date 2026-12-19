package store

import (
	"context"
	"errors"
	"math"
	"net/url"
	"strings"
	"time"
)

const deploymentDDL = `
CREATE TABLE IF NOT EXISTS llm_deployments (
 id TEXT PRIMARY KEY,
 logical_model TEXT NOT NULL REFERENCES llm_providers(model) ON DELETE CASCADE,
 actual_model TEXT NOT NULL,
 upstream_base_url TEXT NOT NULL,
 api_key TEXT NOT NULL DEFAULT '',
 price_in_per_mtok NUMERIC(20,6) NOT NULL,
 price_out_per_mtok NUMERIC(20,6) NOT NULL,
 tenant_allowlist TEXT[] NOT NULL DEFAULT '{}',
 capabilities TEXT[] NOT NULL DEFAULT '{}',
 enabled BOOLEAN NOT NULL DEFAULT true,
 healthy BOOLEAN NOT NULL DEFAULT true,
 approved_fallback BOOLEAN NOT NULL DEFAULT false,
 priority INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0,
 circuit_until TIMESTAMPTZ,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE llm_deployments ADD COLUMN IF NOT EXISTS latency_ms DOUBLE PRECISION,
 ADD COLUMN IF NOT EXISTS outcome_successes BIGINT NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS outcome_failures BIGINT NOT NULL DEFAULT 0;
ALTER TABLE llm_providers ADD COLUMN IF NOT EXISTS routing_policy TEXT NOT NULL DEFAULT 'priority' CHECK(routing_policy IN ('priority','price','latency'));
CREATE INDEX IF NOT EXISTS llm_deployment_model_idx ON llm_deployments(logical_model,priority,id);
`

type Deployment struct {
	OutcomeSuccesses int64      `json:"outcomeSuccesses"`
	OutcomeFailures  int64      `json:"outcomeFailures"`
	RoutingPolicy    string     `json:"routingPolicy"`
	LatencyMs        *float64   `json:"latencyMs"`
	APIKeySet        bool       `json:"apiKeySet"`
	Failures         int        `json:"failures"`
	CircuitUntil     *time.Time `json:"circuitUntil"`
	ID               string     `json:"id"`
	LogicalModel     string     `json:"logicalModel"`
	ActualModel      string     `json:"actualModel"`
	UpstreamBaseURL  string     `json:"upstreamBaseUrl"`
	APIKey           string     `json:"-"`
	PriceInPerMtok   float64    `json:"priceInPerMtok"`
	PriceOutPerMtok  float64    `json:"priceOutPerMtok"`
	TenantAllowlist  []string   `json:"tenantAllowlist"`
	Capabilities     []string   `json:"capabilities"`
	Enabled          bool       `json:"enabled"`
	Healthy          bool       `json:"healthy"`
	ApprovedFallback bool       `json:"approvedFallback"`
	Priority         int        `json:"priority"`
}

func (s *Store) PutDeployment(ctx context.Context, d Deployment, key *string) error {
	if d.RoutingPolicy != "" && d.RoutingPolicy != "priority" && d.RoutingPolicy != "price" && d.RoutingPolicy != "latency" {
		return errors.New("invalid routing policy")
	}
	u, err := url.Parse(d.UpstreamBaseURL)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("invalid deployment URL")
	}
	if d.ID == "" || len(d.ID) > 128 || strings.Contains(d.ID, "/") || d.LogicalModel == "" || d.ActualModel == "" || len(d.ActualModel) > 256 {
		return errors.New("invalid deployment identity")
	}
	for _, v := range []float64{d.PriceInPerMtok, d.PriceOutPerMtok} {
		if v < 0 || math.IsNaN(v) || math.IsInf(v, 0) {
			return errors.New("invalid deployment rate")
		}
	}
	for _, v := range append(append([]string{}, d.Capabilities...), d.TenantAllowlist...) {
		if v == "" || len(v) > 256 {
			return errors.New("invalid deployment allowlist")
		}
	}
	if d.TenantAllowlist == nil {
		d.TenantAllowlist = []string{}
	}
	if d.Capabilities == nil {
		d.Capabilities = []string{}
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, `INSERT INTO llm_deployments(id,logical_model,actual_model,upstream_base_url,api_key,price_in_per_mtok,price_out_per_mtok,tenant_allowlist,capabilities,enabled,healthy,approved_fallback,priority)
 VALUES($1,$2,$3,$4,coalesce($5,''),$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(id) DO UPDATE SET logical_model=$2,actual_model=$3,upstream_base_url=$4,api_key=coalesce($5,llm_deployments.api_key),price_in_per_mtok=$6,price_out_per_mtok=$7,tenant_allowlist=$8,capabilities=$9,enabled=$10,healthy=$11,approved_fallback=$12,priority=$13,
 outcome_successes=CASE WHEN (llm_deployments.logical_model,llm_deployments.actual_model,llm_deployments.upstream_base_url)=($2,$3,$4) THEN llm_deployments.outcome_successes ELSE 0 END,
 outcome_failures=CASE WHEN (llm_deployments.logical_model,llm_deployments.actual_model,llm_deployments.upstream_base_url)=($2,$3,$4) THEN llm_deployments.outcome_failures ELSE 0 END,
 latency_ms=CASE WHEN (llm_deployments.logical_model,llm_deployments.actual_model,llm_deployments.upstream_base_url)=($2,$3,$4) THEN llm_deployments.latency_ms END,updated_at=now()`,
		d.ID, d.LogicalModel, d.ActualModel, d.UpstreamBaseURL, key, d.PriceInPerMtok, d.PriceOutPerMtok, d.TenantAllowlist, d.Capabilities, d.Enabled, d.Healthy, d.ApprovedFallback, d.Priority)
	if err != nil {
		return err
	}
	if d.RoutingPolicy != "" {
		if _, err = tx.Exec(ctx, `UPDATE llm_providers SET routing_policy=$2 WHERE model=$1`, d.LogicalModel, d.RoutingPolicy); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
func (s *Store) Deployments(ctx context.Context, model, tenant string, capabilities []string) ([]Deployment, error) {
	// A configured deployment set is authoritative: never bypass a disabled/denied set via legacy provider.
	var count int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM llm_deployments WHERE logical_model=$1`, model).Scan(&count); err != nil {
		return nil, err
	}
	if count == 0 {
		p, err := s.Provider(ctx, model)
		if err != nil {
			return nil, err
		}
		return []Deployment{{ID: "legacy:" + model, LogicalModel: model, ActualModel: model, UpstreamBaseURL: p.UpstreamBaseURL, APIKey: p.APIKey, PriceInPerMtok: p.PriceInPerMtok, PriceOutPerMtok: p.PriceOutPerMtok, Enabled: true, Healthy: true}}, nil
	}
	if capabilities == nil {
		capabilities = []string{}
	}
	rows, err := s.pool.Query(ctx, `SELECT d.id,d.logical_model,d.actual_model,d.upstream_base_url,d.api_key,d.price_in_per_mtok,d.price_out_per_mtok,d.approved_fallback,d.priority,p.routing_policy,d.latency_ms FROM llm_deployments d JOIN llm_providers p ON p.model=d.logical_model
 WHERE d.logical_model=$1 AND p.enabled AND d.enabled AND d.healthy AND (d.circuit_until IS NULL OR d.circuit_until<=now()) AND (d.approved_fallback OR d.id=(SELECT id FROM llm_deployments WHERE logical_model=$1 ORDER BY priority,id LIMIT 1)) AND $2=ANY(d.tenant_allowlist) AND d.capabilities @> $3::text[] ORDER BY CASE WHEN p.routing_policy='price' THEN greatest(d.price_in_per_mtok,d.price_out_per_mtok) END ASC NULLS LAST,CASE WHEN p.routing_policy='latency' THEN d.latency_ms END ASC NULLS LAST,d.priority,d.id`, model, tenant, capabilities)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []Deployment{}
	for rows.Next() {
		var d Deployment
		if err = rows.Scan(&d.ID, &d.LogicalModel, &d.ActualModel, &d.UpstreamBaseURL, &d.APIKey, &d.PriceInPerMtok, &d.PriceOutPerMtok, &d.ApprovedFallback, &d.Priority, &d.RoutingPolicy, &d.LatencyMs); err != nil {
			return nil, err
		}
		result = append(result, d)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	if len(result) == 0 {
		return nil, ErrUnknownModel
	}
	return result, nil
}

// A non-retryable rejection or an incomplete stream is not a successful
// call, even when it does not count toward opening a provider circuit.
type DeploymentResult struct {
	Complete, HealthFailure bool
	Duration                time.Duration
}

func (s *Store) DeploymentOutcome(ctx context.Context, d Deployment, outcome DeploymentResult) error {
	if strings.HasPrefix(d.ID, "legacy:") {
		return nil
	}
	// Ignore late completions if the deployment ID has changed destinations.
	ok := outcome.Complete && !outcome.HealthFailure
	ms := float64(outcome.Duration.Microseconds()) / 1000
	_, err := s.pool.Exec(ctx, `UPDATE llm_deployments SET
 outcome_successes=outcome_successes + CASE WHEN $5 THEN 1 ELSE 0 END,
 outcome_failures=outcome_failures + CASE WHEN $5 THEN 0 ELSE 1 END,
 failures=CASE WHEN $6 THEN failures+1 ELSE 0 END,
 circuit_until=CASE WHEN NOT $6 THEN NULL WHEN failures+1>=3 THEN now()+interval '30 seconds' ELSE circuit_until END,
 latency_ms=CASE WHEN $5 THEN coalesce(latency_ms*0.8+$7::double precision*0.2,$7) ELSE latency_ms END
 WHERE id=$1 AND logical_model=$2 AND actual_model=$3 AND upstream_base_url=$4`,
		d.ID, d.LogicalModel, d.ActualModel, d.UpstreamBaseURL, ok, outcome.HealthFailure, ms)
	return err
}

// AllDeployments is the admin read model; secrets are never selected.
func (s *Store) AllDeployments(ctx context.Context) ([]Deployment, error) {
	rows, err := s.pool.Query(ctx, `SELECT d.id,d.logical_model,d.actual_model,d.upstream_base_url,d.api_key<>'',d.price_in_per_mtok,d.price_out_per_mtok,d.tenant_allowlist,d.capabilities,d.enabled,d.healthy,d.approved_fallback,d.priority,d.failures,d.circuit_until,p.routing_policy,d.latency_ms,d.outcome_successes,d.outcome_failures FROM llm_deployments d JOIN llm_providers p ON p.model=d.logical_model ORDER BY logical_model,priority,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []Deployment{}
	for rows.Next() {
		var d Deployment
		if err = rows.Scan(&d.ID, &d.LogicalModel, &d.ActualModel, &d.UpstreamBaseURL, &d.APIKeySet, &d.PriceInPerMtok, &d.PriceOutPerMtok, &d.TenantAllowlist, &d.Capabilities, &d.Enabled, &d.Healthy, &d.ApprovedFallback, &d.Priority, &d.Failures, &d.CircuitUntil, &d.RoutingPolicy, &d.LatencyMs, &d.OutcomeSuccesses, &d.OutcomeFailures); err != nil {
			return nil, err
		}
		result = append(result, d)
	}
	return result, rows.Err()
}
