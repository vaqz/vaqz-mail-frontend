-- Hotmail / Outlook forwarding manager.
-- Additive only: creates three new tables and their indexes. No existing table, column or row
-- is changed, so Gmail Connect data is untouched. Times in these tables are milliseconds.

CREATE TABLE IF NOT EXISTS ms_accounts (
  id TEXT PRIMARY KEY,
  ms_user_id TEXT NOT NULL UNIQUE,              -- Microsoft account id; one row per account
  email TEXT NOT NULL,
  display_name TEXT,
  encrypted_access_token TEXT NOT NULL,         -- AES-256-GCM, never returned by the API
  encrypted_refresh_token TEXT NOT NULL,
  token_expiry INTEGER,
  scope TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reauthorize')),
  forwarding_desired INTEGER NOT NULL DEFAULT 1 CHECK (forwarding_desired IN (0,1)),
  forwarding_state TEXT NOT NULL DEFAULT 'pending' CHECK (forwarding_state IN ('pending','on','off','error','blocked')),
  rule_id TEXT,                                 -- id of the Outlook inbox rule this app manages
  last_error TEXT,
  last_note TEXT,
  apply_attempts INTEGER NOT NULL DEFAULT 0,
  last_applied_at INTEGER,
  last_checked_at INTEGER,
  lock_until INTEGER,
  connected_by TEXT,
  connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ms_accounts_apply ON ms_accounts(status, forwarding_desired, forwarding_state);
CREATE INDEX IF NOT EXISTS idx_ms_accounts_checked ON ms_accounts(status, last_checked_at);
CREATE INDEX IF NOT EXISTS idx_ms_accounts_email ON ms_accounts(email);

CREATE TABLE IF NOT EXISTS ms_oauth_states (
  state_hash TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ms_oauth_states_expiry ON ms_oauth_states(expires_at);

-- master_forwarding ('on'|'off'), app_error (last Microsoft app credential problem)
CREATE TABLE IF NOT EXISTS ms_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
