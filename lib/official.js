/**
 * 分享链接（weixin.qq.com/sph/...）的解析。
 *
 * 分享页本身只给封面和二维码，页面上没有视频地址。腾讯官方的解析链路是：
 *   1. 在 yuanbao.tencent.com 页面里调 /api/weixin/get_parse_result，拿到
 *      playable_url（里面带 generalToken 和 exportId）；
 *   2. 用 generalToken + exportId 调视频号的 get_feed_info，返回 h264/h265 播放地址。
 * 这条链路只要页面能打开就会自动带上匿名设备标识，不需要扫码登录；接口返回 401 时才需要用户登录。
 *
 * 注意：第 1 步的请求头要由元宝页面自己的 $webApi 生成（带签名），所以必须在那个页面的上下文里发。
 */

'use strict';

const https = require('https');
const { URL } = require('url');
const finder = require('./finder');

const YB_ORIGIN = 'https://yuanbao.tencent.com/';
const YB_PARSE_PATH = '/api/weixin/get_parse_result';
const YB_AGENT_ID = 'naQivTmsDa/cf4d0079-ed1b-4c55-a3f3-2ca1379727d1';
const FEED_API = 'https://channels.weixin.qq.com/finder-preview/api/feed/get_feed_info';
const FEED_PAGE = 'https://channels.weixin.qq.com/finder-preview/pages/feed';

const SHARE_RE = /^https?:\/\/(?:www\.)?weixin\.qq\.com\/sph\/([A-Za-z0-9_-]+)/i;
const SPH_PAGE_RE = /^https?:\/\/channels\.weixin\.qq\.com\/finder-preview\/pages\/sph\b/i;
const UX_TIMEOUT = 20000;

function isShareLink(url) {
  const raw = String(url || '').trim();
  return SHARE_RE.test(raw) || SPH_PAGE_RE.test(raw);
}

/** 从分享链接里取分享 ID（用于给条目一个稳定的身份） */
function shareId(url) {
  const raw = String(url || '').trim();
  const hit = SHARE_RE.exec(raw);
  if (hit) return hit[1];
  try {
    const parsed = new URL(raw);
    return parsed.searchParams.get('id') || '';
  } catch (e) {
    return '';
  }
}

/** 统一规范为 weixin.qq.com/sph/<id> 短链格式（兼容转发后的 finder-preview/pages/sph?id= 与末尾标点） */
function canonicalShareUrl(url) {
  const sid = shareId(url);
  if (sid) return `https://weixin.qq.com/sph/${sid}`;
  return String(url || '').trim();
}

function decode(value) {
  try {
    return decodeURIComponent(String(value || ''));
  } catch (e) {
    return String(value || '');
  }
}

/** 从 playable_url 里取 generalToken / exportId */
function playableParams(playableUrl) {
  const raw = String(playableUrl || '').trim();
  if (!/^https:\/\/channels\.weixin\.qq\.com\/finder-preview\/pages\/feed/i.test(raw)) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (e) {
    return null;
  }
  const token = parsed.searchParams.get('token') || '';
  const exportId = parsed.searchParams.get('eid') || '';
  if (!token || !exportId) return null;
  return { token, exportId };
}

function flagOf(url) {
  const hit = /[?&]X-snsvideoflag=([^&]+)/i.exec(String(url || ''));
  return hit ? decode(hit[1]) : '';
}

/**
 * 把 get_feed_info 的返回转成插件里的视频条目。
 * @param {object} value get_feed_info 的完整 JSON
 * @param {string} link 用户粘贴的分享链接
 */
function toVideoItem(value, link) {
  const data = value && value.data;
  const feed = data && data.feedInfo;
  if (!feed || typeof feed !== 'object') throw new Error('解析结果里没有视频信息');
  const authorInfo = data.authorInfo && typeof data.authorInfo === 'object' ? data.authorInfo : {};
  const h264 = (feed.h264VideoInfo && feed.h264VideoInfo.videoUrl) || feed.videoUrl || '';
  const h265 = (feed.h265VideoInfo && feed.h265VideoInfo.videoUrl) || '';
  const url = h264 || h265;
  if (!url) throw new Error('解析成功，但没有拿到可下载的视频地址');

  const specs = [];
  if (h264) specs.push({ format: flagOf(h264) || 'h264', name: 'H.264（兼容）', order: 1 });
  if (h265) specs.push({ format: flagOf(h265) || 'h265', name: 'H.265（更省流量）', order: 2 });

  const author = String(authorInfo.nickname || authorInfo.nickName || '').trim();
  const title = String(feed.description || '').trim() || (author ? `${author}的视频` : '视频号视频');
  const sid = shareId(link);
  const mediaId = finder.identity(url);
  const id = sid ? `sph:${sid}` : (!mediaId.startsWith('u:') ? `sph:${mediaId}` : `sph:${flagOf(url)}:${title}`);

  const primaryInfo = h264 ? feed.h264VideoInfo : feed.h265VideoInfo;
  const decodeKey = finder.decodeKeyOf(primaryInfo)
    || finder.decodeKeyOf(feed.h264VideoInfo)
    || finder.decodeKeyOf(feed.h265VideoInfo)
    || finder.decodeKeyOf(feed)
    || finder.decodeKeyOf(data)
    || '';
  const encLimit = finder.encLimitOf(primaryInfo) || finder.encLimitOf(feed) || 0;
  // get_feed_info 返回的 H.264 / H.265 播放地址默认是未加密的明文 MP4，除非显式带了密钥或加密长度
  const encrypted = decodeKey ? true : (encLimit > 0 ? true : false);

  return {
    id,
    url,
    title: title.slice(0, 200),
    author: author.slice(0, 100),
    cover: String(feed.coverUrl || ''),
    decodeKey,
    specs,
    encLimit,
    encrypted,
    live: false,
    kind: 'video',
    from: 'share'
  };
}

/** POST get_feed_info，拿到带播放地址的 feedInfo */
function fetchFeed(token, exportId, options) {
  const o = options || {};
  const timeout = Number(o.timeout) || 15000;
  const rid = `${Date.now().toString(16)}-${Math.floor(Math.random() * 0xffffffff).toString(16)}`;
  const pageUrl = `${FEED_PAGE}?entry_card_type=48&comment_scene=39&appid=64&entry_scene=64`;
  const target = `${FEED_API}?_rid=${encodeURIComponent(rid)}&_pageUrl=${encodeURIComponent(FEED_PAGE)}`;
  const body = JSON.stringify({ baseReq: { generalToken: token }, exportId });

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };

    const req = https.request(target, {
      method: 'POST',
      timeout,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://channels.weixin.qq.com',
        Referer: pageUrl,
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
      }
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          req.destroy();
          done(new Error('视频信息太大，已中止'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200 && res.statusCode !== 201) {
          done(new Error(`视频号接口返回 HTTP ${res.statusCode}`));
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch (e) {
          done(new Error('视频号接口返回的不是 JSON'));
          return;
        }
        if (Number(parsed && parsed.errCode) !== 0) {
          const detail = (parsed && (parsed.errMsg || (parsed.data && parsed.data.errMsg && parsed.data.errMsg.title))) || '';
          done(new Error(`视频号解析失败${detail ? '：' + detail : ''}`));
          return;
        }
        done(null, parsed);
      });
    });

    req.on('timeout', () => {
      req.destroy();
      done(new Error('连接视频号接口超时，请检查网络后重试'));
    });
    req.on('error', (err) => done(new Error(`连接视频号接口失败：${(err && err.message) || err}`)));
    req.end(body);
  });
}

/** 在页面里调用元宝解析接口（请求头由页面自己的 $webApi 生成） */
function parseInPage(webContents, shareUrl) {
  const targetUrl = canonicalShareUrl(shareUrl);
  const expression = `(async () => {
    const webApi = window.$webApi;
    if (!webApi || typeof webApi.getYbCommonHeaders !== 'function') return { ok: false, code: 'NOT_READY' };
    const buildHeaders = () => Object.assign({}, webApi.getYbCommonHeaders(), {
      'Accept': 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'X-AgentID': ${JSON.stringify(YB_AGENT_ID)}
    });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const hydrateAndBuildRequest = async () => {
      const headers = buildHeaders();
      const request = { url: ${JSON.stringify(YB_PARSE_PATH)}, headers };
      try {
        if (typeof webApi.setContextualRequestHeaders === 'function') {
          await webApi.setContextualRequestHeaders(request);
        }
      } catch (e) { /* 拿不到额外头也先试一次 */ }
      // 先取一次用户信息：既让匿名设备标识的 Cookie 落下来，也拿 userId（解析接口要带 T-UserID）
      const userRequest = { url: '/api/getuserinfo', headers: Object.assign({}, headers) };
      let userId = '';
      try {
        if (typeof webApi.setContextualRequestHeaders === 'function') {
          await webApi.setContextualRequestHeaders(userRequest);
        }
        const userResponse = await fetch(userRequest.url, { method: 'GET', credentials: 'include', headers: userRequest.headers });
        const userText = await userResponse.text();
        try {
          const userInfo = JSON.parse(userText);
          const userData = (userInfo && userInfo.data && typeof userInfo.data === 'object') ? userInfo.data : (userInfo || {});
          userId = String(userData.userId || userData.userid || userData.user_id || userData.id || '');
        } catch (e) { /* 解析不了就拿不到 userId，下面重试时再说 */ }
      } catch (e) { /* 拿不到也别停，下面还会重试 */ }
      if (userId) {
        request.headers['T-UserID'] = userId;
        request.headers['X-ID'] = userId;
      }
      return request;
    };
    const callParse = async (request) => {
      const response = await fetch(request.url, {
        method: 'POST',
        credentials: 'include',
        headers: request.headers,
        body: JSON.stringify({ type: 'video_channel_url', url: ${JSON.stringify(targetUrl)}, scene: 1 })
      });
      return { ok: response.ok, status: response.status, text: await response.text() };
    };
    try {
      let request = await hydrateAndBuildRequest();
      let result = await callParse(request);
      if (!result.ok && (result.status === 401 || result.status === 403)) {
        await sleep(1500);
        // 401/403 重试时重新刷新会话与上下文签名头，避免继续使用未就绪的空头
        request = await hydrateAndBuildRequest();
        result = await callParse(request);
      }
      return result;
    } catch (e) {
      return { ok: false, code: 'NETWORK', message: String((e && e.message) || e) };
    }
  })()`;

  return Promise.resolve(webContents.executeJavaScript(expression, true)).then((result) => {
    if (!result || result.code === 'NOT_READY') throw new Error('腾讯元宝页面还没准备好，请稍等几秒再试');
    if (result.code === 'NETWORK') throw new Error(`连接腾讯元宝失败：${result.message || ''}`);
    if (!result.ok) {
      if (result.status === 401 || result.status === 403) {
        throw new Error(`腾讯元宝需要登录：请在元宝窗口里扫码登录，登录后会自动继续（HTTP ${result.status} ${String(result.text || '').slice(0, 100)}）`);
      }
      throw new Error(`腾讯元宝解析失败（HTTP ${result.status || '未知'}）${String(result.text || '').slice(0, 120)}`);
    }
    let value;
    try {
      value = JSON.parse(result.text || '');
    } catch (e) {
      throw new Error('腾讯元宝返回的不是 JSON');
    }
    const data = value && value.data;
    if (!data || !data.playable_url) {
      const message = (value && (value.msg || value.message)) || '';
      throw new Error(`腾讯元宝没解析出这条视频${message ? '：' + message : ''}`);
    }
    const params = playableParams(data.playable_url);
    if (!params) throw new Error('腾讯元宝返回的播放地址格式不对，接口可能变了');
    return {
      token: params.token,
      exportId: params.exportId,
      wxExportId: String(data.wx_export_id || ''),
      author: String(data.author || ''),
      cover: String(data.cover_url || '')
    };
  });
}

/** 确保解析窗口停在元宝首页、且 $webApi 已经可用 */
async function ensurePage(win) {
  const wc = win.webContents;
  const ready = () => wc.executeJavaScript("!!(window.$webApi && window.$webApi.getYbCommonHeaders)", true).catch(() => false);
  const current = String(wc.getURL() || '');
  if (!/^https:\/\/yuanbao\.tencent\.com\//i.test(current)) {
    await win.loadURL(YB_ORIGIN, { userAgent: wc.getUserAgent() });
  }
  const deadline = Date.now() + UX_TIMEOUT;
  while (Date.now() < deadline) {
    if (await ready()) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  if (Date.now() >= deadline) throw new Error('腾讯元宝页面加载超时，请检查网络后重试');
  // $webApi 出现得比页面初始化早，等页面把匿名登录态建好再发解析请求
  await new Promise((r) => setTimeout(r, 2500));
  return true;
}

module.exports = {
  YB_ORIGIN,
  isShareLink,
  shareId,
  canonicalShareUrl,
  playableParams,
  toVideoItem,
  fetchFeed,
  parseInPage,
  ensurePage
};
