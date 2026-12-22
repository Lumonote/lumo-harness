package gateway

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func requireQueueDocument(t *testing.T, r *http.Request) {
	t.Helper()
	if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" || r.URL.RawQuery != "" {
		t.Fatal("invalid queue request")
	}
	var doc struct {
		Query     string         `json:"query"`
		Variables map[string]any `json:"variables"`
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&doc); err != nil || doc.Query != queueQuery || !strings.HasPrefix(doc.Query, "query ") ||
		strings.Contains(doc.Query, "mutation") || len(doc.Variables) != 3 ||
		doc.Variables["owner"] != "org" || doc.Variables["repo"] != "repo" || doc.Variables["number"] != float64(12) {
		t.Fatal("unexpected queue GraphQL document")
	}
}

func queueDocument(pull ciPull, sha, id string) queueResponse {
	var doc queueResponse
	repo := &doc.Data.Repository
	repo.DatabaseID, repo.NameWithOwner = pull.Base.Repo.ID, pull.Base.Repo.Name
	pr := &repo.Pull
	pr.Number, pr.State, pr.InQueue, pr.Draft = pull.Number, "OPEN", true, new(bool)
	pr.HeadRefName, pr.HeadRefOID = pull.Head.Branch, pull.Head.SHA
	pr.BaseRefName, pr.BaseRefOID, pr.BaseRef.Target.OID = pull.Base.Branch, pull.Base.SHA, pull.Base.SHA
	entry := &pr.Entry
	entry.State, entry.Position, entry.ID = "AWAITING_CHECKS", new(int), id
	entry.EnqueuedAt = time.Date(2026, 11, 1, 0, 4, 0, 0, time.UTC)
	entry.Queue.ID, entry.Queue.Repository.DatabaseID = "MQ_abc", repo.DatabaseID
	entry.Pull.Number, entry.Pull.Head = pull.Number, pull.Head.SHA
	entry.Head.OID, entry.Base.OID = sha, pull.Base.SHA
	return doc
}

type fixtureTree struct {
	SHA       string    `json:"sha"`
	Entries   []ciEntry `json:"tree"`
	Truncated bool      `json:"truncated"`
}

// The queued change adds a workflow directory without touching the PR blob.
// Use a consistent tree identity to exercise the protected-definition guard.
func queueWorkflowTree(leaf string) fixtureTree {
	raw, _ := hex.DecodeString(leaf)
	content := "40000 .github\x00" + string(raw) + "40000 src\x00" + string(raw)
	return fixtureTree{SHA: gitObjectID("tree", []byte(content)), Entries: []ciEntry{
		{Name: ".github", Mode: "040000", Type: "tree", SHA: leaf},
		{Name: "src", Mode: "040000", Type: "tree", SHA: leaf},
	}}
}

func TestQueueCandidateRequiresCurrentPullAndRef(t *testing.T) {
	repository := ciRepo{ID: 7, Name: "org/repo"}
	base, head, combined := strings.Repeat("a", 40), strings.Repeat("b", 40), strings.Repeat("c", 40)
	pull := ciPull{Number: 12, State: "open", Base: ciRef{SHA: base, Repo: repository, Branch: "release/v2"},
		Head: ciRef{SHA: head, Repo: repository, Branch: "lumo/review-123"}}
	prefix := "refs/heads/gh-readonly-queue/release/v2/pr-12-"
	for _, mode := range []string{"current", "locked", "mergeable", "stale-head", "stale-base", "other-pr",
		"other-branch", "other-repo", "foreign-queue", "draft", "no-entry", "queued", "unmergeable",
		"no-base", "no-position", "same-head", "ambiguous", "no-ref", "other-ref", "wrong-kind", "malformed"} {
		t.Run(mode, func(t *testing.T) {
			entry := queueDocument(pull, combined, "MQE_abc")
			pr := &entry.Data.Repository.Pull
			name, kind := prefix+base, "commit"
			switch mode {
			case "locked":
				pr.Entry.State = "LOCKED"
			case "mergeable":
				pr.Entry.State = "MERGEABLE"
			case "stale-head":
				pr.HeadRefOID = base
			case "stale-base":
				pr.BaseRef.Target.OID = head
			case "other-pr":
				pr.Entry.Pull.Number++
			case "other-branch":
				pr.BaseRefName = "main"
			case "other-repo":
				entry.Data.Repository.DatabaseID++
			case "foreign-queue":
				pr.Entry.Queue.Repository.DatabaseID++
			case "draft":
				*pr.Draft = true
			case "no-entry":
				pr.Entry.ID = ""
			case "queued":
				pr.Entry.State = "QUEUED"
			case "unmergeable":
				pr.Entry.State = "UNMERGEABLE"
			case "no-base":
				pr.Entry.Base.OID = ""
			case "no-position":
				pr.Entry.Position = nil
			case "same-head":
				pr.Entry.Head.OID = head
			case "other-ref":
				name = strings.Replace(name, "pr-12-", "pr-102-", 1)
			case "wrong-kind":
				kind = "tag"
			case "malformed":
				name = prefix + "../other"
			}
			api := func(path string, dst any) error {
				switch path {
				case "/graphql":
					*dst.(*queueResponse) = entry
					return nil
				case "/repos/org/repo/git/matching-refs/heads/gh-readonly-queue/release/v2/pr-12-":
					row := fmt.Sprintf(`{"ref":%q,"object":{"type":%q,"sha":%q}}`, name, kind, combined)
					if mode == "ambiguous" {
						row += "," + row
					}
					if mode == "no-ref" {
						row = ""
					}
					return json.Unmarshal([]byte("["+row+"]"), dst)
				default:
					t.Fatalf("unexpected request %s", path)
					return nil
				}
			}
			group, err := ciMergeGroup(api, "/repos/org/repo", pull)
			if mode == "current" || mode == "locked" || mode == "mergeable" {
				if err != nil || group.Ref != prefix+base || group.SHA != combined || group.EntryID != "MQE_abc" {
					t.Fatalf("missing current queue binding: %+v %v", group, err)
				}
			} else if err == nil {
				t.Fatal("invalid queue candidate accepted")
			}
		})
	}
}

func TestQueuePredictiveBaseMustDescendFromTarget(t *testing.T) {
	target, previous := strings.Repeat("a", 40), strings.Repeat("b", 40)
	for _, mode := range []string{"ahead", "diverged", "stale"} {
		t.Run(mode, func(t *testing.T) {
			api := func(path string, dst any) error {
				if path != "/repos/org/repo/compare/"+target+"..."+previous+"?per_page=1" {
					t.Fatalf("unexpected comparison %s", path)
				}
				status, ancestor := "ahead", target
				if mode == "diverged" {
					status = "diverged"
				}
				if mode == "stale" {
					ancestor = previous
				}
				return json.Unmarshal([]byte(fmt.Sprintf(`{"status":%q,"base_commit":{"sha":%q},"merge_base_commit":{"sha":%q}}`,
					status, target, ancestor)), dst)
			}
			err := ciQueueBase(api, "/repos/org/repo", target, previous)
			if (err == nil) != (mode == "ahead") {
				t.Fatalf("unexpected comparison status: %v", err)
			}
		})
	}
}
