-- Antigravity harness and personal Google AI subscription accounts.
--
-- One migration, by the same decision as 0076: the running worker requires
-- exactly one session_model_provider_auth row per subscription provider, so
-- the window between this apply and the worker deploy is an accepted outage
-- for session create/resume and provider-account pages. Rollback is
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

-- 2. Session provider auth gains 'harness_sign_in': no credential is bound and
--    the harness signs in inside the session. The auth_mode CHECK is a table
--    constraint, so the table is rebuilt. Nothing references this table, so
--    dropping it cascades nowhere. The seed trigger on sessions names the
--    table, so it is dropped first and recreated in step 4.
DROP TRIGGER IF EXISTS sessions_seed_legacy_provider_auth;

CREATE TABLE session_model_provider_auth_new (
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  auth_mode TEXT NOT NULL,
  provider_account_id TEXT,
  selection_source TEXT NOT NULL,
  inherited_from_session_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, provider),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (provider_account_id, provider)
    REFERENCES model_provider_accounts(id, provider),
  CHECK (auth_mode IN ('provider_account', 'api_key', 'legacy_scoped_oauth', 'harness_sign_in')),
  CHECK (
    (auth_mode = 'provider_account' AND provider_account_id IS NOT NULL)
    OR (auth_mode IN ('api_key', 'legacy_scoped_oauth', 'harness_sign_in')
      AND provider_account_id IS NULL)
  )
);

INSERT INTO session_model_provider_auth_new
  (session_id, provider, auth_mode, provider_account_id, selection_source,
   inherited_from_session_id, created_at)
SELECT session_id, provider, auth_mode, provider_account_id, selection_source,
       inherited_from_session_id, created_at
FROM session_model_provider_auth;

DROP TABLE session_model_provider_auth;
ALTER TABLE session_model_provider_auth_new RENAME TO session_model_provider_auth;

CREATE INDEX idx_session_model_provider_auth_account
  ON session_model_provider_auth(provider_account_id, created_at)
  WHERE provider_account_id IS NOT NULL;

-- 3. Every existing session gets its Google row. No existing session runs on
--    Antigravity, and Google has no API key, so nothing is bound.
INSERT INTO session_model_provider_auth
  (session_id, provider, auth_mode, provider_account_id, selection_source,
   inherited_from_session_id, created_at)
SELECT sessions.id, 'google', 'harness_sign_in', NULL, 'legacy_migration', NULL,
       sessions.created_at
FROM sessions
WHERE NOT EXISTS (
  SELECT 1 FROM session_model_provider_auth existing
  WHERE existing.session_id = sessions.id AND existing.provider = 'google'
);

-- 4. The seed trigger now writes four rows. The control plane upserts over
--    them at create with the resolved selections.
CREATE TRIGGER sessions_seed_legacy_provider_auth
AFTER INSERT ON sessions
BEGIN
  INSERT INTO session_model_provider_auth
    (session_id, provider, auth_mode, selection_source, created_at)
  VALUES (NEW.id, 'openai', 'legacy_scoped_oauth', 'legacy_migration', NEW.created_at);
  INSERT INTO session_model_provider_auth
    (session_id, provider, auth_mode, selection_source, created_at)
  VALUES (NEW.id, 'xai', 'legacy_scoped_oauth', 'legacy_migration', NEW.created_at);
  INSERT INTO session_model_provider_auth
    (session_id, provider, auth_mode, selection_source, created_at)
  VALUES (NEW.id, 'anthropic', 'api_key', 'legacy_migration', NEW.created_at);
  INSERT INTO session_model_provider_auth
    (session_id, provider, auth_mode, selection_source, created_at)
  VALUES (NEW.id, 'google', 'harness_sign_in', 'legacy_migration', NEW.created_at);
END;

-- 5. Personal providers (Google) never use the installation-wide default in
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

-- 6. A personal account is found again by its owner and label (the Google
--    email the CLI reports, which is self-reported and so never an identity
--    across users). Two owners may use the same label; one owner may not hold
--    two live accounts with it, which also settles concurrent first sign-ins.
CREATE UNIQUE INDEX idx_model_provider_accounts_personal_label
  ON model_provider_accounts(provider, created_by, display_name)
  WHERE provider = 'google' AND archived_at IS NULL;

-- 7. An account a sandbox uploads after an in-session sign-in waits for its
--    owner. Anything the harness sends, code in the sandbox can send too, so
--    the upload is stored disabled and names the session it came from. Only
--    that session may read it back until the owner confirms it from the web
--    app, which activates it and clears this column. A plain column keeps the
--    status CHECK, and so the referenced table, as it is.
ALTER TABLE model_provider_accounts ADD COLUMN pending_confirmation_session_id TEXT;

-- 8. The Google address the sandbox reported for a session sign-in. It is
--    unverified, so a pending account is labelled by its session and time and
--    shows this only as a claim. Confirming relabels the account with it.
ALTER TABLE model_provider_accounts ADD COLUMN reported_email TEXT;
