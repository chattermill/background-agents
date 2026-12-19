-- Null is off or already consumed. No provider credentials are stored here.
ALTER TABLE sessions ADD COLUMN quota_fallback TEXT;
