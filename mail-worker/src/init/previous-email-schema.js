// A renamed managed mailbox keeps its previous address as a receive-only alias.
// The address is never released: these constraints stop every insert/update/delete
// path (managed API, admin UI, registration) from making it assignable again.
export const RETIRED_ADDRESS_ERROR = 'RETIRED_MAILBOX_ADDRESS';

export const PREVIOUS_EMAIL_COLUMN_SQL = 'ALTER TABLE account ADD COLUMN previous_email TEXT';

// Index and trigger names, checked by the mytada readiness probe.
export const PREVIOUS_EMAIL_OBJECT_NAMES = [
  'idx_account_previous_email_nocase',
  'trg_account_email_not_previous_insert',
  'trg_account_email_not_previous_update',
  'trg_account_previous_email_guard',
  'trg_account_previous_email_no_delete',
];

export const PREVIOUS_EMAIL_CONSTRAINT_SQL = [
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_account_previous_email_nocase ON account (previous_email COLLATE NOCASE)',
  `CREATE TRIGGER IF NOT EXISTS trg_account_email_not_previous_insert BEFORE INSERT ON account
WHEN EXISTS (SELECT 1 FROM account WHERE previous_email = NEW.email COLLATE NOCASE)
OR (NEW.previous_email IS NOT NULL AND EXISTS (SELECT 1 FROM account WHERE email = NEW.previous_email COLLATE NOCASE))
BEGIN SELECT RAISE(ABORT, '${RETIRED_ADDRESS_ERROR}'); END`,
  `CREATE TRIGGER IF NOT EXISTS trg_account_email_not_previous_update BEFORE UPDATE OF email ON account
WHEN EXISTS (SELECT 1 FROM account WHERE previous_email = NEW.email COLLATE NOCASE AND account_id <> NEW.account_id)
BEGIN SELECT RAISE(ABORT, '${RETIRED_ADDRESS_ERROR}'); END`,
  `CREATE TRIGGER IF NOT EXISTS trg_account_previous_email_guard BEFORE UPDATE OF previous_email ON account
WHEN (OLD.previous_email IS NOT NULL AND NEW.previous_email IS NOT OLD.previous_email)
OR (NEW.previous_email IS NOT NULL AND EXISTS (SELECT 1 FROM account WHERE email = NEW.previous_email COLLATE NOCASE AND account_id <> NEW.account_id))
BEGIN SELECT RAISE(ABORT, '${RETIRED_ADDRESS_ERROR}'); END`,
  `CREATE TRIGGER IF NOT EXISTS trg_account_previous_email_no_delete BEFORE DELETE ON account
WHEN OLD.previous_email IS NOT NULL
BEGIN SELECT RAISE(ABORT, '${RETIRED_ADDRESS_ERROR}'); END`,
];

export function isAddressTakenError(error) {
  const message = String(error?.message || '');
  return /UNIQUE constraint failed: (?:account|user)\.(?:email|previous_email)\b/i.test(message)
    || message.includes(RETIRED_ADDRESS_ERROR);
}

export function isMissingPreviousEmailColumn(error) {
  return /no such column: previous_email/i.test(String(error?.message || ''));
}
