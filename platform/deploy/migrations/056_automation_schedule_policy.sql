-- The stop boundary is exclusive. Existing attempts can still settle.
ALTER TABLE project_automations ADD COLUMN IF NOT EXISTS stop_at TIMESTAMPTZ;
ALTER TABLE project_automations ADD COLUMN IF NOT EXISTS notification_policy TEXT NOT NULL DEFAULT 'attention' CHECK (notification_policy IN ('attention','all','none'));
