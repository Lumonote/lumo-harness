-- Extend the existing latest-attempt pointer with the small set of measures
-- needed by the dashboard. Never cache access decisions, free text or flags
-- such as "overdue" that can change without an append.
ALTER TABLE governance_progress_heads
 ADD COLUMN IF NOT EXISTS run_created_at TIMESTAMPTZ,
 ADD COLUMN IF NOT EXISTS checkpoint_status TEXT,
 ADD COLUMN IF NOT EXISTS checkpoint_at TIMESTAMPTZ,
 ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION governance_refresh_progress_facts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 SELECT r.created_at,p.payload->>'status',(p.payload->>'updated_at')::timestamptz,
        (p.payload->>'due_at')::timestamptz
 INTO NEW.run_created_at, NEW.checkpoint_status, NEW.checkpoint_at, NEW.due_at
 FROM governance_task_runs r
 LEFT JOIN governance_task_progress p ON p.realm=r.realm AND p.task_id=r.task_id
   AND p.run_id=r.id AND p.revision=NEW.revision
 WHERE r.realm=NEW.realm AND r.task_id=NEW.task_id AND r.id=NEW.run_id;
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER governance_progress_measures
 BEFORE INSERT OR UPDATE OF run_id,revision ON governance_progress_heads
 FOR EACH ROW EXECUTE FUNCTION governance_refresh_progress_facts();

-- Each replica executes the startup schema. Only run the migration backfill
-- once, while the new trigger and the source rows share the schema lock.
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='governance_progress_heads'::regclass
                AND attname='run_created_at' AND attnotnull) THEN
  UPDATE governance_progress_heads h SET run_created_at=r.created_at,
    checkpoint_status=p.payload->>'status',checkpoint_at=(p.payload->>'updated_at')::timestamptz,
    due_at=(p.payload->>'due_at')::timestamptz
  FROM governance_progress_heads old JOIN governance_task_runs r
    ON r.realm=old.realm AND r.task_id=old.task_id AND r.id=old.run_id
  LEFT JOIN governance_task_progress p ON p.realm=old.realm AND p.task_id=old.task_id
    AND p.run_id=old.run_id AND p.revision=old.revision
  WHERE h.realm=old.realm AND h.task_id=old.task_id;
  ALTER TABLE governance_progress_heads ALTER COLUMN run_created_at SET NOT NULL;
 END IF;
END $$;
