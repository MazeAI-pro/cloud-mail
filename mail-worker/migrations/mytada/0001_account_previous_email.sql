-- mytada.ai: keep a renamed mailbox's previous address as a receive-only alias
-- and never reassign it. Additive only; apply once with
--   wrangler d1 execute cloud-mail-mytada --config wrangler-mytada.toml --remote --file migrations/mytada/0001_account_previous_email.sql
-- BEFORE deploying the worker that reads account.previous_email.
-- Must stay identical to src/init/previous-email-schema.js (checked by test/previous-email.spec.js).
ALTER TABLE account ADD COLUMN previous_email TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_account_previous_email_nocase ON account (previous_email COLLATE NOCASE);
CREATE TRIGGER IF NOT EXISTS trg_account_email_not_previous_insert BEFORE INSERT ON account
WHEN EXISTS (SELECT 1 FROM account WHERE previous_email = NEW.email COLLATE NOCASE)
BEGIN SELECT RAISE(ABORT, 'RETIRED_MAILBOX_ADDRESS'); END;
CREATE TRIGGER IF NOT EXISTS trg_account_email_not_previous_update BEFORE UPDATE OF email ON account
WHEN EXISTS (SELECT 1 FROM account WHERE previous_email = NEW.email COLLATE NOCASE AND account_id <> NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'RETIRED_MAILBOX_ADDRESS'); END;
CREATE TRIGGER IF NOT EXISTS trg_account_previous_email_unused BEFORE UPDATE OF previous_email ON account
WHEN NEW.previous_email IS NOT NULL AND EXISTS (SELECT 1 FROM account WHERE email = NEW.previous_email COLLATE NOCASE AND account_id <> NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'RETIRED_MAILBOX_ADDRESS'); END;
