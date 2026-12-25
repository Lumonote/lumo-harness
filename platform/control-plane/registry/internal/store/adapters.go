package store

import (
	"context"
	"encoding/json"
	"github.com/lumo-harness/platform/registry/internal/adapters"
)

const adapterDDL = `CREATE TABLE IF NOT EXISTS registry_adapters (
 realm TEXT NOT NULL, node_id TEXT NOT NULL, adapter_id TEXT NOT NULL,
 manifest JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
 PRIMARY KEY(realm,node_id,adapter_id)
);
CREATE INDEX IF NOT EXISTS registry_adapters_expiry ON registry_adapters(expires_at);`

func (s *Store) UpsertAdapter(ctx context.Context, r adapters.Registration) (adapters.Registration, error) {
	if err := r.Validate(); err != nil {
		return r, err
	}
	raw, err := json.Marshal(r.Manifest)
	if err != nil {
		return r, err
	}
	err = s.pool.QueryRow(ctx, `INSERT INTO registry_adapters(realm,node_id,adapter_id,manifest,expires_at)
 VALUES($1,$2,$3,$4,clock_timestamp()+interval '5 minutes')
 ON CONFLICT(realm,node_id,adapter_id) DO UPDATE SET manifest=EXCLUDED.manifest,expires_at=EXCLUDED.expires_at
 RETURNING expires_at`, r.Realm, r.NodeID, r.Manifest.ID, raw).Scan(&r.ExpiresAt)
	return r, err
}
func (s *Store) Adapters(ctx context.Context, realm string) ([]adapters.Registration, error) {
	rows, err := s.pool.Query(ctx, `SELECT realm,node_id,manifest,expires_at FROM registry_adapters WHERE expires_at>clock_timestamp() AND ($1='' OR realm=$1) ORDER BY realm,node_id,adapter_id LIMIT 4096`, realm)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []adapters.Registration{}
	for rows.Next() {
		var r adapters.Registration
		var raw []byte
		if err := rows.Scan(&r.Realm, &r.NodeID, &raw, &r.ExpiresAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(raw, &r.Manifest); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
