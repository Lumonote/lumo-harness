package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/flows/internal/store"
	"github.com/lumo-harness/platform/observability"
)

func TestFlowAnswerWaitsOnlyForPreDispatchReceipt(t *testing.T) {
	for _, tc := range []struct {
		name                                      string
		mode                                      string
		expires, revoked, manual, cancelled, once bool
	}{
		{"wake", "auto", false, false, false, false, false},
		{"revoked", "auto", false, true, false, false, false},
		{"shadow", "shadow", false, false, false, false, false},
		{"manual", "auto", false, false, true, false, false},
		{"cancelled", "auto", false, false, false, true, false},
		{"expires", "auto", true, false, false, false, false},
		{"provider_429", "auto", false, false, false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			policy, err := observability.NewCapacityPolicy(tc.mode, strings.Repeat("s", 32), "token")
			if err != nil {
				t.Fatal(err)
			}
			var calls, checks atomic.Int32
			var operation atomic.Value
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			ctx = WithWakeTrace(WithExecutionKey(WithIdentity(ctx, testIdentity()), "frozen-run"), domain.WakeTrace(10))
			if !tc.manual {
				ctx = context.WithValue(ctx, answerAuthorityKey{}, answerAuthority(func(context.Context) error {
					if checks.Add(1) > 1 && tc.revoked {
						return store.ErrManagementForbidden
					}
					return nil
				}))
			}
			remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count := calls.Add(1)
				payload, _ := io.ReadAll(r.Body)
				var args map[string]any
				if json.Unmarshal(payload, &args) != nil || args["waitForCapacity"] != nil {
					t.Errorf("internal setting forwarded to provider %s", payload)
				}
				if tc.manual {
					if r.URL.Path != "/v1/chat/completions" || r.Header.Get("X-Lumo-Flow-Claim") != "" {
						t.Error("manual answer entered queue")
					}
					fmt.Fprint(w, `{"ok":true}`)
					return
				}
				claim, err := policy.VerifyFlowAnswer(r, payload)
				path := observability.FlowAnswerPath
				if count > 1 {
					path = observability.FlowAnswerResumePath
					if claim.Receipt != strings.Repeat("a", 32) {
						t.Error("missing original gateway receipt")
					}
				}
				if err != nil || r.URL.Path != path || args["model"] != "m" || args["tools"] != nil || claim.Identity.UserID != "u1" {
					t.Errorf("invalid scheduled answer: %v %s", err, payload)
				}
				if tc.once {
					w.WriteHeader(429)
					return
				}
				if count == 1 {
					operation.Store(claim.Operation)
					delay := "1"
					if tc.expires {
						delay = "45"
					}
					w.Header().Set("Retry-After", delay)
					w.Header().Set(observability.CapacityReceiptHeader, strings.Repeat("a", 32))
					w.Header().Set("X-Lumo-Capacity", "not-dispatched")
					w.WriteHeader(425)
					fmt.Fprint(w, `{"error":"capacity_wait"}`)
					if tc.cancelled {
						time.AfterFunc(100*time.Millisecond, cancel)
					}
					return
				}
				if operation.Load() != claim.Operation {
					t.Error("wakeup operation changed")
				}
				fmt.Fprint(w, `{"ok":true}`)
			}))
			defer remote.Close()
			e := New(RuntimeConfig{LLMURL: remote.URL, Capacity: policy, ControlToken: "token"})
			def := node("llm.answer", map[string]any{"model": "m", "instruction": "summarize", "waitForCapacity": true})
			input := map[string]any{"tools": []string{"send"}, "model": "bad", "waitForCapacity": true}
			_, err = e.Run(ctx, def, input)
			switch tc.name {
			case "wake":
				if err != nil || calls.Load() != 2 || checks.Load() != 2 {
					t.Fatal(err, calls.Load(), checks.Load())
				}
			case "manual":
				if err != nil || calls.Load() != 1 || checks.Load() != 0 {
					t.Fatal(err, calls.Load(), checks.Load())
				}
			case "revoked":
				if !errors.Is(err, store.ErrManagementForbidden) || checks.Load() != 2 || calls.Load() != 1 {
					t.Fatal(err, calls.Load(), checks.Load())
				}
			default:
				if err == nil || calls.Load() != 1 || checks.Load() != 1 {
					t.Fatal(err, calls.Load(), checks.Load())
				}
			}
		})
	}
}

func TestFlowAnswerNoAutomaticRecoveryForUntrustedInputs(t *testing.T) {
	policy, _ := observability.NewCapacityPolicy("auto", strings.Repeat("s", 32), "token")
	cfg := RuntimeConfig{Capacity: policy}
	job := domain.FlowNode{ID: "q", Operator: "llm.answer", Config: map[string]any{"model": "model", "waitForCapacity": true}}
	ctx := WithExecutionKey(context.Background(), "key")
	ctx = context.WithValue(ctx, answerAuthorityKey{}, answerAuthority(func(context.Context) error { return nil }))
	if cfg.answerCapacityEligible(ctx, job) {
		t.Fatal("missing trigger accepted")
	}
	ctx = WithWakeTrace(ctx, "flow-trigger-1")
	if !cfg.answerCapacityEligible(ctx, job) {
		t.Fatal("valid trigger refused")
	}
	job.Config["tools"] = []string{"send"}
	if _, err := answerCapacityArgs(job, "input"); err == nil {
		t.Fatal("writing config accepted")
	}
	job.Operator = "llm.chat"
	if cfg.answerCapacityEligible(ctx, job) {
		t.Fatal("personal chat accepted")
	}
	job.Operator = "llm.answer"
	delete(job.Config, "waitForCapacity")
	if cfg.answerCapacityEligible(ctx, job) {
		t.Fatal("missing opt-in accepted")
	}
}
