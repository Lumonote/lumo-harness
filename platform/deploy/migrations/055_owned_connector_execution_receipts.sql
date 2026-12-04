-- Link owner-approved receipts to the durable external-effect execution ledger.
-- Existing receipts remain unlinked until the gateway recovers their execution.
ALTER TABLE owned_connector_receipts ADD COLUMN IF NOT EXISTS execution_id TEXT NOT NULL DEFAULT '';
