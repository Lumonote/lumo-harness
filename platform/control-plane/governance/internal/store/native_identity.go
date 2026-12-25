package store

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	authcrypto "github.com/lumo-harness/platform/governance/internal/auth"
)

const nativeIdentityDDL = `
CREATE TABLE IF NOT EXISTS governance_native_login_flows (
 id TEXT PRIMARY KEY, realm TEXT NOT NULL, origin TEXT NOT NULL, window_id TEXT NOT NULL,
 redirect_uri TEXT NOT NULL, state TEXT NOT NULL, challenge TEXT NOT NULL, config_hash TEXT NOT NULL,
 browser_hash TEXT NOT NULL DEFAULT '', session_hash TEXT NOT NULL DEFAULT '', code_hash TEXT UNIQUE,
 expires_at TIMESTAMPTZ NOT NULL, bound BOOLEAN NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS governance_native_sessions (
 session_id TEXT PRIMARY KEY, realm TEXT NOT NULL, origin TEXT NOT NULL, window_id TEXT NOT NULL,
 refresh_hash TEXT UNIQUE NOT NULL, config_hash TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS governance_native_flow_expiry ON governance_native_login_flows(expires_at);
`
const NativeAccessTTL = 15 * time.Minute
const NativeRefreshTTL = 30 * 24 * time.Hour

type NativeLoginRequest struct {
	Realm       string `json:"realm"`
	Origin      string `json:"origin"`
	WindowID    string `json:"window_id"`
	RedirectURI string `json:"redirect_uri"`
	State       string `json:"state"`
	Challenge   string `json:"challenge"`
}
type NativeLoginFlow struct {
	ID        string `json:"id"`
	ExpiresIn int    `json:"expires_in"`
}
type NativeTokenRequest struct {
	Realm        string `json:"realm"`
	Origin       string `json:"origin"`
	WindowID     string `json:"window_id"`
	Code         string `json:"code"`
	Verifier     string `json:"verifier"`
	RefreshToken string `json:"refresh_token"`
}
type NativeTokenResult struct {
	Token            string        `json:"token"`
	RefreshToken     string        `json:"refresh_token"`
	ExpiresAt        time.Time     `json:"expires_at"`
	RefreshExpiresAt time.Time     `json:"refresh_expires_at"`
	Principal        AuthPrincipal `json:"principal"`
}

func nativeOpaque(value string) bool {
	if len(value) != 43 {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(value)
	return err == nil && len(raw) == 32
}
func NativeOrigin(raw string) bool {
	u, e := url.Parse(raw)
	if e != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Path != "" {
		return false
	}
	return u.Scheme == "https" || (u.Scheme == "http" && (u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost" || u.Hostname() == "::1"))
}
func validNativeRedirect(raw string) bool {
	u, e := url.Parse(raw)
	if e != nil {
		return false
	}
	port, e := strconv.Atoi(u.Port())
	return e == nil && port > 0 && port <= 65535 && u.Scheme == "http" && u.Hostname() == "127.0.0.1" && u.Port() != "" && u.Port() != "0" && u.User == nil && u.Path == "/lumo-native/callback" && u.RawPath == "" && u.RawQuery == "" && u.Fragment == "" && !u.ForceQuery
}
func (s *Store) PrepareNativeLogin(ctx context.Context, in NativeLoginRequest, configHash string) (NativeLoginFlow, error) {
	if !NativeOrigin(in.Origin) || !validNativeRedirect(in.RedirectURI) || !nativeOpaque(in.State) || !nativeOpaque(in.Challenge) || len(in.WindowID) < 1 || len(in.WindowID) > 160 || strings.ContainsAny(in.WindowID, "\x00\r\n") || s.oidcProviders[in.Realm] == "" {
		return NativeLoginFlow{}, ErrBadRequest
	}
	id, err := authcrypto.RandomToken(32)
	if err != nil {
		return NativeLoginFlow{}, err
	}
	if _, err = s.pool.Exec(ctx, `DELETE FROM governance_auth_sessions WHERE token_hash IN (SELECT session_hash FROM governance_native_login_flows WHERE expires_at<=now()); DELETE FROM governance_native_login_flows WHERE expires_at<=now(); DELETE FROM governance_native_sessions n WHERE expires_at<=now() OR NOT EXISTS(SELECT 1 FROM governance_auth_sessions s WHERE s.session_id=n.session_id)`); err != nil {
		return NativeLoginFlow{}, err
	}
	_, err = s.pool.Exec(ctx, `INSERT INTO governance_native_login_flows(id,realm,origin,window_id,redirect_uri,state,challenge,config_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '5 minutes')`, id, in.Realm, in.Origin, in.WindowID, in.RedirectURI, in.State, in.Challenge, configHash)
	return NativeLoginFlow{ID: id, ExpiresIn: 300}, err
}
func (s *Store) BindNativeLogin(ctx context.Context, id, realm, origin, browser, configHash string) error {
	if !nativeOpaque(id) || !nativeOpaque(browser) {
		return ErrInvalidLogin
	}
	tag, err := s.pool.Exec(ctx, `UPDATE governance_native_login_flows SET bound=true,browser_hash=$5 WHERE id=$1 AND realm=$2 AND origin=$3 AND config_hash=$4 AND expires_at>now() AND NOT bound`, id, realm, origin, configHash, authcrypto.TokenHash(browser))
	if err == nil && tag.RowsAffected() != 1 {
		return ErrInvalidLogin
	}
	return err
}
func (s *Store) CompleteNativeBrowser(ctx context.Context, id, realm, origin, browser, token, configHash string) (string, error) {
	principal, err := s.Session(ctx, token)
	if err != nil || principal.Realm != realm || principal.AuthMethod != "oidc" {
		return "", ErrInvalidLogin
	}
	code, err := authcrypto.RandomToken(32)
	if err != nil {
		return "", err
	}
	var redirect, state string
	err = s.pool.QueryRow(ctx, `UPDATE governance_native_login_flows SET code_hash=$6,session_hash=$7 WHERE id=$1 AND realm=$2 AND origin=$3 AND config_hash=$4 AND browser_hash=$5 AND bound AND code_hash IS NULL AND expires_at>now() RETURNING redirect_uri,state`, id, realm, origin, configHash, authcrypto.TokenHash(browser), authcrypto.TokenHash(code), authcrypto.TokenHash(token)).Scan(&redirect, &state)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrInvalidLogin
	}
	if err != nil {
		return "", err
	}
	u, _ := url.Parse(redirect)
	q := u.Query()
	q.Set("code", code)
	q.Set("state", state)
	u.RawQuery = q.Encode()
	return u.String(), nil
}
func (s *Store) ExchangeNativeLogin(ctx context.Context, in NativeTokenRequest, configHash, clientIP string) (NativeTokenResult, error) {
	if !nativeOpaque(in.Code) || !nativeOpaque(in.Verifier) || !NativeOrigin(in.Origin) {
		return NativeTokenResult{}, ErrInvalidLogin
	}
	digest := sha256.Sum256([]byte(in.Verifier))
	challenge := base64.RawURLEncoding.EncodeToString(digest[:])
	tx, err := s.beginOrganizationChange(ctx, in.Realm)
	if err != nil {
		return NativeTokenResult{}, err
	}
	defer tx.Rollback(ctx)
	var sourceHash string
	err = tx.QueryRow(ctx, `DELETE FROM governance_native_login_flows WHERE code_hash=$1 AND realm=$2 AND origin=$3 AND window_id=$4 AND challenge=$5 AND config_hash=$6 AND expires_at>now() RETURNING session_hash`, authcrypto.TokenHash(in.Code), in.Realm, in.Origin, in.WindowID, challenge, configHash).Scan(&sourceHash)
	if errors.Is(err, pgx.ErrNoRows) {
		return NativeTokenResult{}, ErrInvalidLogin
	}
	if err != nil {
		return NativeTokenResult{}, err
	}
	var user, issuer string
	err = tx.QueryRow(ctx, `SELECT s.user_id,s.oidc_issuer FROM governance_auth_sessions s JOIN governance_users u ON u.realm=s.realm AND u.id=s.user_id AND u.status='active' JOIN governance_auth_oidc_identities i ON i.realm=s.realm AND i.user_id=s.user_id AND i.issuer=s.oidc_issuer AND i.enabled WHERE s.token_hash=$1 AND s.realm=$2 AND s.expires_at>clock_timestamp() AND s.oidc_issuer=$3 FOR SHARE OF s,u,i`, sourceHash, in.Realm, s.oidcProviders[in.Realm]).Scan(&user, &issuer)
	if errors.Is(err, pgx.ErrNoRows) {
		return NativeTokenResult{}, ErrInvalidLogin
	}
	if err != nil {
		return NativeTokenResult{}, err
	}
	out, err := nativeTokens()
	if err != nil {
		return out, err
	}
	var sessionID string
	err = tx.QueryRow(ctx, `INSERT INTO governance_auth_sessions(token_hash,realm,user_id,client_ip,expires_at,oidc_issuer) VALUES($1,$2,$3,$4,$5,$6) RETURNING session_id`, authcrypto.TokenHash(out.Token), in.Realm, user, clientIP, out.ExpiresAt, issuer).Scan(&sessionID)
	if err != nil {
		return out, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO governance_native_sessions(session_id,realm,origin,window_id,refresh_hash,config_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)`, sessionID, in.Realm, in.Origin, in.WindowID, authcrypto.TokenHash(out.RefreshToken), configHash, out.RefreshExpiresAt)
	if err != nil {
		return out, err
	}
	if _, err = tx.Exec(ctx, `DELETE FROM governance_auth_sessions WHERE token_hash=$1`, sourceHash); err != nil {
		return out, err
	}
	if err = recordUserAdminEvent(ctx, tx, in.Realm, user, "oidc_login", user, map[string]any{"native": true, "session_id": sessionID, "origin": in.Origin}); err != nil {
		return out, err
	}
	if err = tx.Commit(ctx); err != nil {
		return out, err
	}
	out.Principal, err = s.Session(ctx, out.Token)
	return out, err
}
func nativeTokens() (NativeTokenResult, error) {
	out := NativeTokenResult{ExpiresAt: time.Now().UTC().Add(NativeAccessTTL), RefreshExpiresAt: time.Now().UTC().Add(NativeRefreshTTL)}
	var err error
	out.Token, err = authcrypto.RandomToken(32)
	if err != nil {
		return out, err
	}
	out.RefreshToken, err = authcrypto.RandomToken(32)
	return out, err
}
func (s *Store) RefreshNativeLogin(ctx context.Context, in NativeTokenRequest, configHash string) (NativeTokenResult, error) {
	if !nativeOpaque(in.RefreshToken) || !NativeOrigin(in.Origin) {
		return NativeTokenResult{}, ErrInvalidLogin
	}
	tx, err := s.beginOrganizationChange(ctx, in.Realm)
	if err != nil {
		return NativeTokenResult{}, err
	}
	defer tx.Rollback(ctx)
	var sessionID string
	var expires time.Time
	err = tx.QueryRow(ctx, `SELECT n.session_id,n.expires_at FROM governance_native_sessions n JOIN governance_auth_sessions s ON s.session_id=n.session_id AND s.realm=n.realm JOIN governance_users u ON u.realm=s.realm AND u.id=s.user_id AND u.status='active' JOIN governance_auth_oidc_identities i ON i.realm=s.realm AND i.user_id=s.user_id AND i.issuer=s.oidc_issuer AND i.enabled WHERE n.refresh_hash=$1 AND n.realm=$2 AND n.origin=$3 AND n.window_id=$4 AND n.config_hash=$5 AND n.expires_at>clock_timestamp() AND s.oidc_issuer=$6 FOR UPDATE OF n,s FOR SHARE OF u,i`, authcrypto.TokenHash(in.RefreshToken), in.Realm, in.Origin, in.WindowID, configHash, s.oidcProviders[in.Realm]).Scan(&sessionID, &expires)
	if errors.Is(err, pgx.ErrNoRows) {
		return NativeTokenResult{}, ErrInvalidLogin
	}
	if err != nil {
		return NativeTokenResult{}, err
	}
	out, err := nativeTokens()
	if err != nil {
		return out, err
	}
	out.RefreshExpiresAt = expires
	if out.ExpiresAt.After(expires) {
		out.ExpiresAt = expires
	}
	if _, err = tx.Exec(ctx, `UPDATE governance_auth_sessions SET token_hash=$2,expires_at=$3,last_seen_at=now() WHERE session_id=$1`, sessionID, authcrypto.TokenHash(out.Token), out.ExpiresAt); err != nil {
		return out, err
	}
	if _, err = tx.Exec(ctx, `UPDATE governance_native_sessions SET refresh_hash=$2 WHERE session_id=$1`, sessionID, authcrypto.TokenHash(out.RefreshToken)); err != nil {
		return out, err
	}
	if err = tx.Commit(ctx); err != nil {
		return out, err
	}
	out.Principal, err = s.Session(ctx, out.Token)
	return out, err
}
func (s *Store) RevokeNativeLogin(ctx context.Context, in NativeTokenRequest) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM governance_auth_sessions s USING governance_native_sessions n WHERE s.session_id=n.session_id AND n.realm=$1 AND n.origin=$2 AND n.window_id=$3 AND n.refresh_hash=$4`, in.Realm, in.Origin, in.WindowID, authcrypto.TokenHash(in.RefreshToken))
	return err
}
