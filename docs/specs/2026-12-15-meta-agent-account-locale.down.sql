-- Reverse B1 account locale columns. Drops only the columns this migration added.

ALTER TABLE client_channel_accounts
    DROP COLUMN IF EXISTS timezone_name,
    DROP COLUMN IF EXISTS currency;

DELETE FROM schema_migrations
WHERE version = '2026-12-15-b1-acct-locale';
