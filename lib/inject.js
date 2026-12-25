/**
 * 注入到视频号页面主世界的钩子（由 preload.js 以 <script> 方式写入，页面里执行）。
 *
 * 只做三件事，不改页面行为：
 *   1. 包一层 fetch / XMLHttpRequest：把看起来含视频信息的 JSON 回传给插件；
 *   2. 包一层 WeixinJSBridge.invoke：部分数据只走它，不发 HTTP；
 *   3. 通过 window.postMessage 交给 preload，再由 preload 转发到插件主进程。
 *
 * 注意：这个文件是被读成字符串注入的，不能 require 任何模块，只用浏览器 API。
 */
(function () {
  if (window.__SPH_HOOK__) {
    try { window.postMessage({ __sph__: 1, kind: 'ready', data: { again: true } }, '*'); } catch (e) { /* ignore */ }
    return;
  }
  window.__SPH_HOOK__ = true;

  var MAX_TEXT = 8 * 1024 * 1024;
  var INTERESTING = /decode_?key|objectDesc|object_desc|liveSdkInfo|liveInfo|wxlivecdn|finder\.video|encfilekey|snsvideo|mpvideo/i;

  function send(kind, data) {
    try {
      window.postMessage({ __sph__: 1, kind: kind, data: data || null }, '*');
    } catch (e) { /* ignore */ }
  }

  function interesting(text) {
    return typeof text === 'string' && text.length > 32 && text.length <= MAX_TEXT && INTERESTING.test(text);
  }

  function report(url, text) {
    if (!interesting(text)) return;
    send('json', { url: String(url || ''), text: text });
  }

  function safeStringify(value) {
    try {
      var text = JSON.stringify(value);
      return typeof text === 'string' && text.length <= MAX_TEXT ? text : '';
    } catch (e) {
      return '';
    }
  }

  /* ---------------------------------------------- fetch */
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch;
    window.fetch = function () {
      var args = arguments;
      var promise = origFetch.apply(this, args);
      try {
        var input = args[0];
        var url = (input && typeof input === 'object' && input.url) ? input.url : String(input || '');
        promise.then(function (res) {
          try {
            if (!res || typeof res.clone !== 'function') return;
            var type = String(res.headers && res.headers.get ? res.headers.get('content-type') : '');
            if (type && !/json|text|javascript/i.test(type)) return;
            res.clone().text().then(function (text) {
              report(res.url || url, text);
            }).catch(function () { /* ignore */ });
          } catch (e) { /* ignore */ }
        }).catch(function () { /* ignore */ });
      } catch (e) { /* ignore */ }
      return promise;
    };
  }

  /* ---------------------------------------------- XMLHttpRequest */
  if (typeof window.XMLHttpRequest === 'function') {
    var XHR = window.XMLHttpRequest;
    var origOpen = XHR.prototype.open;
    var origSend = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      try { this.__sphUrl = String(url || ''); } catch (e) { /* ignore */ }
      return origOpen.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      var xhr = this;
      try {
        xhr.addEventListener('load', function () {
          try {
            if (xhr.responseType && xhr.responseType !== 'text' && xhr.responseType !== 'json') return;
            var text = xhr.responseType === 'json' ? safeStringify(xhr.response) : xhr.responseText;
            report(xhr.responseURL || xhr.__sphUrl, text);
          } catch (e) { /* ignore */ }
        });
      } catch (e) { /* ignore */ }
      return origSend.apply(this, arguments);
    };
  }

  /* ---------------------------------------------- WeixinJSBridge */
  var hookedBridge = null;

  function hookBridge(bridge) {
    if (!bridge || typeof bridge !== 'object' || bridge === hookedBridge) return;
    var orig = bridge.invoke;
    if (typeof orig !== 'function') return;
    hookedBridge = bridge;
    try {
      bridge.invoke = function (name, params, callback) {
        var self = this;
        var called = arguments.length > 2 && typeof callback === 'function';
        if (called) {
          var wrapped = function (resp) {
            try { send('bridge', { name: String(name || ''), text: safeStringify(resp) }); } catch (e) { /* ignore */ }
            return callback.apply(this, arguments);
          };
          return orig.call(self, name, params, wrapped);
        }
        var result = orig.apply(self, arguments);
        try {
          if (result && typeof result.then === 'function') {
            result.then(function (value) {
              send('bridge', { name: String(name || ''), text: safeStringify(value) });
            }, function () { /* ignore */ });
          }
        } catch (e) { /* ignore */ }
        return result;
      };
    } catch (e) {
      /* 桥对象可能不可写，那就只靠 fetch 钩子 */
    }
  }

  try {
    var current = window.WeixinJSBridge;
    if (current) hookBridge(current);
    Object.defineProperty(window, 'WeixinJSBridge', {
      configurable: true,
      enumerable: true,
      get: function () { return current; },
      set: function (value) {
        current = value;
        hookBridge(value);
      }
    });
  } catch (e) {
    /* 已有不可配置属性，退化为轮询 */
  }

  try {
    document.addEventListener('WeixinJSBridgeReady', function () {
      hookBridge(window.WeixinJSBridge);
    }, false);
  } catch (e) { /* ignore */ }

  // 桥对象可能晚于钩子创建，也可能被页面整体替换
  setInterval(function () {
    try {
      if (window.WeixinJSBridge && window.WeixinJSBridge !== hookedBridge) hookBridge(window.WeixinJSBridge);
    } catch (e) { /* ignore */ }
  }, 2000);

  send('ready', { href: location.href });
})();
