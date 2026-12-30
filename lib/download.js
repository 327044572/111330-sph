/**
 * 带解密的流式下载。
 *
 * 视频号加密的只有前 encLimit（通常 128KB）字节，所以边下边解：
 * 先把头部攒够 → 自动试出能解出 "ftyp" 的密钥流变体 → 头部解密后写入 →
 * 剩下的原样写入。全程不用把整个视频放进内存。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { userError, abortError } = require('../kit/main/util');
const decrypt = require('./decrypt');

const MAX_REDIRECTS = 6;
const TIMEOUT_MS = 30000;
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function looksLikeHtml(head, contentType) {
  const type = String(contentType || '').toLowerCase();
  if (type.includes('text/html')) return true;
  return head && head.length > 20 && /^\s*(<!doctype|<html)/i.test(head.toString('utf8', 0, Math.min(head.length, 200)));
}

/** 打开一个可读流，自动跟 3xx 跳转 */
function openStream(targetUrl, options) {
  const o = options || {};
  const signal = o.signal;
  const headers = Object.assign({
    'User-Agent': o.userAgent || UA_DESKTOP,
    Accept: '*/*',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  }, o.headers || {});

  return new Promise((resolve, reject) => {
    let redirects = 0;

    const go = (url) => {
      let parsed;
      try {
        parsed = new URL(url);
      } catch (e) {
        reject(userError('视频地址无效'));
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        reject(userError('视频地址协议不支持'));
        return;
      }
      const mod = parsed.protocol === 'http:' ? http : https;
      const req = mod.request(parsed, { method: 'GET', headers, timeout: TIMEOUT_MS }, (res) => {
        const status = Number(res.statusCode) || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          redirects += 1;
          if (redirects > MAX_REDIRECTS) {
            reject(userError('视频地址跳转次数过多'));
            return;
          }
          let next;
          try {
            next = new URL(res.headers.location, url).href;
          } catch (e) {
            reject(userError('视频地址跳转失败'));
            return;
          }
          go(next);
          return;
        }
        if (status === 403) {
          res.resume();
          reject(userError('服务器拒绝访问（403）：链接可能已过期，请在页面里重新播放一次再下载'));
          return;
        }
        if (status === 404) {
          res.resume();
          reject(userError('视频地址已失效（404），请重新播放后再试'));
          return;
        }
        if (status >= 400) {
          res.resume();
          reject(userError(`下载失败：服务器返回 ${status}`));
          return;
        }
        resolve({ req, res, finalUrl: url });
      });
      req.on('timeout', () => req.destroy(userError('连接超时，请检查网络')));
      req.on('error', (err) => {
        if (signal && signal.aborted) reject(abortError());
        else reject(err && err.code === 'ENOTFOUND' ? userError('域名解析失败，请检查网络') : err);
      });
      if (signal) {
        if (signal.aborted) {
          req.destroy(abortError());
          return;
        }
        signal.addEventListener('abort', () => req.destroy(abortError()), { once: true });
      }
      req.end();
    };

    go(targetUrl);
  });
}

function uniquePath(filePath) {
  if (!fs.existsSync(filePath)) return filePath;
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  for (let i = 1; i < 1000; i += 1) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return filePath;
}

/**
 * 下载一个视频并解密。
 *
 * @param {object} options
 *   url, decodeKey, encLimit, filePath, headers, signal,
 *   preferredVariant, onProgress({received,total,percent,speed})
 * @returns {Promise<{path:string,size:number,variant:string,encrypted:boolean}>}
 */
async function downloadVideo(options) {
  const o = options || {};
  const filePath = uniquePath(String(o.filePath));
  const partPath = filePath + '.part';
  const signal = o.signal;
  const { res } = await openStream(o.url, { headers: o.headers, signal, userAgent: o.userAgent });
  const headerEncLen = Number(res.headers['x-enclen']) || 0;
  const encLimit = Math.max(0, headerEncLen || Number(o.encLimit) || decrypt.DEFAULT_ENC_LIMIT);
  const total = Math.max(0, Number(res.headers['content-length']) || 0);
  const contentType = res.headers['content-type'];

  const out = fs.createWriteStream(partPath);
  const startedAt = Date.now();
  let received = 0;
  let written = 0;
  let head = Buffer.alloc(0);
  let headDone = false;
  let variant = '';
  let encrypted = false;
  let lastEmit = 0;
  let lastBytes = 0;
  let lastAt = startedAt;

  const report = (force) => {
    if (!o.onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmit < 200) return;
    lastEmit = now;
    const speed = now > lastAt ? (received - lastBytes) / ((now - lastAt) / 1000) : 0;
    lastBytes = received;
    lastAt = now;
    o.onProgress({
      received,
      total,
      percent: total > 0 ? Math.min(100, (received / total) * 100) : 0,
      speed
    });
  };

  const finishHead = (buffer) => {
    headDone = true;
    if (!decrypt.looksEncrypted(buffer)) {
      written = buffer.length;
      out.write(buffer);
      return;
    }
    if (!o.decodeKey) {
      const err = userError('这个视频是加密流，暂未拿到解密密钥；请在「打开视频号」浏览窗口点开播放，或开启设置页「抓包模式」后按 F5 刷新页面获取密钥再下载');
      err.code = 'MISSING_KEY';
      throw err;
    }
    const found = decrypt.detect(buffer, o.decodeKey, Math.min(encLimit, buffer.length), o.preferredVariant);
    if (!found) {
      throw userError('解密失败：密钥或加密长度不对。可以换一个视频再试，或在设置里把「加密长度」改成 131072');
    }
    variant = found.variant;
    encrypted = true;
    // detect 只解了头部探测用的长度，这里按完整长度重新解一次
    const size = Math.min(encLimit, buffer.length);
    const full = Buffer.from(buffer);
    decrypt.applyVariant(full, o.decodeKey, size, variant);
    written = full.length;
    out.write(full);
  };

  try {
    for await (const chunk of res) {
      received += chunk.length;
      if (!headDone) {
        head = Buffer.concat([head, chunk]);
        if (head.length >= Math.max(encLimit, 8)) {
          if (looksLikeHtml(head, contentType)) throw userError('下载到的是网页而不是视频，链接可能已过期，请重新播放后再试');
          finishHead(head);
          head = Buffer.alloc(0);
        }
      } else {
        written += chunk.length;
        if (!out.write(chunk)) {
          await new Promise((resolve) => out.once('drain', resolve));
        }
      }
      report(false);
      if (signal && signal.aborted) throw abortError();
    }
    if (!headDone) {
      if (head.length === 0) throw userError('下载到的文件是空的，请重新播放后再试');
      if (looksLikeHtml(head, contentType)) throw userError('下载到的是网页而不是视频，链接可能已过期，请重新播放后再试');
      finishHead(head);
    }
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });
    report(true);
  } catch (err) {
    // 先把写流真正关掉（Windows 上句柄没关时删不掉文件），再删 .part
    await new Promise((resolve) => {
      if (out.closed || out.destroyed) return resolve();
      out.once('close', resolve);
      try { out.destroy(); } catch (e) { resolve(); }
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try { fs.unlinkSync(partPath); break; } catch (e) {
        if (attempt === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw err;
  }

  try {
    fs.renameSync(partPath, filePath);
  } catch (e) {
    try { fs.unlinkSync(partPath); } catch (err) { /* ignore */ }
    throw userError('保存文件失败：' + ((e && e.message) || e));
  }

  return { path: filePath, size: written, variant, encrypted };
}

module.exports = { downloadVideo, openStream, uniquePath, UA_DESKTOP, looksLikeHtml };
