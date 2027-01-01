// Package server LLM 网关 HTTP 接入面（设计说明 §4 请求生命周期）。
//
// 归因头：X-Lumo-User/Realm/Dept/Role/Project 必填（缺 400——归因不完整的账是脏账，
// 宁可拒）；Agent/Component/Feature/Session/Trace 可选带缺省。reserve 在转发前
// （TTFT 预算不含执法时间？含——执法是同步前置，§21.1 的 p50 预算覆盖它）。
package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"sync"
	"time"

	"github.com/lumo-harness/platform/llm-gateway/internal/batch"
	"github.com/lumo-harness/platform/llm-gateway/internal/domain"
	"github.com/lumo-harness/platform/llm-gateway/internal/gateway"
	"github.com/lumo-harness/platform/llm-gateway/internal/store"
	"github.com/lumo-harness/platform/observability"
)

// Emitter 计量事件发出方标识（§6.4：发出方命名显式化）。
const Emitter = "llm-gateway"

type Server struct {
	capacity observability.CapacityPolicy
	store    *store.Store
	// providers 管理面的注册表读写。生产上就是 store（同一个 *store.Store 同时满足
	// 两个角色），收成接口只为让 handler 契约能脱离数据库被测。
	providers providerRegistry
	gw        *gateway.Gateway
	log       *slog.Logger
	// coalescer 批处理汇聚（§7.2）。为 nil 或窗口为 0 时 `Acquire` 直通，
	// 调用路径与没有这一层完全同形——「没配」和「配成关闭」走同一条代码。
	coalescer       *batch.Coalescer
	strictMaxTokens int64

	// budgetMu / budget* 缓存预算树计数，见 metrics.go：抓取路径不做全表聚合。
	budgetMu     sync.Mutex
	budgetCached []store.BudgetTreeCount
	budgetAt     time.Time
	budgetErr    error
}

// Option 可选装配项。用变参而不是加形参：`New(st, gw, log)` 的既有调用点
// （含全部单测）不该因为一个可选能力而全体改签名。
type Option func(*Server)

// WithCoalescer 装配批处理汇聚器。
func WithCoalescer(c *batch.Coalescer) Option {
	return func(s *Server) { s.coalescer = c }
}

// WithStrictReservation reserves a configured per-request token upper bound. Zero keeps legacy preflight.
func WithStrictReservation(maxTokens int64) Option {
	return func(s *Server) { s.strictMaxTokens = maxTokens }
}

func New(st *store.Store, gw *gateway.Gateway, log *slog.Logger, opts ...Option) *Server {
	if log == nil {
		log = slog.Default()
	}
	s := &Server{store: st, providers: st, gw: gw, log: log}
	for _, opt := range opts {
		if opt != nil {
			opt(s)
		}
	}
	return s
}

func (s *Server) Register(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/chat/completions", s.chat)
	if s.capacity.Mode != "" {
		mux.HandleFunc("POST "+observability.FlowAnswerPath, s.flowAnswer)
		if s.capacity.Mode == "auto" {
			mux.HandleFunc("POST "+observability.FlowAnswerResumePath, s.flowAnswer)
		}
	}
	mux.HandleFunc("GET /v1/metering/pending", s.pendingIntents)
	mux.HandleFunc("POST /v1/metering/{id}/reconcile", s.reconcileIntent)
	mux.HandleFunc("PUT /v1/deployments/{id}", s.putDeployment)
	mux.HandleFunc("GET /v1/deployments", s.listDeployments)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("GET /metrics", s.handleMetrics)

	// provider 注册表管理面。`{model...}` 多段通配符——模型名可以含斜杠
	// （openai/gpt-4），单段通配符会把它截断。字面量 `/v1/providers` 比
	// `/v1/providers/{model...}` 更具体，mux 会优先匹配它，两者不冲突。
	mux.HandleFunc("GET /v1/provider-status/{model...}", s.providerStatus)
	mux.HandleFunc("GET /v1/providers", s.listProviders)
	mux.HandleFunc("GET /v1/providers/{model...}", s.getProvider)
	mux.HandleFunc("PUT /v1/providers/{model...}", s.putProvider)
	mux.HandleFunc("DELETE /v1/providers/{model...}", s.deleteProvider)
}

// attribution 归因解析：必填五头缺一 400（带缺哪个——调用方能自修）；可选五头带
// 网关缺省（trace 缺省网关铸——截面处的请求必须可追溯）。
func attribution(r *http.Request) (domain.Attribution, string, bool) {
	required := map[string]string{
		"X-Lumo-User":    r.Header.Get("X-Lumo-User"),
		"X-Lumo-Dept":    r.Header.Get("X-Lumo-Dept"),
		"X-Lumo-Role":    r.Header.Get("X-Lumo-Role"),
		"X-Lumo-Project": r.Header.Get("X-Lumo-Project"),
	}
	for k, v := range required {
		if v == "" {
			return domain.Attribution{}, k, false
		}
	}
	def := func(k, d string) string {
		if v := r.Header.Get(k); v != "" {
			return v
		}
		return d
	}
	trace := def("X-Lumo-Trace", "")
	if trace == "" {
		b := make([]byte, 8)
		_, _ = rand.Read(b)
		trace = "gw-" + hex.EncodeToString(b)
	}
	a := domain.Attribution{
		UserID:      required["X-Lumo-User"],
		DeptID:      required["X-Lumo-Dept"],
		Role:        required["X-Lumo-Role"],
		ProjectID:   required["X-Lumo-Project"],
		AgentID:     def("X-Lumo-Agent", "system"),
		ComponentID: def("X-Lumo-Component", "llm-gateway"),
		Feature:     def("X-Lumo-Feature", "llm.chat"),
		SessionRef:  def("X-Lumo-Session", "system"),
	}
	return a, trace, true
}

func writeErr(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": code, "message": msg})
}

func (s *Server) chat(w http.ResponseWriter, r *http.Request) {
	s.serveChat(w, r, nil)
}
func (s *Server) serveChat(w http.ResponseWriter, r *http.Request, job *gateway.FlowWake) {
	if r.Header.Get("X-Lumo-Realm") == "" {
		writeErr(w, http.StatusUnauthorized, "missing_realm", "X-Lumo-Realm required")
		return
	}
	a, trace, ok := attribution(r)
	if !ok {
		writeErr(w, http.StatusBadRequest, "missing_attribution", "required header "+trace+" is empty")
		return
	}

	body, err := io.ReadAll(io.LimitReader(r.Body, (4<<20)+1))
	if err != nil || len(body) == 0 || len(body) > 4<<20 {
		writeErr(w, http.StatusBadRequest, "invalid_body", "request body required")
		return
	}
	var req struct {
		Model  string `json:"model"`
		Stream bool   `json:"stream"`
	}
	if err := json.Unmarshal(body, &req); err != nil || req.Model == "" {
		writeErr(w, http.StatusBadRequest, "invalid_body", "model required")
		return
	}

	// ② reserve：双树四态（estimate 未给——OpenAI 请求无先验 token 数，判「余额
	// 是否还有」；大调用的封顶靠事后扣负补救，与 TS 无 estimate 的路径同语义）
	res, err := s.store.Reserve(r.Context(), a, 0)
	if err != nil {
		if isUndefinedTable(err) {
			writeErr(w, http.StatusServiceUnavailable, "metering_not_ready", "budget tables not initialized")
			return
		}
		s.log.Error("reserve 失败", "err", err)
		writeErr(w, http.StatusInternalServerError, "internal", "reserve failed")
		return
	}
	if !res.Approved {
		// 402 Payment Required：语义就是「钱」，不是权限（403）也不是速率（429）
		writeErr(w, http.StatusPaymentRequired, res.Reason,
			"budget state="+res.State+" (user/project tree)")
		return
	}

	// ③ 路由
	var raw map[string]any
	_ = json.Unmarshal(body, &raw)
	capabilities := []string{"chat"}
	if req.Stream {
		capabilities = append(capabilities, "stream")
	}
	if format, ok := raw["response_format"].(map[string]any); ok {
		if kind, _ := format["type"].(string); kind == "json_schema" || kind == "json_object" {
			capabilities = append(capabilities, "structured-output")
		}
	}

	if tools, ok := raw["tools"].([]any); ok && len(tools) > 0 {
		capabilities = append(capabilities, "tools")
	}
	for _, capability := range []string{"vision", "audio"} {
		if requestHasMedia(raw["messages"], capability) {
			capabilities = append(capabilities, capability)
		}
	}
	if s.strictMaxTokens > 0 {
		// Strict mode admits bounded text requests only. Reserve the configured full
		// upper bound and constrain output; multimodal expansion requires a tokenizer.
		maxOutput, _ := raw["max_completion_tokens"].(float64)
		legacyMax, _ := raw["max_tokens"].(float64)
		maxOutput = math.Max(maxOutput, legacyMax)
		n, _ := raw["n"].(float64)
		if maxOutput <= 0 || math.Trunc(maxOutput) != maxOutput || maxOutput > float64(s.strictMaxTokens) || int64(len(body))*4+4096+int64(maxOutput) > s.strictMaxTokens || n > 1 || !boundedTextMessages(raw["messages"]) {
			writeErr(w, 400, "strict_bound_required", "strict mode requires a bounded text request and max_tokens within configured reservation")
			return
		}
	}
	estimate := routeEstimate(len(body), raw)
	routes := func() ([]store.Deployment, error) {
		return s.store.DeploymentsForRequest(r.Context(), req.Model, r.Header.Get("X-Lumo-Realm"), capabilities, estimate)
	}
	candidates, err := routes()
	if err != nil {
		if errors.Is(err, store.ErrUnknownModel) {
			writeErr(w, http.StatusNotFound, "unknown_model", req.Model)
			return
		}
		s.log.Error("路由失败", "err", err)
		writeErr(w, http.StatusInternalServerError, "internal", "provider lookup failed")
		return
	}

	// ④ 注入 stream_options（流式时）：计量完整性不依赖调用方善意
	if req.Stream {
		var raw map[string]any
		if json.Unmarshal(body, &raw) == nil {
			so, _ := raw["stream_options"].(map[string]any)
			if so == nil {
				so = map[string]any{}
			}
			so["include_usage"] = true
			raw["stream_options"] = so
			if nb, err := json.Marshal(raw); err == nil {
				body = nb
			}
		}
	}

	deniedRate := math.Inf(1)
	for attempt, p := range candidates {
		if attempt > 0 && !p.ApprovedFallback {
			continue
		}
		boundRate := math.Max(p.PriceInPerMtok, p.PriceOutPerMtok)
		if boundRate >= deniedRate {
			continue
		}
		if r.Context().Err() != nil {
			return
		}
		up := gateway.Upstream{BaseURL: p.UpstreamBaseURL, APIKey: p.APIKey}
		flow, ok := s.flowAdmission(w, r, p, job)
		if !ok {
			return
		}
		if flow != nil {
			defer func() {
				if flow != nil {
					s.gw.AbortFlow(r.Context(), *flow)
				}
			}()
		}
		admission, id, err := s.store.BeginIntent(r.Context(), store.IntentInput{Realm: r.Header.Get("X-Lumo-Realm"), Context: a, TraceID: trace, LogicalModel: req.Model, ActualModel: p.ActualModel, DeploymentID: p.ID, RateIn: p.PriceInPerMtok, RateOut: p.PriceOutPerMtok, Strict: s.strictMaxTokens > 0, MaxTokens: s.strictMaxTokens})
		if err != nil {
			s.log.Error("计量意图写入失败", "err", err)
			writeErr(w, 503, "metering_not_ready", "durable metering unavailable")
			return
		}
		if !admission.Approved {
			// A smaller strict reservation can fit the SAME monetary cap.
			// Never reinterpret a user/project denial or redirect a pinned job.
			if flow == nil && s.strictMaxTokens > 0 && admission.Reason == "denied-scope-budget" {
				deniedRate = boundRate
				continue
			}
			writeErr(w, 402, admission.Reason, "budget reservation denied")
			return
		}
		release := func() {
			ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
			defer cancel()
			if err := s.store.ReleaseIntent(ctx, id); err != nil {
				s.log.Error("预留释放失败", "intent", id, "err", err)
			}
		}
		if err := s.coalescer.Acquire(r.Context(), req.Model); err != nil {
			release()
			return
		}
		if r.Context().Err() != nil {
			release()
			return
		}
		var routed map[string]any
		_ = json.Unmarshal(body, &routed)
		routed["model"] = p.ActualModel
		routedBody, err := json.Marshal(routed)
		if err != nil {
			release()
			writeErr(w, 400, "invalid_body", "invalid routed body")
			return
		}
		// Authorization can change during a previous attempt or a batching
		// delay. Never dispatch on a stale destination, credential or rate.
		current, err := routes()
		if flow != nil {
			if err != nil || len(current) == 0 || !sameRoute(current[0], p) || !s.gw.ConfirmFlow(r.Context(), *flow, *job) {
				release()
				writeErr(w, 409, "capacity_conflict", "authority, provider capacity or route changed before dispatch")
				return
			}
		} else if err != nil || !stillAllowed(current, p, attempt > 0) {
			release()
			writeErr(w, 409, "route_changed", "model route changed before dispatch")
			return
		}
		var ticket gateway.ProviderAdmission
		if flow == nil {
			ticket, err = s.gw.AdmitProvider(r.Context(), up)
			if err != nil {
				release()
				if errors.Is(err, gateway.ErrProviderBackoff) {
					continue
				}
				writeErr(w, 503, "capacity_unavailable", "provider capacity unavailable")
				return
			}
		} else {
			ticket = *flow
		}
		if err = s.store.DispatchIntent(r.Context(), id); err != nil {
			if flow == nil {
				s.gw.AbortAdmission(r.Context(), ticket)
			}
			release()
			writeErr(w, 503, "metering_not_ready", "dispatch intent unavailable")
			return
		}
		flow = nil // ExchangeAdmitted now owns ticket cleanup.
		deniedRate = math.Inf(1)
		startedAt := time.Now()
		result, upErr := s.gw.ExchangeAdmitted(r.Context(), up, routedBody, req.Stream, w, ticket)
		elapsed := time.Since(startedAt)
		clientAborted := r.Context().Err() != nil && !result.Complete
		meterCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		observation := store.Observation{State: "unknown", ActualModel: result.Model, UpstreamRequestID: result.RequestID}
		if result.Usage != nil {
			observation.InputTokens = result.Usage.PromptTokens
			observation.OutputTokens = result.Usage.CompletionTokens
			observation.State = "estimated"
			if result.Complete && result.Usage.Complete && observation.InputTokens >= 0 && observation.OutputTokens >= 0 && result.Usage.TotalTokens <= observation.InputTokens+observation.OutputTokens {
				observation.State = "known"
			}
		}
		if err := s.store.ObserveIntent(meterCtx, id, observation); err != nil {
			s.log.Error("待结算计量保留", "intent", id, "err", err)
		}
		// A lost client still leaves a metering liability. It is not evidence
		// of provider failure and must not trip the shared deployment circuit.
		if !clientAborted {
			if err := s.store.DeploymentOutcome(meterCtx, p, store.DeploymentResult{
				Complete: result.Complete, HealthFailure: result.Retryable || upErr != nil, Duration: elapsed,
			}); err != nil {
				s.log.Warn("部署健康更新失败", "err", err)
			}
		}
		cancel()
		if result.Retryable && !result.Started && r.Context().Err() == nil && (job == nil || s.capacity.Mode == "shadow") {
			continue
		}
		if upErr != nil {
			s.log.Warn("上游请求异常", "intent", id, "err", upErr)
			if !result.Started {
				writeErr(w, 502, "upstream_error", "upstream request failed")
			}
		}
		return
	}
	if !math.IsInf(deniedRate, 1) {
		writeErr(w, 402, "denied-scope-budget", "budget reservation denied")
		return
	}
	writeErr(w, 502, "upstream_error", "approved deployments unavailable")
}

// isUndefinedTable PG 42P01（metering 表未初始化）。
func isUndefinedTable(err error) bool {
	var pgErr interface{ SQLState() string }
	if errors.As(err, &pgErr) {
		return pgErr.SQLState() == "42P01"
	}
	return false
}

// Strict accounting cannot bound provider-side expansion of images, files or audio.
func boundedTextMessages(value any) bool {
	messages, ok := value.([]any)
	if !ok {
		return false
	}
	for _, item := range messages {
		message, ok := item.(map[string]any)
		if !ok {
			return false
		}
		switch content := message["content"].(type) {
		case nil, string:
		case []any:
			for _, part := range content {
				p, ok := part.(map[string]any)
				if !ok {
					return false
				}
				kind, _ := p["type"].(string)
				if kind != "text" && kind != "input_text" {
					return false
				}
				if _, ok := p["text"].(string); !ok {
					return false
				}
			}
		default:
			return false
		}
	}
	return true
}

// Derive media requirements from typed message content, not words inside text.
func requestHasMedia(value any, capability string) bool {
	switch v := value.(type) {
	case []any:
		for _, child := range v {
			if requestHasMedia(child, capability) {
				return true
			}
		}
	case map[string]any:
		kind, _ := v["type"].(string)
		if capability == "vision" && (kind == "image" || kind == "image_url" || kind == "input_image") {
			return true
		}
		if capability == "audio" && (kind == "audio" || kind == "input_audio" || kind == "output_audio") {
			return true
		}
		for _, child := range v {
			if requestHasMedia(child, capability) {
				return true
			}
		}
	}
	return false
}
