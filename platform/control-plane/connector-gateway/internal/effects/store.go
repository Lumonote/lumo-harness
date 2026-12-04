// Package effects owns durable external execution identity, never approval.
// A claimed execution is never reclaimed, including after process death.
package effects

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/connector-gateway/internal/contract"
	"github.com/lumo-harness/platform/connector-gateway/internal/domain"
)

const RecordRunning = "running"
const RecordCompleted = "completed"
const RecordUnknown = "unknown"

const DDL = `
CREATE TABLE IF NOT EXISTS connector_executions (
 id TEXT PRIMARY KEY, scope_key TEXT NOT NULL UNIQUE, request_digest TEXT NOT NULL,
 realm TEXT NOT NULL,user_id TEXT NOT NULL,project_id TEXT NOT NULL,session_id TEXT NOT NULL,
 agent_id TEXT NOT NULL,component_id TEXT NOT NULL,connector_id TEXT NOT NULL,
 connector_version INTEGER NOT NULL,operation TEXT NOT NULL,compensates TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL CHECK(state IN ('running','completed','unknown')),
 result JSONB,investigations JSONB NOT NULL DEFAULT '[]',
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 deadline TIMESTAMPTZ NOT NULL,completed_at TIMESTAMPTZ
);
ALTER TABLE connector_executions ADD COLUMN IF NOT EXISTS dispatch_token TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS connector_executions_owner_idx ON connector_executions(realm,user_id,project_id,session_id,created_at DESC);
`

type Investigation struct {
	Outcome    string    `json:"outcome"`
	Evidence   string    `json:"evidence"`
	Note       string    `json:"note"`
	ResourceID string    `json:"resourceId,omitempty"`
	Actor      string    `json:"actor"`
	At         time.Time `json:"at"`
}

type Record struct {
	ID               string          `json:"id"`
	ProviderKey      string          `json:"-"`
	Digest           string          `json:"requestDigest"`
	ConnectorID      string          `json:"connectorId"`
	ConnectorVersion int             `json:"connectorVersion"`
	Operation        string          `json:"operation"`
	Compensates      string          `json:"compensates,omitempty"`
	State            string          `json:"state"`
	Resolution       string          `json:"resolution,omitempty"`
	ResourceID       string          `json:"resourceId,omitempty"`
	Result           *domain.Result  `json:"result,omitempty"`
	Investigations   []Investigation `json:"investigations"`
	CreatedAt        time.Time       `json:"createdAt"`
	Deadline         time.Time       `json:"deadline"`
}

type Repository interface {
	Unresolved(context.Context, domain.Caller, string, int) (Page, error)
	Find(context.Context, domain.Caller, domain.Connector, domain.Invocation) (Record, error)
	Lookup(context.Context, domain.Caller, domain.Connector, domain.Invocation) (Record, error)
	Claim(context.Context, domain.Caller, domain.Connector, domain.Invocation) (Record, bool, error)
	Finish(context.Context, string, string, *domain.Result) error
	Get(context.Context, domain.Caller, string) (Record, error)
	Investigate(context.Context, domain.Caller, string, Investigation) (Record, error)
}

type Page struct {
	Items      []Record `json:"items"`
	NextCursor string   `json:"nextCursor,omitempty"`
}

type Store struct{ pool *pgxpool.Pool }

func New(pool *pgxpool.Pool) *Store             { return &Store{pool: pool} }
func (s *Store) Init(ctx context.Context) error { _, err := s.pool.Exec(ctx, DDL); return err }

func hash(v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}
func Binding(caller domain.Caller, conn domain.Connector, inv domain.Invocation) (string, string, error) {
	if strings.TrimSpace(inv.IdempotencyKey) == "" || len(inv.IdempotencyKey) > 200 || strings.ContainsAny(inv.IdempotencyKey, "\r\n\x00") {
		return "", "", domain.ErrOperation
	}
	body := inv.Body
	if len(body) > 0 {
		canonical, err := contract.Canonical(body)
		if err != nil {
			return "", "", fmt.Errorf("%w: invalid JSON", domain.ErrContract)
		}
		body = canonical
	}
	// Versions bind the payload, not the dispatch identity. A manifest upgrade
	// must conflict with an old key instead of opening another execution slot.
	key, err := hash([]any{caller.Realm, caller.UserID, caller.ProjectID, caller.SessionID, caller.AgentID, caller.ComponentID, conn.ID, inv.Operation, inv.IdempotencyKey})
	if err != nil {
		return "", "", err
	}
	digest, err := hash(struct {
		ConnectorID string            `json:"connectorId"`
		Version     int               `json:"version"`
		Operation   string            `json:"operation"`
		PathParams  map[string]string `json:"pathParams,omitempty"`
		Query       map[string]string `json:"query,omitempty"`
		Headers     map[string]string `json:"headers,omitempty"`
		Body        json.RawMessage   `json:"body,omitempty"`
		Compensates string            `json:"compensates,omitempty"`
	}{conn.ID, conn.Version, inv.Operation, inv.PathParams, inv.Query, inv.Headers, body, inv.Compensates})
	return key, digest, err
}

func randomID() string {
	var b [20]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

const columns = `id,request_digest,connector_id,connector_version,operation,compensates,state,result,investigations,created_at,deadline,scope_key`

func scan(row pgx.Row, extra ...any) (Record, error) {
	var r Record
	var result, notes []byte
	fields := []any{&r.ID, &r.Digest, &r.ConnectorID, &r.ConnectorVersion, &r.Operation, &r.Compensates, &r.State, &result, &notes, &r.CreatedAt, &r.Deadline, &r.ProviderKey}
	err := row.Scan(append(fields, extra...)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return r, domain.ErrNotFound
	}
	if err != nil {
		return r, err
	}
	if len(result) > 0 {
		if err = json.Unmarshal(result, &r.Result); err != nil {
			return r, err
		}
	}
	if err = json.Unmarshal(notes, &r.Investigations); err != nil {
		return r, err
	}
	for _, note := range r.Investigations {
		r.Resolution = note.Outcome
		if note.ResourceID != "" {
			r.ResourceID = note.ResourceID
		}
	}
	// Presentation only: expiry never creates an available dispatch identity.
	if r.State == RecordRunning && time.Now().After(r.Deadline) {
		r.State = RecordUnknown
	}
	return r, nil
}
func (s *Store) Lookup(ctx context.Context, caller domain.Caller, conn domain.Connector, inv domain.Invocation) (Record, error) {
	key, digest, err := Binding(caller, conn, inv)
	if err != nil {
		return Record{}, err
	}
	r, err := scan(s.pool.QueryRow(ctx, `SELECT `+columns+` FROM connector_executions WHERE scope_key=$1`, key))
	if err != nil {
		return r, err
	}
	if r.Digest != digest {
		return r, domain.ErrIdempotencyConflict
	}
	return r, nil
}

// Find reads a receipt by its scoped key without treating the input as a dispatch.
// It is used to recover an owned one-use receipt after its payload was erased.
func (s *Store) Find(ctx context.Context, caller domain.Caller, conn domain.Connector, inv domain.Invocation) (Record, error) {
	key, _, err := Binding(caller, conn, inv)
	if err != nil {
		return Record{}, err
	}
	return scan(s.pool.QueryRow(ctx, `SELECT `+columns+` FROM connector_executions WHERE scope_key=$1`, key))
}
func (s *Store) Claim(ctx context.Context, caller domain.Caller, conn domain.Connector, inv domain.Invocation) (Record, bool, error) {
	key, digest, err := Binding(caller, conn, inv)
	if err != nil {
		return Record{}, false, err
	}
	timeout := time.Duration(conn.Limits.TimeoutMS) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	if inv.DispatchToken != "" {
		tokenHash, _ := hash(inv.DispatchToken)
		r, err := scan(s.pool.QueryRow(ctx, `UPDATE connector_executions SET dispatch_token='',deadline=clock_timestamp()+($4*interval '1 millisecond') WHERE scope_key=$1 AND request_digest=$2 AND dispatch_token=$3 AND state='running' AND deadline>clock_timestamp() RETURNING `+columns, key, digest, tokenHash, timeout.Milliseconds()+5000))
		if errors.Is(err, domain.ErrNotFound) {
			r, err = s.Lookup(ctx, caller, conn, inv)
			return r, false, err
		}
		return r, err == nil, err
	}
	id := randomID()
	r, err := scan(s.pool.QueryRow(ctx, `INSERT INTO connector_executions(id,scope_key,request_digest,realm,user_id,project_id,session_id,agent_id,component_id,connector_id,connector_version,operation,compensates,state,deadline)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'running',clock_timestamp()+($14*interval '1 millisecond')) ON CONFLICT(scope_key) DO NOTHING RETURNING `+columns,
		id, key, digest, caller.Realm, caller.UserID, caller.ProjectID, caller.SessionID, caller.AgentID, caller.ComponentID, conn.ID, conn.Version, inv.Operation, inv.Compensates, timeout.Milliseconds()+5000))
	if errors.Is(err, domain.ErrNotFound) {
		r, err = s.Lookup(ctx, caller, conn, inv)
		return r, false, err
	}
	return r, err == nil, err
}

// ReserveTx creates recoverable execution identity in the same transaction that
// consumes owner consent. Only the returned in-memory token may dispatch it;
// a process restart, expired reservation or duplicate request cannot reclaim it.
func ReserveTx(ctx context.Context, tx pgx.Tx, caller domain.Caller, conn domain.Connector, inv domain.Invocation, deadline time.Time) (Record, string, error) {
	key, digest, err := Binding(caller, conn, inv)
	if err != nil {
		return Record{}, "", err
	}
	token := randomID()
	tokenHash, _ := hash(token)
	r, err := scan(tx.QueryRow(ctx, `INSERT INTO connector_executions(id,scope_key,request_digest,realm,user_id,project_id,session_id,agent_id,component_id,connector_id,connector_version,operation,compensates,state,deadline,dispatch_token)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'running',$14,$15) RETURNING `+columns, randomID(), key, digest, caller.Realm, caller.UserID, caller.ProjectID, caller.SessionID, caller.AgentID, caller.ComponentID, conn.ID, conn.Version, inv.Operation, inv.Compensates, deadline, tokenHash))
	return r, token, err
}

// RecoverUnknownTx links pre-reservation owned receipts during upgrade. It
// preserves an existing effect if one was recorded and never creates dispatch
// authority for a historical consumed receipt whose payload may be erased.
func RecoverUnknownTx(ctx context.Context, tx pgx.Tx, caller domain.Caller, conn domain.Connector, inv domain.Invocation, sealedDigest string) (Record, error) {
	key, digest, err := Binding(caller, conn, inv)
	if err != nil {
		return Record{}, err
	}
	if sealedDigest != "" {
		digest = "legacy:" + sealedDigest
	}
	_, err = tx.Exec(ctx, `INSERT INTO connector_executions(id,scope_key,request_digest,realm,user_id,project_id,session_id,agent_id,component_id,connector_id,connector_version,operation,compensates,state,deadline,completed_at)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'unknown',clock_timestamp(),clock_timestamp()) ON CONFLICT(scope_key) DO NOTHING`, randomID(), key, digest, caller.Realm, caller.UserID, caller.ProjectID, caller.SessionID, caller.AgentID, caller.ComponentID, conn.ID, conn.Version, inv.Operation, inv.Compensates)
	if err != nil {
		return Record{}, err
	}
	return scan(tx.QueryRow(ctx, `SELECT `+columns+` FROM connector_executions WHERE scope_key=$1`, key))
}
func (s *Store) Finish(ctx context.Context, id, state string, result *domain.Result) error {
	if state != RecordCompleted && state != RecordUnknown {
		return fmt.Errorf("invalid execution completion")
	}
	var raw []byte
	var err error
	if result != nil {
		raw, err = json.Marshal(result)
		if err != nil {
			return err
		}
		if len(raw) > 12<<20 {
			return domain.ErrTooLarge
		}
	}
	tag, err := s.pool.Exec(ctx, `UPDATE connector_executions SET state=$2,result=$3,completed_at=clock_timestamp() WHERE id=$1 AND state='running'`, id, state, raw)
	if err == nil && tag.RowsAffected() != 1 {
		return domain.ErrOutcomeUnknown
	}
	return err
}
func (s *Store) Get(ctx context.Context, caller domain.Caller, id string) (Record, error) {
	return scan(s.pool.QueryRow(ctx, `SELECT `+columns+` FROM connector_executions WHERE id=$1 AND realm=$2 AND user_id=$3 AND project_id=$4 AND session_id=$5 AND agent_id=$6 AND component_id=$7`, id, caller.Realm, caller.UserID, caller.ProjectID, caller.SessionID, caller.AgentID, caller.ComponentID))
}

// Unresolved is only a candidate queue. The gateway rechecks each connector's
// current policy before returning a record. Final evidence removes a candidate,
// but never resets the original execution state or makes its key reclaimable.
func (s *Store) Unresolved(ctx context.Context, caller domain.Caller, cursor string, limit int) (Page, error) {
	page := Page{Items: []Record{}}
	if limit < 1 || limit > 100 || len(cursor) > 100 {
		return page, domain.ErrOperation
	}
	var before *time.Time
	beforeID := ""
	// The opaque scope hash prevents filtered-out rows from leaking execution IDs
	// through pagination. Cursor lookup is still bound to the complete caller.
	if cursor != "" {
		var created time.Time
		err := s.pool.QueryRow(ctx, `SELECT created_at,id FROM connector_executions WHERE scope_key=$1 AND realm=$2 AND user_id=$3 AND project_id=$4 AND session_id=$5 AND agent_id=$6 AND component_id=$7`, cursor, caller.Realm, caller.UserID, caller.ProjectID, caller.SessionID, caller.AgentID, caller.ComponentID).Scan(&created, &beforeID)
		if errors.Is(err, pgx.ErrNoRows) {
			return page, domain.ErrNotFound
		}
		if err != nil {
			return page, err
		}
		before = &created
	}
	rows, err := s.pool.Query(ctx, `SELECT `+columns+`,scope_key FROM connector_executions WHERE realm=$1 AND user_id=$2 AND project_id=$3 AND session_id=$4 AND agent_id=$5 AND component_id=$6
 AND (state='unknown' OR state='running' AND deadline<clock_timestamp())
 AND (jsonb_array_length(investigations)=0 OR investigations->-1->>'outcome'='inconclusive')
 AND ($7::timestamptz IS NULL OR (created_at,id)<($7,$8)) ORDER BY created_at DESC,id DESC LIMIT $9`, caller.Realm, caller.UserID, caller.ProjectID, caller.SessionID, caller.AgentID, caller.ComponentID, before, beforeID, limit+1)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	lastCursor := ""
	for rows.Next() {
		var key string
		r, err := scan(rows, &key)
		if err != nil {
			return page, err
		}
		if len(page.Items) == limit {
			page.NextCursor = lastCursor
			break
		}
		page.Items = append(page.Items, r)
		lastCursor = key
	}
	return page, rows.Err()
}
func ValidateInvestigation(in Investigation) error {
	if in.Outcome != "effect_confirmed" && in.Outcome != "effect_absent" && in.Outcome != "inconclusive" {
		return domain.ErrOperation
	}
	if len(strings.TrimSpace(in.Evidence)) == 0 || len(in.Evidence) > 2048 || len(strings.TrimSpace(in.Note)) == 0 || len(in.Note) > 4096 {
		return domain.ErrOperation
	}
	if len(in.ResourceID) > 512 || strings.ContainsAny(in.ResourceID, "\r\n\x00") {
		return domain.ErrOperation
	}
	return nil
}
func (s *Store) Investigate(ctx context.Context, caller domain.Caller, id string, in Investigation) (Record, error) {
	if err := ValidateInvestigation(in); err != nil {
		return Record{}, err
	}
	in.Actor = caller.UserID
	in.At = time.Now().UTC()
	raw, err := json.Marshal([]Investigation{in})
	if err != nil {
		return Record{}, err
	}
	// Investigation appends evidence; the original status/result/receipt is immutable.
	return scan(s.pool.QueryRow(ctx, `UPDATE connector_executions SET investigations=investigations||$8::jsonb WHERE id=$1 AND realm=$2 AND user_id=$3 AND project_id=$4 AND session_id=$5 AND agent_id=$6 AND component_id=$7 AND (state<>'running' OR deadline<clock_timestamp()) AND jsonb_array_length(investigations)<100 RETURNING `+columns, id, caller.Realm, caller.UserID, caller.ProjectID, caller.SessionID, caller.AgentID, caller.ComponentID, raw))
}
