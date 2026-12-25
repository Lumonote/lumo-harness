-- Legacy events without an authoritative realm remain platform-only. The ledger
-- may be provisioned later by either writer when bootstrapping a new database.
ALTER TABLE IF EXISTS usage_ledger ADD COLUMN IF NOT EXISTS realm TEXT;
DO $$
BEGIN
  IF to_regclass('usage_ledger') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS usage_ledger_realm_tokens_ts_idx
      ON usage_ledger (realm, ts DESC) WHERE cost_type = 'llm.tokens';
  END IF;
END $$;
