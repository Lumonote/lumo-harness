// Package analytics 是用量台账的查询面（A5 的 query integration）。
//
// **只读 PG 台账，不引入第二个数据引擎。** 台账本身是 append-only 且带 event_key 幂等键
// 的权威表（见 ledger 包），日粒度聚合直接在上面分组即可。原先设想的那条
// 「PG → 列存 cube → 查询」链路被移除：它要求额外组件、要求一个投影 worker 与位点、
// 还引入了一类只能靠约定维持的一致性（重放不得双计），而换来的只是把一次分组下推。
// 在台账规模到达 PG 真的撑不住之前，那条链路的复杂度没有对应的收益。
//
// 于是本包的全部职责就只剩一件：**把台账按 (day, project, user, cost_type) 分组，
// 以稳定顺序返回**。查询面在这里，不在任何派生存储里。
package analytics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
)

// ReportingLocation 是日维度的**报告时区**。
//
// 固定 UTC 而不是服务器本地时区：day 是分组键，SQL 侧（`timezone($1, ts)`）与 Go 侧
// （DayBounds 给出的区间上下界）必须对「这条记录属于哪一天」给出逐字相同的答案。
// 用本地时区会让答案取决于部署机器，那是不可复现的。
var ReportingLocation = time.UTC

// DayBounds 返回某个 day 的 [start, end) 时刻区间。
//
// 与 SQL 里的 `timezone(ReportingLocation, ts)` 同源：这样「分组出的 day」与
// 「过滤用的时间窗」不可能分叉。两者分叉的表现是「某些分组的值总是偏小」，
// 从报表上极难发现。
func DayBounds(day string) (time.Time, time.Time, error) {
	start, err := time.ParseInLocation("2006-01-02", day, ReportingLocation)
	if err != nil {
		return time.Time{}, time.Time{}, fmt.Errorf("day %q 不是 YYYY-MM-DD", day)
	}
	return start, start.AddDate(0, 0, 1), nil
}

// MaxSpanDays 单次查询允许的最大天数跨度。
//
// 上限存在的意义是让「查询被滥用」变成 400 而不是一次全表扫描：台账 append-only 且无分区，
// 无界区间等于允许任何人把库拖慢。
const MaxSpanDays = 366

// MaxTokenUsageSpanDays limits the operator token report to a 90-day window.
const MaxTokenUsageSpanDays = 90

// Row 一个 (day, project, user, cost_type) 分组的聚合值。
type Row struct {
	Day       string  `json:"day"`
	UserID    string  `json:"user_id"`
	ProjectID string  `json:"project_id"`
	CostType  string  `json:"cost_type"`
	Qty       float64 `json:"qty"`
	CostUSD   float64 `json:"cost_usd"`
	Tokens    int64   `json:"tokens"`
}

// Totals 区间合计（服务端算好，省掉每个调用方各写一遍）。
type Totals struct {
	Qty     float64 `json:"qty"`
	CostUSD float64 `json:"cost_usd"`
	Tokens  int64   `json:"tokens"`
}

// Response 查询响应。
type Response struct {
	From      string `json:"from"`
	To        string `json:"to"`
	ProjectID string `json:"project_id,omitempty"`
	Rows      []Row  `json:"rows"`
	Totals    Totals `json:"totals"`
}

// Records are ledger events after deduplication. A request can have multiple
// events. A token-bearing event with zero recorded cost need not be free.
type TokenUsageTotals struct {
	Tokens          int64   `json:"tokens"`
	CostUSD         float64 `json:"cost_usd"`
	Records         int64   `json:"records"`
	ZeroCostRecords int64   `json:"zero_cost_records"`
}

// DailyTokenUsage is one UTC day of llm.tokens usage.
type DailyTokenUsage struct {
	Day string `json:"day"`
	TokenUsageTotals
}

// ModelTokenUsage is one model's llm.tokens usage in the requested interval.
type ModelTokenUsage struct {
	Model string `json:"model"`
	TokenUsageTotals
}

// UserTokenUsage is one user's llm.tokens usage in the requested interval.
type UserTokenUsage struct {
	UserID string `json:"user_id"`
	TokenUsageTotals
}

// ProjectTokenUsage is one project's llm.tokens usage in the requested interval.
type ProjectTokenUsage struct {
	ProjectID string `json:"project_id"`
	TokenUsageTotals
}

// Agent identifiers are scoped to a realm, including on the platform report.
type AgentTokenUsage struct {
	AgentID string `json:"agent_id"`
	Realm   string `json:"realm,omitempty"`
	TokenUsageTotals
}

type TokenRankings struct {
	TopModels   []ModelTokenUsage   `json:"top_models"`
	TopUsers    []UserTokenUsage    `json:"top_users"`
	TopProjects []ProjectTokenUsage `json:"top_projects"`
	TopAgents   []AgentTokenUsage   `json:"top_agents"`
}

func (r *TokenRankings) normalize() {
	if r.TopModels == nil {
		r.TopModels = []ModelTokenUsage{}
	}
	if r.TopUsers == nil {
		r.TopUsers = []UserTokenUsage{}
	}
	if r.TopProjects == nil {
		r.TopProjects = []ProjectTokenUsage{}
	}
	if r.TopAgents == nil {
		r.TopAgents = []AgentTokenUsage{}
	}
}

// TokenUsageAggregates is the query-source result before the service adds interval totals.
type TokenUsageAggregates struct {
	Daily []DailyTokenUsage
	TokenRankings
	ByCost TokenRankings
}

// TokenUsageResponse is the operator-facing LLM token report.
type TokenUsageResponse struct {
	Realm  string            `json:"realm,omitempty"`
	From   string            `json:"from"`
	To     string            `json:"to"`
	Totals TokenUsageTotals  `json:"totals"`
	Daily  []DailyTokenUsage `json:"daily"`
	TokenRankings
	ByCost TokenRankings `json:"by_cost"`
}

// Source 一次查询的执行者。
//
// 只有一个实现（PgSource）时接口仍然值得存在，理由很具体：HTTP 层要在**没有数据库**
// 的环境里可测（本机与 CI 都没有 PG，见仓库惯例），而接口正是注入测试替身的那个点。
type Source interface {
	// Aggregate 返回 [fromDay, toDay] 闭区间（按天）的聚合行。
	Aggregate(ctx context.Context, fromDay, toDay, projectID string) ([]Row, error)
}

// TokenUsageSource provides the fixed llm.tokens aggregates used by the operator report.
// It is separate from Source so existing aggregate-only sources remain compatible.
type TokenUsageSource interface {
	AggregateTokens(ctx context.Context, fromDay, toDay, realm string) (TokenUsageAggregates, error)
}

// Service 是查询服务。
type Service struct {
	source Source
}

// NewService 构造查询服务。
func NewService(source Source) (*Service, error) {
	if source == nil {
		return nil, fmt.Errorf("analytics: 未提供查询源")
	}
	return &Service{source: source}, nil
}

// Aggregate 执行一次查询。
func (s *Service) Aggregate(ctx context.Context, fromDay, toDay, projectID string) (Response, error) {
	if err := validateRange(fromDay, toDay); err != nil {
		return Response{}, err
	}
	rows, err := s.source.Aggregate(ctx, fromDay, toDay, projectID)
	if err != nil {
		return Response{}, err
	}
	SortRows(rows)
	if rows == nil {
		// 空区间返回空数组而不是 null：调用方少一个分支，也少一次「null 还是 []」的争论。
		rows = []Row{}
	}
	response := Response{From: fromDay, To: toDay, ProjectID: projectID, Rows: rows}
	for _, r := range rows {
		response.Totals.Qty += r.Qty
		response.Totals.CostUSD += r.CostUSD
		response.Totals.Tokens += r.Tokens
	}
	return response, nil
}

// AggregateTokens returns daily totals and independent top tens by volume and cost.
func (s *Service) AggregateTokens(ctx context.Context, fromDay, toDay, realm string) (TokenUsageResponse, error) {
	if err := validateTokenUsageRange(fromDay, toDay); err != nil {
		return TokenUsageResponse{}, err
	}
	source, ok := s.source.(TokenUsageSource)
	if !ok {
		return TokenUsageResponse{}, ErrTokenUsageUnavailable
	}
	aggregates, err := source.AggregateTokens(ctx, fromDay, toDay, realm)
	if err != nil {
		return TokenUsageResponse{}, err
	}
	if aggregates.Daily == nil {
		aggregates.Daily = []DailyTokenUsage{}
	}
	aggregates.TokenRankings.normalize()
	aggregates.ByCost.normalize()
	response := TokenUsageResponse{
		Realm: realm,
		From:  fromDay, To: toDay,
		Daily: aggregates.Daily, TokenRankings: aggregates.TokenRankings, ByCost: aggregates.ByCost,
	}
	for _, day := range response.Daily {
		response.Totals.Tokens += day.Tokens
		response.Totals.CostUSD += day.CostUSD
		response.Totals.Records += day.Records
		response.Totals.ZeroCostRecords += day.ZeroCostRecords
	}
	return response, nil
}

// AggregateHandler 暴露 `GET /v1/usage/aggregate?from=&to=&project_id=`。
//
// 参数非法一律 400 并说明原因：用量查询是给报表和运维用的，猜一个默认区间
// （比如「最近 30 天」）会让调用方以为拿到的是自己想要的区间。
//
// 400 与 500 必须分开：把数据库故障报成 400 会让调用方以为是自己参数写错了，
// 于是不去看告警——这是把运维故障伪装成用户错误。
func (s *Service) AggregateHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		query := r.URL.Query()
		from, to := query.Get("from"), query.Get("to")
		if from == "" || to == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "from 与 to 必填，格式 YYYY-MM-DD"})
			return
		}
		response, err := s.Aggregate(r.Context(), from, to, query.Get("project_id"))
		if err != nil {
			if errors.Is(err, ErrInvalidRange) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "用量查询失败"})
			return
		}
		writeJSON(w, http.StatusOK, response)
	}
}

// The control-plane middleware authenticates the calling service. Only its
// verified account headers can grant access. Never take a realm from the URL.
func reportRealm(r *http.Request) (string, bool) {
	for _, key := range []string{"X-Lumo-User", "X-Lumo-Realm", "X-Lumo-Roles"} {
		if len(r.Header.Values(key)) != 1 || strings.TrimSpace(r.Header.Get(key)) == "" {
			return "", false
		}
	}
	realm := r.Header.Get("X-Lumo-Realm")
	if realm != strings.TrimSpace(realm) || strings.Contains(realm, ",") {
		return "", false
	}
	admin := false
	for _, role := range strings.Split(r.Header.Get("X-Lumo-Roles"), ",") {
		switch strings.TrimSpace(role) {
		case "platform_admin":
			return "", true
		case "realm_admin", "admin":
			admin = true
		}
	}
	return realm, admin
}

// TokenUsageHandler exposes GET /v1/usage/tokens?from=&to= for operator reporting.
func (s *Service) TokenUsageHandler() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		realm, allowed := reportRealm(r)
		if !allowed {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "admin access required"})
			return
		}
		query := r.URL.Query()
		if len(query) != 2 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "only from and to are supported"})
			return
		}
		fromValues, toValues := query["from"], query["to"]
		if len(fromValues) != 1 || len(toValues) != 1 || fromValues[0] == "" || toValues[0] == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "from 与 to 各需提供一次，格式 YYYY-MM-DD"})
			return
		}
		response, err := s.AggregateTokens(r.Context(), fromValues[0], toValues[0], realm)
		if err != nil {
			if errors.Is(err, ErrInvalidRange) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
				return
			}
			if errors.Is(err, ErrTokenUsageUnavailable) {
				writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "token 用量查询未配置"})
				return
			}
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "token 用量查询失败"})
			return
		}
		writeJSON(w, http.StatusOK, response)
	}
}

// SortRows 按 (day, project, user, cost_type) 排序。
//
// 顺序不影响正确性（分组键唯一），但稳定顺序让接口可对比、可快照测试：没有它，
// 同一份数据两次查询的 JSON 可能不同，任何基于 diff 的验证都会变成噪声。
func SortRows(rows []Row) {
	sort.SliceStable(rows, func(i, j int) bool {
		a, b := rows[i], rows[j]
		if a.Day != b.Day {
			return a.Day < b.Day
		}
		if a.ProjectID != b.ProjectID {
			return a.ProjectID < b.ProjectID
		}
		if a.UserID != b.UserID {
			return a.UserID < b.UserID
		}
		return a.CostType < b.CostType
	})
}

// ErrInvalidRange 查询区间非法（调用方的问题，映射 HTTP 400）。
var ErrInvalidRange = errors.New("analytics: 查询区间非法")

// ErrTokenUsageUnavailable indicates that the configured query source has no token report.
var ErrTokenUsageUnavailable = errors.New("analytics: token 用量查询源未配置")

// validateRange 校验区间：格式、先后、跨度上限。
func validateRange(fromDay, toDay string) error {
	from, err := time.ParseInLocation("2006-01-02", fromDay, ReportingLocation)
	if err != nil {
		return fmt.Errorf("%w: from %q 不是 YYYY-MM-DD", ErrInvalidRange, fromDay)
	}
	to, err := time.ParseInLocation("2006-01-02", toDay, ReportingLocation)
	if err != nil {
		return fmt.Errorf("%w: to %q 不是 YYYY-MM-DD", ErrInvalidRange, toDay)
	}
	if to.Before(from) {
		return fmt.Errorf("%w: to(%s) 早于 from(%s)", ErrInvalidRange, toDay, fromDay)
	}
	if days := int(to.Sub(from).Hours()/24) + 1; days > MaxSpanDays {
		return fmt.Errorf("%w: 区间跨 %d 天，超过上限 %d 天", ErrInvalidRange, days, MaxSpanDays)
	}
	return nil
}

func validateTokenUsageRange(fromDay, toDay string) error {
	if err := validateRange(fromDay, toDay); err != nil {
		return err
	}
	from, _ := time.ParseInLocation("2006-01-02", fromDay, ReportingLocation)
	to, _ := time.ParseInLocation("2006-01-02", toDay, ReportingLocation)
	if from.Format("2006-01-02") != fromDay || to.Format("2006-01-02") != toDay {
		return fmt.Errorf("%w: 日期必须使用 YYYY-MM-DD", ErrInvalidRange)
	}
	if days := int(to.Sub(from).Hours()/24) + 1; days > MaxTokenUsageSpanDays {
		return fmt.Errorf("%w: 区间跨 %d 天，超过 token 用量查询上限 %d 天", ErrInvalidRange, days, MaxTokenUsageSpanDays)
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
