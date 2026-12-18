import BizError from '../error/biz-error';
import managedMailboxService from './managed-mailbox-service';
import { isAddressTakenError } from '../init/previous-email-schema';
import { normalizeLocalPart, randomLocalPart } from '../utils/mailbox-local-part';

export { normalizeLocalPart };

const KEY_PATTERN = /^tada:[A-Za-z0-9_-]{1,48}:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_SUGGEST_ATTEMPTS = 10;

function validateParams(params, allowed) {
  if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key => !allowed.includes(key)) || !KEY_PATTERN.test(params.externalKey || '')) {
    throw new BizError('邮箱参数无效', 400);
  }
}

async function isAddressOccupied(c, address) {
  // A previous address stays bound to its mailbox as a receive-only alias, so it is never available.
  const occupied = await c.env.db.prepare(`SELECT 1 FROM account WHERE email = ? COLLATE NOCASE
    UNION ALL SELECT 1 FROM account WHERE previous_email = ? COLLATE NOCASE
    UNION ALL SELECT 1 FROM user WHERE email = ? COLLATE NOCASE LIMIT 1`).bind(address, address, address).first();
  return Boolean(occupied);
}

const mailboxAddressService = {
  async profile(c, params) {
    validateParams(params, ['externalKey']);
    const row = await managedMailboxService.findByExternalKey(c, params.externalKey);
    if (!row) return { provisioned: false, address: null };
    await managedMailboxService.resolveOwner(c, row.address);
    return { provisioned: true, address: row.address };
  },

  async suggest(c, params) {
    validateParams(params, ['externalKey']);
    const mailboxDomain = c.env.managed_mailbox_domain || 'mazeai.pro';
    let domains = c.env.domain;
    if (typeof domains === 'string') domains = JSON.parse(domains);
    if (!Array.isArray(domains) || !domains.includes(mailboxDomain)) {
      throw new BizError(`未配置受管邮箱域名 ${mailboxDomain}`, 503);
    }
    const profile = await this.profile(c, { externalKey: params.externalKey });
    if (profile.provisioned) {
      return { provisioned: true, address: profile.address, suggestedLocalPart: null, domain: mailboxDomain };
    }
    for (let attempt = 0; attempt < MAX_SUGGEST_ATTEMPTS; attempt++) {
      const candidate = randomLocalPart();
      const address = `${candidate}@${mailboxDomain}`;
      if (!(await isAddressOccupied(c, address))) {
        return { provisioned: false, address: null, suggestedLocalPart: candidate, domain: mailboxDomain };
      }
    }
    throw new BizError('邮箱地址分配冲突，请重试', 503);
  },

  async check(c, params) {
    validateParams(params, ['externalKey', 'newLocalPart', 'allowGenerated']);
    if (params.allowGenerated !== undefined && typeof params.allowGenerated !== 'boolean') {
      throw new BizError('邮箱参数无效', 400);
    }
    const name = normalizeLocalPart(params.newLocalPart, { allowGenerated: params.allowGenerated === true });
    if (c.env.managed_mailbox_domain !== 'mytada.ai') throw new BizError('仅支持 mytada.ai 邮箱', 400);
    // Validate any existing account status, while allowing pre-provision availability checks.
    await this.profile(c, { externalKey: params.externalKey });
    const address = `${name}@mytada.ai`;
    const occupied = await isAddressOccupied(c, address);
    return { available: !occupied, address };
  },

  async rename(c, params) {
    validateParams(params, ['externalKey', 'expectedAddress', 'newLocalPart']);
    const name = normalizeLocalPart(params.newLocalPart);
    if (c.env.managed_mailbox_domain !== 'mytada.ai' || typeof params.expectedAddress !== 'string' || !params.expectedAddress.endsWith('@mytada.ai')) throw new BizError('邮箱参数无效', 400);
    const address = `${name}@mytada.ai`;
    const row = await managedMailboxService.findByExternalKey(c, params.externalKey);
    if (!row) throw new BizError('邮箱尚未创建', 409);
    await managedMailboxService.resolveOwner(c, row.address);
    if (row.address === address) return { address };
    if (row.address !== params.expectedAddress) throw new BizError('邮箱地址已变化，请刷新', 409);
    // One rename per mailbox: the single previous_email slot must never be overwritten,
    // otherwise the first previous address would be released for reassignment.
    const previous = await c.env.db.prepare('SELECT previous_email AS previousEmail FROM account WHERE external_key = ?').bind(params.externalKey).first();
    if (previous?.previousEmail) throw new BizError('邮箱地址只能修改一次', 409);
    try {
      // D1 serializes this transaction; the second update runs only after the first CAS wins.
      const result = await c.env.db.batch([
        c.env.db.prepare(`UPDATE user SET email = ? WHERE user_id = ? AND email = ? AND status = 0 AND is_del = 0
          AND EXISTS (SELECT 1 FROM account WHERE external_key = ? AND email = ? AND previous_email IS NULL AND user_id = user.user_id AND status = 0 AND is_del = 0)`)
          .bind(address, row.userId, params.expectedAddress, params.externalKey, params.expectedAddress),
        c.env.db.prepare(`UPDATE account SET email = ?, previous_email = email, name = CASE WHEN name = ? THEN ? ELSE name END
          WHERE external_key = ? AND email = ? AND previous_email IS NULL AND changes() = 1`)
          .bind(address, params.expectedAddress.split('@')[0], name, params.externalKey, params.expectedAddress),
      ]);
      if (result[1].meta.changes !== 1) throw new BizError('邮箱地址已变化，请刷新', 409);
    } catch (error) {
      if (isAddressTakenError(error)) throw new BizError('邮箱地址已被占用', 409);
      throw error;
    }
    return { address };
  },
};
export default mailboxAddressService;
