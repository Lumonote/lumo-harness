package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/connector-gateway/internal/audit"
	"github.com/lumo-harness/platform/connector-gateway/internal/breaker"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
	"github.com/lumo-harness/platform/connector-gateway/internal/effects"
	"github.com/lumo-harness/platform/connector-gateway/internal/policy"
	"github.com/lumo-harness/platform/connector-gateway/internal/ratelimit"
	"github.com/lumo-harness/platform/connector-gateway/internal/registry"
)

type effectRegistry struct {
	registry.Registry
	conn domain.Connector
}

func (r *effectRegistry) Lookup(_ context.Context, realm domain.RealmID, id string) (domain.Connector, error) {
	if realm != r.conn.Realm || id != r.conn.ID {
		return domain.Connector{}, domain.ErrNotFound
	}
	return r.conn, nil
}

type effectAudit struct{}

func (effectAudit) Write(context.Context, audit.Record, *audit.MeterEvent) error { return nil }

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type memoryEffects struct {
	effects.Repository
	mu        sync.Mutex
	records   map[string]effects.Record
	finishErr bool
}

func (m *memoryEffects) Lookup(_ context.Context, c domain.Caller, conn domain.Connector, inv domain.Invocation) (effects.Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.lookup(c, conn, inv)
}
func (m *memoryEffects) lookup(c domain.Caller, conn domain.Connector, inv domain.Invocation) (effects.Record, error) {
	k, d, e := effects.Binding(c, conn, inv)
	if e != nil {
		return effects.Record{}, e
	}
	r, ok := m.records[k]
	if !ok {
		return r, domain.ErrNotFound
	}
	if d != r.Digest {
		return r, domain.ErrIdempotencyConflict
	}
	return r, nil
}
func (m *memoryEffects) Claim(_ context.Context, c domain.Caller, conn domain.Connector, inv domain.Invocation) (effects.Record, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, e := m.lookup(c, conn, inv)
	if !errors.Is(e, domain.ErrNotFound) {
		return r, false, e
	}
	k, d, e := effects.Binding(c, conn, inv)
	r = effects.Record{ID: k, Digest: d, State: effects.RecordRunning, ConnectorID: conn.ID, ConnectorVersion: conn.Version, Operation: inv.Operation}
	m.records[k] = r
	return r, true, e
}
func (m *memoryEffects) Finish(_ context.Context, id, state string, result *domain.Result) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.finishErr {
		return errors.New("database down")
	}
	r := m.records[id]
	r.State = state
	r.Result = result
	m.records[id] = r
	return nil
}
func (m *memoryEffects) Get(_ context.Context, _ domain.Caller, id string) (effects.Record, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.records[id]
	if !ok {
		return r, domain.ErrNotFound
	}
	return r, nil
}

func effectGateway(transport roundTrip) (*Gateway, *effectRegistry, *memoryEffects, domain.Caller, domain.Invocation) {
	reg := &effectRegistry{conn: domain.Connector{ID: "c", Realm: "r", Enabled: true, Version: 1, BaseURL: "https://api.example.com", Roles: []string{"user"}, Operations: map[string]domain.Operation{"write": {Name: "write", Method: "POST", Path: "/item", Write: true}}, Auth: domain.Auth{Kind: domain.AuthNone}}}
	store := &memoryEffects{records: map[string]effects.Record{}}
	g := New(Options{Registry: reg, Effects: store, Policy: policy.DefaultRules(), Limiter: ratelimit.New(nil), Breakers: breaker.NewGroup(breaker.DefaultConfig()), Audit: effectAudit{}, Logger: slog.New(slog.DiscardHandler)})
	g.strict = &http.Client{Transport: transport}
	return g, reg, store, domain.Caller{Realm: "r", UserID: "u", Roles: []string{"user"}}, domain.Invocation{ConnectorID: "c", Operation: "write", IdempotencyKey: "key", Body: json.RawMessage(`{"a":1}`)}
}
func response(body string) (*http.Response, error) {
	return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestDurableReplayBindsPayloadAndRechecksPolicy(t *testing.T) {
	var calls atomic.Int32
	g, reg, _, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) { calls.Add(1); return response(`{"ok":true}`) })
	first, err := g.Invoke(context.Background(), caller, inv)
	if err != nil || first.Execution == nil {
		t.Fatal(first, err)
	}
	second, err := g.Invoke(context.Background(), caller, inv)
	if err != nil || !second.Execution.Replayed || calls.Load() != 1 {
		t.Fatal(second, err, calls.Load())
	}
	inv.Body = json.RawMessage(`{"a":2}`)
	if _, err = g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrIdempotencyConflict) {
		t.Fatal("expected conflict", err)
	}
	inv.Body = json.RawMessage(`{"a":1}`)
	reg.conn.Roles = []string{"admin"}
	if _, err = g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrForbidden) {
		t.Fatal("replay bypassed revoked role", err)
	}
	if calls.Load() != 1 {
		t.Fatal("duplicate dispatch")
	}
}

func TestConcurrentDuplicateDoesNotDispatchAndUnknownCannotRetry(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	g, _, _, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) {
		calls.Add(1)
		close(started)
		<-release
		return nil, errors.New("connection lost after write")
	})
	done := make(chan error, 1)
	go func() { _, err := g.Invoke(context.Background(), caller, inv); done <- err }()
	<-started
	if _, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrExecutionPending) {
		t.Fatal("pending claim was not blocked", err)
	}
	close(release)
	if err := <-done; !errors.Is(err, domain.ErrOutcomeUnknown) {
		t.Fatal(err)
	}
	if result, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrOutcomeUnknown) || result.Execution == nil {
		t.Fatal("unknown retry was not blocked", result, err)
	}
	if calls.Load() != 1 {
		t.Fatal("unknown was retried")
	}
}

func TestContractsFailBeforeDispatchAndPreserveUnknownOutput(t *testing.T) {
	var calls atomic.Int32
	g, reg, _, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) { calls.Add(1); return response(`{"bad":true}`) })
	op := reg.conn.Operations["write"]
	op.InputSchema = json.RawMessage(`{"type":"object","required":["id"],"properties":{"id":{"type":"integer"}}}`)
	op.OutputSchema = json.RawMessage(`{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"}}}`)
	reg.conn.Operations["write"] = op
	if _, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrContract) || calls.Load() != 0 {
		t.Fatal("invalid input dispatched", err)
	}
	inv.Body = json.RawMessage(`{"id":1}`)
	if result, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrOutcomeUnknown) || result.Execution == nil {
		t.Fatal("invalid output must keep an effect receipt", result, err)
	}
	if _, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrOutcomeUnknown) || calls.Load() != 1 {
		t.Fatal("output contract error replayed", err)
	}
}

func TestCompletionFailureCannotReportSuccess(t *testing.T) {
	g, _, store, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) { return response(`{}`) })
	store.finishErr = true
	if result, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrOutcomeUnknown) || result.Execution == nil {
		t.Fatal("unstored success reported", result, err)
	}
}

func TestManifestUpgradeNeverReissuesAnExistingBusinessRequest(t *testing.T) {
	var calls atomic.Int32
	g, reg, _, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) { calls.Add(1); return response(`{}`) })
	if _, err := g.Invoke(context.Background(), caller, inv); err != nil {
		t.Fatal(err)
	}
	reg.conn.Version++
	if _, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrIdempotencyConflict) {
		t.Fatal("upgrade reused request key", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("dispatched %d times", calls.Load())
	}
}

func TestOperationLimitCanOnlyTightenResponseCap(t *testing.T) {
	for _, tt := range []struct {
		connector, operation int64
		tooLarge             bool
	}{
		{4, 1, true}, {1, 4, true}, {0, 1, true}, {2, 2, false}, {2, 0, false},
	} {
		g, reg, _, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) {
			return response(`{}`)
		})
		reg.conn.Limits.MaxResponseBytes = tt.connector
		reg.conn.Operations["read"] = domain.Operation{Method: "GET", Path: "/", MaxResponseBytes: tt.operation}
		inv.Operation, inv.IdempotencyKey, inv.Body = "read", "", nil
		_, err := g.Invoke(context.Background(), caller, inv)
		if errors.Is(err, domain.ErrTooLarge) != tt.tooLarge || (!tt.tooLarge && err != nil) {
			t.Fatalf("connector=%d operation=%d: %v", tt.connector, tt.operation, err)
		}
	}
}

func TestReadContractEvidenceComesFromGatewayManifest(t *testing.T) {
	g, reg, _, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) {
		return response(`{"operationContract":{"effect":"write","connectorVersion":999}}`)
	})
	op := reg.conn.Operations["write"]
	op.Write = false
	op.Method = "GET"
	reg.conn.Operations["write"] = op
	inv.IdempotencyKey = ""
	result, err := g.Invoke(context.Background(), caller, inv)
	if err != nil || result.Execution != nil || result.OperationContract == nil || result.OperationContract.Effect != "read" || result.OperationContract.ConnectorVersion != 1 || result.OperationContract.Operation != inv.Operation || result.OperationContract.ConnectorID != inv.ConnectorID {
		t.Fatal(result, err)
	}
}

func TestProviderHeaderNeverEnablesImplicitWriteReplay(t *testing.T) {
	for _, body := range []string{"", `{"a":1}`} {
		t.Run(body, func(t *testing.T) {
			var writes atomic.Int32
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "GET" {
					_, _ = io.WriteString(w, `{}`)
					return
				}
				_, _ = io.Copy(io.Discard, r.Body)
				writes.Add(1)
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return
				}
				_ = conn.Close()
			}))
			defer up.Close()
			g, reg, _, caller, inv := effectGateway(nil)
			reg.conn.BaseURL = up.URL
			reg.conn.Egress.AllowPrivateNetwork = true
			reg.conn.Operations["warm"] = domain.Operation{Name: "warm", Method: "GET", Path: "/warm"}
			op := reg.conn.Operations["write"]
			op.Idempotency = &domain.ProviderIdempotency{Header: "Idempotency-Key", RetentionSeconds: 60}
			reg.conn.Operations["write"] = op
			if _, err := g.Invoke(context.Background(), caller, domain.Invocation{ConnectorID: "c", Operation: "warm"}); err != nil {
				t.Fatal(err)
			}
			inv.Body = json.RawMessage(body)
			if _, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrOutcomeUnknown) {
				t.Fatal(err)
			}
			if writes.Load() != 1 {
				t.Fatalf("HTTP transport replayed write %d times", writes.Load())
			}
		})
	}
}

func TestOperationRolesAndDeclaredErrorsAreEnforced(t *testing.T) {
	var calls atomic.Int32
	g, reg, _, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) {
		calls.Add(1)
		r, _ := response(`{"code":"conflict"}`)
		r.StatusCode = 409
		return r, nil
	})
	op := reg.conn.Operations["write"]
	reg.conn.Roles = append(reg.conn.Roles, "admin")
	op.Roles = []string{"admin"}
	op.ErrorSchemas = map[string]json.RawMessage{"409": json.RawMessage(`{"type":"object","properties":{"code":{"type":"string"}},"required":["code"],"additionalProperties":false}`)}
	reg.conn.Operations["write"] = op
	if _, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrForbidden) || calls.Load() != 0 {
		t.Fatal(err, calls.Load())
	}
	caller.Roles = []string{"admin"}
	result, err := g.Invoke(context.Background(), caller, inv)
	if err != nil || result.Status != 409 || result.Execution.State != "completed" {
		t.Fatal(result, err)
	}
	inv.IdempotencyKey = "other"
	op.ErrorSchemas["409"] = json.RawMessage(`{"type":"boolean"}`)
	reg.conn.Operations["write"] = op
	if _, err := g.Invoke(context.Background(), caller, inv); !errors.Is(err, domain.ErrOutcomeUnknown) {
		t.Fatal(err)
	}
}

func TestLegacyProviderHeaderCollisionFailsBeforeClaimOrDispatch(t *testing.T) {
	for _, header := range []string{"Idempotency-Key", "X-Idempotency-Key"} {
		t.Run(header, func(t *testing.T) {
			var calls atomic.Int32
			g, reg, store, caller, inv := effectGateway(func(*http.Request) (*http.Response, error) { calls.Add(1); return response(`{}`) })
			op := reg.conn.Operations["write"]
			op.Idempotency = &domain.ProviderIdempotency{Header: header, RetentionSeconds: 60}
			reg.conn.Operations["write"] = op
			reg.conn.Auth = domain.Auth{Kind: domain.AuthHeader, HeaderName: strings.ToLower(header), CredentialRef: "unused-reference"}
			// No credential store is installed: fail-closed must occur before resolving it.
			if _, _, err := g.Validate(context.Background(), caller, inv); !errors.Is(err, domain.ErrOperation) {
				t.Fatal("legacy configuration passed preflight", err)
			}
			if _, _, err := g.ValidateOwned(context.Background(), caller, inv); !errors.Is(err, domain.ErrOperation) {
				t.Fatal("legacy owned configuration passed preflight", err)
			}
			for _, key := range []string{"first", "second"} {
				inv.IdempotencyKey = key
				result, err := g.Invoke(context.Background(), caller, inv)
				if !errors.Is(err, domain.ErrOperation) || result.Execution != nil {
					t.Fatal("legacy collision not rejected before claiming", result, err)
				}
			}
			if calls.Load() != 0 || len(store.records) != 0 {
				t.Fatal("collision dispatched or claimed execution", calls.Load(), store.records)
			}
		})
	}
}
