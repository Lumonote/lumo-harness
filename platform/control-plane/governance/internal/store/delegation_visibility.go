package store

import "strings"

// NormalizeRoles parses the gateway header once; exported for the HTTP layer
// and tests so role separators never become another authorization dialect.
func NormalizeRoles(header string) map[string]bool {
	out := map[string]bool{}
	for _, role := range strings.Split(header, ",") {
		if role = strings.TrimSpace(role); role != "" {
			out[role] = true
		}
	}
	return out
}

// All list variants apply authorization before pagination.
func delegationVisibilityQuery(realm, userID string, all, departmentScope bool) (string, []any) {
	where, args := delegationVisibilityPredicate(realm, userID, all, departmentScope)
	return delegationSelect + where, args
}

// A single request may execute this predicate for both counts and page
// keys. Check expirations at the snapshot timestamp in both statements.
func delegationVisibilityPredicate(realm, userID string, all, departmentScope bool) (string, []any) {
	query := ` WHERE t.realm=$1`
	args := []any{realm}
	if !all {
		query += ` AND EXISTS(SELECT 1 FROM governance_users WHERE realm=$1 AND id=$2 AND status='active') AND (t.requester_user_id=$2 OR t.assignee_user_id=$2`
		query += ` OR EXISTS (
			WITH RECURSIVE ancestors(id,parent_task_id,requester_user_id,assignee_user_id,visited) AS (
				SELECT t.id,t.intent_contract->>'parent_task_id',t.requester_user_id,t.assignee_user_id,ARRAY[t.id]::text[]
				UNION ALL
				SELECT parent.id,parent.intent_contract->>'parent_task_id',parent.requester_user_id,parent.assignee_user_id,a.visited || parent.id
				FROM governance_delegation_tasks parent JOIN ancestors a ON parent.realm=t.realm AND parent.id=a.parent_task_id
				WHERE NOT parent.id=ANY(a.visited)
			)
			SELECT 1 FROM ancestors a
			WHERE a.requester_user_id=$2 OR a.assignee_user_id=$2 OR EXISTS (
				SELECT 1 FROM governance_task_collaborators g WHERE g.realm=t.realm AND g.task_id=a.id AND (g.expires_at IS NULL OR g.expires_at>CURRENT_TIMESTAMP) AND (
				(g.subject_type='user' AND g.subject_id=$2)
				OR (g.subject_type='department' AND EXISTS (
					SELECT 1 FROM governance_users u
					JOIN governance_departments ud ON ud.realm=u.realm AND ud.id=u.primary_dept_id AND ud.status='active'
				JOIN governance_departments gd ON gd.realm=g.realm AND gd.id=g.subject_id AND gd.status='active'
					WHERE u.realm=t.realm AND u.id=$2 AND u.status='active'
					  AND (ud.id=gd.id OR (g.include_children AND left(ud.path, length(gd.path)) = gd.path))
				))
				)
			)`
		if departmentScope {
			query += ` OR EXISTS (
				SELECT 1
				FROM governance_departments managed
				JOIN governance_user_roles ur ON ur.realm=t.realm AND ur.user_id=$2 AND ur.role_id='dept_manager' AND (ur.expires_at IS NULL OR ur.expires_at>CURRENT_TIMESTAMP)
				JOIN governance_roles role ON role.realm=ur.realm AND role.id=ur.role_id AND role.status='active'
				LEFT JOIN governance_users requester ON requester.realm=t.realm AND requester.id=a.requester_user_id
				LEFT JOIN governance_departments requester_dept ON requester_dept.realm=t.realm AND requester_dept.id=requester.primary_dept_id AND requester_dept.status='active'
				LEFT JOIN governance_users assignee ON assignee.realm=t.realm AND assignee.id=a.assignee_user_id
				LEFT JOIN governance_departments assignee_dept ON assignee_dept.realm=t.realm AND assignee_dept.id=assignee.primary_dept_id AND assignee_dept.status='active'
				WHERE managed.realm=t.realm AND managed.manager_user_id=$2 AND managed.status='active'
				  AND (
				    (requester_dept.id IS NOT NULL AND (requester_dept.id=managed.id OR left(requester_dept.path, length(managed.path)) = managed.path))
				    OR (assignee_dept.id IS NOT NULL AND (assignee_dept.id=managed.id OR left(assignee_dept.path, length(managed.path)) = managed.path))
				  )
			)`
		}
		query += `))`
		args = append(args, userID)
	}
	return query, args
}
