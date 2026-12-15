-- B1: cache ad account currency and timezone on the existing channel account.
-- Field names match Appendix E (currency, timezone_name). Null until a fixture
-- or a later sync supplies them. Does not convert amounts.

ALTER TABLE client_channel_accounts
    ADD COLUMN IF NOT EXISTS currency VARCHAR(3),
    ADD COLUMN IF NOT EXISTS timezone_name VARCHAR(64);

COMMENT ON COLUMN client_channel_accounts.currency IS
    'Meta ad account currency (Appendix E field currency). Null until known.';
COMMENT ON COLUMN client_channel_accounts.timezone_name IS
    'Meta ad account IANA timezone (Appendix E field timezone_name). Null until known.';

INSERT INTO schema_migrations (version, description)
VALUES ('2026-12-15-b1-acct-locale', 'client_channel_accounts currency and timezone_name')
ON CONFLICT (version) DO NOTHING;
