-- Only account identifiers and model selections are stored here, never credentials.
ALTER TABLE automations ADD COLUMN quota_fallback TEXT;
-- Snapshot when claiming the primary session. A non-null original session consumes the fallback.
ALTER TABLE automation_runs ADD COLUMN quota_fallback TEXT;
ALTER TABLE automation_runs ADD COLUMN quota_session_id TEXT;
