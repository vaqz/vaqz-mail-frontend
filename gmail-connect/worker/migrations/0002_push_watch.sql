-- Gmail push notifications (users.watch): per-account watch state.
-- Recovered from production: the original file was applied to D1 on 2026-11-28 17:09 UTC but
-- never committed. Reconstructed from the live schema; applying 0001 + 0002 produces a
-- connected_accounts definition identical to the one stored in production.
ALTER TABLE connected_accounts ADD COLUMN watch_expiration INTEGER;
ALTER TABLE connected_accounts ADD COLUMN watch_error TEXT;
