package store

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/lumo-harness/platform/governance/internal/domain"
)

func addPeerCandidate(t *testing.T, s *Store) {
	t.Helper()
	ctx := context.Background()
	if _, err := s.pool.Exec(ctx, `INSERT INTO governance_candidate_policies
	(realm,project_id,repository,repository_id,connector_id,connector_version,workflow_id,required_jobs,enforce)
	VALUES ('realm','project','org/api','22','api-source',2,'300',ARRAY['test'],true)`); err != nil {
		t.Fatal(err)
	}
	r := seedReviewExecution(t, s, "api", "api-agent", "model-a", true)
	if _, err := s.pool.Exec(ctx, `UPDATE governance_agent_presets SET output_profile=$1 WHERE id='api-agent'`, domain.ClosedRepositoryOutputProfile); err != nil {
		t.Fatal(err)
	}
	base := domain.RepositorySnapshot{Repository: "org/api", BaseCommit: strings.Repeat("d", 40), BaseBranch: "main", Files: []domain.RepositoryFile{{Path: "api.ts", Text: "old\n"}}}
	if _, err := s.PrepareRunExecution(ctx, "realm", r.RunID, PrepareRunExecutionRequest{NodeID: r.NodeID, SessionRef: r.SessionRef, PresetRevision: 1, Provider: "provider", Model: "model-a", RepositorySnapshot: &base}); err != nil {
		t.Fatal(err)
	}
	r.RepositoryFiles = []domain.RepositoryFile{{Path: "api.ts", Text: "updated\n"}}
	recordReviewExecution(t, s, r)
	if _, err := s.TransitionBusinessTask(ctx, "realm", r.TaskID, "submit_review", "manager", passingGate()); err != nil {
		t.Fatal(err)
	}
	reviewer := seedReviewExecution(t, s, "api-reviewer", "api-reviewer-agent", "model-b", true)
	bound, err := s.BindRunReview(ctx, "realm", r.TaskID, r.RunID, reviewer.TaskID, reviewer.RunID, "manager")
	if err != nil {
		t.Fatal(err)
	}
	prepareReviewExecution(t, s, reviewer, "model-b")
	reviewer.Output = reviewVerdict(bound.ManifestDigest, "approve")
	readEveryFile(t, s, &reviewer, bound)
	recordReviewExecution(t, s, reviewer)
	p, err := s.AuthorizeRepositoryPublication(ctx, "realm", r.TaskID, r.RunID, "manager", false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.ClaimRepositoryPublication(ctx, "realm", r.TaskID, r.RunID, p.ID, p.ManifestDigest, "manager", false); err != nil {
		t.Fatal(err)
	}
	if err = s.CompleteRepositoryPublication(ctx, "realm", r.TaskID, r.RunID, p.ID, p.ManifestDigest, "https://github.com/org/api/pull/6", "manager", false); err != nil {
		t.Fatal(err)
	}
	if _, err = s.pool.Exec(ctx, `INSERT INTO governance_project_plans(id,realm,project_id,owner_id,room_id,source_id,spec)
	 VALUES ('same','realm','project','manager','room','same','{}'),('other','realm','project','manager','room','other','{}');
	 INSERT INTO governance_plan_history(plan_id,rev,spec,author,reason) VALUES
	 ('same',1,'{}','manager','test'),('other',1,'{}','manager','test');
	 INSERT INTO governance_plan_bindings(plan_id,node_id,rev,task_id) VALUES
	 ('same','web',1,'producer'),('other','api',1,'api')`); err != nil {
		t.Fatal(err)
	}
}

func TestCandidateCrossRepositoryAcceptance(t *testing.T) {
	ctx := context.Background()
	s, p := candidateFixtureWithPolicy(t, `INSERT INTO governance_candidate_policies
	(realm,project_id,repository,repository_id,connector_id,connector_version,workflow_id,required_jobs,enforce,candidate_kind,peer_repository_ids)
	VALUES ('realm','project','org/repo','112','source',3,'200',ARRAY['build','test'],$1,'merge_group',ARRAY['22'])`, true)
	addPeerCandidate(t, s)
	head, group, api := strings.Repeat("b", 40), strings.Repeat("f", 40), strings.Repeat("c", 40)
	digest := domain.CombinationDigest([]domain.CrossMember{{RepositoryID: "22", Head: api, Tested: api}, {RepositoryID: "112", Head: head, Tested: group}})
	var peerCalls atomic.Int32
	approve := func(scenario string) error {
		_, err := s.TransitionWithCandidate(ctx, "realm", p.TaskID, "complete", "manager", passingGate(), func(ctx context.Context, c domain.CandidateTarget) (domain.CandidateObservation, error) {
			o := successChecks(c)
			if c.RepositoryID == "22" {
				peerCalls.Add(1)
				o.Head, o.Tested, o.Run = api, api, "5000"
				switch scenario {
				case "changed-peer":
					o.Head = strings.Repeat("2", 40)
					o.Tested = o.Head
				case "peer-denied":
					return domain.CandidateObservation{}, ErrForbidden
				case "peer-attempt":
					o.Attempt++
					o.Status = "in_progress"
				case "peer-failed":
					o.Attempt++
					o.Jobs[1].Conclusion = "failure"
				case "wrong-peer":
					o.RepositoryID = "99"
				case "raced-peer-policy":
					if _, err := s.pool.Exec(ctx, `INSERT INTO governance_candidate_policies
					 (realm,project_id,repository,repository_id,connector_id,connector_version,workflow_id,required_jobs,enforce)
					 VALUES ('realm','project','org/api','22','api-source',2,'300',ARRAY['test'],false)`); err != nil {
						return o, err
					}
				}
				return o, nil
			}
			o.Kind, o.Group, o.Tested, o.QueueEntry = "merge_group", group, group, "QUEUE_x1"
			o.GroupRef = "refs/heads/gh-readonly-queue/main/pr-3-" + head
			if scenario == "changed-queue" {
				o.Group = strings.Repeat("8", 40)
			}
			if scenario == "push-for-queue" {
				return successChecks(c), nil
			}
			job := domain.CandidateJob{ID: "92", Name: domain.CombinationJobPrefix + digest, Status: "completed", Conclusion: "success"}
			if scenario == "failed-joint" {
				job.Conclusion = "failure"
			}
			if scenario != "missing-joint" {
				o.Jobs = append(o.Jobs, job)
			}
			return o, nil
		})
		return err
	}
	if err := approve("other-plan"); !errors.Is(err, ErrConflict) || peerCalls.Load() != 0 {
		t.Fatal("accepted another plan's proof", err, peerCalls.Load())
	}
	if _, err := s.pool.Exec(ctx, `UPDATE governance_plan_bindings SET plan_id='same' WHERE task_id='api'`); err != nil {
		t.Fatal(err)
	}
	// Downgrading the latest revision must not weaken an already frozen group.
	if _, err := s.pool.Exec(ctx, candidateTestPolicy, false); err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []string{"push-for-queue", "missing-joint", "failed-joint", "changed-peer", "changed-queue", "wrong-peer", "peer-denied", "peer-attempt", "peer-failed", "raced-peer-policy"} {
		t.Run(scenario, func(t *testing.T) {
			if err := approve(scenario); !errors.Is(err, ErrConflict) {
				t.Fatalf("unexpected acceptance: %v", err)
			}
		})
	}
	if err := approve("valid"); err != nil {
		t.Fatal(err)
	}
	var accepted, expired, failed bool
	err := s.pool.QueryRow(ctx, `SELECT
	 bool_or(event='complete' AND detail#>>'{candidate_verification,result,cross_repository,digest}'=$1
	   AND detail#>>'{candidate_verification,result,cross_repository,state}'='passed'
	   AND detail#>>'{candidate_verification,result,cross_repository,job_id}'='92'
	   AND detail#>'{candidate_verification,result,cross_repository,members}' IS NULL),
	 bool_or(event='candidate_observed' AND detail->>'cross_repository_state'='stale'),
	 bool_or(event='candidate_observed' AND detail->>'cross_repository_state'='failed')
	FROM governance_task_audit WHERE realm='realm' AND task_id='producer'`, digest).Scan(&accepted, &expired, &failed)
	if err != nil || !accepted || !expired || !failed {
		t.Fatal("incomplete cross repository history", accepted, expired, failed, err)
	}
	var traceable bool
	err = s.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM governance_candidate_combination_history h
	 JOIN governance_task_audit a ON a.realm=h.realm AND a.task_id=h.task_id
	  AND a.detail#>>'{candidate_verification,result,evidence_ref}'=h.evidence_ref
	 WHERE h.realm='realm' AND h.project_id='project' AND h.task_id='producer' AND a.event='complete'
	  AND h.snapshot#>>'{cross_repository,digest}'=$1
	  AND h.snapshot#>>'{cross_repository,members,0,tested_sha}'=$2
	  AND h.snapshot#>>'{cross_repository,members,1,tested_sha}'=$3
	  AND h.snapshot#>>'{cross_repository,members,1,ci_run_id}'='5000')`, digest, group, api).Scan(&traceable)
	if err != nil || !traceable {
		t.Fatal("missing restricted combination history", err)
	}
}
