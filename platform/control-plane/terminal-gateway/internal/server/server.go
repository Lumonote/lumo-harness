// Package server 把 ws / capability / events / presence / policy 五件套装配成一个可运行
// 的终端网关：HTTP 路由（/healthz、/metrics、presence 只读查询）、WebSocket 接入与
// 「replay 历史 + live push」、能力协商、presence 注册、以及 presence 敏感动作的签名+OPA 校验。
//
// 范围边界（§8.4.3）：本网关只做「看 + presence + 能力协商 + replay」，**不实现控制状态机**，
// 也不处理 pause/resume/stop/abort/approve——那是并行开发的 session-control 服务的事。终端发来
// 非敏感的控制指令时，我们只回「本网关不处理」然后忽略，绝不偷偷落地一个状态机。
package server

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lumo-harness/platform/observability"
	"github.com/lumo-harness/platform/terminal-gateway/internal/capability"
	"github.com/lumo-harness/platform/terminal-gateway/internal/events"
	"github.com/lumo-harness/platform/terminal-gateway/internal/policy"
	"github.com/lumo-harness/platform/terminal-gateway/internal/presence"
	"github.com/lumo-harness/platform/terminal-gateway/internal/ws"
)

const defaultMaxFrame = 1 << 20

// Options 装配网关所需的全部依赖与阈值。
type Options struct {
	// Source 历史事件源，可为 nil（未配置 → WS 接入返回 503，绝不伪造空历史）。
	Source events.EventSource
	// Presence presence 存储；nil 时内部建默认（30s TTL）。
	Presence   presence.Registry
	CheckOwner CheckOwner
	// Auth 敏感动作鉴权器（签名 + OPA）；nil 时任何敏感动作一律拒绝。
	Auth *policy.Authorizer
	// Logger 用于告警/错误日志；nil 回落 slog.Default。
	Logger *slog.Logger
	// MaxFrame 单帧 payload 硬上限（字节）；<=0 回落 1 MiB。
	MaxFrame int
}

// Server 装配路由，并跟踪已脱离 net/http 管理的 WebSocket。
type Server struct {
	opts Options
	log  *slog.Logger

	mu       sync.Mutex
	active   int
	idle     chan struct{} // 仅在有连接时创建，最后一条连接退出时关闭。
	draining bool
}

// New 构造 Server，补默认值。
func New(opts Options) *Server {
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	if opts.MaxFrame <= 0 {
		opts.MaxFrame = defaultMaxFrame
	}
	if opts.Presence == nil {
		opts.Presence = presence.NewStore(30*time.Second, nil)
	}
	return &Server{opts: opts, log: opts.Logger}
}

// Routes 把路由注册到给定 mux。
func (s *Server) Routes(mux *http.ServeMux) {
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.HandleFunc("/metrics", observability.Handler)
	mux.HandleFunc("/v1/terminals/", s.handleTerminal)
}

func (s *Server) handleTerminal(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	rest := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/terminals/"), "/")
	ref, list := strings.CutSuffix(rest, "/presence")
	if ref == "" || strings.Contains(ref, "/") || len(ref) > 512 {
		http.NotFound(w, r)
		return
	}
	id, valid := readIdentity(r, ref)
	if !valid {
		http.Error(w, "terminal_identity_required", http.StatusForbidden)
		return
	}
	allowed, err := s.owner(r.Context(), id)
	if err != nil {
		http.Error(w, "session_access_unavailable", http.StatusServiceUnavailable)
		return
	}
	if !allowed {
		http.Error(w, "session_access_denied", http.StatusForbidden)
		return
	}
	if list {
		s.handlePresence(r.Context(), w, ref)
		return
	}
	s.handleWS(w, r, id)
}

func (s *Server) handlePresence(ctx context.Context, w http.ResponseWriter, sessionRef string) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	entries, err := s.opts.Presence.List(ctx, sessionRef)
	if err != nil {
		http.Error(w, "presence_unavailable", http.StatusServiceUnavailable)
		return
	}
	out := make([]map[string]any, 0, len(entries))
	for _, e := range entries {
		out = append(out, map[string]any{
			"session_ref": sessionRef,
			"terminal_id": e.TerminalID,
			"kind":        string(e.Kind),
			"renderers":   e.Renderers,
		})
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"session_ref": sessionRef, "presence": out})
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request, id connectionIdentity) {
	sessionRef := id.ref
	// 未配置历史事件源 → 诚实 503，绝不伪造空历史让终端以为「这个会话本来就没有事件」
	// （§8.2「未配置真实来源时要诚实」）。
	if s.opts.Source == nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"error":   "no_event_source",
			"message": "终端网关未配置 session/event 历史源，无法提供 replay；请检查部署接线",
		})
		return
	}
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		http.Error(w, "查询参数编码无效", http.StatusBadRequest)
		return
	}
	cursor := events.BeforeFirst
	if values, supplied := query["cursor"]; supplied {
		if len(values) != 1 {
			http.Error(w, "cursor 只能指定一次", http.StatusBadRequest)
			return
		}
		value, err := strconv.ParseUint(values[0], 10, 63)
		if err != nil {
			http.Error(w, "cursor 必须是非负的 64 位整数", http.StatusBadRequest)
			return
		}
		cursor = int64(value)
	}
	// 先校验握手（失败在劫持之前以 HTTP 错误返回），再劫持。
	if err := ws.ValidateUpgrade(r); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(err.Error()))
		return
	}
	if !s.beginUpgrade() {
		http.Error(w, "终端网关正在停止，请重连", http.StatusServiceUnavailable)
		return
	}
	defer s.endUpgrade()
	hj, err := ws.Hijack(w, r, s.opts.MaxFrame)
	if err != nil {
		s.log.Error("WebSocket 劫持失败", "session", sessionRef, "err", err)
		return
	}
	s.serveConn(r.Context(), hj, id, cursor)
}

func (s *Server) beginUpgrade() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.draining {
		return false
	}
	if s.active == 0 {
		s.idle = make(chan struct{})
	}
	s.active++
	return true
}

func (s *Server) endUpgrade() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.active--
	if s.active == 0 {
		close(s.idle)
		s.idle = nil
	}
}

// DrainWebSockets 在请求根上下文取消后调用。拒绝新升级，等待已接入的处理器完成清理。
func (s *Server) DrainWebSockets(ctx context.Context) error {
	s.mu.Lock()
	s.draining = true
	idle := s.idle
	s.mu.Unlock()
	if idle == nil {
		return nil
	}
	select {
	case <-idle:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// serveConn 驱动一条已建立的 WebSocket 连接：读能力声明 → 注册 presence → 回协商结果 →
// replay 历史 → 转 live，并负责读客户端帧（ping/pong、业务消息）。
func (s *Server) serveConn(parent context.Context, hj *ws.Conn, id connectionIdentity, cursor int64) {
	sessionRef := id.ref
	ctx, cancel := context.WithCancel(parent)
	var senderDone chan struct{}
	stopClose := context.AfterFunc(parent, func() { _ = hj.Close() })
	defer func() {
		stopClose()
		cancel()
		hj.Close() // 唤醒正在写入慢客户端的发送者。
		if senderDone != nil {
			<-senderDone
		}
	}()

	if err := hj.SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil {
		return
	}
	decl, err := s.readCapabilities(hj)
	if err != nil {
		hj.CloseWith("无法解析终端能力声明: " + err.Error())
		return
	}
	terminalID := decl.TerminalID
	id.terminal = terminalID
	id.challenge = rand.Text()
	if ok, err := s.owner(ctx, id); err != nil || !ok {
		hj.CloseWith("会话访问已失效")
		return
	}
	joinCtx, stopJoin := context.WithTimeout(ctx, 3*time.Second)
	reg, err := s.opts.Presence.Join(joinCtx, presence.Entry{
		SessionRef: sessionRef,
		TerminalID: terminalID,
		Kind:       decl.Cap.Kind,
		Renderers:  decl.Cap.Renderers,
	})
	stopJoin()
	if err != nil {
		hj.CloseServerError("登记终端失败，请重连")
		return
	}
	defer func() {
		leaveCtx, stopLeave := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer stopLeave()
		if err := reg.Release(leaveCtx); err != nil {
			s.log.Warn("终端离线登记失败", "err", err)
		}
	}()

	// 在订阅时确定回放终点，后续的新事件进入实时流。
	// 协商帧发出之前订阅已就绪，因此客户端随即触发的新事件不会落入交接窗口。
	sub, err := s.opts.Source.Subscribe(ctx, sessionRef)
	if err != nil {
		s.log.Warn("订阅实时事件失败", "session", sessionRef, "err", err)
		hj.CloseServerError("订阅实时事件失败，请重连")
		return
	}

	// 回协商结果，让终端知道它会被如何渲染。
	neg, _ := json.Marshal(map[string]any{
		"type":                  "capability_negotiated",
		"control_challenge":     id.challenge,
		"terminal_id":           terminalID,
		"kind":                  string(decl.Cap.Kind),
		"renderers":             decl.Cap.Renderers,
		"presence_heartbeat_ms": max(int64(1), s.opts.Presence.HeartbeatInterval().Milliseconds()),
	})
	if err := hj.WriteFrame(ws.Frame{OpCode: ws.OpText, Payload: neg}); err != nil {
		return
	}

	// 单个发送者按顺序推进历史和实时事件；读循环同时接收心跳与断线通知。
	senderDone = make(chan struct{})
	go func() {
		defer close(senderDone)
		s.streamEvents(ctx, hj, sessionRef, cursor, decl.Cap, sub)
	}()

	// 主循环：处理客户端帧。
	for {
		if err := hj.SetReadDeadline(time.Now().Add(3 * s.opts.Presence.HeartbeatInterval())); err != nil {
			return
		}
		f, err := hj.ReadFrame()
		if err != nil {
			if ctx.Err() == nil && !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				hj.CloseWith(ws.CloseReason(err))
			}
			return
		}
		if f.OpCode == ws.OpClose {
			return
		}
		if ok, err := s.owner(ctx, id); err != nil || !ok {
			hj.CloseWith("会话访问已失效")
			return
		}
		renewCtx, stopRenew := context.WithTimeout(ctx, 3*time.Second)
		active, err := reg.Renew(renewCtx)
		stopRenew()
		if err != nil {
			hj.CloseServerError("在线状态不可用，请重连")
			return
		}
		switch f.OpCode {
		case ws.OpPing:
			if err := hj.WriteFrame(ws.Frame{OpCode: ws.OpPong, Payload: f.Payload}); err != nil {
				return
			}
		case ws.OpText, ws.OpBinary:
			s.handleClientMessage(ctx, hj, f.Payload, active, &id, reg)
		}
		if !active {
			return
		}
	}
}

func (s *Server) streamEvents(ctx context.Context, hj *ws.Conn, sessionRef string, cursor int64, cap capability.Capabilities, sub events.Subscription) {
	// 客户端游标只筛选历史，即便游标领先也从本次订阅的水位转入实时流。
	err := s.opts.Source.Replay(ctx, sessionRef, cursor, sub.Through, func(ev events.Event) error {
		return s.pushEvent(hj, cap, ev)
	})
	if err != nil {
		if ctx.Err() == nil {
			s.log.Warn("历史回放中断", "session", sessionRef, "err", err)
			hj.CloseServerError("历史回放已中断，请带游标重连")
		}
		return
	}
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-sub.Live:
			if !ok {
				if ctx.Err() == nil {
					hj.CloseServerError("实时订阅已中断，请带游标重连")
				}
				return
			}
			if err := s.pushEvent(hj, cap, ev); err != nil {
				if ctx.Err() == nil {
					s.log.Warn("实时事件投递失败", "session", sessionRef, "seq", ev.Seq, "err", err)
					hj.CloseServerError("实时事件投递失败，请带游标重连")
				}
				return
			}
		}
	}
}

// pushEvent 把一个 session 事件推给终端，并按能力协商选出的 renderer 标注投递形态。
// 终端无法渲染该节点时改用 renderer="raw"——仍推原始 payload，让终端自行决定如何呈现，
// 而不是静默丢弃或伪造一个它不认识的形态。
func (s *Server) pushEvent(hj *ws.Conn, cap capability.Capabilities, ev events.Event) error {
	// 本进程所有节点先按「全集」暴露 renderer，协商再按终端收窄（见 capability 包）。
	node := capability.NodeView{Kind: ev.NodeKind, Renderers: []capability.RendererKey{
		capability.RendererChart, capability.RendererTable, capability.RendererCard, capability.RendererJSON,
	}}
	renderer, ok := capability.SelectRenderer(cap, node)
	renderStr := string(renderer)
	if !ok {
		renderStr = "raw"
	}
	payload, err := json.Marshal(map[string]any{
		"type":     "session_event",
		"event":    ev,
		"cursor":   strconv.FormatInt(ev.Seq, 10),
		"renderer": renderStr,
	})
	if err != nil {
		return err
	}
	return hj.WriteFrame(ws.Frame{OpCode: ws.OpText, Payload: payload})
}

type clientDecl struct {
	TerminalID string                  `json:"terminal_id"`
	Cap        capability.Capabilities `json:"capabilities"`
}

// readCapabilities 读首帧并解析能力声明。首帧必须是 text 的 JSON 能力声明。
func (s *Server) readCapabilities(hj *ws.Conn) (clientDecl, error) {
	f, err := hj.ReadFrame()
	for err == nil && (f.OpCode == ws.OpPing || f.OpCode == ws.OpPong) {
		if f.OpCode == ws.OpPing {
			if err = hj.WriteFrame(ws.Frame{OpCode: ws.OpPong, Payload: f.Payload}); err != nil {
				return clientDecl{}, err
			}
		}
		f, err = hj.ReadFrame()
	}
	if err != nil {
		return clientDecl{}, err
	}
	if f.OpCode != ws.OpText {
		return clientDecl{}, errors.New("首帧必须是 text 的能力声明")
	}
	var d clientDecl
	if err := json.Unmarshal(f.Payload, &d); err != nil {
		return clientDecl{}, err
	}
	if strings.TrimSpace(d.TerminalID) == "" || len(d.TerminalID) > 256 {
		return clientDecl{}, errors.New("缺少 terminal_id")
	}
	if len(d.Cap.Renderers) > 64 || len(d.Cap.Kind) > 64 {
		return clientDecl{}, errors.New("终端声明太大")
	}
	for _, renderer := range d.Cap.Renderers {
		if len(renderer) > 128 {
			return clientDecl{}, errors.New("渲染器名称太长")
		}
	}
	if d.Cap.Kind == "" {
		return clientDecl{}, errors.New("缺少终端类型（kind）")
	}
	return d, nil
}

type clientMessage struct {
	TerminalID string `json:"terminal_id"`
	Challenge  string `json:"control_challenge"`
	IssuedAt   int64  `json:"issued_at"`
	Action     string `json:"action"`
	SessionRef string `json:"session_ref"`
	Claimant   string `json:"claimant"`
	Realm      string `json:"realm"`
	Role       string `json:"role"`
	User       string `json:"user"`
	Signature  string `json:"signature"`
}

// handleClientMessage 处理客户端发来的业务消息。
//   - action="heartbeat"：回应本连接是否仍持有终端的在线登记。
//   - action="claim_control"：presence 相关敏感动作，走签名+OPA 校验（§8.2），结果回写。
//   - 其它/未知 action：本网关只渲染视图、不实现控制状态机（§8.4.3），明确回绝而非静默落地。
func (s *Server) handleClientMessage(ctx context.Context, hj *ws.Conn, body []byte, presenceActive bool, id *connectionIdentity, reg presence.Lease) {
	var msg clientMessage
	if err := json.Unmarshal(body, &msg); err != nil {
		hj.CloseWith("消息 JSON 非法")
		return
	}
	switch msg.Action {
	case "heartbeat":
		s.writeJSON(hj, map[string]any{"type": "heartbeat_ack", "presence_active": presenceActive})
	case "claim_control":
		claim, valid := id.claim(msg, presenceActive)
		dec := policy.Decision{Reason: "会话、终端或连接凭据不匹配"}
		if valid && s.opts.Auth != nil {
			dec, _ = s.opts.Auth.AuthorizeControlClaim(ctx, claim)
			// A new connection may have superseded this one while OPA was running.
			if dec.Allow {
				verifyCtx, stop := context.WithTimeout(ctx, 3*time.Second)
				defer stop()
				if current, err := reg.Renew(verifyCtx); err != nil || !current {
					dec = policy.Decision{Reason: "终端连接已失效"}
				}
			}
		}
		s.writeJSON(hj, map[string]any{"type": "control_claim_result", "allowed": dec.Allow, "reason": dec.Reason, "control_challenge": id.challenge})
	default:
		s.writeJSON(hj, map[string]any{
			"type":    "error",
			"message": "本网关只渲染视图与发送控制事件，不处理控制指令（" + msg.Action + "）",
		})
	}
}

func (s *Server) writeJSON(hj *ws.Conn, v any) {
	payload, err := json.Marshal(v)
	if err != nil {
		return
	}
	_ = hj.WriteFrame(ws.Frame{OpCode: ws.OpText, Payload: payload})
}
