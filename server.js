'use strict';
/**
 * 家庭 Wi-Fi 设备管家 (home-wifi-manager) v1.0.0
 * ------------------------------------------------------------
 * Windows 原生局域网设备管理服务：零第三方依赖，Node.js 18+。
 *
 *   - 局域网扫描：ping 扫段 + ARP 邻居表（手机禁 ping 也能识别在线）
 *   - 设备识别：IEEE OUI 厂商库 + 光猫 DHCP 主机名/类型/信号 + 副路由 WiFi 频段
 *   - 设备管理：信任 / 陌生标记、改名、忽略、最近动态、新设备提醒
 *   - 网关联动（可选，在页面底部「网关联动」填账号后生效）：
 *       · 中国移动 H2-3 光猫（Boa CGI）：主机名/型号/信号强度、MAC 黑名单
 *       · 中兴 ZN-AX1800 Pro 副路由（JSON-RPC）：WiFi 频段、MAC 黑名单、QoS 限速
 *     拉黑 / 踢下线 = 同时写入两台网关的黑名单；解封 = 两边同时移除。
 *
 * 用法: node server.js [--port=5175] [--host=127.0.0.1] [--open] [--subnet=192.168.1.0/24]
 * 许可: MIT
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const dgram = require('dgram');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

// 单文件 exe（Node SEA）环境：内嵌 index.html / favicon.svg，data 目录放在 exe 旁边
let sea = null;
try { sea = require('node:sea'); } catch (e) { /* 非 SEA 环境 */ }
const IS_SEA = !!(sea && typeof sea.isSea === 'function' && sea.isSea());
const ROOT = IS_SEA ? path.dirname(process.execPath) : __dirname;
const VERSION = '1.0.0';
const DATA_DIR = path.join(ROOT, 'data');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SEA_ASSETS = { 'index.html': true, 'favicon.svg': true };
const STATE_FILE = path.join(DATA_DIR, 'devices.json');
const OUI_FILE = path.join(DATA_DIR, 'oui.csv');
const OUI_URL = 'https://standards-oui.ieee.org/oui/oui.csv';

// ---------- 参数 ----------
const argv = process.argv.slice(IS_SEA ? 1 : 2);
function argVal(name, def) {
  const hit = argv.find((a) => a === '--' + name || a.startsWith('--' + name + '='));
  if (!hit) return def;
  if (hit.includes('=')) return hit.slice(hit.indexOf('=') + 1);
  return true;
}
const PORT = Number(argVal('port', process.env.PORT || 5175)) || 5175;
const HOST = String(argVal('host', '127.0.0.1'));
// exe 双击时默认打开浏览器；源码方式仍用 --open
const AUTO_OPEN = argv.includes('--open') || (IS_SEA && !argv.includes('--no-open'));
const FORCE_SUBNET = argVal('subnet', null);

// ---------- OUI 厂商库 ----------
const oui = new Map();
let ouiReady = false;
function parseOui(text) {
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^MA-L,([0-9A-Fa-f]{6}),(?:"([^"]*)"|([^,]*))/);
    if (!m) continue;
    const org = (m[2] || m[3] || '').trim();
    if (org) oui.set(m[1].toUpperCase(), org);
  }
  ouiReady = true;
}
async function loadOui() {
  try {
    if (fs.existsSync(OUI_FILE) && fs.statSync(OUI_FILE).size > 2.5 * 1024 * 1024) {
      parseOui(fs.readFileSync(OUI_FILE, 'utf8'));
      return;
    }
  } catch (e) { /* 继续尝试下载 */ }
  try {
    const r = await fetch(OUI_URL, { signal: AbortSignal.timeout(90000) });
    if (r.ok) {
      const t = await r.text();
      if (t.length > 2000000) {
        fs.writeFileSync(OUI_FILE, t);
        parseOui(t);
      }
    }
  } catch (e) { /* 离线可用，只是厂商显示"未知厂商" */ }
}

// ---------- 光猫联动（中国移动 H2-3 智能网关 Boa CGI） ----------
// 账号密码只存本机 data/router.json。普通账号(user) 可做: 看型号/主机名、拉黑/解封(MAC 黑名单)、
// 解封; QoS 限速接口需要超管，普通账号返回 ["NOPERMISSION"]。
const ROUTER_FILE = path.join(DATA_DIR, 'router.json');
let routerCfg = { main: { host: '192.168.1.1', username: '', password: '' }, zte: { host: '192.168.10.1', username: '', password: '' } };
function normHost(h, def) {
  const v = String(h || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').split(':')[0].slice(0, 60);
  return v || def;
}
function loadRouterCfg() {
  try {
    const j = JSON.parse(fs.readFileSync(ROUTER_FILE, 'utf8'));
    const main = (j.main && typeof j.main === 'object') ? j.main : j; // 兼容旧版扁平格式（光猫）
    const zte = (j.zte && typeof j.zte === 'object') ? j.zte : {};
    routerCfg = {
      main: { host: normHost(main.host, '192.168.1.1'), username: String(main.username || ''), password: String(main.password || '') },
      zte: { host: normHost(zte.host, '192.168.10.1'), username: String(zte.username || ''), password: String(zte.password || '') },
    };
  } catch (e) { /* 未配置 */ }
}
function saveRouterCfg() { try { fs.writeFileSync(ROUTER_FILE, JSON.stringify(routerCfg, null, 2)); } catch (e) {} }

const ROUTER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
const routerSess = { nonce: null, role: null, page: null };
function resetRouterSession() { routerSess.nonce = null; routerSess.role = null; routerSess.page = null; }
// 固件登录页的 b64_md5：md5 后按自定义字母表编码，前缀 $1$
function routerB64Md5(pw) {
  const h = crypto.createHash('md5').update(String(pw)).digest();
  const tab = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789./';
  let s = '$1$';
  for (let i = 0; i < h.length; i += 3) {
    const n = Math.min(3, h.length - i);
    let t = 0;
    for (let k = 0; k < n; k++) t = (t << 8) | h[i + k];
    for (let j = 0; j < 4; j++) s += tab.charAt((t >> (6 * (3 - j))) & 0x3f);
  }
  return s;
}
function routerReq(method, path, body, opt) {
  opt = opt || {};
  return new Promise((resolve) => {
    const headers = { Host: routerCfg.main.host, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', 'User-Agent': ROUTER_UA };
    if (opt.origin) headers.Origin = opt.origin;
    if (opt.referer) headers.Referer = opt.referer;
    if (body != null) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; headers['Content-Length'] = Buffer.byteLength(body); }
    const req = http.request({ host: opt.host || routerCfg.main.host, port: 80, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: 'TIMEOUT' }); });
    req.on('error', (e) => resolve({ status: 0, body: String((e && e.message) || e) }));
    req.setTimeout(9000);
    if (body != null) req.write(body);
    req.end();
  });
}
function routerForm(name, params) {
  const parts = ['mode_name=' + name, 'nonedata=' + Math.random()];
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null) parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
  return parts.join('&');
}
// 会话机制：登录 none 随机数 → 重定向 ?noned=同值 → 后续每个接口的 Referer 都得带这个 noned，
// 否则固件一律回 400 Bad Request。
async function routerLogin() {
  if (!routerCfg.main.username || !routerCfg.main.password) { const e = new Error('还没填光猫账号密码'); e.code = 'NOCFG'; throw e; }
  const base = 'http://' + routerCfg.main.host;
  const nonce = String(Math.random());
  const body = 'mode_name=/boaform/web_login_exe&nonedata=undefined&web_login_name=' + encodeURIComponent(routerCfg.main.username)
    + '&web_login_password=' + encodeURIComponent(routerB64Md5(routerCfg.main.password)) + '&none=' + nonce;
  const r = await routerReq('POST', '/boaform/web_login_exe.cgi', body, { origin: base, referer: base + '/webcmcc/index.html' });
  if (r.status !== 200) { const e = new Error('连不上光猫后台（' + (r.body === 'TIMEOUT' ? '超时' : 'HTTP ' + r.status) + '）'); e.code = 'NET'; throw e; }
  const t = r.body.replace(/\s+/g, '');
  let role = null, page = null;
  if (t.includes('success_useradmin')) { role = 'useradmin'; page = 'index_content_user.html'; }
  else if (t.includes('success_telecomadmin')) { role = 'telecomadmin'; page = 'index_content.html'; }
  else {
    const msg = t.includes('three_error_login') ? '密码连错 3 次，光猫已锁 1 分钟，稍后再试'
      : t.includes('one_user_login') ? '光猫后台已有别的登录会话，先把光猫页面退出再试'
      : t.includes('telecomadmin_disabled_err') ? '光猫的超管登录被禁用了'
      : (t.includes('invalid_password') || t.includes('bad_password')) ? '光猫账号或密码不对'
      : t.includes('invalid_username') ? '光猫账号不存在'
      : '光猫登录失败：' + t.slice(0, 40);
    const e = new Error(msg); e.code = 'AUTH'; throw e;
  }
  routerSess.nonce = nonce; routerSess.role = role; routerSess.page = page;
  await routerReq('GET', '/webcmcc/' + page + '?noned=' + nonce, null, { referer: base + '/webcmcc/index.html' });
  return role;
}
async function routerApi(name, params, retry) {
  if (retry === undefined) retry = true;
  if (!routerSess.nonce) await routerLogin();
  const base = 'http://' + routerCfg.main.host;
  const referer = base + '/webcmcc/' + routerSess.page + '?noned=' + routerSess.nonce;
  const r = await routerReq('POST', '/aoaform/' + name + '.cgi', routerForm(name, params), { origin: base, referer });
  if (r.status === 400 && retry) { resetRouterSession(); await routerLogin(); return routerApi(name, params, false); }
  if (r.status !== 200) { const e = new Error('光猫接口 ' + name + ' 返回 ' + (r.body === 'TIMEOUT' ? '超时' : 'HTTP ' + r.status)); e.code = 'NET'; throw e; }
  let j;
  try { j = JSON.parse(r.body.trim()); } catch (e0) {
    // 固件偶尔吐出 `[{` 写成 `[,{` 这种不合法 JSON（页面端用 eval 才没事），这里顺手修一下
    try { j = JSON.parse(r.body.trim().replace(/\[\s*,/g, '[').replace(/,\s*,/g, ',').replace(/,\s*\]/g, ']')); }
    catch (e) { const err = new Error('光猫返回内容无法解析：' + r.body.replace(/\s+/g, ' ').slice(0, 50)); err.code = 'BAD'; throw err; }
  }
  if (Array.isArray(j)) {
    if (j.includes('SUCCESS')) return { ok: true, list: j };
    if (j.includes('NOPERMISSION')) { const e = new Error('当前光猫账号没有这个权限（需要超管）'); e.code = 'NOPERMISSION'; throw e; }
    const e = new Error('光猫返回：' + j.join(',')); e.code = 'ROUTER'; e.raw = j; throw e;
  }
  return j;
}
async function routerGetFilter() {
  const f = await routerApi('cmcc_mac_filter_show', { no: 'no' });
  return {
    enable: String(f.MAC_filter_enable_checkbox) === '1',
    mode: String(f.ExcludeMode_mac_select), // 0=黑名单 1=白名单
    list: Array.isArray(f.MAC_list) ? f.MAC_list : [],
  };
}
async function routerSync() {
  const host = routerCfg.main.host;
  if (!routerCfg.main.username || !routerCfg.main.password) return { ok: false, host, role: null, error: '未配置光猫账号' };
  try {
    const dhcp = await routerApi('landhcp_ip_show', { no: 'no' });
    const rows = Array.isArray(dhcp.landhcp_stat_list) ? dhcp.landhcp_stat_list : [];
    let filter = null;
    try { filter = await routerGetFilter(); } catch (e) { /* 只影响拉黑状态显示 */ }
    return { ok: true, host, role: routerSess.role, error: null, dhcp: rows, filter };
  } catch (e) {
    return { ok: false, host, role: routerSess.role, error: String((e && e.message) || e) };
  }
}
// 拉黑/解封：光猫 WLAN MAC 过滤（黑名单）。只动名单条目，不切白名单，避免把全屋踢下去。
async function routerBlock(mac, block) {
  const f = await routerGetFilter();
  if (f.mode !== '0') throw new Error('光猫「MAC 过滤」现在在白名单模式，工具不会动这个模式；请先到光猫后台切回黑名单');
  const mine = f.list.filter((x) => normMac(x.MACAddress) === mac);
  if (block) {
    if (!f.enable) await routerApi('cmcc_mac_filter_set', { mode: 'save', MAC_filter_enable_checkbox: '1', ExcludeMode_mac_select: '0' });
    if (!mine.length) await routerApi('cmcc_mac_filter_list_add', { mode: 'add', MAC_filter_enable_checkbox: '1', ExcludeMode_mac_select: '0', Mac_select: '0', MACAddress_text: mac });
  } else {
    for (const x of mine) await routerApi('cmcc_mac_filter_list_del', { mode: 'del', data: x.indexid });
  }
  return routerGetFilter();
}
let routerQueue = Promise.resolve();
function withRouter(fn) { const p = routerQueue.then(fn, fn); routerQueue = p.catch(() => {}); return p; }

function cleanHostname(s) { return String(s || '').trim().replace(/[\u0000-\u001f]/g, '').slice(0, 48); }
function guessTypeFromHostname(h) {
  if (!h) return null;
  if (/(ax\d{3,4}|be\d{3,4}|ax1800|ax3000|ax5400|ax6000|router|mesh|orbi|deco|^zn-|^cr\d{4}|redmi ax|mi router|小米路由器|tp-?link|tplink|tenda|h3c|mercury|水星)/i.test(h)) return 'router';
  if (/(tv\b|mibox|mi box|chromecast|shield|apple tv|appletv|stb|magicbox|天猫魔盒|小米电视|redmi tv|coocaa|hisense|skyworth)/i.test(h)) return 'tv';
  if (/(desktop-|laptop|notebook|thinkpad|inspiron|latitude|optiplex|macbook|imac|legion|mechrevo|asus|msi|surface|omen|victus|pavilion|xps)/i.test(h)) return 'computer';
  if (/(iphone|ipad|ipod|android|honor|huawei|redmi|xiaomi|oppo|vivo|oneplus|realme|pixel|galaxy|sm-|fin-|pkg-|pja|pgt|pgam|pgem|cph\d|meizu|nubia|iqoo|poco)/i.test(h)) return 'phone';
  if (/(camera|ipc|ezviz|imou|dahua|hikvision|printer|epson|canon|laserjet|robot|roborock|dreame|vacuum|purifier|midea|gree|haier|yeelight|sonoff|tuya|shelly|esp_|lumi)/i.test(h)) return 'iot';
  return null;
}
function applyRouterInfo(sync, now) {
  const prev = state.meta.router || {};
  state.meta.router = {
    ok: !!(sync && sync.ok),
    host: (sync && sync.host) || routerCfg.main.host,
    role: (sync && sync.role) || prev.role || null,
    model: prev.model || 'H2-3',
    at: now,
    error: (sync && sync.error) || null,
  };
  if (!sync || !sync.ok) return;
  const f = sync.filter;
  if (f) {
    const blockedSet = new Set();
    if (f.mode === '0') for (const x of f.list || []) { const m = normMac(x.MACAddress); if (validUnicastMac(m)) blockedSet.add(m); }
    for (const d of Object.values(state.devices)) d.routerBlocked = !!(f.enable && f.mode === '0' && blockedSet.has(d.mac));
  }
  const DTYPE = { '1': 'computer', '2': 'router', '3': 'tv', '4': 'phone', '5': 'iot' };
  for (const row of sync.dhcp || []) {
    const mac = normMac(row.Table_landhcp_2_MAC_table);
    if (!validUnicastMac(mac)) continue;
    const ipRaw = String(row.Table_landhcp_1_IP_table || '');
    const ip = /^\d{1,3}(\.\d{1,3}){3}$/.test(ipRaw) ? ipRaw : '';
    let d = state.devices[mac];
    if (!d) {
      // 光猫 DHCP 租约里有、但当前 ARP 扫不到：建档为离线（最近连过，不告警）
      d = newDevice(mac, ip, now);
      d.online = false; d.onlineSince = null; d.lastSeen = 0; d.firstSeen = now; d.isNew = false;
      state.devices[mac] = d;
    }
    d.hostname = cleanHostname(row.Table_landhcp_6_name_table);
    const dt = DTYPE[String(row.Table_landhcp_3_DeviceType_table)];
    if (dt) d.routerType = dt;
    const rssi = String(row.Table_landhcp_7_rssi_table || '').trim();
    d.rssi = /^-?\d+dBm$/.test(rssi) ? rssi : null;
    const rate = String(row.Table_landhcp_8_negorate_table || '').trim();
    d.rate = /^\d+(\.\d+)?[MG]bps$/.test(rate) ? rate : null;
    if (!d.isGateway && !d.isSelf && (!d.type || d.type === 'other')) {
      const t = dt || guessTypeFromHostname(d.hostname);
      if (t) d.type = t;
    }
  }
}
// ---------- 副路由 ZN-AX1800 Pro（192.168.10.1，JSON-RPC /rpc） ----------
// 登录：POST /login.html，body 是固件特色的无 & 拼接 username=<u>password=<b64_md5>realpwd=<明文>，
// 成功返回 302 + Set-Cookie `ssid:=1=...`；之后 POST /rpc 带这个 Cookie。
const zteSess = { cookie: null };
function resetZteSession() { zteSess.cookie = null; }
let zteQueue = Promise.resolve();
function withZte(fn) { const p = zteQueue.then(fn, fn); zteQueue = p.catch(() => {}); return p; }
function zteReq(method, path, body, headers) {
  return new Promise((resolve) => {
    const cfg = routerCfg.zte;
    const h = Object.assign({ Host: cfg.host, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9', 'User-Agent': ROUTER_UA }, headers || {});
    if (body != null) h['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({ host: cfg.host, port: 80, method, path, headers: h }, (res) => {
      const cs = []; res.on('data', (d) => cs.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(cs).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, headers: {}, body: 'TIMEOUT' }); });
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: String((e && e.message) || e) }));
    req.setTimeout(9000);
    if (body != null) req.write(body);
    req.end();
  });
}
async function zteLogin() {
  const cfg = routerCfg.zte;
  if (!cfg.username || !cfg.password) { const e = new Error('还没填副路由账号密码'); e.code = 'NOCFG'; throw e; }
  const base = 'http://' + cfg.host;
  // 固件登录页就是这个格式（字段之间没有 &）：username=<u>password=<b64_md5>realpwd=<明文>
  const body = 'username=' + cfg.username + 'password=' + routerB64Md5(cfg.password) + 'realpwd=' + cfg.password;
  const r = await zteReq('POST', '/login.html', body, { 'Content-Type': 'text/html', Origin: base, Referer: base + '/web/login.html' });
  const sc = (r.headers['set-cookie'] || [])[0] || '';
  const cookie = sc.split(';')[0].trim();
  if (r.status >= 300 && r.status < 400 && cookie) { zteSess.cookie = cookie; return; }
  if (r.status === 0) { const e = new Error('连不上副路由后台（' + (r.body === 'TIMEOUT' ? '超时' : '网络错误') + '）'); e.code = 'NET'; throw e; }
  const e = new Error('副路由登录失败：账号或密码不对（HTTP ' + r.status + '，错 3 次会锁）'); e.code = 'AUTH'; throw e;
}
async function zteRpc(method, params, retry) {
  if (retry === undefined) retry = true;
  if (!zteSess.cookie) await zteLogin();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: Object.assign({ src_type: 1 }, params || {}) });
  const r = await zteReq('POST', '/rpc', body, { 'Content-Type': 'application/json', Cookie: zteSess.cookie });
  if ((r.status === 401 || r.status === 403 || (r.status >= 300 && r.status < 400)) && retry) { resetZteSession(); await zteLogin(); return zteRpc(method, params, false); }
  if (r.status !== 200) { const e = new Error('副路由接口 ' + method + ' 返回 HTTP ' + r.status); e.code = 'NET'; throw e; }
  let j;
  try { j = JSON.parse(r.body); } catch (e) { const err = new Error('副路由返回内容无法解析'); err.code = 'BAD'; throw err; }
  const res = j && j.result;
  if (!res) { const e = new Error('副路由返回缺少 result'); e.code = 'BAD'; throw e; }
  if (Number(res.err_code) !== 0) { const e = new Error('副路由返回错误码 ' + res.err_code); e.code = 'ZTE_ERR'; e.result = res; throw e; }
  return res;
}
async function zteSync() {
  const host = routerCfg.zte.host;
  if (!routerCfg.zte.username || !routerCfg.zte.password) return { ok: false, host, error: '未配置副路由账号' };
  try {
    const sta = await zteRpc('sta_info_show', { page: 1 });
    const filt = await zteRpc('mac_filter_show');
    return {
      ok: true, host, error: null,
      list: Array.isArray(sta.sta_info) ? sta.sta_info : [],
      filter: { accessType: Number(filt.access_type) || 0, list: Array.isArray(filt.access_list) ? filt.access_list : [] },
    };
  } catch (e) { return { ok: false, host, error: String((e && e.message) || e) }; }
}
const ZTE_BAND = { 1: '有线', 2: '2.4G', 3: '5G' };
function applyZteInfo(sync, now) {
  const prev = state.meta.zte || {};
  state.meta.zte = {
    ok: !!(sync && sync.ok),
    host: (sync && sync.host) || routerCfg.zte.host,
    model: 'ZN-AX1800 Pro',
    at: now,
    error: (sync && sync.error) || null,
    online: sync && sync.ok ? sync.list.length : (prev.online || 0),
  };
  if (!sync || !sync.ok) return;
  const blockedSet = new Set();
  if (sync.filter && sync.filter.accessType === 2) {
    for (const r of sync.filter.list) { const m = normMac(r.src_macaddr); if (validUnicastMac(m)) blockedSet.add(m); }
  }
  for (const d of Object.values(state.devices)) {
    d.zteBlocked = blockedSet.has(d.mac);
    d.zteBand = null; d.zteLimitUp = 0; d.zteLimitDown = 0; d.zteLinkTime = 0;
  }
  for (const s of sync.list) {
    const mac = normMac(s.mac);
    if (!validUnicastMac(mac)) continue;
    const d = state.devices[mac];
    if (!d) continue;
    d.zteBand = ZTE_BAND[Number(s.connect_type)] || null;
    d.zteLimitUp = Number(s.max_US_bandwidth) || 0;
    d.zteLimitDown = Number(s.max_DS_bandwidth) || 0;
    d.zteLinkTime = Number(s.link_time) || 0;
    if (!d.hostname && s.name) d.hostname = cleanHostname(s.name);
    if (!d.isGateway && !d.isSelf && (!d.type || d.type === 'other')) {
      const t = guessTypeFromHostname(d.hostname);
      if (t) d.type = t;
    }
  }
}
async function zteBlock(mac, block) {
  const f = await zteRpc('mac_filter_show');
  const accessType = Number(f.access_type) || 0;
  const list = Array.isArray(f.access_list) ? f.access_list : [];
  if (accessType === 1) throw new Error('副路由 MAC 过滤现在是白名单模式，工具不自动改；请先到副路由后台切回黑名单');
  const has = list.some((r) => normMac(r.src_macaddr) === mac);
  if (block) {
    if (!has) await zteRpc('mac_filter_setting', { access_type: 2, access_list: [{ order_num: 1, mac_filter_type: 0, src_macaddr: mac, dest_macaddr: '--', add_enable: 1, ruleMode: 0 }] });
  } else if (has) {
    await zteRpc('mac_filter_del', { src_macaddr: mac, dest_macaddr: '00:00:00:00:00:00' });
  }
}
// 拉黑/解封：同时写光猫 + 副路由两套黑名单（任一成功即算成功，失败原因带回）
async function blockDevice(mac, blocked) {
  const applied = []; const errors = [];
  if (routerCfg.main.username && routerCfg.main.password) {
    try { await withRouter(() => routerBlock(mac, blocked)); applied.push('光猫'); }
    catch (e) { errors.push('光猫：' + String((e && e.message) || e)); }
  }
  if (routerCfg.zte.username && routerCfg.zte.password) {
    try { await withZte(() => zteBlock(mac, blocked)); applied.push('副路由'); }
    catch (e) { errors.push('副路由：' + String((e && e.message) || e)); }
  }
  if (!applied.length) throw new Error(errors.join('；') || '两台网关都没配置账号');
  return { applied, errors };
}
async function zteLimit(mac, up, down) {
  await zteRpc('lan_device_limit_set', { lan_limit_device_mac: mac, device_upspeed_limit: up, device_download_limit: down });
}

async function syncRouterAndApply(now) {
  const [rs, zs] = await Promise.all([
    withRouter(() => routerSync()).catch((e) => ({ ok: false, host: routerCfg.main.host, error: String((e && e.message) || e) })),
    withZte(() => zteSync()).catch((e) => ({ ok: false, host: routerCfg.zte.host, error: String((e && e.message) || e) })),
  ]);
  applyRouterInfo(rs, now);
  applyZteInfo(zs, now);
  for (const d of Object.values(state.devices)) d.blocked = !!(d.routerBlocked || d.zteBlocked);
}

// ---------- 状态 ----------
function defaultState() {
  return {
    devices: {},
    events: [],
    settings: { autoScan: true, intervalSec: 60 },
    meta: { lastScan: 0, scanMs: 0, subnet: null, gateway: null, selfIp: null, selfMac: null, iface: null, note: null, error: null, router: null, zte: null },
  };
}
let state = defaultState();
function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const base = defaultState();
    state = {
      ...base,
      ...raw,
      devices: raw.devices && typeof raw.devices === 'object' ? raw.devices : {},
      events: Array.isArray(raw.events) ? raw.events : [],
      settings: { ...base.settings, ...(raw.settings || {}) },
      meta: { ...base.meta, ...(raw.meta || {}) },
    };
  } catch (e) { /* 首次运行 */ }
}
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1)); } catch (e) { console.error('保存失败', e.message); }
  }, 120);
}

// ---------- 工具 ----------
function ipToInt(ip) { return ip.split('.').reduce((a, b) => ((a << 8) + Number(b)) >>> 0, 0); }
function intToIp(n) { return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.'); }
function normMac(s) { return String(s || '').trim().toUpperCase().replace(/-/g, ':'); }
function validUnicastMac(mac) {
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) return false;
  if (mac === '00:00:00:00:00:00' || mac === 'FF:FF:FF:FF:FF:FF') return false;
  return (parseInt(mac.slice(0, 2), 16) & 1) === 0; // 组播位为 0 才是单播设备
}
function vendorOf(mac) {
  const first = parseInt(mac.slice(0, 2), 16);
  if (first & 2) return { vendor: '随机 MAC（隐私地址）', random: true }; // 本地管理地址位
  const key = mac.replace(/:/g, '').slice(0, 6);
  return { vendor: oui.get(key) || '未知厂商', random: false };
}
const TYPE_RULES = [
  ['nas', /(synology|qnap|terramaster)/i],
  ['console', /(nintendo|sony interactive|valve)/i],
  ['router', /(china mobile|china telecom|china unicom|tp-link|tenda|netgear|d-link|ruijie|h3c|fiberhome|zyxel|mikrotik|ubiquiti|aruba|ruckus|mercury|nokia shanghai bell|sagemcom|technicolor|sercomm|zte corporation|huawei device)/i],
  ['tv', /(tcl|hisense|skyworth|changhong|konka|vizio|roku|sony|panasonic|sharp|xiaomi electronics|coocaa|harman)/i],
  ['phone', /(apple|xiaomi communications|xiaomi inc|huawei technologies|honor|oppo|vivo|oneplus|realme|meizu|motorola|samsung|nubia|nothing technology|wingtech|transsion|tecno|infinix|itel|google)/i],
  ['iot', /(espressif|tuya|itead|sonoff|ezviz|hikvision|dahua|imou|roborock|dreame|ecovacs|midea|gree|haier|broadlink|lumi|yeelight|raspberry pi|arduino|shelly|signify|philips lighting|aqara|orvibo|xiaomi electronics)/i],
  ['computer', /(intel|realtek|asustek|micro-star|gigabyte|dell|hewlett|hp inc|lenovo|acer|foxconn|hon hai|compal|quanta|wistron|inventec|pegatron|liteon|azurewave|chicony|clevo|tongfang|hasee|razer|alps|broadcom|murata|qualcomm|mediatek)/i],
];
function guessType(vendor, d) {
  if (d && d.isGateway) return 'router';
  const v = String(vendor || '');
  for (const [type, re] of TYPE_RULES) if (re.test(v)) return type;
  return 'other';
}
function newDevice(mac, ip, now) {
  const v = vendorOf(mac);
  const d = {
    mac, ip,
    vendor: v.vendor, isRandom: v.random, type: 'other',
    name: '', note: '',
    hostname: '', routerType: null, rssi: null, rate: null, blocked: false,
    trusted: false, ignored: false, isNew: false, isSelf: false, isGateway: false,
    online: true, ping: false, state: null,
    firstSeen: now, lastSeen: now, onlineSince: now,
  };
  d.type = guessType(d.vendor, d);
  return d;
}
function addEvent(type, d) {
  state.events.unshift({ t: Date.now(), type, mac: d.mac, name: d.name || '', vendor: d.vendor || '' });
  if (state.events.length > 100) state.events.length = 100;
}

// ---------- 网络识别 ----------
function getPrimaryIPv4() {
  return new Promise((resolve) => {
    let done = false;
    const socket = dgram.createSocket('udp4');
    const finish = (ip) => { if (done) return; done = true; try { socket.close(); } catch (e) {} resolve(ip || null); };
    socket.on('error', () => finish(null));
    try {
      socket.connect(53, '223.5.5.5', () => {
        try {
          const a = socket.address();
          finish(a && a.address && a.address !== '0.0.0.0' ? a.address : null);
        } catch (e) { finish(null); }
      });
    } catch (e) { finish(null); }
    setTimeout(() => finish(null), 600);
  });
}
const VIRTUAL_RE = /(vmware|virtualbox|vethernet|hyper-v|loopback|docker|wsl|tailscale|zerotier|tap|tun|bluetooth)/i;
async function detectNetwork() {
  if (FORCE_SUBNET && typeof FORCE_SUBNET === 'string' && FORCE_SUBNET.includes('/')) {
    const [baseIp, lenStr] = FORCE_SUBNET.split('/');
    const prefix = Number(lenStr);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(baseIp) && prefix >= 16 && prefix <= 32) {
      const own = await getPrimaryIPv4();
      const sub = subnetInfo(ipToInt(baseIp), prefix);
      const selfIp = own && (ipToInt(own) & sub.mask) >>> 0 === sub.base ? own : null;
      let selfMac = null;
      for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === 'IPv4' && a.address === selfIp) selfMac = normMac(a.mac);
      return { ...sub, selfIp, selfMac, ifaceName: '手动指定' };
    }
  }
  let ip = await getPrimaryIPv4();
  const ifaces = os.networkInterfaces();
  let info = null;
  const find = (addr) => {
    for (const [name, list] of Object.entries(ifaces)) {
      for (const a of list || []) if (a.family === 'IPv4' && a.address === addr) return { name, ...a };
    }
    return null;
  };
  if (ip) info = find(ip);
  if (!info) {
    // 兜底：挑一个非虚拟网卡的 IPv4
    for (const [name, list] of Object.entries(ifaces)) {
      if (VIRTUAL_RE.test(name)) continue;
      for (const a of list || []) {
        if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) { info = { name, ...a }; break; }
      }
      if (info) break;
    }
  }
  if (!info) return null;
  const prefix = Number(String(info.cidr || '').split('/')[1]) || 24;
  const sub = subnetInfo(ipToInt(info.address), prefix);
  const selfMac = validUnicastMac(normMac(info.mac)) ? normMac(info.mac) : null;
  return { ...sub, selfIp: info.address, selfMac, ifaceName: info.name };
}
function subnetInfo(ipInt, prefix) {
  let eff = prefix;
  let note = null;
  if (prefix < 24) { eff = 24; note = '本机网段大于 /24，只扫描本机所在的 /24'; }
  const mask = eff >= 32 ? 0xffffffff : (~0 << (32 - eff)) >>> 0;
  const base = (ipInt & mask) >>> 0;
  const bcast = (base | (~mask >>> 0)) >>> 0;
  const hosts = [];
  if (eff <= 30) for (let n = base + 1; n < bcast; n++) hosts.push(intToIp(n));
  else hosts.push(intToIp(ipInt));
  return { base, mask, prefix: eff, cidr: intToIp(base) + '/' + eff, hosts, note };
}

// ---------- 扫描 ----------
function pingHost(ip) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    let p;
    try {
      p = spawn('ping', ['-n', '1', '-w', '250', '-4', ip], { windowsHide: true });
    } catch (e) { return finish(false); }
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString('latin1'); });
    const timer = setTimeout(() => { try { p.kill(); } catch (e) {} finish(/TTL=\d+/i.test(out)); }, 900);
    p.on('close', () => { clearTimeout(timer); finish(/TTL=\d+/i.test(out)); });
    p.on('error', () => { clearTimeout(timer); finish(false); });
  });
}

const PS_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
  "$gw=(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' | Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | Select-Object -First 1).NextHop",
  '$cs=Get-CimInstance Win32_ComputerSystem',
  '$n=@(Get-NetNeighbor -AddressFamily IPv4 | Select-Object IPAddress,LinkLayerAddress,State)',
  '$o=@{gw=$gw; mfr=$cs.Manufacturer; model=$cs.Model; neighbors=$n}',
  'ConvertTo-Json -InputObject $o -Compress -Depth 4',
].join('; ');

function getNeighborsPS() {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_SCRIPT],
      { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
          const j = JSON.parse(text);
          const rows = j.neighbors ? (Array.isArray(j.neighbors) ? j.neighbors : [j.neighbors]) : [];
          resolve({ gw: j.gw || null, mfr: j.mfr || '', model: j.model || '', rows });
        } catch (e) { resolve(null); }
      });
  });
}
function getNeighborsArp() {
  return new Promise((resolve) => {
    execFile('arp', ['-a'], { windowsHide: true, timeout: 8000, encoding: 'latin1' }, (err, stdout) => {
      if (err) return resolve(null);
      const rows = [];
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const m = line.match(/^\s*(\d+\.\d+\.\d+\.\d+)\s+([0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5})\s/);
        if (m) rows.push({ IPAddress: m[1], LinkLayerAddress: m[2].toUpperCase().replace(/-/g, ':'), State: null });
      }
      resolve({ gw: null, mfr: '', model: '', rows });
    });
  });
}

let scanPromise = null;
let scanning = false;
function runScan() {
  if (!scanPromise) {
    scanning = true;
    scanPromise = doScan()
      .catch((e) => { state.meta.error = String((e && e.message) || e); })
      .finally(() => { scanning = false; scanPromise = null; saveState(); });
  }
  return scanPromise;
}

async function doScan() {
  const t0 = Date.now();
  const net = await detectNetwork();
  if (!net) throw new Error('没有找到可用的局域网接口');
  const targetSet = new Set(net.hosts);

  // 1) ping 扫一遍同网段：既发现设备，也促使 Windows 刷新 ARP 邻居表
  const pingOk = new Set();
  let idx = 0;
  const workers = Math.min(48, net.hosts.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (idx < net.hosts.length) {
      const ip = net.hosts[idx++];
      if (ip === net.selfIp) continue;
      if (await pingHost(ip)) pingOk.add(ip);
    }
  }));

  // 2) 读取邻居表（获取 MAC + 状态）与网关 / 本机厂商
  let nb = await getNeighborsPS();
  if (!nb || !nb.rows || !nb.rows.length) nb = await getNeighborsArp();
  const gw = (nb && nb.gw) || intToIp(net.base + 1);

  // 3) 汇总本次发现的设备（只认单播 MAC；Neighbor 状态: 5=Reachable）
  const found = new Map();
  if (nb && nb.rows) {
    for (const r of nb.rows) {
      if (!r || !r.IPAddress) continue;
      const ip = String(r.IPAddress);
      if (!targetSet.has(ip) || ip === net.selfIp) continue;
      const mac = normMac(r.LinkLayerAddress);
      if (!validUnicastMac(mac)) continue;
      const st = r.State === null || r.State === undefined ? null : Number(r.State);
      if (st === 0 || st === 1 || st === 6) continue; // Unreachable / Incomplete / Permanent(静态)
      const ping = pingOk.has(ip);
      // 状态含义: 2=Probe 4=Stale 5=Reachable 0=Unreachable 1=Incomplete 6=Permanent
      // 刚 ping 扫过一遍后，2/4/5 且带着有效 MAC，说明二层 ARP 仍然解析得到它
      // （手机息屏/禁 ping 时就是这种状态：ping 不通但确实连着 Wi-Fi）
      const online = ping || st === 5 || st === 4 || st === 2;
      found.set(mac, { ip, online, ping, state: st });
    }
  }

  const now = Date.now();
  const seen = new Set();

  // 4) 本机
  if (net.selfMac && validUnicastMac(net.selfMac)) {
    let d = state.devices[net.selfMac];
    const mfr = String((nb && nb.mfr) || '').trim();
    if (!d) {
      d = newDevice(net.selfMac, net.selfIp, now);
      d.isSelf = true; d.trusted = true; d.type = 'computer'; d.name = '我的电脑';
      d.vendor = mfr || '本机网卡';
      state.devices[net.selfMac] = d;
    }
    d.ip = net.selfIp; d.online = true; d.ping = true; d.state = 5;
    d.isSelf = true; d.trusted = true; d.isNew = false; d.lastSeen = now;
    if (!d.onlineSince) d.onlineSince = now;
    if (!d.name) d.name = '我的电脑';
    if (!d.type || d.type === 'other') d.type = 'computer';
    if (mfr && (!d.vendor || d.vendor === '本机网卡' || d.vendor === '未知厂商')) d.vendor = mfr;
    seen.add(net.selfMac);
  }

  // 5) 合并发现结果
  for (const [mac, info] of found) {
    if (mac === net.selfMac) continue;
    let d = state.devices[mac];
    const isNew = !d;
    if (isNew) {
      d = newDevice(mac, info.ip, now);
      state.devices[mac] = d;
    }
    const wasOnline = isNew ? false : !!d.online;
    d.ip = info.ip;
    d.online = info.online;
    d.ping = info.ping;
    d.state = info.state;

    if (isNew) {
      if (info.ip === gw) {
        d.isGateway = true; d.type = 'router'; d.trusted = true; d.isNew = false;
        if (!d.name) d.name = '路由器';
      } else if (info.online) {
        // 只有真的在线才提醒"新设备接入"；ARP 表里的离场残留只建档不告警
        d.isNew = true;
        addEvent('new', d);
      }
    }
    if (info.ip === gw) {
      d.isGateway = true; d.type = 'router'; d.trusted = true; d.isNew = false;
      if (!d.name) d.name = '路由器';
    }
    if (info.online) {
      d.lastSeen = now;
      if (!wasOnline || !d.onlineSince) {
        d.onlineSince = now;
        if (!isNew && now - d.firstSeen > 60000) addEvent('online', d);
      }
    } else {
      d.onlineSince = null;
      if (wasOnline) addEvent('offline', d);
    }
    if (!d.vendor || d.vendor === '未知厂商') {
      const v = vendorOf(mac);
      d.vendor = v.vendor; d.isRandom = v.random;
      if (!d.type || d.type === 'other') d.type = guessType(d.vendor, d);
    }
    seen.add(mac);
  }

  // 6) 本次没见到的 → 离线
  for (const d of Object.values(state.devices)) {
    if (seen.has(d.mac)) continue;
    if (d.online) {
      d.online = false; d.onlineSince = null;
      addEvent('offline', d);
    }
  }

  state.meta = {
    lastScan: now,
    scanMs: Date.now() - t0,
    subnet: net.cidr,
    gateway: gw,
    selfIp: net.selfIp,
    selfMac: net.selfMac,
    iface: net.ifaceName,
    note: net.note || null,
    error: null,
    hostsScanned: net.hosts.length,
    fallback: !(nb && nb.rows && nb.rows.length && nb.gw !== null) ? true : false,
    router: state.meta.router || null,
    zte: state.meta.zte || null,
  };
  saveState();

  // 7) 光猫联动：主机名/型号、信号强度、拉黑名单（失败不影响局域网扫描结果）
  await syncRouterAndApply(now);
  saveState();
}

// ---------- HTTP ----------
function sendJson(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}
function readJson(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1000000) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function publicState() {
  return {
    devices: Object.values(state.devices).map((d) => ({ ...d })),
    meta: state.meta,
    events: state.events.slice(0, 14),
    settings: state.settings,
    router: { host: routerCfg.main.host, username: routerCfg.main.username, hasPassword: !!routerCfg.main.password },
    zteCfg: { host: routerCfg.zte.host, username: routerCfg.zte.username, hasPassword: !!routerCfg.zte.password },
    scanning,
    ouiReady,
    now: Date.now(),
  };
}
const VALID_TYPES = ['phone', 'computer', 'tv', 'iot', 'router', 'console', 'nas', 'other'];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    if (p === '/api/state' && req.method === 'GET') return sendJson(res, 200, publicState());
    if (p === '/api/scan' && req.method === 'POST') {
      await runScan();
      return sendJson(res, 200, publicState());
    }
    if (p === '/api/settings' && req.method === 'PATCH') {
      const body = await readJson(req);
      if (typeof body.autoScan === 'boolean') state.settings.autoScan = body.autoScan;
      if (Number.isFinite(body.intervalSec)) state.settings.intervalSec = Math.min(3600, Math.max(15, Math.round(body.intervalSec)));
      saveState();
      return sendJson(res, 200, publicState());
    }
    if (p === '/api/router' && req.method === 'PATCH') {
      // 更新任意一台网关的地址/账号/密码：body = { main?: {host,username,password?}, zte?: {host,username,password?} }
      // 兼容旧格式：顶层 host/username/password 视为光猫
      const body = await readJson(req);
      if (!body.main && !body.zte && (body.host || body.username || body.password)) body.main = body;
      for (const key of ['main', 'zte']) {
        const b = body[key];
        if (!b || typeof b !== 'object') continue;
        const cfg = routerCfg[key];
        if (typeof b.host === 'string' && b.host.trim()) cfg.host = normHost(b.host, cfg.host);
        if (typeof b.username === 'string') cfg.username = b.username.trim().slice(0, 40);
        if (typeof b.password === 'string' && b.password.length) cfg.password = b.password.slice(0, 64);
      }
      saveRouterCfg();
      resetRouterSession();
      resetZteSession();
      await syncRouterAndApply(Date.now());
      saveState();
      return sendJson(res, 200, publicState());
    }
    if (p.startsWith('/api/devices/')) {
      const rest = p.slice('/api/devices/'.length);
      const isBlock = rest.endsWith('/block');
      const isLimit = rest.endsWith('/limit');
      const mac = normMac(decodeURIComponent(isBlock || isLimit ? rest.slice(0, -6) : rest));
      const d = state.devices[mac];
      if (!d) return sendJson(res, 404, { error: '设备不存在' });
      if (isBlock && req.method === 'POST') {
        const body = await readJson(req);
        const blocked = !!body.blocked;
        if (d.isSelf) return sendJson(res, 400, { error: '不能拉黑本机（会把自己踢下 WiFi，还得用别的设备解封）' });
        if (d.isGateway) return sendJson(res, 400, { error: '不能拉黑光猫/路由器本身' });
        let r;
        try { r = await blockDevice(mac, blocked); }
        catch (e) { return sendJson(res, 502, { error: String((e && e.message) || e) }); }
        if (blocked) {
          d.isNew = false;
          if (r.applied.includes('光猫')) d.routerBlocked = true;
          if (r.applied.includes('副路由')) d.zteBlocked = true;
        } else {
          if (r.applied.includes('光猫')) d.routerBlocked = false;
          if (r.applied.includes('副路由')) d.zteBlocked = false;
        }
        d.blocked = !!(d.routerBlocked || d.zteBlocked);
        for (const k of ['router', 'zte']) if (state.meta[k]) state.meta[k] = Object.assign({}, state.meta[k], { ok: true, at: Date.now(), error: null });
        saveState();
        const data = publicState();
        data.notice = (blocked ? '已通过「' + r.applied.join(' + ') + '」拉黑并踢下线' : '已通过「' + r.applied.join(' + ') + '」解封') + (r.errors.length ? '（部分失败：' + r.errors.join('；') + '）' : '');
        return sendJson(res, 200, data);
      }
      if (isLimit && req.method === 'POST') {
        const body = await readJson(req);
        const up = Math.round(Number(body.upKbps) || 0), down = Math.round(Number(body.downKbps) || 0);
        const okVal = (v) => v === 0 || (v >= 100 && v <= 1000000);
        if (!okVal(up) || !okVal(down)) return sendJson(res, 400, { error: '限速值只能是 0（不限）或 100–1000000 kbps' });
        if (d.isGateway) return sendJson(res, 400, { error: '不能给光猫本身限速' });
        if (!routerCfg.zte.username || !routerCfg.zte.password) return sendJson(res, 400, { error: '限速走副路由 ZN-AX1800 Pro，先在下面填副路由账号密码' });
        try {
          await withZte(() => zteLimit(mac, up, down));
        } catch (e) {
          return sendJson(res, 502, { error: String((e && e.message) || e) });
        }
        d.zteLimitUp = up; d.zteLimitDown = down;
        saveState();
        const data = publicState();
        data.notice = (up || down) ? '已限速：上行 ' + (up ? (up / 1000) + ' Mbps' : '不限') + ' / 下行 ' + (down ? (down / 1000) + ' Mbps' : '不限') : '已解除限速';
        return sendJson(res, 200, data);
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req);
        if (typeof body.name === 'string') d.name = body.name.trim().slice(0, 40);
        if (typeof body.note === 'string') d.note = body.note.trim().slice(0, 200);
        if (typeof body.trusted === 'boolean') {
          d.trusted = body.trusted;
          if (body.trusted) d.isNew = false;
          if (!body.trusted && d.isGateway) d.trusted = true; // 网关始终视为已信任
        }
        if (typeof body.ignored === 'boolean') { d.ignored = body.ignored; if (body.ignored) d.isNew = false; }
        if (typeof body.isNew === 'boolean') d.isNew = body.isNew;
        if (typeof body.type === 'string' && VALID_TYPES.includes(body.type)) d.type = body.type;
        saveState();
        return sendJson(res, 200, { device: d });
      }
      if (req.method === 'DELETE') {
        if (d.isSelf) return sendJson(res, 400, { error: '本机不能删除' });
        delete state.devices[mac];
        saveState();
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 405, { error: '不支持的方法' });
    }
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: '接口不存在' });

    // 静态文件（单文件 exe 从内嵌资源取）
    let rel = p === '/' ? '/index.html' : p;
    try { rel = decodeURIComponent(rel); } catch (e) {}
    if (IS_SEA) {
      const key = rel.replace(/^\/+/, '');
      if (!SEA_ASSETS[key]) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
      try {
        const buf = Buffer.from(sea.getAsset(key));
        res.writeHead(200, { 'Content-Type': MIME[path.extname(key).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        return res.end(buf);
      } catch (e) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    }
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('forbidden'); }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(buf);
    });
  } catch (e) {
    sendJson(res, 500, { error: String((e && e.message) || e) });
  }
});

// 自动扫描：每 5 秒检查一次是否到点
setInterval(() => {
  if (!state.settings.autoScan || scanPromise) return;
  const gap = (Number(state.settings.intervalSec) || 60) * 1000;
  if (Date.now() - (state.meta.lastScan || 0) >= gap - 500) runScan().catch(() => {});
}, 5000);

// 启动
(async () => {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  loadState();
  loadRouterCfg();
  const ouiPromise = loadOui();
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      const url = `http://${HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST}:${PORT}`;
      console.error(`端口 ${PORT} 已被占用（可能已经开着一个）：${url}`);
      if (AUTO_OPEN) {
        try { spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (err) {}
        setTimeout(() => process.exit(1), 900);
      } else {
        console.error(`换一个端口：--port=${PORT + 1}`);
        process.exit(1);
      }
    }
    throw e;
  });
  server.listen(PORT, HOST, async () => {
    const url = `http://${HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST}:${PORT}`;
    console.log(`[wifi-home] v${VERSION} 已启动: ${url}`);
    if (IS_SEA) console.log('[wifi-home] 保持这个窗口开着；关掉窗口 = 停止服务');
    if (HOST !== '127.0.0.1' && HOST !== 'localhost') console.log(`[wifi-home] 注意: 正在监听 ${HOST}，局域网内其他设备也能打开并修改，请只在可信网络使用`);
    await Promise.race([ouiPromise, new Promise((r) => setTimeout(r, 6000))]);
    runScan().catch((e) => console.error('首次扫描失败', e));
    if (AUTO_OPEN) {
      try { spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) {}
    }
  });
})();
