import BizError from '../error/biz-error';

const ADDRESS_COUNT = 90000000;
const LOCAL_PATTERN = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/;
// Reserve the entire u + 8 digits namespace for system-generated addresses so users cannot hand-pick any lookalike.
export const GENERATED_LOCAL_PATTERN = /^u[0-9]{8}$/;

export function normalizeLocalPart(value, options = {}) {
  if (typeof value !== 'string') throw new BizError('邮箱前缀格式无效', 400, 'invalid_local_part');
  const name = value.trim().toLowerCase();
  if (name.length < 3 || name.length > 36) throw new BizError('邮箱前缀需为 3–36 位', 400, 'invalid_local_part');
  if (!LOCAL_PATTERN.test(name)) throw new BizError('邮箱前缀格式无效', 400, 'invalid_local_part');
  const allowGenerated = options?.allowGenerated === true;
  if (!allowGenerated && GENERATED_LOCAL_PATTERN.test(name)) {
    throw new BizError('u 加 8 位数字是系统分配格式，不能自选', 400, 'reserved_local_part');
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
