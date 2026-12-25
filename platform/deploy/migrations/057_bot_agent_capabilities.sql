-- Keep governed Bot capability grants consistent with the service startup DDL.
-- Replace the old check before enabling persistent Agent/CI trigger operators.
ALTER TABLE governance_bot_grants DROP CONSTRAINT IF EXISTS governance_bot_grants_capability_check;
ALTER TABLE governance_bot_grants ADD CONSTRAINT governance_bot_grants_capability_check CHECK(capability IN ('delegation.create','computer-use.request','agent.trigger','agent.ci-repair','agent.ci-result'));
