package server

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lumo-harness/platform/terminal-gateway/internal/capability"
	"github.com/lumo-harness/platform/terminal-gateway/internal/events"
	"github.com/lumo-harness/platform/terminal-gateway/internal/policy"
	"github.com/lumo-harness/platform/terminal-gateway/internal/presence"
	"github.com/lumo-harness/platform/terminal-gateway/internal/ws"
)

func newTestServer(t *testing.T, opts Options) *testGateway {
	t.Helper()
	if opts.CheckOwner == nil {
		opts.CheckOwner = testOwner
	}
	srv := New(opts)
	mux := http.NewServeMux()
	srv.Routes(mux)
	return startTestGateway(t, context.Background(), mux)
}

func TestPresenceQuery(t *testing.T) {
	store := presence.NewStore(30*time.Second, nil)
	store.Register(presence.Entry{
		SessionRef: "s1", TerminalID: "t1", Kind: capability.KindWeb,
		Renderers: []capability.RendererKey{capability.RendererChart},
	})
	ts := newTestServer(t, Options{Presence: store})

	resp, err := ts.get("http://terminal.test" + "/v1/terminals/s1/presence")
	if err != nil {
		t.Fatalf("查询 presence 失败: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatalf("presence 查询应 200，得到 %d", resp.StatusCode)
	}
	var body struct {
		Presence []struct {
			TerminalID string `json:"terminal_id"`
			Kind       string `json:"kind"`
		} `json:"presence"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("解析 presence 响应失败: %v", err)
	}
	if len(body.Presence) != 1 || body.Presence[0].TerminalID != "t1" {
		t.Fatalf("presence 内容不符: %+v", body.Presence)
	}
}

// 反例：未配置历史事件源 → 诚实 503，绝不能伪造空历史让终端以为「本就没有事件」。
func TestNoEventSource_503(t *testing.T) {
	ts := newTestServer(t, Options{}) // Source 为 nil
	resp, err := ts.get("http://terminal.test" + "/v1/terminals/s1")
	if err != nil {
		t.Fatalf("请求失败: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("未配置来源应 503，得到 %d", resp.StatusCode)
	}
	b, _ := io.ReadAll(resp.Body)
	if !strings.Contains(string(b), "no_event_source") {
		t.Fatalf("503 响应应说明没有历史源，得到 %q", string(b))
	}
}

// 反例：握手缺 Sec-WebSocket-Key → 必须在劫持前以 400 拒绝。
func TestWS_BadHandshake_NoKey(t *testing.T) {
	mem := events.NewMemory()
	ts := newTestServer(t, Options{Source: mem})

	conn, err := ts.dial()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	req := "GET /v1/terminals/s1 HTTP/1.1\r\nHost: terminal.test" +
		"\r\nX-Lumo-User: u1\r\nX-Lumo-Realm: r1\r\nX-Lumo-Roles: operator\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n"
	conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if _, err := conn.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	br := bufio.NewReader(conn)
	status, _ := br.ReadString('\n')
	if !strings.Contains(status, "400") {
		t.Fatalf("缺 key 应返回 400，得到 %q", status)
	}
}

func TestWS_RejectsInvalidResumeCursorBeforeUpgrade(t *testing.T) {
	srv := New(Options{Source: events.NewMemory()})
	for _, query := range []string{"cursor", "cursor=", "cursor=1&cursor=2", "cursor=-1", "cursor=%zz", "cursor=9223372036854775808"} {
		t.Run(query, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/v1/terminals/s1", nil)
			r.URL.RawQuery = query
			w := httptest.NewRecorder()
			srv.handleWS(w, r, connectionIdentity{ref: "s1"})
			if w.Code != http.StatusBadRequest || !(strings.Contains(w.Body.String(), "cursor") || strings.Contains(w.Body.String(), "查询参数")) {
				t.Fatalf("invalid cursor: status %d, body %q", w.Code, w.Body.String())
			}
		})
	}
}

func TestWS_ResumeWithExact64BitCursor(t *testing.T) {
	mem := events.NewMemory()
	// 该奇数不能由浏览器的 JSON number 精确表示。
	const seq int64 = 9_007_199_254_740_993
	for _, n := range []int64{seq, seq + 1} {
		if _, err := mem.Append("s1", events.Event{Seq: n, Type: "step"}); err != nil {
			t.Fatal(err)
		}
	}
	ts := newTestServer(t, Options{Source: mem})
	connect := func(query string) *wsClient {
		cli := dialWS(t, ts, "/v1/terminals/s1"+query)
		t.Cleanup(func() { cli.Close() })
		cli.write(`{"terminal_id":"t1","capabilities":{"kind":"web"}}`)
		cli.read(t)
		return cli
	}
	first := connect("")
	cursor, ok := first.read(t)["cursor"].(string)
	if !ok || cursor != "9007199254740993" {
		t.Fatalf("unexpected cursor %q", cursor)
	}
	first.Close()
	resumed := connect("?cursor=" + cursor)
	if got := resumed.read(t)["cursor"]; got != "9007199254740994" {
		t.Fatalf("unexpected first event after resume: %v", got)
	}
}

// wsClient 是测试用的极简 WebSocket 客户端（仅覆盖本网关用到的路径）。
type wsClient struct {
	conn   net.Conn
	reader *bufio.Reader
	writer *bufio.Writer
}

func (c *wsClient) Close() error { return c.conn.Close() }

func (c *wsClient) write(payload string) {
	// 单条完整消息以 FIN=1 结束。
	if err := ws.WriteClientFrame(c.writer, ws.Frame{Fin: true, OpCode: ws.OpText, Payload: []byte(payload)}); err != nil {
		panic(err)
	}
}

func (c *wsClient) read(t *testing.T) map[string]any {
	t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	f, err := ws.ReadFrameFrom(c.reader, 1<<20, false) // 服务端帧不掩码
	if err != nil {
		t.Fatalf("读服务端帧失败: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(f.Payload, &m); err != nil {
		t.Fatalf("帧不是 JSON: %v payload=%q", err, string(f.Payload))
	}
	return m
}

// dialWS 完成握手并返回客户端。断言拿到 101。
func dialWS(t *testing.T, ts *testGateway, path string) *wsClient {
	t.Helper()
	conn, err := ts.dial()
	if err != nil {
		t.Fatal(err)
	}
	// 16 字节固定 key 即可：握手校验 key 长度且接受值 = SHA1(key+magic) 的 base64，
	// 内容是否随机对测试无关紧要。
	acceptKey := base64.StdEncoding.EncodeToString([]byte("a-16-byte-key!!!"))
	req := fmt.Sprintf("GET %s HTTP/1.1\r\nHost: %s\r\nX-Lumo-User: u1\r\nX-Lumo-Realm: r1\r\nX-Lumo-Roles: operator\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		path, "terminal.test", acceptKey)
	conn.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if _, err := conn.Write([]byte(req)); err != nil {
		t.Fatal(err)
	}
	br := bufio.NewReader(conn)
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	status, err := br.ReadString('\n')
	if err != nil {
		t.Fatalf("读握手响应失败: %v", err)
	}
	if !strings.Contains(status, "101") {
		t.Fatalf("握手应返回 101，得到 %q", status)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("读握手响应头失败: %v", err)
		}
		if line == "\r\n" || line == "\n" {
			break
		}
	}
	return &wsClient{conn: conn, reader: br, writer: bufio.NewWriter(conn)}
}

// 完整 happy path：能力声明 → 协商结果 → replay 历史，并验证 presence 已注册。
func TestWS_Happy_ReplayAndNegotiation(t *testing.T) {
	mem := events.NewMemory()
	mem.Append("s1", events.Event{Type: "step", NodeKind: "cost", Payload: json.RawMessage(`{"i":1}`)})
	mem.Append("s1", events.Event{Type: "step", NodeKind: "cost", Payload: json.RawMessage(`{"i":2}`)})
	store := presence.NewStore(30*time.Second, nil)
	ts := newTestServer(t, Options{Source: mem, Presence: store, Auth: policy.NewAuthorizer("k", "")})

	cli := dialWS(t, ts, "/v1/terminals/s1")
	defer cli.Close()

	// 声明能力：web，认识 chart/table → 协商应得 chart。
	cli.write(`{"terminal_id":"t1","capabilities":{"kind":"web","renderers":["chart","table"]}}`)

	neg := cli.read(t)
	if neg["type"] != "capability_negotiated" {
		t.Fatalf("首帧应为协商结果，得到 %v", neg)
	}
	ev1 := cli.read(t)
	ev2 := cli.read(t)
	for _, ev := range []map[string]any{ev1, ev2} {
		if ev["type"] != "session_event" {
			t.Fatalf("应为 session_event，得到 %v", ev)
		}
		if ev["renderer"] != "chart" {
			t.Fatalf("web 应协商出 chart，得到 renderer=%v", ev["renderer"])
		}
	}

	// presence 已通过该连接注册（查询早于关闭，避免 defer Leave 清理）。
	pres := getPresence(t, ts, "s1")
	if len(pres) != 1 || pres[0]["terminal_id"] != "t1" {
		t.Fatalf("presence 应含 t1，得到 %v", pres)
	}
}

func TestWS_HeartbeatAfterReconnect(t *testing.T) {
	ts := newTestServer(t, Options{Source: events.NewMemory(), Presence: presence.NewStore(12*time.Second, nil)})
	connect := func() *wsClient {
		cli := dialWS(t, ts, "/v1/terminals/s1")
		t.Cleanup(func() { cli.Close() })
		cli.write(`{"terminal_id":"t1","capabilities":{"kind":"web"}}`)
		if frame := cli.read(t); frame["presence_heartbeat_ms"] != float64(4000) {
			t.Fatalf("missing negotiated heartbeat interval: %v", frame)
		}
		return cli
	}
	old := connect()
	current := connect()
	for _, tc := range []struct {
		cli    *wsClient
		active bool
	}{{old, false}, {current, true}} {
		tc.cli.write(`{"action":"heartbeat"}`)
		if ack := tc.cli.read(t); ack["type"] != "heartbeat_ack" || ack["presence_active"] != tc.active {
			t.Fatalf("unexpected heartbeat reply: %v", ack)
		}
	}
}

// live push：连接后新追加的事件应通过订阅实时推给客户端。
func TestWS_LivePush(t *testing.T) {
	mem := events.NewMemory() // 不预置事件，先只收协商帧
	ts := newTestServer(t, Options{Source: mem, Auth: policy.NewAuthorizer("k", "")})

	cli := dialWS(t, ts, "/v1/terminals/s1")
	defer cli.Close()
	cli.write(`{"terminal_id":"t1","capabilities":{"kind":"cli","renderers":["table"]}}`)

	// 先收协商帧。
	neg := cli.read(t)
	if neg["type"] != "capability_negotiated" {
		t.Fatalf("首帧应为协商结果，得到 %v", neg)
	}
	// 然后服务端侧追加一条事件 → 应被实时推到。
	mem.Append("s1", events.Event{Type: "live", NodeKind: "cost", Payload: json.RawMessage(`{"i":99}`)})
	live := cli.read(t) // 带 3s 超时
	if live["type"] != "session_event" {
		t.Fatalf("应收到 live 事件，得到 %v", live)
	}
	if live["renderer"] != "table" {
		t.Fatalf("cli 应协商出 table，得到 renderer=%v", live["renderer"])
	}
}

// handoffSource pauses replay after the subscription has captured its boundary.
type handoffSource struct {
	*events.MemoryEventSource
	snapshotReady chan struct{}
	resumeHistory chan struct{}
	unsubscribed  chan struct{}
}

func (s *handoffSource) Subscribe(ctx context.Context, sessionRef string) (events.Subscription, error) {
	sub, err := s.MemoryEventSource.Subscribe(ctx, sessionRef)
	if err != nil {
		return events.Subscription{}, err
	}
	s.Append(sessionRef, events.Event{Type: "after_subscribe", Payload: json.RawMessage(`{}`)})
	context.AfterFunc(ctx, func() { close(s.unsubscribed) })
	return sub, nil
}

func (s *handoffSource) Replay(ctx context.Context, sessionRef string, since, through int64, emit func(events.Event) error) error {
	close(s.snapshotReady)
	select {
	case <-s.resumeHistory:
		return s.MemoryEventSource.Replay(ctx, sessionRef, since, through, emit)
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Events arriving after the replay snapshot must survive the transition to live;
// events present in both sources must not repeat. The cursor filters replay;
// even a cursor ahead of the log must continue receiving newly subscribed events.
func TestWS_ReplayLiveHandoff(t *testing.T) {
	for _, cursor := range []int64{0, 2, 3, 100} {
		t.Run(fmt.Sprintf("cursor=%d", cursor), func(t *testing.T) {
			source := &handoffSource{MemoryEventSource: events.NewMemory(), snapshotReady: make(chan struct{}),
				resumeHistory: make(chan struct{}), unsubscribed: make(chan struct{})}
			source.Append("s1", events.Event{Seq: 1, Type: "history", Payload: json.RawMessage(`{}`)})
			source.Append("s1", events.Event{Type: "history", Payload: json.RawMessage(`{}`)})
			var resume sync.Once
			release := func() { resume.Do(func() { close(source.resumeHistory) }) }
			t.Cleanup(release)
			ts := newTestServer(t, Options{Source: source})
			cli := dialWS(t, ts, fmt.Sprintf("/v1/terminals/s1?cursor=%d", cursor))
			defer cli.Close()
			cli.write(`{"terminal_id":"t1","capabilities":{"kind":"cli","renderers":["table"]}}`)
			if neg := cli.read(t); neg["type"] != "capability_negotiated" {
				t.Fatalf("first frame must negotiate capabilities: %v", neg)
			}
			select {
			case <-source.snapshotReady:
			case <-time.After(3 * time.Second):
				t.Fatal("replay snapshot was not taken")
			}
			// 即使历史源仍在等待，读循环也应能续期并回应心跳。
			cli.write(`{"action":"heartbeat"}`)
			if ack := cli.read(t); ack["type"] != "heartbeat_ack" || ack["presence_active"] != true {
				t.Fatalf("heartbeat while replay is paused: %v", ack)
			}
			source.Append("s1", events.Event{Type: "handoff", Payload: json.RawMessage(`{}`)})
			release()
			first := int64(1)
			if cursor == 2 {
				first = cursor + 1
			} else if cursor > 2 {
				first = 3
			}
			for seq := first; seq <= 4; seq++ {
				frame := cli.read(t)
				ev, ok := frame["event"].(map[string]any)
				if frame["type"] != "session_event" || !ok || ev["seq"] != float64(seq) {
					t.Fatalf("expected event seq=%d exactly once, got %v", seq, frame)
				}
			}
			// A further live event exposes any duplicate still queued after the handoff.
			source.Append("s1", events.Event{Type: "after", Payload: json.RawMessage(`{}`)})
			frame := cli.read(t)
			if ev, ok := frame["event"].(map[string]any); !ok || ev["seq"] != float64(5) {
				t.Fatalf("expected the next live event seq=5, got %v", frame)
			}
			_ = cli.Close()
			select {
			case <-source.unsubscribed:
			case <-time.After(3 * time.Second):
				t.Fatal("closing the client did not cancel its subscription")
			}
		})
	}
}

func TestWS_DisconnectWhileReplayIsBlocked(t *testing.T) {
	source := &handoffSource{MemoryEventSource: events.NewMemory(), snapshotReady: make(chan struct{}),
		resumeHistory: make(chan struct{}), unsubscribed: make(chan struct{})}
	defer close(source.resumeHistory)
	ts := newTestServer(t, Options{Source: source})
	cli := dialWS(t, ts, "/v1/terminals/s1")
	defer cli.Close()
	cli.write(`{"terminal_id":"t1","capabilities":{"kind":"cli"}}`)
	cli.read(t)
	select {
	case <-source.snapshotReady:
	case <-time.After(3 * time.Second):
		t.Fatal("replay did not start")
	}
	cli.Close()
	select {
	case <-source.unsubscribed:
	case <-time.After(3 * time.Second):
		t.Fatal("blocked replay kept the subscription after the client left")
	}
}

// 服务停机时，已升级的连接即使尚未发送能力声明，也要随请求根上下文关闭。
func TestWS_ServerCancellationDuringHandshakeAndReplay(t *testing.T) {
	for _, phase := range []string{"handshake", "replay"} {
		t.Run(phase, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			source := &handoffSource{MemoryEventSource: events.NewMemory(), snapshotReady: make(chan struct{}),
				resumeHistory: make(chan struct{}), unsubscribed: make(chan struct{})}
			defer close(source.resumeHistory)
			mux := http.NewServeMux()
			gateway := New(Options{Source: source, CheckOwner: testOwner})
			gateway.Routes(mux)
			finished := make(chan struct{})
			ts := startTestGateway(t, ctx, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer close(finished)
				mux.ServeHTTP(w, r)
			}))
			cli := dialWS(t, ts, "/v1/terminals/s1")
			defer cli.Close()
			if phase == "replay" {
				cli.write(`{"terminal_id":"t1","capabilities":{"kind":"cli"}}`)
				cli.read(t)
				select {
				case <-source.snapshotReady:
				case <-time.After(3 * time.Second):
					t.Fatal("replay did not start")
				}
			}
			// 旧连接尚在服务，不能报告排空成功；排空后即使监听器还在，也不能再升级。
			expired, expire := context.WithCancel(context.Background())
			expire()
			if err := gateway.DrainWebSockets(expired); err != context.Canceled {
				t.Fatalf("expected active connection to prevent drain, got %v", err)
			}
			req := httptest.NewRequest(http.MethodGet, "/v1/terminals/s2", nil)
			testHeaders(req)
			req.Header.Set("Connection", "Upgrade")
			req.Header.Set("Upgrade", "websocket")
			req.Header.Set("Sec-WebSocket-Version", "13")
			req.Header.Set("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
			recorder := httptest.NewRecorder()
			mux.ServeHTTP(recorder, req)
			if recorder.Code != http.StatusServiceUnavailable {
				t.Fatalf("upgrade during drain: got status %d", recorder.Code)
			}
			cancel()
			drainCtx, stopDrain := context.WithTimeout(context.Background(), 3*time.Second)
			defer stopDrain()
			if err := gateway.DrainWebSockets(drainCtx); err != nil {
				t.Fatal(err)
			}
			select {
			case <-finished:
			case <-time.After(3 * time.Second):
				t.Fatal("server cancellation left a WebSocket handler running")
			}
		})
	}
}

type zeroSeqLiveSource struct {
	sub chan events.Event
}

func (s *zeroSeqLiveSource) Subscribe(context.Context, string) (events.Subscription, error) {
	return events.Subscription{Through: events.BeforeFirst, Live: s.sub}, nil
}

func (*zeroSeqLiveSource) Replay(context.Context, string, int64, int64, func(events.Event) error) error {
	return nil
}

func TestWS_EmptyReplayKeepsZeroSeqLiveEvent(t *testing.T) {
	source := &zeroSeqLiveSource{sub: make(chan events.Event, 1)}
	ts := newTestServer(t, Options{Source: source})
	cli := dialWS(t, ts, "/v1/terminals/s1")
	defer cli.Close()
	cli.write(`{"terminal_id":"t1","capabilities":{"kind":"cli","renderers":["table"]}}`)
	if neg := cli.read(t); neg["type"] != "capability_negotiated" {
		t.Fatalf("first frame must negotiate capabilities: %v", neg)
	}
	source.sub <- events.Event{Seq: 0, SessionRef: "s1", Type: "first", Payload: json.RawMessage(`{}`)}
	frame := cli.read(t)
	if ev, ok := frame["event"].(map[string]any); !ok || ev["seq"] != float64(0) {
		t.Fatalf("empty replay must not filter the first live event: %v", frame)
	}
}

func TestWS_LiveFailureClosesIdleConnection(t *testing.T) {
	for _, cause := range []string{"source closed", "invalid event"} {
		t.Run(cause, func(t *testing.T) {
			source := &zeroSeqLiveSource{sub: make(chan events.Event, 1)}
			ts := newTestServer(t, Options{Source: source})
			cli := dialWS(t, ts, "/v1/terminals/s1")
			defer cli.Close()
			cli.write(`{"terminal_id":"t1","capabilities":{"kind":"cli"}}`)
			cli.read(t)
			if cause == "source closed" {
				close(source.sub)
			} else {
				source.sub <- events.Event{Payload: json.RawMessage(`invalid`)}
			}
			frame, err := ws.ReadFrameFrom(cli.reader, 1<<20, false)
			if err != nil || frame.OpCode != ws.OpClose || len(frame.Payload) < 2 || binary.BigEndian.Uint16(frame.Payload) != 1011 {
				t.Fatalf("want server error close, got %+v, err=%v", frame, err)
			}
			// 客户端一直不发帧，服务端也必须主动释放连接。
			if _, err := cli.reader.ReadByte(); err != io.EOF {
				t.Fatalf("want closed connection, got %v", err)
			}
		})
	}
}

// 敏感动作（claim_control）但 OPA 未配置 → 必须 fail-closed 拒绝，并写明原因。
func TestWS_ControlClaim_OPAUnconfigured(t *testing.T) {
	mem := events.NewMemory()
	ts := newTestServer(t, Options{Source: mem, Auth: policy.NewAuthorizer("k", "")}) // OPA 未配置

	cli := dialWS(t, ts, "/v1/terminals/s1")
	defer cli.Close()
	cli.write(`{"terminal_id":"t1","capabilities":{"kind":"web","renderers":["chart"]}}`)
	neg := cli.read(t)
	if neg["type"] != "capability_negotiated" {
		t.Fatalf("首帧应为协商结果，得到 %v", neg)
	}

	// 构造一条带签名的 claim_control（密钥 "k"，与 Authorizer 一致）。
	claim := policy.ControlClaim{
		TerminalID: "t1", Challenge: neg["control_challenge"].(string), IssuedAt: time.Now().Unix(),
		SessionRef:    "s1",
		Claimant:      "u1",
		CredentialKey: policy.CredentialKey{Realm: "r1", Role: "operator", User: "u1"},
	}
	msg := map[string]any{
		"action":      "claim_control",
		"terminal_id": claim.TerminalID, "control_challenge": claim.Challenge, "issued_at": claim.IssuedAt,
		"session_ref": claim.SessionRef,
		"claimant":    claim.Claimant,
		"realm":       claim.Realm,
		"role":        claim.Role,
		"user":        claim.User,
		"signature":   policy.Sign("k", claim),
	}
	payload, _ := json.Marshal(msg)
	cli.write(string(payload))

	res := cli.read(t)
	if res["type"] != "control_claim_result" {
		t.Fatalf("应回 control_claim_result，得到 %v", res)
	}
	if res["allowed"] != false {
		t.Fatalf("OPA 未配置必须 fail-closed 拒绝，却放行了")
	}
	cli.write(string(payload))
	if replay := cli.read(t); replay["allowed"] != false || replay["reason"] == res["reason"] || replay["control_challenge"] == res["control_challenge"] {
		t.Fatal("reuse of signed claim", replay)
	}
	if !strings.Contains(fmt.Sprint(res["reason"]), "OPA 未配置") {
		t.Fatalf("拒绝原因应写明 OPA 未配置，得到 %v", res["reason"])
	}
}

// 非敏感控制指令（如 pause）本网关不处理：应回「只渲染视图」的拒绝，而非偷偷落地状态机。
func TestWS_NonSensitiveAction_Rejected(t *testing.T) {
	mem := events.NewMemory()
	ts := newTestServer(t, Options{Source: mem, Auth: policy.NewAuthorizer("k", "")})
	cli := dialWS(t, ts, "/v1/terminals/s1")
	defer cli.Close()
	cli.write(`{"terminal_id":"t1","capabilities":{"kind":"web","renderers":["chart"]}}`)
	neg := cli.read(t)
	if neg["type"] != "capability_negotiated" {
		t.Fatalf("首帧应为协商结果，得到 %v", neg)
	}
	cli.write(`{"action":"pause"}`)
	res := cli.read(t)
	if res["type"] != "error" {
		t.Fatalf("非敏感指令应回 error，得到 %v", res)
	}
	if !strings.Contains(fmt.Sprint(res["message"]), "只渲染视图") {
		t.Fatalf("拒绝原因应说明只渲染视图，得到 %v", res["message"])
	}
}

func getPresence(t *testing.T, ts *testGateway, session string) []map[string]any {
	t.Helper()
	resp, err := ts.get("http://terminal.test" + "/v1/terminals/" + session + "/presence")
	if err != nil {
		t.Fatalf("查询 presence 失败: %v", err)
	}
	defer resp.Body.Close()
	var body struct {
		Presence []map[string]any `json:"presence"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("解析 presence 失败: %v", err)
	}
	return body.Presence
}

func testOwner(_ context.Context, ref, realm, user string) (bool, error) {
	return (ref == "s1" || ref == "s2") && realm == "r1" && user == "u1", nil
}
func testHeaders(r *http.Request) {
	r.Header.Set("X-Lumo-Realm", "r1")
	r.Header.Set("X-Lumo-User", "u1")
	r.Header.Set("X-Lumo-Roles", "operator")
}
func (g *testGateway) get(url string) (*http.Response, error) {
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return nil, err
	}
	testHeaders(req)
	return g.client.Do(req)
}

func TestTerminalAccessBothSurfaces(t *testing.T) {
	for _, suffix := range []string{"", "/presence"} {
		for _, tc := range []struct {
			user, realm, ref string
			owner            CheckOwner
			status           int
		}{
			{"", "r1", "s1", testOwner, 403}, {"u1", "", "s1", testOwner, 403}, {"u2", "r1", "s1", testOwner, 403}, {"u1", "r2", "s1", testOwner, 403}, {"u1", "r1", "s3", testOwner, 403}, {"u1", "r1", "s1", nil, 503},
			{"u1", "r1", "s1", func(context.Context, string, string, string) (bool, error) { return false, context.DeadlineExceeded }, 503},
		} {
			r := httptest.NewRequest("GET", "/v1/terminals/"+tc.ref+suffix, nil)
			r.Header.Set("X-Lumo-User", tc.user)
			r.Header.Set("X-Lumo-Realm", tc.realm)
			w := httptest.NewRecorder()
			New(Options{CheckOwner: tc.owner, Source: events.NewMemory()}).handleTerminal(w, r)
			if w.Code != tc.status {
				t.Fatal(suffix, w.Code, tc.status)
			}
		}
	}
}

func TestWSReplayFirstCursorAndFragmentedCapabilities(t *testing.T) {
	mem := events.NewMemory()
	mem.Append("s1", events.Event{})
	mem.Append("s1", events.Event{})
	ts := newTestServer(t, Options{Source: mem})
	for query, want := range map[string]string{"": "0", "?cursor=0": "1"} {
		cli := dialWS(t, ts, "/v1/terminals/s1"+query)
		defer cli.Close()
		for _, f := range []ws.Frame{{OpCode: ws.OpText, Payload: []byte(`{"terminal_id":"t1",`)}, {OpCode: ws.OpPing, Fin: true}, {OpCode: ws.OpContinuation, Payload: []byte(`"capabilities":{"kind":"web"}}`), Fin: true}} {
			if err := ws.WriteClientFrame(cli.writer, f); err != nil {
				t.Fatal(err)
			}
			if f.OpCode == ws.OpPing {
				if ack, err := ws.ReadFrameFrom(cli.reader, 1024, false); err != nil || ack.OpCode != ws.OpPong {
					t.Fatal(ack, err)
				}
			}
		}
		if cli.read(t)["type"] != "capability_negotiated" {
			t.Fatal("no negotiation")
		}
		if got := cli.read(t)["cursor"]; got != want {
			t.Fatal(query, got)
		}
		if query == "" && cli.read(t)["cursor"] != "1" {
			t.Fatal("sequence gap")
		}
	}
}

func TestClaimBoundToAuthenticatedConnection(t *testing.T) {
	base := clientMessage{SessionRef: "s", Realm: "r", Claimant: "u", User: "u", Role: "operator", TerminalID: "t", Challenge: "one"}
	identity := func() connectionIdentity {
		return connectionIdentity{ref: "s", realm: "r", user: "u", roles: map[string]bool{"operator": true}, terminal: "t", challenge: "one"}
	}
	for _, alter := range []func(*clientMessage){func(m *clientMessage) { m.Realm = "other" }, func(m *clientMessage) { m.Role = "admin" }, func(m *clientMessage) { m.SessionRef = "other" }, func(m *clientMessage) { m.User = "other" }, func(m *clientMessage) { m.Claimant = "other" }, func(m *clientMessage) { m.TerminalID = "other" }} {
		m := base
		alter(&m)
		id := identity()
		if _, ok := id.claim(m, true); ok {
			t.Fatal(m)
		}
	}
	id := identity()
	if _, ok := id.claim(base, true); !ok {
		t.Fatal("refused legitimate claim")
	}
	if _, ok := id.claim(base, true); ok {
		t.Fatal("replay")
	}
	id = identity()
	if _, ok := id.claim(base, false); ok {
		t.Fatal("superseded connection")
	}
}
