CREATE TABLE IF NOT EXISTS terminal_presence (
 session_ref TEXT NOT NULL, terminal_id TEXT NOT NULL, generation TEXT NOT NULL,
 kind TEXT NOT NULL, renderers JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
 PRIMARY KEY (session_ref, terminal_id)
);
CREATE INDEX IF NOT EXISTS terminal_presence_expiry_idx ON terminal_presence (expires_at);
