package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/lumo-harness/platform/flows/internal/domain"
	"github.com/lumo-harness/platform/observability"
)

var repositoryName = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
var commitSHA = regexp.MustCompile(`^[a-f0-9]{40}$`)

// The reviewed connector is an authorized read adapter that returns normalized
// CI diagnostics. Its credentials, destinations and redirects remain governed
// by connector-gateway. Event payloads cannot select any of those authorities.
func (config RuntimeConfig) loadCIContext(ctx context.Context, identity observability.Identity, node domain.FlowNode, event map[string]any) (map[string]any, error) {
	fail := func(reason string) (map[string]any, error) {
		return nil, fmt.Errorf("CI context unavailable: %s; repair was not dispatched", reason)
	}
	reviewed, ok := node.Config["ciContext"].(map[string]any)
	if !ok {
		return fail("invalid reviewed connector configuration")
	}
	connector, _ := reviewed["connectorId"].(string)
	operation, _ := reviewed["operation"].(string)
	repository, _ := reviewed["repository"].(string)
	revision, _ := reviewed["connectorVersion"].(float64)
	// Config built in Go may represent the version as int; JSON definitions use float64.
	if number, ok := reviewed["connectorVersion"].(int); ok {
		revision = float64(number)
	}
	metadata, _ := event["ci"].(map[string]any)
	head, _ := metadata["head_sha"].(string)
	run, _ := event["run_id"].(string)
	if !automationID.MatchString(connector) || !automationID.MatchString(operation) || !repositoryName.MatchString(repository) || revision < 1 || revision > 2147483647 || revision != float64(int(revision)) || metadata["repository"] != repository || metadata["run_id"] != run || !commitSHA.MatchString(head) {
		return fail("repository, run, commit or connector identity mismatch")
	}
	base, err := url.Parse(config.ConnectorURL)
	if err != nil || base.Host == "" || (base.Scheme != "http" && base.Scheme != "https") || base.User != nil || base.RawQuery != "" || base.Fragment != "" || config.ControlToken == "" {
		return fail("connector gateway is not configured")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	client := http.Client{Timeout: 30 * time.Second}
	if config.Client != nil {
		client = *config.Client
		client.Timeout = 30 * time.Second
	}
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	config.Client = &client
	var catalog struct {
		Connectors []struct {
			ID         string `json:"id"`
			Version    int    `json:"version"`
			Enabled    bool   `json:"enabled"`
			Operations []struct {
				Name         string   `json:"name"`
				Method       string   `json:"method"`
				Write        bool     `json:"write"`
				AllowedQuery []string `json:"allowedQuery"`
			} `json:"operations"`
		} `json:"connectors"`
	}
	if err := config.connectorRead(ctx, identity, "/connectors", &catalog); err != nil {
		return fail("authorized connector catalog could not be read")
	}
	allowed := false
	for _, item := range catalog.Connectors {
		if item.ID != connector || item.Version != int(revision) || !item.Enabled {
			continue
		}
		for _, op := range item.Operations {
			if op.Name == operation && !op.Write && op.Method == "GET" {
				allowed = true
			}
		}
	}
	if !allowed {
		return fail("configured operation is not the registered read at its reviewed version")
	}
	input := map[string]any{"operation": operation, "expectedConnectorVersion": int(revision), "pathParams": map[string]string{"owner": strings.Split(repository, "/")[0], "repo": strings.Split(repository, "/")[1], "run_id": strings.TrimPrefix(run, "workflow:")}, "query": map[string]string{"head_sha": head}}
	payload, _ := json.Marshal(input)
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(config.ConnectorURL, "/")+"/connectors/"+url.PathEscape(connector)+"/invoke", bytes.NewReader(payload))
	if err != nil {
		return fail("invalid request")
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+config.ControlToken)
	request.Header.Set("X-Lumo-Realm", identity.Realm)
	request.Header.Set("X-Lumo-User", identity.UserID)
	request.Header.Set("X-Lumo-Project", identity.ProjectID)
	request.Header.Set("X-Lumo-Roles", strings.Join(identity.Roles, ","))
	request.Header.Set("X-Lumo-Component", "flows")
	response, err := client.Do(request)
	if err != nil {
		return fail("connector request failed")
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, (1<<20)+1))
	if err != nil || len(raw) > 1<<20 || response.StatusCode != 200 {
		return fail("connector response failed or exceeded bounds")
	}
	var result struct {
		Status   int            `json:"status"`
		Body     map[string]any `json:"body"`
		Contract struct {
			Connector string `json:"connectorId"`
			Operation string `json:"operation"`
			Version   int    `json:"connectorVersion"`
			Effect    string `json:"effect"`
		} `json:"operationContract"`
	}
	if json.Unmarshal(raw, &result) != nil || result.Status != 200 || result.Contract.Connector != connector || result.Contract.Operation != operation || result.Contract.Version != int(revision) || result.Contract.Effect != "read" {
		return fail("gateway did not confirm the reviewed read")
	}
	evidence := result.Body
	if evidence["repository"] != repository || evidence["run_id"] != run || evidence["head_sha"] != head || evidence["current_head_sha"] != head {
		return fail("CI is stale or belongs to another repository/run/commit")
	}
	jobs, ok := evidence["jobs"].([]any)
	if !ok || len(jobs) == 0 || len(jobs) > 100 {
		return fail("missing or oversized job diagnostics")
	}
	budget := 24_000
	selected := []map[string]any{}
	for _, rawJob := range jobs {
		job, ok := rawJob.(map[string]any)
		if !ok {
			return fail("invalid job")
		}
		conclusion, _ := job["conclusion"].(string)
		if conclusion != "failure" && conclusion != "timed_out" {
			continue
		}
		id, _ := job["id"].(string)
		name, _ := job["name"].(string)
		log, _ := job["logs"].(string)
		steps, ok := job["steps"].([]any)
		if !automationID.MatchString(id) || name == "" || len(name) > 500 || !ok || len(steps) > 100 || log == "" {
			return fail("failed job lacks identity, steps or logs")
		}
		failedSteps := []map[string]any{}
		for _, rawStep := range steps {
			step, ok := rawStep.(map[string]any)
			if !ok {
				return fail("invalid step")
			}
			state, _ := step["conclusion"].(string)
			if state != "failure" && state != "timed_out" {
				continue
			}
			label, _ := step["name"].(string)
			number, _ := step["number"].(float64)
			if label == "" || len(label) > 500 || number < 1 || number > 10000 || number != float64(int(number)) {
				return fail("invalid failed step")
			}
			failedSteps = append(failedSteps, map[string]any{"name": label, "number": number, "conclusion": state})
		}
		if len(failedSteps) == 0 {
			return fail("failed job lacks failed step evidence")
		}
		runes := []rune(log)
		truncated := false
		if len(runes) > budget {
			runes = runes[len(runes)-budget:]
			truncated = true
		}
		budget -= len(runes)
		selected = append(selected, map[string]any{"id": id, "name": name, "conclusion": conclusion, "steps": failedSteps, "logs": string(runes), "logs_truncated": truncated})
		if budget == 0 {
			break
		}
	}
	if len(selected) == 0 {
		return fail("no failing jobs")
	}
	return map[string]any{"repository": repository, "run_id": run, "head_sha": head, "current_head_sha": head, "pull_requests": evidence["pull_requests"], "jobs": selected, "connector_id": connector, "connector_version": int(revision)}, nil
}
