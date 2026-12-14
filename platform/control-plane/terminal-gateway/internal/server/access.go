package server

import (
	"context"
	"crypto/rand"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/lumo-harness/platform/terminal-gateway/internal/policy"
)

// CheckOwner receives only identity vetted by Edge and the control-plane middleware.
type CheckOwner func(ctx context.Context, ref, realm, user string) (bool, error)

func PGOwner(pool *pgxpool.Pool) CheckOwner {
	return func(ctx context.Context, ref, realm, user string) (bool, error) {
		var active bool
		err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM session_owners WHERE session_ref=$1 AND realm=$2 AND owner_user_id=$3 AND state='active')`, ref, realm, user).Scan(&active)
		return active, err
	}
}

type connectionIdentity struct {
	ref, realm, user    string
	roles               map[string]bool
	terminal, challenge string
}

func readIdentity(r *http.Request, ref string) (connectionIdentity, bool) {
	id := connectionIdentity{ref: ref, roles: make(map[string]bool)}
	for h, dst := range map[string]*string{"X-Lumo-Realm": &id.realm, "X-Lumo-User": &id.user} {
		raw := r.Header.Values(h)
		if len(raw) != 1 || raw[0] == "" || strings.TrimSpace(raw[0]) != raw[0] || strings.Contains(raw[0], ",") {
			return id, false
		}
		*dst = raw[0]
	}
	if len(r.Header.Values("X-Lumo-Roles")) > 1 {
		return id, false
	}
	for _, role := range strings.Split(r.Header.Get("X-Lumo-Roles"), ",") {
		if role = strings.TrimSpace(role); role != "" {
			id.roles[role] = true
		}
	}
	return id, true
}

func (s *Server) owner(ctx context.Context, id connectionIdentity) (bool, error) {
	if s.opts.CheckOwner == nil {
		return false, errors.New("session access not configured")
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return s.opts.CheckOwner(ctx, id.ref, id.realm, id.user)
}

// A challenge belongs to one reader goroutine on one connection. Rotate it on
// every attempt, including a denial, so neither retries nor reconnects replay it.
func (id *connectionIdentity) claim(msg clientMessage, active bool) (policy.ControlClaim, bool) {
	challenge := id.challenge
	id.challenge = rand.Text()
	if !active || challenge == "" || msg.Challenge != challenge || msg.TerminalID != id.terminal || msg.SessionRef != id.ref || msg.Realm != id.realm || msg.User != id.user || msg.Claimant != id.user || !id.roles[msg.Role] {
		return policy.ControlClaim{}, false
	}
	return policy.ControlClaim{SessionRef: id.ref, TerminalID: id.terminal, Challenge: challenge, IssuedAt: msg.IssuedAt, Claimant: id.user, CredentialKey: policy.CredentialKey{Realm: id.realm, Role: msg.Role, User: id.user}, Signature: msg.Signature}, true
}
