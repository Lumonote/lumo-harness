package sandbox

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

const (
	gatewayTestToken = "0123456789abcdef0123456789abcdef"
	testResidentID   = "lumo-sb-ac06708a9b16aa662eafa47161cbf012"
	listBody         = `{"action":"list"}`
)

type httpManagerFunc func(context.Context, Owner, Request) (any, error)

func (f httpManagerFunc) Do(ctx context.Context, o Owner, r Request) (any, error) {
	return f(ctx, o, r)
}

func sandboxRequest(body string) *http.Request {
	r := httptest.NewRequest(http.MethodPost, "/v1/sandboxes", strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+gatewayTestToken)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Lumo-Realm", "demo")
	r.Header.Set("X-Lumo-User", "alice")
	return r
}

func TestSandboxGatewayRejectsUntrustedRequests(t *testing.T) {
	manager := httpManagerFunc(func(context.Context, Owner, Request) (any, error) {
		t.Fatal("untrusted request reached the sandbox")
		return nil, nil
	})
	for _, tc := range []struct {
		name   string
		change func(*http.Request)
		want   int
	}{
		{"missing token", func(r *http.Request) { r.Header.Del("Authorization") }, 401},
		{"wrong token", func(r *http.Request) { r.Header.Set("Authorization", "Bearer "+strings.Repeat("a", 32)) }, 401},
		{"duplicate token", func(r *http.Request) { r.Header.Add("Authorization", "Bearer "+gatewayTestToken) }, 401},
		{"missing user", func(r *http.Request) { r.Header.Del("X-Lumo-User") }, 403},
		{"missing realm", func(r *http.Request) { r.Header.Del("X-Lumo-Realm") }, 403},
		{"ambiguous user", func(r *http.Request) { r.Header.Add("X-Lumo-User", "bob") }, 403},
		{"ambiguous roles", func(r *http.Request) {
			r.Header.Add("X-Lumo-Roles", "reader")
			r.Header.Add("X-Lumo-Roles", "secret")
		}, 403},
		{"empty roles", func(r *http.Request) { r.Header.Set("X-Lumo-Roles", "") }, 403},
		{"missing role", func(r *http.Request) { r.Header.Set("X-Lumo-Roles", "secret,,reader") }, 403},
		{"invalid role", func(r *http.Request) { r.Header.Set("X-Lumo-Roles", "secret,非法") }, 403},
		{"role too long", func(r *http.Request) { r.Header.Set("X-Lumo-Roles", strings.Repeat("x", 65)) }, 403},
		{"too many roles", func(r *http.Request) { r.Header.Set("X-Lumo-Roles", strings.Repeat("r,", 64)+"r") }, 403},
		{"invalid project", func(r *http.Request) { r.Header.Set("X-Lumo-Project", "secret\nfield") }, 403},
		{"browser", func(r *http.Request) { r.Header.Set("Origin", "https://external.example") }, 403},
		{"query", func(r *http.Request) { r.URL.RawQuery = "secret=value" }, 403},
		{"wrong method", func(r *http.Request) { r.Method = http.MethodGet }, 405},
		{"unclean path", func(r *http.Request) { r.URL.Path = "/v1//sandboxes" }, 404},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			r := sandboxRequest(listBody)
			tc.change(r)
			w := httptest.NewRecorder()
			Handler(manager, gatewayTestToken, slog.New(slog.NewJSONHandler(&logs, nil))).ServeHTTP(w, r)
			if w.Code != tc.want || w.Header().Get("Location") != "" || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status %d, headers %v", w.Code, w.Header())
			}
			if !strings.Contains(logs.String(), "sandbox.finish") || strings.Contains(logs.String(), "secret") || strings.Contains(logs.String(), gatewayTestToken) {
				t.Fatalf("unexpected refusal audit %s", logs.String())
			}
		})
	}
	weak := strings.Repeat("w", 31)
	r := sandboxRequest(listBody)
	r.Header.Set("Authorization", "Bearer "+weak)
	w := httptest.NewRecorder()
	Handler(manager, weak, slog.New(slog.DiscardHandler)).ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("accepted short gateway token, status %d", w.Code)
	}
}

func TestSandboxGatewayStrictJSON(t *testing.T) {
	calls := 0
	manager := httpManagerFunc(func(ctx context.Context, o Owner, r Request) (any, error) {
		calls++
		if o.Project != "" || len(requestRoles(ctx)) != 0 || r != (Request{Action: "list"}) {
			t.Fatalf("unexpected owner or request %+v %+v", o, r)
		}
		return Listing{}, nil
	})
	h := Handler(manager, gatewayTestToken, slog.New(slog.DiscardHandler))
	limit := listBody + strings.Repeat(" ", maxRequestBytes-len(listBody))
	const write = `{"action":"write_file","id":"` + testResidentID + `","confirmed":true,"filename":"note.txt"`
	for _, tc := range []struct {
		name, body string
		want       int
	}{
		{"null", "null", 400},
		{"array", "[]", 400},
		{"wrong case", `{"Action":"list"}`, 400},
		{"unknown field", `{"action":"list","realm":"other"}`, 400},
		{"role injection", `{"action":"list","roles":["admin"]}`, 400},
		{"missing file text", write + `}`, 400},
		{"null file text", write + `,"text":null}`, 400},
		{"number file text", write + `,"text":42}`, 400},
		{"duplicate file text", write + `,"text":"","text":"overwritten"}`, 400},
		{"unconfirmed file read", `{"action":"read_file","id":"` + testResidentID + `","filename":"note.txt"}`, 400},
		{"null optional", `{"action":"list","id":null}`, 400},
		{"nested field", `{"action":"list","id":{}}`, 400},
		{"duplicate", `{"action":"run","action":"list"}`, 400},
		{"escaped duplicate", `{"action":"create","profile":"py","confirmed":false,"confirm\u0065d":true}`, 400},
		{"wrong type", `{"action":"create","profile":"py","confirmed":"true"}`, 400},
		{"missing confirmation", `{"action":"create","profile":"py"}`, 400},
		{"trailing object", listBody + "{}", 400},
		{"trailing text", listBody + " ignored", 400},
		{"over limit", limit + " ", 413},
		{"at limit", limit, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, sandboxRequest(tc.body))
			if w.Code != tc.want || !json.Valid(w.Body.Bytes()) {
				t.Fatalf("status %d, response %s", w.Code, w.Body)
			}
		})
	}
	if calls != 1 {
		t.Fatalf("expected one valid request, got %d", calls)
	}
}

func TestSandboxGatewayResidentActionsAndRoleContext(t *testing.T) {
	empty, content := "", "private-content"
	for _, tc := range []struct {
		action   string
		filename string
		text     *string
		response any
	}{
		{"pause", "", nil, map[string]Resident{"resident": {ID: testResidentID, State: "paused"}}},
		{"resume", "", nil, map[string]Resident{"resident": {ID: testResidentID, State: "ready"}}},
		{"read_file", "private-note.txt", nil, map[string]string{"text": content}},
		{"write_file", "private-note.txt", &content, map[string]bool{"written": true}},
		{"write_file", "private-note.txt", &empty, map[string]bool{"written": true}},
	} {
		t.Run(tc.action, func(t *testing.T) {
			var logs bytes.Buffer
			manager := httpManagerFunc(func(ctx context.Context, _ Owner, req Request) (any, error) {
				if !slices.Equal(requestRoles(ctx), []string{"private-role", "sandbox:ops.reader_2"}) {
					t.Fatal("gateway role assertions missing or changed")
				}
				if req.Action != tc.action || req.ID != testResidentID || !req.Confirmed || req.Filename != tc.filename ||
					(req.Text == nil) != (tc.text == nil) || (tc.text != nil && *req.Text != *tc.text) {
					t.Fatal("resident operation payload changed")
				}
				return tc.response, nil
			})
			body, err := json.Marshal(Request{Action: tc.action, ID: testResidentID, Confirmed: true, Filename: tc.filename, Text: tc.text})
			if err != nil {
				t.Fatal(err)
			}
			r := sandboxRequest(string(body))
			r.Header.Set("X-Lumo-Roles", "private-role, sandbox:ops.reader_2")
			w := httptest.NewRecorder()
			Handler(manager, gatewayTestToken, slog.New(slog.NewJSONHandler(&logs, nil))).ServeHTTP(w, r)
			want, err := json.Marshal(tc.response)
			if err != nil || w.Code != 200 || !bytes.Equal(w.Body.Bytes(), want) {
				t.Fatalf("unexpected resident response (status %d)", w.Code)
			}
			if strings.Contains(logs.String(), "private-") || !strings.Contains(logs.String(), testResidentID) ||
				!strings.Contains(logs.String(), "duration_ms") || !strings.Contains(logs.String(), tc.action) {
				t.Fatal("unsafe or incomplete resident audit")
			}
		})
	}
}

func TestSandboxGatewayRunAudit(t *testing.T) {
	var logs bytes.Buffer
	manager := httpManagerFunc(func(_ context.Context, o Owner, r Request) (any, error) {
		if o != (Owner{Realm: "demo", User: "alice", Project: "proj"}) || r != (Request{
			Action: "run", Profile: "py", HandoffID: "job-1", Code: "private-code", Confirmed: true,
		}) {
			t.Fatalf("unexpected owner or payload %+v %+v", o, r)
		}
		if !strings.Contains(logs.String(), "sandbox.start") {
			t.Fatal("manager called before audit")
		}
		return RunResult{ID: testResidentID, Output: Output{ExitCode: 2, Stdout: "private-output", Stderr: "private-trace"}}, nil
	})
	r := sandboxRequest(`{"action":"run","profile":"py","handoff_id":"job-1","code":"private-code","confirmed":true}`)
	r.Header.Set("X-Lumo-Project", "proj")
	w := httptest.NewRecorder()
	Handler(manager, gatewayTestToken, slog.New(slog.NewJSONHandler(&logs, nil))).ServeHTTP(w, r)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "private-output") {
		t.Fatalf("status %d, response %s", w.Code, w.Body)
	}
	if strings.Contains(logs.String(), "private-") || strings.Contains(logs.String(), gatewayTestToken) {
		t.Fatal("sensitive data entered the audit log")
	}
	dec := json.NewDecoder(&logs)
	var start, finish map[string]any
	if dec.Decode(&start) != nil || dec.Decode(&finish) != nil || start["msg"] != "sandbox.start" || finish["msg"] != "sandbox.finish" ||
		start["request_id"] == nil || start["request_id"] != finish["request_id"] || finish["status"] != float64(200) ||
		finish["sandbox_id"] != testResidentID || finish["exit_code"] != float64(2) {
		t.Fatalf("missing audit data %v %v", start, finish)
	}
	for key, want := range map[string]string{"realm": "demo", "user": "alice", "project": "proj", "operation": "run", "profile": "py", "handoff_id": "job-1"} {
		if start[key] != want || finish[key] != want {
			t.Errorf("missing %s on audit entry", key)
		}
	}
}

func TestSandboxGatewaySafeErrors(t *testing.T) {
	for err, want := range map[error]int{
		ErrInvalid: 400, ErrDenied: 403, ErrBusy: 409, ErrQuota: 429, ErrRuntime: 502, ErrTimeout: 504, ErrNotFound: 404,
		errors.New("unknown"): 500, nil: 502,
	} {
		var logs bytes.Buffer
		manager := httpManagerFunc(func(context.Context, Owner, Request) (any, error) {
			if err == nil {
				return strings.Repeat("sensitive", maxResponseBytes/9+1), nil
			}
			return nil, fmt.Errorf("sensitive: %w", err)
		})
		w := httptest.NewRecorder()
		Handler(manager, gatewayTestToken, slog.New(slog.NewJSONHandler(&logs, nil))).ServeHTTP(w, sandboxRequest(listBody))
		if w.Code != want || !json.Valid(w.Body.Bytes()) || strings.Contains(w.Body.String()+logs.String(), "sensitive") {
			t.Errorf("%v yielded unsafe response or wrong status %d, want %d", err, w.Code, want)
		}
	}
}
