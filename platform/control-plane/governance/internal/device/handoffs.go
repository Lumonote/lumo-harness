package device

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/lumo-harness/platform/governance/internal/store"
)

const (
	handoffRequestLimit  = 128 << 10
	handoffResponseLimit = 512 << 10
)

type handoffStore interface {
	DeviceHandoff(context.Context, string, string, string, string, store.HandoffRequest) (store.HandoffResponse, error)
}

func (g *Gateway) handoffs(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != "" {
		denied(w)
		return
	}
	d, err := g.identity(r)
	if err != nil || d.Owner == "" || d.CertificateSerial == "" {
		denied(w)
		return
	}
	// Decode the device schema without node_id, even if the supplied ID
	// would match the certificate.
	var req store.HandoffRequest
	if !readHandoff(w, r, &req) {
		return
	}
	if strings.EqualFold(strings.TrimSpace(req.Action), "nodes") {
		handoffError(w, store.ErrForbidden)
		return
	}
	// identity checked the serial against the peer certificate. Pass it to
	// the transaction too, in case the credential rotates during this request.
	serveHandoff(w, r, g.options.Store, d, req)
}

// ServeManagedHandoffs lets an authenticated cluster user select one of their
// own nodes. The store checks ownership inside the handoff transaction.
func ServeManagedHandoffs(w http.ResponseWriter, r *http.Request, st handoffStore, realm, owner string) {
	var input struct {
		store.HandoffRequest
		NodeID string `json:"node_id"`
	}
	if !readHandoff(w, r, &input) {
		return
	}
	if input.Action == "nodes" && input.NodeID != "" || input.Action != "nodes" && !identifier.MatchString(input.NodeID) {
		handoffError(w, store.ErrBadRequest)
		return
	}
	d := store.DeviceConnection{Realm: realm, Owner: owner, NodeID: input.NodeID}
	serveHandoff(w, r, st, d, input.HandoffRequest)
}

func readHandoff(w http.ResponseWriter, r *http.Request, dst any) bool {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, handoffRequestLimit))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		respond(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "handoff_too_large", "message": "转接内容过大"})
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err != nil || r.URL.RawQuery != "" || r.URL.ForceQuery || !utf8.Valid(body) ||
		dec.Decode(dst) != nil || dec.Decode(&struct{}{}) != io.EOF {
		handoffError(w, store.ErrBadRequest)
		return false
	}
	return true
}

func serveHandoff(w http.ResponseWriter, r *http.Request, st handoffStore, d store.DeviceConnection, req store.HandoffRequest) {
	switch req.Action {
	case "nodes", "list", "get", "send", "accept", "reject", "cancel", "complete", "fail":
	default:
		handoffError(w, store.ErrBadRequest)
		return
	}
	out, err := st.DeviceHandoff(r.Context(), d.Realm, d.Owner, d.NodeID, d.CertificateSerial, req)
	// Access and replay events supplement the transaction's state-change audit.
	// Only use server-side identifiers. Decoder and DB errors may contain text.
	id := ""
	if out.Item != nil {
		id = out.Item.ID
	}
	slog.InfoContext(r.Context(), "device.handoff", "realm", d.Realm, "user", d.Owner,
		"node_id", d.NodeID, "action", req.Action, "handoff_id", id, "ok", err == nil)
	if err != nil {
		handoffError(w, err)
		return
	}
	body, err := json.Marshal(out)
	if err != nil || len(body) > handoffResponseLimit {
		handoffError(w, errors.New("invalid handoff response"))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write(body)
}

// Decoder and database errors can contain conversation text.
func handoffError(w http.ResponseWriter, err error) {
	status, code, message := http.StatusInternalServerError, "handoff_failed", "转接服务暂时不可用"
	switch {
	case errors.Is(err, store.ErrBadRequest):
		status, code, message = http.StatusBadRequest, "bad_request", "转接请求无效"
	case errors.Is(err, store.ErrForbidden):
		status, code, message = http.StatusForbidden, "forbidden", "无权访问此设备或转接记录"
	case errors.Is(err, store.ErrNotFound):
		status, code, message = http.StatusNotFound, "not_found", "设备或转接记录不存在"
	case errors.Is(err, store.ErrConflict):
		status, code, message = http.StatusConflict, "conflict", "转接状态已变更，请刷新后重试"
	}
	respond(w, status, map[string]string{"error": code, "message": message})
}
