package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"
	"unicode/utf8"
)

const (
	handoffRequestLimit  = 128 << 10
	handoffResponseLimit = 512 << 10
)

// Only mailbox fields are forwarded. Identity and endpoint are supplied by the
// local device configuration and cannot be overridden by a conversation.
func handoffAction(raw []byte) string {
	if len(raw) > handoffRequestLimit || !utf8.Valid(raw) || !json.Valid(raw) {
		return ""
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if token, err := decoder.Token(); err != nil || token != json.Delim('{') {
		return ""
	}
	var action string
	seen := make(map[string]bool)
	for decoder.More() {
		token, err := decoder.Token()
		key, ok := token.(string)
		if err != nil || !ok || seen[key] {
			return ""
		}
		seen[key] = true
		switch key {
		case "messages":
			var messages []struct {
				Role string
				Text string
			}
			decoder.DisallowUnknownFields()
			if decoder.Decode(&messages) != nil || messages == nil || len(messages) > 40 {
				return ""
			}
			for _, msg := range messages {
				if msg.Role != "user" && msg.Role != "assistant" {
					return ""
				}
			}
		case "action", "id", "request_id", "target_id", "kind", "title", "text", "result":
			value, err := decoder.Token()
			s, ok := value.(string)
			if err != nil || !ok {
				return ""
			}
			if key == "action" {
				switch s {
				case "list", "get", "send", "accept", "reject", "cancel", "complete", "fail":
					action = s
				default:
					return ""
				}
			}
		default:
			return ""
		}
	}
	return action
}

// loadIdentity may enroll or create a key. This short-lived client can only
// read an already active identity, even when the managed agent is offline.
func handoffTLS(o options) (*tls.Config, error) {
	unavailable := errors.New("desktop-agent: handoff identity unavailable")
	dir, err := os.Lstat(o.stateDir)
	if err != nil || !dir.IsDir() || runtime.GOOS != "windows" && dir.Mode().Perm()&0077 != 0 {
		return nil, unavailable
	}
	path := filepath.Join(o.stateDir, "identity.json")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 || info.Size() > 64<<10 {
		return nil, unavailable
	}
	raw, err := os.ReadFile(path)
	var id identity
	now := time.Now()
	if err != nil || json.Unmarshal(raw, &id) != nil || id.Realm != o.realm || id.NodeID != o.nodeID ||
		id.Gateway != o.gateway || id.Certificate == "" || !id.ExpiresAt.After(now) {
		return nil, unavailable
	}
	config, err := tlsConfig(o, id)
	if err != nil {
		return nil, unavailable
	}
	leaf, err := x509.ParseCertificate(config.Certificates[0].Certificate[0])
	if err != nil || now.Before(leaf.NotBefore) || !now.Before(leaf.NotAfter) || len(leaf.URIs) != 1 ||
		leaf.URIs[0].String() != "spiffe://lumo-device/realm/"+o.realm+"/node/"+o.nodeID {
		return nil, unavailable
	}
	return config, nil
}

func runHandoff(ctx context.Context, o options, input io.Reader, output io.Writer) error {
	encoder := json.NewEncoder(output)
	encoder.SetEscapeHTML(false)
	reply := func(status int, body any) error {
		if encoder.Encode(map[string]any{"status": status, "body": body}) != nil {
			return errors.New("desktop-agent: cannot write handoff reply")
		}
		return nil
	}
	failure := func(status int) error {
		code, message := "handoff_unavailable", "设备转接服务不可用，请刷新后核对操作结果。"
		switch status {
		case 400, 413, 422:
			code, message = "handoff_invalid", "请检查转接内容和参数。"
		case 401, 403:
			code, message = "handoff_forbidden", "设备身份不可用或无权处理此请求，请检查设备注册状态。"
		case 404:
			code, message = "handoff_not_found", "未找到对应设备或转接记录。"
		case 409:
			code, message = "handoff_conflict", "转接状态已变化，请刷新后核对。"
		case 504:
			code, message = "handoff_timeout", "设备网关请求超时，请先刷新核对结果。"
		}
		return reply(status, map[string]string{"error": code, "message": message})
	}

	raw, err := io.ReadAll(io.LimitReader(input, handoffRequestLimit+1))
	if len(raw) > handoffRequestLimit {
		return failure(http.StatusRequestEntityTooLarge)
	}
	action := handoffAction(raw)
	if err != nil || action == "" || validateDestination(&o) != nil {
		return failure(http.StatusBadRequest)
	}
	config, err := handoffTLS(o)
	if err != nil {
		return failure(http.StatusUnauthorized)
	}

	if action == "accept" && o.controlFile != "" {
		if o.controlFile != filepath.Join(o.stateDir, "control.json") {
			return failure(http.StatusBadRequest)
		}
		if locallyPaused(o) {
			return reply(http.StatusConflict, map[string]string{"error": "handoff_paused", "message": "当前设备暂停接收任务，请检查设备状态。"})
		}
	}

	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, o.gateway+"/device/handoffs", bytes.NewReader(raw))
	if err != nil {
		return failure(http.StatusBadRequest)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	client := newDeviceClient(config)
	defer client.CloseIdleConnections()
	res, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return failure(http.StatusGatewayTimeout)
		}
		return failure(http.StatusBadGateway)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		// Never relay a redirect, a raw upstream error or an untrusted page.
		if res.StatusCode >= 400 && res.StatusCode <= 599 {
			return failure(res.StatusCode)
		}
		return failure(http.StatusBadGateway)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, handoffResponseLimit+1))
	if ctx.Err() != nil {
		return failure(http.StatusGatewayTimeout)
	}
	if err != nil || len(data) > handoffResponseLimit || !utf8.Valid(data) || !json.Valid(data) || bytes.TrimSpace(data)[0] != '{' {
		return failure(http.StatusBadGateway)
	}
	return reply(res.StatusCode, json.RawMessage(data))
}
