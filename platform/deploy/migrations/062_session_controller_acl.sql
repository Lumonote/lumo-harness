-- Shared, explicit per-session controller grants used by the session-control OPA input.
CREATE TABLE IF NOT EXISTS session_controllers (
  session_ref TEXT NOT NULL,
  user_id TEXT NOT NULL,
  commands TEXT[] NOT NULL,
  PRIMARY KEY (session_ref, user_id)
);
