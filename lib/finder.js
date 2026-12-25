/**
 * 视频号页面数据的解析。
 *
 * 页面（以及 WeixinJSBridge）回来的 JSON 没有稳定文档，结构随版本变，所以这里
 * 不写死路径，而是递归扫描任意 JSON：
 *   · 找到带媒体地址（finder.video.qq.com / mpvideo.qpic.cn …）且带 decodeKey 的对象 → 视频；
 *   · 找到 wxlivecdn 的 .flv / m3u8 → 直播流；
 *   · 标题、作者、封面沿父级往上找（objectDesc / object_desc / nickname 这些常见字段）。
 *
 * 解析尽量宽松：宁可多收一条，也不要因为某个字段改名就整条丢掉。
 */

'use strict';

const MEDIA_HOST_HINT = /finder\.video\.qq\.com|mpvideo\.qpic\.cn|video\.qq\.com/i;
const LIVE_HOST_HINT = /wxlivecdn|wxlive/i;
const FLV_RE = /\.flv(\?|#|$)/i;
const M3U8_RE = /\.m3u8(\?|#|$)/i;

const TITLE_KEYS = ['title', 'description', 'desc', 'feedDesc', 'content', 'summary'];
const COVER_KEYS = ['coverUrl', 'cover_url', 'cover', 'thumbUrl', 'thumb_url', 'thumb'];

function str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normUrl(value) {
  const raw = str(value);
  if (!raw) return '';
  if (raw.startsWith('//')) return `https:${raw}`;
  if (!/^https?:\/\//i.test(raw)) return '';
  return raw;
}

function isLiveUrl(url) {
  const u = str(url);
  if (!u) return false;
  if (LIVE_HOST_HINT.test(u)) return true;
  return FLV_RE.test(u) || M3U8_RE.test(u);
}

function isVideoUrl(url) {
  const u = str(url);
  if (!u) return false;
  if (isLiveUrl(u)) return false;
  if (MEDIA_HOST_HINT.test(u)) return true;
  return /[?&](encfilekey|filekey|fileid)=/i.test(u) || /\/stodownload/i.test(u);
}

const ID_KEYS = ['encfilekey', 'filekey', 'fileid', 'vid', 'token', 'uuid', 'file'];

/** 媒体身份：优先稳定参数 encfilekey/filekey/fileid/vid，其次 token/uuid/file，最后退回去掉 query 的地址 */
function identity(url) {
  const u = str(url);
  for (const key of ID_KEYS) {
    const hit = new RegExp('[?&]' + key + '=([^&#]+)', 'i').exec(u);
    if (hit && hit[1]) {
      let value = hit[1];
      try { value = decodeURIComponent(value); } catch (e) { /* 保留原样 */ }
      return key + ':' + value;
    }
  }
  try {
    const parsed = new URL(u);
    return 'u:' + parsed.host + parsed.pathname;
  } catch (e) {
    return 'u:' + u.split(/[?#]/)[0];
  }
}

/** 从对象里取 decodeKey（字段名有几种写法） */
function decodeKeyOf(node) {
  if (!node || typeof node !== 'object') return '';
  const candidates = ['decodeKey', 'decode_key', 'decodekey', 'decryptKey', 'decrypt_key'];
  for (const key of candidates) {
    const v = node[key];
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) return v.trim();
    if (typeof v === 'bigint') return v.toString();
  }
  return '';
}

function specList(node) {
  const list = Array.isArray(node && node.spec) ? node.spec : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const format = str(item.fileFormat || item.file_format || item.format);
    if (!format) continue;
    out.push({
      format,
      width: num(item.width),
      height: num(item.height),
      bitrate: num(item.videoBitrate || item.video_bitrate || item.bitrate),
      order: num(item.levelOrder || item.level_order)
    });
  }
  return out;
}

/** 在「当前对象 + 各级父对象」里找一个字段 */
function fromChain(chain, keys) {
  for (const node of chain) {
    if (!node || typeof node !== 'object') continue;
    for (const key of keys) {
      const v = node[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    for (const wrapper of ['objectDesc', 'object_desc', 'feed', 'object', 'mediaInfo', 'media_info']) {
      const inner = node[wrapper];
      if (inner && typeof inner === 'object') {
        for (const key of keys) {
          const v = inner[key];
          if (typeof v === 'string' && v.trim()) return v.trim();
        }
      }
    }
  }
  return '';
}

function readMeta(node, ancestors) {
  const chain = [node].concat(ancestors || []);
  let title = fromChain(chain, TITLE_KEYS);
  const author = fromChain(chain, ['nickname', 'nickName', 'nick_name', 'userName', 'user_name', 'authorName', 'publisherName'])
    || (() => {
      for (const n of chain) {
        const info = n && (n.authorInfo || n.author_info || n.contact);
        if (info && typeof info === 'object') {
          const v = str(info.nickname || info.name || info.userName);
          if (v) return v;
        }
      }
      return '';
    })();
  const cover = fromChain(chain, COVER_KEYS);
  if (!title && author) title = author;
  if (!title) title = '视频号视频';
  return { title: title.slice(0, 200), author: author.slice(0, 100), cover };
}

function normalizeVideo(node, ancestors) {
  const url = normUrl(node.url || node.videoUrl || node.video_url || node.streamUrl || node.src);
  if (!url || !isVideoUrl(url)) return null;
  const decodeKey = decodeKeyOf(node) || decodeKeyOf(ancestors[0]) || '';
  const meta = readMeta(node, ancestors);
  const baseId = identity(url);
  return {
    id: baseId.startsWith('u:') && decodeKey ? 'k:' + decodeKey : baseId,
    url,
    title: meta.title,
    author: meta.author,
    cover: meta.cover,
    decodeKey,
    specs: specList(node).concat(specList(ancestors[0] || {})),
    encLimit: 0,
    live: false,
    kind: 'video'
  };
}

function normalizeLive(node, ancestors) {
  const url = normUrl(node.url || node.streamUrl || node.stream_url || node.flvUrl || node.flv_url);
  if (!url || !isLiveUrl(url)) return null;
  const meta = readMeta(node, ancestors);
  return {
    id: 'live:' + identity(url),
    url,
    title: meta.title === '视频号视频' ? '视频号直播' : meta.title,
    author: meta.author,
    cover: meta.cover,
    decodeKey: '',
    specs: [],
    live: true,
    kind: 'live'
  };
}

/**
 * 扫描一段 JSON，收集所有能识别的条目。
 * @param {any} root
 * @returns {{videos: object[], lives: object[]}}
 */
function extract(root) {
  const videos = [];
  const lives = [];
  const seen = new Set();

  function visit(node, ancestors, depth) {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, ancestors, depth + 1);
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);

    const video = normalizeVideo(node, ancestors);
    if (video) videos.push(video);
    else {
      const live = normalizeLive(node, ancestors);
      if (live) lives.push(live);
    }

    for (const key of Object.keys(node)) {
      if (key === 'spec') continue;
      const value = node[key];
      if (value && typeof value === 'object') visit(value, [node].concat(ancestors).slice(0, 6), depth + 1);
    }
  }

  visit(root, [], 0);
  return { videos, lives };
}

/**
 * decodeKey 是 64 位整数，JSON.parse 当数字处理会丢精度（超过 2^53 就变样），
 * 解出来就是错的密钥。所以解析前先把 decodeKey 后面超过 15 位的整数字面量加上引号。
 */
const BIG_KEY_RE = /("(?:decodeKey|decode_key|decodekey|decryptKey|decrypt_key)"\s*:\s*)(-?\d{16,})(?![\d.eE])/g;

function protectDecodeKeys(text) {
  return text.replace(BIG_KEY_RE, '$1"$2"');
}

/** 从文本里解析（不是 JSON 就返回空） */
function extractText(text) {
  const raw = str(text);
  if (!raw || raw.length > 8 * 1024 * 1024) return { videos: [], lives: [] };
  if (raw[0] !== '{' && raw[0] !== '[') return { videos: [], lives: [] };
  let data;
  try {
    data = JSON.parse(protectDecodeKeys(raw));
  } catch (e) {
    return { videos: [], lives: [] };
  }
  return extract(data);
}

/** 按选择的画质拼下载地址（视频号用 X-snsvideoflag 切画质） */
function withFormat(url, format) {
  const u = str(url);
  if (!u || !format) return u;
  const clean = u.replace(/([?&])X-snsvideoflag=[^&]*/gi, '$1').replace(/[?&]$/, '').replace(/&&/g, '&');
  const sep = clean.includes('?') ? '&' : '?';
  return `${clean}${sep}X-snsvideoflag=${encodeURIComponent(format)}`;
}

/** 画质标签 */
function specLabel(spec) {
  const named = spec && typeof spec.name === 'string' ? spec.name.trim() : '';
  if (named) return named;
  const parts = [];
  if (spec.width && spec.height) parts.push(`${spec.width}×${spec.height}`);
  if (spec.bitrate) parts.push(`${Math.round(Number(spec.bitrate) / 1000)}kbps`);
  const text = parts.join(' ');
  return text || String(spec.format || '默认画质');
}

module.exports = {
  extract,
  extractText,
  withFormat,
  specLabel,
  identity,
  isLiveUrl,
  isVideoUrl
};
