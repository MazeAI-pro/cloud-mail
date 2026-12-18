-- mytada.ai: keep a renamed mailbox's previous address as a receive-only alias.
-- Step 1 of 2, additive. Run exactly once (re-running fails with duplicate column):
--   wrangler d1 execute cloud-mail-mytada --config wrangler-mytada.toml --remote --file migrations/mytada/0001_account_previous_email_column.sql
-- Must stay identical to src/init/previous-email-schema.js (checked by test/previous-email.spec.js).
ALTER TABLE account ADD COLUMN previous_email TEXT;
