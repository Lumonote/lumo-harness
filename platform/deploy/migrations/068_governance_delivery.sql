CREATE TABLE IF NOT EXISTS governance_delivery_turns (
 realm TEXT PRIMARY KEY, last_served TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);
CREATE INDEX IF NOT EXISTS governance_delivery_ready_by_realm
 ON governance_task_scheduling(realm,next_attempt_at,run_id) WHERE delivered_at IS NULL;
INSERT INTO governance_delivery_turns(realm)
 SELECT DISTINCT realm FROM governance_task_scheduling WHERE delivered_at IS NULL
 ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION governance_enqueue_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO governance_delivery_turns(realm) VALUES(NEW.realm) ON CONFLICT DO NOTHING;
 PERFORM pg_notify('lumo_governance_run_ready','');
 RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER governance_wake_delivery AFTER INSERT ON governance_task_scheduling
 FOR EACH ROW WHEN (NEW.delivered_at IS NULL) EXECUTE FUNCTION governance_enqueue_delivery();
