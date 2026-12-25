/**
 * 视频号直播录制。
 *
 * 用组件市场里的 ffmpeg 直接拉流（-c copy，不转码）：
 *   · 先写 .flv：直播流本身就是 FLV，边拉边落盘，进程被杀也不会把文件写坏；
 *   · 停止后如果 ffmpeg 能正常收尾，再无损换封装成 .mp4（换不了就保留 .flv）；
 *   · 带上 -reconnect 参数，网络抖动或服务端断流时 ffmpeg 自己重连。
 *
 * 直播地址里的 txSecret 有时效（几小时），过期后需要回页面重新点一次直播再录。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { userError } = require('../kit/main/util');

function headerBlock(headers) {
  return Object.entries(headers || {})
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]/g, ' ')}\r\n`)
    .join('');
}

/**
 * 开始录制。
 *
 * @param {object} app 插件底座（需要 app.media.ffmpeg / app.media.remux）
 * @param {object} opts
 *   url, outBase（不带扩展名的输出路径）, headers, maxSeconds, signal（任务的 signal）
 *   onSeconds(seconds) 已录制秒数回调
 * @returns {{stop: Function, promise: Promise<{path:string,flvPath:string,seconds:number,remuxed:boolean}>}}
 */
function recordLive(app, opts) {
  const o = opts || {};
  const control = new AbortController();
  const state = { stopped: false, seconds: 0 };
  const flvPath = o.outBase + '.flv';
  const mp4Path = o.outBase + '.mp4';
  fs.mkdirSync(path.dirname(flvPath), { recursive: true });

  const headers = headerBlock(o.headers);
  const args = [];
  if (headers) args.push('-headers', headers);
  args.push(
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_at_eof', '1',
    '-reconnect_delay_max', '5',
    '-fflags', '+genpts',
    '-i', String(o.url)
  );
  if (o.maxSeconds) args.push('-t', String(Number(o.maxSeconds)));
  args.push('-map', '0', '-c', 'copy', '-f', 'flv', '-flush_packets', '1', '-y', flvPath);

  // 任务被「取消」时也要停掉录制
  if (o.signal) {
    if (o.signal.aborted) control.abort();
    else o.signal.addEventListener('abort', () => control.abort(), { once: true });
  }

  const promise = (async () => {
    let ffmpegError = null;
    try {
      await app.media.ffmpeg(args, {
        signal: control.signal,
        onProgress: (p) => {
          if (p && p.seconds) {
            state.seconds = p.seconds;
            if (o.onSeconds) o.onSeconds(p.seconds);
          }
        }
      });
    } catch (err) {
      if (control.signal.aborted || (err && err.code === 'ABORTED')) {
        // 用户点「停止」时会主动杀掉 ffmpeg，属正常流程
      } else {
        ffmpegError = err;
      }
    }

    const exists = fs.existsSync(flvPath) && fs.statSync(flvPath).size > 1024;
    if (!exists) {
      try { fs.unlinkSync(flvPath); } catch (e) { /* ignore */ }
      if (ffmpegError) {
        const detail = String((ffmpegError && ffmpegError.message) || ffmpegError);
        if (/404|not found/i.test(detail)) throw userError('直播已结束或地址已失效（404）');
        if (/403|forbidden/i.test(detail)) throw userError('直播地址被拒绝（403），可能已过期，请回页面重新进入直播');
        throw userError('录制失败：' + detail.slice(0, 200));
      }
      throw userError('录制没有产生内容：直播可能刚刚结束，或地址已过期');
    }

    // 停止后换封装成 mp4；换不动就保留 flv，别丢内容
    let remuxed = false;
    let finalPath = flvPath;
    try {
      await app.media.remux(flvPath, mp4Path);
      if (fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 1024) {
        remuxed = true;
        finalPath = mp4Path;
        try { fs.unlinkSync(flvPath); } catch (e) { /* ignore */ }
      }
    } catch (e) {
      // 直播断在半截时 mp4 可能收不了尾，保留 flv
    }

    const size = fs.existsSync(finalPath) ? fs.statSync(finalPath).size : 0;
    return { path: finalPath, flvPath, seconds: state.seconds, remuxed };
  })();

  return {
    stop() {
      state.stopped = true;
      control.abort();
    },
    promise
  };
}

module.exports = { recordLive };
