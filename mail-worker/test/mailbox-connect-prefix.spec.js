import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createLocalD1 } from './helpers/local-d1';
import { dbInit } from '../src/init/init';
import managed from '../src/service/managed-mailbox-service';
import addressService from '../src/service/mailbox-address-service';
import mytadaWorker from '../src/mytada';
import app from '../src/hono/hono';
import '../src/api/public-api';

const TOKEN = 'connect-prefix-test-secret-at-least-32-chars';
const key = n => `tada:mazeai:550e8400-e29b-41d4-a716-44665544${String(n).padStart(4, '0')}`;

let runtime;
let env;
let c;

beforeAll(async () => {
  runtime = await createLocalD1();
  const kvStore = new Map();
  env = {
    db: runtime.db,
    domain: ['mytada.ai'],
    managed_mailbox_domain: 'mytada.ai',
    managed_api_token: TOKEN,
    jwt_secret: 'test',
    kv: {
      get: async (k, options) => (options?.type === 'json' ? JSON.parse(kvStore.get(k) || 'null') : kvStore.get(k) ?? null),
      put: async (k, v) => { kvStore.set(k, v); },
    },
  };
  const values = new Map();
  c = {
    env,
    req: { param: () => 'test', header: () => undefined },
    text: value => value,
    set: (k, v) => values.set(k, v),
    get: k => values.get(k),
  };
  await dbInit.init(c);
  await env.kv.put('public_key:', TOKEN);
});

afterAll(async () => {
  await runtime.dispose();
});

describe('connector first-connect mailbox prefix flow', () => {
  it('suggests an unoccupied default prefix without persisting any rows', async () => {
    const res = await addressService.suggest(c, { externalKey: key(1) });
    expect(res.provisioned).toBe(false);
    expect(res.address).toBeNull();
    expect(res.domain).toBe('mytada.ai');
    expect(res.suggestedLocalPart).toMatch(/^u[1-9][0-9]{7}$/);

    // Must not create user or account rows during suggest.
    expect(await env.db.prepare('SELECT count(*) AS total FROM user').first()).toEqual({ total: 0 });
    expect(await env.db.prepare('SELECT count(*) AS total FROM account').first()).toEqual({ total: 0 });
  });

  it('checks custom and server-suggested prefixes before mailbox creation', async () => {
    const custom = await addressService.check(c, { externalKey: key(1), newLocalPart: ' Alice.Dev ' });
    expect(custom).toEqual({ available: true, address: 'alice.dev@mytada.ai' });

    await expect(
      addressService.check(c, { externalKey: key(1), newLocalPart: 'u12345678' }),
    ).rejects.toMatchObject({ code: 400, errorCode: 'reserved_local_part' });
    await expect(
      addressService.check(c, { externalKey: key(1), newLocalPart: 'u00000000' }),
    ).rejects.toMatchObject({ code: 400, errorCode: 'reserved_local_part' });
    await expect(
      addressService.check(c, { externalKey: key(1), newLocalPart: 'u01234567' }),
    ).rejects.toMatchObject({ code: 400, errorCode: 'reserved_local_part' });

    const suggested = await addressService.check(c, {
      externalKey: key(1),
      newLocalPart: 'u12345678',
      allowGenerated: true,
    });
    expect(suggested).toEqual({ available: true, address: 'u12345678@mytada.ai' });
  });

  it('provisions a mailbox directly with a custom localPart without leaving any previous_email', async () => {
    const created = await managed.ensureMailbox(c, {
      externalKey: key(1),
      localPart: ' Alice.Dev ',
    });
    expect(created).toEqual({ address: 'alice.dev@mytada.ai', created: true });

    const row = await env.db.prepare('SELECT email, previous_email FROM account WHERE external_key = ?').bind(key(1)).first();
    expect(row).toEqual({ email: 'alice.dev@mytada.ai', previous_email: null });

    // Re-suggesting for an already provisioned user returns the existing address, never a new suggestion.
    expect(await addressService.suggest(c, { externalKey: key(1) })).toEqual({
      provisioned: true,
      address: 'alice.dev@mytada.ai',
      suggestedLocalPart: null,
      domain: 'mytada.ai',
    });

    // Re-calling ensureMailbox with a different localPart preserves the existing address.
    expect(await managed.ensureMailbox(c, { externalKey: key(1), localPart: 'other-name' })).toEqual({
      address: 'alice.dev@mytada.ai',
      created: false,
    });
  });

  it('allows creating with a suggested u+8-digit prefix only when allowGeneratedLocalPart is true', async () => {
    await expect(
      managed.ensureMailbox(c, { externalKey: key(2), localPart: 'u23456789' }),
    ).rejects.toMatchObject({ code: 400 });

    const created = await managed.ensureMailbox(c, {
      externalKey: key(2),
      localPart: 'u23456789',
      allowGeneratedLocalPart: true,
    });
    expect(created).toEqual({ address: 'u23456789@mytada.ai', created: true });
  });

  it('rejects occupied live and retired previous_email addresses and rolls back user rows', async () => {
    const beforeUsers = (await env.db.prepare('SELECT count(*) AS total FROM user').first()).total;

    // Live address taken by key(1)
    await expect(
      managed.ensureMailbox(c, { externalKey: key(3), localPart: 'alice.dev' }),
    ).rejects.toMatchObject({ code: 409 });

    // Seed a historically renamed account for key(4) to retire its old address
    const box4 = await managed.ensureMailbox(c, { externalKey: key(4) });
    const row4 = await managed.findByExternalKey(c, key(4));
    await env.db.batch([
      env.db.prepare('UPDATE user SET email = ? WHERE user_id = ?').bind('renamed4@mytada.ai', row4.userId),
      env.db.prepare('UPDATE account SET email = ?, previous_email = ? WHERE external_key = ?').bind('renamed4@mytada.ai', box4.address, key(4)),
    ]);
    const retiredPrefix = box4.address.split('@')[0];

    expect(await addressService.check(c, { externalKey: key(3), newLocalPart: retiredPrefix, allowGenerated: true })).toEqual({
      available: false,
      address: box4.address,
    });
    await expect(
      managed.ensureMailbox(c, { externalKey: key(3), localPart: retiredPrefix, allowGeneratedLocalPart: true }),
    ).rejects.toMatchObject({ code: 409 });

    // Only key(4) added a user row; failed attempts for key(3) must leave zero orphan users.
    const afterUsers = (await env.db.prepare('SELECT count(*) AS total FROM user').first()).total;
    expect(afterUsers).toBe(beforeUsers + 1);
  });

  it('skips occupied addresses when generating a default suggestion', async () => {
    const taken = 23456789 - 10000000; // occupied by key(2)
    const draws = [taken, 34567890 - 10000000];
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation(array => {
      if (array instanceof Uint32Array) array[0] = draws.shift() ?? 1111;
      return array;
    });
    try {
      const res = await addressService.suggest(c, { externalKey: key(5) });
      expect(res).toEqual({
        provisioned: false,
        address: null,
        suggestedLocalPart: 'u34567890',
        domain: 'mytada.ai',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('handles concurrent custom creation for the same externalKey safely', async () => {
    const [a, b] = await Promise.all([
      managed.ensureMailbox(c, { externalKey: key(6), localPart: 'race-alpha' }),
      managed.ensureMailbox(c, { externalKey: key(6), localPart: 'race-beta' }),
    ]);
    expect(a.address).toBe(b.address);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    expect(['race-alpha@mytada.ai', 'race-beta@mytada.ai']).toContain(a.address);
  });

  it('exposes suggestMailboxAddress, pre-creation check and custom ensureMailbox on isolated mytada entrypoint', async () => {
    const post = (path, body) => mytadaWorker.fetch(new Request(`https://mail.mytada.ai/api/public/${path}`, {
      method: 'POST',
      headers: { Authorization: TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }), env, {});

    const s = await (await post('suggestMailboxAddress', { externalKey: key(7) })).json();
    expect(s.code).toBe(200);
    expect(s.data.provisioned).toBe(false);
    expect(s.data.suggestedLocalPart).toMatch(/^u[1-9][0-9]{7}$/);

    const chk = await (await post('checkMailboxAddress', { externalKey: key(7), newLocalPart: 'worker-box' })).json();
    expect(chk).toEqual({ code: 200, message: 'success', data: { available: true, address: 'worker-box@mytada.ai' } });

    const created = await (await post('ensureMailbox', { externalKey: key(7), localPart: 'worker-box' })).json();
    expect(created).toEqual({ code: 200, message: 'success', data: { address: 'worker-box@mytada.ai', created: true } });

    const dup = await post('ensureMailbox', { externalKey: key(8), localPart: 'worker-box' });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ code: 409, errorCode: 'address_unavailable', message: 'Request failed' });

    // Post-creation rename is disabled on both isolated and standard Worker entrypoints.
    const isolatedRename = await post('renameMailbox', {
      externalKey: key(7),
      expectedAddress: 'worker-box@mytada.ai',
      newLocalPart: 'other-box',
    });
    expect(isolatedRename.status).toBe(410);
    expect(await isolatedRename.json()).toEqual({ code: 410, errorCode: 'address_change_disabled', message: 'Request failed' });

    // Empty or malformed JSON body on retired renameMailbox must also return 410 (never 500).
    for (const rawBody of ['', '{invalid-json']) {
      const emptyRename = await mytadaWorker.fetch(new Request('https://mail.mytada.ai/api/public/renameMailbox', {
        method: 'POST',
        headers: { Authorization: TOKEN, 'Content-Type': 'application/json' },
        body: rawBody,
      }), env, {});
      expect(emptyRename.status).toBe(410);
      expect(await emptyRename.json()).toEqual({ code: 410, errorCode: 'address_change_disabled', message: 'Request failed' });
    }

    const standardRename = await app.fetch(new Request('https://mail.mytada.ai/public/renameMailbox', {
      method: 'POST',
      headers: { Authorization: TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        externalKey: key(7),
        expectedAddress: 'worker-box@mytada.ai',
        newLocalPart: 'other-box',
      }),
    }), env, {});
    expect(standardRename.status).toBe(410);
    expect(await standardRename.json()).toMatchObject({ code: 410, errorCode: 'address_change_disabled' });

    // Disabled account returns distinct 409 errorCode ('account_disabled') rather than 'address_unavailable'.
    await env.db.prepare('UPDATE account SET status = 1 WHERE external_key = ?').bind(key(7)).run();
    const disabledRes = await post('mailboxProfile', { externalKey: key(7) });
    expect(disabledRes.status).toBe(409);
    expect(await disabledRes.json()).toEqual({ code: 409, errorCode: 'account_disabled', message: 'Request failed' });
  });
});
