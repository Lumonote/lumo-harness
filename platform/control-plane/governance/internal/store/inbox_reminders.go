package store

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

type InboxMarker struct {
	ID       string `json:"id"`
	Revision string `json:"revision"`
}

// Validate all revisions before applying any markers. Newer updates and risk
// escalations have a different revision and are never hidden by an old snooze.
func (s *Store) UpdateInboxMarkers(ctx context.Context, realm, user string, entries []InboxEntry, markers []InboxMarker, minutes int) error {
	if len(markers) == 0 || len(markers) > 50 || minutes != 0 && minutes != 60 && minutes != 1440 && minutes != -1 {
		return ErrBadRequest
	}
	current := map[string]string{}
	for _, e := range entries {
		current[e.ID] = e.Revision
	}
	ids, revs := []string{}, []string{}
	for _, m := range markers {
		if m.Revision == "" || current[m.ID] != m.Revision {
			return ErrConflict
		}
		delete(current, m.ID)
		ids = append(ids, m.ID)
		revs = append(revs, m.Revision)
	}
	return pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if minutes > 0 {
			_, err := tx.Exec(ctx, `INSERT INTO governance_inbox_reminders(realm,user_id,task_id,revision,wake_at)
 SELECT $1,$2,id,rev,now()+make_interval(mins=>$5) FROM unnest($3::text[],$4::text[]) v(id,rev) ORDER BY id
 ON CONFLICT(realm,user_id,task_id) DO UPDATE SET revision=excluded.revision,wake_at=excluded.wake_at`, realm, user, ids, revs, minutes)
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM governance_inbox_reminders r USING unnest($3::text[],$4::text[]) v(id,rev)
 WHERE r.realm=$1 AND r.user_id=$2 AND r.task_id=v.id AND r.revision=v.rev`, realm, user, ids, revs)
		if err != nil || minutes == -1 {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO governance_inbox_reads(realm,user_id,task_id,revision)
 SELECT $1,$2,id,rev FROM unnest($3::text[],$4::text[]) v(id,rev) ORDER BY id ON CONFLICT DO NOTHING`, realm, user, ids, revs)
		return err
	})
}

func (s *Store) ApplyInboxReminders(ctx context.Context, realm, user string, entries []InboxEntry) error {
	if len(entries) == 0 {
		return nil
	}
	rows, err := s.pool.Query(ctx, `SELECT task_id,revision,wake_at FROM governance_inbox_reminders WHERE realm=$1 AND user_id=$2 AND wake_at>now()`, realm, user)
	if err != nil {
		return err
	}
	defer rows.Close()
	active := map[InboxMarker]time.Time{}
	for rows.Next() {
		var m InboxMarker
		var at time.Time
		if err = rows.Scan(&m.ID, &m.Revision, &at); err != nil {
			return err
		}
		active[m] = at
	}
	if err = rows.Err(); err != nil {
		return err
	}
	for i, e := range entries {
		if at, ok := active[InboxMarker{e.ID, e.Revision}]; ok {
			entries[i].WakeAt = &at
		}
	}
	return nil
}
