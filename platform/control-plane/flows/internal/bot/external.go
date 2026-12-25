package bot

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/lumo-harness/platform/flows/internal/store"
)

var ciSHA = regexp.MustCompile(`^[a-fA-F0-9]{40}$`)

func validProviderSignature(secret, body []byte, signature, prefix string) bool {
	if !strings.HasPrefix(signature, prefix) {
		return false
	}
	supplied, err := hex.DecodeString(strings.TrimPrefix(signature, prefix))
	mac := hmac.New(sha256.New, secret)
	_, _ = mac.Write(body)
	return err == nil && hmac.Equal(supplied, mac.Sum(nil))
}

// Authentication follows each provider's raw-body signature protocol. Routing
// and execution authority still come exclusively from the configured channel
// and current subject/grant records in governance.
func (h *Ingress) receiveExternal(w http.ResponseWriter, r *http.Request, channel Channel) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		respond(w, 413, map[string]string{"error": "payload_too_large"})
		return
	}
	name, subject, mid := channel.Event, "", ""
	var payload map[string]any
	if channel.Provider == "slack" {
		stamp := r.Header.Get("X-Slack-Request-Timestamp")
		ts, e := strconv.ParseInt(stamp, 10, 64)
		if e != nil || ts < h.now().Unix()-300 || ts > h.now().Unix()+300 || !validProviderSignature(channel.secret, append([]byte("v0:"+stamp+":"), body...), r.Header.Get("X-Slack-Signature"), "v0=") {
			respond(w, 401, map[string]string{"error": "invalid_signature"})
			return
		}
		var event struct {
			Type      string `json:"type"`
			Challenge string `json:"challenge"`
			Team      string `json:"team_id"`
			ID        string `json:"event_id"`
			Event     struct {
				Type    string `json:"type"`
				User    string `json:"user"`
				Text    string `json:"text"`
				BotID   string `json:"bot_id"`
				Subtype string `json:"subtype"`
			} `json:"event"`
		}
		if json.Unmarshal(body, &event) != nil {
			respond(w, 400, map[string]string{"error": "invalid_event"})
			return
		}
		if event.Type == "url_verification" && len(event.Challenge) <= 512 {
			respond(w, 200, map[string]string{"challenge": event.Challenge})
			return
		}
		if event.Team != channel.ExternalScope {
			respond(w, 403, map[string]string{"error": "external_scope_mismatch"})
			return
		}
		if event.Type != "event_callback" || event.Event.BotID != "" || event.Event.Subtype != "" || (event.Event.Type != "message" && event.Event.Type != "app_mention") {
			respond(w, 200, map[string]string{"status": "ignored"})
			return
		}
		mid, subject = event.ID, event.Team+":"+event.Event.User
		if event.Event.User == "" || strings.TrimSpace(event.Event.Text) == "" {
			respond(w, 400, map[string]string{"error": "sender_and_text_required"})
			return
		}
		payload = map[string]any{"event_id": mid, "text": event.Event.Text}
	} else {
		if !validProviderSignature(channel.secret, body, r.Header.Get("X-Hub-Signature-256"), "sha256=") {
			respond(w, 401, map[string]string{"error": "invalid_signature"})
			return
		}
		var event struct {
			Action     string `json:"action"`
			Repository struct {
				FullName string `json:"full_name"`
			} `json:"repository"`
			Sender struct {
				ID json.Number `json:"id"`
			} `json:"sender"`
			Workflow *struct {
				ID           json.Number `json:"id"`
				Conclusion   string      `json:"conclusion"`
				URL          string      `json:"html_url"`
				Name         string      `json:"name"`
				HeadSHA      string      `json:"head_sha"`
				PullRequests []struct {
					Number int64 `json:"number"`
				} `json:"pull_requests"`
			} `json:"workflow_run"`
			Check *struct {
				ID           json.Number `json:"id"`
				Conclusion   string      `json:"conclusion"`
				HeadSHA      string      `json:"head_sha"`
				PullRequests []struct {
					Number int64 `json:"number"`
				} `json:"pull_requests"`
				Output struct {
					Title   string `json:"title"`
					Summary string `json:"summary"`
					Text    string `json:"text"`
				} `json:"output"`
			} `json:"check_run"`
		}
		if json.Unmarshal(body, &event) != nil || event.Repository.FullName != channel.ExternalScope {
			respond(w, 403, map[string]string{"error": "external_scope_mismatch"})
			return
		}
		if event.Action != "completed" || event.Workflow == nil && event.Check == nil {
			respond(w, 200, map[string]string{"status": "ignored"})
			return
		}
		if event.Workflow != nil && event.Check != nil {
			respond(w, 400, map[string]string{"error": "ambiguous_ci_event"})
			return
		}
		conclusion, runID, text, headSHA := "", "", "", ""
		pulls := []int64{}
		if event.Workflow != nil {
			conclusion, runID = event.Workflow.Conclusion, "workflow:"+event.Workflow.ID.String()
			text = fmt.Sprintf("%s: %s\n%s", event.Workflow.Name, conclusion, event.Workflow.URL)
			headSHA = event.Workflow.HeadSHA
			for _, pr := range event.Workflow.PullRequests {
				pulls = append(pulls, pr.Number)
			}
		}
		if event.Check != nil {
			conclusion, runID = event.Check.Conclusion, "check:"+event.Check.ID.String()
			text = event.Check.Output.Title + "\n" + event.Check.Output.Summary + "\n" + event.Check.Output.Text
			headSHA = event.Check.HeadSHA
			for _, pr := range event.Check.PullRequests {
				pulls = append(pulls, pr.Number)
			}
		}
		if conclusion == "success" {
			if channel.SuccessEvent == "" {
				respond(w, 200, map[string]string{"status": "ignored"})
				return
			}
			name = channel.SuccessEvent
		} else if conclusion != "failure" && conclusion != "timed_out" {
			respond(w, 200, map[string]string{"status": "ignored"})
			return
		}
		senderID, senderErr := strconv.ParseUint(event.Sender.ID.String(), 10, 64)
		rawRunID := strings.TrimPrefix(strings.TrimPrefix(runID, "workflow:"), "check:")
		parsedRunID, runErr := strconv.ParseUint(rawRunID, 10, 64)
		if senderErr != nil || senderID == 0 || runErr != nil || parsedRunID == 0 || channel.SessionRef == "" {
			respond(w, 400, map[string]string{"error": "sender_and_session_binding_required"})
			return
		}
		if headSHA != "" && !ciSHA.MatchString(headSHA) || len(pulls) > 20 {
			respond(w, 400, map[string]string{"error": "invalid_ci_commit"})
			return
		}
		for _, number := range pulls {
			if number <= 0 {
				respond(w, 400, map[string]string{"error": "invalid_ci_pull_request"})
				return
			}
		}
		// GitHub delivery headers are not covered by its signature. Deduplicate
		// the signed body, so changing a header cannot replay an execution.
		digest := sha256.Sum256(body)
		mid = hex.EncodeToString(digest[:])
		subject = "github:" + event.Sender.ID.String()
		payload = map[string]any{"event_id": mid, "run_id": runID, "session_ref": channel.SessionRef, "text": text}
		if headSHA != "" {
			payload["ci"] = map[string]any{"repository": event.Repository.FullName, "run_id": runID, "head_sha": strings.ToLower(headSHA), "pull_requests": pulls}
		}
	}
	if !messageID.MatchString(mid) || !messageID.MatchString(subject) {
		respond(w, 400, map[string]string{"error": "invalid_external_identity"})
		return
	}
	encoded, err := json.Marshal(payload)
	if err != nil || len(encoded) > 64<<10 {
		respond(w, 413, map[string]string{"error": "event_context_too_large"})
		return
	}
	sink, ok := h.sink.(subjectSink)
	if !ok {
		respond(w, 503, map[string]string{"error": "sender_authorization_unavailable"})
		return
	}
	id, duplicate, err := sink.EnqueueBotSubjectTrigger(r.Context(), channel.Realm, channel.ID, mid, name, subject, encoded)
	if errors.Is(err, store.ErrBotSenderUnauthorized) {
		respond(w, 403, map[string]string{"error": "sender_not_authorized"})
		return
	}
	if errors.Is(err, store.ErrBotMessageConflict) {
		respond(w, 409, map[string]string{"error": "message_conflict"})
		return
	}
	if err != nil {
		h.log.Error("external bot enqueue failed", "channel", channel.ID, "err", err)
		respond(w, 503, map[string]string{"error": "queue_unavailable"})
		return
	}
	respond(w, 202, map[string]any{"status": "queued", "trigger_id": strconv.FormatInt(id, 10), "duplicate": duplicate})
}
