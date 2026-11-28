CREATE TABLE IF NOT EXISTS connected_accounts (
 id TEXT PRIMARY KEY,
 email TEXT NOT NULL UNIQUE,
 encrypted_access_token TEXT NOT NULL,
 encrypted_refresh_token TEXT NOT NULL,
 token_expiry INTEGER,
 connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 last_sync_at TEXT,
 sync_cursor TEXT,
 status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS synced_messages (
 account_id TEXT NOT NULL,
 gmail_message_id TEXT NOT NULL,
 synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(account_id,gmail_message_id)
);