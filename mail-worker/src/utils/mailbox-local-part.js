import BizError from '../error/biz-error';

const ADDRESS_COUNT = 90000000;
const LOCAL_PATTERN = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/;
// Default generated addresses draw from this namespace; users cannot freely pick it.
export const GENERATED_LOCAL_PATTERN = /^u[1-9][0-9]{7}$/;

export function normalizeLocalPart(value, options = {}) {
  if (typeof value !== 'string') throw new BizError('邮箱前缀格式无效', 400);
  const name = value.trim().toLowerCase();
  if (name.length < 3 || name.length > 36) throw new BizError('邮箱前缀需为 3–36 位', 400);
  if (!LOCAL_PATTERN.test(name)) throw new BizError('邮箱前缀格式无效', 400);
  const allowGenerated = options?.allowGenerated === true;
  if (!allowGenerated && GENERATED_LOCAL_PATTERN.test(name)) {
    throw new BizError('u 加 8 位数字是系统分配格式，不能自选', 400);
  }
  return name;
}

export function randomLocalPart() {
  // Reject the incomplete range so every eight-digit integer is equally likely.
  const limit = Math.floor(0x100000000 / ADDRESS_COUNT) * ADDRESS_COUNT;
  const draw = new Uint32Array(1);
  do { crypto.getRandomValues(draw); } while (draw[0] >= limit);
  return `u${10000000 + draw[0] % ADDRESS_COUNT}`;
}
