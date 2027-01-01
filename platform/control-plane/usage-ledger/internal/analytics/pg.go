package analytics

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"
)

// PgSource 在 PG 台账上做日粒度分组聚合。
//
// 这是**唯一**的查询源：台账是 append-only 的权威表，日聚合直接在上面分组即可。
// 慢的原因很直接——无分区、全区间扫；在规模到达之前，这比维护一条派生链路便宜。
type PgSource struct{ pool *pgxpool.Pool }

func NewPgSource(pool *pgxpool.Pool) *PgSource { return &PgSource{pool: pool} }

// Aggregate 按天分组聚合台账。
//
// 日界用 `timezone($1, ts)` 显式指定，$1 来自 ReportingLocation —— 与 Go 侧的
// DayBounds 同源。**不要图省事写 `ts::date`**：那用数据库会话时区，会让同一份数据在
// 不同部署上分到不同的天，而且那种错在单机开发时永远看不到。
func (s *PgSource) Aggregate(ctx context.Context, fromDay, toDay, projectID string) ([]Row, error) {
	from, _, err := DayBounds(fromDay)
	if err != nil {
		return nil, err
	}
	// 上界取 toDay 的次日零点，构成 [from, toEnd) 半开区间：半开区间不会因为
	// 「ts 恰好等于上界」而把跨日边界的行算进来或漏掉。
	_, toEnd, err := DayBounds(toDay)
	if err != nil {
		return nil, err
	}

	sql := `SELECT to_char(timezone($1::text, ts), 'YYYY-MM-DD') AS day,
	       user_id, project_id, cost_type,
	       COALESCE(SUM(qty), 0)::float8      AS qty,
	       COALESCE(SUM(cost_usd), 0)::float8 AS cost_usd,
	       COALESCE(SUM(tokens), 0)::bigint   AS tokens
	  FROM usage_ledger
	 WHERE ts >= $2 AND ts < $3`
	args := []any{ReportingLocation.String(), from, toEnd}
	if projectID != "" {
		sql += ` AND project_id = $4`
		args = append(args, projectID)
	}
	// 分组与排序都用序号：ORDER BY 与 GROUP BY 必须逐字一致，否则 PG 会报
	// 「column must appear in the GROUP BY clause」——而那正是我们想要的响亮失败。
	sql += ` GROUP BY 1, 2, 3, 4 ORDER BY day, project_id, user_id, cost_type`

	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, fmt.Errorf("analytics: PG 聚合失败: %w", err)
	}
	defer rows.Close()

	var out []Row
	for rows.Next() {
		var r Row
		if err := rows.Scan(&r.Day, &r.UserID, &r.ProjectID, &r.CostType, &r.Qty, &r.CostUSD, &r.Tokens); err != nil {
			return nil, fmt.Errorf("analytics: 扫描聚合结果失败: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// An event contributes once per dimension. GROUPING SETS uses one snapshot
// and one ledger scan. Rank both ways before taking ten, since the most
// expensive model need not be one of the busiest.
const tokenReportSQL = `
WITH events AS (
  SELECT to_char(timezone($1::text, ts), 'YYYY-MM-DD') AS day,
         COALESCE(NULLIF(model, ''), 'unknown') AS model,
         user_id, project_id, agent_id, COALESCE(realm, '') AS realm, tokens, cost_usd
    FROM usage_ledger
   WHERE cost_type = 'llm.tokens' AND ts >= $2 AND ts < $3
     AND ($4::text = '' OR realm = $4)
), grouped AS (
  SELECT CASE WHEN GROUPING(day) = 0 THEN 'day'
              WHEN GROUPING(model) = 0 THEN 'model'
              WHEN GROUPING(user_id) = 0 THEN 'user'
              WHEN GROUPING(project_id) = 0 THEN 'project'
              ELSE 'agent' END AS dimension,
         COALESCE(day, model, user_id, project_id, agent_id) AS label,
         COALESCE(realm, '') AS scope,
         SUM(tokens)::bigint AS tokens, SUM(cost_usd) AS cost_usd,
         COUNT(*) AS records, COUNT(*) FILTER (WHERE tokens > 0 AND cost_usd = 0) AS zero_cost_records
    FROM events
   GROUP BY GROUPING SETS ((day), (model), (user_id), (project_id), (agent_id, realm))
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY dimension ORDER BY tokens DESC, cost_usd DESC, label, scope) AS token_rank,
            row_number() OVER (PARTITION BY dimension ORDER BY cost_usd DESC, tokens DESC, label, scope) AS cost_rank
    FROM grouped
)
SELECT dimension, label, scope, tokens, cost_usd::float8, records, zero_cost_records, ranking.by_cost
  FROM ranked
 CROSS JOIN LATERAL (VALUES (false, token_rank), (true, cost_rank)) AS ranking(by_cost, position)
 WHERE (dimension = 'day' AND NOT ranking.by_cost) OR (dimension <> 'day' AND ranking.position <= 10)
 ORDER BY dimension, ranking.by_cost, ranking.position`

func (s *PgSource) AggregateTokens(ctx context.Context, fromDay, toDay, realm string) (TokenUsageAggregates, error) {
	if err := validateTokenUsageRange(fromDay, toDay); err != nil {
		return TokenUsageAggregates{}, err
	}
	from, _, _ := DayBounds(fromDay)
	_, toEnd, _ := DayBounds(toDay)
	rows, err := s.pool.Query(ctx, tokenReportSQL, ReportingLocation.String(), from, toEnd, realm)
	if err != nil {
		return TokenUsageAggregates{}, fmt.Errorf("analytics: token 聚合失败: %w", err)
	}
	defer rows.Close()

	var result TokenUsageAggregates
	daily := make(map[string]TokenUsageTotals)
	for rows.Next() {
		var dimension, label, scope string
		var totals TokenUsageTotals
		var byCost bool
		if err := rows.Scan(&dimension, &label, &scope, &totals.Tokens, &totals.CostUSD, &totals.Records, &totals.ZeroCostRecords, &byCost); err != nil {
			return TokenUsageAggregates{}, fmt.Errorf("analytics: 扫描 token 聚合失败: %w", err)
		}
		rank := &result.TokenRankings
		if byCost {
			rank = &result.ByCost
		}
		switch dimension {
		case "day":
			daily[label] = totals
		case "model":
			rank.TopModels = append(rank.TopModels, ModelTokenUsage{Model: label, TokenUsageTotals: totals})
		case "user":
			rank.TopUsers = append(rank.TopUsers, UserTokenUsage{UserID: label, TokenUsageTotals: totals})
		case "project":
			rank.TopProjects = append(rank.TopProjects, ProjectTokenUsage{ProjectID: label, TokenUsageTotals: totals})
		case "agent":
			rank.TopAgents = append(rank.TopAgents, AgentTokenUsage{AgentID: label, Realm: scope, TokenUsageTotals: totals})
		}
	}
	if err := rows.Err(); err != nil {
		return TokenUsageAggregates{}, fmt.Errorf("analytics: 读取 token 聚合失败: %w", err)
	}
	// Populate empty days in the reporting zone. PostgreSQL timestamptz
	// generate_series would step in the connection's own zone across DST.
	for day := from; day.Before(toEnd); day = day.AddDate(0, 0, 1) {
		label := day.Format("2006-01-02")
		result.Daily = append(result.Daily, DailyTokenUsage{Day: label, TokenUsageTotals: daily[label]})
	}
	return result, nil
}
