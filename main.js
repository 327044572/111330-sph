/**
 * 视频号下载 / 直播录制。
 *
 * 组成：
 * - 主窗口（ui/index.html）：视频列表、直播列表、任务、历史、设置。
 * - 浏览窗口：插件自己的 BrowserWindow 打开 channels.weixin.qq.com，用 preload 在
 *   页面脚本执行前注入钩子，抓页面里带 decodeKey 的 JSON 和直播流地址。
 * - 网络监听：ctx.partition 上的 webRequest.onHeadersReceived，用来
 *   ① 去掉视频号页面的 CSP（否则注入脚本被拦）② 记录媒体响应的 X-enclen
 *   ③ 直接抓到直播的 .flv / .m3u8 地址。
 * - 下载：Node 流式下载 + 前 128KB ISAAC64 解密，保存到插件下载目录。
 * - 直播：组件市场里的 ffmpeg 拉流录制（-c copy），停止后换封装成 mp4。
 * - 抓包模式（可选，用户手动开）：本机代理 + 自签证书，抓真实微信客户端播放时的
 *   get_feed_info / 媒体地址，用来应付分享短链那种光靠网页拿不到 token 的情况。
 *
 * 默认不启动代理、不装任何证书，也不需要管理员权限；抓包模式要用户自己点启动并确认装证书。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const electron = require('electron');
const { createApp } = require('./kit/main/app');
const { sanitizeFilename, userError } = require('./kit/main/util');
const finder = require('./lib/finder');
const decrypt = require('./lib/decrypt');
const { downloadVideo, UA_DESKTOP } = require('./lib/download');
const { recordLive } = require('./lib/live');
const official = require('./lib/official');
const { createSniffer } = require('./lib/sniffer');
const systemProxy = require('./lib/systemproxy');

const HOME_URL = 'https://channels.weixin.qq.com/web/pages/home';
const REFERER = 'https://channels.weixin.qq.com/';
const MAX_ITEMS = 300;
const MAX_LIVES = 40;
const LOGIN_TIMEOUT = 3 * 60 * 1000;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const HOOK_CHANNEL_SUFFIX = ':hook';

const state = {
  videos: new Map(),
  lives: new Map(),
  encLimits: new Map(),
  plainIds: new Set(),
  recording: new Map(),
  browser: {
    win: null,
    url: '',
    title: '',
    loading: false,
    error: '',
    history: [],
    index: -1
  },
  hookReady: false,
  captureInstalled: false,
  resolver: {
    win: null,
    resolving: false,
    ticket: 0
  },
  sniffer: null,
  sniffStartedAt: 0,   // 本次抓包开始的时间，用来判断「一直没收到页面回传」
  probeHits: 0,        // 探测脚本回传次数
  probeSeenAt: 0,
  qualBudget: 0        // 这一轮抓包还允许给几条视频实测清晰度大小
};

let app = null;
let pluginId = 'com.111330.sph';

// ---------------------------------------------------------------- 小工具

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function mmss(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${m}:${p(s)}`;
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== target) continue;
    const value = headers[key];
    return Array.isArray(value) ? String(value[0] || '') : String(value || '');
  }
  return '';
}

function hostOf(url) {
  try {
    return new URL(String(url)).host.toLowerCase();
  } catch (e) {
    return '';
  }
}

/** 从用户粘贴的分享内容里取出链接 */
function pickLink(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const hit = raw.match(/https?:\/\/[^\s"'<>，。；！？、）】》）)]+/i);
  if (hit) return hit[0].replace(/[.,;:!?]+$/, '');
  if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$)/i.test(raw)) return `https://${raw.replace(/[.,;:!?]+$/, '')}`;
  return '';
}

/**
 * 推导条目的密钥/加密状态，供界面展示：
 * - 'plain'   已确认为未加密/明文视频（无需密钥，可直接下载播放）
 * - 'ready'   已拿到解密密钥（可解密）
 * - 'missing' 已确认加密但缺少解密密钥（缺密钥）
 * - 'unknown' 暂未确认是否加密（可直接尝试下载，下载时会自动检测文件头）
 */
function keyStateOf(item) {
  if (!item) return 'unknown';
  if (item.encrypted === false) return 'plain';
  if (item.decodeKey) return 'ready';
  if (item.encrypted === true || (Number(item.encLimit) || 0) > 0) return 'missing';
  return 'unknown';
}

function viewVideo(item) {
  const keyState = keyStateOf(item);
  return {
    id: item.id,
    title: item.title,
    author: item.author,
    cover: item.cover,
    url: item.url,
    live: false,
    hasKey: !!item.decodeKey,
    encrypted: item.encrypted === true ? true : (item.encrypted === false ? false : null),
    keyState,
    encLimit: item.encLimit || 0,
    from: item.from || '',
    specs: (item.specs || []).map((spec) => ({ format: spec.format, label: finder.specLabel(spec) })),
    at: item.at
  };
}

function viewLive(item) {
  return {
    id: item.id,
    title: item.title,
    author: item.author,
    cover: item.cover,
    url: item.url,
    live: true,
    at: item.at
  };
}

function snapshotLists() {
  const videos = Array.from(state.videos.values())
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, MAX_ITEMS)
    .map(viewVideo);
  const lives = Array.from(state.lives.values())
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, MAX_LIVES)
    .map(viewLive);
  return { videos, lives };
}

function emitItems() {
  if (app) app.emit('items', snapshotLists());
}

function emitBrowser() {
  if (!app) return;
  const b = state.browser;
  app.emit('browser:state', browserSnapshot());
}

function browserSnapshot() {
  const b = state.browser;
  return {
    open: !!(b.win && !b.win.isDestroyed()),
    url: b.url,
    title: b.title,
    loading: b.loading,
    error: b.error,
    canBack: b.index > 0,
    canForward: b.index >= 0 && b.index < b.history.length - 1,
    hookReady: state.hookReady,
    home: HOME_URL
  };
}

// ---------------------------------------------------------------- 浏览窗口

function ensureBrowser() {
  const b = state.browser;
  if (b.win && !b.win.isDestroyed()) return b.win;

  const win = new electron.BrowserWindow({
    width: 1200,
    height: 860,
    minWidth: 720,
    minHeight: 520,
    title: '视频号下载 · 浏览窗口',
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      partition: app.ctx.partition || undefined,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  b.win = win;
  b.url = '';
  b.title = '';
  b.loading = false;
  b.error = '';
  b.history = [];
  b.index = -1;
  state.hookReady = false;

  try { win.webContents.setUserAgent(UA_DESKTOP); } catch (e) { /* ignore */ }
  attachBrowserEvents(win);
  return win;
}

function stripEvent(args) {
  const list = Array.isArray(args) ? args.slice() : [];
  if (list.length >= 2 && (list[0] === null || typeof list[0] === 'object')) list.shift();
  return list;
}

function pushHistory(url) {
  const b = state.browser;
  if (b.index >= 0 && b.history[b.index] === url) return;
  b.history = b.history.slice(0, b.index + 1);
  b.history.push(url);
  b.index = b.history.length - 1;
}

/** 钩子没装上时用 executeJavaScript 补一次（preload 注入失败的兜底） */
async function ensureHook(win) {
  if (!win || win.isDestroyed()) return;
  let ok = false;
  try {
    ok = await win.webContents.executeJavaScript('!!window.__SPH_HOOK__', false);
  } catch (e) {
    return;
  }
  if (!ok) {
    try {
      const source = fs.readFileSync(path.join(__dirname, 'lib', 'inject.js'), 'utf8');
      await win.webContents.executeJavaScript(source, false);
      ok = true;
    } catch (e) {
      app.log('补注入脚本失败：', (e && e.message) || e);
    }
  }
  if (ok && !state.hookReady) {
    state.hookReady = true;
    emitBrowser();
  } else if (!ok && state.hookReady) {
    state.hookReady = false;
    emitBrowser();
  }
}

function attachBrowserEvents(win) {
  const wc = win.webContents;

  wc.on('did-start-loading', () => {
    state.browser.loading = true;
    emitBrowser();
  });
  wc.on('did-stop-loading', () => {
    state.browser.loading = false;
    emitBrowser();
  });
  wc.on('did-navigate', (...args) => {
    const list = stripEvent(args);
    onNavigated(String(list[0] || ''));
  });
  wc.on('did-navigate-in-page', (...args) => {
    const list = stripEvent(args);
    if (list[1] === false) return;
    onNavigated(String(list[0] || ''));
    ensureHook(win);
  });
  wc.on('page-title-updated', (...args) => {
    const list = stripEvent(args);
    const title = String(list[0] || '');
    if (title) {
      state.browser.title = title;
      emitBrowser();
    }
  });
  wc.on('did-fail-load', (...args) => {
    const list = stripEvent(args);
    const code = Number(list[0]);
    const desc = String(list[1] || '');
    const isMain = list[3] !== false;
    if (!isMain) return;
    if (code === -3 || /ERR_ABORTED/i.test(desc)) return;
    state.browser.error = `页面没打开（${desc || code}），请检查网络后重试`;
    state.browser.loading = false;
    emitBrowser();
  });
  wc.on('did-finish-load', () => {
    ensureHook(win);
    emitBrowser();
  });

  win.on('closed', () => {
    if (state.browser.win === win) {
      state.browser.win = null;
      state.browser.loading = false;
      state.browser.url = '';
      state.browser.title = '';
      state.browser.error = '';
      state.browser.history = [];
      state.browser.index = -1;
      state.hookReady = false;
      emitBrowser();
    }
  });
}

function onNavigated(url) {
  if (!/^https?:\/\//i.test(url)) return;
  state.browser.url = url;
  state.browser.error = '';
  pushHistory(url);
  emitBrowser();
}

function navigate(input) {
  const link = pickLink(input);
  if (!link) throw userError('没找到链接，请粘贴视频号分享链接或页面地址');
  const host = hostOf(link);
  if (!/(^|\.)(weixin\.qq\.com|qq\.com)$/i.test(host)) {
    throw userError('只能打开微信视频号的页面（channels.weixin.qq.com）');
  }
  const win = ensureBrowser();
  win.show();
  win.focus();
  win.loadURL(link, { userAgent: UA_DESKTOP }).catch((err) => {
    const msg = String((err && err.message) || err);
    if (/ERR_ABORTED/.test(msg)) return;
    state.browser.error = '页面没打开：' + msg.slice(0, 120);
    emitBrowser();
  });
  state.browser.url = link;
  return browserSnapshot();
}

// ---------------------------------------------------------------- 分享链接解析

function ensureResolverWindow() {
  const r = state.resolver;
  if (r.win && !r.win.isDestroyed()) return r.win;
  const win = new electron.BrowserWindow({
    width: 1000,
    height: 780,
    show: false,
    title: '腾讯元宝',
    webPreferences: {
      partition: app.ctx.partition || undefined,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  try { win.webContents.setUserAgent(UA_DESKTOP); } catch (e) { /* ignore */ }
  win.on('closed', () => {
    if (state.resolver.win === win) state.resolver.win = null;
  });
  r.win = win;
  return win;
}

/**
 * 元宝接口要求登录时：窗口已经露出来，等用户扫码，然后每 3 秒重试一次解析。
 * 最多等 3 分钟，超时就把「需要登录」的错误抛回去。
 */
async function waitForLogin(win, link) {
  const deadline = Date.now() + LOGIN_TIMEOUT;
  let lastError = null;
  while (Date.now() < deadline) {
    await delay(3000);
    if (!win || win.isDestroyed()) {
      throw new Error('已关闭腾讯元宝登录窗口，如需解析请重新粘贴链接');
    }
    try {
      return await official.parseInPage(win.webContents, link);
    } catch (err) {
      lastError = err;
      if (!/需要登录/.test(String(err && err.message))) throw err;
    }
  }
  throw lastError || new Error('等登录超时了，请登录腾讯元宝后再点一次「打开链接」');
}

/**
 * 分享短链（weixin.qq.com/sph/...）走官方解析链路：元宝页面拿 token/eid → 视频号接口拿播放地址。
 * 解析出来后直接把视频放进「视频下载」列表，用户点下载即可。
 * 元宝要求登录时先返回 pending，登录完在后台接着解析（IPC 有 60 秒超时，不能一直等）。
 */
async function resolveShareLink(link) {
  if (state.resolver.resolving) throw userError('正在解析上一个分享链接，请稍等几秒');
  const ticket = ++state.resolver.ticket;
  state.resolver.resolving = true;
  let pending = false;
  try {
    const win = ensureResolverWindow();
    await official.ensurePage(win).catch((err) => {
      // 页面没就绪时把窗口露出来，用户能看见是在登录/加载
      try { win.show(); } catch (e) { /* ignore */ }
      throw err;
    });
    try {
      const parsed = await official.parseInPage(win.webContents, link);
      return await finishShare(parsed, link);
    } catch (err) {
      if (!/需要登录/.test(String(err && err.message))) throw err;
      try { win.show(); win.focus(); } catch (e) { /* ignore */ }
      if (app) app.emit('resolver:login', { message: '需要登录腾讯元宝：在弹出的窗口里扫码，登录后会自动接着解析' });
      // 扫码可能要一会儿，挂到后台继续等，这次调用先返回
      pending = true;
      waitForLogin(win, link)
        .then((parsed) => finishShare(parsed, link))
        .catch((e) => {
          if (app) app.emit('link:failed', { message: String((e && e.message) || e || '解析失败') });
        })
        .finally(() => {
          if (state.resolver.ticket === ticket) state.resolver.resolving = false;
        });
      return Object.assign({ resolved: false, pending: true }, browserSnapshot());
    }
  } catch (err) {
    throw userError(String((err && err.message) || err || '解析分享链接失败'));
  } finally {
    if (!pending && state.resolver.ticket === ticket) state.resolver.resolving = false;
  }
}

async function finishShare(parsed, link) {
  const feed = await official.fetchFeed(parsed.token, parsed.exportId);
  const video = official.toVideoItem(feed, link);
  ingest({ videos: [video], lives: [] });
  // 解析成功后把分享页也打开，方便用户核对是哪条
  try { navigate(link); } catch (e) { /* ignore */ }
  if (app) app.emit('link:resolved', { itemId: video.id, title: video.title });
  return Object.assign({ resolved: true, itemId: video.id, title: video.title }, browserSnapshot());
}

function openLink(input) {
  const link = pickLink(input);
  if (!link) throw userError('没找到链接，请粘贴视频号分享链接或页面地址');
  if (official.isShareLink(link)) return resolveShareLink(link);
  return navigate(link);
}

function goBack() {
  const b = state.browser;
  if (!b.win || b.win.isDestroyed() || b.index <= 0) return;
  b.index -= 1;
  b.win.loadURL(b.history[b.index], { userAgent: UA_DESKTOP }).catch(() => {});
}

function goForward() {
  const b = state.browser;
  if (!b.win || b.win.isDestroyed() || b.index >= b.history.length - 1) return;
  b.index += 1;
  b.win.loadURL(b.history[b.index], { userAgent: UA_DESKTOP }).catch(() => {});
}

function reload() {
  const b = state.browser;
  if (!b.win || b.win.isDestroyed()) return;
  b.win.webContents.reload();
}

// ---------------------------------------------------------------- 数据收集

function trim() {
  const dropOldest = (map, max) => {
    if (map.size <= max) return;
    const sorted = Array.from(map.entries()).sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    for (const [key] of sorted.slice(0, map.size - max)) map.delete(key);
  };
  dropOldest(state.videos, MAX_ITEMS);
  dropOldest(state.lives, MAX_LIVES);
}

function deriveEncrypted(video, prev, encLimit, headerPlain) {
  const key = (video && video.decodeKey) || (prev && prev.decodeKey) || '';
  if (encLimit > 0) return true;
  if (key) return prev && prev.encrypted === false ? false : true;
  if (headerPlain) return false;
  if (typeof video.encrypted === 'boolean') return video.encrypted;
  if (prev && typeof prev.encrypted === 'boolean') return prev.encrypted;
  if (video.from === 'share' || (prev && prev.from === 'share')) return false;
  return null;
}

function syncMediaEncryption(mediaId, encLen, encrypted) {
  if (!mediaId) return false;
  let changed = false;
  for (const video of state.videos.values()) {
    if (!video) continue;
    const matched = video.id === mediaId || (video.url && finder.identity(video.url) === mediaId);
    if (!matched) continue;
    if (encrypted) {
      if (video.encLimit !== encLen) { video.encLimit = encLen; changed = true; }
      if (video.encrypted !== true) { video.encrypted = true; changed = true; }
    } else if (!video.decodeKey) {
      if (video.encLimit !== 0) { video.encLimit = 0; changed = true; }
      if (video.encrypted !== false) { video.encrypted = false; changed = true; }
    }
  }
  if (changed) emitItems();
  return changed;
}

function ingest(result) {
  if (!result) return;
  let changed = false;

  for (const video of result.videos || []) {
    if (!video || !video.id) continue;
    const prev = state.videos.get(video.id);
    const mediaId = video.url ? finder.identity(video.url) : '';
    const encLimit = state.encLimits.get(video.id)
      || (mediaId && state.encLimits.get(mediaId))
      || (Number(video.encLimit) || 0)
      || (prev && prev.encLimit)
      || 0;
    const headerPlain = state.plainIds.has(video.id) || (mediaId && state.plainIds.has(mediaId));
    const nextEncrypted = deriveEncrypted(video, prev, encLimit, headerPlain);
    if (prev) {
      // 地址里的 token 会变，新的更新更好；标题/密钥/画质/加密状态缺的补上
      let updated = false;
      if (video.url && video.url !== prev.url) { prev.url = video.url; updated = true; }
      prev.at = Date.now();
      if (video.decodeKey && video.decodeKey !== prev.decodeKey) { prev.decodeKey = video.decodeKey; updated = true; }
      if (!isPlaceholderTitle(video.title) && video.title !== prev.title) { prev.title = video.title; updated = true; }
      if (video.author && video.author !== prev.author) { prev.author = video.author; updated = true; }
      if (video.cover && video.cover !== prev.cover) { prev.cover = video.cover; updated = true; }
      if (video.specs && video.specs.length && JSON.stringify(video.specs) !== JSON.stringify(prev.specs || [])) {
        prev.specs = video.specs;
        updated = true;
      }
      if (encLimit && encLimit !== prev.encLimit) { prev.encLimit = encLimit; updated = true; }
      if (nextEncrypted !== prev.encrypted) { prev.encrypted = nextEncrypted; updated = true; }
      if (updated) changed = true;
    } else {
      state.videos.set(video.id, Object.assign({}, video, { encLimit, encrypted: nextEncrypted, at: Date.now() }));
      changed = true;
    }
  }

  for (const live of result.lives || []) {
    if (!live || !live.id) continue;
    const prev = state.lives.get(live.id);
    if (prev) {
      let updated = false;
      if (live.url && live.url !== prev.url) { prev.url = live.url; updated = true; }
      prev.at = Date.now();
      if (live.title && live.title !== prev.title) { prev.title = live.title; updated = true; }
      if (live.author && live.author !== prev.author) { prev.author = live.author; updated = true; }
      if (live.cover && live.cover !== prev.cover) { prev.cover = live.cover; updated = true; }
      if (updated) changed = true;
    } else {
      state.lives.set(live.id, Object.assign({}, live, { at: Date.now() }));
      changed = true;
    }
  }

  trim();
  if (changed) emitItems();
}

function addLiveFromUrl(url, title) {
  const id = 'live:' + finder.identity(url);
  const prev = state.lives.get(id);
  if (prev) {
    prev.url = url;
    prev.at = Date.now();
    if (title) prev.title = title;
    emitItems();
    return;
  }
  state.lives.set(id, {
    id,
    url,
    title: title || state.browser.title || '视频号直播',
    author: '',
    cover: '',
    live: true,
    kind: 'live',
    at: Date.now()
  });
  trim();
  emitItems();
}

function onHook(message) {
  if (!message || typeof message !== 'object') return;
  if (message.kind === 'ready') {
    if (!state.hookReady) {
      state.hookReady = true;
      emitBrowser();
    }
    return;
  }
  const data = message.data;
  if (!data || typeof data.text !== 'string') return;
  try {
    ingest(finder.extractText(data.text));
  } catch (err) {
    app.log('解析页面数据失败：', (err && err.message) || err);
  }
}

function installCapture() {
  if (state.captureInstalled) return;
  let ses = null;
  try {
    ses = electron.session.fromPartition(app.ctx.partition || '');
  } catch (e) {
    ses = null;
  }
  if (!ses || !ses.webRequest || typeof ses.webRequest.onHeadersReceived !== 'function') {
    app.log('当前会话不支持 webRequest，直播地址可能抓不到');
    return;
  }
  app.log('安装网络监听：', app.ctx.partition || '(默认会话)');
  ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, (details, callback) => {
    const out = {};
    try {
      const url = String((details && details.url) || '');
      const host = hostOf(url);
      const headers = (details && details.responseHeaders) || {};

      // 视频号页面的 CSP 会拦住 preload 注入的内联脚本，这里去掉
      if (/(^|\.)channels\.weixin\.qq\.com$/i.test(host)) {
        const kept = {};
        let removed = false;
        for (const key of Object.keys(headers)) {
          if (/^content-security-policy(-report-only)?$/i.test(key.trim())) {
            removed = true;
            continue;
          }
          kept[key] = headers[key];
        }
        if (removed) out.responseHeaders = kept;
      }

      // X-enclen：加密长度，按媒体身份记下来（>0 为加密，显式 0 为未加密）
      const rawEncLen = headerValue(headers, 'x-enclen').trim();
      if (rawEncLen !== '') {
        const encLen = Number(rawEncLen);
        if (Number.isFinite(encLen) && encLen > 0) {
          const id = finder.identity(url);
          state.encLimits.set(id, encLen);
          state.plainIds.delete(id);
          syncMediaEncryption(id, encLen, true);
        } else if (encLen === 0) {
          const id = finder.identity(url);
          state.encLimits.delete(id);
          state.plainIds.add(id);
          syncMediaEncryption(id, 0, false);
        }
      }

      // 直播流地址：页面自己拉的 .flv / 直播 m3u8
      if (url && finder.isLiveUrl(url)) {
        const type = headerValue(headers, 'content-type');
        if (!type || /video|flv|mpegurl|octet-stream/i.test(type)) {
          addLiveFromUrl(url, state.browser.title);
        }
      }
    } catch (err) {
      app.log('处理网络响应失败：', (err && err.message) || err);
    }
    try { callback(out); } catch (e) { /* 宿主已收回回调 */ }
  });
  state.captureInstalled = true;
}

async function cookieHeaderFor(url) {
  try {
    const ses = electron.session.fromPartition(app.ctx.partition || '');
    const list = await ses.cookies.get({ url });
    return (list || []).map((c) => `${c.name}=${c.value}`).join('; ');
  } catch (e) {
    return '';
  }
}

function encLimitOf(item) {
  const mediaId = item && item.url ? finder.identity(item.url) : '';
  const fromHeader = (item && state.encLimits.get(item.id))
    || (mediaId && state.encLimits.get(mediaId))
    || (item && Number(item.encLimit))
    || 0;
  const configured = Number(app.settings.get('encLimit')) || 0;
  return fromHeader || configured || decrypt.DEFAULT_ENC_LIMIT;
}

// ---------------------------------------------------------------- 抓包模式

function emitSniffer() {
  if (!app) return;
  app.emit('sniffer:state', snifferState());
}

function ensureSniffer() {
  if (state.sniffer) return state.sniffer;
  state.sniffer = createSniffer({
    dir: app.dataDir,
    host: '127.0.0.1',
    port: Number(app.settings.get('snifferPort')) || 8899,
    log: (...args) => app.log('[抓包]', ...args),
    // 视频号的接口数据不走系统代理，只能往页面里注入脚本，从播放器手里拿「地址 + 密钥」
    probe: true,
    onProbe: (text) => {
      try {
        ingestProbe(text);
      } catch (err) {
        app.log('处理页面回传失败：', (err && err.message) || err);
      }
    },
    onFeed: (json, meta) => {
      try {
        ingestCapturedFeed(json, meta);
      } catch (err) {
        app.log('处理抓到的视频信息失败：', (err && err.message) || err);
      }
      emitSniffer();
    },
    onMedia: (item) => {
      try {
        ingestCapturedMedia(item);
      } catch (err) {
        app.log('处理抓到的媒体地址失败：', (err && err.message) || err);
      }
      emitSniffer();
    }
  });
  return state.sniffer;
}

function snifferState() {
  const base = state.sniffer
    ? state.sniffer.state()
    : {
      running: false,
      host: '127.0.0.1',
      port: Number(app.settings.get('snifferPort')) || 8899,
      address: `127.0.0.1:${Number(app.settings.get('snifferPort')) || 8899}`,
      requests: 0,
      decrypted: 0,
      feeds: 0,
      medias: 0,
      lastError: '',
      caPath: '',
      captures: []
    };
  // 探测脚本只有在视频号页面「重新加载」时才会注入。跑了半分钟还一条回传都没有，
  // 基本就是页面还停在开抓包之前加载的那份，界面要提示用户切一下入口。
  const idle = Date.now() - (state.probeSeenAt || state.sniffStartedAt || 0);
  base.probeHits = state.probeHits || 0;
  base.probeHint = !!(base.running && (state.probeHits || 0) === 0 && idle > 30000);
  return base;
}

/** 页面探测回传的文案：密钥 -> 这条作品的文字，用来当标题 */
const probeCaptions = new Map();

/** 页面探测回传的清晰度表：密钥 -> [{label, url, key, h, size}] */
const probeSpecs = new Map();
/** 一条视频能做哪几档清晰度：密钥 -> ['xWT111', 'xWT156', ...] */
const probeQuals = new Map();

/** 还没拿到文案时先占位；占位标题不能盖掉已经拿到的真标题 */
const PROBE_TITLE_PLACEHOLDER = '视频号视频（抓包）';

function isPlaceholderTitle(title) {
  return !title || title === '视频号视频' || title === PROBE_TITLE_PLACEHOLDER;
}

function seedItemId(seed) {
  return 'sph:k' + seed;
}

const QUALITY_NAMES = ['原画', '高清', '标清', '省流'];

function sizeText(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.round(n / 1024)}KB`;
}

/** 清晰度表变成插件列表里的画质下拉项；format 用 v0 / v1 … 指回对应变体 */
function specListOf(variants) {
  return (variants || []).map((variant, index) => {
    const parts = [];
    const height = Number(variant.h) || 0;
    if (height) parts.push(`${height}P`);
    else if (variants.length <= QUALITY_NAMES.length) parts.push(QUALITY_NAMES[index]);
    else parts.push(`清晰度 ${index + 1}`);
    const size = sizeText(variant.size);
    if (size) parts.push(size);
    return { format: 'v' + index, name: parts.join(' ') };
  });
}

/** 同一个地址换一档清晰度：只动 X-snsvideoflag，密钥和 token 都不变 */
function swapQualityFlag(url, flag) {
  if (!flag) return url;
  if (/[?&]X-snsvideoflag=/i.test(url)) {
    return url.replace(/([?&]X-snsvideoflag=)[^&]*/i, `$1${encodeURIComponent(flag)}`);
  }
  return url + (url.includes('?') ? '&' : '?') + 'X-snsvideoflag=' + encodeURIComponent(flag);
}

/** 只问一下这一档有多大（拿到响应头就断开），用来给画质下拉写大小 */
function measureRemoteSize(url) {
  return new Promise((resolve) => {
    let req = null;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try { if (req) req.destroy(); } catch (err) { /* ignore */ }
      resolve(value);
    };
    try {
      if (!/^https?:\/\//i.test(String(url || ''))) {
        resolve(0);
        return;
      }
      const mod = /^http:\/\//i.test(url) ? http : https;
      req = mod.request(url, {
        method: 'GET',
        headers: { 'User-Agent': UA_DESKTOP, Referer: REFERER }
      }, (res) => {
        const len = Number(res.headers['content-length'] || 0);
        done(len > 0 ? len : 0);
        try { res.destroy(); } catch (err) { /* ignore */ }
      });
    } catch (err) {
      resolve(0);
      return;
    }
    req.setTimeout(8000, () => done(0));
    req.on('error', () => done(0));
    req.end();
  });
}

/**
 * 给这条视频补清晰度：页面只给一档地址，但地址里的 X-snsvideoflag 一换就是另一档，
 * 密钥不用换。这里把每一档都问一下大小，按大到小排成画质下拉。
 */
async function fillQualities(seed) {
  const item = probeItemFor(seed);
  const flags = probeQuals.get(seed);
  if (!item || !flags || !flags.length) return;
  const key = flags.join(',');
  if (item.qualKey === key && item.variants && item.variants.length) return;
  // 一条要问好几档大小，一次抓包只给前几条量，别整页几十条都发一遍
  if (!item.qualKey) {
    if ((state.qualBudget || 0) <= 0) return;
    state.qualBudget -= 1;
  }
  item.qualKey = key;
  const variants = flags.map((flag) => ({ flag, url: swapQualityFlag(item.url, flag), key: item.decodeKey }));
  const sizes = await Promise.all(variants.map((variant) => measureRemoteSize(variant.url)));
  sizes.forEach((size, index) => { variants[index].size = size; });
  // 问不到大小的档（比如这档已经下线）就别放进下拉
  const usable = variants.filter((variant) => (variant.size || 0) > 0);
  const sorted = (usable.length ? usable : variants).sort((a, b) => (b.size || 0) - (a.size || 0));
  // 两档大小一模一样就是同一份文件，留一个
  const finalList = [];
  for (const variant of sorted) {
    if (finalList.some((kept) => (kept.size || 0) === (variant.size || 0))) continue;
    finalList.push(variant);
  }
  const current = probeItemFor(seed);
  if (!current) return;   // 等大小的这会儿被删了
  current.variants = finalList;
  current.specs = specListOf(finalList);
  emitItems();
}

/** 量大小要发请求，一条一条排队来，别一下涌出去一堆 */
let qualQueue = Promise.resolve();
function queueQualities(seed) {
  qualQueue = qualQueue.then(() => fillQualities(seed)).catch(() => {});
  return qualQueue;
}

/** 按回传的密钥找那条视频：可能因为同一条视频被合并过，id 不是 spr:k<密钥> */
function probeItemFor(seed) {
  const direct = state.videos.get(seedItemId(seed));
  if (direct) return direct;
  const entry = probeSpecs.get(seed);
  const first = entry && (entry.variants || [])[0];
  return first ? keyedItemForToken(mediaTokenOf(first.url)) : null;
}

/** 清晰度表到了就把这条的画质补上，不动地址和密钥（那是正在播的那一档） */
function applyProbeSpecs(seed) {
  const item = probeItemFor(seed);
  const entry = probeSpecs.get(seed);
  if (!item || !entry || !(entry.variants || []).length) return false;
  const variants = entry.variants.slice().sort((a, b) => (b.size || 0) - (a.size || 0));
  item.variants = variants;
  item.specs = specListOf(variants);
  return true;
}

/** 地址里的 token 能认出同一条视频：同一作品换个签名/清晰度，token 不变 */
function mediaTokenOf(url) {
  const hit = /[?&]token=([^&#]+)/i.exec(String(url || ''));
  if (!hit) return '';
  try { return decodeURIComponent(hit[1]); } catch (e) { return hit[1]; }
}

/** 这条作品已经有一条带密钥的抓包条目了吗 */
function keyedItemForToken(token) {
  if (!token) return null;
  for (const item of state.videos.values()) {
    if (item.from === 'sniffer' && item.decodeKey && mediaTokenOf(item.url) === token) return item;
  }
  return null;
}

/**
 * 同一条视频被媒体响应、播放器地址、页面数据各自报一遍，只留一条：
 * 优先留带密钥的，其次留标题不是占位的。
 */
function dedupeSnifferByToken() {
  const seen = new Map();
  let changed = false;
  for (const item of Array.from(state.videos.values())) {
    if (item.from !== 'sniffer') continue;
    const token = mediaTokenOf(item.url);
    if (!token) continue;
    const prev = seen.get(token);
    if (!prev) {
      seen.set(token, item);
      continue;
    }
    const prevScore = (prev.decodeKey ? 3 : 0) + (prev.encrypted === false ? 2 : 0) + (isPlaceholderTitle(prev.title) ? 0 : 1);
    const nextScore = (item.decodeKey ? 3 : 0) + (item.encrypted === false ? 2 : 0) + (isPlaceholderTitle(item.title) ? 0 : 1);
    const keep = nextScore > prevScore ? item : prev;
    const drop = keep === item ? prev : item;
    state.videos.delete(drop.id);
    seen.set(token, keep);
    changed = true;
  }
  return changed;
}

/** 地址的 basedata 里列着这条视频能做哪几档清晰度（xWT111 / xA2 这种编码） */
function flagsFromUrl(url) {
  const hit = /[?&]basedata=([^&]+)/i.exec(String(url || ''));
  if (!hit) return [];
  const out = [];
  try {
    let b64 = decodeURIComponent(hit[1]).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const text = Buffer.from(b64, 'base64').toString('latin1');
    for (const flag of text.match(/xWT\d+|xA\d+/g) || []) {
      if (!out.includes(flag)) out.push(flag);
    }
  } catch (err) { /* 解不出来就当没有 */ }
  return out;
}

/**
 * 处理注入脚本的回传。
 *   SEED  播放器交给 worker 的 {地址, 密钥}——这就是能直接下载+解密的组合
 *   PICK  用户在页面上「点选下载」的那条：除了入列，插件直接开始下载
 *   CAP   当时画面上这条作品的文案
 *   SPEC  这条作品的全部清晰度（地址和密钥各自成对）
 *   QUAL  这条作品能做哪几档（X-snsvideoflag 的取值，从 basedata 里解出来）
 */
function ingestProbe(text) {
  state.probeHits += 1;
  state.probeSeenAt = Date.now();
  const parts = String(text || '').split('\t');
  const tag = parts[0];
  if (tag === 'CAP') {
    const seed = parts[1];
    const cap = parts.slice(2).join('\t').trim();
    if (!seed || !cap) return;
    probeCaptions.set(seed, cap);
    // 文案有时比地址晚到：这条已经进列表了就把占位标题换成真文案
    const prev = probeItemFor(seed);
    if (prev && isPlaceholderTitle(prev.title)) {
      prev.title = cap;
      emitItems();
      if (app) app.emit('sniffer:hit', { title: cap, kind: 'media', retitle: true });
    }
    return;
  }
  if (tag === 'QUAL') {
    const seed = String(parts[1] || '');
    const flags = String(parts.slice(2).join('\t') || '')
      .split(/[\s,]+/)
      .map((flag) => flag.trim())
      .filter((flag) => /^(xWT\d+|xA\d+)$/.test(flag));
    if (!seed || !flags.length) return;
    probeQuals.set(seed, flags);
    queueQualities(seed);
    return;
  }
  if (tag === 'SPEC') {
    const seed = String(parts[1] || '');
    let parsed = null;
    try {
      parsed = JSON.parse(parts.slice(2).join('\t'));
    } catch (err) {
      return;
    }
    if (!seed || !parsed || !Array.isArray(parsed.variants)) return;
    const variants = parsed.variants.filter((variant) => variant && typeof variant.url === 'string' && /stodownload/.test(variant.url));
    if (!variants.length) return;
    probeSpecs.set(seed, parsed);
    // 页面数据里的文案比网页正文干净（正文常掺推荐位和统计数字），有就顶掉
    const desc = String(parsed.desc || '').trim();
    if (desc) probeCaptions.set(seed, desc);

    // 页面数据本身就带着「地址 + 解密密钥」，不用等播放器交密钥：没这条就建一条
    const id = seedItemId(seed);
    let item = state.videos.get(id) || keyedItemForToken(mediaTokenOf(variants[0].url));
    let updated = false;
    if (!item) {
      const title = desc || PROBE_TITLE_PLACEHOLDER;
      const specKey = String(variants[0].key || seed).trim();
      ingest({
        videos: [{
          id,
          url: variants[0].url,
          title,
          author: '',
          cover: '',
          decodeKey: specKey === '0' ? '' : specKey,
          specs: [],
          encLimit: decrypt.DEFAULT_ENC_LIMIT,
          encrypted: true,
          live: false,
          kind: 'video',
          from: 'sniffer'
        }],
        lives: []
      });
      item = state.videos.get(id);
      if (app) app.emit('sniffer:hit', { title, kind: 'media' });
    } else if (desc && item.title !== desc) {
      item.title = desc;
      updated = true;
      if (app) app.emit('sniffer:hit', { title: desc, kind: 'media', retitle: true });
    }

    // 这条能做哪几档清晰度，basedata 里就写着，不用等播放器播了才知道
    const flags = flagsFromUrl(variants[0].url);
    if (flags.length > 1) probeQuals.set(seed, flags);

    if (applyProbeSpecs(seed)) updated = true;
    // 媒体响应/播放器地址报的同一条视频只留一条（留带密钥的）
    if (dedupeSnifferByToken()) updated = true;
    if (updated) emitItems();
    if (probeQuals.has(seed)) queueQualities(seed);
    return;
  }
  if (tag !== 'SEED' && tag !== 'PICK') return;
  const seed = String(parts[1] || '').trim();
  const url = String(parts.slice(2).join('\t') || '').trim();
  if (!seed || seed === '0' || !/^https?:\/\//i.test(url)) return;
  const title = probeCaptions.get(seed) || PROBE_TITLE_PLACEHOLDER;
  // 页面数据可能已经先按密钥建过这条（地址和密钥相同），那就别再建一条
  let item = state.videos.get(seedItemId(seed)) || keyedItemForToken(mediaTokenOf(url));
  let itemId = item ? item.id : seedItemId(seed);
  if (!item) {
    ingest({
      videos: [{
        id: itemId,
        url,
        title,
        author: '',
        cover: '',
        decodeKey: seed,
        specs: [],   // 地址是播放器给的签名地址，原样用
        encLimit: decrypt.DEFAULT_ENC_LIMIT,
        encrypted: true,
        live: false,
        kind: 'video',
        from: 'sniffer'
      }],
      lives: []
    });
    item = state.videos.get(itemId);
  } else if (isPlaceholderTitle(item.title) && !isPlaceholderTitle(title)) {
    item.title = title;
    emitItems();
  }
  const specHit = applyProbeSpecs(seed);
  if (dedupeSnifferByToken()) emitItems();
  // 有 basedata 给的档位就按档位实测大小（SPEC 那头给的列表不完整时这条更准）
  if (probeQuals.has(seed)) queueQualities(seed);
  else if (specHit) emitItems();
  if (app) {
    app.emit('sniffer:hit', { title, kind: 'media', picked: tag === 'PICK' });
    emitSniffer();
  }
  // 点选的那条：直接开始下载（已经在下/下过的不会重复开）
  if (tag === 'PICK') {
    try {
      startVideoDownload({ id: itemId, format: '' });
    } catch (err) {
      if (app) app.emit('sniffer:hit', { title, kind: 'media', error: String((err && err.message) || err) });
    }
  }
}

/** 抓到的 get_feed_info：转成普通视频条目塞进列表 */
function ingestCapturedFeed(json, meta) {
  const data = json && json.data;
  if (!data || !data.feedInfo) return;
  let item = null;
  try {
    item = official.toVideoItem(json, '');
  } catch (err) {
    return;   // 不是能用的视频信息（比如空响应），忽略
  }
  const feed = data.feedInfo;
  const feedId = String(feed.id || feed.objectId || feed.exportId || data.exportId || '');
  if (feedId) item.id = `sph:${feedId}`;
  item.from = 'sniffer';
  item.source = meta && meta.url ? meta.url : '';
  ingest({ videos: [item], lives: [] });
  if (app) app.emit('sniffer:hit', { title: item.title, kind: 'feed' });
}

/** 抓到的媒体地址：没有标题信息，先按地址建一条，等 feed 到了再合并 */
function ingestCapturedMedia(media) {
  const url = String((media && media.url) || '');
  if (!url) return;
  if (finder.isLiveUrl(url)) {
    addLiveFromUrl(url, state.browser.title);
    return;
  }
  // 这条视频已经有一条带密钥的条目（页面数据里带的），别再按地址单列一条出来
  if (keyedItemForToken(mediaTokenOf(url))) return;
  const encLimit = Number(media && media.encLimit) || 0;
  const encrypted = encLimit > 0 ? true : (media && media.hasEncHeader && encLimit === 0 ? false : null);
  const id = 'sniff:' + finder.identity(url);
  ingest({
    videos: [{
      id,
      url,
      title: state.browser.title || '视频号视频（抓包）',
      author: '',
      cover: '',
      decodeKey: '',
      specs: [],   // 抓到的地址原样用，不去改 X-snsvideoflag
      encLimit,
      encrypted,
      live: false,
      kind: 'video',
      from: 'sniffer'
    }],
    lives: []
  });
  if (app) app.emit('sniffer:hit', { title: '视频号视频（抓包）', kind: 'media' });
}

function startSniffer() {
  const sniffer = ensureSniffer();
  const port = Number(app.settings.get('snifferPort')) || 8899;
  sniffer.setPort(port);
  state.sniffStartedAt = Date.now();
  state.probeHits = 0;
  state.probeSeenAt = 0;
  state.qualBudget = 12;   // 这一轮最多给 12 条视频实测清晰度大小
  return sniffer.start().then((st) => {
    // 微信 4.x 没有代理设置，视频号页面走系统代理，这里改了才会被我们抓到
    const proxy = systemProxy.supported()
      ? systemProxy.enable(app.dataDir, '127.0.0.1', port)
      : { ok: true, message: '不用改系统代理' };
    const withProxy = Object.assign({}, st, { systemProxy: proxy });
    if (app) {
      app.emit('sniffer:state', withProxy);
      if (!proxy.ok) app.log('[抓包]', proxy.message);
    }
    return withProxy;
  }).catch((err) => {
    throw userError(`代理没能启动（${(err && err.message) || err}），换个端口再试`);
  });
}

function stopSniffer() {
  state.sniffStartedAt = 0;
  state.probeHits = 0;
  state.probeSeenAt = 0;
  const proxy = systemProxy.supported()
    ? systemProxy.restore(app.dataDir)
    : { ok: true, message: '不用还原' };
  if (!state.sniffer) {
    return Promise.resolve(Object.assign({}, snifferState(), { systemProxy: proxy }));
  }
  return state.sniffer.stop().then((st) => {
    const out = Object.assign({}, st, { systemProxy: proxy });
    if (app) app.emit('sniffer:state', out);
    return out;
  });
}

/** 把 CA 装进「当前用户」根证书存储：certutil 会弹一次系统确认框，用户点「是」即可 */
function installCa() {
  const sniffer = ensureSniffer();
  const info = sniffer.caInfo();
  if (process.platform !== 'win32') {
    return { ok: false, path: info.caPath, message: '非 Windows 系统，请手动把证书导入系统信任列表后重试' };
  }
  try {
    const child = spawn('certutil', ['-user', '-addstore', 'Root', info.caPath], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore'
    });
    child.unref();
    return { ok: true, path: info.caPath, message: '已弹出系统证书确认框，点「是」就装好了' };
  } catch (err) {
    return { ok: false, path: info.caPath, message: `调不动 certutil：${(err && err.message) || err}` };
  }
}

/** 看根证书存储里有没有我们这张 CA */
function caStatus() {
  const sniffer = ensureSniffer();
  const info = sniffer.caInfo();
  const base = { path: info.caPath, installed: false, checked: false };
  if (process.platform !== 'win32') return base;
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('certutil', ['-user', '-store', 'Root', '111330 视频号下载 抓包代理'], { windowsHide: true });
    } catch (e) {
      resolve(base);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) { /* ignore */ }
      resolve(base);
    }, 5000);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); resolve(base); });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(Object.assign({}, base, { checked: true, installed: /111330/.test(out) && /CA|Cert|证书/i.test(out) }));
    });
  });
}

// ---------------------------------------------------------------- 下载

function startVideoDownload(payload) {
  const id = String((payload && payload.id) || '');
  const item = state.videos.get(id);
  if (!item) throw userError('这条视频已经不在列表里了，请在页面里重新播放一次再下载');
  const format = String((payload && payload.format) || '');
  // 抓包抓到的条目：画质是用 X-snsvideoflag 换出来的变体地址，密钥还是同一个（一作品一密钥）。
  // 选了哪档就用那档的地址 + 同一个 decodeKey。
  let url = finder.withFormat(item.url, format);
  let decodeKey = item.decodeKey;
  const variantHit = /^v(\d+)$/.exec(format);
  if (variantHit && item.variants) {
    const variant = item.variants[Number(variantHit[1])];
    if (variant && variant.url) {
      url = variant.url;
      decodeKey = variant.key || decodeKey;
    }
  }
  const dir = app.subDir('视频号');
  const base = sanitizeFilename(`${item.title}`, '视频号视频', 70);
  const filePath = path.join(dir, `${base}_${nowStamp()}.mp4`);

  return app.jobs.start({
    title: item.title,
    kind: 'video',
    source: '视频号',
    cover: item.cover,
    meta: { key: item.id, url }
  }, async (job) => {
    job.update({ percent: 0, text: '正在连接视频地址…' });
    const cookie = await cookieHeaderFor(url);
    let result;
    try {
      result = await downloadVideo({
        url,
        decodeKey,
        encLimit: encLimitOf(item),
        filePath,
        userAgent: UA_DESKTOP,
        headers: {
          'User-Agent': UA_DESKTOP,
          Referer: REFERER,
          Cookie: cookie || ''
        },
        preferredVariant: app.settings.get('streamVariant') || '',
        signal: job.signal,
        onProgress: (p) => {
          job.update({
            percent: p.percent,
            received: p.received,
            total: p.total,
            speed: p.speed,
            text: p.percent > 0 ? '下载中' : `已下载 ${Math.round(p.received / 1024)} KB`
          });
        }
      });
    } catch (err) {
      if (err && err.code === 'MISSING_KEY') {
        const current = state.videos.get(item.id);
        if (current) {
          const mediaId = current.url ? finder.identity(current.url) : '';
          state.plainIds.delete(current.id);
          if (mediaId) state.plainIds.delete(mediaId);
          if (current.encrypted !== true) {
            current.encrypted = true;
            emitItems();
          }
        }
      }
      throw err;
    }

    if (result.encrypted && result.variant && result.variant !== app.settings.get('streamVariant')) {
      try { app.settings.patch({ streamVariant: result.variant }); } catch (e) { /* ignore */ }
    }
    if (!result.encrypted) {
      const current = state.videos.get(item.id);
      if (current) {
        const mediaId = current.url ? finder.identity(current.url) : '';
        state.encLimits.delete(current.id);
        if (mediaId) {
          state.encLimits.delete(mediaId);
          state.plainIds.add(mediaId);
        }
        state.plainIds.add(current.id);
        let updated = false;
        if (current.encrypted !== false) { current.encrypted = false; updated = true; }
        if (current.encLimit) { current.encLimit = 0; updated = true; }
        if (updated) emitItems();
      }
      job.update({ text: '未加密视频（无需密钥），已直接保存' });
    }
    return {
      path: result.path,
      size: result.size,
      files: [result.path],
      encrypted: result.encrypted,
      variant: result.variant
    };
  });
}

// ---------------------------------------------------------------- 直播录制

function startLiveRecording(payload) {
  app.requireTools(['ffmpeg']);
  const id = String((payload && payload.id) || '');
  const live = state.lives.get(id);
  if (!live) throw userError('这条直播已经不在列表里了，请回到页面重新进入直播');
  if (state.recording.size > 0) throw userError('已经有一条直播在录制了，先停止它再开始新的');

  const recId = `rec${Date.now().toString(36)}`;
  const dir = app.subDir('直播录制');
  const base = path.join(dir, `${sanitizeFilename(live.title, '视频号直播', 60)}_${nowStamp()}`);

  return app.jobs.start({
    title: `录制：${live.title}`,
    kind: 'live',
    source: '视频号',
    cover: live.cover,
    stop: { name: 'live:stop', payload: { recId }, text: '停止录制' },
    meta: { key: live.id, url: live.url }
  }, async (job) => {
    job.update({ percent: 0, text: '正在连接直播流…' });
    const cookie = await cookieHeaderFor(live.url);
    const rec = recordLive(app, {
      url: live.url,
      outBase: base,
      headers: { 'User-Agent': UA_DESKTOP, Referer: REFERER, Cookie: cookie || '' },
      signal: job.signal,
      onSeconds: (seconds) => job.update({ text: `已录制 ${mmss(seconds)}` })
    });
    state.recording.set(recId, { stop: rec.stop, jobId: job.id });
    try {
      const out = await rec.promise;
      const size = fs.existsSync(out.path) ? fs.statSync(out.path).size : 0;
      return {
        path: out.path,
        size,
        seconds: out.seconds,
        remuxed: out.remuxed,
        files: [out.path]
      };
    } finally {
      state.recording.delete(recId);
    }
  });
}

// ---------------------------------------------------------------- 启动

module.exports = createApp({
  title: '视频号下载',
  page: 'ui/index.html',
  width: 1120,
  height: 760,
  tools: ['ffmpeg'],
  settings: {
    streamVariant: '',
    encLimit: 131072,
    snifferPort: 8899
  },
  setup(instance) {
    app = instance;
    pluginId = (app.ctx && app.ctx.plugin && app.ctx.plugin.id) || pluginId;

    const { ipcMain } = electron;
    const hookChannel = pluginId + HOOK_CHANNEL_SUFFIX;
    const hookListener = (event, message) => onHook(message);
    try {
      ipcMain.on(hookChannel, hookListener);
      app.onDispose(() => {
        try { ipcMain.removeListener(hookChannel, hookListener); } catch (e) { /* ignore */ }
      });
    } catch (e) {
      app.log('注册页面钩子通道失败：', (e && e.message) || e);
    }

    installCapture();

    // 上次抓包没正常停（插件被关掉/崩了），系统代理可能还指着我们，这里先还原
    if (systemProxy.supported() && systemProxy.readBackup(app.dataDir)) {
      const fixed = systemProxy.restore(app.dataDir);
      app.log('[抓包]', '发现上次没还原的系统代理：' + fixed.message);
    }

    // 浏览窗口
    app.handle('browser:state', () => browserSnapshot());
    app.handle('browser:open', (payload) => navigate((payload && payload.url) || HOME_URL));
    app.handle('browser:navigate', (payload) => navigate(payload && payload.text));
    app.handle('browser:back', () => { goBack(); return true; });
    app.handle('browser:forward', () => { goForward(); return true; });
    app.handle('browser:reload', () => { reload(); return true; });
    app.handle('browser:focus', () => {
      const win = ensureBrowser();
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      return true;
    });
    app.handle('browser:close', () => {
      const b = state.browser;
      if (b.win && !b.win.isDestroyed()) b.win.close();
      return true;
    });

    // 列表
    app.handle('items:list', () => snapshotLists());
    app.handle('items:clear', () => {
      state.videos.clear();
      state.lives.clear();
      state.encLimits.clear();
      state.plainIds.clear();
      probeCaptions.clear();
      probeSpecs.clear();
      probeQuals.clear();
      if (state.sniffer && state.sniffer.state().running) state.qualBudget = 12;
      emitItems();
      return true;
    });
    app.handle('video:download', (payload) => startVideoDownload(payload || {}));
    app.handle('live:start', (payload) => startLiveRecording(payload || {}));
    app.handle('live:stop', (payload) => {
      const recId = String((payload && payload.recId) || '');
      const rec = state.recording.get(recId);
      if (!rec) throw userError('这条录制已经结束了');
      rec.stop();
      return true;
    });

    // 链接
    app.handle('link:open', (payload) => openLink(payload && (payload.text || payload.url)));

    // 抓包模式
    app.handle('sniffer:state', () => snifferState());
    app.handle('sniffer:start', () => startSniffer());
    app.handle('sniffer:stop', () => stopSniffer());
    app.handle('sniffer:install-ca', () => installCa());
    app.handle('sniffer:ca-status', () => caStatus());
    app.handle('sniffer:open-ca', () => {
      const info = ensureSniffer().caInfo();
      app.openDir(path.dirname(info.caPath));
      return true;
    });

    // 设置页用：当前解密变体，方便排查
    app.handle('debug:state', () => ({
      streamVariant: app.settings.get('streamVariant') || '',
      variantName: decrypt.VARIANT_NAMES[app.settings.get('streamVariant')] || '自动',
      encLimit: encLimitOf({ id: '' }),
      videos: state.videos.size,
      lives: state.lives.size,
      hookReady: state.hookReady,
      captureInstalled: state.captureInstalled,
      snifferRunning: !!(state.sniffer && state.sniffer.state().running)
    }));
  },
  teardown() {
    if (state.sniffer) {
      try { state.sniffer.stop(); } catch (e) { /* ignore */ }
    }
    if (systemProxy.supported() && systemProxy.readBackup(app.dataDir)) {
      try { systemProxy.restore(app.dataDir); } catch (e) { /* ignore */ }
    }
    for (const rec of state.recording.values()) {
      try { rec.stop(); } catch (e) { /* ignore */ }
    }
    state.recording.clear();
    const b = state.browser;
    if (b.win && !b.win.isDestroyed()) {
      try { b.win.destroy(); } catch (e) { /* ignore */ }
    }
    b.win = null;
    const resolverWin = state.resolver.win;
    if (resolverWin && !resolverWin.isDestroyed()) {
      try { resolverWin.destroy(); } catch (e) { /* ignore */ }
    }
    state.resolver.win = null;
    state.resolver.ticket += 1;
    state.resolver.resolving = false;
    state.hookReady = false;
    if (state.captureInstalled) {
      try {
        const ses = electron.session.fromPartition(app.ctx.partition || '');
        if (ses && ses.webRequest) ses.webRequest.onHeadersReceived(null);
      } catch (e) { /* ignore */ }
      state.captureInstalled = false;
    }
  }
});
