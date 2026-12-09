package bot

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/flows/internal/store"
)

const providerSecret = "0123456789abcdef0123456789abcdef"

func externalHandler(t *testing.T, provider string, sink Sink) http.Handler {
	t.Helper()
	scope := "T123"
	if provider == "github" {
		scope = "owner/repo"
	}
	raw, _ := json.Marshal([]map[string]any{{"id": "alerts", "provider": provider, "external_scope": scope, "session_ref": "session-1", "realm": "r1", "event": "ci.failed", "success_event": map[bool]string{true: "ci.passed", false: ""}[provider == "github"], "require_subject": true, "secret_env": "KEY"}})
	channels, err := ParseConfig(raw, func(string) string { return providerSecret })
	if err != nil {
		t.Fatal(err)
	}
	return WithIngress(http.NotFoundHandler(), sink, channels, slog.Default())
}
func providerRequest(provider, body, signedBody string, stamp int64) *http.Request {
	req := httptest.NewRequest("POST", "/v1/bot/events/alerts", strings.NewReader(body))
	mac := hmac.New(sha256.New, []byte(providerSecret))
	if provider == "slack" {
		timestamp := strconv.FormatInt(stamp, 10)
		mac.Write([]byte("v0:" + timestamp + ":" + signedBody))
		req.Header.Set("X-Slack-Request-Timestamp", timestamp)
		req.Header.Set("X-Slack-Signature", "v0="+hex.EncodeToString(mac.Sum(nil)))
	} else {
		mac.Write([]byte(signedBody))
		req.Header.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	}
	return req
}

const slackEvent = `{"type":"event_callback","team_id":"T123","event_id":"Ev1","event":{"type":"app_mention","user":"U123","text":"help","roles":["admin"]},"realm":"attacker"}`
const githubEvent = `{"action":"completed","repository":{"full_name":"owner/repo"},"sender":{"id":123},"workflow_run":{"id":456,"conclusion":"failure","name":"CI","html_url":"https://example.invalid/run"},"session_ref":"attacker"}`

func TestExternalProviderAuthenticatesRawBodyScopeAndSubject(t *testing.T) {
	for _, provider := range []string{"slack", "github"} {
		t.Run(provider, func(t *testing.T) {
			base := slackEvent
			subject := "T123:U123"
			if provider == "github" {
				base = githubEvent
				subject = "github:123"
			}
			for _, mode := range []string{"valid", "tampered", "scope", "unsigned", "unauthorized", "stale"} {
				t.Run(mode, func(t *testing.T) {
					if provider == "github" && mode == "stale" {
						return
					}
					sink := &mappedSink{}
					if mode == "unauthorized" {
						sink.err = store.ErrBotSenderUnauthorized
					}
					body := base
					if mode == "scope" {
						body = strings.ReplaceAll(strings.ReplaceAll(body, "T123", "T999"), "owner/repo", "other/repo")
					}
					signedBody := body
					if mode == "tampered" {
						body += " "
					}
					stamp := time.Now().Unix()
					if mode == "stale" {
						stamp -= 301
					}
					req := providerRequest(provider, body, signedBody, stamp)
					if mode == "unsigned" {
						req.Header.Del("X-Slack-Signature")
						req.Header.Del("X-Hub-Signature-256")
					}
					w := httptest.NewRecorder()
					externalHandler(t, provider, sink).ServeHTTP(w, req)
					want := 202
					switch mode {
					case "tampered", "unsigned", "stale":
						want = 401
					case "scope", "unauthorized":
						want = 403
					}
					if w.Code != want {
						t.Fatalf("got %d want %d: %s", w.Code, want, w.Body)
					}
					if mode == "valid" {
						if sink.subject != subject || sink.realm != "r1" || sink.channel != "alerts" {
							t.Fatalf("wrong trusted identity: %+v", sink)
						}
						if strings.Contains(string(sink.payload), "attacker") {
							t.Fatal("untrusted authority leaked into payload")
						}
					}
					if mode != "valid" && mode != "unauthorized" && sink.calls != 0 {
						t.Fatal("rejected event reached execution sink")
					}
				})
			}
		})
	}
}
func TestGitHubDeliveryHeaderCannotAlterSignedDeduplicationKey(t *testing.T) {
	sink := &mappedSink{}
	handler := externalHandler(t, "github", sink)
	var first string
	for _, delivery := range []string{"delivery-one", "changed-header"} {
		req := providerRequest("github", githubEvent, githubEvent, time.Now().Unix())
		req.Header.Set("X-GitHub-Delivery", delivery)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 202 {
			t.Fatal(w.Code, w.Body)
		}
		if first == "" {
			first = sink.mid
			sink.duplicate = true
		} else if first != sink.mid || !strings.Contains(w.Body.String(), `"duplicate":true`) {
			t.Fatal("unsigned delivery header changed idempotency")
		}
	}
	digest := sha256.Sum256([]byte(githubEvent))
	if first != hex.EncodeToString(digest[:]) {
		t.Fatal("dedupe must derive from signed body")
	}
}
func TestGitHubSuccessAndInvalidRunIdentity(t *testing.T) {
	for _, test := range []struct {
		body  string
		want  int
		event string
	}{
		{strings.Replace(githubEvent, `"failure"`, `"success"`, 1), 202, "ci.passed"},
		{strings.Replace(githubEvent, `"id":456`, `"id":0`, 1), 400, ""},
		{strings.Replace(githubEvent, `"id":123`, `"id":-1`, 1), 400, ""},
		{strings.Replace(githubEvent, `"completed"`, `"queued"`, 1), 200, ""},
	} {
		sink := &mappedSink{}
		w := httptest.NewRecorder()
		externalHandler(t, "github", sink).ServeHTTP(w, providerRequest("github", test.body, test.body, time.Now().Unix()))
		if w.Code != test.want || sink.event != test.event {
			t.Fatalf("%d %s %+v", w.Code, w.Body, sink)
		}
	}
}
func TestExternalProviderRequiresMappedSubjectSink(t *testing.T) {
	sink := &fakeSink{}
	w := httptest.NewRecorder()
	externalHandler(t, "slack", sink).ServeHTTP(w, providerRequest("slack", slackEvent, slackEvent, time.Now().Unix()))
	if w.Code != 503 || sink.calls != 0 {
		t.Fatalf("unmapped event must fail closed: %d %+v", w.Code, sink)
	}
}

func TestGitHubSignedCommitAndPullRequestEvidence(t *testing.T) {
	sha := strings.Repeat("a", 40)
	body := strings.Replace(githubEvent, `"name":"CI"`, `"name":"CI","head_sha":"`+sha+`","pull_requests":[{"number":42}]`, 1)
	sink := &mappedSink{}
	w := httptest.NewRecorder()
	externalHandler(t, "github", sink).ServeHTTP(w, providerRequest("github", body, body, time.Now().Unix()))
	var payload map[string]any
	if w.Code != 202 || json.Unmarshal(sink.payload, &payload) != nil {
		t.Fatal(w.Code, w.Body)
	}
	ci := payload["ci"].(map[string]any)
	if ci["repository"] != "owner/repo" || ci["run_id"] != "workflow:456" || ci["head_sha"] != sha {
		t.Fatal(ci)
	}
	malformed := strings.Replace(body, sha, "bad", 1)
	w = httptest.NewRecorder()
	externalHandler(t, "github", sink).ServeHTTP(w, providerRequest("github", malformed, malformed, time.Now().Unix()))
	if w.Code != 400 {
		t.Fatal(w.Code)
	}
}
