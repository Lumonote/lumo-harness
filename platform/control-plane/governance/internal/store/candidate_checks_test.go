package store

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

const candidateTestPolicy = `INSERT INTO governance_candidate_policies
(realm,project_id,repository,repository_id,connector_id,connector_version,workflow_id,required_jobs,enforce)
VALUES ('realm','project','org/repo','112','source',3,'200',ARRAY['build','test'],$1)`

func candidateFixture(t *testing.T, enforce bool) (*Store, domain.TaskResult) {
	t.Helper()
	return candidateFixtureWithPolicy(t, candidateTestPolicy, enforce)
}

func candidateFixtureWithPolicy(t *testing.T, policy string, enforce bool) (*Store, domain.TaskResult) {
	t.Helper()
	ctx := context.Background()
	s := taskTestStore(t)
	if _, err := s.pool.Exec(ctx, policy, enforce); err != nil {
		t.Fatal(err)
	}
	producer, _ := seedRepositoryRun(t, s)
	recordReviewExecution(t, s, producer)
	repositoryPublisherRole(t, s)
	if _, err := s.TransitionBusinessTask(ctx, "realm", producer.TaskID, "submit_review", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
	reviewer, bound := prepareFileReviewer(t, s, producer)
	readEveryFile(t, s, &reviewer, bound)
	recordReviewExecution(t, s, reviewer)
	p, err := s.AuthorizeRepositoryPublication(ctx, "realm", producer.TaskID, producer.RunID, "manager", false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.ClaimRepositoryPublication(ctx, "realm", producer.TaskID, producer.RunID, p.ID, p.ManifestDigest, "manager", false); err != nil {
		t.Fatal(err)
	}
	if err = s.CompleteRepositoryPublication(ctx, "realm", producer.TaskID, producer.RunID, p.ID, p.ManifestDigest, "https://github.com/org/repo/pull/3", "manager", false); err != nil {
		t.Fatal(err)
	}
	return s, producer
}

func successChecks(c domain.CandidateTarget) domain.CandidateObservation {
	o := domain.CandidateObservation{
		Repository: c.Repository, RepositoryID: c.RepositoryID, Pull: c.Pull, Workflow: c.Workflow, Base: c.Base, BaseBranch: c.BaseBranch, HeadBranch: c.HeadBranch,
		Head: strings.Repeat("b", 40), Tested: strings.Repeat("b", 40), Run: "4321", Attempt: 3, Status: "completed", Conclusion: "success",
		Jobs: []domain.CandidateJob{{ID: "2", Name: "build", Status: "completed", Conclusion: "success"}, {ID: "3", Name: "test", Status: "completed", Conclusion: "success"}},
	}
	for _, f := range c.Files {
		o.Files = append(o.Files, f)
	}
	return o
}

func TestCandidateAcceptancePinsCurrentRepositoryProof(t *testing.T) {
	ctx := context.Background()
	s, p := candidateFixture(t, true)
	call := func(reader CandidateReader) error {
		_, err := s.TransitionWithCandidate(ctx, "realm", p.TaskID, "complete", "manager", passingGate(), reader)
		return err
	}
	if err := call(nil); !errors.Is(err, ErrConflict) {
		t.Fatalf("missing reader: %v", err)
	}
	if other, err := s.Candidate(ctx, "elsewhere", p.TaskID); err != nil || other != nil {
		t.Fatal(other, err)
	}
	binding, err := s.Candidate(ctx, "realm", p.TaskID)
	if err != nil || binding == nil || !binding.Valid() || !binding.Required || binding.Run != p.RunID || binding.Pull != "3" || binding.Attempt != 1 || len(binding.Files) != 1 {
		t.Fatalf("bad binding: %+v %v", binding, err)
	}
	if err := call(func(_ context.Context, c domain.CandidateTarget) (domain.CandidateObservation, error) {
		return domain.CandidateObservation{}, ErrForbidden
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("connector denial: %v", err)
	}
	for _, scenario := range []string{"moved-head", "stale-base", "new-bytes", "missing-job", "failed-retry", "pending", "unapproved-workflow", "extra-file", "other-branch", "other-repo", "duplicate-job", "no-attempt", "skip"} {
		t.Run(scenario, func(t *testing.T) {
			err := call(func(_ context.Context, c domain.CandidateTarget) (domain.CandidateObservation, error) {
				o := successChecks(c)
				switch scenario {
				case "moved-head":
					o.Head = strings.Repeat("f", 40)
				case "stale-base":
					o.Base = o.Head
				case "new-bytes":
					o.Files[0].After = strings.Repeat("0", 64)
				case "missing-job":
					o.Jobs = o.Jobs[:1]
				case "failed-retry":
					o.Attempt++
					o.Jobs[0].Conclusion = "failure"
				case "pending":
					o.Status = "in_progress"
				case "unapproved-workflow":
					o.Workflow = "203"
				case "extra-file":
					o.Files = append(o.Files, o.Files[0])
				case "other-branch":
					o.HeadBranch += "-replacement"
				case "other-repo":
					o.RepositoryID = "113"
				case "duplicate-job":
					o.Jobs = append(o.Jobs, o.Jobs[0])
				case "no-attempt":
					o.Attempt = 0
				case "skip":
					o.Jobs[1].Conclusion = "skipped"
				}
				return o, nil
			})
			if !errors.Is(err, ErrConflict) {
				t.Fatalf("unexpected acceptance: %v", err)
			}
		})
	}
	// A valid response cannot race a new policy revision. Disabling mandatory
	// checks for future tasks must not release this previously gated one.
	err = call(func(ctx context.Context, c domain.CandidateTarget) (domain.CandidateObservation, error) {
		if _, err := s.pool.Exec(ctx, candidateTestPolicy, false); err != nil {
			t.Fatal(err)
		}
		return successChecks(c), nil
	})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("policy race: %v", err)
	}
	if err = call(nil); !errors.Is(err, ErrConflict) {
		t.Fatalf("downgraded gate: %v", err)
	}
	if err = call(func(_ context.Context, c domain.CandidateTarget) (domain.CandidateObservation, error) {
		return successChecks(c), nil
	}); err != nil {
		t.Fatal(err)
	}
	var recorded bool
	if err = s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM governance_task_audit
	WHERE task_id=$1 AND event='complete' AND detail#>>'{candidate_verification,run_id}'=$2
	AND detail#>>'{candidate_verification,manifest_digest}'=$3
	AND detail#>>'{candidate_verification,result,ci_run_id}'='4321'
	AND detail#>>'{candidate_verification,result,ci_attempt}'='3'
	AND detail#>>'{candidate_verification,result,scope}'='github_push_head'
	AND detail#>>'{candidate_verification,result,combination_state}'='unsupported'
	AND detail#>>'{candidate_verification,result,evidence_ref}' IN (SELECT id FROM governance_task_audit WHERE task_id=$1 AND event='candidate_observed')
	AND detail#>>'{candidate_verification,result,state}'='passed')`, p.TaskID, p.RunID, binding.Manifest).Scan(&recorded); err != nil || !recorded {
		t.Fatal("missing proof", err)
	}
}

func TestCandidateAdvisoryDoesNotRetroactivelyRequireCI(t *testing.T) {
	ctx := context.Background()
	s, p := candidateFixture(t, false)
	if _, err := s.pool.Exec(ctx, candidateTestPolicy, true); err != nil {
		t.Fatal(err)
	}
	c, err := s.Candidate(ctx, "realm", p.TaskID)
	if err != nil || c == nil || c.Required || c.Revision == c.FrozenRevision {
		t.Fatal(c, err)
	}
	if _, err = s.TransitionBusinessTask(ctx, "realm", p.TaskID, "complete", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
}

func TestCandidateHistoryDeduplicatesReadsAndPreservesRetry(t *testing.T) {
	ctx := context.Background()
	s, p := candidateFixture(t, true)
	target, err := s.Candidate(ctx, "realm", p.TaskID)
	if err != nil || target == nil {
		t.Fatal(target, err)
	}
	record := func(v domain.CandidateVerification) string {
		t.Helper()
		if err := s.RecordCandidateObservation(ctx, "manager", *target, &v); err != nil {
			t.Fatal(err)
		}
		return v.EvidenceRef
	}
	if ref := record(target.Unknown()); ref != "" {
		t.Fatal("missing proof generated evidence", ref)
	}
	o := successChecks(*target)
	now := time.Now().UTC()
	first := record(target.Evaluate(o, now))
	if first == "" || record(target.Evaluate(o, now.Add(time.Minute))) != first {
		t.Fatal("repeat read produced different evidence")
	}
	o.Attempt++
	o.Conclusion = "failure"
	retry := record(target.Evaluate(o, now.Add(2*time.Minute)))
	if retry == "" || retry == first {
		t.Fatal("retry did not have distinct evidence")
	}
	var total int
	var sanitized bool
	err = s.pool.QueryRow(ctx, `SELECT count(*),bool_and(detail::text NOT LIKE '%org/repo%' AND detail::text NOT LIKE '%build%' AND detail::text NOT LIKE '%github.com%')
	FROM governance_task_audit WHERE realm='realm' AND task_id=$1 AND event='candidate_observed'`, p.TaskID).Scan(&total, &sanitized)
	if err != nil || total != 2 || !sanitized {
		t.Fatal(total, sanitized, err)
	}
}
