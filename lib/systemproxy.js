'use strict';
/**
 * Windows 系统代理开关。
 *
 * 微信 4.x 自己没有代理设置，视频号页面（channels.weixin.qq.com）走的是系统代理，
 * 所以抓包模式要临时把系统代理指到本机。改之前存一份原值，停止抓包就还原；
 * 插件上次异常退出留下的备份，下次启动抓包时会先还原再重新设，不会把系统代理卡住。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const OVERRIDE = '*.local;<local>;<-loopback>';

function supported() {
  return process.platform === 'win32';
}

function backupPath(dataDir) {
  return path.join(dataDir, 'system-proxy-backup.json');
}

function readBackup(dataDir) {
  try {
    const raw = fs.readFileSync(backupPath(dataDir), 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : null;
  } catch (e) {
    return null;
  }
}

function writeBackup(dataDir, data) {
  try {
    fs.writeFileSync(backupPath(dataDir), JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    /* 存不下就别动系统代理，调用方会看到返回失败 */
  }
}

function clearBackup(dataDir) {
  try { fs.unlinkSync(backupPath(dataDir)); } catch (e) { /* ignore */ }
}

/** 读当前的系统代理设置 */
function read() {
  if (!supported()) return null;
  const r = spawnSync('reg', ['query', REG_KEY], { windowsHide: true, encoding: 'utf8' });
  if (!r || r.status !== 0 || !r.stdout) return null;
  const pick = (name) => {
    const line = r.stdout.split(/\r?\n/).find((l) => new RegExp('\\s' + name + '\\s').test(l));
    if (!line) return '';
    const parts = line.trim().split(/\s{2,}/);
    return parts.length > 2 ? parts.slice(2).join(' ') : '';
  };
  return {
    ProxyEnable: Number(pick('ProxyEnable')) || 0,
    ProxyServer: pick('ProxyServer'),
    ProxyOverride: pick('ProxyOverride'),
    AutoConfigURL: pick('AutoConfigURL')
  };
}

function psQuote(value) {
  return `'${String(value == null ? '' : value).replace(/[\r\n]+/g, '').replace(/'/g, "''")}'`;
}

/** 往注册表写值并让系统立刻生效（否则微信要等一会儿才认） */
function apply(values) {
  const psKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const sets = [];
  if (values.ProxyEnable !== undefined) sets.push(`Set-ItemProperty -Path '${psKey}' -Name ProxyEnable -Value ${Number(values.ProxyEnable) ? 1 : 0} -Type DWord`);
  if (values.ProxyServer !== undefined) sets.push(`Set-ItemProperty -Path '${psKey}' -Name ProxyServer -Value ${psQuote(values.ProxyServer)} -Type String`);
  if (values.ProxyOverride !== undefined) sets.push(`Set-ItemProperty -Path '${psKey}' -Name ProxyOverride -Value ${psQuote(values.ProxyOverride)} -Type String`);
  if (values.AutoConfigURL !== undefined) {
    sets.push(values.AutoConfigURL
      ? `Set-ItemProperty -Path '${psKey}' -Name AutoConfigURL -Value ${psQuote(values.AutoConfigURL)} -Type String`
      : `Remove-ItemProperty -Path '${psKey}' -Name AutoConfigURL -ErrorAction SilentlyContinue`);
  }
  const script = sets.join('; ') + `; Add-Type -Namespace Sph -Name Win -MemberDefinition '[DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);'; [Sph.Win]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null; [Sph.Win]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null`;
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { windowsHide: true, encoding: 'utf8' });
  return !!(r && r.status === 0);
}

/**
 * 把系统代理指到本机端口。已经有备份就沿用（避免把我们的地址备份成原值）。
 * @returns {{ok:boolean, message:string}}
 */
function enable(dataDir, host, port) {
  if (!supported()) return { ok: false, message: '只有 Windows 需要改系统代理' };
  const server = `${host}:${port}`;
  const current = read();
  if (!current) return { ok: false, message: '读不到系统代理设置' };
  let backup = readBackup(dataDir);
  const pointingAtUs = String(current.ProxyServer || '').indexOf(server) >= 0;
  if (!backup) {
    backup = pointingAtUs
      ? { ProxyEnable: 0, ProxyServer: '', ProxyOverride: OVERRIDE, AutoConfigURL: current.AutoConfigURL }
      : current;
    writeBackup(dataDir, backup);
  }
  const ok = apply({ ProxyEnable: 1, ProxyServer: server, ProxyOverride: OVERRIDE });
  return {
    ok,
    message: ok ? `系统代理已指向 ${server}` : '改系统代理失败（可能被安全软件拦了）'
  };
}

/** 还原成开抓包之前的设置 */
function restore(dataDir) {
  if (!supported()) return { ok: true, message: '不用还原' };
  const backup = readBackup(dataDir);
  if (!backup) return { ok: true, message: '没有备份，没动系统代理' };
  const ok = apply({
    ProxyEnable: Number(backup.ProxyEnable) ? 1 : 0,
    ProxyServer: String(backup.ProxyServer || ''),
    ProxyOverride: String(backup.ProxyOverride || OVERRIDE),
    AutoConfigURL: String(backup.AutoConfigURL || '')
  });
  if (ok) clearBackup(dataDir);
  return { ok, message: ok ? '系统代理已还原' : '还原系统代理失败，请在系统设置里手动关掉代理' };
}

module.exports = { supported, enable, restore, read, readBackup, clearBackup };
