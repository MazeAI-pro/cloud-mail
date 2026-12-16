-- Step 2 of 2: unique index and triggers that never let a previous address be reassigned.
-- Idempotent (IF NOT EXISTS); safe to re-run if a remote apply stops part-way. Apply BEFORE deploying the worker.
--   wrangler d1 execute cloud-mail-mytada --config wrangler-mytada.toml --remote --file migrations/mytada/0002_account_previous_email_guards.sql
-- Must stay identical to src/init/previous-email-schema.js (checked by test/previous-email.spec.js).
CREATE UNIQUE INDEX IF NOT EXISTS idx_account_previous_email_nocase ON account (previous_email COLLATE NOCASE);
CREATE TRIGGER IF NOT EXISTS trg_account_email_not_previous_insert BEFORE INSERT ON account
WHEN EXISTS (SELECT 1 FROM account WHERE previous_email = NEW.email COLLATE NOCASE)
OR (NEW.previous_email IS NOT NULL AND EXISTS (SELECT 1 FROM account WHERE email = NEW.previous_email COLLATE NOCASE))
BEGIN SELECT RAISE(ABORT, 'RETIRED_MAILBOX_ADDRESS'); END;
CREATE TRIGGER IF NOT EXISTS trg_account_email_not_previous_update BEFORE UPDATE OF email ON account
WHEN EXISTS (SELECT 1 FROM account WHERE previous_email = NEW.email COLLATE NOCASE AND account_id <> NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'RETIRED_MAILBOX_ADDRESS'); END;
CREATE TRIGGER IF NOT EXISTS trg_account_previous_email_guard BEFORE UPDATE OF previous_email ON account
WHEN (OLD.previous_email IS NOT NULL AND NEW.previous_email IS NOT OLD.previous_email)
OR (NEW.previous_email IS NOT NULL AND EXISTS (SELECT 1 FROM account WHERE email = NEW.previous_email COLLATE NOCASE AND account_id <> NEW.account_id))
BEGIN SELECT RAISE(ABORT, 'RETIRED_MAILBOX_ADDRESS'); END;
CREATE TRIGGER IF NOT EXISTS trg_account_previous_email_no_delete BEFORE DELETE ON account
WHEN OLD.previous_email IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'RETIRED_MAILBOX_ADDRESS'); END;
