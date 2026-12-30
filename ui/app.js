(async () => {
  'use strict';

  await Kit.init();

  const $ = (id) => document.getElementById(id);
  const state = {
    videos: [],
    lives: [],
    browser: { open: false, url: '', title: '', loading: false, error: '', canBack: false, canForward: false, hookReady: false }
  };
  const showTab = Kit.tabs(document);

  // ---------------------------------------------------------------- 小工具

  function el(tag, props, ...kids) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
      else node.setAttribute(key, value === true ? '' : value);
    }
    for (const kid of kids.flat(3)) {
      if (kid === null || kid === undefined || kid === false) continue;
      node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return node;
  }

  function emptyBox(icon, title, text) {
    return el('div', { class: 'kit-empty' },
      el('div', { class: 'kit-empty-icon', text: icon }),
      el('div', { class: 'kit-empty-title', text: title }),
      el('div', { text })
    );
  }

  function thumb(src) {
    const box = el('div', { class: 'thumb' });
    if (src && /^https?:\/\//i.test(src)) {
      const img = el('img', { src, alt: '', referrerpolicy: 'no-referrer', loading: 'lazy' });
      img.addEventListener('error', () => { img.remove(); box.classList.add('empty'); });
      box.append(img);
    } else {
      box.classList.add('empty');
    }
    return box;
  }

  // ---------------------------------------------------------------- 视频列表

  function qualitySelect(video) {
    const specs = video.specs || [];
    if (!specs.length) return null;
    const select = el('select', { class: 'kit-select sm', title: '画质' });
    select.append(el('option', { value: '' }, '默认画质'));
    for (const spec of specs) {
      select.append(el('option', { value: spec.format }, spec.label));
    }
    return select;
  }

  function keyBadge(video) {
    const ks = video.keyState
      || (video.encrypted === false ? 'plain' : (video.hasKey ? 'ready' : ((video.encrypted === true || video.encLimit) ? 'missing' : 'unknown')));
    if (ks === 'plain') {
      return el('span', { class: 'kit-badge ok', title: '未加密视频（明文直下），无需解密密钥，可直接下载播放' }, '无需密钥');
    }
    if (ks === 'ready') {
      return el('span', { class: 'kit-badge ok', title: '已获取解密密钥，下载时自动解密' }, '可解密');
    }
    if (ks === 'missing') {
      return el('span', {
        class: 'kit-badge warn',
        title: '该视频已加密且暂未拿到解密密钥；请先在「打开视频号」浏览窗口点开播放，或开启设置页「抓包模式」后按 F5 刷新页面获取密钥'
      }, '缺密钥');
    }
    return el('span', {
      class: 'kit-badge info',
      title: '暂未确认是否加密，可直接点下载；若为未加密视频将直接保存，若已加密请先在浏览窗口播放获取密钥'
    }, '待检测');
  }

  function videoCard(video) {
    const select = qualitySelect(video);
    const download = el('button', { class: 'kit-btn sm primary', type: 'button' }, '下载');
    download.addEventListener('click', () => {
      download.disabled = true;
      Kit.invoke('video:download', { id: video.id, format: select ? select.value : '' })
        .then(() => {
          Kit.toast('已加入下载任务', 'ok');
          showTab('jobs');
        })
        .catch(Kit.handleError)
        .finally(() => { download.disabled = false; });
    });

    return el('article', { class: 'item' },
      thumb(video.cover),
      el('div', { class: 'item-body' },
        el('div', { class: 'item-title', title: video.title }, video.title),
        el('div', { class: 'item-meta' },
          video.author ? el('span', { class: 'kit-muted' }, video.author) : null,
          keyBadge(video),
          (video.keyState !== 'plain' && video.encLimit)
            ? el('span', { class: 'kit-muted' }, `加密 ${Math.round(video.encLimit / 1024)}KB`)
            : null
        ),
        el('div', { class: 'item-url kit-muted kit-ellipsis', title: video.url }, video.url)
      ),
      el('div', { class: 'item-actions' }, select, download)
    );
  }

  function renderVideos() {
    const box = $('video-list');
    box.textContent = '';
    $('video-count').textContent = `${state.videos.length} 条`;
    if (!state.videos.length) {
      box.append(emptyBox('🎬', '还没有发现视频',
        '点右上角「打开视频号」，在弹出的浏览窗口里登录并播放视频；播放后这里会自动出现可下载的视频。'));
      return;
    }
    for (const video of state.videos) box.append(videoCard(video));
  }

  // ---------------------------------------------------------------- 直播列表

  function liveCard(live) {
    const record = el('button', { class: 'kit-btn sm primary', type: 'button' }, '开始录制');
    record.addEventListener('click', () => {
      record.disabled = true;
      Kit.invoke('live:start', { id: live.id })
        .then(() => {
          Kit.toast('开始录制，录完点任务里的「停止录制」', 'ok');
          showTab('jobs');
        })
        .catch(Kit.handleError)
        .finally(() => { record.disabled = false; });
    });
    return el('article', { class: 'item' },
      thumb(live.cover),
      el('div', { class: 'item-body' },
        el('div', { class: 'item-title', title: live.title }, live.title),
        el('div', { class: 'item-meta' },
          el('span', { class: 'kit-badge danger' }, '直播'),
          live.author ? el('span', { class: 'kit-muted' }, live.author) : null
        ),
        el('div', { class: 'item-url kit-muted kit-ellipsis', title: live.url }, live.url)
      ),
      el('div', { class: 'item-actions' }, record)
    );
  }

  function renderLives() {
    const box = $('live-list');
    box.textContent = '';
    $('live-count').textContent = `${state.lives.length} 条`;
    if (!state.lives.length) {
      box.append(emptyBox('🔴', '还没有发现直播',
        '在浏览窗口里进入某个视频号的直播间，直播流地址会自动出现在这里。'));
      return;
    }
    for (const live of state.lives) box.append(liveCard(live));
  }

  // ---------------------------------------------------------------- 浏览窗口状态

  function renderBrowser() {
    const b = state.browser;
    const badge = $('browser-badge');
    if (b.error) {
      badge.textContent = '打开失败';
      badge.className = 'kit-badge danger';
    } else if (!b.open) {
      badge.textContent = '未打开';
      badge.className = 'kit-badge';
    } else if (b.loading) {
      badge.textContent = '加载中';
      badge.className = 'kit-badge brand';
    } else {
      badge.textContent = b.hookReady ? '已就绪' : '已打开';
      badge.className = 'kit-badge ok';
    }
    $('browser-title').textContent = b.title || b.url || '';
    const err = $('browser-error');
    err.textContent = b.error || '';
    err.classList.toggle('kit-hidden', !b.error);
    $('btn-back').disabled = !b.canBack;
    $('btn-forward').disabled = !b.canForward;
    $('btn-reload').disabled = !b.open;
    $('btn-focus').disabled = !b.open;
  }

  // ---------------------------------------------------------------- 事件

  function applyLists(payload) {
    state.videos = (payload && payload.videos) || [];
    state.lives = (payload && payload.lives) || [];
    renderVideos();
    renderLives();
  }

  Kit.on('items', applyLists);
  Kit.on('browser:state', (next) => {
    state.browser = Object.assign({}, state.browser, next || {});
    renderBrowser();
  });
  Kit.on('resolver:login', (payload) => {
    Kit.toast((payload && payload.message) || '需要登录腾讯元宝');
  });
  Kit.on('link:resolved', () => {
    Kit.toast('已解析出视频，可以在「视频下载」里下载了', 'ok');
    showTab('videos');
  });
  Kit.on('link:failed', (payload) => {
    Kit.handleError(new Error((payload && payload.message) || '解析分享链接失败'));
  });

  $('btn-browser').addEventListener('click', () => {
    Kit.invoke('browser:open')
      .then((b) => { state.browser = Object.assign(state.browser, b || {}); renderBrowser(); })
      .catch(Kit.handleError);
  });

  function openLink() {
    const input = $('link');
    const text = input.value.trim();
    if (!text) {
      Kit.toast('先粘贴视频号链接', 'danger');
      return;
    }
    const btn = $('btn-open-link');
    const share = /(?:www\.)?weixin\.qq\.com\/sph\/|finder-preview\/pages\/sph/i.test(text);
    if (share) Kit.toast('正在解析分享链接，稍等一下…');
    if (btn) btn.disabled = true;
    Kit.invoke('link:open', { text })
      .then((b) => {
        state.browser = Object.assign(state.browser, b || {});
        renderBrowser();
        if (b && b.resolved) {
          Kit.toast('已解析出视频，可以在「视频下载」里下载了', 'ok');
          showTab('videos');
        } else if (b && b.pending) {
          Kit.toast('等登录完成后会自动把视频加进列表');
        }
      })
      .catch(Kit.handleError)
      .finally(() => { if (btn) btn.disabled = false; });
  }

  $('btn-open-link').addEventListener('click', openLink);
  $('link').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') openLink();
  });
  $('btn-back').addEventListener('click', () => Kit.invoke('browser:back').catch(Kit.handleError));
  $('btn-forward').addEventListener('click', () => Kit.invoke('browser:forward').catch(Kit.handleError));
  $('btn-reload').addEventListener('click', () => Kit.invoke('browser:reload').catch(Kit.handleError));
  $('btn-focus').addEventListener('click', () => Kit.invoke('browser:focus').catch(Kit.handleError));
  $('btn-clear').addEventListener('click', () => {
    Kit.invoke('items:clear').then(() => Kit.toast('列表已清空', 'ok')).catch(Kit.handleError);
  });

  // ---------------------------------------------------------------- 抓包模式

  const sniff = {
    running: false, address: '127.0.0.1:8899', decrypted: 0, feeds: 0, medias: 0,
    lastError: '', probeHits: 0, probeHint: false
  };

  function renderSniffer() {
    const badge = $('sniff-badge');
    if (sniff.running) {
      badge.textContent = '抓包中';
      badge.className = 'kit-badge ok';
    } else {
      badge.textContent = '未启动';
      badge.className = 'kit-badge';
    }
    $('sniff-address').textContent = `代理地址：${sniff.address || '127.0.0.1:8899'}`;
    $('btn-sniff-toggle').textContent = sniff.running ? '停止抓包' : '启动抓包';
    const parts = [];
    if (sniff.running) {
      parts.push(`已解密 ${sniff.decrypted || 0} 条连接，抓到视频信息 ${sniff.feeds || 0} 条、媒体地址 ${sniff.medias || 0} 条`);
      if (sniff.probeHint) {
        parts.push('还没收到视频号页面的回传：在「打开视频号」的窗口里按一下 F5 重新加载');
      }
    }
    if (sniff.lastError) parts.push(`最近错误：${sniff.lastError}`);
    $('sniff-result').textContent = parts.join('；');
    const hint = $('sniff-hint');
    if (hint) hint.classList.toggle('kit-hidden', !sniff.probeHint);
    syncSniffPoll();
  }

  let sniffTimer = 0;
  /** 抓包期间定时问一次状态：探测脚本一直没回传时，界面要及时提示 */
  function syncSniffPoll() {
    if (sniff.running && !sniffTimer) {
      sniffTimer = setInterval(() => {
        Kit.invoke('sniffer:state')
          .then((next) => { Object.assign(sniff, next || {}); renderSniffer(); })
          .catch(() => { /* 拿不到就算了，下一轮再试 */ });
      }, 10000);
    } else if (!sniff.running && sniffTimer) {
      clearInterval(sniffTimer);
      sniffTimer = 0;
    }
  }

  Kit.on('sniffer:state', (next) => {
    Object.assign(sniff, next || {});
    renderSniffer();
  });
  Kit.on('sniffer:hit', (payload) => {
    if (payload && payload.retitle) return;   // 只是补上标题，不用再弹一次
    if (payload && payload.error) {
      Kit.handleError(new Error(payload.error));
      return;
    }
    if (payload && payload.picked) {
      Kit.toast(`已点选：${payload.title || '这条视频'}，开始下载`, 'ok');
      showTab('jobs');
      return;
    }
    Kit.toast(`抓到：${(payload && payload.title) || '一个视频'}，已加进「视频下载」`, 'ok');
    showTab('videos');
  });

  async function checkCa(quiet) {
    const r = await Kit.invoke('sniffer:ca-status').catch((err) => {
      if (!quiet) Kit.handleError(err);
      return null;
    });
    if (!r) return;
    if (r.installed) {
      Kit.toast('根证书已装好，可以用了', 'ok');
    } else if (!quiet) {
      Kit.toast(`还没装上，证书文件：${r.path}`, 'danger');
    }
  }

  $('btn-sniff-toggle').addEventListener('click', () => {
    const btn = $('btn-sniff-toggle');
    btn.disabled = true;
    const call = sniff.running ? Kit.invoke('sniffer:stop') : Kit.invoke('sniffer:start');
    call
      .then((next) => {
        Object.assign(sniff, next || {});
        renderSniffer();
        const proxyMsg = next && next.systemProxy && next.systemProxy.message;
        Kit.toast(sniff.running
          ? `抓包已启动${proxyMsg ? '，' + proxyMsg : ''}。用「打开视频号」的窗口刷；微信里的视频号面板抓不到`
          : '抓包已停止，系统代理已还原', 'ok');
      })
      .catch(Kit.handleError)
      .finally(() => { btn.disabled = false; });
  });

  $('btn-install-ca').addEventListener('click', () => {
    Kit.invoke('sniffer:install-ca')
      .then((r) => {
        Kit.toast((r && r.message) || '已请求安装根证书');
        if (r && r.ok) setTimeout(() => checkCa(true), 5000);
      })
      .catch(Kit.handleError);
  });

  $('btn-ca-status').addEventListener('click', () => { checkCa(false); });

  // ---------------------------------------------------------------- 启动

  try {
    const lists = await Kit.invoke('items:list');
    applyLists(lists);
    state.browser = await Kit.invoke('browser:state');
    renderBrowser();
    Object.assign(sniff, (await Kit.invoke('sniffer:state')) || {});
    renderSniffer();
  } catch (err) {
    Kit.handleError(err);
  }

  await Kit.mountJobs($('jobs'), { notify: true }).catch((err) => Kit.handleError(err));
  await Kit.mountHistory($('history'), {}).catch((err) => Kit.handleError(err));
  await Kit.mountTools($('tools')).catch((err) => Kit.handleError(err));
  await Kit.bindSettings($('view-settings')).catch((err) => Kit.handleError(err));

  try {
    const debug = await Kit.invoke('debug:state');
    $('debug-state').textContent =
      `当前解密写法：${debug.variantName}；加密长度：${debug.encLimit} 字节；`
      + `视频 ${debug.videos} 条 / 直播 ${debug.lives} 条；页面钩子：${debug.hookReady ? '已注入' : '未注入'}`;
  } catch (err) {
    /* 调试信息拿不到不影响使用 */
  }

  window.__appReady = true;   // 端到端测试等这个标记再操作
})();
