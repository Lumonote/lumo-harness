package sandbox

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	maxRequestBytes  = 256 << 10
	maxTransferBytes = 6 << 20
	maxResponseBytes = 512 << 10
)

type sandboxManager interface {
	Do(context.Context, Owner, Request) (any, error)
}

// Handler is mounted directly on the internal listener. It accepts only
// gateway-authenticated requests and never redirects an authenticated POST.
func Handler(manager sandboxManager, token string, audit *slog.Logger) http.Handler {
	if audit == nil {
		audit = slog.Default()
	}
	configured := len(token) >= 32 && !strings.ContainsAny(token, " \t\r\n")
	expected := sha256.Sum256([]byte("Bearer " + token))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		log := audit.With("request_id", rand.Text())
		started := time.Now()
		status := http.StatusInternalServerError
		var id string
		defer func() {
			log.Info("sandbox.finish", "sandbox_id", id, "status", status, "duration_ms", time.Since(started).Milliseconds())
		}()
		reject := func(s int, code, message string) {
			status = s
			w.WriteHeader(s)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": code, "message": message})
		}
		if r.URL.EscapedPath() != "/v1/sandboxes" {
			reject(http.StatusNotFound, "not_found", "接口不存在")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			reject(http.StatusMethodNotAllowed, "method_not_allowed", "仅支持 POST")
			return
		}
		actual := sha256.Sum256([]byte(r.Header.Get("Authorization")))
		if !configured || len(r.Header.Values("Authorization")) != 1 || subtle.ConstantTimeCompare(actual[:], expected[:]) != 1 {
			reject(http.StatusUnauthorized, "unauthorized", "网关认证失败")
			return
		}
		if len(r.Header.Values("Origin")) != 0 || r.URL.RawQuery != "" || r.URL.ForceQuery {
			reject(sandboxError(ErrDenied))
			return
		}
		owner, ok := requestOwner(r.Header)
		if !ok {
			reject(sandboxError(ErrDenied))
			return
		}
		log = log.With("realm", owner.Realm, "user", owner.User, "project", owner.Project)
		roles, ok := gatewayRoles(r.Header)
		if !ok {
			reject(sandboxError(ErrDenied))
			return
		}
		req, err := decodeRequest(http.MaxBytesReader(w, r.Body, maxTransferBytes))
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			reject(http.StatusRequestEntityTooLarge, "sandbox_too_large", "沙箱请求过大")
			return
		}
		if err != nil || !req.valid() {
			reject(sandboxError(ErrInvalid))
			return
		}
		// Only validated metadata may enter the audit log. Never attach the
		// request, output or runtime error, even on a failed operation.
		id = req.ID
		log = log.With("operation", req.Action, "event", req.Event, "profile", req.Profile, "handoff_id", req.HandoffID)
		if req.AutoSnapshot {
			log = log.With("auto_snapshot", true)
		}
		log.Info("sandbox.start", "sandbox_id", id)
		if manager == nil {
			reject(sandboxError(ErrRuntime))
			return
		}
		out, err := manager.Do(withRoles(r.Context(), roles), owner, req)
		if err != nil {
			reject(sandboxError(err))
			return
		}
		switch v := out.(type) {
		case CreateResult:
			log = log.With("prewarmed", v.Prewarmed, "startup_ms", v.StartupMS)
			if dockerName.MatchString(v.Resident.ID) {
				id = v.Resident.ID
			}
		case RunResult:
			if dockerName.MatchString(v.ID) {
				id = v.ID
			}
			log = log.With("exit_code", v.ExitCode, "prewarmed", v.Prewarmed, "reused", v.Reused,
				"startup_ms", v.StartupMS, "execution_ms", v.ExecutionMS, "truncated", v.Truncated)
		}
		body, err := json.Marshal(out)
		limit := maxResponseBytes
		if req.Action == "export_zip" || req.Action == "list_snapshots" {
			limit = maxTransferBytes
		}
		if err != nil || len(body) > limit {
			reject(sandboxError(ErrRuntime))
			return
		}
		status = http.StatusOK
		_, _ = w.Write(body)
	})
}

func requestOwner(h http.Header) (Owner, bool) {
	owner := Owner{Realm: h.Get("X-Lumo-Realm"), User: h.Get("X-Lumo-User"), Project: h.Get("X-Lumo-Project")}
	valid := len(h.Values("X-Lumo-Realm")) == 1 && len(h.Values("X-Lumo-User")) == 1 &&
		len(h.Values("X-Lumo-Project")) <= 1 && owner.valid()
	return owner, valid
}

// Roles are assertions of the authenticated gateway, never JSON request fields.
func gatewayRoles(h http.Header) ([]string, bool) {
	values := h.Values("X-Lumo-Roles")
	if len(values) == 0 {
		return nil, true
	}
	if len(values) != 1 {
		return nil, false
	}
	roles := strings.SplitN(values[0], ",", 65)
	if len(roles) > 64 {
		return nil, false
	}
	for i, role := range roles {
		role = strings.Trim(role, " \t")
		if len(role) > 64 || !ownerKey.MatchString(role) {
			return nil, false
		}
		roles[i] = role
	}
	return roles, true
}

// The wire format is a flat object with exact, single-use keys. In particular
// a second "confirmed" must not override the user's original decision.
func decodeRequest(r io.Reader) (Request, error) {
	var req Request
	body, err := io.ReadAll(r)
	if err != nil {
		return req, err
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if t, err := dec.Token(); err != nil || t != json.Delim('{') || !utf8.Valid(body) {
		return req, ErrInvalid
	}
	fields := map[string]any{
		"action": &req.Action, "id": &req.ID, "profile": &req.Profile,
		"auto_snapshot": &req.AutoSnapshot,
		"handoff_id":    &req.HandoffID, "code": &req.Code, "confirmed": &req.Confirmed,
		"filename": &req.Filename, "text": &req.Text,
		"event": &req.Event, "x": &req.X, "y": &req.Y, "archive": &req.Archive, "snapshot": &req.Snapshot,
	}
	for dec.More() {
		key, err := dec.Token()
		if err != nil {
			return req, ErrInvalid
		}
		name, ok := key.(string)
		value, err := dec.Token()
		if !ok || err != nil {
			return req, ErrInvalid
		}
		switch dest := fields[name].(type) {
		case *string:
			*dest, ok = value.(string)
		case **string:
			// An explicit empty string creates an empty file. Omitting text must
			// leave the pointer nil for validation.
			text, isString := value.(string)
			if !isString {
				return req, ErrInvalid
			}
			*dest = &text
		case *int:
			number, isNum := value.(json.Number)
			n, e := strconv.ParseInt(string(number), 10, 32)
			if !isNum || e != nil {
				return req, ErrInvalid
			}
			*dest = int(n)
		case *bool:
			*dest, ok = value.(bool)
		default:
			return req, ErrInvalid
		}
		if !ok {
			return req, ErrInvalid
		}
		delete(fields, name)
	}
	if t, err := dec.Token(); err != nil || t != json.Delim('}') {
		return req, ErrInvalid
	}
	if _, err := dec.Token(); err != io.EOF {
		return req, ErrInvalid
	}
	if len(body) > maxRequestBytes && req.Action != "import_zip" {
		return req, &http.MaxBytesError{Limit: maxRequestBytes}
	}
	if _, absent := fields["auto_snapshot"]; !absent && req.Action != "create" && req.Action != "restore" {
		return req, ErrInvalid
	}
	_, xMissing := fields["x"]
	_, yMissing := fields["y"]
	coords := req.Action == "browser" && (req.Event == "click" || req.Event == "scroll")
	if coords == xMissing || coords == yMissing {
		return req, ErrInvalid
	}
	return req, nil
}

func sandboxError(err error) (int, string, string) {
	switch {
	case errors.Is(err, ErrInvalid):
		return http.StatusBadRequest, "sandbox_invalid", "沙箱请求无效"
	case errors.Is(err, ErrDenied):
		return http.StatusForbidden, "sandbox_denied", "无权执行此沙箱操作"
	case errors.Is(err, ErrBusy):
		return http.StatusConflict, "sandbox_busy", "沙箱正在使用中"
	case errors.Is(err, ErrQuota):
		return http.StatusTooManyRequests, "sandbox_quota", "沙箱配额已用完"
	case errors.Is(err, ErrRuntime):
		return http.StatusBadGateway, "sandbox_runtime", "沙箱运行环境不可用"
	case errors.Is(err, ErrTimeout):
		return http.StatusGatewayTimeout, "sandbox_timeout", "沙箱操作超时"
	case errors.Is(err, ErrNotFound):
		return http.StatusNotFound, "sandbox_not_found", "未找到沙箱"
	default:
		return http.StatusInternalServerError, "sandbox_failed", "沙箱操作失败"
	}
}
