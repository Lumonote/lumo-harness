ALTER TABLE governance_task_scheduling
  ADD COLUMN IF NOT EXISTS delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
  ADD COLUMN IF NOT EXISTS delivery_token UUID,
  ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
