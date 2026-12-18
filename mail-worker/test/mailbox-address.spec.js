import { beforeAll, afterAll, expect, it } from 'vitest';
import { createLocalD1 } from './helpers/local-d1';
import { dbInit } from '../src/init/init';
import managed from '../src/service/managed-mailbox-service';
import addressService, { normalizeLocalPart } from '../src/service/mailbox-address-service';
const KEY = 'tada:dev:550e8400-e29b-41d4-a716-446655440000';
let runtime, c;
beforeAll(async () => {
  runtime = await createLocalD1();
  const store = new Map();
  c = { env: { db: runtime.db, domain: ['mytada.ai'], managed_mailbox_domain: 'mytada.ai', jwt_secret: 'test', kv: { get: async (key, options) => options?.type === 'json' ? JSON.parse(store.get(key) || 'null') : store.get(key), put: async (key, value) => store.set(key, value) } }, req: { param: () => 'test', header: () => undefined }, text: value => value, set: (key, value) => store.set(key, value), get: key => store.get(key) };
  await dbInit.init(c);
});
afterAll(async () => { await runtime.dispose(); });
it('checks read-only without any additional migration', async () => {
  expect(await addressService.profile(c, { externalKey: KEY })).toEqual({ provisioned: false, address: null });
  const box = await managed.ensureMailbox(c, { externalKey: KEY });
  expect(await addressService.check(c, { externalKey: KEY, newLocalPart: 'helios' })).toEqual({ available: true, address: 'helios@mytada.ai' });
  expect((await addressService.profile(c, { externalKey: KEY })).address).toBe(box.address);
});
it('retires post-creation rename with 410 address_change_disabled', async () => {
  const before = await managed.findByExternalKey(c, KEY);
  await expect(addressService.rename(c, { externalKey: KEY, expectedAddress: before.address, newLocalPart: 'helios' }))
    .rejects.toMatchObject({ code: 410, errorCode: 'address_change_disabled' });
  expect((await addressService.profile(c, { externalKey: KEY })).address).toBe(before.address);
});
it('rejects invalid profile parameters', async () => {
  await expect(addressService.profile(c, { externalKey: KEY, ownerEmail: 'someone@mytada.ai' })).rejects.toMatchObject({ code: 400 });
});
it('accepts supported syntax and reserves the entire u+8-digit namespace', () => {
  for (const name of ['abc', 'admin', 'u1234567', 'u123456789', 'a'.repeat(36), '_a-']) expect(normalizeLocalPart(name)).toBe(name);
  for (const name of ['', 'a', 'ni', '.a', 'a.', 'a..b', 'a'.repeat(37), 'a+b', '中文', 'u00000000', 'u01234567', 'u12345678', ' U98765432 ']) {
    expect(() => normalizeLocalPart(name)).toThrow();
  }
});

it('rejects invalid lengths for checks', async () => {
  const before = await managed.findByExternalKey(c, KEY);
  for (const newLocalPart of ['ni', 'a'.repeat(37)]) {
    const params = { externalKey: KEY, newLocalPart };
    await expect(addressService.check(c, params)).rejects.toMatchObject({ code: 400, errorCode: 'invalid_local_part', message: '邮箱前缀需为 3–36 位' });
    expect((await addressService.profile(c, { externalKey: KEY })).address).toBe(before.address);
  }
});
it('keeps existing short addresses readable and resolvable for mail operations', async () => {
  const key = KEY.replace(/00$/, '03');
  const box = await managed.ensureMailbox(c, { externalKey: key });
  const before = await managed.findByExternalKey(c, key);
  // Seed a legacy address without passing through the new-address validation.
  await c.env.db.batch([
    c.env.db.prepare('UPDATE account SET email = ? WHERE email = ?').bind('ni@mytada.ai', box.address),
    c.env.db.prepare('UPDATE user SET email = ? WHERE email = ?').bind('ni@mytada.ai', box.address),
  ]);
  expect(await addressService.profile(c, { externalKey: key })).toEqual({ provisioned: true, address: 'ni@mytada.ai' });
  const owner = await managed.resolveOwner(c, 'ni@mytada.ai');
  expect(owner.accountId).toBe(before.accountId);
  expect(owner.userId).toBe(before.userId);
});
