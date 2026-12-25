/**
 * 抓包用的本地根证书与站点证书。
 *
 * 不引入第三方库，也不用 openssl：这里直接拼 DER，用 node:crypto 的 RSA 签名。
 * 每台机器第一次启动代理时现生成一套（CA + 通配叶子证书），存在插件数据目录里，
 * 换个机器就是另一套，不存在打包一个共用私钥的问题。
 *
 * 只给 PC 微信那种走系统信任链的客户端用；证书要用户自己确认安装到「当前用户根证书」。
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/** 覆盖视频号相关的域名；微信会和这些域名的任意一层子域握手 */
const DEFAULT_NAMES = [
  'channels.weixin.qq.com',
  'finder.video.qq.com',
  'res.wx.qq.com',
  'wx.qq.com',
  '*.video.qq.com',
  '*.weixin.qq.com',
  '*.wx.qq.com',
  '*.qq.com',
  '*.tencent.com',
  '*.gtimg.com'
];

const CA_CN = '111330 视频号下载 抓包代理';
const CA_DAYS = 3650;
const LEAF_DAYS = 1095;

// ---------------------------------------------------------------- DER 编码

function derLength(size) {
  if (size < 0x80) return Buffer.from([size]);
  const bytes = [];
  let left = size;
  while (left > 0) {
    bytes.unshift(left & 0xff);
    left = Math.floor(left / 256);
  }
  return Buffer.from([0x80 | bytes.length].concat(bytes));
}

function tlv(tag, body) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body || []);
  return Buffer.concat([Buffer.from([tag]), derLength(payload.length), payload]);
}

const seq = (...parts) => tlv(0x30, Buffer.concat(parts));
const set = (...parts) => tlv(0x31, Buffer.concat(parts));

function intFromBuffer(buf) {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start += 1;
  let body = buf.subarray(start);
  if (body.length === 0) body = Buffer.from([0]);
  if (body[0] & 0x80) body = Buffer.concat([Buffer.from([0]), body]);   // 保证是正数
  return tlv(0x02, body);
}

function intFromNumber(value) {
  const bytes = [];
  let left = Number(value) || 0;
  do {
    bytes.unshift(left & 0xff);
    left = Math.floor(left / 256);
  } while (left > 0);
  return intFromBuffer(Buffer.from(bytes));
}

function oidFromString(value) {
  const parts = String(value).split('.').map((n) => Number(n));
  const body = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    let left = Math.floor(part / 128);
    while (left > 0) {
      chunk.unshift((left & 0x7f) | 0x80);
      left = Math.floor(left / 128);
    }
    body.push(...chunk);
  }
  return tlv(0x06, Buffer.from(body));
}

const utf8 = (text) => tlv(0x0c, Buffer.from(String(text), 'utf8'));
const octet = (buf) => tlv(0x04, buf);
const bitString = (buf, unused) => tlv(0x03, Buffer.concat([Buffer.from([unused || 0]), buf]));
const boolTrue = () => Buffer.from([0x01, 0x01, 0xff]);

function utcTime(date) {
  const p = (n) => String(n).padStart(2, '0');
  const text = `${p(date.getUTCFullYear() % 100)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}`
    + `${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(text, 'ascii'));
}

/** 通用名 RDN：CN=xxx, O=111330 */
function nameFrom(cn, org) {
  const rdns = [set(seq(oidFromString('2.5.4.3'), utf8(cn)))];
  if (org) rdns.push(set(seq(oidFromString('2.5.4.10'), utf8(org))));
  return seq(...rdns);
}

function extension(oid, critical, value) {
  return critical
    ? seq(oidFromString(oid), boolTrue(), octet(value))
    : seq(oidFromString(oid), octet(value));
}

const OID = {
  sha256Rsa: '1.2.840.113549.1.1.11',
  rsa: '1.2.840.113549.1.1.1',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  subjectKeyId: '2.5.29.14',
  authorityKeyId: '2.5.29.35',
  serverAuth: '1.3.6.1.5.5.7.3.1'
};

const algoSha256Rsa = () => seq(oidFromString(OID.sha256Rsa), Buffer.from([0x05, 0x00]));
const algoRsa = () => seq(oidFromString(OID.rsa), Buffer.from([0x05, 0x00]));

function keyIdOf(spkiDer) {
  // RFC 5280 建议用 subjectPublicKey 的 SHA-1，这里直接用整段 SPKI 的摘要，同样稳定
  return crypto.createHash('sha1').update(spkiDer).digest();
}

function datePlus(days) {
  const now = Date.now();
  return {
    notBefore: new Date(now - 24 * 3600 * 1000),
    notAfter: new Date(now + days * 24 * 3600 * 1000)
  };
}

function sign(tbs, privateKey) {
  return crypto.sign('sha256', tbs, { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING });
}

// ---------------------------------------------------------------- 证书组装

/**
 * @param {object} options
 * @param {string} options.cn 主体通用名
 * @param {boolean} [options.isCa]
 * @param {string[]} [options.names] SAN 里的 DNS 名
 * @param {object} options.publicKey node KeyObject
 * @param {Buffer} options.spkiDer
 * @param {object} [options.issuer] 签发者信息（叶子证书用）
 * @param {string|KeyObject} options.signKey 签名私钥
 */
function buildCert(options) {
  const spki = options.spkiDer;
  const keyId = keyIdOf(spki);
  const serial = intFromBuffer(crypto.randomBytes(16));
  const window = datePlus(options.isCa ? CA_DAYS : LEAF_DAYS);
  const subject = nameFrom(options.cn, '111330');
  const issuer = options.issuer ? options.issuer.name : subject;
  const issuerKeyId = options.issuer ? options.issuer.keyId : keyId;

  const extensions = [];
  if (options.isCa) {
    extensions.push(extension(OID.basicConstraints, true, seq(boolTrue())));
    // keyCertSign(5) + cRLSign(6)
    extensions.push(extension(OID.keyUsage, true, bitString(Buffer.from([0x06]), 1)));
  } else {
    extensions.push(extension(OID.basicConstraints, true, seq()));
    // digitalSignature(0) + keyEncipherment(2)
    extensions.push(extension(OID.keyUsage, true, bitString(Buffer.from([0xa0]), 5)));
    extensions.push(extension(OID.extKeyUsage, false, seq(oidFromString(OID.serverAuth))));
    const names = options.names && options.names.length ? options.names : DEFAULT_NAMES;
    extensions.push(extension(OID.subjectAltName, false, seq(...names.map((n) => tlv(0x82, Buffer.from(n, 'ascii'))))));
  }
  extensions.push(extension(OID.subjectKeyId, false, octet(keyId)));
  extensions.push(extension(OID.authorityKeyId, false, seq(tlv(0x80, issuerKeyId))));

  const tbs = seq(
    tlv(0xa0, intFromNumber(2)),                 // v3
    serial,
    algoSha256Rsa(),
    issuer,
    seq(utcTime(window.notBefore), utcTime(window.notAfter)),
    subject,
    spki,
    tlv(0xa3, seq(...extensions))                // extensions [3]
  );
  const signature = sign(tbs, options.signKey);
  return tlv(0x30, Buffer.concat([tbs, algoSha256Rsa(), bitString(signature, 0)]));
}

function toPem(der, label) {
  const body = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

function newKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  return { publicKey, privateKey, spkiDer, privatePem };
}

/** 生成一套新的 CA + 叶子证书（不落盘） */
function generateAuthority() {
  const caKeys = newKeyPair();
  const caDer = buildCert({ cn: CA_CN, isCa: true, publicKey: caKeys.publicKey, spkiDer: caKeys.spkiDer, signKey: caKeys.privateKey });
  const caCertPem = toPem(caDer, 'CERTIFICATE');
  const caKeyPem = caKeys.privatePem;

  const issuer = { name: nameFrom(CA_CN, '111330'), keyId: keyIdOf(caKeys.spkiDer) };
  const leafKeys = newKeyPair();
  const leafDer = buildCert({
    cn: 'channels.weixin.qq.com',
    names: DEFAULT_NAMES,
    publicKey: leafKeys.publicKey,
    spkiDer: leafKeys.spkiDer,
    issuer,
    signKey: caKeys.privateKey
  });
  const leafCertPem = toPem(leafDer, 'CERTIFICATE');

  return {
    caCertPem,
    caKeyPem,
    caDer,
    leafCertPem,
    leafKeyPem: leafKeys.privatePem,
    names: DEFAULT_NAMES.slice()
  };
}

/** 读（没有就生成）插件数据目录里的那套证书 */
function loadOrCreate(dir) {
  const caCerPath = path.join(dir, 'proxy-ca.cer');
  const caPemPath = path.join(dir, 'proxy-ca.pem');
  const caKeyPath = path.join(dir, 'proxy-ca.key');
  const leafCertPath = path.join(dir, 'proxy-leaf.pem');
  const leafKeyPath = path.join(dir, 'proxy-leaf.key');

  const ready = [caCerPath, caPemPath, caKeyPath, leafCertPath, leafKeyPath].every((file) => {
    try {
      return fs.statSync(file).size > 0;
    } catch (e) {
      return false;
    }
  });
  if (ready) {
    return {
      caCertPem: fs.readFileSync(caPemPath, 'utf8'),
      caKeyPem: fs.readFileSync(caKeyPath, 'utf8'),
      leafCertPem: fs.readFileSync(leafCertPath, 'utf8'),
      leafKeyPem: fs.readFileSync(leafKeyPath, 'utf8'),
      caCerPath,
      caPemPath,
      created: false
    };
  }

  fs.mkdirSync(dir, { recursive: true });
  const made = generateAuthority();
  fs.writeFileSync(caPemPath, made.caCertPem, 'utf8');
  fs.writeFileSync(caCerPath, made.caCertPem, 'utf8');   // certutil 认 PEM 也能装，扩展名用 .cer 方便双击
  fs.writeFileSync(caKeyPath, made.caKeyPem, { mode: 0o600 });
  fs.writeFileSync(leafCertPath, made.leafCertPem, 'utf8');
  fs.writeFileSync(leafKeyPath, made.leafKeyPem, { mode: 0o600 });
  return {
    caCertPem: made.caCertPem,
    caKeyPem: made.caKeyPem,
    leafCertPem: made.leafCertPem,
    leafKeyPem: made.leafKeyPem,
    caCerPath,
    caPemPath,
    created: true
  };
}

module.exports = {
  DEFAULT_NAMES,
  generateAuthority,
  loadOrCreate,
  toPem
};
