package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

type memoryBatchTransport func(*http.Request) (*http.Response, error)

func (f memoryBatchTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestMemorySpaceBatchAdapterBindsScopeAndFailsClosed(t *testing.T) {
	t.Setenv("LUMO_TLS_CERT_FILE", "")
	t.Setenv("LUMO_TLS_KEY_FILE", "")
	t.Setenv("LUMO_TLS_CA_FILE", "")
	old := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = old })
	ref := memorySpaceRef{SpaceID: "s1", Incarnation: "11111111-1111-1111-1111-111111111111"}
	c := caller{realm: "r1", userID: "alice"}
	base := `{"realm":"r1","project_id":"p1","user_id":"alice","spaces":[{"space_id":"s1","incarnation":"11111111-1111-1111-1111-111111111111","permissions":["read"]}]}`
	for _, tc := range []struct {
		name, body    string
		status        int
		allowed, fail bool
	}{
		{"allowed", base, 200, true, false},
		{"missing-decision", `{"realm":"r1","project_id":"p1","user_id":"alice","spaces":[]}`, 200, false, false},
		{"revoked", strings.Replace(base, `["read"]`, `[]`, 1), 200, false, false},
		{"realm", strings.Replace(base, `"r1"`, `"r2"`, 1), 200, false, true},
		{"project", strings.Replace(base, `"p1"`, `"p2"`, 1), 200, false, true},
		{"user", strings.Replace(base, `"alice"`, `"bob"`, 1), 200, false, true},
		{"generation", strings.Replace(base, `11111111-1111-1111-1111-111111111111`, `22222222-2222-2222-2222-222222222222`, 1), 200, false, true},
		{"other-space", strings.Replace(base, `"s1"`, `"s2"`, 1), 200, false, true},
		{"duplicate-permission", strings.Replace(base, `["read"]`, `["read","read"]`, 1), 200, false, true},
		{"extra-field", strings.Replace(base, `"project_id":"p1"`, `"project_id":"p1","unexpected":true`, 1), 200, false, true},
		{"trailing-json", base + `{}`, 200, false, true},
		{"duplicate-decision", strings.Replace(base, `"permissions":["read"]}`, `"permissions":["read"]},{"space_id":"s1","incarnation":"11111111-1111-1111-1111-111111111111","permissions":["read"]}`, 1), 200, false, true},
		{"unknown-permission", strings.Replace(base, `["read"]`, `["read","admin"]`, 1), 200, false, true},
		{"null-permissions", strings.Replace(base, `["read"]`, `null`, 1), 200, false, true},
		{"null-batch", `{"realm":"r1","project_id":"p1","user_id":"alice","spaces":null}`, 200, false, true},
		{"invalid-json", `{`, 200, false, true},
		{"oversized", strings.Repeat("x", (128<<10)+1), 200, false, true},
		{"redirect", base, 302, false, true},
		{"failure", base, 503, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			http.DefaultTransport = memoryBatchTransport(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.Method != "POST" || r.URL.String() != "http://collaborator.test/v1/runtime/spaces/permissions" || r.Header.Get("Authorization") != "Bearer token" || r.Header.Get("X-Lumo-Realm") != "r1" || r.Header.Get("X-Lumo-User") != "alice" || r.Header.Get("Cookie") != "" {
					t.Fatal("untrusted batch request")
				}
				var body struct {
					ProjectID string           `json:"project_id"`
					Spaces    []memorySpaceRef `json:"spaces"`
				}
				if json.NewDecoder(r.Body).Decode(&body) != nil || body.ProjectID != "p1" || len(body.Spaces) != 1 || body.Spaces[0] != ref {
					t.Fatal("unbound request")
				}
				return &http.Response{StatusCode: tc.status, Header: http.Header{"Location": []string{"http://elsewhere.test/"}}, Body: io.NopCloser(strings.NewReader(tc.body)), Request: r}, nil
			})
			s, err := New(nil, Config{CollaboratorURL: "http://collaborator.test", ControlPlaneToken: "token"}, nil)
			if err != nil {
				t.Fatal(err)
			}
			out, err := s.currentMemorySpaceReads(context.Background(), c, "p1", []memorySpaceRef{ref, ref})
			if (err != nil) != tc.fail || tc.fail && !errors.Is(err, errSpaceAuthorizationUnavailable) || out[ref] != tc.allowed || calls != 1 {
				t.Fatalf("allowed=%v error=%v calls=%d", out[ref], err, calls)
			}
		})
	}
}

func TestMemorySpaceBatchAdapterRejectsInvalidScopeAndReferences(t *testing.T) {
	old := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = old })
	http.DefaultTransport = memoryBatchTransport(func(*http.Request) (*http.Response, error) {
		t.Fatal("invalid or empty references must not contact authority")
		return nil, nil
	})
	s, err := New(nil, Config{CollaboratorURL: "http://collaborator.test", ControlPlaneToken: "token"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	ref := memorySpaceRef{SpaceID: "s1", Incarnation: "11111111-1111-1111-1111-111111111111"}
	c := caller{realm: "r1", userID: "alice"}
	if out, err := s.currentMemorySpaceReads(context.Background(), c, "p1", nil); err != nil || out == nil || len(out) != 0 {
		t.Fatalf("empty batch: %v %v", out, err)
	}
	tooMany := []memorySpaceRef{}
	for i := 0; i < 201; i++ {
		tooMany = append(tooMany, memorySpaceRef{SpaceID: fmt.Sprintf("s%d", i), Incarnation: ref.Incarnation})
	}
	for _, refs := range [][]memorySpaceRef{
		{{SpaceID: "", Incarnation: ref.Incarnation}},
		{{SpaceID: strings.Repeat("s", 257), Incarnation: ref.Incarnation}},
		{{SpaceID: "s1", Incarnation: "invalid"}},
		{ref, {SpaceID: "s1", Incarnation: "22222222-2222-2222-2222-222222222222"}},
		tooMany,
	} {
		if out, err := s.currentMemorySpaceReads(context.Background(), c, "p1", refs); !errors.Is(err, errSpaceAuthorizationUnavailable) || len(out) != 0 {
			t.Fatalf("invalid batch: %v %v", out, err)
		}
	}
	for _, scope := range []struct {
		c       caller
		project string
	}{
		{caller{realm: "", userID: "alice"}, "p1"},
		{caller{realm: "r1", userID: ""}, "p1"},
		{c, ""}, {c, strings.Repeat("p", 257)},
	} {
		if _, err := s.currentMemorySpaceReads(context.Background(), scope.c, scope.project, []memorySpaceRef{ref}); !errors.Is(err, errSpaceAuthorizationUnavailable) {
			t.Fatalf("invalid scope: %v", err)
		}
	}
	for _, cfg := range []Config{{}, {CollaboratorURL: "http://collaborator.test"}} {
		s.cfg = cfg
		if _, err := s.currentMemorySpaceReads(context.Background(), c, "p1", []memorySpaceRef{ref}); !errors.Is(err, errSpaceAuthorizationUnavailable) {
			t.Fatalf("missing trusted authority: %v", err)
		}
	}
}
