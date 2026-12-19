-- Only opted-in manual/event runs need the original requester or rendered prompt.
ALTER TABLE automation_runs ADD COLUMN quota_context TEXT;
