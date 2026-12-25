/**
 * 视频号加密 MP4 的解密。
 *
 * 事实（多个开源实现一致）：
 *   · 只加密文件前 encLimit 字节（通常 131072 = 128KB），后面是明文；
 *   · 密钥流 = ISAAC64(decodeKey) 生成 encLimit 字节，逐字节 XOR；
 *   · 解密成功的判据：MP4 第 4~8 字节是 "ftyp"。
 *
 * 各实现对密钥流的字节序/顺序有两种写法（大端顺序 / 整体反转），所以这里
 * 先看文件头自动试四种组合，试出能让 "ftyp" 对上的一种，再记住它。
 */

'use strict';

const { keystream } = require('./isaac64');

const DEFAULT_ENC_LIMIT = 131072;
const VARIANTS = ['be', 'le', 'rev', 'revle'];
const VARIANT_NAMES = {
  be: '大端顺序',
  le: '小端顺序',
  rev: '大端反转',
  revle: '小端反转'
};

const streamCache = new Map();
const CACHE_LIMIT = 12;

/** 取（缓存的）密钥流 */
function getKeystream(decodeKey, size, variant) {
  const key = `${String(decodeKey)}:${size}:${variant}`;
  let buf = streamCache.get(key);
  if (!buf) {
    buf = keystream(decodeKey, size, variant);
    if (streamCache.size >= CACHE_LIMIT) {
      const first = streamCache.keys().next();
      if (!first.done) streamCache.delete(first.value);
    }
    streamCache.set(key, buf);
  }
  return buf;
}

function clearCache() {
  streamCache.clear();
}

/** 是不是一个未解密的视频号加密文件：第 4~8 字节不是 ftyp */
function looksEncrypted(head) {
  if (!head || head.length < 8) return false;
  return head.toString('latin1', 4, 8) !== 'ftyp';
}

function hasFtyp(head) {
  return !!head && head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp';
}

/** 用某个变体解密一块数据（原地） */
function applyVariant(buf, decodeKey, encLimit, variant) {
  const size = Math.min(encLimit, buf.length);
  if (size <= 0) return buf;
  const stream = getKeystream(decodeKey, encLimit, variant);
  for (let i = 0; i < size; i += 1) buf[i] ^= stream[i];
  return buf;
}

/**
 * 自动找出能解出 ftyp 的变体。
 * @returns {{variant: string, decrypted: Buffer}|null}
 */
function detect(head, decodeKey, encLimit, preferred) {
  const limit = Math.min(Number(encLimit) || DEFAULT_ENC_LIMIT, head.length);
  const order = preferred && VARIANTS.includes(preferred)
    ? [preferred].concat(VARIANTS.filter((v) => v !== preferred))
    : VARIANTS;
  for (const variant of order) {
    const copy = Buffer.from(head.subarray(0, Math.min(limit, head.length)));
    try {
      applyVariant(copy, decodeKey, limit, variant);
    } catch (e) {
      continue;
    }
    if (hasFtyp(copy) || (copy.length > 8 && copy.toString('latin1', 4, 8) === 'ftyp')) {
      return { variant, decrypted: copy };
    }
  }
  return null;
}

/**
 * 解密完整文件前 encLimit 字节（用于小文件一次性解密）。
 * @returns {{variant: string}|null} 解不了返回 null
 */
function decryptBuffer(buf, decodeKey, encLimit, preferred) {
  if (!looksEncrypted(buf)) return { variant: 'none' };
  const limit = Math.min(Number(encLimit) || DEFAULT_ENC_LIMIT, buf.length);
  const found = detect(buf.subarray(0, Math.min(limit, buf.length)), decodeKey, limit, preferred);
  if (!found) return null;
  applyVariant(buf, decodeKey, limit, found.variant);
  return { variant: found.variant };
}

module.exports = {
  DEFAULT_ENC_LIMIT,
  VARIANTS,
  VARIANT_NAMES,
  getKeystream,
  clearCache,
  looksEncrypted,
  hasFtyp,
  applyVariant,
  detect,
  decryptBuffer
};
