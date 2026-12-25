package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/lumo-harness/platform/governance/internal/domain"
)

func (s *Store) CreateSkill(ctx context.Context, skill domain.Skill, initial domain.SkillVersion) (domain.Skill, error) {
	if skill.ID == "" || skill.Realm == "" || skill.Name == "" || !skill.Kind.Valid() || skill.CreatedBy == "" {
		return domain.Skill{}, fmt.Errorf("%w: invalid skill", ErrBadRequest)
	}
	if skill.Visibility == "" {
		skill.Visibility = "private"
	}
	if !validSkillVisibility(skill.Visibility) {
		return domain.Skill{}, fmt.Errorf("%w: invalid skill visibility", ErrBadRequest)
	}
	if skill.CurrentVersion == "" {
		skill.CurrentVersion = "1.0.0"
	}
	initial.Realm, initial.SkillID, initial.Version, initial.CreatedBy = skill.Realm, skill.ID, skill.CurrentVersion, skill.CreatedBy
	if !initial.Valid() {
		return domain.Skill{}, fmt.Errorf("%w: initial skill version requires non-empty content up to 128 KiB", ErrBadRequest)
	}
	initial.Digest = fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(initial.Content)))
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.Skill{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	err = tx.QueryRow(ctx, `
		INSERT INTO governance_skills (realm,id,name,kind,visibility,current_version,created_by,description)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING created_at`,
		skill.Realm, skill.ID, skill.Name, skill.Kind, skill.Visibility, skill.CurrentVersion, skill.CreatedBy, skill.Description,
	).Scan(&skill.CreatedAt)
	if isUniqueViolation(err) {
		return domain.Skill{}, ErrConflict
	}
	if err != nil {
		return domain.Skill{}, err
	}
	if err := tx.QueryRow(ctx, `
		INSERT INTO governance_skill_versions (realm,skill_id,version,content,digest,created_by)
		VALUES ($1,$2,$3,$4,$5,$6) RETURNING created_at`,
		initial.Realm, initial.SkillID, initial.Version, initial.Content, initial.Digest, initial.CreatedBy,
	).Scan(&initial.CreatedAt); err != nil {
		return domain.Skill{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return domain.Skill{}, err
	}
	return skill, nil
}

func (s *Store) ListSkills(ctx context.Context, realm string) ([]domain.Skill, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, realm, name, kind, visibility, current_version, published_version, published_digest, published_by, published_at, created_by, description, created_at
		FROM governance_skills WHERE realm=$1 ORDER BY name`, realm)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.Skill{}
	for rows.Next() {
		var skill domain.Skill
		if err := rows.Scan(&skill.ID, &skill.Realm, &skill.Name, &skill.Kind, &skill.Visibility, &skill.CurrentVersion, &skill.PublishedVersion, &skill.PublishedDigest, &skill.PublishedBy, &skill.PublishedAt, &skill.CreatedBy, &skill.Description, &skill.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, skill)
	}
	return out, rows.Err()
}

func (s *Store) GetSkill(ctx context.Context, realm, skillID string) (domain.Skill, error) {
	var skill domain.Skill
	err := s.pool.QueryRow(ctx, `
		SELECT id, realm, name, kind, visibility, current_version, published_version, published_digest, published_by, published_at, created_by, description, created_at
		FROM governance_skills WHERE realm=$1 AND id=$2`, realm, skillID,
	).Scan(&skill.ID, &skill.Realm, &skill.Name, &skill.Kind, &skill.Visibility, &skill.CurrentVersion, &skill.PublishedVersion, &skill.PublishedDigest, &skill.PublishedBy, &skill.PublishedAt, &skill.CreatedBy, &skill.Description, &skill.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Skill{}, ErrNotFound
	}
	return skill, err
}

func (s *Store) ListSkillVersions(ctx context.Context, realm, skillID string) ([]domain.SkillVersion, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT realm, skill_id, version, digest, created_by, created_at
		FROM governance_skill_versions WHERE realm=$1 AND skill_id=$2
		ORDER BY created_at DESC, version DESC`, realm, skillID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.SkillVersion{}
	for rows.Next() {
		var version domain.SkillVersion
		if err := rows.Scan(&version.Realm, &version.SkillID, &version.Version, &version.Digest, &version.CreatedBy, &version.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, version)
	}
	return out, rows.Err()
}

func (s *Store) GetSkillVersion(ctx context.Context, realm, skillID, version string) (domain.SkillVersion, error) {
	var out domain.SkillVersion
	err := s.pool.QueryRow(ctx, `
		SELECT realm, skill_id, version, content, digest, created_by, created_at
		FROM governance_skill_versions WHERE realm=$1 AND skill_id=$2 AND version=$3`, realm, skillID, version,
	).Scan(&out.Realm, &out.SkillID, &out.Version, &out.Content, &out.Digest, &out.CreatedBy, &out.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.SkillVersion{}, ErrNotFound
	}
	return out, err
}

// RuntimeSkillSnapshot returns exactly the source revisions named by the
// explicit published pointers. Drafts are intentionally absent. Callers must
// still validate the returned bytes before turning them into a signed Registry
// artifact because the database is an index, not a node trust root.
func (s *Store) RuntimeSkillSnapshot(ctx context.Context, realm string) (domain.RuntimeSkillSnapshot, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT sk.id, sk.name, sv.version, sv.digest, sv.content
		FROM governance_skills sk
		JOIN governance_skill_versions sv
		  ON sv.realm=sk.realm AND sv.skill_id=sk.id AND sv.version=sk.published_version
		WHERE sk.realm=$1 AND sk.published_version<>''
		ORDER BY sk.name, sk.id`, realm)
	if err != nil {
		return domain.RuntimeSkillSnapshot{}, err
	}
	defer rows.Close()
	snapshot := domain.RuntimeSkillSnapshot{Realm: realm, Skills: []domain.RuntimeSkillSource{}}
	for rows.Next() {
		var source domain.RuntimeSkillSource
		if err := rows.Scan(&source.SkillID, &source.Name, &source.Version, &source.Digest, &source.Content); err != nil {
			return domain.RuntimeSkillSnapshot{}, err
		}
		snapshot.Skills = append(snapshot.Skills, source)
	}
	return snapshot, rows.Err()
}

// CreateSkillVersion never overwrites a version. Updating the draft pointer
// and inserting source share one transaction so clients cannot observe a
// current_version that lacks content. It deliberately never changes the
// explicit runtime-release pointer.
func (s *Store) CreateSkillVersion(ctx context.Context, version domain.SkillVersion) (domain.SkillVersion, error) {
	if !version.Valid() {
		return domain.SkillVersion{}, fmt.Errorf("%w: skill version requires non-empty content up to 128 KiB", ErrBadRequest)
	}
	version.Digest = fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(version.Content)))
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return domain.SkillVersion{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := tx.QueryRow(ctx, `
		INSERT INTO governance_skill_versions (realm,skill_id,version,content,digest,created_by)
		VALUES ($1,$2,$3,$4,$5,$6) RETURNING created_at`,
		version.Realm, version.SkillID, version.Version, version.Content, version.Digest, version.CreatedBy,
	).Scan(&version.CreatedAt); err != nil {
		if isUniqueViolation(err) {
			return domain.SkillVersion{}, ErrConflict
		}
		return domain.SkillVersion{}, err
	}
	result, err := tx.Exec(ctx, `UPDATE governance_skills SET current_version=$3 WHERE realm=$1 AND id=$2`, version.Realm, version.SkillID, version.Version)
	if err != nil {
		return domain.SkillVersion{}, err
	}
	if result.RowsAffected() != 1 {
		return domain.SkillVersion{}, ErrNotFound
	}
	if err := tx.Commit(ctx); err != nil {
		return domain.SkillVersion{}, err
	}
	return version, nil
}

// PublishSkillVersion atomically makes one immutable source revision the
// governed runtime-release snapshot. It copies the version digest into the
// pointer so callers can verify exactly which bytes were approved without
// treating the latest draft as executable.
func (s *Store) PublishSkillVersion(ctx context.Context, realm, skillID, version, publishedBy string) (domain.Skill, error) {
	if realm == "" || skillID == "" || version == "" || publishedBy == "" {
		return domain.Skill{}, fmt.Errorf("%w: realm, skill, version, and publisher are required", ErrBadRequest)
	}
	var skill domain.Skill
	err := s.pool.QueryRow(ctx, `
		WITH selected AS (
			SELECT digest FROM governance_skill_versions
			WHERE realm=$1 AND skill_id=$2 AND version=$3
		)
		UPDATE governance_skills sk
		SET published_version=$3,
			published_digest=selected.digest,
			published_by=$4,
			published_at=now()
		FROM selected
		WHERE sk.realm=$1 AND sk.id=$2
		RETURNING sk.id, sk.realm, sk.name, sk.kind, sk.visibility, sk.current_version,
		          sk.published_version, sk.published_digest, sk.published_by, sk.published_at,
		          sk.created_by, sk.description, sk.created_at`, realm, skillID, version, publishedBy,
	).Scan(&skill.ID, &skill.Realm, &skill.Name, &skill.Kind, &skill.Visibility, &skill.CurrentVersion,
		&skill.PublishedVersion, &skill.PublishedDigest, &skill.PublishedBy, &skill.PublishedAt,
		&skill.CreatedBy, &skill.Description, &skill.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Skill{}, ErrNotFound
	}
	return skill, err
}

func (s *Store) GrantSkill(ctx context.Context, grant domain.SkillGrant) error {
	if grant.ID == "" || grant.Realm == "" || grant.SkillID == "" || !grant.SubjectType.Valid() || grant.SubjectID == "" || grant.GrantedBy == "" {
		return fmt.Errorf("%w: invalid skill grant", ErrBadRequest)
	}
	if !s.skillExists(ctx, grant.Realm, grant.SkillID) {
		return ErrNotFound
	}
	if grant.IncludeChildren && grant.SubjectType != domain.SubjectDepartment {
		return fmt.Errorf("%w: only department grants can include children", ErrBadRequest)
	}
	if grant.VersionConstraint != "" {
		if _, err := s.GetSkillVersion(ctx, grant.Realm, grant.SkillID, grant.VersionConstraint); err != nil {
			return err
		}
	}
	tx, err := s.beginOrganizationChange(ctx, grant.Realm)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if err := checkSkillSubject(ctx, tx, grant.Realm, grant.SubjectType, grant.SubjectID, grant.ExpiresAt); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO governance_skill_grants (id,realm,skill_id,version_constraint,subject_type,subject_id,include_children,expires_at,granted_by)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		grant.ID, grant.Realm, grant.SkillID, grant.VersionConstraint, grant.SubjectType, grant.SubjectID,
		grant.IncludeChildren, grant.ExpiresAt, grant.GrantedBy)
	if isUniqueViolation(err) {
		return ErrConflict
	}
	if err != nil {
		return err
	}
	if err = recordUserAdminEvent(ctx, tx, grant.Realm, grant.GrantedBy, "skill_access_updated", grant.GrantedBy, map[string]any{"skill_id": grant.SkillID, "grant_id": grant.ID, "subject_type": grant.SubjectType, "subject_id": grant.SubjectID}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Store) RevokeSkill(ctx context.Context, revocation domain.SkillRevocation) error {
	if revocation.ID == "" || revocation.Realm == "" || revocation.SkillID == "" || !revocation.SubjectType.Valid() || revocation.SubjectID == "" || revocation.RevokedBy == "" {
		return fmt.Errorf("%w: invalid skill revocation", ErrBadRequest)
	}
	if !s.skillExists(ctx, revocation.Realm, revocation.SkillID) {
		return ErrNotFound
	}
	if !managedID.MatchString(revocation.SubjectID) || (revocation.ExpiresAt != nil && !revocation.ExpiresAt.After(time.Now())) || len([]rune(revocation.Reason)) > 500 {
		return fmt.Errorf("%w: invalid revocation subject, reason or expiry", ErrBadRequest)
	}
	tx, err := s.beginOrganizationChange(ctx, revocation.Realm)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	_, err = tx.Exec(ctx, `
		INSERT INTO governance_skill_revocations (id,realm,skill_id,subject_type,subject_id,reason,expires_at,revoked_by)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
		revocation.ID, revocation.Realm, revocation.SkillID, revocation.SubjectType, revocation.SubjectID,
		revocation.Reason, revocation.ExpiresAt, revocation.RevokedBy)
	if isUniqueViolation(err) {
		return ErrConflict
	}
	if err != nil {
		return err
	}
	if err = recordUserAdminEvent(ctx, tx, revocation.Realm, revocation.RevokedBy, "skill_access_updated", revocation.RevokedBy, map[string]any{"skill_id": revocation.SkillID, "revocation_id": revocation.ID, "subject_type": revocation.SubjectType, "subject_id": revocation.SubjectID}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// EffectiveSkills keeps the existing user-facing API while routing through the
// unified worker resolver. Agent callers must use the worker-id form so an
// agent grant can no longer disappear in a default branch.
func (s *Store) EffectiveSkills(ctx context.Context, realm, userID, projectID string) ([]domain.EffectiveSkill, error) {
	return s.EffectiveSkillsForWorker(ctx, realm, "user:"+userID, projectID)
}

// EffectiveSkillsForWorker applies the same grant precedence to Human and
// Agent workers. `user:<id>` and `agent:<preset-ref>` are the only accepted
// stable worker identity forms.
func (s *Store) EffectiveSkillsForWorker(ctx context.Context, realm, workerID, projectID string) ([]domain.EffectiveSkill, error) {
	workerKind, workerRef := splitWorkerID(workerID)
	if workerKind == domain.WorkerHuman && workerRef == "" {
		return nil, fmt.Errorf("%w: invalid human worker id", ErrBadRequest)
	}
	var primaryDeptID string
	var userID string
	if workerKind == domain.WorkerHuman {
		userID = workerRef
		err := s.pool.QueryRow(ctx, `SELECT primary_dept_id FROM governance_users WHERE realm=$1 AND id=$2`, realm, userID).Scan(&primaryDeptID)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		if err != nil {
			return nil, err
		}
	} else if workerKind != domain.WorkerAgent || workerRef == "" {
		return nil, fmt.Errorf("%w: invalid worker id", ErrBadRequest)
	}

	roles := map[string]bool{}
	var err error
	if userID != "" {
		roles, err = s.roleIDs(ctx, realm, userID)
		if err != nil {
			return nil, err
		}
	}
	deptAncestors, err := s.departmentAncestors(ctx, realm, primaryDeptID)
	if err != nil {
		return nil, err
	}
	projectMember := false
	if userID != "" {
		projectMember, err = s.projectMember(ctx, projectID, userID)
		if err != nil {
			return nil, err
		}
	}
	revoked, err := s.matchingRevocationsForWorker(ctx, realm, workerID, userID, projectID, projectMember, primaryDeptID, roles, deptAncestors)
	if err != nil {
		return nil, err
	}

	rows, err := s.pool.Query(ctx, `
		SELECT g.skill_id, g.version_constraint, g.subject_type, g.subject_id, g.include_children,
		       sk.id, sk.realm, sk.name, sk.kind, sk.visibility, sk.current_version, sk.created_by, sk.description, sk.created_at
		FROM governance_skill_grants g
		JOIN governance_skills sk ON sk.realm=g.realm AND sk.id=g.skill_id
		WHERE g.realm=$1 AND (g.expires_at IS NULL OR g.expires_at > now())`, realm)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	candidates := []domain.Candidate{}
	for rows.Next() {
		var skillID, version, subjectID string
		var subjectType domain.SubjectType
		var includeChildren bool
		var skill domain.Skill
		if err := rows.Scan(&skillID, &version, &subjectType, &subjectID, &includeChildren,
			&skill.ID, &skill.Realm, &skill.Name, &skill.Kind, &skill.Visibility, &skill.CurrentVersion, &skill.CreatedBy, &skill.Description, &skill.CreatedAt); err != nil {
			return nil, err
		}
		priority, source, ok := matchesGrantForWorker(subjectType, subjectID, includeChildren, workerID, userID, projectID, projectMember, primaryDeptID, roles, deptAncestors)
		if ok {
			candidates = append(candidates, domain.Candidate{Skill: skill, Version: version, Source: source, Priority: priority})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	resolved, err := domain.ResolveEffectiveSkills(candidates, revoked)
	if err != nil {
		return nil, err
	}
	return s.decorateProficiency(ctx, realm, workerID, resolved)
}

func splitWorkerID(workerID string) (string, string) {
	if kind, ref, ok := strings.Cut(strings.TrimSpace(workerID), ":"); ok {
		if kind == "user" {
			return domain.WorkerHuman, ref
		}
		return kind, ref
	}
	return domain.WorkerHuman, strings.TrimSpace(workerID)
}

func matchesGrant(subjectType domain.SubjectType, subjectID string, includeChildren bool, userID, projectID string, projectMember bool, primaryDeptID string, roles, ancestors map[string]bool) (int, string, bool) {
	return matchesGrantForWorker(subjectType, subjectID, includeChildren, "user:"+userID, userID, projectID, projectMember, primaryDeptID, roles, ancestors)
}

func matchesGrantForWorker(subjectType domain.SubjectType, subjectID string, includeChildren bool, workerID, userID, projectID string, projectMember bool, primaryDeptID string, roles, ancestors map[string]bool) (int, string, bool) {
	switch subjectType {
	case domain.SubjectUser:
		return domain.PriorityUser, "user:" + subjectID, subjectID == userID
	case domain.SubjectAgent:
		return domain.PriorityAgent, "agent:" + subjectID, workerID == "agent:"+subjectID
	case domain.SubjectProject:
		return domain.PriorityProject, "project:" + subjectID, projectMember && subjectID == projectID
	case domain.SubjectRole:
		return domain.PriorityRole, "role:" + subjectID, roles[subjectID]
	case domain.SubjectDepartment:
		if subjectID == primaryDeptID {
			return domain.PriorityDepartment, "department:" + subjectID, true
		}
		return domain.PriorityInheritedDepartment, "department:" + subjectID, includeChildren && ancestors[subjectID]
	default:
		return 0, "", false
	}
}

func (s *Store) decorateProficiency(ctx context.Context, realm, workerID string, skills []domain.EffectiveSkill) ([]domain.EffectiveSkill, error) {
	if len(skills) == 0 {
		return skills, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT skill_id, level, confidence FROM governance_skill_proficiency
		WHERE realm=$1 AND worker_id=$2 ORDER BY evidence_n DESC, updated_at DESC`, realm, workerID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type proficiency struct {
		level      int
		confidence float64
	}
	bySkill := map[string]proficiency{}
	for rows.Next() {
		var id string
		var p proficiency
		if err := rows.Scan(&id, &p.level, &p.confidence); err != nil {
			return nil, err
		}
		if _, exists := bySkill[id]; !exists {
			bySkill[id] = p
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range skills {
		if p, ok := bySkill[skills[i].SkillID]; ok {
			skills[i].Level, skills[i].Confidence = p.level, p.confidence
		}
	}
	return skills, nil
}
