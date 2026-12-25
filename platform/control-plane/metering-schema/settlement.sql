-- F06/F18 canonical schema. Both Go embed and TS read this one file.
CREATE TABLE IF NOT EXISTS llm_meter_intents (
  id TEXT PRIMARY KEY,
  context JSONB NOT NULL,
  trace_id TEXT NOT NULL,
  logical_model TEXT NOT NULL,
  actual_model TEXT NOT NULL,
  deployment_id TEXT NOT NULL,
  rate_in NUMERIC(20,6),
  rate_out NUMERIC(20,6),
  strict BOOLEAN NOT NULL DEFAULT false,
  reserved_tokens BIGINT NOT NULL DEFAULT 0 CHECK(reserved_tokens >= 0),
  reserved_cents NUMERIC(20,8) NOT NULL DEFAULT 0 CHECK(reserved_cents >= 0),
  phase TEXT NOT NULL DEFAULT 'prepared' CHECK(phase IN ('prepared','dispatched','pending','settled','released')),
  usage_state TEXT NOT NULL DEFAULT 'unknown' CHECK(usage_state IN ('unknown','estimated','known')),
  upstream_request_id TEXT NOT NULL DEFAULT '',
  observed JSONB,
  settlement JSONB,
  evidence TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS llm_meter_pending_idx ON llm_meter_intents(created_at,id) WHERE phase IN ('prepared','dispatched','pending');
CREATE INDEX IF NOT EXISTS llm_meter_scope_idx ON llm_meter_intents((context->>'sessionRef')) WHERE strict AND phase IN ('prepared','dispatched','pending');
CREATE TABLE IF NOT EXISTS llm_native_circuits (
 id TEXT PRIMARY KEY,
 failures INTEGER NOT NULL DEFAULT 0,
 circuit_until TIMESTAMPTZ
);

ALTER TABLE llm_meter_intents ADD COLUMN IF NOT EXISTS prepared_expires_at TIMESTAMPTZ NOT NULL DEFAULT (now()+interval '2 minutes');
ALTER TABLE llm_meter_intents ADD COLUMN IF NOT EXISTS scope_ref TEXT;
UPDATE llm_meter_intents SET scope_ref=context->>'sessionRef' WHERE scope_ref IS NULL;
CREATE INDEX IF NOT EXISTS llm_meter_prepared_expiry_idx ON llm_meter_intents(prepared_expires_at) WHERE phase='prepared';
CREATE INDEX IF NOT EXISTS llm_meter_pool_idx ON llm_meter_intents(scope_ref) WHERE strict AND phase IN ('prepared','dispatched','pending');
CREATE TABLE IF NOT EXISTS llm_meter_delegations (
 id TEXT PRIMARY KEY,
 realm TEXT NOT NULL,
 parent_session TEXT NOT NULL,
 child_session TEXT NOT NULL,
 attribution JSONB NOT NULL,
 expires_at TIMESTAMPTZ NOT NULL DEFAULT now()+interval '10 minutes',
 adopted_at TIMESTAMPTZ,
 UNIQUE(realm,child_session)
);
ALTER TABLE llm_meter_delegations ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
ALTER TABLE llm_meter_delegations ADD COLUMN IF NOT EXISTS parent_id TEXT REFERENCES llm_meter_delegations(id);
-- Kept separate from the parent budget chain. Recovery retries use the same
-- successor after a coordinator crash between issuance and mailbox update.
ALTER TABLE llm_meter_delegations ADD COLUMN IF NOT EXISTS replacement_id TEXT REFERENCES llm_meter_delegations(id);
CREATE UNIQUE INDEX IF NOT EXISTS llm_meter_child_session_idx ON llm_meter_delegations(child_session);
ALTER TABLE llm_native_circuits ADD COLUMN IF NOT EXISTS latency_ms DOUBLE PRECISION;

ALTER TABLE llm_meter_intents ADD COLUMN IF NOT EXISTS realm TEXT NOT NULL DEFAULT '';
-- Token budgets are independent of whether a monetary quote is available.
-- NULL means not accounted; zero is an explicitly accounted zero observation.
ALTER TABLE llm_meter_intents ADD COLUMN IF NOT EXISTS accounted_tokens BIGINT CHECK(accounted_tokens>=0);
