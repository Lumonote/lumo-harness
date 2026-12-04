package store

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
)

// PermissionSpaceRef binds the decision to a specific Projects-owned Space
// generation. A deleted/recreated same-ID Space cannot authorize an old memory.
type PermissionSpaceRef struct {
	SpaceID     string `json:"space_id"`
	Incarnation string `json:"incarnation"`
}

type SpacePermissionDecision struct {
	PermissionSpaceRef
	Permissions []string `json:"permissions"`
}

var spaceIncarnationPattern = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

// ProjectSpacePermissions reads the entire bounded set in one SQL statement.
// Its statement snapshot is the authorization point for all returned grants;
// it is not a lease and does not promise a distributed transaction with callers.
func (s *Store) ProjectSpacePermissions(ctx context.Context, realm, project, subject string, refs []PermissionSpaceRef) ([]SpacePermissionDecision, error) {
	if strings.TrimSpace(realm) == "" || strings.TrimSpace(project) == "" || strings.TrimSpace(subject) == "" || len(realm) > 256 || len(project) > 256 || len(subject) > 256 || refs == nil || len(refs) > 200 {
		return nil, ErrSpaceGrantBadRequest
	}
	seen := map[string]bool{}
	for _, ref := range refs {
		if strings.TrimSpace(ref.SpaceID) == "" || len(ref.SpaceID) > 256 || !spaceIncarnationPattern.MatchString(ref.Incarnation) || seen[ref.SpaceID] {
			return nil, ErrSpaceGrantBadRequest
		}
		seen[ref.SpaceID] = true
	}
	out := []SpacePermissionDecision{}
	if len(refs) == 0 {
		return out, nil
	}
	raw, err := json.Marshal(refs)
	if err != nil {
		return nil, err
	}
	rows, err := s.pg.Query(ctx, `WITH requested AS (
	 SELECT space_id,incarnation FROM jsonb_to_recordset($4::jsonb) AS x(space_id text,incarnation text)
	)
	SELECT r.space_id,r.incarnation,CASE WHEN EXISTS (
	 SELECT 1 FROM projects p
	 JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$3
	 JOIN governance_users u ON u.realm=p.realm AND u.id=pm.user_id AND u.status='active'
	 WHERE p.realm=$1 AND p.id=$2 AND p.status='active'
	) THEN COALESCE(g.permissions,'{}'::text[]) ELSE '{}'::text[] END
	FROM requested r
	LEFT JOIN project_spaces ps ON ps.realm=$1 AND ps.project_id=$2 AND ps.space_id=r.space_id AND ps.incarnation=r.incarnation::uuid
	LEFT JOIN collab_space_grants g ON g.realm=$1 AND g.project_id=$2 AND g.space=ps.space_id AND g.space_incarnation=ps.incarnation AND g.subject=$3
	ORDER BY r.space_id`, realm, project, subject, raw)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var d SpacePermissionDecision
		if err = rows.Scan(&d.SpaceID, &d.Incarnation, &d.Permissions); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}
