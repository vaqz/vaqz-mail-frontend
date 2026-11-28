-- Gmail Connect initial schema
CREATE TABLE IF NOT EXISTS connected_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  encrypted_access_token TEXT NOT NULL,
  encrypted_refresh_token TEXT NOT NULL,
  token_expiry INTEGER,
  scope TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','reauthorize','paused')),
  connected_by TEXT,
  connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_sync_at TEXT,
  last_sync_result TEXT,
  last_error TEXT,
  sync_cursor INTEGER,
  sync_lock_until INTEGER,
  messages_forwarded INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS synced_messages (
  account_id TEXT NOT NULL,
  gmail_message_id TEXT NOT NULL,
  internal_date INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('sending','sent','retry','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (account_id, gmail_message_id),
  FOREIGN KEY (account_id) REFERENCES connected_accounts(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_synced_messages_status ON synced_messages(status, updated_at);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states(expires_at);
