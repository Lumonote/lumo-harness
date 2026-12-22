package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
	"github.com/lumo-harness/platform/governance/internal/store"
)

const candidateOperation = "get_ci_checks"
const candidateAdapter = "github-ci-checks"

var checkUnavailable = errors.New("candidate checks unavailable")

// Only a deployment-approved read may receive a lookup. In particular, do
// not POST to a mismatched operation and discover that it wrote afterwards.
func (s *Server) candidateReader(c caller) store.CandidateReader {
	return func(ctx context.Context, t domain.CandidateTarget) (domain.CandidateObservation, error) {
		var empty domain.CandidateObservation
		base, err := url.Parse(s.cfg.ConnectorGatewayURL)
		if err != nil || (base.Scheme != "http" && base.Scheme != "https") || base.Host == "" || base.User != nil ||
			base.RawQuery != "" || base.Fragment != "" || s.cfg.ControlPlaneToken == "" || c.realm != t.Realm || c.userID == "" || !t.Valid() {
			return empty, checkUnavailable
		}
		ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		read := func(method, path string, payload []byte, out any) error {
			req, e := http.NewRequestWithContext(ctx, method, strings.TrimRight(base.String(), "/")+path, bytes.NewReader(payload))
			if e != nil {
				return checkUnavailable
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+s.cfg.ControlPlaneToken)
			req.Header.Set("X-Lumo-Realm", c.realm)
			req.Header.Set("X-Lumo-User", c.userID)
			req.Header.Set("X-Lumo-Project", t.Project)
			req.Header.Set("X-Lumo-Roles", strings.Join(c.roleNames(), ","))
			req.Header.Set("X-Lumo-Component", "governance")
			resp, e := client.Do(req)
			if e != nil {
				return checkUnavailable
			}
			defer resp.Body.Close()
			if resp.StatusCode == 401 || resp.StatusCode == 403 {
				return store.ErrForbidden
			}
			raw, e := io.ReadAll(io.LimitReader(resp.Body, (1<<20)+1))
			if e != nil || resp.StatusCode != 200 || len(raw) > 1<<20 || json.Unmarshal(raw, out) != nil {
				return checkUnavailable
			}
			return nil
		}
		var catalog struct {
			Connectors []struct {
				ID         string
				Enabled    bool
				Version    int
				Operations []struct {
					Name, Method, Adapter string
					Write                 *bool
				}
			}
		}
		if err = read("GET", "/connectors", nil, &catalog); err != nil {
			return empty, err
		}
		allowed := false
		for _, item := range catalog.Connectors {
			if item.ID != t.Connector || !item.Enabled || item.Version != t.ConnectorVersion {
				continue
			}
			for _, op := range item.Operations {
				if op.Name == candidateOperation && op.Adapter == candidateAdapter && op.Method == "GET" && op.Write != nil && !*op.Write {
					allowed = true
				}
			}
		}
		if !allowed {
			return empty, checkUnavailable
		}
		owner, repo, _ := strings.Cut(t.Repository, "/")
		query := map[string]string{"workflow_id": t.Workflow}
		if t.Kind == "merge_group" {
			query["candidate_kind"] = t.Kind
		}
		input, _ := json.Marshal(map[string]any{
			"operation": candidateOperation, "expectedAdapter": candidateAdapter, "expectedConnectorVersion": t.ConnectorVersion,
			"pathParams": map[string]string{"owner": owner, "repo": repo, "pull_number": t.Pull},
			"query":      query,
		})
		var result struct {
			Status            int
			Body              domain.CandidateObservation
			OperationContract struct {
				ConnectorID, Operation, Adapter, Effect string
				ConnectorVersion                        int
			}
		}
		if err = read("POST", "/connectors/"+url.PathEscape(t.Connector)+"/invoke", input, &result); err != nil {
			return empty, err
		}
		op := result.OperationContract
		if result.Status != 200 || op.ConnectorID != t.Connector || op.ConnectorVersion != t.ConnectorVersion ||
			op.Operation != candidateOperation || op.Adapter != candidateAdapter || op.Effect != "read" {
			return empty, checkUnavailable
		}
		return result.Body, nil
	}
}

// Only an explicit single-plan read does external work. Inventory reads do
// not fan out. A later request always starts from unverified, never cached CI.
func (s *Server) checkedPlanDelivery(ctx context.Context, c caller, p *domain.ProjectPlan) ([]store.PlanDelivery, error) {
	items, err := s.store.ReadPlanDelivery(ctx, p, c.userID, isRealmAdmin(c))
	if err != nil {
		return nil, err
	}
	type pending struct {
		index  int
		target domain.CandidateTarget
		proof  store.CandidateProof
	}
	var lookups []pending
	for i, item := range items {
		if item.Publication != "draft" || item.Verification == nil || item.Verification.Policy == "" {
			continue
		}
		t, err := s.store.Candidate(ctx, c.realm, item.Task)
		if err != nil {
			return nil, err
		}
		if t == nil || t.Project != p.Project || t.Run != item.Run || t.Attempt != item.Attempt ||
			t.Manifest != item.Manifest || t.Revision != item.Verification.Policy {
			return nil, store.ErrConflict
		}
		lookups = append(lookups, pending{index: i, target: *t})
	}
	if len(lookups) == 0 {
		return items, nil
	}
	budget, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	slots := make(chan struct{}, 3)
	reader := s.candidateReader(c)
	for i := range lookups {
		wg.Add(1)
		slots <- struct{}{}
		go func(q *pending) {
			defer wg.Done()
			defer func() { <-slots }()
			q.proof = store.ReadCandidateProof(budget, q.target, reader)
		}(&lookups[i])
	}
	wg.Wait()
	// Re-read authorization and all versioned inputs after remote I/O.
	after, err := s.store.ReadPlanDelivery(ctx, p, c.userID, isRealmAdmin(c))
	if err != nil {
		return nil, err
	}
	if !reflect.DeepEqual(items, after) {
		return nil, store.ErrConflict
	}
	allowed, err := s.taskPageAccess(ctx, c)
	if err != nil {
		return nil, err
	}
	for _, item := range after {
		ok, err := allowed(p.Project, item.Task)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, store.ErrForbidden
		}
	}
	visible := make(map[string]*store.CandidateProof, len(lookups))
	for i := range lookups {
		visible[lookups[i].target.Task] = &lookups[i].proof
	}
	for i := range lookups {
		q := &lookups[i]
		if err = s.store.BindCandidatePeers(ctx, &q.proof, c.userID, visible); err != nil {
			return nil, err
		}
		if err = s.store.RecordCandidateObservation(ctx, c.userID, q.target, &q.proof.Result); err != nil {
			return nil, err
		}
		after[q.index].Verification = &q.proof.Result
	}
	return after, nil
}

// Cross-repository acceptance requires the caller to have access to each
// peer independently. Do not inherit the anchor's OPA decision for a peer.
func (s *Server) candidateApprovalReader(c caller, primary string) store.CandidateReader {
	reader := s.candidateReader(c)
	return func(ctx context.Context, t domain.CandidateTarget) (domain.CandidateObservation, error) {
		if t.Task == primary {
			return reader(ctx, t)
		}
		authorized := func() bool {
			allowed, err := s.taskPageAccess(ctx, c)
			if err != nil {
				return false
			}
			ok, err := allowed(t.Project, t.Task)
			return err == nil && ok
		}
		if !authorized() {
			return domain.CandidateObservation{}, store.ErrForbidden
		}
		o, err := reader(ctx, t)
		if err == nil && !authorized() {
			return domain.CandidateObservation{}, store.ErrForbidden
		}
		return o, err
	}
}
