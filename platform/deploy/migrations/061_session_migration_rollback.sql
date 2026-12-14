-- Only pending checkpoints block the source. Deadlines use the database clock.
ALTER TABLE session_migrations ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE session_migrations ADD COLUMN IF NOT EXISTS rolled_back_at TIMESTAMPTZ;
UPDATE session_migrations SET expires_at=created_at+interval '10 minutes' WHERE expires_at IS NULL;
ALTER TABLE session_migrations ALTER COLUMN expires_at SET DEFAULT (clock_timestamp()+interval '10 minutes');
ALTER TABLE session_migrations ALTER COLUMN expires_at SET NOT NULL;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='session_migrations'::regclass AND conname='session_migrations_state_v2') THEN
  ALTER TABLE session_migrations DROP CONSTRAINT IF EXISTS session_migrations_state_check;
  ALTER TABLE session_migrations ADD CONSTRAINT session_migrations_state_v2 CHECK(state IN ('checkpointed','activated','aborted','expired'));
 END IF;
END $$;
CREATE INDEX IF NOT EXISTS session_migrations_expiry_idx ON session_migrations(expires_at) WHERE state='checkpointed';
