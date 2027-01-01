package store

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// PlanCosts describes posted entries only. Current, retry and failed amounts
// overlap. Only TaskOnlyUSD and amounts assigned to individual runs are disjoint.
type PlanCosts struct {
	Available   bool          `json:"available"`
	USD         *float64      `json:"usd"`
	CurrentUSD  *float64      `json:"current_usd"`
	RetryUSD    *float64      `json:"retry_usd"`
	FailedUSD   *float64      `json:"failed_usd"`
	TaskOnlyUSD *float64      `json:"task_only_usd"`
	Tokens      *int64        `json:"tokens"`
	Attempts    int           `json:"attempts"`
	Runs        []PlanRunCost `json:"runs"`
}

type PlanRunCost struct {
	Run     string   `json:"run"`
	Attempt int      `json:"attempt"`
	Worker  string   `json:"worker"`
	State   string   `json:"state"`
	Source  string   `json:"source"`
	USD     *float64 `json:"usd"`
	Tokens  *int64   `json:"tokens"`
}

// A single query batches all visible tasks. Match the subagent-host contract
// on realm, project, session, task, run and agent. Never infer an earlier
// attempt's worker from the current assignee or order entries by timestamp.
const planCostBase = `
WITH runs AS (
 SELECT r.id,r.task_id,r.worker_id,r.attempt,r.state,r.realm,t.project_id,r.session_ref,
   h.run_id AS current_run, row_number() OVER (PARTITION BY r.task_id ORDER BY r.attempt DESC) AS recent
 FROM governance_task_runs r
 JOIN governance_delegation_tasks t ON t.realm=r.realm AND t.id=r.task_id
 LEFT JOIN governance_progress_heads h ON h.realm=r.realm AND h.task_id=r.task_id
 WHERE r.task_id=ANY($1::text[])
), sessions AS (
 SELECT realm,project_id,task_id,session_ref,count(*) AS n,min(id) AS first_run,
   EXISTS(SELECT FROM governance_task_runs o WHERE o.realm=s.realm AND o.session_ref<>''
       AND o.session_ref=s.session_ref AND o.task_id<>s.task_id) AS shared
 FROM runs s WHERE session_ref<>'' GROUP BY realm,project_id,task_id,session_ref
), entries AS (
 SELECT s.task_id,
   CASE WHEN bound.id IS NOT NULL THEN bound.id WHEN s.n=1 THEN s.first_run END AS run_id,
   bound.id IS NOT NULL AS traced, l.cost_usd, `

const planCostJoin = ` AS tokens
 FROM sessions s JOIN usage_ledger l ON l.realm=s.realm AND l.project_id=s.project_id AND l.session_ref=s.session_ref
 LEFT JOIN runs bound ON bound.task_id=s.task_id AND bound.session_ref=s.session_ref AND `

// Conflicting governed markers cannot fall back to the session heuristic.
// A legacy session spanning attempts contributes once to the task, never to
// each run. Nothing identifying another task or a raw session leaves this query.
const planCostTotals = `
), assigned AS (
 SELECT task_id,run_id,sum(cost_usd) AS usd,sum(tokens)::bigint AS tokens,
   CASE WHEN bool_and(traced) THEN 'trace' WHEN bool_or(traced) THEN 'mixed' ELSE 'session' END AS source
 FROM entries GROUP BY task_id,run_id
), totals AS (
 SELECT a.task_id,sum(a.usd)::float8 AS total,
   (sum(a.usd) FILTER (WHERE a.run_id=r.current_run))::float8 AS current_run,
   (sum(a.usd) FILTER (WHERE r.attempt>1))::float8 AS retries,
   (sum(a.usd) FILTER (WHERE r.state='FAILED'))::float8 AS failed,
   (sum(a.usd) FILTER (WHERE a.run_id IS NULL))::float8 AS task_only,
   sum(a.tokens)::bigint AS tokens
 FROM assigned a LEFT JOIN runs r ON r.task_id=a.task_id AND r.id=a.run_id GROUP BY a.task_id
)
SELECT r.task_id,t.total,t.current_run,t.retries,t.failed,t.task_only,t.tokens,count(*),
 CASE WHEN $2::bool THEN jsonb_agg(jsonb_build_object(
   'run',r.id,'attempt',r.attempt,'worker',r.worker_id,'state',r.state,
   'source',coalesce(a.source,CASE WHEN r.session_ref='' THEN 'no_session'
     WHEN s.shared THEN 'shared_task' WHEN s.n>1 THEN 'shared_run' ELSE 'unmetered' END),
   'usd',a.usd,'tokens',a.tokens) ORDER BY r.attempt DESC) FILTER (WHERE r.recent<=32) END
 FROM runs r LEFT JOIN totals t ON t.task_id=r.task_id
 LEFT JOIN assigned a ON a.task_id=r.task_id AND a.run_id=r.id
 LEFT JOIN sessions s ON s.task_id=r.task_id AND s.session_ref=r.session_ref
 GROUP BY r.task_id,t.total,t.current_run,t.retries,t.failed,t.task_only,t.tokens`

func planCosts(ctx context.Context, tx pgx.Tx, ids []string, detail bool) (map[string]PlanCosts, error) {
	result := make(map[string]PlanCosts, len(ids))
	if len(ids) == 0 {
		return result, nil
	}
	var metered, traces, tokens bool
	if err := tx.QueryRow(ctx, `SELECT
 count(*) FILTER (WHERE attname IN ('realm','project_id','session_ref','cost_usd'))=4,
 count(*) FILTER (WHERE attname IN ('component_id','feature','trace_id','agent_id'))=4,
 count(*) FILTER (WHERE attname IN ('tokens','cost_type'))=2
 FROM pg_attribute WHERE attrelid=to_regclass('usage_ledger') AND NOT attisdropped`).Scan(&metered, &traces, &tokens); err != nil {
		return nil, err
	}
	if !metered {
		return result, nil
	}
	tokenExpr := "NULL::bigint"
	if tokens {
		tokenExpr = "CASE WHEN l.cost_type='llm.tokens' THEN l.tokens END"
	}
	match, filter := "false", "NOT s.shared"
	if traces {
		match = `l.component_id='subagent-host' AND l.feature='governed:'||s.task_id
 AND l.trace_id='run:'||bound.id AND bound.worker_id='agent:'||l.agent_id`
		filter = `(bound.id IS NOT NULL OR (NOT s.shared AND NOT
   (coalesce(l.feature,'') LIKE 'governed:%' OR (l.component_id='subagent-host' AND coalesce(l.trace_id,'') LIKE 'run:%'))))`
	}
	query := planCostBase + tokenExpr + planCostJoin + match + " WHERE " + filter + planCostTotals
	rows, err := tx.Query(ctx, query, ids, detail)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		c := PlanCosts{Available: true}
		if err := rows.Scan(&id, &c.USD, &c.CurrentUSD, &c.RetryUSD, &c.FailedUSD, &c.TaskOnlyUSD, &c.Tokens, &c.Attempts, &c.Runs); err != nil {
			return nil, err
		}
		result[id] = c
	}
	return result, rows.Err()
}
