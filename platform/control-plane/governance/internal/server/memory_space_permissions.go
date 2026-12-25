package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/lumo-harness/platform/observability"
)

type memorySpaceRef struct {
	SpaceID     string `json:"space_id"`
	Incarnation string `json:"incarnation"`
}

var memorySpaceIncarnationPattern = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

// currentMemorySpaceReads asks the grant owner to evaluate the entire batch in
// one statement snapshot after all earlier permission RPCs have completed.
// The decision is bound to the caller, project and each Space generation; it
// does not grant a lease or a distributed snapshot with Governance's database.
func (s *Server) currentMemorySpaceReads(ctx context.Context, c caller, project string, refs []memorySpaceRef) (map[memorySpaceRef]bool, error) {
	allowed := map[memorySpaceRef]bool{}
	if strings.TrimSpace(c.realm) == "" || strings.TrimSpace(c.userID) == "" || strings.TrimSpace(project) == "" || len(c.realm) > 256 || len(c.userID) > 256 || len(project) > 256 {
		return nil, errSpaceAuthorizationUnavailable
	}
	unique := make([]memorySpaceRef, 0, len(refs))
	byID := map[string]memorySpaceRef{}
	for _, ref := range refs {
		if strings.TrimSpace(ref.SpaceID) == "" || len(ref.SpaceID) > 256 || !memorySpaceIncarnationPattern.MatchString(ref.Incarnation) {
			return nil, errSpaceAuthorizationUnavailable
		}
		if previous, exists := byID[ref.SpaceID]; exists {
			if previous != ref {
				return nil, errSpaceAuthorizationUnavailable
			}
			continue
		}
		byID[ref.SpaceID] = ref
		unique = append(unique, ref)
		if len(unique) > 200 {
			return nil, errSpaceAuthorizationUnavailable
		}
	}
	if len(unique) == 0 {
		return allowed, nil
	}
	if s.cfg.CollaboratorURL == "" || s.cfg.ControlPlaneToken == "" {
		return nil, errSpaceAuthorizationUnavailable
	}
	body, err := json.Marshal(struct {
		ProjectID string           `json:"project_id"`
		Spaces    []memorySpaceRef `json:"spaces"`
	}{ProjectID: project, Spaces: unique})
	if err != nil {
		return nil, errSpaceAuthorizationUnavailable
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(s.cfg.CollaboratorURL, "/")+"/v1/runtime/spaces/permissions", bytes.NewReader(body))
	if err != nil {
		return nil, errSpaceAuthorizationUnavailable
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+s.cfg.ControlPlaneToken)
	req.Header.Set("X-Lumo-Realm", c.realm)
	req.Header.Set("X-Lumo-User", c.userID)
	client := observability.ConfiguredHTTPClient(3 * time.Second)
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return nil, errSpaceAuthorizationUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, errSpaceAuthorizationUnavailable
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, (128<<10)+1))
	if err != nil || len(raw) > 128<<10 {
		return nil, errSpaceAuthorizationUnavailable
	}
	var facts struct {
		Realm     string `json:"realm"`
		ProjectID string `json:"project_id"`
		UserID    string `json:"user_id"`
		Spaces    []struct {
			memorySpaceRef
			Permissions []string `json:"permissions"`
		} `json:"spaces"`
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&facts) != nil || decoder.Decode(&struct{}{}) != io.EOF || facts.Realm != c.realm || facts.ProjectID != project || facts.UserID != c.userID || facts.Spaces == nil || len(facts.Spaces) > len(unique) {
		return nil, errSpaceAuthorizationUnavailable
	}
	seen := map[memorySpaceRef]bool{}
	for _, fact := range facts.Spaces {
		if expected, exists := byID[fact.SpaceID]; !exists || expected != fact.memorySpaceRef || seen[fact.memorySpaceRef] || fact.Permissions == nil {
			return nil, errSpaceAuthorizationUnavailable
		}
		seen[fact.memorySpaceRef] = true
		permissions := map[string]bool{}
		for _, permission := range fact.Permissions {
			if permissions[permission] {
				return nil, errSpaceAuthorizationUnavailable
			}
			switch permission {
			case "read", "edit", "comment", "publish":
				permissions[permission] = true
			default:
				return nil, errSpaceAuthorizationUnavailable
			}
		}
		allowed[fact.memorySpaceRef] = permissions["read"]
	}
	return allowed, nil
}
