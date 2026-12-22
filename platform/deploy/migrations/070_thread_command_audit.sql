-- Claimed work is never made claimable again by elapsed time.
ALTER TABLE thread_commands ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE thread_commands ADD COLUMN IF NOT EXISTS authorization_expires_at TIMESTAMPTZ;
ALTER TABLE thread_commands ADD COLUMN IF NOT EXISTS authorization_blocked BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE thread_commands ADD COLUMN IF NOT EXISTS authorization_revision INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS thread_commands_attention ON thread_commands(realm,owner_user_id,id)
 WHERE state IN ('claimed','failed','completed','waiting','pending');
CREATE TABLE IF NOT EXISTS thread_command_audit (
 seq BIGSERIAL PRIMARY KEY,
 realm TEXT NOT NULL, command_id TEXT NOT NULL, actor TEXT NOT NULL,
 event TEXT NOT NULL, previous_state TEXT NOT NULL, command_state TEXT NOT NULL,
 round_state TEXT NOT NULL DEFAULT '', authorization_revision INTEGER NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY (realm,command_id) REFERENCES thread_commands(realm,id)
);
CREATE INDEX IF NOT EXISTS thread_command_audit_history ON thread_command_audit(realm,command_id,seq);
