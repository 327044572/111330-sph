/**
 * 抓包模式：本地 HTTP/HTTPS 代理 + 只对视频号相关域名做中间人解密。
 *
 * 为什么需要它：分享短链（weixin.qq.com/sph/...）的播放地址要服务端签名的 generalToken，
 * 光靠网页拿不到。但真实微信客户端播放时，请求里就带着这个 token，抓下来就能自己取视频。
 *
 * 设计要点：
 * - 只解密 qq.com / qpic.cn / gtimg.com / tencent.com 这些域名，其余 CONNECT 一律原样转发，
 *   这样微信自己的其它流量（可能带证书校验）不受影响。
 * - 抓到 get_feed_info 的响应就解析成视频条目；抓到 finder.video.qq.com 的媒体地址也记一条。
 * - 证书是本机现生成的（见 certgen.js），不打包任何私钥。
 */

'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const { loadOrCreate } = require('./certgen');

/** 需要解密看内容的域名 */
const MITM_HOST_RE = /(^|\.)(qq\.com|qpic\.cn|gtimg\.com|tencent\.com|weixin\.com)$/i;
const FEED_PATH_RE = /\/finder-preview\/api\/feed\/get_feed_info/i;
const MEDIA_RE = /\.(mp4|m3u8|flv)(\?|$)/i;
const MAX_BODY = 4 * 1024 * 1024;
const MAX_CAPTURES = 50;

/** 排查用：注入到视频号页面里的探测脚本地址（同源，绕开跨域） */
const PROBE_PATH = '/__sph_probe.js';
const PROBE_REPORT_PATH = '/__sph_report';

/**
 * 排查用：微信客户端的接口数据不走系统代理，密钥只存在页面内存里。
 * 这段脚本注入到视频号页面，定期扫全局对象 + 钩住 JSON.parse/XHR/postMessage，
 * 找到 decodeKey 之类字段就回传到代理（同源 POST，不触发预检）。
 */
const PROBE_JS = `(function () {
  if (window.__sphProbe) return;
  window.__sphProbe = 1;
  var KEY_RE = /^(decode_?key|decrypt_?key|decodekey|decryptkey|video_?decode_?key)$/i;
  var sent = {};
  function pickKey(o) {
    if (!o || typeof o !== 'object') return '';
    var k = o.decode_key || o.decodeKey || o.decodekey || o.decrypt_key || o.decryptKey || o.decryptkey || o.video_decode_key || o.videoDecodeKey || '';
    if (k === 0 || k === '0') return '';
    return k ? String(k) : '';
  }
  function emit(tag, name, value) {
    var text = String(value);
    // 播放/媒体地址有一千多字符，不能截；明文样本是 base64 更不能截；清晰度表是好几个地址拼的
    var limit = (tag === 'PLAY' || tag === 'MEDIA' || tag === 'SEED' || tag === 'SPEC' || tag === 'PICK') ? 20000 : 200;
    if (text.length > limit) text = text.slice(0, limit);
    var id = tag + '|' + name + '|' + text;
    if (tag !== 'PICK' && sent[id]) return;
    try {
      var queued = navigator.sendBeacon('${PROBE_REPORT_PATH}', tag + '\\t' + name + '\\t' + text);
      if (tag !== 'PICK' && queued !== false) sent[id] = 1;
    } catch (e) {}
  }
  function scan(obj, path, depth, seen) {
    if (!obj || typeof obj !== 'object' || depth > 5) return;
    if (seen.has(obj)) return;
    seen.add(obj);
    var keys;
    try { keys = Object.keys(obj); } catch (e) { return; }
    // 媒体对象：带直链 + 密钥 + 文件大小（大小用来和播放地址配对）
    var ownKey = pickKey(obj);
    if (typeof obj.url === 'string' && /stodownload/.test(obj.url) && ownKey) {
      emit('MEDIA', String(obj.file_size || obj.fileSize || 0), ownKey + ' ' + obj.url);
    }
    // 整条作品：标题 + 主媒体（标题用来和正在播放的那条对上号；兼容 object_desc 与 objectDesc）
    var od = obj.object_desc || obj.objectDesc;
    if (od && od.media && od.media[0]) {
      var m0 = od.media[0];
      var m0Key = pickKey(m0) || pickKey(od) || pickKey(obj);
      if (m0Key) {
        emit('FEED', encodeURIComponent(String(od.description || '').slice(0, 80)),
          m0Key + ' ' + (m0.file_size || m0.fileSize || 0) + ' ' + m0.url);
      }
      // 同一件作品的多档清晰度是并排给的，地址和密钥各自成对，整表回传
      var variants = [];
      for (var mi = 0; mi < od.media.length && mi < 8; mi++) {
        var mm = od.media[mi];
        var mk = pickKey(mm) || pickKey(od);
        if (!mk || typeof mm.url !== 'string' || !/stodownload/.test(mm.url)) continue;
        variants.push({
          key: String(mk),
          url: mm.url,
          w: Number(mm.width || 0) || 0,
          h: Number(mm.height || 0) || 0,
          size: Number(mm.file_size || mm.fileSize || 0) || 0,
          label: String(mm.label || mm.quality_label || '')
        });
      }
      if (variants.length) {
        emit('SPEC', variants[0].key, JSON.stringify({
          desc: String(od.description || '').slice(0, 200),
          variants: variants
        }));
      }
    }
    for (var i = 0; i < keys.length && i < 500; i++) {
      var k = keys[i], v;
      try { v = obj[k]; } catch (e) { continue; }
      if (v == null) continue;
      if (typeof v !== 'object' && KEY_RE.test(k)) emit('field', path + '.' + k, v);
      if (typeof v === 'object') scan(v, path + '.' + k, depth + 1, seen);
    }
  }
  function sweep() {
    var seen = new Set(), names;
    try { names = Object.keys(window); } catch (e) { return; }
    for (var i = 0; i < names.length; i++) {
      if (/^(webkit|chrome|on|webkitStorage)/.test(names[i])) continue;
      try { scan(window[names[i]], names[i], 0, seen); } catch (e) {}
    }
  }
  var parse = JSON.parse;
  JSON.parse = function (text) {
    var out = parse.apply(this, arguments);
    try {
      if (typeof text === 'string' && text.indexOf('decode') >= 0) scan(out, 'json', 0, new Set());
    } catch (e) {}
    return out;
  };
  var open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__sphUrl = String(url || '');
    // 页面用 MSE 播放，分片是页面自己 XHR 拉的，这里的地址就是能下载的签名地址
    if (/stodownload/.test(this.__sphUrl)) emit('PLAY', '', this.__sphUrl);
    return open.apply(this, arguments);
  };
  var realFetch = window.fetch;
  if (typeof realFetch === 'function') {
    window.fetch = function (input) {
      try {
        var u = typeof input === 'string' ? input : (input && input.url) || '';
        if (/stodownload/.test(u)) emit('PLAY', '', u);
      } catch (e) {}
      return realFetch.apply(this, arguments);
    };
  }
  // 画面上这条作品的文案：先找文案块本身，再退回整页文字
  function cleanCaption(text) {
    var s = String(text || '').replace(/\\s+/g, ' ').trim();
    if (!s) return '';
    // 「展开」「收起」「关注」这些是二维码/按钮旁边的字样，不是文案
    var cut = s.indexOf('展开');
    if (cut > 0) s = s.slice(0, cut);
    cut = s.indexOf(' 关注');
    if (cut > 0) s = s.slice(0, cut);
    return s.trim();
  }
  function caption() {
    // 1) 整页文字去掉顶部导航：实测在播放页上拿到的就是这条的文案
    try {
      var t = (document.body.innerText || '').replace(/\\s+/g, ' ');
      var i = t.indexOf('推荐');
      if (i >= 0) t = t.slice(i + 2);
      var body = cleanCaption(t).slice(0, 120);
      if (body.length >= 6) return body;
    } catch (e) {}
    // 2) 文案块：视频号播放页里带 desc/content 的容器
    try {
      var nodes = document.querySelectorAll('[class*="desc"], [class*="Desc"], [class*="content"], [class*="Content"]');
      for (var n = 0; n < nodes.length && n < 40; n++) {
        var s = cleanCaption(nodes[n].innerText);
        if (s.length >= 6 && s.length <= 300) return s.slice(0, 120);
      }
    } catch (e) {}
    // 3) 单条视频页的 document.title 一般就是文案
    try {
      var t0 = String(document.title || '').trim();
      if (t0.length >= 6 && !/^(微信视频号|视频号|发现|看一看)/.test(t0)) return t0.slice(0, 120);
    } catch (e) {}
    return '';
  }
  // ---------------------------------------------------------------- 页面里的下载入口
  // 「点选下载」：打开以后，在视频号里点哪条卡片，就把那条当作「用户要的」直接下载，
  // 而不是像平时那样只丢进列表。点击本身不拦（照常播放），只记下有人点过。
  var pickMode = false;
  var pickAt = 0;
  function pickedRecently() {
    return pickMode && pickAt && Date.now() - pickAt < 15000;
  }
  try {
    document.addEventListener('click', function (e) {
      if (!pickMode) return;
      var el = e.target;
      // 播放器自己的按钮（进度条、音量、暂停）不算「选了一条」
      if (el && el.closest && el.closest('[class*="progress"],[class*="control"],[class*="slider"],[class*="volume"]')) return;
      pickAt = Date.now();
      paintBar();
    }, true);
  } catch (e) {}

  function paintBar() {
    var bar = document.getElementById('__sph_bar');
    if (!bar) return;
    var text = document.getElementById('__sph_bar_text');
    var btn = document.getElementById('__sph_bar_btn');
    if (text) {
      text.textContent = pickMode
        ? (pickedRecently() ? '已选中，等这条开始播放…' : '点视频号里任意一条，直接下载那条')
        : '抓包中：播到的视频会自动进插件列表';
    }
    if (btn) {
      btn.textContent = pickMode ? '点选下载：开' : '点选下载：关';
      btn.style.background = pickMode ? '#2563eb' : 'rgba(255,255,255,.16)';
    }
  }

  function mountBar() {
    if (document.getElementById('__sph_bar')) { paintBar(); return; }
    try {
      var bar = document.createElement('div');
      bar.id = '__sph_bar';
      bar.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:2147483647;'
        + 'display:flex;gap:8px;align-items:center;max-width:420px;padding:7px 9px;border-radius:10px;'
        + 'background:rgba(17,24,39,.9);color:#fff;'
        + 'font:12px/1.5 -apple-system,"Microsoft YaHei",sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.35);'
        + 'user-select:none';
      var text = document.createElement('span');
      text.id = '__sph_bar_text';
      text.style.cssText = 'opacity:.9';
      var btn = document.createElement('button');
      btn.id = '__sph_bar_btn';
      btn.type = 'button';
      btn.style.cssText = 'flex:none;cursor:pointer;border:0;border-radius:8px;padding:5px 9px;'
        + 'color:#fff;font:12px/1.4 -apple-system,"Microsoft YaHei",sans-serif;background:rgba(255,255,255,.16)';
      btn.addEventListener('click', function () {
        pickMode = !pickMode;
        pickAt = 0;
        paintBar();
      });
      bar.appendChild(text);
      bar.appendChild(btn);
      (document.body || document.documentElement).appendChild(bar);
      paintBar();
    } catch (e) {}
  }
  setTimeout(mountBar, 1200);
  setInterval(mountBar, 5000);
  setInterval(paintBar, 2000);

  // 一条视频有几档清晰度：地址的 basedata 里带着（xWT111 / xWT156 / xA2 这种编码）
  function qualityFlags(url) {
    var out = [], seen = {};
    function take(text) {
      var hit = String(text || '').match(/xWT\d+|xA\d+/g) || [];
      for (var i = 0; i < hit.length; i++) {
        if (seen[hit[i]]) continue;
        seen[hit[i]] = 1;
        out.push(hit[i]);
      }
    }
    try {
      var m = /[?&]basedata=([^&]+)/.exec(String(url || ''));
      if (m) {
        var b64 = decodeURIComponent(m[1]).replace(/-/g, '+').replace(/_/g, '/');
        take(atob(b64 + '==='.slice((b64.length + 3) % 4)));
      }
    } catch (e) {}
    // basedata 解不出来时，退回地址里自带的那个 flag
    if (!out.length) {
      var own = /[?&]X-snsvideoflag=([^&]+)/.exec(String(url || ''));
      if (own) take(decodeURIComponent(own[1]));
    }
    return out;
  }

  // 播放器把 {url, seed} 交给 worker 去下载+解密，这里能直接拿到「这个地址配这个密钥」
  try {
    var wp = window.Worker && Worker.prototype.postMessage;
    if (wp) {
      Worker.prototype.postMessage = function (msg) {
        try {
          if (msg && typeof msg === 'object' && typeof msg.url === 'string' && /stodownload/.test(msg.url) && msg.seed != null) {
            var seed = String(msg.seed).trim();
            if (!seed || seed === '0') return wp.apply(this, arguments);
            // 先回传文案再回传地址：插件那边是按密钥存文案的，顺序反了就没标题
            var cap = caption();
            if (cap) emit('CAP', seed, cap);
            // 这条视频一共能做几档清晰度，就写在地址的 basedata 里（base64，里面是 xWT111 / xA2 这些编码）
            var quals = qualityFlags(msg.url);
            // 只有一档就等于没得选，别在下拉里占位
            if (quals.length > 1) emit('QUAL', seed, quals.join(','));
            // 用户在「点选下载」期间点过卡片：这条按「用户要的」处理，插件直接开始下载
            if (pickedRecently()) {
              pickAt = 0;
              emit('PICK', seed, msg.url);
              paintBar();
            } else {
              emit('SEED', seed, msg.url);
            }
          }
        } catch (e) {}
        return wp.apply(this, arguments);
      };
    }
  } catch (e) {}
  var post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (msg) {
    try { scan(msg, 'port', 0, new Set()); } catch (e) {}
    return post.apply(this, arguments);
  };
  setTimeout(sweep, 1500);
  setTimeout(sweep, 6000);
  setTimeout(sweep, 15000);
  setInterval(sweep, 10000);
  // 播放地址：页面真正播放时 <video> 上的地址才是能下载的签名地址
  function hookVideo(v) {
    if (!v || v.__sphHooked) return;
    v.__sphHooked = 1;
    function report() {
      try { if (v.currentSrc || v.src) emit('PLAY', '', (v.currentSrc || v.src)); } catch (e) {}
    }
    try {
      v.addEventListener('loadedmetadata', report);
      v.addEventListener('playing', report);
    } catch (e) {}
    report();
  }
  setInterval(function () {
    var list = document.querySelectorAll('video');
    for (var i = 0; i < list.length; i++) hookVideo(list[i]);
  }, 1500);
})();`;

function hostOf(value) {
  try {
    return new URL(String(value)).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

function headerValue(headers, name) {
  if (!headers) return '';
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== target) continue;
    const raw = headers[key];
    return Array.isArray(raw) ? String(raw[0] || '') : String(raw || '');
  }
  return '';
}

function decodeBody(buffer, encoding) {
  const enc = String(encoding || '').toLowerCase();
  if (!enc || enc === 'identity') return buffer;
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buffer);
    if (enc.includes('deflate')) return zlib.inflateSync(buffer);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buffer);
  } catch (e) {
    /* 解不开就按原文处理 */
  }
  return buffer;
}

/**
 * @param {object} options
 * @param {string} options.dir 插件数据目录（证书放这里）
 * @param {string} [options.host] 监听地址，默认 127.0.0.1
 * @param {number} [options.port] 监听端口，默认 8899
 * @param {boolean} [options.insecure] 不校验上游证书（只在测试里用）
 * @param {function} [options.route] 改写上游地址 (host, port) => { host, port }（只在测试里用）
 * @param {function} [options.log]
 * @param {function} [options.onFeed] 抓到 get_feed_info 的 JSON
 * @param {function} [options.onMedia] 抓到媒体地址
 * @param {function} [options.onTrace] 每条请求的摘要（排查用，配合 debug 打开）
 * @param {function} [options.onJson] debug 时所有 JSON 响应的回调（排查用）
 * @param {function} [options.onHtml] debug 时视频号页面 HTML 的回调（排查用）
 * @param {boolean} [options.probe] 往视频号页面注入探测脚本，回传页面里出现的密钥（排查用）
 * @param {function} [options.onProbe] 探测脚本回传的内容
 */
function createSniffer(options) {
  const o = options || {};
  const log = (typeof o.log === 'function') ? o.log : () => {};
  const onFeed = (typeof o.onFeed === 'function') ? o.onFeed : () => {};
  const onMedia = (typeof o.onMedia === 'function') ? o.onMedia : () => {};
  const onTrace = (typeof o.onTrace === 'function') ? o.onTrace : () => {};
  const onJson = (typeof o.onJson === 'function') ? o.onJson : () => {};
  const onHtml = (typeof o.onHtml === 'function') ? o.onHtml : () => {};
  const onProbe = (typeof o.onProbe === 'function') ? o.onProbe : () => {};

  const stats = {
    running: false,
    host: o.host || '127.0.0.1',
    port: Number(o.port) || 8899,
    startedAt: 0,
    requests: 0,
    decrypted: 0,
    feeds: 0,
    medias: 0,
    lastError: '',
    hosts: {},
    connects: {},
    captures: []
  };

  let server = null;
  let certs = null;
  let secureContext = null;

  function sources() {
    if (!certs) certs = loadOrCreate(o.dir);
    return certs;
  }

  function context() {
    if (secureContext) return secureContext;
    const made = sources();
    secureContext = tls.createSecureContext({
      key: made.leafKeyPem,
      cert: made.leafCertPem,
      ALPNProtocols: ['http/1.1']
    });
    return secureContext;
  }

  function remember(type, item) {
    stats.captures.unshift(Object.assign({ type, at: Date.now() }, item));
    if (stats.captures.length > MAX_CAPTURES) stats.captures.length = MAX_CAPTURES;
  }

  function topHosts(map) {
    return Object.entries(map)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12)
      .reduce((out, [host, count]) => { out[host] = count; return out; }, {});
  }

  function routeFor(hostname, port) {
    if (typeof o.route === 'function') {
      const dest = o.route(hostname, port);
      if (dest && dest.host) return { host: dest.host, port: Number(dest.port) || port };
    }
    return { host: hostname, port };
  }

  /** 上游请求：把浏览器/客户端的请求原样转出去，感兴趣的响应顺手抄一份 */
  function forward(req, res) {
    // 代理直连请求带完整地址；解密后的请求只有路径，靠 Host 头拼回来
    const raw = String(req.url || '');
    const absolute = /^https?:\/\//i.test(raw) ? raw : `https://${headerValue(req.headers, 'host')}${raw}`;
    let target;
    try {
      target = new URL(absolute);
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('代理：请求地址不对');
      return;
    }
    if (!/^https?:$/.test(target.protocol)) {
      res.writeHead(400);
      res.end();
      return;
    }

    // 排查用：探测脚本本身和它的回传都自己应答，不往上游转
    if (o.probe && target.pathname === PROBE_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PROBE_JS);
      return;
    }
    if (o.probe && target.pathname === PROBE_REPORT_PATH) {
      const chunks = [];
      req.on('data', (chunk) => { if (chunks.length < 64) chunks.push(chunk); });
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const isJson = /[?&]json=1/.test(target.search) || /^[[{]/.test(text.trim());
        log(isJson ? `页面回传整段数据 ${text.length} 字节` : '页面探测回传：', isJson ? '' : text.replace(/\t/g, ' | '));
        try { onProbe(text, { host: target.hostname, json: isJson }); } catch (e) { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('ok');
      });
      return;
    }

    stats.requests += 1;
    const isHttps = target.protocol === 'https:';
    const hostname = target.hostname;
    stats.hosts[hostname] = (stats.hosts[hostname] || 0) + 1;
    if (o.debug) {
      try { onTrace({ host: hostname, method: req.method, url: absolute, type: 'http' }); } catch (e) { /* ignore */ }
    }
    const dest = routeFor(hostname, Number(target.port) || (isHttps ? 443 : 80));
    const headers = Object.assign({}, req.headers);
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];

    const transport = isHttps ? https : http;
    const upOptions = {
      host: dest.host,
      port: dest.port,
      path: target.pathname + target.search,
      method: req.method,
      headers
    };
    if (isHttps) {
      upOptions.servername = hostname;
      upOptions.ALPNProtocols = ['http/1.1'];
      if (o.insecure) upOptions.rejectUnauthorized = false;
    }

    const upstream = transport.request(upOptions, (upRes) => {
      const pathAndQuery = target.pathname + target.search;
      const contentType = headerValue(upRes.headers, 'content-type');
      const captureFeed = FEED_PATH_RE.test(pathAndQuery) || (pathAndQuery.includes('/feed/') && /json/i.test(contentType));

      // 排查用：给视频号页面塞一段探测脚本。改过正文，所以长度和压缩头都要自己重算
      if (o.probe && /text\/html/i.test(contentType || '') && /\/web\/pages\//.test(pathAndQuery)) {
        const chunks = [];
        upRes.on('data', (chunk) => chunks.push(chunk));
        upRes.on('end', () => {
          let html = decodeBody(Buffer.concat(chunks), headerValue(upRes.headers, 'content-encoding')).toString('utf8');
          const tag = `<script src="${PROBE_PATH}"></script>`;
          html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${tag}</head>`) : html + tag;
          const body = Buffer.from(html, 'utf8');
          const headers = Object.assign({}, upRes.headers);
          delete headers['content-encoding'];
          delete headers['content-length'];
          delete headers['transfer-encoding'];
          headers['content-length'] = String(body.length);
          headers['cache-control'] = 'no-store';
          res.writeHead(upRes.statusCode || 502, upRes.statusMessage, headers);
          res.end(body);
          log('已给视频号页面注入探测脚本：', target.pathname);
        });
        upRes.on('error', () => { try { res.end(); } catch (e) { /* ignore */ } });
        return;
      }

      res.writeHead(upRes.statusCode || 502, upRes.statusMessage, upRes.headers);

      if (captureFeed) {
        const chunks = [];
        let size = 0;
        let truncated = false;
        upRes.on('data', (chunk) => {
          res.write(chunk);
          if (truncated) return;
          size += chunk.length;
          if (size > MAX_BODY) {
            truncated = true;
            chunks.length = 0;
            return;
          }
          chunks.push(chunk);
        });
        upRes.on('end', () => {
          res.end();
          if (truncated) return;
          const raw = decodeBody(Buffer.concat(chunks), headerValue(upRes.headers, 'content-encoding'));
          let parsed = null;
          try {
            parsed = JSON.parse(raw.toString('utf8'));
          } catch (e) {
            return;
          }
          stats.feeds += 1;
          remember('feed', { url: target.href, title: '视频号视频' });
          try {
            onFeed(parsed, { url: target.href, host: hostname });
          } catch (err) {
            log('处理抓到的视频信息失败：', (err && err.message) || err);
          }
        });
        upRes.on('error', () => { try { res.end(); } catch (e) { /* ignore */ } });
        return;
      }

      // 视频号真实地址是 stodownload?encfilekey=...，没有 .mp4 后缀，只能看响应类型
      if (MEDIA_RE.test(pathAndQuery) || /^video\//i.test(contentType || '')) {
        stats.medias += 1;
        const rawEncLen = headerValue(upRes.headers, 'x-enclen').trim();
        const item = {
          url: target.href,
          type: contentType,
          encLimit: Number(rawEncLen) || 0,
          hasEncHeader: rawEncLen !== '',
          size: Number(headerValue(upRes.headers, 'content-length')) || 0
        };
        remember('media', { url: item.url });
        try {
          onMedia(item);
        } catch (err) {
          log('处理抓到的媒体地址失败：', (err && err.message) || err);
        }
      }

      // 排查用：视频号页面是服务端渲染，decodeKey 可能直接写在 HTML 里
      if (o.debug && /text\/html/i.test(contentType || '') && /\/web\/pages\//.test(pathAndQuery)) {
        const chunks = [];
        let size = 0;
        upRes.on('data', (chunk) => {
          res.write(chunk);
          size += chunk.length;
          if (size <= MAX_BODY) chunks.push(chunk);
        });
        upRes.on('end', () => {
          res.end();
          if (size > MAX_BODY) return;
          const raw = decodeBody(Buffer.concat(chunks), headerValue(upRes.headers, 'content-encoding'));
          try {
            onHtml(raw.toString('utf8'), { url: target.href, host: hostname });
          } catch (err) { /* ignore */ }
        });
        upRes.on('error', () => { try { res.end(); } catch (e) { /* ignore */ } });
        return;
      }

      // 排查用：debug 时把所有 JSON 响应也吐出来，找解码密钥在哪条接口里
      if (o.debug && /json/i.test(contentType || '')) {
        const chunks = [];
        let size = 0;
        upRes.on('data', (chunk) => {
          res.write(chunk);
          size += chunk.length;
          if (size <= MAX_BODY) chunks.push(chunk);
        });
        upRes.on('end', () => {
          res.end();
          if (size > MAX_BODY) return;
          const raw = decodeBody(Buffer.concat(chunks), headerValue(upRes.headers, 'content-encoding'));
          let parsed = null;
          try {
            parsed = JSON.parse(raw.toString('utf8'));
          } catch (e) {
            return;
          }
          try {
            onJson(parsed, { url: target.href, host: hostname });
          } catch (err) { /* ignore */ }
        });
        upRes.on('error', () => { try { res.end(); } catch (e) { /* ignore */ } });
        return;
      }

      upRes.pipe(res);
    });

    upstream.on('error', (err) => {
      stats.lastError = String((err && err.message) || err);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      try { res.end('代理：连不上目标服务器'); } catch (e) { /* ignore */ }
    });
    req.on('error', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
    req.pipe(upstream);
  }

  function onRequest(req, res) {
    forward(req, res);
  }

  function onConnect(req, socket, head) {
    const [rawHost, rawPort] = String(req.url || '').split(':');
    const hostname = String(rawHost || '').toLowerCase();
    const port = Number(rawPort) || 443;
    if (head && head.length) socket.unshift(head);

    const tunnel = (toHost, toPort) => {
      const up = net.connect(toPort, toHost, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on('error', () => { try { socket.end(); } catch (e) { /* ignore */ } });
      socket.on('error', () => { try { up.destroy(); } catch (e) { /* ignore */ } });
    };

    stats.connects[hostname] = (stats.connects[hostname] || 0) + 1;
    if (o.debug) {
      try { onTrace({ host: hostname, method: 'CONNECT', url: `https://${hostname}:${port}/`, type: 'connect' }); } catch (e) { /* ignore */ }
    }

    if (!MITM_HOST_RE.test(hostname)) {
      const dest = routeFor(hostname, port);
      tunnel(dest.host, dest.port);
      return;
    }

    stats.decrypted += 1;
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    let secure;
    try {
      secure = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: context(),
        ALPNProtocols: ['http/1.1']
      });
    } catch (err) {
      stats.lastError = String((err && err.message) || err);
      try { socket.destroy(); } catch (e) { /* ignore */ }
      return;
    }
    secure.on('error', (err) => {
      const message = String((err && err.message) || err);
      if (o.debug) {
        try { onTrace({ host: hostname, method: 'TLS', url: `https://${hostname}:${port}/`, error: message, type: 'tls-error' }); } catch (e) { /* ignore */ }
      }
      try { secure.destroy(); } catch (e) { /* ignore */ }
    });
    // 复用同一个 HTTP 服务器解析解密后的请求
    server.emit('connection', secure);
  }

  function start() {
    if (stats.running) return Promise.resolve(state());
    sources();
    context();
    server = http.createServer(onRequest);
    server.on('connect', onConnect);
    server.on('clientError', (err, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (e) { /* ignore */ }
    });
    return new Promise((resolve, reject) => {
      const fail = (err) => {
        server = null;
        stats.running = false;
        stats.lastError = String((err && err.message) || err);
        reject(err);
      };
      server.once('error', fail);
      server.listen(stats.port, stats.host, () => {
        server.removeListener('error', fail);
        server.on('error', (err) => { stats.lastError = String((err && err.message) || err); });
        stats.running = true;
        stats.startedAt = Date.now();
        stats.lastError = '';
        resolve(state());
      });
    });
  }

  function stop() {
    if (!server) {
      stats.running = false;
      return Promise.resolve(state());
    }
    const closing = server;
    server = null;
    stats.running = false;
    return new Promise((resolve) => {
      try {
        closing.close(() => resolve(state()));
      } catch (e) {
        resolve(state());
      }
      // 有些连接一直挂着，close 回调可能很慢；1 秒后也返回
      setTimeout(() => resolve(state()), 1000).unref?.();
    });
  }

  function state() {
    const made = sources();
    return {
      running: stats.running,
      host: stats.host,
      port: stats.port,
      address: `${stats.host}:${stats.port}`,
      startedAt: stats.startedAt,
      requests: stats.requests,
      decrypted: stats.decrypted,
      feeds: stats.feeds,
      medias: stats.medias,
      lastError: stats.lastError,
      hosts: topHosts(stats.hosts),
      connects: topHosts(stats.connects),
      caPath: made.caCerPath,
      caInstalledHint: '',
      captures: stats.captures.slice(0, 20)
    };
  }

  return {
    start,
    stop,
    state,
    caInfo() {
      const made = sources();
      return { caPath: made.caCerPath, caPem: made.caCertPem, names: require('./certgen').DEFAULT_NAMES };
    },
    setPort(port) {
      const next = Number(port) || 0;
      if (next > 0) stats.port = next;
    }
  };
}

module.exports = {
  createSniffer,
  MITM_HOST_RE,
  FEED_PATH_RE,
  MEDIA_RE
};
