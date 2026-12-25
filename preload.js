/**
 * 视频号页面的引导 preload。
 *
 * 目的只有一个：在页面脚本执行之前，把 lib/inject.js 塞进页面的主世界，
 * 并把页面回传的消息转到插件主进程。
 *
 * 为什么不在主进程用 executeJavaScript 注入：那样只能等页面加载完，早期的请求就漏了；
 * preload 是页面脚本之前跑的，时机正好。CSP 由主进程用 webRequest 去掉。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { ipcRenderer } = require('electron');

const SCRIPT_ID = '__sph_hook_script__';

function argValue(prefix) {
  const hit = process.argv.find((arg) => typeof arg === 'string' && arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : '';
}

// 宿主创建窗口时会带上 --zc-plugin-id=，拿不到就用固定值
const CHANNEL = (argValue('--zc-plugin-id=') || 'com.111330.sph') + ':hook';

let source = '';
try {
  source = fs.readFileSync(path.join(__dirname, 'lib', 'inject.js'), 'utf8');
} catch (e) {
  console.error('[sph] 读取注入脚本失败:', e && e.message);
}

function injectOnce() {
  if (!source) return false;
  if (document.getElementById(SCRIPT_ID)) return true;
  const root = document.head || document.documentElement;
  if (!root) return false;
  const script = document.createElement('script');
  script.id = SCRIPT_ID;
  script.textContent = source;
  try {
    root.appendChild(script);
  } catch (e) {
    return false;
  }
  try { script.remove(); } catch (e) { /* ignore */ }
  return true;
}

if (!injectOnce()) {
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    if (injectOnce() || tries > 40) clearInterval(timer);
  }, 50);
}

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const payload = event.data;
  if (!payload || payload.__sph__ !== 1) return;
  try {
    ipcRenderer.send(CHANNEL, { kind: String(payload.kind || ''), data: payload.data || null });
  } catch (e) {
    /* 插件进程正在退出时忽略 */
  }
}, false);
