import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { createLocalD1 } from './helpers/local-d1';
import { dbInit } from '../src/init/init';
import { PREVIOUS_EMAIL_COLUMN_SQL, PREVIOUS_EMAIL_CONSTRAINT_SQL, PREVIOUS_EMAIL_OBJECT_NAMES, isAddressTakenError } from '../src/init/previous-email-schema';
import managed from '../src/service/managed-mailbox-service';
import addressService from '../src/service/mailbox-address-service';
import accountService from '../src/service/account-service';
import settingService from '../src/service/setting-service';
import { email as receiveEmail } from '../src/email/email';

const KEY = 'tada:dev:7c9e6679-7425-40de-944b-e07dc1f0b5';
const key = n => `${KEY}${String(n).padStart(2, '0')}`;
const migration = name => new URL(`../migrations/mytada/${name}`, import.meta.url);
const sqlStatements = file => readFileSync(file, 'utf8').split('\n').filter(line => !line.startsWith('--')).join('\n')
  .split(/;\s*\n/).map(sql => sql.trim().replace(/;$/, '')).filter(Boolean);
let runtime, c;

beforeAll(async () => {
  runtime = await createLocalD1();
  const store = new Map();
  c = { env: { db: runtime.db, domain: ['mytada.ai'], managed_mailbox_domain: 'mytada.ai', jwt_secret: 'test', kv: { get: async (k, options) => options?.type === 'json' ? JSON.parse(store.get(k) || 'null') : store.get(k), put: async (k, value) => store.set(k, value) } }, req: { param: () => 'test', header: () => undefined }, text: value => value, set: (k, value) => store.set(k, value), get: k => store.get(k) };
  await dbInit.init(c);
  // Match the mytada deployment: mail to unknown recipients is dropped.
  await c.env.db.prepare('UPDATE setting SET no_recipient = 1, receive = 0').run();
  await settingService.refresh(c);
});
afterAll(async () => { await runtime.dispose(); });

async function renamed(n, localPart) {
  const box = await managed.ensureMailbox(c, { externalKey: key(n) });
  await addressService.rename(c, { externalKey: key(n), expectedAddress: box.address, newLocalPart: localPart });
  return { old: box.address, current: `${localPart}@mytada.ai`, row: await managed.findByExternalKey(c, key(n)) };
}

function inbound(to, subject) {
  const raw = `From: Shop <noreply@shop.example>\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${subject}@shop.example>\r\nContent-Type: text/plain\r\n\r\ncode 123456\r\n`;
  const rejected = [];
  return { message: { to, raw, setReject: reason => rejected.push(reason), forward: async () => {} }, rejected };
}

describe('previous address after a rename', () => {
  it('is reported as unavailable and cannot be taken by another rename', async () => {
    // Default u-numbers are reserved by syntax, so seed a legacy custom address to exercise the alias check.
    const box = await managed.ensureMailbox(c, { externalKey: key(1) });
    await c.env.db.batch([
      c.env.db.prepare('UPDATE account SET email = ? WHERE email = ?').bind('legacy-name@mytada.ai', box.address),
      c.env.db.prepare('UPDATE user SET email = ? WHERE email = ?').bind('legacy-name@mytada.ai', box.address),
    ]);
    await addressService.rename(c, { externalKey: key(1), expectedAddress: 'legacy-name@mytada.ai', newLocalPart: 'new-name' });
    const other = await managed.ensureMailbox(c, { externalKey: key(2) });
    expect((await addressService.check(c, { externalKey: key(2), newLocalPart: 'Legacy-Name' })).available).toBe(false);
    await expect(addressService.rename(c, { externalKey: key(2), expectedAddress: other.address, newLocalPart: 'legacy-name' })).rejects.toMatchObject({ code: 409, message: '邮箱地址已被占用' });
    expect((await managed.findByExternalKey(c, key(2))).address).toBe(other.address);
    expect((await c.env.db.prepare('SELECT email FROM user WHERE email = ? COLLATE NOCASE').bind(other.address).first()).email).toBe(other.address);
  });

  it('can never be reassigned by any insert or update path', async () => {
    const { old } = await renamed(4, 'second-owner');
    const insert = c.env.db.batch([
      c.env.db.prepare("INSERT INTO user (email,password,salt,type) VALUES (?, 'x', 'y', 1)").bind(old.toUpperCase()),
      c.env.db.prepare('INSERT INTO account (email,name,user_id) VALUES (?, ?, (SELECT user_id FROM user WHERE email = ? COLLATE NOCASE))').bind(old.toUpperCase(), 'x', old),
    ]);
    await expect(insert).rejects.toSatisfy(isAddressTakenError);
    // The batch rolled back the user row too.
    expect(await c.env.db.prepare('SELECT 1 FROM user WHERE email = ? COLLATE NOCASE').bind(old).first()).toBeNull();
    const other = await managed.ensureMailbox(c, { externalKey: key(5) });
    await expect(c.env.db.prepare('UPDATE account SET email = ? WHERE email = ?').bind(old, other.address).run()).rejects.toSatisfy(isAddressTakenError);
    await expect(c.env.db.prepare('UPDATE account SET previous_email = ? WHERE email = ?').bind(other.address, 'second-owner@mytada.ai').run()).rejects.toSatisfy(isAddressTakenError);
  });

  it('keeps receiving mail for the same mailbox, and unknown addresses are still rejected', async () => {
    const { old, row } = await renamed(6, 'receiver');
    const sent = inbound(old, 'via-old');
    await receiveEmail(sent.message, c.env, {});
    expect(sent.rejected).toEqual([]);
    const stored = await c.env.db.prepare('SELECT account_id AS accountId, user_id AS userId, to_email AS toEmail FROM email WHERE subject = ?').bind('via-old').first();
    expect(stored).toEqual({ accountId: row.accountId, userId: row.userId, toEmail: old });
    const unknown = inbound('nobody-here@mytada.ai', 'to-unknown');
    await receiveEmail(unknown.message, c.env, {});
    expect(unknown.rejected).toEqual(['Recipient not found']);
    expect((await accountService.selectByPreviousEmail(c, old.toUpperCase())).accountId).toBe(row.accountId);
  });

  it('allows only one rename so the single previous address slot is never overwritten', async () => {
    const { old, current } = await renamed(7, 'only-once');
    await expect(addressService.rename(c, { externalKey: key(7), expectedAddress: current, newLocalPart: 'twice' })).rejects.toMatchObject({ code: 409, message: '邮箱地址只能修改一次' });
    // Retrying the completed rename still succeeds idempotently.
    expect(await addressService.rename(c, { externalKey: key(7), expectedAddress: old, newLocalPart: 'only-once' })).toEqual({ address: current });
    const row = await c.env.db.prepare('SELECT email, previous_email FROM account WHERE external_key = ?').bind(key(7)).first();
    expect(row).toEqual({ email: current, previous_email: old });
  });
});

describe('previous address guards', () => {
  it('cannot be cleared, overwritten or deleted once set', async () => {
    const { old } = await renamed(8, 'guarded');
    const db = c.env.db;
    await expect(db.prepare('UPDATE account SET previous_email = NULL WHERE external_key = ?').bind(key(8)).run()).rejects.toSatisfy(isAddressTakenError);
    await expect(db.prepare("UPDATE account SET previous_email = 'other@mytada.ai' WHERE external_key = ?").bind(key(8)).run()).rejects.toSatisfy(isAddressTakenError);
    await expect(db.prepare('DELETE FROM account WHERE external_key = ?').bind(key(8)).run()).rejects.toSatisfy(isAddressTakenError);
    expect((await db.prepare('SELECT previous_email FROM account WHERE external_key = ?').bind(key(8)).first()).previous_email).toBe(old);
    // Accounts that were never renamed can still be deleted.
    const plain = await managed.ensureMailbox(c, { externalKey: key(9) });
    await db.prepare('DELETE FROM account WHERE email = ?').bind(plain.address).run();
  });

  it('rejects inserting a previous address that is another account\'s live address', async () => {
    const live = await managed.ensureMailbox(c, { externalKey: key(10) });
    await expect(c.env.db.prepare("INSERT INTO account (email, user_id, previous_email) VALUES ('fresh@mytada.ai', 1, ?)").bind(live.address).run()).rejects.toSatisfy(isAddressTakenError);
  });

  it('redraws the default address when the random draw hits a previous address', async () => {
    const { old } = await renamed(11, 'redraw');
    const taken = Number(old.slice(1, 9)) - 10000000;
    const draws = [taken, 1234];
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
      if (array instanceof Uint32Array) array[0] = draws.shift() ?? 4321;
      else for (let i = 0; i < array.length; i++) array[i] = i;
      return array;
    });
    try {
      const box = await managed.ensureMailbox(c, { externalKey: key(12) });
      expect(box).toEqual({ address: 'u10001234@mytada.ai', created: true });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('mytada migration files', () => {
  const column = sqlStatements(migration('0001_account_previous_email_column.sql'));
  const guards = sqlStatements(migration('0002_account_previous_email_guards.sql'));

  it('match the init schema exactly', () => {
    expect(column).toEqual([PREVIOUS_EMAIL_COLUMN_SQL]);
    expect(guards).toEqual(PREVIOUS_EMAIL_CONSTRAINT_SQL);
  });

  it('upgrade an existing account table without touching its rows, and the guards re-run safely', async () => {
    const local = await createLocalD1();
    try {
      await local.db.prepare('CREATE TABLE account (account_id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, user_id INTEGER NOT NULL, external_key TEXT)').run();
      await local.db.prepare("INSERT INTO account (email, user_id) VALUES ('u12345678@mytada.ai', 1)").run();
      for (const sql of [...column, ...guards, ...guards]) await local.db.prepare(sql).run();
      const names = await local.db.prepare('SELECT name FROM sqlite_master WHERE name LIKE ? OR name LIKE ? ORDER BY name').bind('idx_account_previous%', 'trg_account_%').all();
      expect(names.results.map(row => row.name).sort()).toEqual([...PREVIOUS_EMAIL_OBJECT_NAMES].sort());
      await local.db.prepare("UPDATE account SET email = 'renamed@mytada.ai', previous_email = email WHERE account_id = 1").run();
      await expect(local.db.prepare("INSERT INTO account (email, user_id) VALUES ('U12345678@mytada.ai', 2)").run()).rejects.toSatisfy(isAddressTakenError);
      expect(await local.db.prepare('SELECT email, previous_email FROM account').first()).toEqual({ email: 'renamed@mytada.ai', previous_email: 'u12345678@mytada.ai' });
    } finally {
      await local.dispose();
    }
  });

  it('inbound lookup treats a database without the column as having no aliases', async () => {
    const local = await createLocalD1();
    try {
      await local.db.prepare('CREATE TABLE account (account_id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL, user_id INTEGER NOT NULL)').run();
      expect(await accountService.selectByPreviousEmail({ env: { db: local.db } }, 'nobody@mytada.ai')).toBeNull();
    } finally {
      await local.dispose();
    }
  });
});
