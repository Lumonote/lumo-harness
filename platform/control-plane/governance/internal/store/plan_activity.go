package store

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

const activityLimit = 50

// Project only attributed facts. Never forward audit detail, session references,
// task text, child notifications, or a completion decision inferred from a run.
type PlanEvent struct {
	Key      string    `json:"key"`
	At       time.Time `json:"at"`
	Kind     string    `json:"kind"`
	Actor    string    `json:"actor"`
	Task     string    `json:"task,omitempty"`
	Run      string    `json:"run,omitempty"`
	Node     string    `json:"node,omitempty"`
	Percent  *int      `json:"percent,omitempty"`
	Attempt  int       `json:"attempt,omitempty"`
	State    string    `json:"state,omitempty"`
	Revision int       `json:"revision,omitempty"`
	Reason   string    `json:"reason,omitempty"`
}

type PlanActivity struct {
	Mode   string      `json:"mode"`
	Events []PlanEvent `json:"events"`
	Head   string      `json:"head,omitempty"`
	Older  string      `json:"older,omitempty"`
	Added  int         `json:"added"`
}

// Only the caller's currently authorized task set participates in both the
// cursor and the query. A cursor is a position, never an access grant.
func activityScope(p *domain.ProjectPlan, user, room string) (string, []string) {
	ids := []string{}
	for _, b := range p.Bindings {
		if b.Task != "" && !b.Restricted {
			ids = append(ids, b.Task)
		}
	}
	sort.Strings(ids)
	raw, _ := json.Marshal([]any{"activity-v1", p.Realm, user, p.Project, p.ID, room, ids})
	return fmt.Sprintf("%x", sha256.Sum256(raw)), ids
}

type activityCursor struct {
	Scope string
	At    time.Time
	Key   string
	Count int
}

func (c activityCursor) encode() string {
	raw, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(raw)
}

func parseActivityCursor(raw string) (activityCursor, error) {
	var c activityCursor
	if raw == "" {
		return c, nil
	}
	if len(raw) > 1024 {
		return c, ErrBadRequest
	}
	data, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil || json.Unmarshal(data, &c) != nil || len(c.Scope) != 64 || c.At.IsZero() || !validCollaborationID(c.Key, false) || c.Count < 0 {
		return c, ErrBadRequest
	}
	return c, nil
}

// created_at is transaction time, not commit order. Compare the number of
// visible immutable records with the position of the old head. If an older
// event committed late, rebuild the window rather than silently skipping it.
func activityPage(events []PlanEvent, count int, scope string, cursor activityCursor, older, delta bool) PlanActivity {
	page := PlanActivity{Mode: "latest", Events: events}
	if older {
		page.Mode = "older"
	} else if len(events) > 0 {
		first := events[0]
		page.Head = activityCursor{scope, first.At, first.Key, count}.encode()
		if cursor.Scope != "" {
			page.Mode = "reset"
			added := count - cursor.Count
			if cursor.Scope == scope && added >= 0 && added < len(events) && events[added].Key == cursor.Key && events[added].At.Equal(cursor.At) {
				page.Mode = "latest"
				page.Added = added
				if delta {
					page.Mode = "delta"
					page.Events = events[:added]
					return page
				}
			}
		}
	}
	if len(events) > activityLimit {
		last := events[activityLimit-1]
		page.Events = events[:activityLimit]
		page.Older = activityCursor{scope, last.At, last.Key, 0}.encode()
	}
	return page
}

// Keep the feed read-only and reconstructible from original revisions, runs
// and audits. An audit's run id must resolve on the same task and realm.
const activityStream = `WITH activity AS NOT MATERIALIZED (
 SELECT h.at, 'v:'||h.rev::text AS key, 'revision' AS kind, h.author AS actor,
        '' AS task, '' AS run, '' AS state, h.rev AS revision, left(h.reason,256) AS reason, NULL::int AS percent
 FROM governance_plan_history h WHERE h.plan_id=$3 AND h.rev<=$4
 UNION ALL
 SELECT r.created_at,'r:'||md5(r.id),'run_created',r.worker_id,r.task_id,r.id,'',0,'',NULL::int
 FROM governance_task_runs r WHERE r.realm=$1 AND r.task_id=ANY($2::text[])
 UNION ALL
 SELECT a.created_at,'a:'||md5(a.id),a.event,a.actor,a.task_id,coalesce(a.detail->>'run_id',''),
        CASE WHEN a.event='progress_updated' THEN coalesce(a.detail->>'status','')
             WHEN a.event IN ('execution_result','scheduler_failed') THEN coalesce(a.detail->>'state','')
             WHEN a.event IN ('route','assign','start','verify','submit_review','complete','reject','archive','reroute')
             THEN coalesce(a.detail->>'to','') ELSE '' END,0,'',
        CASE WHEN a.event='progress_updated' AND (a.detail->>'percent') ~ '^([0-9]{1,2}|100)$'
             THEN (a.detail->>'percent')::int END
 FROM governance_task_audit a WHERE a.realm=$1 AND a.task_id=ANY($2::text[])
 AND a.event IN ('route','assign','start','verify','submit_review','complete','reject','archive','reroute',
 'device_execution_dispatched','device_execution_accepted','device_execution_rejected','device_execution_cancel_requested',
 'delivery_prepared','delivery_submitted','delivery_reviewed','delivery_interrupted','artifact_withdrawn',
 'execution_result','scheduler_failed','retry_requested','reassigned','progress_updated')
) `

// p has already passed planRole, task visibility and per-task policy checks.
// Neither task IDs nor plan identity are taken from the paging parameters.
func (s *Store) ReadPlanActivity(ctx context.Context, p *domain.ProjectPlan, user, room, after, before string, delta bool) (PlanActivity, error) {
	var empty PlanActivity
	scope, ids := activityScope(p, user, room)
	if after != "" && before != "" {
		return empty, ErrBadRequest
	}
	cursor, err := parseActivityCursor(after + before)
	if err != nil {
		return empty, err
	}
	older := before != "" && cursor.Scope == scope
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return empty, err
	}
	defer tx.Rollback(ctx)
	args := []any{p.Realm, ids, p.ID, p.Revision}
	var count int
	if !older {
		if err = tx.QueryRow(ctx, activityStream+`SELECT count(*) FROM activity`, args...).Scan(&count); err != nil {
			return empty, err
		}
		// These three sources are append-only. An unchanged visible count
		// needs no sort, lookups, or audit payload reads during polling.
		if delta && after != "" && cursor.Scope == scope && cursor.Count == count {
			return PlanActivity{Mode: "delta", Head: after, Events: []PlanEvent{}}, tx.Commit(ctx)
		}
	}
	where := ""
	if older {
		where = "WHERE (at,key)<($5,$6)"
		args = append(args, cursor.At, cursor.Key)
	}
	rows, err := tx.Query(ctx, activityStream+`SELECT e.key,e.at,e.kind,e.actor,e.task,coalesce(r.id,''),coalesce(r.attempt,0),e.state,e.revision,e.reason,coalesce(r.assigned_node_id,''),e.percent
 FROM (SELECT * FROM activity `+where+` ORDER BY at DESC,key DESC LIMIT `+fmt.Sprint(activityLimit+1)+`) e
 LEFT JOIN governance_task_runs r ON r.realm=$1 AND r.task_id=e.task AND r.id=e.run ORDER BY e.at DESC,e.key DESC`, args...)
	if err != nil {
		return empty, err
	}
	events, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (PlanEvent, error) {
		var e PlanEvent
		err := row.Scan(&e.Key, &e.At, &e.Kind, &e.Actor, &e.Task, &e.Run, &e.Attempt, &e.State, &e.Revision, &e.Reason, &e.Node, &e.Percent)
		return e, err
	})
	if err != nil {
		return empty, err
	}
	return activityPage(events, count, scope, cursor, older, delta), tx.Commit(ctx)
}
