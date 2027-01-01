package gateway

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/lumo-harness/platform/llm-gateway/internal/domain"
)

type Result struct {
	Usage     *domain.Usage
	Model     string
	RequestID string
	Complete  bool
	Started   bool
	Retryable bool
}

// Exchange never retries after a byte/header has been sent. The server may select
// an approved fallback only when Retryable && !Started, with a separate intent.
func (g *Gateway) Exchange(ctx context.Context, up Upstream, body []byte, stream bool, w http.ResponseWriter) (result Result, err error) {
	admission, err := g.AdmitProvider(ctx, up)
	if err != nil {
		result.Retryable = true
		return result, err
	}
	return g.ExchangeAdmitted(ctx, up, body, stream, w, admission)
}

// AdmitProvider separates an account cooldown from an actual upstream attempt.
// Once admitted, the caller must either exchange the ticket or abort it.
func (g *Gateway) AdmitProvider(ctx context.Context, up Upstream) (ProviderAdmission, error) {
	if g.sharedUsage != nil {
		return g.sharedUsage.Admit(ctx, providerKey(up))
	}
	return ProviderAdmission{}, g.usage.admit(up)
}

func (g *Gateway) AbortAdmission(ctx context.Context, ticket ProviderAdmission) {
	if g.sharedUsage == nil {
		return
	}
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if err := g.sharedUsage.Finish(persist, ticket, 499, "", nil); err != nil {
		g.onWarn("provider admission cleanup requires reconciliation")
	}
}

// ExchangeAdmitted consumes one live admission. Internal callers have already
// checked the budget, immutable operation and provider account before dispatch.
func (g *Gateway) ExchangeAdmitted(ctx context.Context, up Upstream, body []byte, stream bool, w http.ResponseWriter, admission ProviderAdmission) (result Result, err error) {
	if g.sharedUsage != nil && (admission.id == "" || admission.key != providerKey(up)) {
		return result, ErrProviderStateUnavailable
	}
	status, retryAfter := 0, ""
	defer func() {
		if ctx.Err() != nil && status == 0 {
			status = 499
		}
		if g.sharedUsage != nil {
			persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer cancel()
			if finishErr := g.sharedUsage.Finish(persist, admission, status, retryAfter, result.Usage); finishErr != nil {
				g.onWarn("shared provider completion could not be persisted")
				if err == nil {
					err = finishErr
				}
			}
		} else {
			g.usage.finish(up, status, retryAfter, result.Usage)
		}
	}()
	resp, err := g.forward(ctx, up, body, stream)
	if err != nil {
		result.Retryable = true
		return result, err
	}
	defer resp.Body.Close()
	status, retryAfter = resp.StatusCode, resp.Header.Get("Retry-After")
	result.RequestID = resp.Header.Get("X-Request-Id")
	if result.RequestID == "" {
		result.RequestID = resp.Header.Get("Request-Id")
	}
	if resp.StatusCode == 429 || resp.StatusCode >= 500 {
		result.Retryable = true
		return result, errors.New("retryable upstream failure")
	}
	if !stream || resp.StatusCode != 200 {
		raw, e := io.ReadAll(io.LimitReader(resp.Body, (64<<20)+1))
		if e != nil || len(raw) > 64<<20 {
			result.Retryable = true
			if e == nil {
				e = errors.New("upstream response too large")
			}
			return result, e
		}
		var parsed struct {
			Model string        `json:"model"`
			ID    string        `json:"id"`
			Usage *domain.Usage `json:"usage"`
		}
		if json.Unmarshal(raw, &parsed) == nil {
			result.Usage = parsed.Usage
			result.Model = parsed.Model
			if result.RequestID == "" {
				result.RequestID = parsed.ID
			}
		}
		result.Complete = resp.StatusCode >= 200 && resp.StatusCode < 300
		w.Header().Set("Content-Type", resp.Header.Get("Content-Type"))
		w.WriteHeader(resp.StatusCode)
		result.Started = true
		_, err = w.Write(raw)
		return result, err
	}
	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 1<<20)
	flusher, _ := w.(http.Flusher)
	done := false
	for scanner.Scan() {
		line := scanner.Bytes()
		if data, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			data = bytes.TrimSpace(data)
			if bytes.Equal(data, []byte("[DONE]")) {
				done = true
			} else {
				var parsed struct {
					Model string        `json:"model"`
					ID    string        `json:"id"`
					Usage *domain.Usage `json:"usage"`
				}
				if json.Unmarshal(data, &parsed) == nil {
					if parsed.Usage != nil {
						result.Usage = parsed.Usage
					}
					if parsed.Model != "" {
						result.Model = parsed.Model
					}
					if result.RequestID == "" {
						result.RequestID = parsed.ID
					}
				}
			}
		}
		if !result.Started {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(200)
			result.Started = true
		}
		if _, err = w.Write(append(append([]byte{}, line...), '\n')); err != nil {
			return result, err
		}
		if flusher != nil {
			flusher.Flush()
		}
	}
	err = scanner.Err()
	result.Complete = done && err == nil
	if !result.Started {
		result.Retryable = true
		if err == nil {
			err = errors.New("empty upstream stream")
		}
	}
	return result, err
}
