package gateway

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
)

// This is the entire GraphQL surface. No mutation, caller-controlled field,
// ref, cursor, fragment, endpoint or free-form query can enter this document.
const queueQuery = `query LumoQueueCandidate($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    databaseId nameWithOwner
    pullRequest(number:$number) {
      number state isDraft isInMergeQueue headRefName headRefOid baseRefName baseRefOid
      baseRef { target { oid } }
      mergeQueueEntry {
        id state enqueuedAt position
        baseCommit { oid }
        headCommit { oid }
        pullRequest { number headRefOid }
        mergeQueue { id repository { databaseId } }
      }
    }
  }
}`

var queueNodeID = regexp.MustCompile(`^[A-Za-z0-9_+/=-]{1,128}$`)

func ciQueueQuery(owner, repo, number string) ([]byte, error) {
	n, ok := ciID(number)
	if !ok || n > 2147483647 { // GraphQL Int
		return nil, domain.ErrOperation
	}
	return json.Marshal(map[string]any{
		"query":     queueQuery,
		"variables": map[string]any{"owner": owner, "repo": repo, "number": n},
	})
}

type ciQueueCandidate struct {
	QueueID, EntryID, Ref, SHA, Base string
	EnqueuedAt                       time.Time
	Position                         int
}

type queueCommit struct {
	OID string `json:"oid"`
}

type queueResponse struct {
	Errors []json.RawMessage `json:"errors"`
	Data   struct {
		Repository struct {
			DatabaseID    int64  `json:"databaseId"`
			NameWithOwner string `json:"nameWithOwner"`
			Pull          struct {
				Number      int64  `json:"number"`
				State       string `json:"state"`
				Draft       *bool  `json:"isDraft"`
				InQueue     bool   `json:"isInMergeQueue"`
				HeadRefName string `json:"headRefName"`
				HeadRefOID  string `json:"headRefOid"`
				BaseRefName string `json:"baseRefName"`
				BaseRefOID  string `json:"baseRefOid"`
				BaseRef     struct {
					Target queueCommit `json:"target"`
				} `json:"baseRef"`
				Entry struct {
					ID         string      `json:"id"`
					State      string      `json:"state"`
					EnqueuedAt time.Time   `json:"enqueuedAt"`
					Position   *int        `json:"position"`
					Base       queueCommit `json:"baseCommit"`
					Head       queueCommit `json:"headCommit"`
					Pull       struct {
						Number int64  `json:"number"`
						Head   string `json:"headRefOid"`
					} `json:"pullRequest"`
					Queue struct {
						ID         string `json:"id"`
						Repository struct {
							DatabaseID int64 `json:"databaseId"`
						} `json:"repository"`
					} `json:"mergeQueue"`
				} `json:"mergeQueueEntry"`
			} `json:"pullRequest"`
		} `json:"repository"`
	} `json:"data"`
}

func ciMergeGroup(api ciRead, base string, pull ciPull) (ciQueueCandidate, error) {
	var empty ciQueueCandidate
	var result queueResponse
	if err := api("/graphql", &result); err != nil {
		return empty, err
	}
	repo := result.Data.Repository
	pr := repo.Pull
	entry := pr.Entry
	if len(result.Errors) != 0 || repo.DatabaseID != pull.Base.Repo.ID || repo.NameWithOwner != pull.Base.Repo.Name ||
		pr.Number != pull.Number || pr.State != "OPEN" || pr.Draft == nil || *pr.Draft || !pr.InQueue ||
		pr.HeadRefName != pull.Head.Branch || pr.HeadRefOID != pull.Head.SHA || pr.BaseRefName != pull.Base.Branch ||
		pr.BaseRefOID != pull.Base.SHA || pr.BaseRef.Target.OID != pull.Base.SHA ||
		entry.Pull.Number != pull.Number || entry.Pull.Head != pull.Head.SHA || entry.Queue.Repository.DatabaseID != repo.DatabaseID ||
		!queueNodeID.MatchString(entry.Queue.ID) || !queueNodeID.MatchString(entry.ID) ||
		entry.Position == nil || *entry.Position < 0 || entry.EnqueuedAt.IsZero() ||
		(entry.State != "AWAITING_CHECKS" && entry.State != "MERGEABLE" && entry.State != "LOCKED") ||
		!ciCommit.MatchString(entry.Base.OID) || !ciCommit.MatchString(entry.Head.OID) ||
		entry.Head.OID == entry.Base.OID || entry.Head.OID == pull.Head.SHA || entry.Head.OID == pull.Base.SHA {
		return empty, fmt.Errorf("CI requires an active, resolved merge queue entry for this pull request")
	}

	// The queue entry supplies the commit identity. The protected temporary
	// branch independently binds the active candidate to the base and PR.
	// Do not infer the tested SHA from a branch suffix or from workflow runs.
	if len(pull.Base.Branch) > 200 {
		return empty, domain.ErrOperation
	}
	for _, part := range strings.Split(pull.Base.Branch, "/") {
		if !ciSegment.MatchString(part) || part == "." || part == ".." {
			return empty, domain.ErrOperation
		}
	}
	prefix := "heads/gh-readonly-queue/" + pull.Base.Branch + "/pr-" + strconv.FormatInt(pull.Number, 10) + "-"
	var refs []struct {
		Ref    string `json:"ref"`
		Object struct {
			Type string `json:"type"`
			SHA  string `json:"sha"`
		} `json:"object"`
	}
	if err := api(base+"/git/matching-refs/"+prefix, &refs); err != nil {
		return empty, err
	}
	if len(refs) != 1 || refs[0].Object.Type != "commit" || refs[0].Object.SHA != entry.Head.OID ||
		!strings.HasPrefix(refs[0].Ref, "refs/"+prefix) || !ciCommit.MatchString(strings.TrimPrefix(refs[0].Ref, "refs/"+prefix)) {
		return empty, fmt.Errorf("CI requires one current matching merge queue ref")
	}
	return ciQueueCandidate{
		QueueID: entry.Queue.ID, EntryID: entry.ID, Ref: refs[0].Ref, SHA: entry.Head.OID,
		Base: entry.Base.OID, EnqueuedAt: entry.EnqueuedAt.UTC(), Position: *entry.Position,
	}, nil
}

// An earlier PR in the queue may have created a predictive base. It must
// descend from the protected base now associated with this PR.
func ciQueueBase(api ciRead, base, target, previous string) error {
	if target == previous {
		return nil
	}
	var comparison struct {
		Base     ciObject `json:"base_commit"`
		Ancestor ciObject `json:"merge_base_commit"`
		Status   string   `json:"status"`
	}
	if err := api(base+"/compare/"+target+"..."+previous+"?per_page=1", &comparison); err != nil {
		return err
	}
	if comparison.Status != "ahead" || comparison.Base.SHA != target || comparison.Ancestor.SHA != target {
		return fmt.Errorf("CI merge queue base is not a descendant of the current base")
	}
	return nil
}
