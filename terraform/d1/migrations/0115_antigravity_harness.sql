-- Antigravity harness and personal Google AI subscription accounts.
--
-- Additive only: a session that signs in to Google inside the sandbox has no
-- session_model_provider_auth row, so that table is untouched. Rollback is
-- fix-forward; this migration is never reversed.

-- 1. Widen the harness CHECK on sessions and automations.
-- Replace only the inline-constrained column: rebuilding either parent table
-- would cascade-delete linked rows under D1's enforced foreign keys.
ALTER TABLE sessions ADD COLUMN harness_v2 TEXT NOT NULL DEFAULT 'opencode'
  CHECK (harness_v2 IN ('opencode', 'claude', 'codex', 'antigravity'));
UPDATE sessions SET harness_v2 = harness;
ALTER TABLE sessions DROP COLUMN harness;
ALTER TABLE sessions RENAME COLUMN harness_v2 TO harness;

ALTER TABLE automations ADD COLUMN harness_v2 TEXT NOT NULL DEFAULT 'opencode'
  CHECK (harness_v2 IN ('opencode', 'claude', 'codex', 'antigravity'));
UPDATE automations SET harness_v2 = harness;
ALTER TABLE automations DROP COLUMN harness;
ALTER TABLE automations RENAME COLUMN harness_v2 TO harness;

-- 2. Personal providers (Google) never use the installation-wide default in
--    model_provider_account_defaults: each user has their own default, and it
--    can only name an account that user connected. In-session sign-in does
--    not use model_provider_account_authorizations, so its provider CHECK
--    stays as it is.
CREATE TABLE model_provider_account_user_defaults (
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (provider_account_id, provider)
    REFERENCES model_provider_accounts(id, provider) ON DELETE CASCADE
);

CREATE INDEX idx_model_provider_account_user_defaults_account
  ON model_provider_account_user_defaults(provider_account_id);

-- 3. A personal account is found again by its owner and label (the Google
--    email the CLI reports, which is self-reported and so never an identity
--    across users). Two owners may use the same label; one owner may not hold
--    two live accounts with it, which also settles concurrent first sign-ins.
CREATE UNIQUE INDEX idx_model_provider_accounts_personal_label
  ON model_provider_accounts(provider, created_by, display_name)
  WHERE provider = 'google' AND archived_at IS NULL;

-- 4. An account a sandbox uploads after an in-session sign-in waits for its
--    owner. Anything the harness sends, code in the sandbox can send too, so
--    the upload is stored disabled and names the session it came from. Only
--    that session may read it back until the owner confirms it from the web
--    app, which activates it and clears this column. A plain column keeps the
--    status CHECK, and so the referenced table, as it is.
ALTER TABLE model_provider_accounts ADD COLUMN pending_confirmation_session_id TEXT;

-- 5. The Google address the sandbox reported for a session sign-in. It is
--    unverified, so a pending account is labelled by its session and time and
--    shows this only as a claim. Confirming relabels the account with it.
ALTER TABLE model_provider_accounts ADD COLUMN reported_email TEXT;
