/**
 * ISAAC64 伪随机数生成器（视频号加密 MP4 的密钥流来源）。
 *
 * 算法本身是 Bob Jenkins 的 ISAAC64（公有领域）。视频号的用法是：
 *   · 把 decodeKey 当成 seed 初始化；
 *   · 连续取 64 位随机数，按大端拆成字节，拼成 131072 字节密钥流；
 *   · 和文件前 128KB 逐字节 XOR。
 *
 * 用 BigInt 保证 64 位无符号运算不回绕出错；只生成 16384 个随机数，性能足够。
 */

'use strict';

const MASK = (1n << 64n) - 1n;
const GOLDEN = 0x9e3779b97f4a7c13n;
const HALF = 1n << 63n;

/** 把任意整数（数字 / 字符串 / BigInt）收成 64 位无符号 */
function toUint64(value) {
  let n;
  try {
    n = typeof value === 'bigint' ? value : BigInt(String(value).trim());
  } catch (e) {
    return null;
  }
  if (n < 0n) n = ((n % (MASK + 1n)) + (MASK + 1n)) % (MASK + 1n);
  return n & MASK;
}

/** ISAAC64 的 mix 宏，参数是 8 个可变的 BigInt（用数组模拟指针） */
function mix(s) {
  s[0] = (s[0] - s[4]) & MASK;
  s[5] = s[5] ^ (s[7] >> 9n);
  s[7] = (s[7] + s[0]) & MASK;
  s[1] = (s[1] - s[5]) & MASK;
  s[6] = s[6] ^ ((s[0] << 9n) & MASK);
  s[0] = (s[0] + s[1]) & MASK;
  s[2] = (s[2] - s[6]) & MASK;
  s[7] = s[7] ^ (s[1] >> 23n);
  s[1] = (s[1] + s[2]) & MASK;
  s[3] = (s[3] - s[7]) & MASK;
  s[0] = s[0] ^ ((s[2] << 15n) & MASK);
  s[2] = (s[2] + s[3]) & MASK;
  s[4] = (s[4] - s[0]) & MASK;
  s[1] = s[1] ^ (s[3] >> 14n);
  s[3] = (s[3] + s[4]) & MASK;
  s[5] = (s[5] - s[1]) & MASK;
  s[2] = s[2] ^ ((s[4] << 20n) & MASK);
  s[4] = (s[4] + s[5]) & MASK;
  s[6] = (s[6] - s[2]) & MASK;
  s[3] = s[3] ^ (s[5] >> 17n);
  s[5] = (s[5] + s[6]) & MASK;
  s[7] = (s[7] - s[3]) & MASK;
  s[4] = s[4] ^ ((s[6] << 14n) & MASK);
  s[6] = (s[6] + s[7]) & MASK;
}

class Isaac64 {
  constructor(seed) {
    this.randCnt = 255;
    this.seed = new Array(256).fill(0n);
    this.mm = new Array(256).fill(0n);
    this.aa = 0n;
    this.bb = 0n;
    this.cc = 0n;
    this.init(seed);
  }

  init(seed) {
    const s = [GOLDEN, GOLDEN, GOLDEN, GOLDEN, GOLDEN, GOLDEN, GOLDEN, GOLDEN];
    this.seed[0] = seed;
    for (let i = 0; i < 4; i += 1) mix(s);
    for (let i = 0; i < 256; i += 8) {
      for (let k = 0; k < 8; k += 1) s[k] = (s[k] + this.seed[i + k]) & MASK;
      mix(s);
      for (let k = 0; k < 8; k += 1) this.mm[i + k] = s[k];
    }
    for (let i = 0; i < 256; i += 8) {
      for (let k = 0; k < 8; k += 1) s[k] = (s[k] + this.mm[i + k]) & MASK;
      mix(s);
      for (let k = 0; k < 8; k += 1) this.mm[i + k] = s[k];
    }
    this.reseed();
  }

  reseed() {
    this.cc = (this.cc + 1n) & MASK;
    this.bb = (this.bb + this.cc) & MASK;
    for (let i = 0; i < 256; i += 1) {
      const m = i % 4;
      if (m === 0) this.aa = ~(this.aa ^ ((this.aa << 21n) & MASK)) & MASK;
      else if (m === 1) this.aa = this.aa ^ (this.aa >> 5n);
      else if (m === 2) this.aa = this.aa ^ ((this.aa << 12n) & MASK);
      else this.aa = this.aa ^ (this.aa >> 33n);

      this.aa = (this.aa + this.mm[(i + 128) % 256]) & MASK;
      const x = this.mm[i];
      const y = (this.mm[Number((x >> 3n) % 256n)] + this.aa + this.bb) & MASK;
      this.mm[i] = y;
      this.bb = (this.mm[Number((y >> 11n) % 256n)] + x) & MASK;
      this.seed[i] = this.bb;
    }
  }

  next() {
    const result = this.seed[this.randCnt];
    if (this.randCnt === 0) {
      this.reseed();
      this.randCnt = 255;
    } else {
      this.randCnt -= 1;
    }
    return result;
  }
}

/**
 * 生成密钥流。
 *
 * @param {string|number|bigint} seed decodeKey
 * @param {number} size 字节数，视频号固定 131072
 * @param {'be'|'le'|'rev'|'revle'} [variant] 字节序/顺序的四种可能组合
 * @returns {Buffer}
 */
function keystream(seed, size, variant) {
  const key = toUint64(seed);
  if (key === null) throw new Error('decodeKey 不是有效的 64 位整数');
  const n = Math.max(0, Math.floor(Number(size) || 0));
  const mode = variant || 'be';
  const out = Buffer.alloc(n);
  const isaac = new Isaac64(key);
  const groups = Math.ceil(n / 8);
  for (let g = 0; g < groups; g += 1) {
    const value = isaac.next();
    let v = value;
    if (mode === 'le' || mode === 'revle') {
      v = 0n;
      let t = value;
      for (let i = 0; i < 8; i += 1) {
        v = (v << 8n) | (t & 0xffn);
        t >>= 8n;
      }
    }
    const offset = (mode === 'rev' || mode === 'revle') ? n - 8 - g * 8 : g * 8;
    for (let i = 0; i < 8; i += 1) {
      const index = offset + i;
      if (index < 0 || index >= n) continue;
      out[index] = Number((v >> BigInt(56 - i * 8)) & 0xffn);
    }
  }
  return out;
}

module.exports = { Isaac64, keystream, toUint64, HALF };
