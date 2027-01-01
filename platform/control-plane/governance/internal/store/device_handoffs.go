package store

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

// A handoff is a user-visible mailbox item. It never goes through the remote
// command queue or makes the recipient schedulable.
const deviceHandoffDDL = `
CREATE TABLE IF NOT EXISTS governance_device_handoffs (
 id TEXT PRIMARY KEY, realm TEXT NOT NULL, request_id UUID NOT NULL,
 source_id TEXT NOT NULL, source_owner TEXT NOT NULL, source_key TEXT NOT NULL,
 target_id TEXT NOT NULL, target_owner TEXT NOT NULL, target_key TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('conversation','task')),
 title TEXT NOT NULL, body TEXT NOT NULL, messages JSONB NOT NULL, result TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','cancelled','completed','failed')),
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 CHECK (source_id <> target_id),
 FOREIGN KEY (realm,source_id) REFERENCES governance_desktop_nodes(realm,id),
 FOREIGN KEY (realm,target_id) REFERENCES governance_desktop_nodes(realm,id),
 UNIQUE (realm,source_id,source_owner,source_key,request_id)
);
CREATE INDEX IF NOT EXISTS governance_device_handoffs_inbox
 ON governance_device_handoffs (realm,target_id,target_owner,target_key,(status IN ('pending','accepted')) DESC,updated_at DESC,id);
CREATE INDEX IF NOT EXISTS governance_device_handoffs_outbox
 ON governance_device_handoffs (realm,source_id,source_owner,source_key,(status IN ('pending','accepted')) DESC,updated_at DESC,id);
ALTER TABLE governance_device_handoffs ADD COLUMN IF NOT EXISTS cleared_request_digest BYTEA;
CREATE INDEX IF NOT EXISTS governance_device_handoffs_retention
 ON governance_device_handoffs (updated_at,id)
 WHERE cleared_request_digest IS NULL AND status IN ('completed','failed','rejected','cancelled');
`

const (
	MaxHandoffRetentionDays = 3650
	handoffClearedTitle     = "交接内容已按保留策略清除"
)

// ClearExpiredDeviceHandoffs scrubs one bounded batch. Keep the original
// timestamps, endpoints, unique request key and a request-specific digest:
// an old retry must neither recreate the mail nor repopulate cleared text.
// All replicas can run this job, including after a prolonged outage.
func (s *Store) ClearExpiredDeviceHandoffs(ctx context.Context, days int) (int64, error) {
	if days == 0 {
		return 0, nil
	}
	if days < 0 || days > MaxHandoffRetentionDays {
		return 0, ErrBadRequest
	}
	tag, err := s.pool.Exec(ctx, `WITH expired AS (
		SELECT id FROM governance_device_handoffs
		WHERE cleared_request_digest IS NULL AND status IN ('completed','failed','rejected','cancelled')
		 AND updated_at <= statement_timestamp() - $1::int * interval '24 hours'
		ORDER BY updated_at,id LIMIT 256 FOR UPDATE SKIP LOCKED
	)
	UPDATE governance_device_handoffs h SET
	 cleared_request_digest=sha256(convert_to(jsonb_build_array(h.request_id,h.title,h.body,h.messages)::text,'UTF8')),
	 title=$2,body='',messages='[]'::jsonb,result=''
	FROM expired WHERE h.id=expired.id`, days, handoffClearedTitle)
	return tag.RowsAffected(), err
}

type HandoffMessage struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

type HandoffRequest struct {
	Action    string           `json:"action"`
	ID        string           `json:"id,omitempty"`
	RequestID string           `json:"request_id,omitempty"`
	TargetID  string           `json:"target_id,omitempty"`
	Kind      string           `json:"kind,omitempty"`
	Title     string           `json:"title,omitempty"`
	Text      string           `json:"text,omitempty"`
	Messages  []HandoffMessage `json:"messages,omitempty"`
	Result    string           `json:"result,omitempty"`
}

type HandoffDevice struct {
	NodeID      string `json:"node_id"`
	OwnerUserID string `json:"owner_user_id"`
	OS          string `json:"os"`
	Arch        string `json:"arch"`
	Online      bool   `json:"online"`
}

type HandoffItem struct {
	ID          string           `json:"id"`
	SourceID    string           `json:"source_id"`
	TargetID    string           `json:"target_id"`
	SourceOwner string           `json:"source_owner"`
	TargetOwner string           `json:"target_owner"`
	Kind        string           `json:"kind"`
	Title       string           `json:"title"`
	Status      string           `json:"status"`
	CreatedAt   time.Time        `json:"created_at"`
	UpdatedAt   time.Time        `json:"updated_at"`
	Text        string           `json:"text,omitempty"`
	Messages    []HandoffMessage `json:"messages,omitempty"`
	Result      string           `json:"result,omitempty"`
}

type HandoffResponse struct {
	Self    *HandoffDevice  `json:"self,omitempty"`
	Devices []HandoffDevice `json:"devices,omitempty"`
	Inbox   []HandoffItem   `json:"inbox,omitempty"`
	Outbox  []HandoffItem   `json:"outbox,omitempty"`
	Item    *HandoffItem    `json:"item,omitempty"`
}

var handoffUUID = regexp.MustCompile(`(?i)^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

func validHandoffText(text string, limit int, multiline bool) bool {
	if !utf8.ValidString(text) || utf8.RuneCountInString(text) > limit || strings.TrimSpace(text) == "" {
		return false
	}
	for _, r := range text {
		if unicode.IsControl(r) && !(multiline && (r == '\r' || r == '\n' || r == '\t')) {
			return false
		}
	}
	return true
}

func (req HandoffRequest) valid() bool {
	if req.Action == "send" {
		if req.ID != "" || req.Result != "" || !handoffUUID.MatchString(req.RequestID) || req.RequestID == "00000000-0000-0000-0000-000000000000" ||
			!managedID.MatchString(req.TargetID) || !validHandoffText(req.Title, 120, false) || len(req.Messages) > 40 {
			return false
		}
		if req.Kind != "task" && req.Kind != "conversation" {
			return false
		}
		if req.Kind == "task" || req.Text != "" || len(req.Messages) == 0 {
			if !validHandoffText(req.Text, 8000, true) {
				return false
			}
		}
		total := len(req.Text)
		for _, m := range req.Messages {
			total += len(m.Text)
			if total > 32<<10 || (m.Role != "user" && m.Role != "assistant") || !validHandoffText(m.Text, 32<<10, true) {
				return false
			}
		}
		return true
	}
	if req.RequestID != "" || req.TargetID != "" || req.Title != "" || req.Kind != "" || req.Text != "" || len(req.Messages) != 0 {
		return false
	}
	if req.Action == "list" || req.Action == "nodes" {
		return req.ID == "" && req.Result == ""
	}
	if !managedID.MatchString(req.ID) {
		return false
	}
	switch req.Action {
	case "get", "accept", "cancel":
		return req.Result == ""
	case "reject":
		return req.Result == "" || validHandoffText(req.Result, 8000, true)
	case "complete", "fail":
		return validHandoffText(req.Result, 8000, true)
	}
	return false
}

// Mailbox access follows the enrollment key across reconnects and certificate
// renewals. An offline device may receive mail.
type handoffEndpoint struct {
	HandoffDevice
	key    string
	serial string
}

const handoffDevicesSQL = `SELECT n.id,n.owner_user_id,left(n.os,32),left(n.arch,32),
 (n.status='ONLINE' AND c.connection_id<>'' AND COALESCE(c.connection_expires>statement_timestamp(),false)) AS online,
 c.public_key_hash,c.certificate_serial
 FROM governance_desktop_nodes n
 JOIN governance_device_connections c ON c.realm=n.realm AND c.node_id=n.id
 JOIN governance_users u ON u.realm=n.realm AND u.id=n.owner_user_id
 WHERE n.realm=$1 AND u.status='active' AND n.status IN ('ONLINE','OFFLINE')
 AND c.public_key_hash<>'' AND c.certificate_serial<>'' AND c.certificate_expires>statement_timestamp()`

func scanHandoffEndpoint(row pgx.Row) (handoffEndpoint, error) {
	var d handoffEndpoint
	err := row.Scan(&d.NodeID, &d.OwnerUserID, &d.OS, &d.Arch, &d.Online, &d.key, &d.serial)
	if errors.Is(err, pgx.ErrNoRows) {
		return d, ErrNotFound
	}
	return d, err
}

func handoffPeers(ctx context.Context, tx pgx.Tx, realm, owner, nodeID string) ([]HandoffDevice, error) {
	rows, err := tx.Query(ctx, handoffDevicesSQL+` AND n.id<>$2 AND ($2<>'' OR n.owner_user_id=$3)
 ORDER BY online DESC,n.owner_user_id,n.id LIMIT $4`, realm, nodeID, owner, handoffPeerLimit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (HandoffDevice, error) {
		endpoint, err := scanHandoffEndpoint(row)
		return endpoint.HandoffDevice, err
	})
}

// DeviceHandoff serves both an authenticated desktop (current serial required)
// and the management UI (authenticated owner, explicitly selected device).
func (s *Store) DeviceHandoff(ctx context.Context, realm, owner, nodeID, certificateSerial string, req HandoffRequest) (HandoffResponse, error) {
	var res HandoffResponse
	if realm == "" || owner == "" {
		return res, ErrForbidden
	}
	if !req.valid() {
		return res, ErrBadRequest
	}
	if req.Action == "nodes" {
		if nodeID != "" || certificateSerial != "" {
			return res, ErrForbidden
		}
	} else if !managedID.MatchString(nodeID) || req.TargetID == nodeID {
		return res, ErrBadRequest
	}
	var tx pgx.Tx
	var err error
	switch req.Action {
	case "nodes", "list", "get":
		tx, err = s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	default:
		// Share the registration/revocation lock across replicas. This also
		// serializes request replay checks and admission to both mailboxes.
		tx, err = s.beginOrganizationChange(ctx, realm)
	}
	if err != nil {
		return res, err
	}
	defer tx.Rollback(ctx)
	if req.Action == "nodes" {
		res.Devices, err = handoffPeers(ctx, tx, realm, owner, "")
		return res, err
	}
	self, err := scanHandoffEndpoint(tx.QueryRow(ctx, handoffDevicesSQL+" AND n.id=$2", realm, nodeID))
	if errors.Is(err, ErrNotFound) || (err == nil && (self.OwnerUserID != owner || (certificateSerial != "" && self.serial != certificateSerial))) {
		return res, ErrForbidden
	}
	if err != nil {
		return res, err
	}
	if req.Action == "list" {
		res.Self = &self.HandoffDevice
		res.Devices, err = handoffPeers(ctx, tx, realm, owner, nodeID)
		if err != nil {
			return HandoffResponse{}, err
		}
		res.Inbox, err = handoffSummaries(ctx, tx, realm, self, true)
		if err != nil {
			return HandoffResponse{}, err
		}
		res.Outbox, err = handoffSummaries(ctx, tx, realm, self, false)
		return res, err
	}
	var item HandoffItem
	var replay bool
	if req.Action == "send" {
		item, replay, err = sendHandoff(ctx, tx, realm, self, req)
	} else {
		item, err = readHandoff(tx.QueryRow(ctx, "SELECT "+handoffDetail+` FROM governance_device_handoffs
		 WHERE realm=$1 AND id=$5 AND ((`+handoffSource+`) OR (`+handoffTarget+`))`, realm, nodeID, owner, self.key, req.ID))
		if err == nil && req.Action != "get" {
			err = advanceHandoff(ctx, tx, realm, nodeID, req, &item)
		}
	}
	if err != nil {
		return res, err
	}
	if req.Action != "get" && !replay {
		err = recordUserAdminEvent(ctx, tx, realm, owner, "node_updated", owner, map[string]any{
			"node_id": nodeID, "action": "handoff_" + req.Action, "handoff_id": item.ID, "status": item.Status,
			"source_id": item.SourceID, "target_id": item.TargetID, "kind": item.Kind,
		})
		if err != nil {
			return res, err
		}
		if err = tx.Commit(ctx); err != nil {
			return res, err
		}
	}
	res.Item = &item
	return res, nil
}

const (
	handoffSource  = "source_id=$2 AND source_owner=$3 AND source_key=$4"
	handoffTarget  = "target_id=$2 AND target_owner=$3 AND target_key=$4"
	handoffSummary = "id,source_id,target_id,source_owner,target_owner,kind,title,status,created_at,updated_at"
	handoffDetail  = handoffSummary + ",body,messages,result"
	handoffActive  = "status IN ('pending','accepted')"
	// With 128-byte managed IDs and 32-character OS/arch labels this
	// leaves room for escaped Unicode and HTML within a 512 KiB reply.
	handoffPeerLimit    = 256
	handoffSummaryLimit = 96
	// Leave room for recent history even when both queues fill. New mail
	// cannot displace accepted or pending work from the visible page.
	handoffQueueLimit = 64
)

func (item *HandoffItem) summaryFields() []any {
	return []any{&item.ID, &item.SourceID, &item.TargetID, &item.SourceOwner, &item.TargetOwner,
		&item.Kind, &item.Title, &item.Status, &item.CreatedAt, &item.UpdatedAt}
}

func readHandoff(row pgx.Row, extra ...any) (HandoffItem, error) {
	var item HandoffItem
	fields := append(item.summaryFields(), &item.Text, &item.Messages, &item.Result)
	err := row.Scan(append(fields, extra...)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return item, ErrNotFound
	}
	return item, err
}

func handoffSummaries(ctx context.Context, tx pgx.Tx, realm string, self handoffEndpoint, inbox bool) ([]HandoffItem, error) {
	endpoint := handoffSource
	if inbox {
		endpoint = handoffTarget
	}
	rows, err := tx.Query(ctx, "SELECT "+handoffSummary+" FROM governance_device_handoffs WHERE realm=$1 AND "+endpoint+
		" ORDER BY ("+handoffActive+") DESC,updated_at DESC,id LIMIT $5", realm, self.NodeID, self.OwnerUserID, self.key, handoffSummaryLimit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (HandoffItem, error) {
		var item HandoffItem
		err := row.Scan(item.summaryFields()...)
		return item, err
	})
}

func sendHandoff(ctx context.Context, tx pgx.Tx, realm string, self handoffEndpoint, req HandoffRequest) (HandoffItem, bool, error) {
	if req.Messages == nil {
		req.Messages = []HandoffMessage{}
	}
	var sameContent bool
	existing, err := readHandoff(tx.QueryRow(ctx, "SELECT "+handoffDetail+`,
		CASE WHEN cleared_request_digest IS NULL THEN title=$6::text AND body=$7::text AND messages=$8::jsonb
		 ELSE cleared_request_digest=sha256(convert_to(jsonb_build_array(request_id,$6::text,$7::text,$8::jsonb)::text,'UTF8')) END
		FROM governance_device_handoffs WHERE realm=$1 AND `+handoffSource+` AND request_id=$5`,
		realm, self.NodeID, self.OwnerUserID, self.key, req.RequestID, req.Title, req.Text, req.Messages), &sameContent)
	if err == nil {
		if existing.TargetID != req.TargetID || existing.Kind != req.Kind || !sameContent {
			return HandoffItem{}, false, ErrConflict
		}
		return existing, true, nil
	}
	if !errors.Is(err, ErrNotFound) {
		return HandoffItem{}, false, err
	}

	target, err := scanHandoffEndpoint(tx.QueryRow(ctx, handoffDevicesSQL+" AND n.id=$2", realm, req.TargetID))
	if err != nil {
		return HandoffItem{}, false, err
	}
	var full bool
	err = tx.QueryRow(ctx, `SELECT
		 (SELECT count(*) FROM governance_device_handoffs WHERE realm=$1 AND `+handoffSource+" AND "+handoffActive+`) >= $8 OR
		 (SELECT count(*) FROM governance_device_handoffs WHERE realm=$1 AND target_id=$5 AND target_owner=$6 AND target_key=$7 AND `+handoffActive+`) >= $8`,
		realm, self.NodeID, self.OwnerUserID, self.key, target.NodeID, target.OwnerUserID, target.key, handoffQueueLimit).Scan(&full)
	if err != nil {
		return HandoffItem{}, false, err
	}
	if full {
		return HandoffItem{}, false, ErrConflict
	}

	id, err := deviceRandom()
	if err != nil {
		return HandoffItem{}, false, err
	}
	item, err := readHandoff(tx.QueryRow(ctx, `INSERT INTO governance_device_handoffs
		 (id,realm,request_id,source_id,source_owner,source_key,target_id,target_owner,target_key,kind,title,body,messages)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING `+handoffDetail,
		id, realm, req.RequestID, self.NodeID, self.OwnerUserID, self.key, target.NodeID, target.OwnerUserID, target.key,
		req.Kind, req.Title, req.Text, req.Messages))
	return item, false, err
}

func handoffTransition(action string, sender bool, status string) (string, error) {
	if sender != (action == "cancel") {
		return "", ErrForbidden
	}
	switch action {
	case "accept", "reject", "cancel":
		if status != "pending" {
			return "", ErrConflict
		}
		return map[string]string{"accept": "accepted", "reject": "rejected", "cancel": "cancelled"}[action], nil
	case "complete", "fail":
		if status != "accepted" {
			return "", ErrConflict
		}
		if action == "complete" {
			return "completed", nil
		}
		return "failed", nil
	default:
		return "", ErrBadRequest
	}
}

func advanceHandoff(ctx context.Context, tx pgx.Tx, realm, nodeID string, req HandoffRequest, item *HandoffItem) error {
	status, err := handoffTransition(req.Action, nodeID == item.SourceID, item.Status)
	if err != nil {
		return err
	}
	err = tx.QueryRow(ctx, `UPDATE governance_device_handoffs SET status=$4,result=$5,updated_at=clock_timestamp()
		WHERE realm=$1 AND id=$2 AND status=$3 RETURNING status,result,updated_at`,
		realm, item.ID, item.Status, status, req.Result).Scan(&item.Status, &item.Result, &item.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrConflict
	}
	return err
}

// Run before removing or replacing an enrollment key. The previous device can
// no longer accept requests or receive results. Close only its active work,
// leaving terminal history and unrelated devices of the same owner untouched.
func interruptDeviceHandoffs(ctx context.Context, tx pgx.Tx, realm, nodeID, owner, actor string) error {
	_, err := tx.Exec(ctx, `WITH interrupted AS (
		UPDATE governance_device_handoffs h SET
		 status=CASE WHEN h.status='accepted' THEN 'failed'
		             WHEN h.source_id=$2 THEN 'cancelled' ELSE 'rejected' END,
		 result=CASE WHEN h.source_id=$2 THEN '发送设备的注册已失效，无法继续交接。'
		             ELSE '接收设备的注册已失效，无法继续交接。' END,
		 updated_at=clock_timestamp()
		FROM governance_device_connections c
		WHERE c.realm=$1 AND c.node_id=$2 AND h.realm=$1 AND h.status IN ('pending','accepted')
		 AND ((h.source_id=$2 AND h.source_owner=$3 AND h.source_key=c.public_key_hash)
		   OR (h.target_id=$2 AND h.target_owner=$3 AND h.target_key=c.public_key_hash))
		RETURNING h.id,h.kind,h.status,h.source_id,h.target_id
	)
	INSERT INTO governance_auth_security_events(realm,user_id,event,detail)
	SELECT $1,$3,'node_updated',jsonb_build_object(
	 'actor',$4::text,'action','handoff_interrupted','node_id',$2,'handoff_id',id,
	 'source_id',source_id,'target_id',target_id,'kind',kind,'status',status)
	FROM interrupted`, realm, nodeID, owner, actor)
	return err
}
