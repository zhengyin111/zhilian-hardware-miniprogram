// cloudfunctions/erpApi/index.js
// 直连管家婆云辉煌 ERP：登录建会话 → 查商品/客户拿内部 ID → 直接开销售订单。
//
// ⚠️ 这是逆向私有接口（ERP 没有官方开放 API），所有调用都做了防御：
//   1. 全程 try/catch，任何一步失败都返回可读原因，绝不抛裸错误；
//   2. 开单前先走 CheckVchDataNew 校验，通过才调 SaveBillData；
//   3. 会话 20 分钟复用一次，避免频繁登录触发风控。
//
// 已实测打通的链路（2026-10-09）：
//   登录 https://erplogin.hhyunerp.com/Account/UserLogin (POST form) → RedirecteUrl
//   GET  {base}/yunerp362557/Tc/TcBasePage                 → 页面实例 pageRandomGuid（必需，否则报"页面缓存已失效"）
//   POST {base}/yunerp362557/api/services/vanGo/application/page/pageCommon/GetPagerData
//        basetype=p(商品)/b(客户) + queryAction=QueryParams + **Qtype/treeorlist=List**（关键，否则返回全量不过滤）
//   POST .../areas/scheme/bill/passVchBill/SaveBillData      → 保存单据
const cloud = require('wx-server-sdk');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const querystring = require('querystring');
const { URL } = require('url');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const DYNP = require('./_dynProducts'); // v1.8.135：每日铜/铅价自动更新 + 网线/电池商品价格同步

const CONFIG_ID = 'erpApi';
const LOGIN_URL = 'https://erplogin.hhyunerp.com/Account/UserLogin';
const VCHTYPE_ORDER = '8'; // 销售订单

// 会话缓存：云函数容器复用时省掉重复登录
// v1.5.99 多账号：每个 ERP 账号（cfg.user）独立持有会话 Cookie / 登录锁 / 页面实例 guid，
// 互不串场 —— 员工各自用各自账号登录，A 账号被风控锁定不影响 B 账号。
// SESSION / LOGIN_LOCK / PAGE_GUID 保留为「当前请求槽」，ensureSession 按 cfg.user 切换指针。
let SESSIONS = {};     // user -> {cookie, base, at, user}
let LOGIN_LOCKS = {};  // user -> {until, msg}
let PAGE_GUIDS = {};   // user -> {guid, cookie, at}
let SESSION = { cookie: '', base: '', at: 0, user: '' };
function erpSKey(cfg) { return String((cfg && cfg.user) || ''); }
function erpLock(cfg) { return LOGIN_LOCKS[erpSKey(cfg)] || { until: 0, msg: '' }; }
// 页面实例 guid 的短期缓存：见 newPageGuid 的注释（减少每页 1 次出网）
let PAGE_GUID = { guid: '', cookie: '', at: 0 };   // 当前请求槽的页面实例 guid（ensureSession 切换）
const SESSION_TTL = 20 * 60 * 1000;
// 登录熔断：一旦触发管家婆的账号风控，短时间内一律不再尝试，
// 否则每次点击都会把锁定期往后推 15 分钟，永远解不开。
let LOGIN_LOCK = { until: 0, msg: '' };   // 当前请求槽的锁（ensureSession 切换）

function pad2(n) { return String(n).padStart(2, '0'); }
function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
// 整单折扣归一化：比率口径，0.95 = 95折。
//⚠️ 必须与 updateOrderItems / 前端完全同口径，且同样防手滑：
//   留空/0/非法 → 1（不打折）；填 95（百分数）→ 0.95；
//   填 1.5 这类 1~10 的小数视为笔误 → 1（不打折），
//   绝不能当 1.5% 算（那是98.5 折、几乎白送，一个笔误就是巨额差错）。
function normDiscount(v) {
  let d = Number(v);
  if (!isFinite(d) || d <= 0) return 1;
  if (d > 1) {
    if (d >= 10 && d <= 100) d = d / 100;
    else return 1;
  }
  if (d <= 0 || d >= 1) return 1;
  return Math.round(d * 10000) / 10000;
}
function today() {
  const d = new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function sha1(s) { return crypto.createHash('sha1').update(s || '', 'utf8').digest('hex'); }
function newGuid() {
  const h = crypto.randomBytes(16).toString('hex');
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
}

/* ---------------- HTTP ---------------- */

function request(urlStr, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { reject(new Error('URL 非法：' + urlStr)); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/154.0.0.0 Safari/537.36',
      'Accept': 'application/json, text/javascript, */*; q=0.01'
    }, o.headers || {});
    const body = o.body;
    if (body != null) {
      headers['Content-Type'] = o.contentType || 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''), method: o.method || (body != null ? 'POST' : 'GET'),
      headers, timeout: o.timeout || 12000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('timeout', () => {
      const e = new Error('连接超时（' + (o.timeout || 12000) / 1000 + '秒无响应）');
      e.code = 'ETIMEDOUT';
      req.destroy(e);
    });
    req.on('error', (e) => reject(e));
    if (body != null) req.write(body);
    req.end();
  });
}

// 把底层网络错误翻译成人话，并保留 errno 便于定位（云函数出网被拦 / DNS 不通 / 端口不通）
function netErr(e, where) {
  const code = (e && (e.code || e.errno)) || '';
  const hint = {
    ENOTFOUND: '域名解析失败（云函数 DNS 不通）',
    EAI_AGAIN: '域名解析临时失败（DNS 超时）',
    ECONNREFUSED: '对方拒绝连接（端口不通，可能被防火墙拦）',
    ETIMEDOUT: '连接超时（出网被限制或对方不响应）',
    ECONNRESET: '连接被重置（对方断开）',
    EHOSTUNREACH: '主机不可达',
    ENETUNREACH: '网络不可达（云函数出网受限）',
    CERT_HAS_EXPIRED: '对方证书已过期'
  }[code] || '';
  return '【' + where + '】失败：' + ((e && e.message) || String(e)) +
    (code ? '\n错误码 ' + code : '') + (hint ? '\n含义：' + hint : '');
}

// Cookie 罐：管家婆的会话 Cookie（尤其 .AspNet.ApplicationCookie）分散在重定向链的多次响应里，
// 必须按 name 累积覆盖，不能把每次响应的 Set-Cookie 简单拼接（会出现重复 name 且丢掉更新值）。
function collectCookie(jar, res) {
  const set = (res && res.headers && res.headers['set-cookie']) || [];
  for (let i = 0; i < set.length; i++) {
    const kv = String(set[i]).split(';')[0];
    const p = kv.indexOf('=');
    if (p > 0) jar[kv.slice(0, p).trim()] = kv.slice(p + 1).trim();
  }
  return jar;
}

function jarStr(jar) {
  return Object.keys(jar).map((k) => k + '=' + jar[k]).join('; ');
}

function parseJson(t) {
  try { return JSON.parse(t); } catch (e) { return null; }
}

// 把 ERP 响应安全转成字符串（用于把「原始响应」写进 erpError / 云端日志）。
// 🚨 排查铁律：ERP 各接口的响应形状并不统一（业务拒绝 / {d:{...}} / 500 HTML / 空体），
//    只取 Error.Message 会在另外几种形状下变成「什么都没看到」——必须把原始报文带出来。
function safeJson(o) {
  if (o == null) return '';
  try {
    const s = JSON.stringify(o);
    return s === '{}' ? '' : s;
  } catch (e) { return String(o); }
}

/* ---------------- 登录 / 会话 ---------------- */

// force=true 时忽略缓存强制重登（用于会话失效后自动恢复）
async function ensureSession(cfg, log, force) {
  const skey = erpSKey(cfg);
  if (SESSION.user !== skey) {
    // 切账号：把当前槽指到该账号自己的会话 / 锁 / 页面实例
    SESSION = SESSIONS[skey] || { cookie: '', base: '', at: 0, user: skey };
    SESSION.user = skey;
    LOGIN_LOCK = LOGIN_LOCKS[skey] || { until: 0, msg: '' };
    PAGE_GUID = PAGE_GUIDS[skey] || { guid: '', cookie: '', at: 0 };
  }
  if (!force && SESSION.cookie && SESSION.base && Date.now() - SESSION.at < SESSION_TTL) {
    return SESSION;
  }
  if (erpLock(cfg).until > Date.now()) {
    const wait = Math.ceil((erpLock(cfg).until - Date.now()) / 1000);
    const e = new Error('管家婆已锁定该账号，本次不再重试（避免延长锁定）。\n' +
      '剩余等待 ' + Math.floor(wait / 60) + ' 分 ' + (wait % 60) + ' 秒。\n' + erpLock(cfg).msg);
    e.locked = true;
    throw e;
  }
  const pwd = /^[0-9a-fA-F]{40}$/.test(cfg.password || '') ? cfg.password : sha1(cfg.password || '');
  const form = querystring.stringify({
    CompanyName: cfg.company || '',
    EFullname: cfg.user || '',
    Password: pwd,
    DbName: cfg.dbName || '',
    LoginDate: today()
  });
  if (log) log.push('登录中…');
  const r1 = await request(LOGIN_URL, { body: form, contentType: 'application/x-www-form-urlencoded' });
  if (r1.status !== 200) throw new Error('登录接口 HTTP ' + r1.status);
  let info = parseJson(r1.body);
  if (!info && r1.body.charAt(0) === '"') info = parseJson(r1.body.slice(1, -1).replace(/\\"/g, '"'));
  if (!info) throw new Error('登录失败：' + (r1.body || '').slice(0, 120));

  // 管家婆用 ResultCode 表达业务错误，这里逐个翻译，并区分「账号被锁」——
  // 锁定是风控，此时继续重试只会把锁定时间越延越长，必须立刻停下并告知。
  const code = info.ResultCode;
  if (code !== undefined && code !== null && String(code) !== '0') {
    const text = loginErrText(code, info.ResultMsg);
    if (String(code) === '-11003') {
      // 命中风控：本容器内直接熔断 20 分钟，别再往锁定里加码
      LOGIN_LOCK = { until: Date.now() + 20 * 60 * 1000, msg: text };
      LOGIN_LOCKS[skey] = LOGIN_LOCK;   // 锁按账号记，A 账号被锁不影响 B 账号（v1.5.99）
    }
    const e = new Error(text);
    e.resultCode = String(code);
    e.locked = (String(code) === '-11003');
    throw e;
  }
  if (!info.RedirecteUrl) {
    throw new Error('登录失败：' + (info.ResultMsg || (r1.body || '').slice(0, 120)));
  }
  const red = info.RedirecteUrl;
  const u = new URL(red);
  const base = u.protocol + '//' + u.host;
  if (log) log.push('已拿到票据');

  // ⚠️ 关键：RedirecteUrl 会 302 跳到 ERP 主页面，登录 Cookie 是在「跳转过程中」种下的。
  // 只请求一次拿到的是 302 空响应，服务端会话没激活 → 后续 TcBasePage 直接 500。
  // 所以必须像浏览器一样跟随重定向（最多 6 跳），并用 Cookie 罐累积整条链的 Cookie。
  const jar = Object.create(null);
  collectCookie(jar, r1);
  let url = red;
  let hops = 0;
  let finalRes = null;
  while (hops++ < 6) {
    const r = await request(url, { method: 'GET', headers: { Cookie: jarStr(jar) } });
    collectCookie(jar, r);
    finalRes = r;
    const loc = r.headers && r.headers.location;
    if (r.status >= 300 && r.status < 400 && loc) {
      try { url = new URL(loc, url).toString(); } catch (e) { break; }
      continue;
    }
    break;
  }
  const cookie = jarStr(jar);
  if (!cookie) throw new Error('未拿到会话 Cookie');
  SESSION = { cookie, base, at: Date.now(), user: skey };
  SESSIONS[skey] = SESSION;   // 各账号会话独立缓存（v1.5.99）
  // 换了会话就必须作废旧的页面实例 guid：它是绑定在旧 Cookie 上的，
  // 拿旧 guid 配新 Cookie 请求会得到「页面缓存已失效」。
  PAGE_GUID = { guid: '', cookie: '', at: 0 };
  if (log) {
    log.push('会话已建立（跟随跳转 ' + hops + ' 跳，Cookie ' + Object.keys(jar).length + ' 项）');
  }
  return SESSION;
}

// 管家婆登录错误码翻译（实测 -11003 = 用户已锁定）
function loginErrText(code, msg) {
  const table = {
    '-11003': '账号已被锁定（管家婆风控：短时间多次密码错误）。请不要再点测试，等锁定倒计时结束后再试。',
    '-11001': '公司名称填错了',
    '-11002': '用户名填错了',
    '-11004': '密码不正确',
    '-11005': '账套填错了。可点「自动获取账套编号」让程序去管家婆查真实值',
    '-11006': '该账套已停用或已过期'
  };
  const base = table[String(code)] || ('登录被拒绝：' + (msg || ('代码 ' + code)));
  return base + '\n（错误码 ' + code + '）';
}

// 账套列表：登录页那个下拉框的数据源。
// ⚠️ 关键：下拉框「显示」的是 DbFullName（通常就是公司名，如「河南山竹电子科技有限公司」），
//    但真正要提交的 DbName 是另一串编号（如 ZTYUN420243）。照界面抄极易抄错，故提供自动获取。
// 注意：该接口要带正确密码，属于一次正常登录尝试，不会触发风控计数。
async function fetchAccounts(cfg) {
  const pwd = /^[0-9a-fA-F]{40}$/.test(cfg.password || '') ? cfg.password : sha1(cfg.password || '');
  const r = await request('https://erplogin.hhyunerp.com/Account/GetZtList', {
    body: querystring.stringify({
      companyName: cfg.company || '', userName: cfg.user || '', inputPassword: pwd
    }),
    contentType: 'application/x-www-form-urlencoded',
    headers: { 'X-Requested-With': 'XMLHttpRequest' }
  });
  let list = parseJson(r.body);
  if (!list && r.body.charAt(0) === '"') list = parseJson(r.body.slice(1, -1).replace(/\\"/g, '"'));
  if (!Array.isArray(list)) return [];
  return list.map((z) => ({ dbName: z.DbName || '', dbFullName: z.DbFullName || '' }));
}

async function apiPost(path, payload, cookie, timeout) {
  const base = SESSION.base;
  const url = base + '/yunerp362557/api/services/' + path;
  const r = await request(url, {
    body: JSON.stringify(payload),
    headers: { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', Referer: base + '/yunerp362557/' },
    // 诊断类调用传更短超时（不传 = 12 秒原行为，生产链路一律不受影响）：
    // 云函数单步只有 3 秒，请求挂住会让整步被杀、连失败日志都留不下。
    // 宁可 2.2 秒掐断记一条失败日志，也别整步消失。
    timeout: timeout || 12000
  });
  const j = parseJson(r.body);
  // 🚨 不能写 `if (!j)`：删单接口 DeleteDlyOrderForm 成功时返回**裸 0**，
  //    门禁接口（GetAuditState/CanChangeOrder/CanModiOrderBill）也回裸数值 ——
  //    `!0` 为真会把「成功/正常状态」当成「非 JSON」抛异常，
  //    表现就是撤销开单永远报「删除被拒」。只把真正的解析失败（null）当错误。
  if (j === null || j === undefined) throw new Error('接口返回非 JSON（HTTP ' + r.status + '）：' + r.body.slice(0, 100));
  if (j.UnAuthorizedRequest) throw new Error('登录态失效，请重新保存 ERP 账号');
  // 把 HTTP 状态带出去：InternalServerError 这类错误光看 Message 分不清是 500 还是业务拒绝
  if (j && typeof j === 'object') j.__status = r.status;
  return j;
}

// 页面实例：GetPagerData 要求一个有效 pageRandomGuid，否则报「当前页面数据缓存已失效」
//
// 🚩 短期复用（GUID_TTL）：这个 guid 是「页面数据缓存」的身份，同一个容器短期内
//   反复取档案时不需要每次都重新申请。少了这次复用，**每取一页就是 3 次出网**
//   （TcBasePage + GetPagerData，登录被会话缓存挡掉），单步耗时逼近3 秒上限；
//   复用后降到 1 次出网，取全 20 页的任务才真正稳。
const GUID_TTL = 3 * 60 * 1000;
async function newPageGuid(cookie, force) {
  if (!force && PAGE_GUID.guid && PAGE_GUID.cookie === cookie && Date.now() - PAGE_GUID.at < GUID_TTL) {
    return PAGE_GUID.guid;
  }
  const r = await request(SESSION.base + '/yunerp362557/Tc/TcBasePage', {
    method: 'GET', headers: { Cookie: cookie }
  });
  const m = String(r.body).match(/pageRandomGuid["']?\s*[:=]\s*["']?([0-9a-fA-F]{32})/);
  if (!m) {
    // 别只抛一句：把 HTTP 状态和响应体带上，否则排障又要来回试
    const detail = (r.body || '').replace(/\s+/g, ' ').slice(0, 160);
    const e = new Error('未能创建 ERP 页面实例（TcBasePage HTTP ' + r.status + '）' +
      (detail ? '\nERP 返回：' + detail : '\n（响应体为空）'));
    e.httpStatus = r.status;
    throw e;
  }
  PAGE_GUID = { guid: m[1], cookie: cookie, at: Date.now() };
  return m[1];
}

// 通用档案查询：basetype = p(商品) / b(客户)
// opts: { skip, count, log }
//   skip/count 用于「不带 keyword 拉全量」时翻页（ERP 单页上限 50）。
// 云函数容器会被复用，缓存的 Cookie 过期后 TcBasePage 会失败；
// 这里允许「重登一次再试」，避免用户必须手动改配置才能恢复。
async function queryArchive(cfg, basetype, keyword, opts) {
  const o = opts || {};
  const SKIP = Number(o.skip) || 0;
  const COUNT = Math.min(Number(o.count) || 50, 200);
  let s = await ensureSession(cfg);
  let guid;
  try {
    guid = await newPageGuid(s.cookie);
  } catch (e) {
    if (e.httpStatus && e.httpStatus >= 400) {
      s = await ensureSession(cfg, null, true); // 强制重登一次
      guid = await newPageGuid(s.cookie, true);
    } else {
      throw e;
    }
  }
  const isGoods = basetype === 'p';
  const modeName = isGoods ? 'vchgridptype' : 'vchbtype';
  // 🚨 units 决定 ERP **到底回哪些列**。客户档案原来只问 [4,1,2,12,13,17] 这 6 个 unit，
  //    实测这 6 个里**不含经手人那一列** —— 于是 50 个已绑客户全被判「没设经手人」。
  //    那不是 ERP 没有，是我们没问。wide 模式把 1..17 全问一遍（ERP 会忽略无效 unit），
  //    只用于只读诊断：我们手里没有这份档案查询的原始返回（save.har 只录了单据保存），
  //    只能让 ERP 自己把列名摊出来，人一眼定位，而不是继续瞎猜字段名。
  // opts.units：调用方显式指定列集（诊断用）。传**空数组** = 不指定列集，
  //   让 ERP 按 modeName 自己的默认列集返回 —— 单位信息列表页默认看到的列
  //   （含「默认经手人」）很可能就是这么来的，值得一试。
  const units = Array.isArray(o.units)
    ? o.units.slice()
    : (o.wide && !isGoods
      ? [4, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]
      : (isGoods ? [4, 1, 12, 13, 14, 15, 9, 17, 2, 8] : [4, 1, 2, 12, 13, 17]));
  const sel = JSON.stringify({
    assistant7: '', assistant8: '',
    param: isGoods ? { vchtype: 8, sltypeid: '', ptypeid: '', kwtypeid: '', searchType: 0 } : {},
    modeName: modeName,
    units: units,
    ktypeId: isGoods ? (cfg.ktypeid || '00001') : '', btypeId: '', wtypeId: ''
  });
  const body = {
    pageId: { controllerName: 'tc', actionName: 'tcBasePage', pageRandomGuid: guid, pagerDataSource: 'GridDataSource' },
    gridDataSource: 'GridDataSource',
    first: SKIP,
    count: COUNT,
    pagerQuery: {
      queryAction: keyword ? 'QueryParams' : 'QueryNone',
      queryParams: Object.assign({
        filter: keyword || '',
        basetype: basetype,
        selectormode: sel,
        parid: '00000', replace: 0, nmode: '0', operatorid: '00001',
        modename: modeName, displaystop: 0, szbtypeid: '', btypeid: '', menid: '', mentype: '0',
        havqty: true, baseunit: '', usedtype: 0, ptypetype: 0, ptypeitem: 0, costmode: -1,
        ktypevalue: cfg.ktypeid || '00001', isweight: '0', pcustom2: 1,
        Qtype: 'List', treeorlist: 'List',   // 关键：不设 List 会忽略 filter 直接返回全量
        taskVchcode: 0, craftCode: '', HHMultiSelect: true, CanSeleParNode: false,
        szwtypeid: '', sltypeid: '', vchtype: 8, typename: isGoods ? '商品' : '往来单位',
        findtype: '', notzerov: false, notzeroc: false, isrepalce: false, hashinsert: true,
        ftreelistmode: 0, baseparid: '00000', searchstring: keyword || '',
        issearch: !!keyword, isfirst: !keyword, remember: true,
        // 主键列名跟着 basetype 走：职员(e) 的主键是 etype_etypeid ——
        // 原来一律给 btype_btypeid，等于向 ERP 要「往来单位」的主键来渲染职员表。
        __BaseInfoColumns: [isGoods ? 'ptype_ptypeid' : (basetype === 'e' ? 'etype_etypeid' : 'btype_btypeid')], ctrl: 'Grid'
      }, {}),
      queryFilter: { items: [], append: false },
      queryOrder: { orders: [] },
      querySummary: { dataSumList: [{ dataField: 'qty', summaryKind: 'sum' }] }
    },
    expandParams: { expressColumns: [] },
    gridId: 'tc$tcBasePage$' + Date.now()
  };
  const j = await apiPost('vanGo/application/page/pageCommon/GetPagerData', body, s.cookie);
  if (!j.Success) throw new Error((j.Error && j.Error.Message) || '查询失败');
  const items = (j.Result && j.Result.itemList) || [];
  // o.rawRows：职员表（basetype 'e'）要的是**原始行**（etypeid/efullname/isstop）——
  // 下面的客户/商品两套加工映射都会把职员的列碾掉，pickEtypeRow 就读不到了
  //（harness E1 场景实测抓到：fetchEtypeList 拉回 0 条）。
  if (o.rawRows) {
    try { items.itemCount = Number(j.Result && j.Result.itemCount) || 0; } catch (e) { items.itemCount = 0; }
    try { items.rawKeys = items.length ? Object.keys(items[0]) : []; } catch (e) { items.rawKeys = []; }
    return items;
  }
  const out = items.map((i) => {
    if (isGoods) {
      return {
        ptypeid: i.ptypeid || '', code: i.pusercode || '', name: i.pfullname || '', unit: i.punitname || i.baseunit || '',
        price: i.recprice || 0,
        // 库存：GetPagerData 在 havqty:true 时会带回 qty（当前可用库存数量）。
        // 原字段名一并带出，字段名若变能立刻从诊断里看出来，不用瞎猜。
        stock: Number(i.qty),
        stockRaw: (i.qty === undefined || i.qty === null) ? '' : String(i.qty)
      };
    }
    const crow = Object.assign({
      btypeid: i.btypeid || '', code: i.busercode || '', name: i.bfullname || ''
    }, pickHandler(i));
    // v1.8.53：客户档案同步 —— 宽列查询时把联系人 / 电话 / 地址一并带出（字段名见单位信息列清单）。
    // 没返回这些列（默认列集）时不写空字段，避免覆盖已有资料。
    const ct = String(i.btypeid_person || i.btypeholder || '').trim();
    const ph = String(i.btypeid_mophone || i.btypeid_landlineno || i.btypetel || '').trim();
    const ad = String(i.btypeid_detaileaddr || i.btypeaddr || '').trim();
    if (ct) crow.contact = ct;
    if (ph) crow.phone = ph;
    if (ad) crow.address = ad;
    return crow;
  });
  // 🚨 itemCount = ERP 里的**档案总数**（与本次 count 无关），是分页「取完了没」的唯一可靠依据。
  //   实测两个坑：
  //     ① ERP 商品档案 1867 条，而代码原来按「最多 20 页 × 50」截到 1000 条 → 第 1001 条之后
  //        的商品永远抓不到库存，表现就是「很多型号没数字、只覆盖一部分」；
  //     ② **越界页返回 Success=true + 0 条**，只看「本页是否满 50」会把「还没取完」误判成「取完了」。
  //   挂成数组属性不改变数组语义（.map/.length/JSON.stringify 都照旧），
  //   只给内部调用方（jobStepStock）读，前端拿到的 list 仍是纯数组。
  try { out.itemCount = Number(j.Result && j.Result.itemCount) || 0; } catch (e) { out.itemCount = 0; }
  // 客户档案行的**真实字段名清单**。只在「经手人一个候选名都没命中」时才用得上：
  // 我们手里没有这份档案查询的原始返回（save.har 只录了单据保存），不能靠猜字段名，
  // 所以把 ERP 实际返回的列名原样带回，让人一键复制回来就能定位。
  try { out.rawKeys = items.length ? Object.keys(items[0]) : []; } catch (e) { out.rawKeys = []; }
  // 诊断用：整行原始数据（**只在显式要时才挂**，正常路径不带、不传前端）
  if (o.raw || o.wide) { try { out.rawItems = items.slice(0, 3); } catch (e) { out.rawItems = []; } }
  return out;
}

// 客户档案查询 + 经手人补读（**渐进增强**，失败只丢经手人、不影响绑定本身）。
//
// 🚨 背景：客户分支原来只向 ERP 要 6 个列（units [4,1,2,12,13,17]），实测这 6 个里
//    **不含经手人那一列** —— 于是 50 个已绑客户全被判「没设经手人」。
//    那不是 ERP 没有，是我们没问。
//
// 做法：先按默认列查；命中行没读到经手人时，再用 wide（units 1..17）查一次，
//    用**同一套匹配规则**重新挑行。匹配规则由调用方给（客户红线：只认归一化完全一致），
//    这里只负责补列，绝不放宽匹配口径。
async function queryCustomerRich(cfg, keyword, match, opts) {
  const o = opts || {};
  const hits = await queryArchive(cfg, 'b', keyword, o);
  const pick = function (list) {
    if (!match) return null;
    return (list || []).find(match) || null;
  };
  const first = pick(hits);
  if (first && first.etypeid) return { hit: first, hits: hits, wide: false };
  try {
    const w = await queryArchive(cfg, 'b', keyword, Object.assign({}, o, { wide: true }));
    const second = pick(w);
    if (second && second.etypeid) return { hit: second, hits: w, wide: true };
    // wide 也没读到：哪次带回的列多就留哪次（诊断要把 ERP 真实列名摊出来）
    const richer = ((w.rawKeys || []).length > (hits.rawKeys || []).length) ? w : hits;
    return { hit: first || second, hits: richer, wide: true };
  } catch (e) {
    // wide 查询失败（例如 ERP 不接受这些 unit）→ 退回默认结果，绑定/匹配流程不受影响
    return { hit: first, hits: hits, wide: false };
  }
}
// 且**同一行里**有另一列的值与它长得像人名（2~4 个汉字或常见姓名形态）。
// 只做提示，绝不自动写库 —— 认错了这家客户的每张单都算错人。
function guessHandlerColumns(row) {
  if (!row || typeof row !== 'object') return [];
  const keys = Object.keys(row);
  const idLike = [];
  keys.forEach((k) => {
    // 🚫 客户自己的身份/联系方式列直接跳过（btypeid、bfullname、联系人、电话…）。
    //    不加这个排除，同根配对会把「btypeid + 长沙引航」当成经手人报出来（2026-10-14 实锤）。
    if (ARCHIVE_IDENTITY_KEYS.indexOf(k) >= 0) return;
    const v = String(row[k] == null ? '' : row[k]).trim();
    // 职员编号实测两种形态：短码「01」~「11」与全码「0000000000」（职员选择弹窗里看到过）。
    // 这里只用于**诊断提示**（绝不自动写库），放宽到 1~12 位纯数字。
    if (/^\d{1,12}$/.test(v)) idLike.push({ key: k, value: v });
  });
  const nameLike = {};
  keys.forEach((k) => {
    const v = String(row[k] == null ? '' : row[k]).trim();
    if (v.length >= 2 && v.length <= 6 && /^[\u4e00-\u9fa5·]{2,6}$/.test(v)) nameLike[k] = v;
  });
  const out = [];
  idLike.forEach((c) => {
    // 编号列旁边通常有个同根的姓名列（xxxid ↔ xxxname/xxxfullname），优先配同根
    const root = c.key.replace(/(id|code|no|number)$/i, '');
    const sameRoot = Object.keys(nameLike).filter((nk) => nk.indexOf(root) === 0);
    const pick = sameRoot.length ? nameLike[sameRoot[0]] : '';
    if (pick) out.push({ key: c.key, value: c.value, nameKey: sameRoot[0], name: pick });
  });
  return out;
}

// 🚨 诊断结论判定（2026-10-14 长沙引航日志逼出来的）：
// 列名早就两次坐实了（btypeid_definput / btypeid_definputname），后面再让用户「把列名发给开发」
// 就是白转一圈。这里在**还拿得到原始行对象的时候**就把结论定了，一路带进 summary。
// 三档口径（务必区分，混为一谈会让用户以为程序坏了）：
//   'has'  列在且有值 ⇒ 已读到，问题在写入/展示链路
//   'empty' 列在但值是空 ⇒ ERP 里这家真没设默认经手人（正确读空，不是 bug）
//   'nocoll' 列压根没返回（或两次查询都没拿到行）⇒ 才是需要继续查的情形
//
// ⚠️ 必须在拿到 hits 的当刻调用：**日志每步都被 slice(-30) 截断**，
//    等 summary 阶段再回头解析日志文本，「整行值」早就被裁掉了 ⇒ 必然误判成 nocoll（踩过一次）。
function handlerVerdictFromRow(hits, wantBtypeid) {
  const rows = (hits && hits.rawItems) || [];
  if (!rows.length) return { verdict: 'nocoll', id: null, name: null, noRow: true };
  // 多行结果里只认靶子客户那行（wantBtypeid = 目标的 ERP 编号 btypeid）
  let row = rows[0];
  if (wantBtypeid) {
    const hit = rows.filter((r) => String(r && r.btypeid || '').trim() === String(wantBtypeid).trim())[0];
    if (hit) row = hit;
  }
  const has = (k) => Object.prototype.hasOwnProperty.call(row, k);
  if (!has('btypeid_definput') && !has('btypeid_definputname')) {
    return { verdict: 'nocoll', id: null, name: null, noRow: false };
  }
  const id = String(row.btypeid_definput == null ? '' : row.btypeid_definput).trim();
  const name = String(row.btypeid_definputname == null ? '' : row.btypeid_definputname).trim();
  return { verdict: (id || name) ? 'has' : 'empty', id: id, name: name, noRow: false };
}

const HANDLER_VERDICT_ADVICE = {
  has: '已读到经手人（编号与姓名都拿到了）。若小程序里仍显示为空，问题在写入或展示链路，请把这份日志发给开发。',
  empty: '这家客户在 ERP 里**确实没有设默认经手人**——认证列在、但值是空的，属于正确读取，不是程序故障。'
    + '要让它有经手人，请到管家婆「基本信息 → 单位信息 → 默认经手人」里选一个人保存，之后再点一次「同步经手人」即可回填。',
  nocoll: '认证列没出现在返回里，这才需要继续查——把日志发给开发即可。'
};

// 把一次客户档案查询的结果摊成「人能看懂」的日志行：列名清单 + **整行 key=value** +
// pickHandler 读到了什么 + 疑似经手人列。诊断专用，绝不自动写库。
// wantBtypeid：靶子客户的 ERP 编号（btypeid）——多行结果里优先摊那一行，别摊错人家。
function archiveDumpLines(hits, label, wantBtypeid) {
  const lines = [];
  const keys = (hits && hits.rawKeys) || [];
  const rows = (hits && hits.rawItems) || [];
  lines.push(label + ' → 列名 ' + keys.length + ' 个：' + (keys.slice(0, 60).join(',') || '（一个都没有）'));
  if (!rows.length) {
    lines.push('  （这个查询没返回任何行）');
    return lines;
  }
  let row = rows[0];
  if (wantBtypeid) {
    for (let i = 0; i < rows.length; i++) {
      if (String((rows[i] && rows[i].btypeid) || '').trim() === String(wantBtypeid).trim()) { row = rows[i]; break; }
    }
  }
  const cut = function (v) {
    if (v == null) return '';
    return (typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, 40);
  };
  lines.push('  整行值（' + Object.keys(row).length + ' 列）：'
    + Object.keys(row).map(function (k) { return k + '=' + cut(row[k]); }).join(' , ').slice(0, 1800));
  const ph = pickHandler(row);
  lines.push('  pickHandler 读到：etypeid=' + (ph.etypeid || '（空）')
    + '，etypeName=' + (ph.etypeName || '（空）'));
  const guess = guessHandlerColumns(row);
  if (guess.length) {
    lines.push('  疑似经手人列：' + guess.slice(0, 6).map(function (g) {
      return g.key + '=' + g.value + (g.name ? '（' + g.name + '）' : '');
    }).join(' , '));
  }
  return lines;
}

// 🚫 档案里**永远不可能是经手人**的列—— 这些是「客户自己的身份/联系方式」，
//    不是「这张单算谁的业绩」。2026-10-14 probeCust 日志实锤过误报：
//    `疑似经手人列：btypeid=0000300029（长沙引航）`——btypeid 是客户编号、bfullname 是客户名，
//    长得像「编号+人名」纯属巧合（根字都是 btype/b 开头被同根配对捞上了）。
//    留着它们只会把排查视线引到「btypeid 是不是经手人」这种死胡同上。
//    （诊断噪音也是 bug：日志里指错方向，下一轮就会照着错方向改代码。）
const ARCHIVE_IDENTITY_KEYS = [
  'btypeid', 'brec', 'parid',              // 客户编号 / 记录号 / 上级编号
  'bfullname', 'btypeid_bfullname', 'btypeid_bname', 'btypeid_bnamepy', // 客户名 + 拼音
  'btypeid_busercode', 'busercode',       // 客户自己的编号体系
  'sonnum', 'btypeid_sonnum',              // 子级数
  'btypeid_person', 'btypeid_personcode',  // 联系人 + 联系人编号（不是经手人）
  'btypeid_fax', 'btypeid_postcode', 'btypeid_taxnumber',
  'btypeid_bankandacount', 'btypeid_bankaccounts',
  'btypeid_mophone', 'btypeid_landlineno', 'btypeid_email',
  'btypeid_addrpcd', 'btypeid_detaileaddr',
  'btypeid_areatypeid', 'btypeid_areatypeidname', 'btypeid_skqx',
  'btypeid_changeday', 'btypeid_defufbtype',
  'btypeid_xwflbbsf2', 'btypeid_xwflbbsf3', 'btypeid_bcomment',
  'definput',                              // 顶层默认录入人（语义≠经手人，误报过一次）
  'bstatus', 'btypeid_status', 'isenable', // 启用状态标志（0/1），纯标志位不是编号
  'artotal', 'aptotal', 'yrtotal', 'yptotal' // 各类余额
];
// 在一段文本里找关键词，命中处前后各带一段上下文返回。
// 诊断靠它定位前端网格配置：caption「默认经手人」旁边就是 dataField 真名。
function grepContext(body, pattern, max) {
  const text = String(body || '');
  const out = [];
  let re;
  try { re = new RegExp(pattern, 'gi'); } catch (e) { return out; }
  let m;
  while ((m = re.exec(text)) && out.length < (max || 5)) {
    if (re.lastIndex === m.index) re.lastIndex++;   // 零宽匹配别死循环
    const a = Math.max(0, m.index - 140);
    const b = Math.min(text.length, m.index + m[0].length + 140);
    out.push('…' + snip(text.slice(a, b), 320) + '…');
  }
  return out;
}

/* ---------------- 配置 ---------------- */

async function getConfig() {
  try {
    const r = await db.collection('config').doc(CONFIG_ID).get();
    return r.data || {};
  } catch (e) { return {}; }
}

async function putConfig(patch) {
  try { await db.createCollection('config'); } catch (e) {}
  const cur = await getConfig();
  const next = Object.assign({}, cur, patch);
  delete next._id;
  await db.collection('config').doc(CONFIG_ID).set({ data: next });
  return await getConfig();
}

// 个人 ERP 账号（v1.5.99）：erpAccounts 集合每 openid 一份 user/password。
// 账套（company/dbName）跟全局配置 —— 同账套约束，员工只换操作员账号密码，映射表全公司共用。
async function getPersonalErp(openid) {
  if (!openid) return null;
  try {
    const r = await db.collection('erpAccounts').where({ _openid: openid }).limit(1).get();
    const d = (r.data || [])[0];
    return (d && d.user && d.password) ? d : null;
  } catch (e) { return null; }
}
// 实际登录凭证 = 全局账套 + 个人账号密码覆盖（没有个人档就用平台账号，向后兼容）
async function getConfigFor(openid) {
  const cfg = await getConfig();
  const p = await getPersonalErp(openid);
  if (p) return Object.assign({}, cfg, { user: p.user, password: p.password, personal: true });
  return cfg;
}

// 平台管理员（原 resolveIsAdmin 本体）：白名单 或 users.role==='admin'
async function isPlatformAdminOpenid(openid) {
  if (!openid) return false;
  // ① 白名单：doc().get() 返回**对象**，老代码写 res.data[0] 恒 undefined —— 白名单从来没生效过。
  //    这里的 openids 是「掉档自救」的兜底：role 被任何路径写乱，白名单仍把他认成管理员。
  // ② users：_openid ∪ openid **双主键并集**。老档案只有业务字段 openid，
  //    只查 _openid 会把老管理员判成访客（本项目反复踩过的坑）。
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
      db.collection('users').where({ openid: openid }).field({ role: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.role === 'admin');
    return hit(a.data) || hit(b.data);
  } catch (e) { return false; }

}

// v1.8.64：门禁只认平台管理员（超管 / users.role==='admin'）。
// 公司管理员（公司创建者 / admins 名单）不再是平台管理员：账套、映射、开单、撤销、库存等
// 一律拒绝；其唯一保留能力是「我的 ERP 账号」（saveConfig personal:true），入口另行放行。
async function resolveIsAdmin(openid) {
  if (!openid) return false;
  if (await isPlatformAdminOpenid(openid)) return true;
  return false;
}

/* ---------------- 开单 ---------------- */

// 开单分段耗时记录（2026-11-03 排查「一直转圈」）。
//
// 🚨 为什么必须**每步立即落库**，而不是最后统一写：
//    函数被云开发 60 秒上限强杀时，catch/finally 都执行不到 —— 而那恰恰是最需要证据的时刻。
//    只有「每完成一步就写一次小文档」，被杀之后库里才留着「最后走到哪一步」。
//    代价是每步一次几十字节的 update（约几十毫秒），换来的是「不用猜」。
function createTrace() {
  const rows = [];
  const t0 = Date.now();
  let last = t0;
  return {
    mark: function (name) {
      const now = Date.now();
      const ms = now - last;
      last = now;
      rows.push(String(name).slice(0, 24) + ' ' + ms + 'ms');
    },
    rows: rows,
    total: function () { return Date.now() - t0; }
  };
}
async function traceMark(orderId, T, name) {
  if (!T) return;
  T.mark(name);
  try {
    await db.collection('orders').doc(orderId).update({ data: {
      erpTrace: T.rows.slice(-16), erpTraceMs: T.total()
    }});
  } catch (e) { /* 埋点失败绝不能影响开单 */ }
}

// 真实报文基准字段表（2026-09-29 save.har 实证，ERP 自己 UI 发出的 SaveBillData 请求体）：
//   · 顶层 63 个字段
//   · 明细每行 82 个字段（**含 etypeid**）
// 只用于**失败诊断**：保存失败时直接把「我们比 ERP 自己发的报文少了/多了哪些字段」列出来。
//
// 🚨 为什么值得内嵌一份字段表（2026-10-13 二次事故）：
//   上一轮修好「明细多 3 个校验专用字段」之后，线上**仍然**报「保存失败，请稍后重试。」，
//   而 ERP 只回一句笼统话术（HTTP 200 + Error.Code=0）。当时我们只知道「明细 81 个字段」，
//   不知道**少的是哪一个** —— 只能靠人工把两边报文逐字段比对（耗掉一整轮排查）。
//   以后同类故障直接看图：`缺 etypeid` 一眼可见。
const BENCH_BILL_KEYS = [
  'guid', 'vchcode', 'date', 'number', 'vchtype', 'hightauditstatus', 'newnumberflag',
  'nonecreatenumberflag', 'summary', 'comment', 'btypeid', 'btypeid2', 'zctypeid', 'etypeid',
  'ktypeid', 'ktypeid2', 'atypeid', 'ifcheck', 'checke', 'period', 'accounte', 'inputno',
  'postno', 'draft', 'redword', 'attach', 'billtype', 'gatheringdate', 'projectid', 'prtypeid',
  'vipcardid', 'vipdiscount', 'defdiscount', 'defaulttax', 'total', 'invocetag', 'lsfull',
  'fromordercode', 'feebtypeid', 'savecardid', 'isretail', 'fctypeid', 'fcrate', 'isfcauto',
  'olddata', 'wtypeid', 'wgtypeid', 'apportiontype', 'vsfdata', 'pmtypeid', 'yearperiod',
  'macaddress', 'province', 'city', 'region', 'address', 'btypeholder', 'btypetel',
  'qualitytesting', 'details', 'accountdetails', 'billopenstate', 'billsavestate'
];
const BENCH_DETAIL_KEYS = [
  'rowid', 'colrowno', 'modivchcode', 'vchcode', 'atypeid', 'btypeid', 'etypeid', 'ktypeid',
  'ktypeid2', 'ptypeid', 'kwtypeid', 'qty', 'discount', 'discountprice', 'costtotal',
  'costprice', 'blockno', 'goodsno', 'price', 'total', 'prodate', 'usefulenddate', 'taxprice',
  'taxtotal', 'comment', 'date', 'usedtype', 'period', 'tax_total', 'tax', 'discounttotal',
  'assqty', 'assprice', 'assdiscountprice', 'asstaxprice', 'unitrate', 'vchtype', 'costmode',
  'unit', 'ordercode', 'orderdlycode', 'invocetotal', 'projectid', 'retailprice',
  'handinputzero', 'pstatus', 'vipcardid', 'promovchcode', 'feetotal', 'stufftotal',
  'mentotal', 'produretotal', 'inprice', 'intotal', 'sideqty', 'pgmancode', 'snmancode',
  'pgholqty', 'pgholinqty', 'dlyorder', 'orderuniqueid', 'goodsbatchid', 'upnumber',
  'ubarcode', 'olddata', 'sltypeid', 'jhdate', 'goodsorderid', 'proid', 'yearperiod',
  'ordervchtype', 'sndetails', 'olddlyorder', 'forceover', 'fctypeid', 'fcrate', 'fctotal',
  'lctotal', 'lcprice', 'bomtype', 'bomvchcode', 'customer'
];

// 单据形状自检：把「我们实际发出的字段」与真实报文基准对比，输出人能直接照做的差异。
// 只比**字段名集合**，不比数值（数值本来就该随订单不同）。
function payloadShapeDiff(bill) {
  const row = (bill.details || [])[0] || {};
  const one = function (label, ours, bench) {
    const have = {};
    ours.forEach(function (k) { have[k] = 1; });
    const has = {};
    bench.forEach(function (k) { has[k] = 1; });
    const missing = bench.filter(function (k) { return !have[k]; });
    const extra = ours.filter(function (k) { return !has[k]; });
    let s = label + ' ' + ours.length + '/' + bench.length;
    if (missing.length) s += '（缺：' + missing.join('/') + '）';
    if (extra.length) s += '（多：' + extra.join('/') + '）';
    if (!missing.length && !extra.length) s += '（与真实报文一致）';
    return s;
  };
  return one('顶层', Object.keys(bill), BENCH_BILL_KEYS)
    + '；' + one('明细', Object.keys(row), BENCH_DETAIL_KEYS);
}

// 明细行模板。字段集**按接口区分**（2026-09-29 save.har 实证：两个接口的明细字段数不同）：
//   · SaveBillData            明细 = 82 个字段
//   · CheckVchDataNew / PassVch 明细 = 85 个字段（多出 pjobmancode / sdate / stablename）
//
// 🚨 历史事故（本文件最大的坑，正在修的就是它）：曾经把这 3 个字段写进**通用**模板，
//    于是 SaveBillData 的报文平白多出 3 列 → ERP 直接抛
//    「保存失败，请稍后重试。」（HTTP 200 + Error.Code=0，服务端未处理异常），
//    而且因为它与订单数据毫无关系，**所有单一律失败**——
//    "订单管理里的单子、代客单全都开不了 ERP" 就是这个表现。
//    ⇒ 保存用 detailRow(o)（82 字段）；校验/审核用 detailRow(o, true)（85 字段）。
function detailRow(o, forCheck) {
  const row = Object.assign({
    rowid: '', colrowno: '1', modivchcode: '0', vchcode: '0',
    atypeid: '0000100001', btypeid: '',
    ktypeid: '', ktypeid2: '',
    ptypeid: '', kwtypeid: '', qty: '0', discount: '1', discountprice: '0',
    costtotal: '0', costprice: '0', blockno: '', goodsno: '', price: '0', total: '0',
    prodate: '', usefulenddate: '', taxprice: '0', taxtotal: '0', comment: '',
    date: today(), usedtype: '1', period: '0', tax_total: '0', tax: '0',
    discounttotal: '0', assqty: '0', assprice: '0', assdiscountprice: '0',
    asstaxprice: '0', unitrate: '1', vchtype: VCHTYPE_ORDER, costmode: '0',
    unit: '0', ordercode: '0', orderdlycode: '0', invocetotal: '0', projectid: '00001',
    retailprice: '0', handinputzero: '0', pstatus: '0', vipcardid: '0',
    promovchcode: '0', feetotal: '0', stufftotal: '0', mentotal: '0',
    produretotal: '0', inprice: '0', intotal: '0', sideqty: '0', pgmancode: '0',
    snmancode: '1', pgholqty: '0', pgholinqty: '0', dlyorder: '0', orderuniqueid: '',
    goodsbatchid: '', upnumber: '0', ubarcode: '', olddata: null, sltypeid: '',
    jhdate: today(), goodsorderid: '0', proid: '0', yearperiod: '1',
    ordervchtype: '0', sndetails: [], olddlyorder: '0', forceover: '0',
    fctypeid: '', fcrate: '0', fctotal: '0', lctotal: '0', lcprice: '0',
    bomtype: '0', bomvchcode: '0', customer: ''
  }, o || {});
  if (forCheck) {
    // 这 3 个字段只属于校验/审核接口，保存接口**绝不能带**
    row.pjobmancode = '0';
    row.sdate = today();
    row.stablename = 'Sn_DLYORDER';
  } else {
    // 防御：调用方若误传了这 3 个字段，保存路径也一律剔除
    delete row.pjobmancode; delete row.sdate; delete row.stablename;
  }
  // 经手人（etypeid）：**无条件写入**，值允许为空串。
  // 🚨 2026-10-13 第三轮排查的最终结论（依据 ERP 自己的前端源码 Claw/GoodsBasePage.js · InitBillState）：
  //   ERP 自己序列化的报文里，etypeid **永远作为键存在**，取值只有两种：
  //     · 用户配置「默认当前操作员为经手人」勾选 → 当前操作员的职员编号（如 "00002"）；
  //     · 该配置取消勾选 → 空字符串（源码里显式 `FormData["etypeid"] = ''`）。
  //   ⇒ 「空经手人」是 ERP 明文支持的合法状态，「键不存在」不是。
  //   我们历史写法是「没配就整个字段不传」→ 顶层与每行明细各少一个键 →
  //   服务端取不到该键 → 抛 Error.Code=0 通用异常「保存失败，请稍后重试。」，
  //   且与订单数据毫无关系 ⇒ 所有单一律失败（用户看到的"订单管理里的单子、代客单全开不了"）。
  row.etypeid = (o && o.etypeid != null) ? String(o.etypeid).trim() : '';
  return row;
}

// 保存用明细行 → 校验用明细行（补上那 3 个校验/审核专用字段）。
// 单一数据源：保存与校验共用同一份行数据，只在送校验时补齐，避免两处模板漂移。
function toCheckDetail(d) {
  const row = Object.assign({}, d);
  if (row.pjobmancode == null) row.pjobmancode = '0';
  if (!row.sdate) row.sdate = today();
  if (!row.stablename) row.stablename = 'Sn_DLYORDER';
  return row;
}

// 值集数据 vsfdata：真实报文里是 40 个固定空键（xw_vsf1_name/value … xw_vsf20_*）。
// 历史上传的是 {}，与 ERP 自己的报文形状不一致；服务端按固定键取值更稳，这里照抄真实形状。
function emptyVsfData() {
  const v = {};
  for (let i = 1; i <= 20; i++) {
    v['xw_vsf' + i + '_name'] = '';
    v['xw_vsf' + i + '_value'] = '';
  }
  return v;
}

// 🚨 v1.5.74：集合建一次就够了，别在热路径上反复「建一个早就存在的集合」。
//    createCollection 对已存在的集合**必抛**「已存在」——原来 readStockSnapshot /
//    writeStockSnapshot / putJob / stepJob 每次调用都要白往返一次注定失败的建集合请求：
//    stockAll 每次 1 次、定时同步一轮 10+ 次、前端每页接力 2 次。白往返既加延迟（都挤在
//    3 秒客户端上限里）也可能计入调用次数。这里内存化：本容器成功过一次就不再调。
//    ⚠️ 仍保留「失败也置位」：集合真不存在时后续 set 会自己抛错（writeStockSnapshot 有兜），
//       而无限重试建集合只会把每次调用都拖慢。
const _collReady = {};
async function ensureColl(name) {
  if (_collReady[name]) return;
  try { await db.createCollection(name); } catch (e) { /* 已存在 / 无权限 */ }
  _collReady[name] = true;
}

// ── 数据库读计数（v1.5.75）────────────────────────────────────────
// 为什么要有：读放大是这套系统唯一能把额度烧到停服的故障（2026-12-10 那次 20 万次
// 调用额度一天耗尽，其中 88% 是「数据库请求数」）。控制台只能看到「整个环境一天读了
// 多少」，看不到「一次 stockAll 读了几次」—— 所以让它自己上报：返回体带 rd，日志也打一行。
// 口径：每次 db 读（doc().get / 分页 get）都 +1；写不算、建集合不算。
let _dbReads = 0;
function rdReset() { _dbReads = 0; }
function rdInc(n) { _dbReads += (Number(n) || 1); }
function rdGet() { return _dbReads; }

async function fetchAll(col, field) {
  const LIMIT = 100; let out = [];
  for (let skip = 0; skip <= 20000; skip += LIMIT) {
    // 🚨 skip/limit 必须配 orderBy('_id','asc')：不指定排序时翻页顺序不稳定，
    //    集合过百条就会出现「重复页 / 漏页」。erpGoods 恰恰是「映射越写越多」的集合，
    //    漏页的后果是「刚映射完的型号下一轮又被当成未映射」——看起来就是永远映射不完。
    const q = field ? col.field(field) : col;
    const res = await q.orderBy('_id', 'asc').skip(skip).limit(LIMIT).get();
    rdInc(1);
    out = out.concat(res.data);
    if (res.data.length < LIMIT) break;
  }
  return out;
}

async function loadMaps() {
  let cust = [], goods = [];
  try { cust = await fetchAll(db.collection('erpCustomers'), {}); } catch (e) { cust = []; }
  try { goods = await fetchAll(db.collection('erpGoods'), {}); } catch (e) { goods = []; }
  const custByOpenid = {}, goodsByModel = {};
  cust.forEach((c) => { if (c._openid) custByOpenid[c._openid] = c; });
  goods.forEach((g) => { if (g.model) goodsByModel[g.model] = g; });
  return { custByOpenid, goodsByModel };
}

/* ---------------- 客户映射 ↔ 客户档案：状态打通 ---------------- */
// 为什么需要：管理员在「客户管理」里给档案绑 ERP 客户，在「ERP 对接」里给用户配映射，
// 这两件事本质是同一个状态的两个入口。不打通关就会出现「一边显示已绑定、另一边显示未映射」。
// 打通键（按优先级）：
//   1) linkedOpenid —— 档案关联了哪个注册用户（强关联，精确）
//   2) company 归一化后完全一致 —— 尚未关联 openid 的档案也能对上（弱关联）
// ⚠️ 只做「完全一致」的对应：宁可漏，不可错。错配一次，以后每张单都开到别人头上。
function normCustKey(s) {
  return String(s == null ? '' : s).trim().toLowerCase()
    .replace(/\s+/g, '')
    .replace(/（/g, '(').replace(/）/g, ')');
}

// 判定「已绑定 ERP」的唯一口径：三选一有值即可（btypeid 最硬，编号次之，名称最后）。
// 注意 erpCustomers 映射条目存的是 btypeid（不是 erpBtypeid），两者都要认，
// 否则只存了 btypeid 的映射会被判成未绑定，分栏与开单守卫失真。
function erpBoundOf(c) {
  return !!(c && (c.erpBtypeid || c.btypeid || c.erpCode || c.erpName));
}

/* ---------------- 客户档案上的「经手人」（业绩归属） ----------------
 * 业务口径（老板原话）：**经手人跟着客户走**。
 *   在管家婆网页端手工开单时「不需要填经手人，默认就会带出客户指定的经手人」——
 *   因为 ERP 的**前端**在选定客户后把该客户的经手人填进了控件。
 *   我们是走接口的，没有那个前端 ⇒ 不自己提交，单据就没有经手人。
 *   所以正解是：**绑定 ERP 客户的那一刻，把这个客户的经手人一起读回来存下**，
 *   以后该客户的所有单自动带上，谁开的都不影响业绩归属。
 *
 * 🚨 字段名不能写死。逆向的私有接口没有文档，不同版本/账套的档案列名不保证一致，
 *   我们**没有**这份客户档案的原始返回可参考（save.har 只录了单据保存，没录档案查询）。
 *   因此：候选名按常见顺序试，取第一个有值的；一个都没取到时，
 *   把该行的**真实字段名清单**（rawKeys）一并回传，让人一键复制回来即可定位，而不是瞎猜。
 *
 * 🚨 `btypeholder` / `btypeholdername` **不是**经手人，是「客户联系人」（单据上的联系人控件）。
 *    它曾经在候选表里 —— 一旦某客户填了联系人而没填经手人，我们就会把联系人当成经手人，
 *    业绩算到一个不相干的人头上。已从候选表删除，**不许再加回来**。
 */
const HANDLER_ID_KEYS = [
  // ✅ 实证列名（2026-10-14 probeCust 日志坐实，放在最前）：
  //   客户郑小印（ERP 编号 0000300288）档案 38 列里，经手人编号 = `btypeid_definput=00002`，
  //   与 ERP 前端页面配置 "dataField":"btypeid_definputname","caption":"默认经手人" 完全对上
  //   （姓名列 btypeid_definputname=郑印，职员表 02=郑印，编号/姓名自洽可交叉验证）。
  //   ⚠️ 顶层 `definput=00002` 与它同值但**不加**：字面是「默认录入（人）」，语义可能是
  //     录单员而非经手人；只认与页面 dataField 一致、带 btypeid_ 前缀的这一列。
  'btypeid_definput',
  'etypeid', 'etype', 'etype_id',          // ERP 单据里经手人就叫 etypeid，档案同名最可能
  'busereid', 'buserid', 'busere',          // 管家婆「业务员」一族
  'salerid', 'salemid', 'clerkid',
  'employeeid', 'empid', 'bempid', 'bemp',
  'handlerid', 'handleid', 'jobmancode'
];
const HANDLER_NAME_KEYS = [
  // ✅ 实证列名（同上）：经手人姓名列。页面配置里「默认经手人」显示的就是这一列。
  'btypeid_definputname',
  'efullname', 'etypename', 'ename',
  'buserefullname', 'buserfullname', 'busername',
  'salerfullname', 'clerkfullname',
  'employeename', 'empname', 'handlename'
];

// 从 ERP 档案行里挑出经手人（编号 + 姓名），挑不到就返回空
function pickHandler(row) {
  // 🚨 ERP 的「没设经手人」返回的是 **'0'**（字符串），不是空串。
  //    只判非空会把 '0' 当成有效编号记下来：卡片显示「经手人 0」、
  //    编辑表单里姓名为空 —— 用户实测踩到（2026-10-14）。
  //    职员编号是 '02' 这类短码，编号 '0' 不存在（与 pickVchcodeFromExist 的
  //    「纯数字非 '0'」门禁同款口径），所以这里把 '0' 一律视为「没读到」。
  const valid = function (k) {
    if (!row || !Object.prototype.hasOwnProperty.call(row, k)) return false;
    const v = String(row[k] == null ? '' : row[k]).trim();
    return v !== '' && v !== '0';
  };
  let id = '';
  let name = '';
  // ① 先按候选名精确试（命中即止，顺序即优先级）
  for (let i = 0; i < HANDLER_ID_KEYS.length; i++) {
    if (valid(HANDLER_ID_KEYS[i])) { id = String(row[HANDLER_ID_KEYS[i]]).trim(); break; }
  }
  for (let j = 0; j < HANDLER_NAME_KEYS.length; j++) {
    if (valid(HANDLER_NAME_KEYS[j])) { name = String(row[HANDLER_NAME_KEYS[j]]).trim(); break; }
  }
  // ② 兜底：候选名一个都没中时，按管家婆的命名习惯扫一遍 —— 经手人在报表里一定落在
  //    「*etype*」这一族（etypeid / etype_id / btype_etypeid …），且值非空。
  //    只认编号（键名以 id 结尾）；姓名是锦上添花，扫不到就留空，绝不影响编号。
  //    ⚠️ 兜底只在 ① 完全落空时才跑，永远不会覆盖 ① 的结论。
  if (!id) {
    const keys = Object.keys(row || {});
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      if (!/etype/i.test(key) || !/id$/i.test(key) || !valid(key)) continue;
      id = String(row[key]).trim();
      break;
    }
  }
  // ❌ 明确不做的事：**绝不**把裸 `definput` 当经手人兜底。
  //    本账套客户档案实测只回 11 列、其中只有裸 definput（值 00002，与 btypeid_definput 同值），
  //    看起来很诱人；但该列语义是「默认录入（人）」——录单员未必是业绩归属人，
  //    认错就是把整张单的业绩算到别人头上（本项目最不可接受的错误）。
  //    客户档案读不到经手人时的正确出口是：ERP 对接页的「默认经手人」统一兜底
  //    （见 pages/admin/erp 的 apiEtypeid，对每一张单生效），而不是靠猜这一列。
  return { etypeid: id, etypeName: name };
}

/* ================= 职员表（经手人的唯一合法来源） =================
 *
 * 为什么必须有这一步（2026-10-15 用户实测）：编辑客户时经手人是**自由文本**，
 * 填错编号也能保存 → 开单报文带一个 ERP 里不存在的 etypeid → 单保存失败，
 * 管理员对着「对不上职员」的报错完全不知道哪儿填错了。
 *
 * 正确姿势：经手人只能从 ERP 职员表里**选**，不能手打。字段名三处源码实证
 * （2026-10-15 抓包交叉印证，不是猜）：
 *   · 客户档案缓存取默认经手人：`btypeCache.getValue("definput","")`
 *     —— 与 probeCust 坐实的档案列 btypeid_definput（带 basetype 前缀）同源；
 *   · 职员姓名：`etypeCache.getValue("efullname","")`（GoodsPage 2431 行）；
 *   · 职员编号按 ERP 命名惯例：etypeid（SystemDefine.ETYPEID 家族）；
 *   · 停用标记：isstop（选职员时应过滤 isstop != 0 的）。
 */
// 🚨 列名必须**两套形态都认**（2026-10-19 用户反馈「选择默认经手人带不出在职职员编号」）：
//    ERP 的**档案列**一律带 basetype 前缀 —— 客户侧已实测出 `btypeid_definput` /
//    `btypeid_definputname` 这种形态（见 pickHandler）。职员表（basetype=e）走的是同一个
//    GetPagerData，前缀就应该是 `etype_*`，而原来的候选表只有裸 `etypeid`/`efullname`
//    （源码 etypeCache 里是裸名）。两种都可能出现，**前缀形态优先**（更具体，不会误认同名列）。
//    只靠裸名 = 一旦 ERP 回的是前缀列，整张表一行都认不出来 → 弹层永远空。
const ETYPE_ID_KEYS = [
  'etype_etypeid', 'etypeid', 'etype_eid', 'etype_id', 'empid', 'employeeid', 'euserid'
];
const ETYPE_NAME_KEYS = [
  'etype_efullname', 'etype_ename', 'efullname', 'etypename', 'employeename', 'empname'
];
const ETYPE_STOP_KEYS = ['etype_isstop', 'isstop', 'etype_stop', 'stop'];
// 实例级缓存：云函数实例会复用，职员档案变化少，10 分钟够（SESSION 同款思路）
const ETYPE_MEM = { at: 0, list: [], ok: false };
const ETYPE_TTL = 10 * 60 * 1000;
const ETYPE_SNAPSHOT_ID = 'all';

// allowZero=true：'0' 是**合法值**（停用标记 0 = 在职），不能当空值丢掉。
function pickEtypeVal(row, keys, allowZero) {
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (row && Object.prototype.hasOwnProperty.call(row, k)) {
      const v = String(row[k] == null ? '' : row[k]).trim();
      // '0' = ERP 空值口径（与 pickHandler 一致，见 G1z）
      if (allowZero ? (v !== '') : (v && v !== '0')) return v;
    }
  }
  return '';
}

function pickEtypeRow(row) {
  const stopRaw = pickEtypeVal(row, ETYPE_STOP_KEYS, true);
  return {
    etypeid: pickEtypeVal(row, ETYPE_ID_KEYS, false),
    etypeName: pickEtypeVal(row, ETYPE_NAME_KEYS, false),
    // ERP 停用标记实测有 0/1、'0'/'1'、false/true 几种写法，统一归一成 0/1
    stop: /^(1|true|y|yes)$/i.test(stopRaw) ? 1 : 0
  };
}

// 诊断用：这一行到底命中了**哪几个列名**。列名对不上时，
// 界面上直接摊出「命中的键」比让用户猜「为什么是空的」有用得多。
function pickEtypeKeys(row) {
  const hit = function (keys) {
    for (let i = 0; i < keys.length; i++) {
      if (row && Object.prototype.hasOwnProperty.call(row, keys[i])) return keys[i];
    }
    return '';
  };
  return { id: hit(ETYPE_ID_KEYS), name: hit(ETYPE_NAME_KEYS), stop: hit(ETYPE_STOP_KEYS) };
}

// 读「职员表」持久快照（erpEtypes 集合）。customers 云函数保存客户时也读它
// —— 跨云函数读集合是毫秒级，比每次保存都调 erpApi 拉 ERP 靠谱（3 秒预算）。
async function readEtypeSnapshot() {
  try { await db.createCollection('erpEtypes'); } catch (e) { /* 已存在 */ }
  try {
    const d = (await db.collection('erpEtypes').doc(ETYPE_SNAPSHOT_ID).get()).data;
    const list = (d && d.list) || [];
    return {
      list: list,
      updatedAt: (d && d.updatedAt) || 0,
      // 诊断信息随快照一起存：下次读快照也能回答「当时 ERP 回了多少行、列名叫什么」
      rows: (d && d.rows) || 0,
      rawKeys: (d && d.rawKeys) || []
    };
  } catch (e) {
    return { list: [], updatedAt: 0, rows: 0, rawKeys: [] };
  }
}

async function writeEtypeSnapshot(list, meta) {
  // 🚨 空列表**绝不落快照**：写下去就等于把「updatedAt 是新的」和「一条都没有」绑在一起，
  //    之后 etypeList 会认为快照新鲜（stale=false），界面就永远空着、也不再自动重拉。
  //    宁可每次重试，也不留一个看起来新鲜的空快照。
  if (!list || !list.length) return;
  try { await db.createCollection('erpEtypes'); } catch (e) { /* 已存在 */ }
  const m = meta || {};
  await db.collection('erpEtypes').doc(ETYPE_SNAPSHOT_ID).set({
    data: {
      list: list, total: list.length,
      rows: Number(m.rows) || 0, rawKeys: m.rawKeys || [],
      updatedAt: db.serverDate()
    }
  });
}

// 拉 ERP 职员表全量（分页按 itemCount 取完，与 jobStepStock 同款口径）。
// force=true 时跳过内存缓存（诊断/手动刷新用）。
// 返回值带 rows / rawKeys：**查到几行**与**ERP 实际返回的列名**——
// 这是「一条都认不出编号」时唯一能定位问题的证据（0 行=查询姿势/权限；>0 行=列名不对）。
async function fetchEtypeList(cfg, force, opts) {
  const o = opts || {};
  if (!force && !o.noCache && ETYPE_MEM.ok && (Date.now() - ETYPE_MEM.at) < ETYPE_TTL) {
    return { list: ETYPE_MEM.list, from: 'mem', rows: ETYPE_MEM.rows || 0, rawKeys: ETYPE_MEM.rawKeys || [], complete: true };
  }
  // 🚨 必须有硬预算（2026-11-03 排查「开单一直转圈」）：
  //    原循环是 skip 0→5000、每页 200，即**最多 26 页**，而每页是 2 次 ERP 往返
  //    （newPageGuid + 查询）。一旦职员表能返回满页、itemCount 又拿不到，就是 52 次请求，
  //    实测足以吃掉 40 秒以上 —— 而它排在开单链路最前面，SaveBillData 根本没机会发出，
  //    用户在 ERP 后台看到的就是「什么单据都没有」。
  //    现在：页数 ≤ maxPages 且总耗时 ≤ budgetMs，超了就把已拿到的部分返回并标 complete:false。
  const budgetMs = Number(o.budgetMs) > 0 ? Number(o.budgetMs) : 20000;
  const maxPages = Number(o.maxPages) > 0 ? Number(o.maxPages) : 6;
  const t0 = Date.now();
  const out = [];
  let seen = {};
  let rows = 0;
  let rawKeys = [];
  let pages = 0;
  let complete = true;
  for (let skip = 0; skip <= 5000; skip += 200) {
    if (pages >= maxPages || (Date.now() - t0) > budgetMs) { complete = false; break; }
    const r = await queryArchive(cfg, 'e', '', { wide: true, count: 200, skip: skip, rawRows: true });
    pages++;
    const page = r || [];
    if (skip === 0) {
      rows = page.length;
      rawKeys = (r && r.rawKeys) || [];
    }
    let added = 0;
    page.forEach(function (row) {
      const e = pickEtypeRow(row);
      if (!e.etypeid || seen[e.etypeid]) return;
      seen[e.etypeid] = 1;
      out.push(e);
      added++;
    });
    const total = Number(r.itemCount) || 0;
    if (!added || (total && out.length >= total)) break;
    if (page.length < 200) break;
  }
  // 🚨 complete=false（没扫完）时**绝不写内存缓存、也绝不写快照**：
  //    写下去就等于向后面所有判断宣布「列表到这里为止」，没扫到的合法编号会被判成
  //    「职员表里没有这个人」→ 直接拦掉开单。宁可这次慢一点，也不能给出错误的否定结论。
  if (complete) {
    ETYPE_MEM.at = Date.now();
    if (out.length) {
      ETYPE_MEM.list = out;
      ETYPE_MEM.rows = rows;
      ETYPE_MEM.rawKeys = rawKeys;
      ETYPE_MEM.ok = true;
    } else {
      // 没拿到一条就**不算缓存命中**：下次调用直接重试，不用等 10 分钟。
      ETYPE_MEM.list = [];
      ETYPE_MEM.ok = false;
    }
    // 持久快照 best-effort：写失败不阻断（customers 校验会退回「放行+提示」）
    try { await writeEtypeSnapshot(out, { rows: rows, rawKeys: rawKeys }); } catch (e) { /* 忽略 */ }
  }
  return { list: out, from: 'erp', rows: rows, rawKeys: rawKeys, complete: complete, pages: pages, ms: Date.now() - t0 };
}

// 经手人候选的**本地兜底源**：从已绑定的客户档案里聚合「用过的经手人」。
// 🚨 背景（2026-10-19 直连 ERP 实测）：本 ERP 账套通过 GetPagerData 查 basetype='e' 恒 0 行
//    （同接口下 a/b/c/d/k/m/p/s/v/w 十类档案全部正常返回，units 1..60、空 units、
//      tree/displaystop、vchetype/ealltypemode 等 modeName 全试过）—— 不是列名问题，
//    是**这个账号读不到职员档案**（无查看权限，或账套里就没建职员）。
//    但客户档案的 `definput` 能读到（如 00002），说明 ERP 里确实有这些职员编号。
//    所以弹层不再只靠职员表：读不到时退回「客户档案上用过的编号+姓名」，
//    候选仍然全部来自真实 ERP 数据，不给人手填的机会（填错=业绩算错人）。
async function listEtypesFromLocal() {
  const out = [];
  const seen = {};
  let skip = 0;
  for (let page = 0; page < 20; page++) {
    let rows = [];
    try {
      const r = await db.collection('customers')
        .orderBy('_id', 'asc').skip(skip).limit(100).get();
      rows = (r && r.data) || [];
    } catch (e) { break; }
    if (!rows.length) break;
    rows.forEach(function (c) {
      const id = String((c && c.erpEtypeid) || '').trim();
      if (!id || id === '0' || seen[id]) return;
      seen[id] = 1;
      out.push({
        etypeid: id,
        etypeName: String((c && c.erpEtypeName) || '').trim(),
        stop: 0,
        from: 'local'
      });
    });
    skip += rows.length;
    if (rows.length < 100) break;
    if (out.length >= 200) break;   // 安全阀：经手人不会有几百个
  }
  out.sort(function (a, b) { return String(a.etypeid).localeCompare(String(b.etypeid)); });
  return out;
}

// 经手人编号是否合法（存在于 ERP 职员表）。返回 { ok, reason }——
// 调用方决定是「拒绝保存」还是「放行但警告」，这里只如实判。
//
// 🚨 opts.offline = true（2026-11-03 起开单链路一律用它）：**只读本地数据，不连 ERP**。
//    原因见 fetchEtypeList 顶部：全表扫描在开单前面可能吃掉 40 秒以上，把整张单拖死。
//    数据来源依次为：进程内缓存 → 持久快照（erpEtypes）。两者都没有时判 unverified（放行），
//    与「ERP 不可达就放行」的既有口径一致 —— 宁可让 ERP 自己在保存时拒绝，也不在这里猜。
//    ⚠️ 读到列表就仍然严格判：查不到编号 / 已停用，一律拦（这是它存在的意义）。
async function checkEtypeValid(etypeid, cfg, opts) {
  const o = opts || {};
  const id = String(etypeid == null ? '' : etypeid).trim();
  if (!id) return { ok: true, reason: '' };        // 不设经手人是合法状态
  if (id === '0') return { ok: false, reason: '编号 0 无效（ERP 用 0 表示未设置）' };
  let list = [];
  if (o.offline) {
    if (ETYPE_MEM.ok && (Date.now() - ETYPE_MEM.at) < ETYPE_TTL) list = ETYPE_MEM.list || [];
    if (!list.length) {
      try {
        const snap = await readEtypeSnapshot();
        const fresh = snap.updatedAt && (Date.now() - new Date(snap.updatedAt).getTime()) < 7 * 24 * 3600 * 1000;
        if (fresh && snap.list.length) list = snap.list;
      } catch (e) { /* 快照读不到：按 unverified 放行 */ }
    }
    if (!list.length) return { ok: true, reason: 'unverified' };
    const h = list.find(function (e) { return e.etypeid === id; });
    if (!h) return { ok: false, reason: '管家婆职员表里没有编号 ' + id + ' 的职员（请从职员列表选择，不要手填）' };
    if (h.stop) return { ok: false, reason: '职员 ' + (h.etypeName || id) + '（' + id + '）在管家婆里已停用，请换一位在职职员' };
    return { ok: true, reason: '', name: h.etypeName };
  }
  try {
    list = (await fetchEtypeList(cfg, false)).list || [];
  } catch (e) { /* ERP 不可达：由调用方兜底，这里判「未知」 */ }
  if (!list.length) return { ok: true, reason: 'unverified' };
  const hit = list.find(function (e) { return e.etypeid === id; });
  if (!hit) return { ok: false, reason: '管家婆职员表里没有编号 ' + id + ' 的职员（请从职员列表选择，不要手填）' };
  if (hit.stop) return { ok: false, reason: '职员 ' + (hit.etypeName || id) + '（' + id + '）在管家婆里已停用，请换一位在职职员' };
  return { ok: true, reason: '', name: hit.etypeName };
}

// 「这张单该算谁的业绩」——按客户解析经手人编号。
// 全部来自**本地数据库读**（不出网，不占云函数那 3 秒预算）：
//   ① 订单上的客户快照 forCustomer.erpEtypeid（建单时快照，最准，订单冻结那一刻的口径）
//   ② 客户档案 customers[customerId].erpEtypeid（老单没有快照 / 档案后来补绑了）
//   ③ 普通单（客户自己下单）：erpCustomers[下单人 openid].erpEtypeid
// 值来自 ERP 客户档案，在**绑定 ERP 客户时**由 verifyCustomer / 一键匹配读回并存下。
async function resolveCustomerEtypeid(o) {
  // 🚨 '0' = ERP「没设经手人」：旧版同步可能已把 '0' 记进库里（2026-10-14 实测），
  //    重跑同步清掉之前，读侧必须把它当「没有」——否则每张单都带一个假经手人 '0'。
  const realEtype = (v) => { const s = String(v == null ? '' : v).trim(); return s && s !== '0' ? s : ''; };
  const fc = o.forCustomer || null;
  if (fc && realEtype(fc.erpEtypeid)) {
    return { value: realEtype(fc.erpEtypeid), name: String(fc.erpEtypeName || '').trim(), from: 'order' };
  }
  if (fc && fc.customerId) {
    try {
      const r = await db.collection('customers').doc(fc.customerId).get();
      const c = r && r.data;
      if (c && realEtype(c.erpEtypeid)) {
        return { value: realEtype(c.erpEtypeid), name: String(c.erpEtypeName || '').trim(), from: 'customer' };
      }
    } catch (e) { /* 档案读不到就往下走 */ }
  }
  if (!fc && o._openid) {
    try {
      const m = (await db.collection('erpCustomers').where({ _openid: o._openid }).get()).data[0];
      if (m && realEtype(m.erpEtypeid)) {
        return { value: realEtype(m.erpEtypeid), name: String(m.erpEtypeName || '').trim(), from: 'map' };
      }
    } catch (e) { /* 映射表读不到就往下走 */ }
  }
  return { value: '', name: '', from: 'none' };
}

// 客户档案 → 用户映射 / 用户映射 → 客户档案 的双向同步。
// bind=true 覆盖写入；bind=false 只在「档案上现存的正是这条映射」时才清，
// 免得取消 A 客户的映射时把 B 客户的档案一起抹掉。
async function syncProfilesFromMap(openid, company, hit, bind) {
  let list = [];
  try {
    list = await fetchAll(db.collection('customers'), { company: true, linkedOpenid: true, erpName: true, erpBtypeid: true, erpCode: true });
  } catch (e) { return 0; }
  const key = normCustKey(company);
  const wantName = normCustKey(hit.erpName);
  const targets = list.filter((c) => {
    if (openid && c.linkedOpenid && c.linkedOpenid === openid) return true;
    return !!(key && normCustKey(c.company) === key);
  });
  let n = 0;
  for (const c of targets) {
    if (!bind) {
      // 只清「正是这条」的档案
      const same = (wantName && normCustKey(c.erpName) === wantName) ||
        (!wantName && hit.btypeid && c.erpBtypeid === hit.btypeid);
      if (!same) continue;
    }
    const data = bind
      ? {
        erpName: hit.erpName || '', erpCode: hit.erpCode || '', erpBtypeid: hit.btypeid || '',
        // 经手人（业绩归属）跟客户一起落库：绑定时读到什么就存什么
        erpEtypeid: hit.erpEtypeid || '', erpEtypeName: hit.erpEtypeName || '',
        updatedAt: db.serverDate()
      }
      : {
        erpName: '', erpCode: '', erpBtypeid: '',
        // 解绑 ERP 客户时经手人必须一起清：留着会变成「档案已解绑、开单却还把业绩算给旧经手人」
        erpEtypeid: '', erpEtypeName: '',
        updatedAt: db.serverDate()
      };
    try {
      const st = await db.collection('customers').doc(c._id).update({ data: data });
      if (st.stats && st.stats.updated) n++;
    } catch (e) { /* 单条失败不影响其余 */ }
  }
  return n;
}

// 写一条用户映射并同步到客户档案。
// @param cid 客户档案（customers）的 _id。导入/手动建档的客户**没有微信 openid**，
//            只能靠档案 id 精确写；没有 cid 时才退回按公司名匹配（可能命中多条同名档案）。
// 🚨 openid 为空时**绝不写 erpCustomers**：空 openid 会让所有导入客户共用同一条
//    `_openid:''` 映射，后一个把前一个覆盖掉。档案上的 erpBtypeid 才是开单真正读的字段。
async function writeCustomerMap(openid, company, hit, cid) {
  const patch = {
    erpName: hit.erpName || '',
    erpCode: hit.erpCode || '',
    btypeid: hit.btypeid || '',
    // 经手人：跟着客户一起落库（详见 pickHandler/handler 段注释）。
    // 开单时按 forCustomer → 客户档案 → 映射表 的顺序取，谁都不必手填。
    erpEtypeid: hit.erpEtypeid || '',
    erpEtypeName: hit.erpEtypeName || ''
  };
  let profiles = 0;

  // ① 先按档案 id 精确写入（导入客户的唯一可靠路径）
  if (cid) {
    try {
      const st = await db.collection('customers').doc(cid).update({
        data: {
          erpName: patch.erpName, erpCode: patch.erpCode, erpBtypeid: patch.btypeid,
          erpEtypeid: patch.erpEtypeid, erpEtypeName: patch.erpEtypeName,
          updatedAt: db.serverDate()
        }
      });
      if (st.stats && st.stats.updated) profiles += 1;
    } catch (e) { /* 单条失败不影响其余 */ }
  }

  // ② 有 openid（注册用户）才维护 erpCustomers 映射表
  if (openid) {
    try { await db.createCollection('erpCustomers'); } catch (e) { /* 已存在 */ }
    try {
      const data = Object.assign({}, patch, { updatedAt: db.serverDate() });
      const r = await db.collection('erpCustomers').where({ _openid: openid }).get();
      if (r.data && r.data.length) {
        await db.collection('erpCustomers').doc(r.data[0]._id).update({ data: data });
      } else {
        await db.collection('erpCustomers').add({ data: Object.assign({ _openid: openid }, data) });
      }
    } catch (e) { /* 映射表写失败不阻断档案写入 */ }
  }

  // ③ 同公司名的其余档案一并同步（有 cid 时它也会被这里再覆盖一次，幂等无害）
  profiles += (await syncProfilesFromMap(openid || '', company, patch, true)) || 0;
  return { patch: patch, profiles: profiles };
}

// CheckVchDataNew 的请求体：单据本体外套一层控制字段。
// 字段与默认值严格照 2026-09-29 真实抓包（CheckVchDataNew 顶层 60 字段）——
// 缺字段后端会直接 500 InternalServerError，不报业务错误，因此一个都不能少。
function buildCheckPayload(bill) {
  const billdata = Object.assign({}, bill);
  // 单据本体里这几个字段要跟外层一致，且 vchcode 用 0 表示"新单"
  billdata.vchcode = '0';
  billdata.hightauditstatus = '0';
  billdata.billopenstate = '1';
  billdata.billsavestate = '3';
  billdata.draft = '0';
  billdata.userid = '00001';
  // 校验接口的明细行比保存多 3 个字段（pjobmancode / sdate / stablename），必须补齐；
  // 而这 3 个字段**绝不能出现在保存报文里**（会致「保存失败，请稍后重试。」），
  // 所以统一在这里补，明细模板保持 82 字段（见 detailRow / toCheckDetail 注释）。
  if (Array.isArray(billdata.details)) billdata.details = billdata.details.map(toCheckDetail);
  if (billdata.vsfdata && typeof billdata.vsfdata === 'object') {
    // vsfdata 里的 nvchcode 是"下一个可用单据号"，新单填 0 交给 ERP 自己编号
    billdata.vsfdata = Object.assign({}, billdata.vsfdata, { nvchcode: 0, nvchtype: bill.vchtype });
  }
  return {
    billdata: billdata,
    savepplist: null,
    createfromvchtype: 0,
    fromestimate: 0,
    isinigj: 0,
    userid: '00001',
    hightauditstatus: 0,
    draft: 0,
    ismodi: 0,
    billsavestate: 3,
    billopenstate: 1,
    vchcode: 0,
    bakvchcode: 0,
    oldvchcode: 0,
    vchtype: bill.vchtype,
    checkmode: 0,
    producttrade: 0,
    atypeid: bill.atypeid || '',
    // 校验单里的经手人跟着单据本体走：单据没带就传空，
    // 绝不能在这层兜一个写死的编号（校验用的人一旦和实际保存的人不是同一个，会误判）
    etypeid: bill.etypeid || '',
    btypeid: bill.btypeid,
    wtypeid: bill.wtypeid || '',
    wgtypeid: bill.wgtypeid || '',
    gatherbtypeid: null,
    dtypeid: null,
    deptid: '00001',
    projectid: bill.projectid || '00001',
    ktypeid: bill.ktypeid || '00001',
    pmtypeid: bill.pmtypeid || '',
    number: bill.number,
    lsretail: 0,
    ispos: 0,
    vipcardid: 0,
    savecardid: 0,
    vipdiscount: 0,
    gathertotal: 0,
    preferentotal: 0,
    retaildlyorder: 0,
    bakdlyorder: 0,
    outputdata: null,
    returnvalue: 0,
    ndxreturn: 0,
    feebtype: '',
    feepaytotal: 0,
    feeatypeid: null,
    macaddress: bill.macaddress || 'FA163EDF50C7',
    retailvchcode: 0,
    invoicemode: 0,
    colrowno: 0,
    areterrflag: '',
    areterrfromvchtype: 0,
    areterrfromvchcode: 0,
    areterrfromdlyorder: 0,
    retmsg: '',
    // 要跑哪几项校验，照抄 ERP 默认值
    checkmodes: '507,508,509,512,513,515,516,523,524,526,0',
    fcrate: 1,
    fctypeid: bill.fctypeid || '',
    date: bill.date,
    dealguid: '',
    dealoperid: '',
    dealmode: ''
  };
}

/* ---------------- 撤销已开单（连带删除 ERP 单据） ---------------- */

// 删除 ERP 单据的候选接口。
// ⚠️ 为什么是「候选 + 探测」而不是写死一个：
//   抓包（save.har）只覆盖了「开单」这条链路，服务方法清单
//   hHGrasp/areas/scheme/bill/passVchBill 里**没有**删除正式单据的方法
//   （只有 DeleteSaveDraft 删草稿、PassVch 审核），删除动作在「单据列表页」的服务里，
//   那个页面脚本手上没有。所以这里列出候选，逐个尝试，把「哪个接口被 ERP 接受了」
//   记进日志回传——第一次跑就能把真实接口名测出来，之后固化即可。
//   候选都失败时日志里会明确写出每个接口的 HTTP 状态与ERP 原始报错，便于定位。
// 型号归一化：ERP 的 pusercode 与我们库里的 model 常有「空格 vs 连字符 / 大小写」差异
// （rg s2910、RG-S2910、RG_S2910）。不归一化就会大面积匹配不上，
// 表现为「库存全是未知」，而且极难自查。
//
//⚠️ 空格必须**转成连字符**而不是删掉：删空格会让 'rg eg3220' → 'rgeg3220'，
//   而库里的 key 是 'rg-eg3220'，结果两者永远对不上（这个 bug 真出现过）。
//   连字符、下划线、空格统一成'-'，才是真正能对上号的归一化。
function normModelKey(m) {
  return String(m == null ? '' : m).trim().toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

// 容差归一化：在 normModelKey 基础上再放过「全角→半角」与「. * 当分隔符」。
// ⚠️ 只用于**容差比对**（型号是 ERP 编号/名称的一部分），绝不参与库存键等精确口径——
//    库存快照建键仍走 normModelKey，改口径会让已映射产品的库存全部错位。
function normModelLoose(m) {
  let s = String(m == null ? '' : m);
  // 全角字符 → 半角（ERP 里 ACC4015J 有可能存成 ＡＣＣ4015J）
  s = s.replace(/[\uff01-\uff5e]/g, function (ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
  });
  return s.trim().toLowerCase()
    .replace(/[\s_*.]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

// 🚨 型号 ↔ ERP 商品 的容差匹配（2026-10-18 用户要求：「用小程序里的商品型号对应 ERP 内的商品编号」）。
// 为什么需要：旧逻辑只认「归一化后完全相等」，而 ERP 商品编号常带品牌前缀（SW-ACC4015J）、
// 商品名称常带描述（胜为 ACC4015J 六类网线）——型号是其中一个完整 token，人一眼就知道是同一个，
// 旧逻辑却全部判「对不上」，用户看到的就是「非常多映射不成功」。
// 三级优先：exact（完全相等，原行为）→ code（型号是 ERP **商品编号**的一部分）→ name（型号是 ERP 名称的一部分）。
//   用户明确要「型号对应商品编号」，所以编号包含优先于名称包含。
// 🚨 防误配四道闸（项目铁律：错配一次，以后每张单都开错货，而且错得很安静）：
//   ① 型号实心长度 ≥4（挡 "RCB"→"RCB-1100" 这类过短候选）；
//   ② 边界：型号前后必须是非字母数字（挡 "ABC-1"→"ABC-1234"、"LC-2250C"→"LC-2250CX" 续接误配）；
//   ③ 同级多个命中取「最短」且必须唯一（同长不同值 = 有歧义，不猜）；
//   ④ 结果带 matchType 落库（exact / code / name），界面可标注「容差」供人工复核——绝不悄悄映射。
function matchErpHit(hits, model) {
  const want = normModelKey(model);
  const solid = String(model == null ? '' : model).replace(/[^0-9a-zA-Z\u4e00-\u9fff]/g, '');
  if (!want || solid.length < 4) return null;
  const list = (hits || []).filter(function (h) { return h && (h.code || h.name); });
  if (!list.length) return null;
  // ① 归一化完全相等（原行为，最安全）
  const exact = list.find(function (h) {
    return normModelKey(h.code) === want || normModelKey(h.name) === want;
  });
  if (exact) return { hit: exact, matchType: 'exact' };
  // ② 编号包含：型号是 ERP 商品编号的一部分（品牌前缀/后缀等）
  const byCode = pickContained(list, model, 'code');
  if (byCode) return { hit: byCode, matchType: 'code' };
  // ③ 名称包含：型号是 ERP 商品名称的一部分（"胜为 ACC4015J 六类网线" 这类）
  const byName = pickContained(list, model, 'name');
  if (byName) return { hit: byName, matchType: 'name' };
  return null;
}

// 从 hits 里挑「字段值以边界包含型号」的那一个；同长并列不同值（有歧义）返回 null
function pickContained(hits, model, field) {
  const cand = normModelLoose(model);
  if (!cand) return null;
  // 🚨 名称容差只认「像型号」的字符串：型号超长（>40 字）说明这一列根本不是型号，
  //    而是导入时错位进来的参数描述。实测有 7 条这种脏数据被「名称包含」全塞给了
  //    同一个电源适配器（XS12-050100L）—— 这种映射一旦落库，以后每张单都开错货。
  if (field === 'name' && cand.length > 40) return null;
  const cont = /[0-9a-zA-Z]/;   // 仅字母数字算「续接」；中文/连字符/首尾都算边界
  const passed = hits.filter(function (h) {
    const v = normModelLoose(h[field] || '');
    if (!v) return false;
    const idx = v.indexOf(cand);
    if (idx < 0) return false;
    const before = idx > 0 ? v.charAt(idx - 1) : '';
    const after = idx + cand.length < v.length ? v.charAt(idx + cand.length) : '';
    if (before && cont.test(before)) return false;
    if (after && cont.test(after)) return false;
    return true;
  });
  if (!passed.length) return null;
  const vals = passed.map(function (h) { return normModelLoose(h[field]); });
  const minLen = Math.min.apply(null, vals.map(function (v) { return v.length; }));
  const shortest = vals.filter(function (v) { return v.length === minLen; });
  const uniq = {};
  shortest.forEach(function (v) { uniq[v] = 1; });
  if (Object.keys(uniq).length > 1) return null;   // 同长不同值 = 有歧义，不猜
  for (let i = 0; i < passed.length; i++) {
    if (normModelLoose(passed[i][field]) === shortest[0]) return passed[i];
  }
  return null;
}

// 「商品名称 ↔ ERP 商品编号」候选：products.model 存的可能是长商品名
// （"胜为六类网线 ACC4015J 305米"），拿整串去 ERP 搜大概率搜不回来 —— 必须先从名称里
// 抽出型号码段（ACC4015J）再搜、再比。返回最多 3 个候选：原文优先（纯型号场景一次命中，
// 不多跑 ERP 往返），其次按型号码段实心长度降序。
function modelCandidates(model) {
  const raw = String(model == null ? '' : model).trim();
  const out = [];
  if (raw) out.push(raw);
  const segs = raw.match(/[A-Za-z0-9][A-Za-z0-9\-_.]*/g) || [];
  const scored = [];
  segs.forEach(function (s) {
    const t = String(s).replace(/^[._\-]+|[._\-]+$/g, '');
    const solid = t.replace(/[^0-9a-zA-Z]/g, '');
    if (solid.length >= 4) scored.push({ t: t, n: solid.length });   // 实心长度≥4：挡 RCB / A-1 这类
  });
  scored.sort(function (a, b) { return b.n - a.n; });               // 越完整的型号段越可信
  for (let i = 0; i < scored.length; i++) {
    if (out.indexOf(scored[i].t) < 0) out.push(scored[i].t);
    if (out.length >= 2) break;      // 最多 2 个候选（原文 + 最长型号段）：控 ERP 往返次数
  }
  return out;
}

// 拿一个 model（可能是长商品名）去 ERP 查并做三级匹配。
// 依次用候选搜：原文 → 型号码段；任一候选命中即返回，避免多余的 ERP 往返。
// 返回 { hit, matchType, cand } 或 null；查询异常向上抛（由调用方计入失败）。
async function findErpHit(cfg, model) {
  const cands = modelCandidates(model);
  let lastErr = null;
  for (let i = 0; i < cands.length; i++) {
    let hits = [];
    try {
      hits = await queryArchive(cfg, 'p', cands[i]);
    } catch (e) {
      lastErr = e;
      continue;                      // 单个候选查询失败不致命，换下一个候选
    }
    const mm = matchErpHit(hits, cands[i]);
    if (!mm || !mm.hit || !mm.hit.ptypeid) continue;
    // 与 matchInIndex 同口径：抽出来的片段不认「名称包含」（太松，会配到不相干的商品上）
    if (i > 0 && mm.matchType === 'name') continue;
    return { hit: mm.hit, matchType: mm.matchType, cand: cands[i] };
  }
  if (lastErr) throw lastErr;
  return null;
}

// =====================================================================
// ERP 商品档案「全量索引」——把匹配从「逐个搜」改成「一次拉全、本地比」
// =====================================================================
// 🚨 为什么必须换（2026-10-19 实测）：
//   ① 逐型号去 ERP 搜索 = 每个型号 1~3 次出网。胜为清单有 2615 个型号，
//      接力任务一步只处理一个，跑一个多小时也跑不完 —— 用户看到的「改了很多遍
//      还是一直有未映射」，本质是**根本没跑完**，不是匹配规则不对。
//   ② 「搜不到」时无法区分两件完全不同的事：ERP 里真没这个商品 / 有但没匹配上。
//      实测 ERP 商品档案总共只有 1890 条，其中名称带「胜为」的 649 条；
//      而清单有 2615 个型号 —— 大批型号在 ERP 里**根本不存在**，再怎么改匹配都无解。
//   ③ 反过来，先整份拉下来（1890 条 ≈ 5 页）存索引，匹配全在内存做：
//      5 次出网解决全部，且能明确报出「ERP 里没有」的型号清单。
// 🚨 索引是**只读缓存**：绝不写 ERP，只读商品档案。
const GIDX_COL = 'erpGoodsIndex';
const GIDX_CHUNK = 400;              // 每个分片文档 400 行（≈40KB，远低于单文档上限）
const GIDX_TTL = 6 * 60 * 60 * 1000; // 6 小时内复用（商品档案不是高频变动）

async function ensureGidxCol() { try { await db.createCollection(GIDX_COL); } catch (e) { /* 已存在 */ } }

// 拉第 chunkNo 个分片并落库。分片按「行号」切，不按页切：
// 每页最多 200 条（ERP 上限），400 行 = 2 页。
async function goodsIndexStep(cfg, chunkNo) {
  const PAGE = 200;
  const start = chunkNo * GIDX_CHUNK;
  const rows = [];
  let total = 0;
  for (let off = 0; off < GIDX_CHUNK; off += PAGE) {
    const page = await queryArchive(cfg, 'p', '', { skip: start + off, count: PAGE });
    total = Number(page.itemCount) || total;
    page.forEach(function (g) {
      if (!g || !g.ptypeid) return;
      // 名称截 60 字：只用于容差比对，全名对匹配无增益，却会把索引撑大一倍
      rows.push({ p: g.ptypeid, c: String(g.code || ''), n: String(g.name || '').slice(0, 60) });
    });
    // 越界页 ERP 返回 Success=true + 0 条（不能只看「本页满没满」）
    if (page.length < PAGE) break;
  }
  await ensureGidxCol();
  await db.collection(GIDX_COL).doc('c' + chunkNo).set({ data: { rows: rows, at: db.serverDate() } });
  const done = rows.length < GIDX_CHUNK;
  if (chunkNo === 0) {
    // 重建第一片时先清掉旧 meta：中途中断不会留下「看起来完整、其实只有几片」的假索引
    try { await db.collection(GIDX_COL).doc('meta').remove(); } catch (e) { /* 本来就没有 */ }
  }
  if (done) {
    await db.collection(GIDX_COL).doc('meta').set({ data: { chunks: chunkNo + 1, total: total, at: db.serverDate() } });
  }
  return { done: done, chunk: chunkNo, next: done ? -1 : chunkNo + 1, rows: rows.length, total: total };
}

// 读回整份索引。meta 不存在 = 还没建过（返回 null，调用方退回逐型号搜索）
async function loadGoodsIndex() {
  let meta = null;
  try { meta = (await db.collection(GIDX_COL).doc('meta').get()).data; } catch (e) { return null; }
  if (!meta || !meta.chunks) return null;
  const rows = [];
  for (let i = 0; i < meta.chunks; i++) {
    try {
      const d = (await db.collection(GIDX_COL).doc('c' + i).get()).data;
      (d && d.rows ? d.rows : []).forEach(function (r) { if (r && r.p) rows.push(r); });
    } catch (e) { /* 单块缺失就少几行，不影响其它块 */ }
  }
  if (!rows.length) return null;
  return { hits: rows.map(function (r) { return { ptypeid: r.p, code: r.c, name: r.n }; }), total: meta.total || rows.length, at: meta.at };
}

// 在整份索引里给一个型号找 ERP 商品（纯内存，零 ERP 往返）。
// 复用 matchErpHit 的三级匹配与四道防误配闸，口径与逐型号搜索完全一致。
function matchInIndex(hits, model) {
  const cands = modelCandidates(model);
  for (let i = 0; i < cands.length; i++) {
    const mm = matchErpHit(hits, cands[i]);
    if (!mm || !mm.hit || !mm.hit.ptypeid) continue;
    // 从长文本里抽出来的型号段（i>0）只接受「完全一致 / 编号包含」。
    // 🚨 名称包含对片段太松：抽出 "DC5.5" 这类片段会命中一堆电源适配器 ——
    //    实测有 7 条脏数据（型号列其实是参数描述）被全部配到同一个电源型号上，这种错配会写进每张单。
    if (i > 0 && mm.matchType === 'name') continue;
    return { hit: mm.hit, matchType: mm.matchType, cand: cands[i] };
  }
  return null;
}

// 统一取命中：有索引走内存（快 60 倍），没有就退回逐型号搜 ERP（老行为，保证不断档）
async function resolveGoodsHit(cfg, indexHits, model) {
  if (indexHits && indexHits.length) return matchInIndex(indexHits, model);
  return await findErpHit(cfg, model);
}

// 写映射：一次 where().update() 到位，updated=0 才 add（比 get+update 少一次往返）。
// 🚨 patch 带 updatedAt（serverDate）→ 已存在的行必然产生更新，
//    不会被误判成「不存在」而重复插入一条同 model 的映射（重复映射 = 开单取错 ptypeid）。
async function upsertGoodsMap(m, mm) {
  const patch = {
    ptypeid: mm.hit.ptypeid, erpCode: mm.hit.code || m, matchType: mm.matchType,
    matchCand: mm.cand || m,        // 实际命中所用的候选词，方便人工复核「容差」来源
    erpMissing: false, erpMissingAt: null,
    updatedAt: db.serverDate()
  };
  let n = 0;
  try {
    const st = await db.collection('erpGoods').where({ model: m }).update({ data: patch });
    n = (st && st.stats && st.stats.updated) || 0;
  } catch (e) { n = 0; }
  if (!n) {
    const added = await db.collection('erpGoods').add({ data: Object.assign({ model: m }, patch) });
    if (!added || !added._id) throw new Error('写入映射表失败（未返回 _id）');
  }
  // 映射变了 → 「编号→model」反查表必须重算（否则新映射的型号要等 2 小时才出库存）
  invalidateErpMap();
}

// 记「ERP 里没有这个商品」：不写这个标记，每次同步都会把这几千个型号重新查一遍，
// 永远收敛不了（用户看到的就是「点了也没变化」）。标了之后可以跳过，
// 并且商品映射页能把它显示成「ERP 无此商品」而不是含糊的「未映射」。
async function markGoodsMissing(m) {
  try {
    const patch = { erpMissing: true, erpMissingAt: db.serverDate(), matchType: 'none' };
    const st = await db.collection('erpGoods').where({ model: m }).update({ data: patch });
    const n = (st && st.stats && st.stats.updated) || 0;
    if (!n) await db.collection('erpGoods').add({ data: Object.assign({ model: m }, patch) });
  } catch (e) { /* 标记失败不影响本次结果，下次会重试 */ }
}

// 构造「ERP 编号(pusercode) → 我们的 model」反查表，供库存快照按 model 建键。
//
// 🚨🚨 v1.5.72（2026-12-10 数据库读请求超限）：这份表原来在**每推进一页库存时都重翻一遍
//    erpGoods 全表**（fetchAll 分页，1867 条 ≈ 19 次读）。一轮同步 10 页 = 190 次读，
//    定时 12 轮/天 ≈ 2300 次读/天；前端接力刷新时每页也各翻一遍 —— 这是「数据库读请求数」
//    被放大的第一大来源（套餐 20 万次调用额度就是被读请求烧光的）。
//    表的内容只跟 erpGoods 映射有关：改映射时由 upsertGoodsMap 显式失效，
//    所以可以安全缓存 —— 内存一份（热容器命中最快）+ erpStock/erpMapIndex 一份小文档
//    （约 50KB，冷容器 1 次读，替代 19 次全表读）。
const ERP_MAP_DOC_ID = 'erpMapIndex';
const ERP_MAP_TTL = 2 * 60 * 60 * 1000;   // 2 小时：映射最大陈旧 2 小时（改映射时会立即失效）
let _erpMapCache = null;      // { codeToModel, mapped, at }
let _erpMapAt = 0;
let _erpMapNeedRebuild = false;
let _erpMapStaleMarked = false;   // 本容器是否已把持久化文档标记失效（批量写映射时只标一次）

// 映射写入口调用：下次取表必须重扫，且**必须让别的容器也知道**。
// 🚨 v1.5.74：原实现只清本容器的内存变量，持久化文档原封不动 ——
//    别的容器（尤其定时任务那个）读到仍是旧文档、at 还是新鲜的，于是继续用旧映射，
//    最长 2 小时内「刚配好映射的型号不出库存」。注释里承诺的「改完立刻生效」并不成立。
//    现在顺带把文档 at 置 0：读侧见 at=0 判不新鲜 → 重建；重建成功后再把标志复位。
function invalidateErpMap() {
  _erpMapCache = null;
  _erpMapAt = 0;
  _erpMapNeedRebuild = true;
  if (_erpMapStaleMarked) return;      // 一次批量写可能调几百次，只标一次
  _erpMapStaleMarked = true;
  // update 对不存在的文档是**静默 0 行**（不报错）：正好，没文档时读侧本来也走重建
  try {
    Promise.resolve(db.collection('erpStock').doc(ERP_MAP_DOC_ID).update({ data: { at: 0 } }))
      .catch(function () { /* 文档不存在 / 写失败：不影响，读侧会重建 */ });
  } catch (e) { /* 同步 throw 兜住 */ }
}

// 从缓存文档判「能不能直接命中」。任何可疑迹象一律返回 null → 走重建。
// 🚨 空表绝不算命中：一旦把空映射当有效缓存，所有「ERP 编号→型号」的键都没了，
//    前端按 model 查库存全部落空 —— 表现就是「全站已映射型号的库存突然全部消失」。
function erpMapFromDoc(d, now) {
  if (!d || !d.map || typeof d.map !== 'object') return null;
  const at = Number(d.at) || 0;
  if (!at || (now - at) >= ERP_MAP_TTL) return null;
  const codeToModel = d.map;
  const n = Object.keys(codeToModel).length;
  if (!n) return null;
  // 文档自述有 n 条、实际只剩不到八成 = 这份文档被截断写过，不能信
  if (Number(d.n) > 0 && n < Number(d.n) * 0.8) return null;
  const mapped = (d.mapped && typeof d.mapped === 'object' && Object.keys(d.mapped).length)
    ? d.mapped
    : mappedFromCodeToModel(codeToModel);   // 老文档没有 mapped 字段 → 就地反推，不必重建
  return { codeToModel: codeToModel, mapped: mapped, at: at };
}

// 从「编号→型号」反推「已映射型号集合」：
// 口径与原来的 mapped 完全一致（凡有 erpCode/ptypeid 的 model 才算映射成功）。
function mappedFromCodeToModel(c2m) {
  const out = {};
  Object.keys(c2m || {}).forEach(function (k) {
    const m = c2m[k];
    if (m) out[normModelKey(m)] = true;
  });
  return out;
}

// 取映射表（唯一入口）。返回 { codeToModel, mapped, at, degraded }：
//   degraded=true 表示「这次没读到映射表」，调用方必须**如实失败**而不是拿空表继续
//   （空 mapped 会被前端当成「所有商品都未映射」，满屏标红，比慢更糟）。
async function loadErpMap(force) {
  const now = Date.now();
  if (!force && _erpMapCache && (now - _erpMapAt) < ERP_MAP_TTL) {
    return Object.assign({}, _erpMapCache, { degraded: false });
  }
  // ① 缓存文档：1 次读替代 19 次全表读（冷容器也走这条）
  if (!force && !_erpMapNeedRebuild) {
    try {
      const d = (await db.collection('erpStock').doc(ERP_MAP_DOC_ID).get()).data;
      rdInc(1);
      const hit = erpMapFromDoc(d, now);
      if (hit) {
        _erpMapCache = hit;
        _erpMapAt = hit.at;
        return Object.assign({}, hit, { degraded: false });
      }
    } catch (e) { /* 还没有缓存文档 → 走重建 */ }
  }
  // ② 重建：整条库存链路上**唯一**还会翻 erpGoods 全表的地方
  // 🚨 v1.5.74：读失败绝不能当「映射表是空的」缓存下来。
  //    原写法把 fetchAll 的异常吞成 out={}，然后照样 at=now 落盘 ——
  //    一次网络抖动就毒化 2 小时：所有「编号→型号」键消失，前端按 model 取库存全落空，
  //    用户看到的是「库存原来好好的，忽然所有型号都没数字了」，而重试也没用（缓存写着呢）。
  let goods = null;
  let readErr = '';
  try {
    goods = await fetchAll(db.collection('erpGoods'), {});
  } catch (e) {
    goods = null;
    readErr = (e && e.message) || String(e);
  }
  if (!goods) {
    _erpMapCache = null;    // 失败结果不进缓存：下次调用必须重试
    _erpMapAt = 0;
    return { codeToModel: {}, mapped: {}, at: 0, degraded: true, errMsg: readErr || '映射表读取失败' };
  }
  const c2m = {};
  const mapped = {};
  (goods || []).forEach(function (g) {
    const m = (g.model || '').trim();
    const code = (g.erpCode || g.ptypeid || '').toString().trim();
    const ck = normModelKey(code);
    if (m && ck) {
      c2m[ck] = m;
      mapped[normModelKey(m)] = true;   // 有编号才算「映射成功」，与 stockAll 原口径一致
    }
  });
  const n = Object.keys(c2m).length;
  if (!n) {
    // erpGoods 里一条可用映射都没有 = 从没配过（正常态）。**不落盘**：
    // 若此时真有一份旧缓存文档，用空表覆盖它等于把历史映射全抹掉。
    _erpMapCache = null;
    _erpMapAt = 0;
    _erpMapNeedRebuild = false;
    return { codeToModel: {}, mapped: {}, at: now, degraded: false, empty: true };
  }
  _erpMapCache = { codeToModel: c2m, mapped: mapped, at: now };
  _erpMapAt = now;
  _erpMapNeedRebuild = false;
  _erpMapStaleMarked = false;    // 新文档写好后，下次失效要重新标记
  // ③ 回写缓存文档：写不进去不影响本次结果（下次重建一次而已）
  // 🚨 建集合与写文档**必须各自独立 try**（v1.5.73 的教训：集合已存在必抛，
  //    放在同一个 try 里会把后面的 set 一起跳过 → 缓存文档永远写不进去）。
  await ensureColl('erpStock');
  try {
    await db.collection('erpStock').doc(ERP_MAP_DOC_ID).set({
      data: { map: c2m, mapped: mapped, at: now, n: n }
    });
  } catch (e) { /* 忽略 */ }
  return { codeToModel: c2m, mapped: mapped, at: now, degraded: false };
}

// 兼容旧调用点（只关心「编号→型号」那些）
async function loadErpCodeToModel(force) {
  const r = await loadErpMap(force);
  return r.codeToModel || {};
}

// 库存快照建键：除按 ERP 编号(pusercode) 建键外，若 erpGoods 里有「编号→我们的 model」映射，
// 额外按 normModelKey(model) 建一个键。这样前端列表（按我们库里的 model 取库存）能精确命中，
// 修复「映射成功的产品型号抓到的 ERP 库存全是错/0」——根因是快照键(pusercode)与前端查键(model)不一致。
function buildStockMap(list, erpCodeToModel) {
  const map = {};
  list.forEach(function (g) {
    const raw = (g.code || g.name || '').toString().trim();
    if (!raw) return;
    const key = normModelKey(raw);
    const rec = { qty: Number(g.stock) || 0, code: g.code || '', name: g.name || '', unit: g.unit || '' };
    map[key] = rec;
    if (erpCodeToModel && erpCodeToModel[key]) {
      const mk = normModelKey(erpCodeToModel[key]);
      if (!map[mk]) map[mk] = rec;
    }
  });
  return map;
}

// 🚨 2026-10-14 实证：删单链路全部取自 ERP 前端源码（不再是猜测）——
//   控制器 Areas/DataQuery/Views/Buy/BuyAndSaleOrderDlyQuery.js 的 doBillDelete +
//   服务代理 hHGrasp/areas/dataQuery/buy/buyAndSaleOrderDlyQuery（svc4 抓取件）。
//   真实链路：GetAuditState → CanChangeOrder(dealtype:'del') → CanModiOrderBill
//   → DeleteDlyOrderForm（删单本体，query 传参，返回 0 = 成功）。
// ⛔ 最高级禁令（2026-10-14 用户明令）：**严禁红冲任何数据**。同一服务里有红冲方法，
//   任何情况下不得调用；守门 Claw/check-erp-red-ban.js 剥注释后断言全文件零引用。
const DQ_ORDER_SVC = 'hHGrasp/areas/dataQuery/buy/buyAndSaleOrderDlyQuery';
const DELETE_CANDIDATES = [DQ_ORDER_SVC + '/DeleteDlyOrderForm'];

/* ---------------- 接口清单探测（只读） ---------------- */
// 🚨 为什么要有它：DELETE_CANDIDATES 是**猜**出来的（抓包只覆盖了开单链路），
//   实测四个全被 ERP 以 HTTP 500 拒绝 —— 500 在本项目已踩过一次，根因就是
//   「接口路径/请求体结构不对」而非业务拒绝（CheckVchDataNew 结构错就是裸 500）。
//   继续猜名字是撞大运，正确做法是**让 ERP 自己把方法清单交出来**。
//
// 钥匙：GET /yunerp362557/api/VanGoServiceProxies/Get?name=<服务名>
//   返回该服务下的全部方法名与 URL。这是**纯读取**，不写任何单据、不触发风控，
//   比拿生产账号反复试删安全得多（红线：绝不用真实账号做错误尝试）。
//
// 服务名也是猜的，但「服务」比「方法」少得多，而且猜错只是 HTTP 4xx 空转，零副作用。
const PROBE_SERVICES = [
  'hHGrasp/areas/scheme/bill/passVchBill',
  'hHGrasp/areas/scheme/bill/billWeb',
  'hHGrasp/areas/scheme/bill/vchList',
  'hHGrasp/areas/scheme/bill/billList',
  'hHGrasp/areas/scheme/bill/vchBillList',
  'hHGrasp/areas/scheme/bill/billManage',
  'hHGrasp/areas/scheme/bill/saleOrder'
];

// 「删除/作废/撤销」语义关键词（中英都覆盖：管家婆部分接口用中文拼音或中文名）
const DEL_WORD = /(del|delet|cancel|abandon|remove|void|作废|删除|撤销|红冲|弃审|反审)/i;

function collectStrings(node, out, depth) {
  if (depth > 6 || node == null) return;
  if (typeof node === 'string') { out.push(node); return; }
  if (Array.isArray(node)) {
    node.forEach(function (v) { collectStrings(v, out, depth + 1); });
    return;
  }
  if (typeof node === 'object') {
    Object.keys(node).forEach(function (k) { collectStrings(node[k], out, depth + 1); });
  }
}

// 抽标识符的公共路。🚨 两条路必须都走，缺一条就会「明明有东西却什么都抽不到」：
//   ① JSON 响应 → 递归取所有字符串；
//   ② 原始文本（JS 源码 / HTML）→ 正则扫标识符与路径。
// 2026-10-14 第一版诊断实测：服务清单端点返回的不是 JSON，
// extractMethodNames 只走了 ① → 两个服务都抽到 0 个标识 → 日志只剩
// 「（一个都没抽到）」，排查信息量为零，白跑一轮。extractDeleteMethods 一直有 ②，
// 偏偏后写的 extractMethodNames 没有 —— 所以抽成公共函数，杜绝再次分叉。
function extractIdentifiers(body) {
  const text = String(body || '');
  const pool = [];
  const j = parseJson(text);
  if (j) collectStrings(j, pool, 0);
  const ids = text.match(/[A-Za-z][A-Za-z0-9_]*(\/[A-Za-z][A-Za-z0-9_]*)*/g) || [];
  ids.forEach(function (t) { pool.push(t); });

  const hits = [];
  const seen = Object.create(null);
  pool.forEach(function (raw) {
    const s = String(raw).trim();
    // 太长/含空格的多半是 URL 或句子，不是方法名
    if (!s || s.length > 90 || /\s/.test(s)) return;
    if (seen[s]) return;
    seen[s] = 1;
    hits.push(s);
  });
  return hits;
}

// 从服务清单响应里抽出「像删除方法」的标识。
function extractDeleteMethods(body) {
  return extractIdentifiers(body).filter(function (s) { return DEL_WORD.test(s); }).slice(0, 40);
}

// 从服务清单响应里抽出**全部**标识（不只删除类）—— 「按单号反查 vchcode」诊断用。
// 与 extractDeleteMethods 同一套抽取逻辑，只是不过 DEL_WORD 滤网：我们要找的是
// 「有没有按单号取单据的方法」，那个方法名里未必带删除关键词。
function extractMethodNames(body) {
  return extractIdentifiers(body).slice(0, 60);
}

// 抽「函数定义名」。服务清单端点若返回 JS 源码，方法多半是 function 声明或
// 对象属性赋值；上面那条全文正则会把几千个标识都捞进来（噪音），函数名才是有效信息。
function extractFunctionNames(body) {
  const text = String(body || '');
  const hits = [];
  const seen = Object.create(null);
  const pats = [
    /function\s+([A-Za-z_$][\w$]*)\s*\(/g,
    /([A-Za-z_$][\w$]*)\s*[:=]\s*function/g,
    /([A-Za-z_$][\w$]*)\s*[:=]\s*async\s+function/g,
    /([A-Za-z_$][\w$]*)\s*[:=]\s*async\s*\(/g,
    /([A-Za-z_$][\w$]*)\s*[:=]\s*\([^)]*\)\s*=>/g
  ];
  for (let pi = 0; pi < pats.length; pi++) {
    const re = pats[pi];
    let m;
    while ((m = re.exec(text))) {
      const s = m[1];
      if (s && s.length > 2 && !seen[s]) { seen[s] = 1; hits.push(s); }
      if (hits.length >= 200) return hits;
    }
  }
  return hits;
}

// 抽「服务方法引用」。ERP 前端调用远程方法时长这样
//（apiPost 的 path 就是「服务/方法」）。JS 包里出现过的方法名是**真实存在**的，
// 比任何猜测都可靠 —— 按单号取单据的方法只要前端调过，就一定会以这个形态出现。
function extractServiceMethods(body) {
  const text = String(body || '');
  const hits = [];
  const seen = Object.create(null);
  const re = /([A-Za-z][\w]*(?:\/[\w]+)*)\/([A-Z][A-Za-z0-9_]{2,60})\b/g;
  let m;
  while ((m = re.exec(text))) {
    const full = m[1] + '/' + m[2];
    if (!seen[full]) { seen[full] = 1; hits.push(full); }
    if (hits.length >= 200) break;
  }
  return hits;
}

// 抽「页面路径」。ERP 是 MVC 页面（已知 Tc/TcBasePage 给档案网格发 guid），
// 单据列表页一定也是某个 Xxx/YyyPage —— 找到它才拿得到**绑定在单据页上**的
// pageRandomGuid（guid 是认页面的，拿档案页的 guid 查单据网格，查不到才正常）。
// (?!\.js)：Scripts/billPage.js 这种 JS 包路径不是页面，排掉它，省得白取一次。
function extractPagePaths(body) {
  const text = String(body || '');
  const hits = [];
  const re = /([A-Za-z][\w]*\/[A-Za-z][\w]*Page)(?!\.js)\b/g;
  let m;
  while ((m = re.exec(text))) {
    if (hits.indexOf(m[1]) < 0) hits.push(m[1]);
    if (hits.length >= 40) break;
  }
  return hits;
}

// 响应体摘录：压掉连续空白后截断。日志里带上一眼就能认出响应是 HTML/JS 还是 JSON。
function snip(s, n) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').slice(0, n || 120);
}

// 递归找「键名含 vch 且值为纯数字」的字段，以「路径.键=值」返回。
// 按单号查存在性的响应若直接带了已存在单据的内部ID，这里会把它揪出来。
function findVchcodeFields(node, path, out, depth) {
  if (depth > 5 || node == null || out.length >= 20) return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) findVchcodeFields(node[i], path + '[' + i + ']', out, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    Object.keys(node).forEach(function (k) {
      const v = node[k];
      if (/vch/i.test(k) && /^\d+$/.test(String(v == null ? '' : v).trim())) {
        out.push((path ? path + '.' : '') + k + '=' + v);
      }
      findVchcodeFields(v, (path ? path + '.' : '') + k, out, depth + 1);
    });
  }
}

// 诊断版本标记：日志**首行与末行**都带它。用户回传日志时一眼可证跑的是哪版云函数，
// 不必再靠「日志格式像不像新版」倒推时间线（2026-10-14 教训：用户 10:12 跑的旧版诊断，
// 回传日志格式与新版完全不同，排查先白花一轮对上传时间）。每次部署 erpApi 同步 +1。
// 🚨 这个版本号跟的是**云函数代码**，不是小程序前端版本 —— 前端 v1.3.21 调到的云函数
//    可能是 v1.3.24（日志里的 DIAG_BUILD 才作数）。2026-10-14 踩过：用户拿 v1.3.21 前端
//    跑出来的日志写着「诊断版本 v1.3.21」，看着像权威、实际云函数早不是那版了，
//    「pickHandler 读到空」被误当成「ERP 真没设」，白排查一轮。
//    规则：**动了经手人链路 / 诊断逻辑就必须升它**，且部署后下份日志才可信。
const DIAG_BUILD = 'v1.3.49';
const DIAG_MARK = function (text) { return '【诊断版本 ' + DIAG_BUILD + '】' + text; };

// 单据反查诊断要查的服务。只用这两个**确认存在**的（IsExistVchNumber 在 billWeb 下、
// SaveBillData/CheckVchDataNew 在 passVchBill 下，都已验证能通），
// 不用 PROBE_SERVICES 里那些猜的名字 —— 诊断要的是确定性，不是再碰一次运气。
const BILL_DIAG_SERVICES = [
  'hHGrasp/areas/scheme/bill/billWeb',
  'hHGrasp/areas/scheme/bill/passVchBill'
];

// 把「方法名」补成完整服务路径，供后续 apiPost 使用。
// 抽出来的可能是纯方法名（DeleteVch），也可能已带路径前缀 —— 统一取最后一段再拼。
function fullApiPath(service, method) {
  const name = String(method || '').split('/').pop();
  return name ? (service + '/' + name) : '';
}

async function fetchServiceMethods(service, cookie) {
  const url = SESSION.base + '/yunerp362557/api/VanGoServiceProxies/Get?name=' + encodeURIComponent(service);
  const r = await request(url, {
    method: 'GET',
    headers: {
      Cookie: cookie,
      'X-Requested-With': 'XMLHttpRequest',
      Referer: SESSION.base + '/yunerp362557/'
    },
    // 2.2 秒掐断：这一步整个调用只有 3 秒预算，挂住 = 整步被杀、日志都没有
    timeout: 2200
  });
  // 🚨 必须把响应体实况（类型/长度/正文）一起带回去：第一版诊断两个服务都抽到
  //    0 个标识，却没记下响应体长什么样，等于白跑 —— 是 404 页、空体还是 JS 源码，
  //    看一眼开头就能分流，不必再猜。
  return {
    status: r.status,
    contentType: (r.headers && (r.headers['content-type'] || r.headers['Content-Type'])) || '',
    length: String(r.body || '').length,
    body: String(r.body || '')
  };
}

// 带预算的 GET：云函数有 3 秒硬上限，前端 JS 包可能好几兆。
// 超过 maxBytes 或 maxMs 就掐断，已拿到的部分照样返回（正则扫前缀也有信息量）。
// 专用 request 而不复用上面的：那个会把整个响应体读完才 resolve，大包必炸。
function fetchWithBudget(urlStr, cookie, maxBytes, maxMs) {
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(urlStr); } catch (e) { reject(new Error('URL 非法：' + urlStr)); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const cap = maxBytes || 2097152;
    const chunks = [];
    let got = 0;
    let done = false;
    let status = 0;
    const finish = function (truncated) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        status: status,
        length: got,
        truncated: !!truncated,
        body: Buffer.concat(chunks).toString('utf8')
      });
    };
    const timer = setTimeout(function () { finish(true); }, maxMs || 2200);
    let req;
    try {
      req = lib.request({
        hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + (u.search || ''), method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/154.0.0.0 Safari/537.36',
          // 🚨 Accept 里**不能出现「星斜星」序列**（三个字符：星号、斜杠、星号）：
          //    守门的注释剥离按「斜杠星」找块注释起点，字符串里出现该序列会把后面
          //    成百行真实代码当成注释吃掉（2026-10-14 真实踩过，见 Claw/check-erp-payload.js
          //    的 stripComments 说明）。宁可少写一个通配类型，也不留这个序列。
          'Accept': 'application/javascript, text/javascript, text/plain',
          Cookie: cookie || ''
        }
      }, function (res) {
        status = res.statusCode;
        res.on('data', function (c) {
          if (done) return;
          got += c.length;
          chunks.push(c);
          if (got > cap) finish(true);
        });
        res.on('end', function () { finish(false); });
        res.on('aborted', function () { finish(true); });
        res.on('error', function () { finish(true); });
      });
    } catch (e) { clearTimeout(timer); reject(e); return; }
    req.on('error', function (e) {
      if (done) return;   // 主动掐断后 socket 会报错，不当失败
      clearTimeout(timer);
      reject(e);
    });
    req.end();
  });
}

// （旧 deletePayload 已删）旧实现按抓包猜的 body 报文 {vchcode, vchtype, isdel, redword}，
// 对四个猜测接口全被 HTTP 500 拒绝。真实接口 DeleteDlyOrderForm 是 **query 传参 + 空 body**，
// 且返回 0 = 成功（不是 Success===true）—— 见下方 deleteErpOrderForm。

// 从 dataQuery 服务的响应里取数值：这类方法在 ERP 前端是直接拿来
// `== 0` / `== -3` / `>= 0` 比较的，服务端可能回裸值，也可能包 {Result:x} / {d:x}，
// 全部兼容；读不出数值统一回 NaN，由调用方按各自门禁口径处理。
function unwrapErpValue(r) {
  if (r == null) return NaN;
  if (typeof r === 'number') return isFinite(r) ? r : NaN;
  if (typeof r === 'string' && r.trim() !== '') { const n = Number(r); if (isFinite(n)) return n; }
  if (typeof r === 'object') {
    if (r.Result !== undefined) { const n = Number(r.Result); if (isFinite(n)) return n; }
    if (r.d !== undefined) { const n = Number(r.d); if (isFinite(n)) return n; }
  }
  return NaN;
}

// 删单前置门禁（三道，全部只读）。idx：0=审核状态 1=执行状态 2=可删状态。
// 逐条对应查询页控制器 doBillDelete 的源码判断，语义与管家婆网页完全一致：
//   ① GetAuditState：网页只在 == 1（审核中）/ == 2（审核完成）时拦 → 其它值放行；
//   ② CanChangeOrder（dealtype:'del'）：-1 已执行 / -2 已完成 / -3 被MRP运算调用 → 拦；
//   ③ CanModiOrderBill（dealtype:'del'）：网页要求 resu >= 0 才继续 → 读不到（NaN）也拦。
// 🚨 这是删生产单据前的门禁：宁可拦住让用户去管家婆手工处理，绝不放过任何读不懂的状态。
// 每次调用只跑一道（1 次 HTTPS 往返），接力任务里每步一道，避开云函数 3 秒上限。
async function erpCancelGate(idx, vchcode, vchtype, cookie) {
  const vc = Number(vchcode), vt = Number(vchtype);
  const fail = function (msg) { return { block: true, reason: msg }; };
  try {
    if (idx === 0) {
      const au = await apiPost(DQ_ORDER_SVC + '/GetAuditState?vchtype=' + vt + '&vchcode=' + vc, {}, cookie);
      const st = unwrapErpValue(au);
      if (st === 1) return fail('订单已经开始审核，不能删除（如需删除请先在管家婆里弃审）。');
      if (st === 2) return fail('订单已经审核完成，不能删除。');
      return { block: false };
    }
    if (idx === 1) {
      const cc = await apiPost(DQ_ORDER_SVC + '/CanChangeOrder', { vchcode: vc, vchtype: vt, dealtype: 'del' }, cookie);
      const cv = unwrapErpValue(cc);
      if (cv === -3) return fail('订单已经被MRP运算调用，不能删除。');
      if (cv === -2) return fail('订单已经完成，不能被删除。');
      if (cv === -1) return fail('订单已经被执行，不能删除。');
      return { block: false };
    }
    // idx === 2
    const cm = await apiPost(DQ_ORDER_SVC + '/CanModiOrderBill', { vchcode: vc, vchtype: vt, dealtype: 'del' }, cookie);
    const mv = unwrapErpValue(cm);
    if (!(mv >= 0)) return fail('订单当前状态不允许删除（CanModiOrderBill=' + (isFinite(mv) ? mv : '无有效返回值') + '）。');
    return { block: false };
  } catch (e) {
    return fail('门禁校验请求失败（' + String((e && e.message) || e).split('\n')[0] + '），已停止删除。');
  }
}

// 真删：DeleteDlyOrderForm?vchcode=&vchtype=（body {}），返回 0 = 删除成功。
// 🚨 最高危动作，调用方必须满足全部前置：
//   ① vchcode 已经 queryVchcodeByBillNo 双重核对（解析 + LoadBill 单号全等）；
//   ② erpCancelGate 三道门禁全部放行；
//   ③ 只允许未审核单据（门禁①已保证）。
// ⛔ 红冲禁令：本函数是撤销开单删单的唯一出口，任何分支不得改调红冲方法。
async function deleteErpOrderForm(vchcode, vchtype, cookie) {
  const path = DQ_ORDER_SVC + '/DeleteDlyOrderForm?vchcode=' + encodeURIComponent(Number(vchcode))
    + '&vchtype=' + encodeURIComponent(Number(vchtype));
  const r = await apiPost(path, {}, cookie);
  return unwrapErpValue(r) === 0;
}

// 按单号反查 ERP 内部单据ID（vchcode）。
// ⚠️ 安全底线（删生产单的高危操作，绝不能有闪失）：
//   只接受「LoadBill 回读单号 === 我们的单号」的那条记录的 vchcode，且必须是纯数字；
//   拿一个对不上的 vchcode 去删单 = 删错生产单据。查不到 / 任何异常都回 ''，绝不抛错。
// 🚨 历史注记（2026-10-14）：反查主链路已改为实证形态（GetNextOrLastVchCode + LoadBill
//   单号全等核对，见下方 queryVchcodeByBillNo）。旧的「网格猜形态」路线对确实存在的单
//   返回 0 行（查询形态问题，不是单据不在），已从反查移除。BILL_GRID_MODES / billGridBody
//   现在**只服务诊断**：probeBill 里保留网格对照查询，把 ERP 原样返回摊开给人看，
//   不再做行匹配（matchBillRow/BILL_NO_KEYS/VCHCODE_KEYS 已删）。
const BILL_GRID_MODES = ['vchsaleorder', 'vchgridsaleorder', 'vchordersale', 'saleorder', 'vchgridsale'];

// 单据网格查询体（诊断对照用）。opts.noFilter：不带任何过滤条件列一遍
// （queryAction=QueryNone，与 queryArchive 拉全量同形态）。
//   诊断用它区分「modeName 本身错」还是「过滤姿势错」—— 2026-10-14 第一版诊断
//   只试了带单号过滤那一种，返回 0 行时两种原因分不开，白跑一轮。
function billGridBody(guid, num, modeName, selectormode, cfg, opts) {
  const o = opts || {};
  const noFilter = !!o.noFilter;
  return {
    pageId: { controllerName: 'tc', actionName: 'tcBasePage', pageRandomGuid: guid, pagerDataSource: 'GridDataSource' },
    gridDataSource: 'GridDataSource',
    first: 0, count: 50,
    pagerQuery: {
      queryAction: noFilter ? 'QueryNone' : 'QueryParams',
      queryParams: {
        filter: noFilter ? '' : num, basetype: '', selectormode: selectormode, parid: '00000', replace: 0, nmode: '0',
        operatorid: '00001', modename: modeName, displaystop: 0, szbtypeid: '', btypeid: '', menid: '',
        mentype: '0', havqty: false, baseunit: '', usedtype: 0, ptypetype: 0, ptypeitem: 0, costmode: -1,
        ktypevalue: (cfg && cfg.ktypeid) || '00001', isweight: '0', pcustom2: 1,
        Qtype: 'List', treeorlist: 'List',
        taskVchcode: 0, craftCode: '', HHMultiSelect: true, CanSeleParNode: false,
        szwtypeid: '', sltypeid: '', vchtype: Number(VCHTYPE_ORDER), typename: '销售订单',
        findtype: '', notzerov: false, notzeroc: false, isrepalce: false, hashinsert: true,
        ftreelistmode: 0, baseparid: '00000', searchstring: noFilter ? '' : num,
        issearch: noFilter ? false : true, isfirst: false, remember: true,
        __BaseInfoColumns: ['vchcode'], ctrl: 'Grid'
      },
      queryFilter: { items: [], append: false },
      queryOrder: { orders: [] },
      querySummary: { dataSumList: [] }
    },
    expandParams: { expressColumns: [] },
    gridId: 'tc$tcBasePage$' + Date.now()
  };
}

// （旧 matchBillRow/BILL_NO_KEYS/VCHCODE_KEYS 已删）：网格行匹配只服务旧的
// 「网格猜形态」反查，该路线 2026-10-14 已被实证反查（GetNextOrLastVchCode + LoadBill
// 单号全等核对）取代；诊断里保留网格对照查询但只摊开原文，不再做行匹配。

// 从「按单号查存在性」（IsExistVchNumber）的响应里挑内部单据ID。
// 🚨 安全线（删生产单的高危操作，门禁必须逐条过硬）：
//   ① Result 必须 === true —— 那是**我们自己的单号**确实存在的答复，
//      只有这时响应里的单据ID才可能是我们的单；
//   ② 键名必须像 ID（vchcode/vchid/billid/billcode）—— 光含 "vch" 会把
//      vchtype(8)、ordervchtype 这类**类型字段**也捞进来，拿 8 去删单 = 删错生产单据；
//   ③ 值必须纯数字且非 '0' —— 本系统里 vchcode='0' 表示「还没有单据」
//      （开单报文里新单就写 vchcode:'0'），请求回显的也是它。
// 任何一条不满足 → 回 ''，调用方继续走人工分支，绝不拿可疑值去删。
function pickVchcodeFromExist(resp) {
  if (!resp || resp.Result !== true) return '';
  const found = [];
  findVchcodeFields(resp, '', found, 0);
  for (let i = 0; i < found.length; i++) {
    const eq = found[i].lastIndexOf('=');
    const key = found[i].slice(0, eq).split('.').pop() || '';
    const val = found[i].slice(eq + 1);
    if (!/vchcode|vchid|billid|billcode/i.test(key)) continue;
    if (/^\d+$/.test(val) && val !== '0') return val;
  }
  return '';
}

// 按单号反查 ERP 内部单据ID（vchcode）。
// 🚨 2026-10-14 实证（探针二十六，单号 BJ202610130005 实测通过）：
//   旧的「网格查询猜形态」路线（GetPagerData + 多个 modeName）对**确实存在**的单
//   返回 0 行 —— 是查询形态问题，不是单据不在。真实可通的形态来自单据页
//   「调出指定单据」（doViewCodeBill → nextAndForWardBill(2)）链路：
//     ① POST billWeb/GetNextOrLastVchCode
//        {vchtype:8, vchcode:99999999, lastornext:2, right:0, number:单号}
//        → Result = vchcode 数字（0 = 不存在）；
//     ② POST billWeb/LoadBill（完整客户端形态，ReadOnly+isnextlast+lastOrNext:2）
//        → Result.number 必须**全等**我们的单号，且 Result.vchcode 纯数字 > 0。
//   两步都过才返回 vchcode —— 拿一个没核对过单号的 vchcode 去删单 = 删错生产单据。
//   同步路径整体预算 2600ms（3 秒上限内留余量），超时回 ''（安全退回人工）。
async function queryVchcodeByBillNo(billNo, cookie, cfg) {
  const num = String(billNo || '').trim();
  if (!num || !cookie) return '';
  const started = Date.now();
  const OVERALL_MS = 2600;
  const run = async function () {
    // ① 按单号解析 vchcode（vchcode:99999999 是「调出指定单据」的固定起始值）
    let vc = NaN;
    try {
      const j = await apiPost('hHGrasp/areas/scheme/bill/billWeb/GetNextOrLastVchCode', {
        vchtype: Number(VCHTYPE_ORDER), vchcode: 99999999, lastornext: 2, right: 0, number: num
      }, cookie, 2200);
      vc = unwrapErpValue(j);
    } catch (e) { return ''; }
    if (!isFinite(vc) || vc <= 0) return '';
    // ② LoadBill 回读核对（只读）：单号一字不差才算数
    if (Date.now() - started > OVERALL_MS) return '';
    try {
      const j2 = await apiPost('hHGrasp/areas/scheme/bill/billWeb/LoadBill', {
        pageParams: {
          vchcode: 0, vchtype: Number(VCHTYPE_ORDER), ReadOnly: true, isnextlast: true,
          billopenstate: 1, newvchcode: vc, number: num
        },
        objectType: {
          details: 'BakDlyOrder', account: 'OrderBankCash', preferential: 'BakPref',
          lastOrNext: 2, right: 0
        }
      }, cookie, 2200);
      const res = j2 && j2.Result;
      if (!res) return '';
      const backNo = String(res.number == null ? '' : res.number).trim();
      const backVc = Number(res.vchcode);
      if (backNo === num && isFinite(backVc) && backVc > 0) return String(backVc);
      return '';
    } catch (e) { return ''; }
  };
  try {
    return await Promise.race([run(), new Promise(function (_, rej) {
      setTimeout(function () { rej(new Error('timeout')); }, OVERALL_MS + 400);
    })]);
  } catch (e) { return ''; }
}

// v1.8.55：开单成功后回读单据，核对「订单备注」到底落到了 ERP 的哪些字段。
//   背景：用户反馈「订单备注应该写到 ERP 的附加说明和摘要里」，但代码里 summary/comment/custom15
//   早就带上了；到底是 ERP 没保存、还是落在别的字段，只有回读一次才知道。
//   只读、失败不影响开单结果（返回 { ok:false, err } 即可）。
//   返回：{ ok:true, summary, comment, custom15 } —— 取不到的字段为 ''。
async function readBillRemarkFields(billNo, cookie, cfg) {
  const num = String(billNo || '').trim();
  if (!num || !cookie) return { ok: false, err: 'no cookie' };
  try {
    const j = await apiPost('hHGrasp/areas/scheme/bill/billWeb/GetNextOrLastVchCode', {
      vchtype: Number(VCHTYPE_ORDER), vchcode: 99999999, lastornext: 2, right: 0, number: num
    }, cookie, 2000);
    const vc = unwrapErpValue(j);
    if (!isFinite(vc) || vc <= 0) return { ok: false, err: 'vchcode not found' };
    const j2 = await apiPost('hHGrasp/areas/scheme/bill/billWeb/LoadBill', {
      pageParams: {
        vchcode: 0, vchtype: Number(VCHTYPE_ORDER), ReadOnly: true, isnextlast: true,
        billopenstate: 1, newvchcode: vc, number: num
      },
      objectType: {
        details: 'BakDlyOrder', account: 'OrderBankCash', preferential: 'BakPref',
        lastOrNext: 2, right: 0
      }
    }, cookie, 2000);
    const res = j2 && j2.Result;
    if (!res) return { ok: false, err: 'loadbill empty' };
    const pick = function (k) {
      const v = res[k];
      if (Array.isArray(v)) return v.length ? String(v[0] == null ? '' : v[0]) : '';
      return (v == null) ? '' : String(v);
    };
    return { ok: true, summary: pick('summary'), comment: pick('comment'), custom15: pick('custom15') };
  } catch (e) { return { ok: false, err: String((e && e.message) || e).slice(0, 120) }; }
}

// 撤销一张已开单的订单：删ERP 单据 + 清掉订单上的开单标记。
// 库存快照：把 ERP 全量档案落到数据库，让列表页读库而不是等ERP。
// 这是绕开「同步调用 3 秒上限」的关键——慢的是 ERP，快的是数据库。
const STOCK_SNAPSHOT_ID = 'snapshot';
const STOCK_TTL = 30 * 60 * 1000;   // 30 分钟：库存不会按分钟变，过期只影响「新鲜度」提示

// ── 执行痕迹（v1.5.22 建立，v1.5.75 并进快照）────────────────────────
// 🚨 为什么必须留痕迹：快照的 updatedAt 只能证明「有东西写过库」，区分不了
//    「定时器跑的」和「有人点了刷新」。定时器坏掉时界面只能反复说同一句话，
//    而我们没有任何一手证据 —— 之前几轮修复都是靠猜。
//    每次定时触发都留一行（成功/失败/被跳过都记），前端才能如实回答
//    「后台最后一次自动同步是什么时候」。
//
// 🚨🚨 v1.5.75 改了存放位置：上一版这里写着「绝不能把痕迹合并进 snapshot」，该判断已作废。
//    理由是当时只考虑「为了读痕迹而单独读一次 300KB 大文档」不划算；但实际调用方是
//    stockAll —— 它**本来就整份读 snapshot 拿 map**，痕迹只是顺手带出来的两个小字段。
//    于是：痕迹原来占 config/stockCron + config/stockEnsure 各 1 次读，首页每次白付 2 次。
//    现在 cron / ensure 是 snapshot 文档里的两个字段 → stockAll 固定读 3 次降到 1 次。
//    ⚠️ 写痕迹只能 update 单字段（writeTraceField），**绝不能 set 整份文档**：
//       set 会把 300KB 的 map 抹掉，也就是首页全部库存数字。
//    ⚠️ 历史文档 config/stockCron、config/stockEnsure 保留但不再读写（几十字节，无害）。


// ── 数据库读计数：定义在 ensureColl / fetchAll 旁边（靠近读操作本身），见文件前部。

async function writeCronState(patch) {
  // 痕迹写不进去绝不能影响同步本身，也不许抛错给触发器（否则整轮同步白跑）
  await writeTraceField('cron', Object.assign({ at: Date.now() }, patch || {}));
}


// 读一次大快照文档，把 map / 执行痕迹（cron、ensure）**一起**带出来。
// 🚨 v1.5.75：这里原来先 ensureColl('erpStock') 再 get —— 集合早就存在，
//    那次 createCollection 注定抛「已存在」，纯属每个冷容器白付一次请求。
//    读不到就是「还没快照」（catch 里返回空），建集合的事交给写路径。
// 🚨 也不要在这里「为空就提前 return」：cron/ensure 与 map 是同一份文档，
//    map 空（还没同步过）时痕迹照样要带出去，否则界面把「跑过但没数据」说成「从没跑过」。
async function readStockSnapshot() {
  try {
    const d = (await db.collection('erpStock').doc(STOCK_SNAPSHOT_ID).get()).data;
    rdInc(1);
    if (!d) return { map: {}, updatedAt: 0, exists: false, cron: null, ensure: null };
    return {
      map: d.map || {},
      updatedAt: d.updatedAt || 0,
      total: d.total || 0,
      exists: true,
      cron: (d.cron && typeof d.cron === 'object') ? d.cron : null,
      ensure: (d.ensure && typeof d.ensure === 'object') ? d.ensure : null
    };
  } catch (e) {
    rdInc(1);   // 文档不存在/读失败：这次请求也已经花掉了
    return { map: {}, updatedAt: 0, exists: false, cron: null, ensure: null };
  }
}

// 把执行痕迹写进大快照文档的单个字段。
// 🚨 只能 update 单字段：set 会把整份文档（含 300KB 的 map）覆盖没 → 首页库存全空。
// 🚨 update 对「不存在的文档」是**静默 0 行**（不报错）→ 必须判 0 再决定要不要 set 建，
//    而且判 0 之后还要 get 一次分清「文档不存在」和「内容一字未变」—— 后者也返回 0，
//    这时候去 set 正好把 map 抹掉（这就是这条铁律的由来，别再简化掉这次 get）。
async function writeTraceField(field, data) {
  await ensureColl('erpStock');
  const ref = db.collection('erpStock').doc(STOCK_SNAPSHOT_ID);
  const payload = {};
  payload[field] = data || {};
  try {
    const r = await ref.update({ data: payload });
    const n = (r && r.stats && r.stats.updated) || 0;
    if (n) return;
    let exists = false;
    try {
      const d = await ref.get();
      rdInc(1);
      exists = !!(d && d.data);
    } catch (e) {
      rdInc(1);
      exists = false;
    }
    if (!exists) {
      const init = { map: {}, total: 0, updatedAt: 0 };
      init[field] = data || {};
      await ref.set({ data: init });
    }
  } catch (e) { /* 痕迹写不进去绝不能影响同步本身（同 v1.5.22 口径） */ }
}

// ⚠️ trace（可选）= 调用方在此之前读快照时顺手带出的 cron/ensure 痕迹。
//    v1.5.77：写回必须用 set 整体覆盖，而 set 会清空未写出的字段 —— 所以要把痕迹一起写回去，
//    否则「定时同步成功一次 → 界面立刻显示从没跑过」。没有 trace 就先读一次快照拿痕迹。
async function writeStockSnapshot(map, total, prevMap, trace) {
  await ensureColl('erpStock');
  // 🚨 v1.5.72：prevMap 传入 = 调用方已在**内存里**合过前一份快照，这里跳过这次大文档读。
  //    定时任务一轮 10 页，原来是每页读一次 300KB 快照（10 次大读）+ 每页写一次（10 次大写）。
  let prev = prevMap ? { map: prevMap } : await readStockSnapshot();
  // 无 prevMap 时 prev 就是刚读到的快照，它的 cron/ensure 直接拿来当痕迹，不必再读第二次。
  if (!trace && prev && (prev.cron || prev.ensure)) {
    trace = { cron: prev.cron, ensure: prev.ensure };
  }
  // 🚩 合并而非覆盖：分页接力时每次只取到一部分，整体覆盖会把上一轮已取到的型号抹掉，
  //   表现为「刷新很多次库存反而不全」。这里以 key 为粒度合并，updatedAt 取本轮。
  const merged = Object.assign({}, prev.map || {}, map || {});
  const payload = {
    map: merged,
    total: total || Object.keys(merged).length,
    updatedAt: Date.now()
  };
  // 🚨🚨 v1.5.77：写回必须用 set，绝不能用 update ——
  //    2026-12-16 线上事故：v1.5.75 改成 update 后快照停在 12/14 10:00 整整两天，
  //    定时任务每整点都失败，报错 `document.update.fail`。根因：快照 map 的键是 ERP 型号，
  //    含 `DC5.5` 这种**带点号**的键；wx-server-sdk 的 update 会把 `map` 里的点号当
  //    **嵌套路径分隔符**解析（等价于 `map.DC5.5`），整份更新被数据库拒绝。
  //    `set` 是把 map 当**一个整体字段值**写，不解析里面的键 —— 所以 v1.5.74 之前一直正常。
  //    📌 代价：set 会清空没写出的字段 → cron/ensure 必须显式带回来（见下方 trace 合并）。
  //       绝不因为「痕迹重要」就把这里改回 update；正确解法永远是「set + 带痕迹」。
  let t = trace || null;
  if (!t) {
    const snap = await readStockSnapshot();
    t = { cron: snap.cron, ensure: snap.ensure };
  }
  if (t && t.cron) payload.cron = t.cron;
  if (t && t.ensure) payload.ensure = t.ensure;
  const ref = db.collection('erpStock').doc(STOCK_SNAPSHOT_ID);
  try {
    await ref.set({ data: payload });
  } catch (e) {
    throw new Error('库存快照写入失败：' + ((e && e.message) || String(e)));
  }
  return payload;
}

// ===== 后台任务接力=====
// 🚨 为什么需要它：wx.cloud.callFunction 对同步调用有**约 3 秒的客户端硬上限**
//   （比 config.json 的 timeout 早生效，报 -504003）。而任何连 ERP 的动作
//   （建会话 + 多次 HTTPS 往返）实测都要 5~20 秒，怎么优化都过不去。
//
//   解法：把长任务拆成「接力」——
//     ① 前端调一次 → 云函数把任务写进任务表，**立即返回**（毫秒级）
//     ② 前端拿到"已受理"后立刻返回 UI，不再阻塞
//     ③ 前端每 1 秒轮询一次任务状态；每次轮询顺带**推进一小步**（取1 页 / 试1 个删除接口），
//        每一步都远小于 3 秒，于是长任务被拆成 N 个短调用串起来跑完。
//   用户看到的是"进度条在走"，而不是"点了没反应"。
const JOB_COLL = 'erpJobs';
const JOB_TTL = 10 * 60 * 1000;   // 任务 10 分钟没进展就作废，避免僵尸任务

async function putJob(job) {
  await ensureColl(JOB_COLL);
  const now = Date.now();
  const doc = {
    type: job.type,
    payload: job.payload || {},
    state: 'running',
    progress: job.progress || '',
    log: job.log || [],
    result: null,
    createdAt: now,
    updatedAt: now,
    owner: job.owner || ''
  };
  try {
    await db.collection(JOB_COLL).doc(job.id).set({ data: doc });
  } catch (e) {
    throw new Error('任务创建失败：' + ((e && e.message) || String(e)));
  }
  //🚩 必须把 id 一并回传：调用方（jobStart）要拿它去 jobId 返回给前端。
  //   只回传文档体的话，j.id 是 undefined → 前端拿到 {success:true} 但没有 jobId，
  //   于是 jobStep 永远传不上任务号 → **界面表现就是「点了没反应」**。
  //   （shim 的 jobStart 断言实测抓到了这个）
  return Object.assign({}, doc, { id: job.id });
}

//推进任务一步。返回更新后的任务文档。
async function stepJob(id, patch) {
  await ensureColl(JOB_COLL);
  let cur = null;
  try {
    cur = (await db.collection(JOB_COLL).doc(id).get()).data;
  } catch (e) {
    return null;    // 任务不存在（可能已被清理）
  }
  if (!cur) return null;
  const next = Object.assign({}, cur, patch || {}, { updatedAt: Date.now() });
  delete next._id;
  try {
    await db.collection(JOB_COLL).doc(id).set({ data: next });
  } catch (e) {
    throw new Error('任务状态写入失败：' + ((e && e.message) || String(e)));
  }
  return next;
}

async function getJob(id) {
  // 🚨 这里曾经写成 `try { return db...get().then(...) } catch (e) { return null }`，
  //    看着有 try 实际**什么也捕不到**：doc().get() 是异步的，文档不存在时它返回的是
  //    **被拒绝的 Promise**，而 try/catch 只接同步 throw。于是拒绝一路冒到调用方，
  //    表现为定时同步每小时都失败、note 里只有一句「异常：document.get:fail doc…」，
  //    而 erpJobs 里的 stock_auto 文档因为 putJob 在 getJob 之后才执行，**永远建不出来**——
  //    自锁：越失败越没有文档，越没文档越失败。必须 await 后再 catch。
  try {
    const r = await db.collection(JOB_COLL).doc(id).get();
    return (r && r.data) || null;
  } catch (e) {
    return null;   // 文档/集合不存在 = 没有任务，是正常情况，不是错误
  }
}

// 把任务日志追加到任务上（每次一条，不覆盖）
async function appendJobLog(id, line) {
  const cur = await getJob(id);
  if (!cur) return null;
  const log = (cur.log || []).concat([line]);
  return stepJob(id, { log: log.slice(-30) });
}

// ===== 任务推进器 =====
// 每次只做一小步，保证单次调用远小于 3 秒客户端上限。
// 前端循环调用 jobStep 直到返回 done=true，全程界面可读可操作。

// 库存任务：一次推进一页
// ctx（可选，v1.5.72）：{ acc, flushed } —— 定时任务在**同一个调用**里连跑多页时，
//   把各页结果累积在内存里，整轮只读一次快照、只写一次快照（见下方 accMode 注释）。
async function jobStepStock(id, job, cfg, ctx) {
  const page = (job.payload && Number(job.payload.page)) || 0;
  // 🚨 跨页累计「缺页」计数：单页失败不再终止整个刷新，但要把缺了几页如实带到最终结果，
  //    让前端提示「部分型号可能未取到」，而不是假报「已同步」。
  const failedPages = (job.payload && Array.isArray(job.payload.failedPages)) ? job.payload.failedPages.slice() : [];
  if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
    await stepJob(id, { state: 'failed', result: { errMsg: 'ERP 账号未配置完整' } });
    return { success: false, state: 'failed', result: { errMsg: 'ERP 账号未配置完整' } };
  }
  // 🚨 分页参数必须跟着**ERP 档案真实规模**走，不能写死一个「够用」的小上限：
  //   实测 ERP 商品档案 1867 条，而原来是「50/页 × 最多 20 页 = 1000 条」，
  //   第 1001 条之后的商品永远进不了快照 —— 用户看到的就是
  //   「很多型号没数字、只覆盖一部分」（本次故障的根因）。
  //   改用 ERP 实测支持的单页上限 200（407ms/页，10 页取完 1867 条），
  //   并以 itemCount（档案总数）判断是否取全，而不是「本页够不够 200」。
  const PAGE = 200;
  const MAX_PAGES = 15;                 // 安全阀 3000 条，正常用不到；撞上限且没取完 → 如实报 partial
  // 🚨 单页取数失败不再终止整个刷新：先重试 3 次（躲 ERP 瞬时抖动），仍失败则跳过该页记 log 继续，
  //    合并写入保证已成功的型号不丢，尽力把其余页取全（修「有时准有时不准」）。
  let list = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const got = await queryArchive(cfg, 'p', '', { skip: page * PAGE, count: PAGE });
      const tot = Number(got.itemCount) || 0;
      // 空页 + 档案总数说明还有没取到的 → 这是**取数异常**，不是「到底了」。
      // （ERP 越界页/偶发空页都会给 Success=true + 0 条；只看条数就会提前收工、整批型号丢库存。）
      if (got.length === 0 && tot > page * PAGE) {
        lastErr = new Error('本页返回 0 条，但 ERP 档案总数 ' + tot + ' 说明仍有未取到的数据');
        list = null;
      } else {
        list = got;
        break;
      }
    } catch (e) {
      lastErr = e;
    }
    if (attempt < 2) await new Promise(function (r) { setTimeout(r, 600 * (attempt + 1)); });
  }
  if (!list) {
    const msg = '第 ' + (page + 1) + ' 页取数失败（重试 3 次仍失败，已跳过）：' + ((lastErr && lastErr.message) || String(lastErr));
    failedPages.push(page + 1);
    const prev = (job.log || []).concat([msg]);
    const nextPage = page + 1;
    const done = nextPage >= MAX_PAGES;
    const patch = {
      log: prev.slice(-30),
      progress: done ? ('✅ 完成（' + failedPages.length + ' 个缺页，见日志）') : ('已跳过第 ' + (page + 1) + ' 页，继续…'),
      payload: { page: nextPage, failedPages: failedPages }
    };
    if (done) {
      const snapNow = await readStockSnapshot();
      const totalNow = Object.keys(snapNow.map || {}).length;
      patch.state = 'done';
      patch.result = { total: totalNow, pages: page + 1, partial: true, partialPages: failedPages.length, errMsg: msg, updatedAt: snapNow.updatedAt };
    }
    const updated = await stepJob(id, patch);
    return {
      success: true, done: done, state: updated ? updated.state : (done ? 'done' : 'running'),
      progress: patch.progress, log: patch.log, result: done ? patch.result : null, partial: done, partialPages: failedPages.length
    };
  }
  // 🚨 v1.5.72：原来这里是「每页都翻 erpGoods 全表 + 每页都读一次整份快照 + 每页都写一次」。
  //    一轮 10 页 = 190 次读 + 10 次 300KB 大读 + 10 次大写 —— 数据库读请求数就是这么爆的。
  //    现在：反查表走缓存（loadErpCodeToModel 内部，1 次读 / 2 小时）；
  //    定时任务（带 ctx.acc）在内存里累积，整轮只落一次盘；
  //    前端接力（每页一次独立调用、没有 ctx）保持按页合并写 —— 那种模式下内存留不住东西。
  const erpCodeToModel = await loadErpCodeToModel();
  const map = buildStockMap(list, erpCodeToModel);
  const accMode = !!(ctx && ctx.acc);
  if (accMode) {
    Object.assign(ctx.acc, map);
    ctx.gotPages = (Number(ctx.gotPages) || 0) + 1;   // 成功取到页数（决定本轮末尾要不要落盘）
  }
  const snapRead = accMode ? null : await writeStockSnapshot(map, 0);
  const mergedCount = accMode ? Object.keys(ctx.acc).length : Object.keys(snapRead.map || {}).length;
  // 「取完了没」只看两件事：**本轮已取的档案条数 vs ERP 档案总数**，以及是否撞到安全阀。
  const erpTotal = Number(list.itemCount) || 0;
  const fetched = page * PAGE + list.length;
  const reachedEnd = list.length < PAGE;          // 本页不满 = 已是最后一页
  const byTotal = erpTotal > 0 && fetched >= erpTotal;
  const capped = (page + 1) >= MAX_PAGES && !reachedEnd && !byTotal;
  const done = reachedEnd || byTotal || (page + 1) >= MAX_PAGES;
  const line = '第 ' + (page + 1) + ' 页：取到 ' + list.length + ' 条，档案共 ' +
    (erpTotal || '?') + ' 条，已取 ' + fetched + '，累计快照 ' + mergedCount + ' 款';
  const log = (job.log || []).concat([line]);
  const partial = failedPages.length > 0 || capped;
  // 本轮取完 → 把内存里累积的库存落一次盘（accMode 下这是整轮**唯一**的写入）
  let snap = snapRead;
  if (done && accMode) {
    snap = await writeStockSnapshot(ctx.acc, 0, {}, ctx.trace);
    ctx.flushed = true;
  }  const patch = {
    log: log.slice(-30),
    progress: done
      ? ('✅ 完成，共 ' + mergedCount + ' 款' +
        (failedPages.length ? ('（' + failedPages.length + ' 页缺）') : '') +
        (capped ? '（⚠️ 撞取数上限，档案还有未取到的）' : ''))
      : ('已取 ' + fetched + '/' + (erpTotal || '?') + ' 条，快照 ' + mergedCount + ' 款…'),
    payload: { page: page + 1, failedPages: failedPages }
  };
  if (done) {
    patch.state = 'done';
    patch.result = {
      total: mergedCount, pages: page + 1, updatedAt: snap ? snap.updatedAt : 0,
      erpTotal: erpTotal, fetched: fetched,
      partial: partial, partialPages: failedPages.length,
      // 撞上限说明「不是取全了，是取数被截断了」，前端必须如实提示，绝不能假报「已同步」
      capped: capped,
      errMsg: capped ? ('ERP 档案共 ' + erpTotal + ' 条，本次只取到 ' + fetched + ' 条（已达单次取数上限），请再点一次「刷新库存」补齐。') : ''
    };
  }
  const updated = await stepJob(id, patch);
  return {
    success: true, done: done, state: updated ? updated.state : 'running',
    progress: patch.progress, log: patch.log, result: patch.result || null, total: mergedCount,
    erpTotal: erpTotal, fetched: fetched, partial: partial, partialPages: failedPages.length, capped: capped
  };
}

// 定时触发器自驱库存同步（8~19 点每小时，见 config.json 的 stockAutoSync）。
// 复用 jobStepStock 的整页逻辑，在**单次触发内循环跑完**接力——定时触发没有前端来轮询驱动，
// 而 erpApi 是唯一 60s 的函数，1867 款约 10 页共 5~8s 远在预算内。
// 快照按页合并写入（writeStockSnapshot 已合并），单次没跑完下次触发接着跑，天然幂等。
async function autoStockSync(cfg) {
  const start = Date.now();
  const BUDGET = 55000; // 留余量，避免撞 60s 硬上限
  const JOB_ID = 'stock_auto';
  // 防重入：微信可能重复推送同一条定时消息。若 2 分钟内有同步在跑，跳过本次重复触发；
  // 超过 2 分钟仍 running 视为上一次被掐断的僵尸任务，则不放行、由本次接管重跑（合并写入安全）。
  const running = await getJob(JOB_ID);
  if (running && running.state === 'running' && running.updatedAt && (Date.now() - running.updatedAt) < 2 * 60 * 1000) {
    return { success: true, source: 'timer', skipped: true, reason: '已有库存同步进行中（2 分钟内），跳过重复触发' };
  }
  await putJob({ id: JOB_ID, type: 'stock', payload: { page: 0 }, progress: '定时自动同步中…' });
  let last = null;
  // 🚨 v1.5.72：整轮**开头读一次快照**、**结尾写一次快照**（原来是每页各读写一次）。
  //    acc 先把上一轮已取到的型号当基线——合并写入语义与 writeStockSnapshot 完全一致。
  const ctx = { acc: {}, flushed: false, gotPages: 0, trace: null };
  try {
    const prev = await readStockSnapshot();
    ctx.acc = Object.assign({}, prev.map || {});
    // v1.5.77：把这次读到的 cron/ensure 留住 —— 末尾 set 快照时要一起写回，否则痕迹被清掉。
    ctx.trace = { cron: prev.cron, ensure: prev.ensure };
  } catch (e) { ctx.acc = {}; }
  // 🚨 每一步单独兜底（v1.5.66）：定时这一轮里任何一步抛错都不该让「整轮静默失败」——
  //    以前只要 jobStepStock 里某个库读/写炸了，异常直接冒到最外层 catch，
  //    快照一动不动、用户只看到一句「异常：document.get:fail…」。现在把错误**落在
  //    任务文档上并如实上报**：快照保持上一轮已写好的部分，note 里带真实原因。
  let stepErr = '';
  while (Date.now() - start < BUDGET) {
    const job = await getJob(JOB_ID);
    if (!job || job.state === 'done' || job.state === 'failed') { last = job; break; }
    let r = null;
    try {
      r = await jobStepStock(JOB_ID, job, cfg, ctx);
    } catch (e) {
      stepErr = (e && e.message) || String(e);
      try {
        await stepJob(JOB_ID, {
          state: 'failed',
          result: Object.assign({}, (job && job.result) || {}, { errMsg: stepErr })
        });
      } catch (e2) { /* 任务状态写不进去也不能再抛 */ }
      break;
    }
    last = r;
    if (r && r.done) break;
  }
  // 🚨 v1.5.72：没跑到 done（预算用完 / 中途失败 / 被别的触发接管）也必须把本轮已取到的落盘。
  //    整轮不写 = 这一小时白跑，下一小时从头再翻一遍 ERP + 再写一次（读请求直接翻倍）。
  //    合并语义安全：acc 的基线就是上一轮快照，没取到的型号保持原值。
  //    ⚠️ 但**一页都没取到就不许写**：acc 里装的还是上一轮的原值，写回去只会把 updatedAt
  //       刷成「刚刚」，让界面把「一直没同步成功」显示成「刚更新过」——那是更坏的谎报。
  // 🚨 v1.5.74：本轮**写过盘的话就别再读一遍整份快照**（300KB 大文档读）。
  //    原来结尾无条件 readStockSnapshot()，等于每轮多付一次大读，只为拿 total/updatedAt。
  let written = null;
  if (!ctx.flushed && ctx.gotPages > 0 && Object.keys(ctx.acc).length) {
    try {
      const w = await writeStockSnapshot(ctx.acc, 0, {}, ctx.trace);
      written = { total: (w && w.total) || Object.keys(ctx.acc).length, updatedAt: (w && w.updatedAt) || 0 };
      ctx.flushed = true;
    } catch (e) {
      if (!stepErr) stepErr = (e && e.message) || String(e);
    }
  }
  const snap = written || await readStockSnapshot();
  return {
    success: !stepErr, source: 'timer',
    total: written ? written.total
      : ((snap && snap.map) ? Object.keys(snap.map).length : 0),
    updatedAt: written ? written.updatedAt : ((snap && snap.updatedAt) || 0),
    completed: !!(last && last.done),
    partial: !!(last && (last.partial || (last.result && last.result.partial))),
    // 失败时也要把原因带出去，否则状态条只能显示「失败」两个字，等于没说
    errMsg: stepErr,
    note: stepErr || (last && last.result && last.result.errMsg) || ''
  };
}

// ── 按需自愈同步（v1.5.63）──────────────────────────────────────────
// 为什么需要这一层：后台刷新原先**只有一个来源** —— config.json 里的 stockAutoSync
// 定时触发器。触发器一旦没注册 / 被禁用 / 事件结构变了，库存就永远停在最后一次手动
// 刷新，而修它必须去云开发控制台点几下，且失效时**不报错、只悄悄不干活**。
//
// 现在补一条不依赖触发器的路：管理员打开小程序 → 首页发现快照过期 → 直接让云端
// 自己把这一轮跑完。与「前端接力」相比：用户切后台/退出小程序都不会中断（跑在云
// 函数里），且带**租约**，多台设备同时打开也只有一轮在跑，不会把 ERP 打爆。
// ⚠️ v1.5.75 起痕迹存在 erpStock/snapshot 的 ensure 字段（见 writeTraceField），
//    历史文档 config/stockEnsure 不再读写。
const STOCK_ENSURE_TTL = 20 * 60 * 1000;       // 快照 20 分钟内算新鲜，不重复跑
const STOCK_ENSURE_LEASE_MS = 3 * 60 * 1000;   // 租约：一轮最长 60 秒，3 分钟足够
const STOCK_ENSURE_RETRY_MS = 10 * 60 * 1000;  // 失败后 10 分钟内不重试（同一故障别反复打 ERP）

// 🚨 云函数运行时区是 **UTC**：`new Date().getHours()` 拿到的是 UTC 小时。
//    拿它直接和 8 / 19 比，对北京时间而言「白天」整体偏 8 小时 ——
//    表现为凌晨 1 点也在跑、早上 9 点反而不跑。必须显式换算到 UTC+8。
function bjHour(now) {
  return new Date((Number(now) || Date.now()) + 8 * 3600 * 1000).getUTCHours();
}

// 🚨 v1.5.75：痕迹并进 erpStock/snapshot（cron 字段 + ensure 字段），不再单读 config 小文档。
//    读写都走 writeTraceField —— 单字段 update，绝不 set 整份（会抹掉 map）。
async function writeEnsureState(data) {
  // 痕迹写不进去绝不能影响同步本身（同 writeCronState 的口径）
  await writeTraceField('ensure', data || {});
}

// 返回结构里刻意带 skipped 原因：前端据此区分「本来就很新」「夜里不跑」
// 「另一台设备正在跑」「上次失败冷却中」，而不是一律当成成功。
async function ensureStockNow(cfg, caller) {
  const now = Date.now();
  const snap0 = await readStockSnapshot();
  if (snap0.updatedAt && (now - snap0.updatedAt) < STOCK_ENSURE_TTL) {
    return { success: true, skipped: 'fresh', updatedAt: snap0.updatedAt };
  }
  const h = bjHour(now);
  if (h < 8 || h > 19) return { success: true, skipped: 'night' };

  // 🚨 v1.5.75：租约/退避状态就在刚读到的那份快照里（ensure 字段），不再多读一次——
  //    ensureStockNow 本来就是靠 readStockSnapshot 判「新鲜度」才进来的，白读一次纯浪费。
  const st = snap0.ensure;
  if (st) {
    if (Number(st.until) > now) {
      return { success: true, skipped: 'busy', until: Number(st.until), phase: String(st.phase || '') };
    }
    if (st.ok === false && Number(st.at) && (now - Number(st.at)) < STOCK_ENSURE_RETRY_MS) {
      return { success: false, skipped: 'backoff', errMsg: String(st.note || '上一次按需同步失败，稍后重试') };
    }
  }

  // 先占租约再干活：抢不到（上面 busy 分支）就立刻返回，不做任何 ERP 请求
  await writeEnsureState({ until: now + STOCK_ENSURE_LEASE_MS, phase: 'running', holder: String(caller || ''), startedAt: now });
  try {
    const r = await autoStockSync(cfg);
    const snap = await readStockSnapshot();
    await writeEnsureState({
      until: 0,
      phase: 'done',
      at: Date.now(),
      ok: !!(r && r.success !== false && !r.errMsg),
      updatedAt: (snap && snap.updatedAt) || 0,
      total: (snap && snap.map) ? Object.keys(snap.map).length : 0,
      note: String((r && (r.note || r.errMsg || r.reason)) || '')
    });
    return Object.assign({ ensured: true }, r);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    await writeEnsureState({ until: 0, phase: 'done', at: Date.now(), ok: false, note: msg });
    return { success: false, ensured: true, errMsg: msg };
  }
}

// 客户档案搜索：① 建会话（慢）→ ② 查一次档案（快）
//
// 🚨 为什么必须拆两步，不能像普通 action 那样一次调用搞定：
//    queryArchive 内部是「建会话（跟随跳转最多 6 跳）+ 取页面 guid + 查档案」三串出网，
//    冷启动一次走完必然超过 wx.cloud.callFunction 的 3 秒客户端上限（-504003）。
//    拆开后：第一步只做登录 + 预热 guid，第二步只剩 1 次查询请求，稳定落在 3 秒内。
async function jobStepCustQuery(id, job, cfg) {
  const p = job.payload || {};
  const kw = p.keyword || '';
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };

  if (!kw) {
    const r = { errMsg: '任务缺少搜索关键词' };
    await stepJob(id, { state: 'failed', log, result: r });
    return { success: false, state: 'failed', log, result: r };
  }
  if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
    const r = { errMsg: 'ERP 账号未配置完整' };
    const l = tail(log.concat([r.errMsg]));
    await stepJob(id, { state: 'failed', log: l, result: r });
    return { success: false, state: 'failed', log: l, result: r };
  }

  if (phase === 'login') {
    try {
      const s = await ensureSession(cfg, log);
      // 顺手把页面 guid 也预热掉：它绑定在会话 Cookie 上，放到查询那步会多一次出网
      await newPageGuid(s.cookie);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      const l = tail(log.concat(['连接 ERP 失败：' + msg]));
      const r = { errMsg: msg, locked: !!(e && e.locked) };
      await stepJob(id, { state: 'failed', log: l, progress: '连接 ERP 失败', result: r });
      return { success: false, state: 'failed', log: l, progress: '连接 ERP 失败', result: r };
    }
    const patch = {
      log: tail(log.concat(['会话已建立'])),
      progress: '正在查询「' + kw + '」…',
      payload: { keyword: kw, phase: 'query' }
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  let list = [];
  try {
    list = await queryArchive(cfg, 'b', kw);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    // 会话可能已过期：清缓存回到登录阶段重试一次（只重试一次，避免反复登录触发账号风控）
    if (!p.retried) {
      SESSION = { cookie: '', base: '', at: 0, user: '' };
      SESSIONS = {}; PAGE_GUIDS = {}; LOGIN_LOCKS = {};   // v1.5.99 多账号：全量作废，各自重登
      PAGE_GUID = { guid: '', cookie: '', at: 0 };
      const patch = {
        log: tail(log.concat(['查询失败（' + msg + '），重建会话后重试一次'])),
        progress: '会话可能已失效，重新登录…',
        payload: { keyword: kw, phase: 'login', retried: true }
      };
      const u = await stepJob(id, patch);
      return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
    }
    const l = tail(log.concat(['查询失败：' + msg]));
    const r = { errMsg: msg };
    await stepJob(id, { state: 'failed', log: l, progress: '查询失败', result: r });
    return { success: false, state: 'failed', log: l, progress: '查询失败', result: r };
  }

  const patch = {
    log: tail(log.concat(['查到 ' + list.length + ' 个客户'])),
    progress: '✅ 查到 ' + list.length + ' 个客户',
    state: 'done',
    result: { list: list, keyword: kw }
  };
  const u = await stepJob(id, patch);
  return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
}

// 批量匹配的目标名单：覆盖**两类**客户 ——
//   ① `customers` 档案：手动建档 / Excel 批量导入的客户（开单、代客开单用的就是它们）
//   ② `users` 注册用户：自己注册且填了公司名的
// 🚨 以前只扫 `users` → Excel 导入的客户根本进不了名单，一键匹配永远是「比对 0 个」，
//    而手动在客户编辑页能匹配成功（那条路径走的是 customers 档案）。v1.0.142 修。
// 跳过已绑：档案看 erpBtypeid/erpCode（有值说明已配好，不覆盖管理员手工映射）；
//           注册用户看 erpCustomers 映射表。
async function custSyncTargets(limit) {
  let maps = [];
  try { maps = await fetchAll(db.collection('erpCustomers'), {}); } catch (e) { maps = []; }
  const already = {};
  maps.forEach((m) => { if (m._openid && erpBoundOf(m)) already[m._openid] = 1; });

  const targets = [];
  const seen = {};   // 按公司名归一化去重：档案与注册用户同名只比对一次

  // ① 客户档案（导入 / 手动建档）
  let archives = [];
  try {
    archives = await fetchAll(db.collection('customers'), {
      company: true, linkedOpenid: true, erpName: true, erpCode: true, erpBtypeid: true
    });
  } catch (e) { archives = []; }
  archives.forEach((c) => {
    const comp = (c && c.company ? String(c.company) : '').trim();
    if (!comp) return;
    if (c.erpBtypeid || c.erpCode) return;                    // 已绑 ERP，不动
    const k = normCustKey(comp);
    if (k && seen[k]) return;
    if (k) seen[k] = 1;
    targets.push({ cid: c._id || '', openid: (c.linkedOpenid || '').trim(), company: comp, src: 'archive' });
  });

  // ② 注册用户
  let users = [];
  try { users = await fetchAll(db.collection('users'), { _openid: true, company: true }); } catch (e) { users = []; }
  users.forEach((u) => {
    const comp = (u && u.company ? String(u.company) : '').trim();
    if (!comp || !u._openid) return;
    if (already[u._openid]) return;
    const k = normCustKey(comp);
    if (k && seen[k]) return;
    if (k) seen[k] = 1;
    targets.push({ cid: '', openid: u._openid, company: comp, src: 'user' });
  });

  const n = Math.min(Number(limit) || 20, 200);
  return { batch: targets.slice(0, n), todo: targets.length, total: archives.length + users.length };
}

// 客户映射批量匹配：① 建会话 + 算名单 → ② 每个客户一步（每步 1 次 ERP 查询）
//
// 🚨 原来 syncCustomers 是一个同步 action 里循环查 20 个客户 —— 20 次 ERP 往返，
//    必撞 3 秒上限（同一类 -504003）。改成每步只处理 1 个客户后，界面还能实时看到进度。
/* ================= 从 ERP 抓取客户档案 → customers（v1.8.53） =================
 * 用户口径：客户管理里的「手动新增客户」本来就是照着 ERP 客户档案录入的。
 * 改成直接从 ERP 分页拉客户档案写进 customers（source:'erp'）：
 *   · 映射成功的档案直接带 erpBtypeid/erpName/erpCode/经手人 → 卡片「代客开单」立即可用；
 *   · 以后 ERP 新建客户，小程序同步一次就自动出现，不再人工建档。
 * 防错配红线（与「一键匹配」同口径）：
 *   · 只认 btypeid 完全一致 或 归一化公司名完全一致，绝不模糊对应；
 *   · 已有档案绑着别的 ERP 客户 → 不动、记冲突，绝不覆盖；
 *   · 只新建 / 补齐 / 绑定档案，绝不删除或解绑已有档案。
 * 分页接力：每步只取一页（20 条）+ 写这一页，单步远小于 3 秒客户端上限。
 */
const CUST_IMPORT_PAGE = 20;

async function readCustSyncMeta() {
  try {
    const r = await db.collection('erpMeta').doc('custSync').get();
    return (r && r.data) || null;
  } catch (e) { return null; }
}
async function writeCustSyncMeta(patch) {
  try { await ensureColl('erpMeta'); } catch (e) {}
  try {
    const cur = (await readCustSyncMeta()) || {};
    const next = Object.assign({}, cur, patch || {}, { at: Date.now() });
    delete next._id;
    await db.collection('erpMeta').doc('custSync').set({ data: next });
  } catch (e) { /* 记录失败不阻断同步 */ }
}

// 现有 customers 的紧凑索引：判断「是不是同一家」（btypeid / 归一化公司名）
async function buildCustImportIndex() {
  let list = [];
  try {
    list = await fetchAll(db.collection('customers'), {
      company: true, erpBtypeid: true, erpName: true, erpCode: true,
      erpEtypeid: true, erpEtypeName: true, linkedOpenid: true, ownerOpenid: true
    });
  } catch (e) { list = []; }
  const out = [];
  const seen = {};
  list.forEach(function (c) {
    if (!c || !c._id || seen[c._id]) return;
    seen[c._id] = 1;
    out.push({
      id: c._id,
      k: normCustKey(c.company),
      b: String(c.erpBtypeid || '').trim(),
      n: String(c.erpName || '').trim(),
      c: String(c.erpCode || '').trim(),
      e: String(c.erpEtypeid || '').trim(),
      en: String(c.erpEtypeName || '').trim(),
      u: String(c.linkedOpenid || c.ownerOpenid || '').trim()
    });
  });
  return out;
}

// 给已关联的注册用户补一条 erpCustomers 映射（他自己下单时读的是映射表）
async function upsertErpMapForOpenid(openid, hit) {
  if (!openid) return;
  try { await ensureColl('erpCustomers'); } catch (e) {}
  try {
    const data = {
      erpName: hit.erpName || '', erpCode: hit.erpCode || '', btypeid: hit.btypeid || '',
      erpEtypeid: hit.erpEtypeid || '', erpEtypeName: hit.erpEtypeName || '',
      updatedAt: db.serverDate()
    };
    const r = await db.collection('erpCustomers').where({ _openid: openid }).get();
    if (r.data && r.data.length) await db.collection('erpCustomers').doc(r.data[0]._id).update({ data: data });
    else await db.collection('erpCustomers').add({ data: Object.assign({ _openid: openid }, data, { createdAt: db.serverDate() }) });
  } catch (e) { /* 映射表失败不阻断档案同步 */ }
}

// 把一页 ERP 客户落库：已有同 btypeid → 同步名称/编号/经手人；同名未绑档案 → 绑定；全新 → 建档案
async function applyCustImportPage(rows, idx, acc) {
  const norm = normCustKey;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    const bt = String(r.btypeid || '').trim();
    const nm = String(r.name || '').trim();
    if (!bt || !nm) { acc.skipped++; continue; }
    const k = norm(nm);
    const hit = {
      btypeid: bt, erpName: nm, erpCode: String(r.code || '').trim(),
      erpEtypeid: String(r.etypeid || '').trim(), erpEtypeName: String(r.etypeName || '').trim()
    };
    const erpPatch = { erpBtypeid: hit.btypeid, erpName: hit.erpName, erpCode: hit.erpCode };
    const hasHandler = !!(hit.erpEtypeid || hit.erpEtypeName);
    // 找已绑同一 ERP 客户的档案
    const sameB = idx.filter(function (x) { return x.b === bt; });
    // 同公司名但没绑 ERP 的档案 / 绑了别的 ERP 客户的冲突档案
    const sameK = sameB.length ? [] : idx.filter(function (x) { return x.k && x.k === k; });
    const free = sameK.filter(function (x) { return !x.b; });
    const clash = sameK.filter(function (x) { return x.b && x.b !== bt; });

    if (sameB.length) {
      // 已绑同一客户：同步名称/编号/经手人（ERP 侧改名/换经手人跟着更新）
      for (let j = 0; j < sameB.length; j++) {
        const x = sameB[j];
        const patch = Object.assign({ updatedAt: db.serverDate() }, erpPatch);
        // 经手人：ERP 有值才覆盖，空值保留档案现有（人工补的经手人不能被一次空读抹掉）
        if (hasHandler) {
          patch.erpEtypeid = hit.erpEtypeid; patch.erpEtypeName = hit.erpEtypeName;
        }
        const changed = x.n !== hit.erpName || x.c !== hit.erpCode ||
          (hasHandler && (x.e !== hit.erpEtypeid || x.en !== hit.erpEtypeName));
        if (!changed) { continue; }
        try {
          await db.collection('customers').doc(x.id).update({ data: patch });
          acc.updated++;
          x.n = hit.erpName; x.c = hit.erpCode;
          if (hasHandler) { x.e = hit.erpEtypeid; x.en = hit.erpEtypeName; }
          if (x.u) await upsertErpMapForOpenid(x.u, hit);
        } catch (e) { acc.failed++; if (acc.fails.length < 10) acc.fails.push(nm + '：更新失败'); }
      }
      continue;
    }
    if (free.length) {
      // 已有同名档案（还没绑 ERP）：完全一致才绑定
      for (let j = 0; j < free.length; j++) {
        const x = free[j];
        const patch = Object.assign({}, erpPatch, { updatedAt: db.serverDate() });
        if (hasHandler) {
          patch.erpEtypeid = hit.erpEtypeid; patch.erpEtypeName = hit.erpEtypeName;
        }
        try {
          await db.collection('customers').doc(x.id).update({ data: patch });
          x.b = bt; x.n = hit.erpName; x.c = hit.erpCode;
          if (hasHandler) { x.e = hit.erpEtypeid; x.en = hit.erpEtypeName; }
          acc.bound++;
          if (x.u) await upsertErpMapForOpenid(x.u, hit);
        } catch (e) { acc.failed++; if (acc.fails.length < 10) acc.fails.push(nm + '：绑定失败'); }
      }
      if (clash.length) {
        acc.conflict += clash.length;
        if (acc.clashes.length < 10) acc.clashes.push(nm + ' 已绑其他 ERP 客户');
      }
      continue;
    }
    if (clash.length) {
      acc.conflict++;
      if (acc.clashes.length < 10) acc.clashes.push(nm + '（档案已绑其他 ERP 客户）');
      continue;
    }
    // 全新客户：建一份直接带 ERP 绑定与联系资料的档案（可直接代客开单）
    try {
      const data = Object.assign({}, erpPatch, {
        company: nm,
        name: String(r.contact || '').trim().slice(0, 30),
        alias: '', phone: String(r.phone || '').trim().slice(0, 20),
        address: String(r.address || '').trim().slice(0, 200), note: '',
        linkedOpenid: '', linkedAt: null, members: [], ownerOpenid: '',
        source: 'erp',
        createdAt: db.serverDate(), updatedAt: db.serverDate()
      });
      if (hasHandler) {
        data.erpEtypeid = hit.erpEtypeid; data.erpEtypeName = hit.erpEtypeName;
      }
      const res = await db.collection('customers').add({ data: data });
      idx.push({ id: res._id, k: k, b: bt, n: hit.erpName, c: hit.erpCode, e: data.erpEtypeid || '', en: data.erpEtypeName || '', u: '' });
      acc.added++;
      if (acc.addedNames.length < 10) acc.addedNames.push(nm);
    } catch (e) {
      acc.failed++;
      if (acc.fails.length < 10) acc.fails.push(nm + '：新建失败');
    }
  }
}

async function jobStepCustImport(id, job, cfg) {
  const p = job.payload || {};
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };
  if (!cfg.enabled) {
    const r = { errMsg: 'ERP 直连未启用' };
    const l = tail(log.concat([r.errMsg]));
    await stepJob(id, { state: 'failed', log: l, result: r });
    return { success: false, state: 'failed', log: l, result: r };
  }
  const acc = {
    added: Number(p.added) || 0, bound: Number(p.bound) || 0,
    updated: Number(p.updated) || 0, skipped: Number(p.skipped) || 0,
    conflict: Number(p.conflict) || 0, failed: Number(p.failed) || 0,
    fails: p.fails || [], clashes: p.clashes || [], addedNames: p.addedNames || []
  };
  if (phase === 'login') {
    try {
      const s = await ensureSession(cfg, log);
      await newPageGuid(s.cookie);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      const l = tail(log.concat(['连接 ERP 失败：' + msg]));
      const r = { errMsg: msg, locked: !!(e && e.locked) };
      await stepJob(id, { state: 'failed', log: l, progress: '连接 ERP 失败', result: r });
      return { success: false, state: 'failed', log: l, progress: '连接 ERP 失败', result: r };
    }
    const idx = await buildCustImportIndex();
    const patch = {
      log: tail(log.concat(['会话已建立，现有客户档案 ' + idx.length + ' 条，开始从 ERP 抓取客户档案…'])),
      progress: '正在读取 ERP 客户档案…',
      payload: Object.assign({}, acc, { phase: 'work', skip: 0, total: 0, idx: idx })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  const skip = Number(p.skip) || 0;
  const idx = p.idx || [];
  let page = null;
  try {
    page = await queryArchive(cfg, 'b', '', { skip: skip, count: CUST_IMPORT_PAGE, units: CUST_PROBE_UNITS });
  } catch (e) {
    const msg = '读取 ERP 客户档案失败：' + ((e && e.message) || String(e));
    const l = tail(log.concat([msg]));
    const r = Object.assign({ errMsg: msg }, acc);
    await stepJob(id, { state: 'failed', log: l, progress: '读取失败', result: r });
    await writeCustSyncMeta({ ok: false, errMsg: msg, total: Number(p.total) || 0 });
    return { success: false, state: 'failed', log: l, progress: '读取失败', result: r };
  }
  const rows = page || [];
  const total = Math.max(Number(p.total) || 0, Number(page.itemCount) || 0);
  await applyCustImportPage(rows, idx, acc);
  const nextSkip = skip + rows.length;
  const ended = rows.length === 0 || (total > 0 ? nextSkip >= total : rows.length < CUST_IMPORT_PAGE);
  if (!ended) {
    const patch = {
      log: tail(log.concat(['已读取 ' + nextSkip + ' / ' + (total || '?') + ' 个 ERP 客户（新增 ' + acc.added + ' · 绑定 ' + acc.bound + ' · 更新 ' + acc.updated + '）'])),
      progress: '同步中 ' + nextSkip + (total ? ' / ' + total : '') + '…',
      payload: Object.assign({}, acc, { phase: 'work', skip: nextSkip, total: total, idx: idx })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }
  const result = Object.assign({}, acc, { total: total, scanned: nextSkip });
  const fin = {
    log: tail(log.concat(['同步完成：ERP 客户 ' + nextSkip + ' 个 → 新增档案 ' + acc.added + ' · 绑定已有档案 ' + acc.bound + ' · 更新 ' + acc.updated + ' · 冲突 ' + acc.conflict + ' · 失败 ' + acc.failed])),
    progress: '✅ 完成：新增 ' + acc.added + ' · 绑定 ' + acc.bound + ' · 更新 ' + acc.updated,
    state: 'done', result: result, payload: {}
  };
  await stepJob(id, fin);
  // 🚩 2026-12-25：整轮一个都没落住（ERP 0 条 / 全部写失败）不更新「最近同步时间」，
  //   否则自动同步会自以为刚同步过、安静 30 分钟 —— 用户看到的就是「ERP 明明新建了客户却不出现」。
  //   只要这轮真的写过（新增/绑定/更新任一 > 0）或扫描到 0 条（ERP 端确实空），才记账。
  const wrote = acc.added + acc.bound + acc.updated;
  if (wrote > 0 || nextSkip === 0) {
    await writeCustSyncMeta({
      ok: true, total: total || nextSkip, scanned: nextSkip,
      added: acc.added, bound: acc.bound, updated: acc.updated,
      conflict: acc.conflict, failed: acc.failed
    });
  }
  return { success: true, done: true, state: 'done', progress: fin.progress, log: fin.log, result: result };
}

async function jobStepCustSync(id, job, cfg) {
  const p = job.payload || {};
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };
  const acc = {
    done: Number(p.done) || 0,
    failed: Number(p.failed) || 0,
    profiles: Number(p.profiles) || 0,
    fails: p.fails || [],
    okNames: p.okNames || []
  };

  if (!cfg.enabled) {
    const r = { errMsg: 'ERP 直连未启用' };
    const l = tail(log.concat([r.errMsg]));
    await stepJob(id, { state: 'failed', log: l, result: r });
    return { success: false, state: 'failed', log: l, result: r };
  }

  if (phase === 'login') {
    try {
      const s = await ensureSession(cfg, log);
      await newPageGuid(s.cookie);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      const l = tail(log.concat(['连接 ERP 失败：' + msg]));
      const r = { errMsg: msg, locked: !!(e && e.locked) };
      await stepJob(id, { state: 'failed', log: l, progress: '连接 ERP 失败', result: r });
      return { success: false, state: 'failed', log: l, progress: '连接 ERP 失败', result: r };
    }
    // 名单放在这一步算：jobStart 必须毫秒级返回，不能在启动那步扫全表
    let tg = { batch: [], todo: 0, total: 0 };
    try { tg = await custSyncTargets(p.limit || 20); } catch (e) {}
    if (!tg.batch.length) {
      const patch = {
        log: tail(log.concat(['没有待匹配的客户：共 ' + (tg.total || 0) + ' 条客户记录，都已映射或未填公司名'])),
        progress: '没有待匹配的客户', state: 'done',
        result: { done: 0, failed: 0, profiles: 0, todo: tg.todo, total: tg.total, batch: 0, fails: [], okNames: [] }
      };
      const u = await stepJob(id, patch);
      return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
    }
    const patch = {
      log: tail(log.concat(['待匹配 ' + tg.batch.length + ' 个（剩余 ' + tg.todo + '）'])),
      progress: '开始匹配，共 ' + tg.batch.length + ' 个…',
      payload: Object.assign({}, acc, { phase: 'work', idx: 0, limit: p.limit || 20, targets: tg.batch, todo: tg.todo, total: tg.total })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  const targets = p.targets || [];
  const idx = Number(p.idx) || 0;
  const finish = function (extraLog) {
    const patch = {
      log: tail(log.concat(extraLog ? [extraLog] : [])),
      progress: '✅ 完成：成功 ' + acc.done + ' / 对不上 ' + acc.failed,
      state: 'done',
      result: {
        done: acc.done, failed: acc.failed, profiles: acc.profiles,
        todo: p.todo || targets.length, total: p.total || 0, batch: targets.length,
        fails: acc.fails.slice(0, 10), okNames: acc.okNames.slice(0, 10)
      }
    };
    return patch;
  };
  if (idx >= targets.length) {
    const patch = finish('✅ 全部比对完毕');
    const u = await stepJob(id, patch);
    return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
  }

  const t = targets[idx];
  let line = '';
  try {
    const want = normCustKey(t.company);
    // 🚨 全字段命中红线（用户明确要求）：客户映射**严禁模糊搜索**，只认「归一化后完全一致」。
    //    不做「搜到 1 条就自动绑定」之类的兜底 —— ERP 查询本身就是模糊的，近似命中就可能绑错人，
    //    而映射一旦写错，之后该客户的每张单都会开到别人头上。绑不上就留给管理员逐条确认。
    const r = await queryCustomerRich(cfg, t.company, function (h) {
      return normCustKey(h.name) === want || normCustKey(h.code) === want;
    });
    const exact = r.hit;
    if (!exact || !exact.btypeid) {
      acc.failed++; acc.fails.push(t.company);
      line = t.company + '：ERP 无全字段一致的客户（保持未映射，请手动绑定）';
    } else {
      // t.cid：客户档案 _id（导入/手动客户没有 openid，靠它精确更新档案）
      const w = await writeCustomerMap(t.openid, t.company, {
        erpName: exact.name || t.company, erpCode: exact.code || '', btypeid: exact.btypeid || '',
        erpEtypeid: exact.etypeid || '', erpEtypeName: exact.etypeName || ''
      }, t.cid);
      acc.profiles += w.profiles || 0;
      acc.done++;
      if (acc.okNames.length < 10) acc.okNames.push(t.company);
      // 经手人一并读回并落库：日志里如实写出来，管理员一眼能看出业绩会算给谁
      line = t.company + '：已匹配'
        + (exact.etypeid ? '（经手人 ' + exact.etypeid + (exact.etypeName ? ' ' + exact.etypeName : '') + '）' : '（没读到经手人）');
    }
  } catch (e) {
    acc.failed++; acc.fails.push(t.company);
    line = t.company + '：查询失败（' + ((e && e.message) || e) + '）';
  }

  const nextIdx = idx + 1;
  const ended = nextIdx >= targets.length;
  const patch = {
    log: tail(log.concat([line])),
    progress: '已完成 ' + nextIdx + '/' + targets.length,
    payload: Object.assign({}, acc, { phase: 'work', idx: nextIdx, limit: p.limit || 20, targets: targets, todo: p.todo || targets.length, total: p.total || 0 })
  };
  if (ended) {
    const fin = finish(null);
    patch.state = fin.state;
    patch.progress = fin.progress;
    patch.result = fin.result;
  }
  const u = await stepJob(id, patch);
  return { success: true, done: ended, state: u ? u.state : 'running', progress: patch.progress, log: patch.log, result: patch.result || null };
}

/* ================= 经手人回填（handlerSync） =================
 *
 * 为什么必须有这一步：本系统开单走的是 ERP **私有接口**，不像网页端那样由前端 JS
 * （goodpage.js，我们没有那份源码）在选客户时自动把经手人填进去。我们只能在
 * 「绑定 ERP 客户」那一刻把该客户的经手人从 ERP 档案读回来、存在自己库里，开单时再提交上去。
 *
 * 于是在这次改动**之前**就已绑定的客户，库里只有 btypeid、没有经手人 —— 不补一遍，
 * 「业绩跟客户走」对存量客户等于没生效（老板会遇到「明明改好了，代开同事的单还是算在我头上」）。
 *
 * 安全口径（与「一键匹配」同源，绝不放松）：
 *   · 只认 **btypeid 完全一致** 的命中行，找不到就跳过，绝不按名字近似改映射；
 *   · 只往「已经绑好、只缺经手人」的条目上补写经手人，不动 btypeid / erpName / erpCode 的归属；
 *   · ERP 里该客户本来就没设经手人 → 计入 noHandler（**不是失败**，本来就没得填）；
 *   · 只读 ERP 档案，不写任何单据，不碰账号风控。
 */
async function handlerSyncTargets(limit) {
  const targets = [];
  const openidSeen = {};

  // ① 客户档案（手动建档 / Excel 导入 / 已被合并的档案）
  let archives = [];
  try {
    archives = await fetchAll(db.collection('customers'), {
      company: true, linkedOpenid: true, erpName: true, erpCode: true, erpBtypeid: true, erpEtypeid: true
    });
  } catch (e) { archives = []; }
  archives.forEach((c) => {
    const bt = (c && c.erpBtypeid) ? String(c.erpBtypeid).trim() : '';
    if (!bt) return;                 // 没绑 ERP：那是「一键匹配」的活，不在这里兜
    // '0' = ERP「没设经手人」被旧版误记的脏数据：不算「已记」，允许重读自愈
    //（否则 if (c.erpEtypeid) 会永远跳过它们，卡片上的「经手人 0」修不回来）
    if (c.erpEtypeid && String(c.erpEtypeid).trim() !== '0') return;
    const op = (c.linkedOpenid || '').trim();
    if (op) openidSeen[op] = 1;      // 该 openid 的映射会被 writeCustomerMap 一起写，别在 ② 重复排
    targets.push({
      cid: c._id || '', openid: op, company: (c.company || '').trim(),
      erpName: (c.erpName || '').trim(), erpCode: (c.erpCode || '').trim(),
      btypeid: bt, src: 'archive'
    });
  });

  // ② erpCustomers 映射表（注册用户自己下单时读的就是它）
  let maps = [];
  try { maps = await fetchAll(db.collection('erpCustomers'), {}); } catch (e) { maps = []; }
  maps.forEach((m) => {
    const bt = (m && m.btypeid) ? String(m.btypeid).trim() : '';
    if (!bt) return;
    // 同档案侧：'0' 是旧版误记的脏值，允许重读自愈
    if (m.erpEtypeid && String(m.erpEtypeid).trim() !== '0') return;
    const op = (m._openid || '').trim();
    if (!op || openidSeen[op]) return;
    targets.push({
      cid: '', openid: op, company: '', erpName: (m.erpName || '').trim(),
      erpCode: (m.erpCode || '').trim(), btypeid: bt, src: 'map'
    });
  });

  const n = Math.min(Number(limit) || 20, 200);
  return { batch: targets.slice(0, n), todo: targets.length, total: archives.length + maps.length };
}

// 经手人回填：① 建会话 + 算名单 → ② 每个客户一步（每步 1 次 ERP 查询）
async function jobStepHandlerSync(id, job, cfg) {
  const p = job.payload || {};
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };
  const acc = {
    done: Number(p.done) || 0,
    noHandler: Number(p.noHandler) || 0,
    failed: Number(p.failed) || 0,
    fails: p.fails || [],
    okNames: p.okNames || [],
    // 只在「第一次遇到认不出经手人列」时把 ERP 的真实列名打进日志（一次就够，日志要短）
    keysLogged: !!p.keysLogged
  };
  const summary = function () {
    return '成功 ' + acc.done + ' / 没读到经手人 ' + acc.noHandler + ' / 查不到 ' + acc.failed;
  };

  if (!cfg.enabled) {
    const r = { errMsg: 'ERP 直连未启用' };
    const l = tail(log.concat([r.errMsg]));
    await stepJob(id, { state: 'failed', log: l, result: r });
    return { success: false, state: 'failed', log: l, result: r };
  }

  if (phase === 'login') {
    try {
      const s = await ensureSession(cfg, log);
      await newPageGuid(s.cookie);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      const l = tail(log.concat(['连接 ERP 失败：' + msg]));
      const r = { errMsg: msg, locked: !!(e && e.locked) };
      await stepJob(id, { state: 'failed', log: l, progress: '连接 ERP 失败', result: r });
      return { success: false, state: 'failed', log: l, progress: '连接 ERP 失败', result: r };
    }
    let tg = { batch: [], todo: 0, total: 0 };
    try { tg = await handlerSyncTargets(p.limit || 20); } catch (e) {}
    if (!tg.batch.length) {
      const patch = {
        log: tail(log.concat(['没有需要补经手人的客户：已绑 ERP 的客户都记着经手人了'])),
        progress: '没有需要补的客户', state: 'done',
        result: { done: 0, noHandler: 0, failed: 0, todo: tg.todo, total: tg.total, batch: 0, fails: [], okNames: [] }
      };
      const u = await stepJob(id, patch);
      return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
    }
    const patch = {
      log: tail(log.concat(['待补经手人 ' + tg.batch.length + ' 个（剩余 ' + tg.todo + '）'])),
      progress: '开始读取，共 ' + tg.batch.length + ' 个…',
      payload: Object.assign({}, acc, {
        phase: 'work', idx: 0, limit: p.limit || 20, targets: tg.batch, todo: tg.todo, total: tg.total
      })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  const targets = p.targets || [];
  const idx = Number(p.idx) || 0;
  const finish = function (extraLog) {
    return {
      log: tail(log.concat(extraLog ? [extraLog] : [])),
      progress: '✅ 完成：' + summary(),
      state: 'done',
      result: {
        done: acc.done, noHandler: acc.noHandler, failed: acc.failed,
        todo: p.todo || targets.length, total: p.total || 0, batch: targets.length,
        fails: acc.fails.slice(0, 10), okNames: acc.okNames.slice(0, 10)
      }
    };
  };
  if (idx >= targets.length) {
    const patch = finish('✅ 全部读完');
    const u = await stepJob(id, patch);
    return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
  }

  const t = targets[idx];
  const label = t.company || t.erpName || t.erpCode || t.btypeid;
  let line = '';
  try {
    const bt = String(t.btypeid || '').trim();
    // 拿 ERP 里这套档案的原始行（企业名/编号任一能搜到即可）。
    // queryCustomerRich：默认那 6 个 unit 里没有经手人列，它会自动用宽列补读一次。
    const r = await queryCustomerRich(cfg, t.erpCode || t.erpName || t.company || bt, function (h) {
      // 🚨 只认 btypeid 完全一致的行：靠名字搜回来的近似命中绝不能当作「就是这家」，
      //    否则会把 A 客户的经手人写到 B 客户档案上 —— 之后这家客户的每张单都算错人。
      return !!bt && String(h.btypeid || '').trim() === bt;
    });
    const hit = r.hit;
    if (!hit) {
      acc.failed++; acc.fails.push(label);
      line = label + '：ERP 里找不到编号 ' + bt + ' 的客户（映射可能已过期，请重新绑定）';
    } else if (!hit.etypeid || hit.etypeid === '0') {
      // 没读到经手人。注意：**这不等于「客户在 ERP 里没设」** ——
      // 原始查询只向 ERP 要了 6 个列（units [4,1,2,12,13,17]），经手人那一列压根不在请求里，
      // ERP 就不会返回它。实测 50 个已绑客户全落在这里，就是这个原因。
      // 🚨 etypeid='0' 也算没读到：ERP 用 '0' 表示「没设」（pickHandler 源头已滤，
      //    这里再挡一道，防未来改动把 '0' 又放进来了）。
      acc.noHandler++;
      line = label + '：没读到经手人（尚未确认是客户没设，还是我们没问到那一列）';
      // 🚨 我们手里没有这份档案查询的原始返回（save.har 只录了单据保存），
      //    「经手人」到底叫什么列只能由 ERP 自己说了算。queryCustomerRich 已经用
      //    宽列（units 1..17）补读过一次，这里把 ERP 实际返回的**列名 + 整行值**
      //    原样打进日志 —— 只报列名认不出「哪个是经手人」：职员编号是「02」这种
      //    短码、姓名是「郑印」这种汉字，得看到值才能认出来。
      //    一次点击即可自证，不必再去猜字段名、更不该拿生产账号去试错（2026-10-09 试锁过账号）。
      //    要更全的列（units 1..40 + 前端 JS 配置），用「诊断客户档案列名（只读）」。
      if (!acc.keysLogged) {
        acc.keysLogged = true;
        const dump = archiveDumpLines(r.hits,
          'ERP 客户档案实际返回' + (r.wide ? '（宽列查询已摊开）' : '（宽列查询未生效，仅默认列）'), bt);
        dump.forEach(function (d) { line += '\n  ↳ ' + d; });
        line += '\n  ↳ 把带值的这几行发给开发，按真实列名补上后即可同步。';
      }
    } else {
      await writeCustomerMap(t.openid, t.company || hit.name || '', {
        erpName: hit.name || t.erpName, erpCode: hit.code || t.erpCode, btypeid: bt,
        erpEtypeid: hit.etypeid || '', erpEtypeName: hit.etypeName || ''
      }, t.cid);
      acc.done++;
      if (acc.okNames.length < 10) acc.okNames.push(label);
      line = label + '：经手人 ' + hit.etypeid + (hit.etypeName ? ' ' + hit.etypeName : '') + '（已记下）';
    }
  } catch (e) {
    acc.failed++; acc.fails.push(label);
    line = label + '：查询失败（' + ((e && e.message) || e) + '）';
  }

  const nextIdx = idx + 1;
  const ended = nextIdx >= targets.length;
  const patch = {
    log: tail(log.concat([line])),
    progress: '已完成 ' + nextIdx + '/' + targets.length,
    payload: Object.assign({}, acc, {
      phase: 'work', idx: nextIdx, limit: p.limit || 20, targets: targets, todo: p.todo || targets.length, total: p.total || 0
    })
  };
  if (ended) {
    const fin = finish(null);
    patch.state = fin.state;
    patch.progress = fin.progress;
    patch.result = fin.result;
  }
  const u = await stepJob(id, patch);
  return { success: true, done: ended, state: u ? u.state : 'running', progress: patch.progress, log: patch.log, result: patch.result || null };
}

// 商品批量映射的目标名单：所有「还没映射」的型号（已有 ptypeid/erpCode 的一律不动，
// 避免覆盖管理员手工配好的映射）。
// 「ERP 里没有」标记的有效期：过了就再查一次。
// 为什么要有：不跳过它们，每次同步都会把这几千个型号重查一遍，永远收敛不了；
// 但标太久又会漏掉「后来在 ERP 里补录了」的商品，所以给个 7 天的窗口。
const MISS_TTL = 7 * 24 * 60 * 60 * 1000;

async function goodsSyncTargets(limit, opts) {
  const o = opts || {};
  let products = [];
  try { products = await fetchAll(db.collection('products'), { model: true }); } catch (e) { products = []; }
  let maps = [];
  try { maps = await fetchAll(db.collection('erpGoods'), { model: true, erpCode: true, ptypeid: true, erpMissing: true, erpMissingAt: true }); } catch (e) { maps = []; }
  const already = Object.create(null);
  let missing = 0;
  const now = Date.now();
  maps.forEach((m) => {
    const k = String((m && m.model) || '').trim();
    if (!k) return;
    if (m.ptypeid || m.erpCode) { already[k] = 1; return; }
    if (m.erpMissing) {
      const at = m.erpMissingAt ? new Date(m.erpMissingAt).getTime() : 0;
      if (!o.retryMissing && at && (now - at) < MISS_TTL) { already[k] = 1; missing++; }
    }
  });
  const targets = [];
  const seen = Object.create(null);
  products.forEach((p) => {
    const m = ((p && p.model) || '').trim();
    if (m && !already[m] && !seen[m]) { seen[m] = 1; targets.push(m); }
  });
  const n = Math.min(Number(limit) || 300, 600);
  return {
    batch: targets.slice(0, n), todo: targets.length, total: products.length,
    missing: missing
  };
}

// 商品批量映射：① 建会话 + 算名单 → ② 每个型号一步（每步 1 次 ERP 查询）
//
// 🚨 与同步 action `syncGoods` 的区别：那个在一个请求里循环查 60 个型号 = 60 次 ERP 往返，
//    必撞 wx.cloud.callFunction 的 3 秒客户端硬上限（-504003）。这里沿用 custSync 的接力模式，
//    每步只处理 1 个型号，界面还能实时看到进度。
// 🚨 匹配红线（2026-10-18 起）：三级匹配——完全一致 > 编号包含 > 名称包含（见 matchErpHit），
//    每级都有边界/长度/唯一性闸；容差命中的映射带 matchType 落库，界面标注「容差」供人工复核。
//    绝不做「无条件模糊对应」：型号错一点就固化到别的商品上，以后每张单都开错货，而且错得很安静。
async function jobStepGoodsSync(id, job, cfg) {
  const p = job.payload || {};
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };
  const acc = {
    done: Number(p.done) || 0,
    failed: Number(p.failed) || 0,
    missed: Number(p.missed) || 0,
    doneExact: Number(p.doneExact) || 0,
    doneLoose: Number(p.doneLoose) || 0,
    looseModels: p.looseModels || [],
    fails: p.fails || [],
    missSamples: p.missSamples || [],
    okModels: p.okModels || []
  };

  if (!cfg.enabled) {
    const r = { errMsg: 'ERP 直连未启用' };
    const l = tail(log.concat([r.errMsg]));
    await stepJob(id, { state: 'failed', log: l, result: r });
    return { success: false, state: 'failed', log: l, result: r };
  }

  if (phase === 'login') {
    try {
      const s = await ensureSession(cfg, log);
      await newPageGuid(s.cookie);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      const l = tail(log.concat(['连接 ERP 失败：' + msg]));
      const r = { errMsg: msg, locked: !!(e && e.locked) };
      await stepJob(id, { state: 'failed', log: l, progress: '连接 ERP 失败', result: r });
      return { success: false, state: 'failed', log: l, progress: '连接 ERP 失败', result: r };
    }
    // 一次性把 ERP 商品档案整份载入（5 片 ≈ 5 次读库），之后匹配全在内存做。
    // 索引没建过 / 读失败 → 退回逐型号搜 ERP（老行为，保证不断档，但会慢很多）。
    let gidx = null;
    try { gidx = await loadGoodsIndex(); } catch (e) { gidx = null; }

    let tg = { batch: [], todo: 0, total: 0, missing: 0 };
    try { tg = await goodsSyncTargets(p.limit || 300, { retryMissing: !!p.retryMissing }); } catch (e) {}
    if (!tg.batch.length) {
      const patch = {
        log: tail(log.concat(['没有待映射的型号（都已映射，或已标记「ERP 无此商品」）'])),
        progress: '没有待映射的型号', state: 'done',
        result: {
          done: 0, failed: 0, doneExact: 0, doneLoose: 0, looseModels: [],
          todo: 0, total: tg.total, batch: 0, fails: [], okModels: [],
          missed: 0, missSamples: [], missingBefore: tg.missing,
          usedIndex: !!gidx, indexTotal: gidx ? gidx.total : 0
        }
      };
      const u = await stepJob(id, patch);
      return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
    }
    const patch = {
      log: tail(log.concat([
        gidx ? ('已载入 ERP 商品档案 ' + gidx.total + ' 条，本地比对') : '没取到档案索引，改为逐型号查询 ERP（会慢）',
        '待映射 ' + tg.batch.length + ' 个（剩余 ' + tg.todo + '，已标记无此商品 ' + tg.missing + '）'
      ])),
      progress: '开始映射，共 ' + tg.batch.length + ' 个…',
      payload: Object.assign({}, acc, {
        phase: 'work', idx: 0, limit: p.limit || 300, targets: tg.batch,
        todo: tg.todo, total: tg.total, usedIndex: !!gidx,
        indexTotal: gidx ? gidx.total : 0, missingBefore: tg.missing
      })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  const targets = p.targets || [];
  const cur = Number(p.idx) || 0;
  // 每步处理多少个：每处理一个型号就是一次 DB 写，25 个 ≈ 1~2 秒，稳落在 3 秒窗口内。
  // 🚨 旧实现一步只处理 **1 个**型号 —— 2615 个型号要 2615 步，
  //    加上每步还要连一次 ERP，跑一个多小时也跑不完，这才是「改了很多遍一直有未映射」的真因。
  //    有索引时每步 25 个（零 ERP 往返），没有索引时仍按 1 个（每次都要出网）。
  // 统计映射表里当前条数：与本次成功数交叉核对「写入到底有没有落库」。
  const countMappedInDb = async function () {
    try { return (await db.collection('erpGoods').count()).total || 0; } catch (e) { return -1; }
  };
  const finish = function (extraLog, dbMapped) {
    return {
      log: tail(log.concat(extraLog ? [extraLog] : [])),
      progress: '✅ 完成：映射 ' + acc.done + '（精确 ' + acc.doneExact + ' / 容差 ' + acc.doneLoose + '）/ ERP 无此商品 ' + acc.missed,
      state: 'done',
      result: {
        done: acc.done, failed: acc.failed, missed: acc.missed,
        doneExact: acc.doneExact, doneLoose: acc.doneLoose, looseModels: acc.looseModels.slice(0, 10),
        todo: p.todo, total: p.total || 0, batch: targets.length,
        fails: acc.fails.slice(0, 10), okModels: acc.okModels.slice(0, 10),
        missSamples: acc.missSamples.slice(0, 10),
        missingBefore: p.missingBefore || 0,
        usedIndex: !!p.usedIndex, indexTotal: p.indexTotal || 0,
        dbMapped: (dbMapped == null ? -1 : dbMapped)
      }
    };
  };
  if (cur >= targets.length) {
    const patch = finish('✅ 全部比对完毕', await countMappedInDb());
    const u = await stepJob(id, patch);
    return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
  }

  // 有索引 → 本步内的型号全在内存比对，零出网；没索引 → 一步一个（每次都要出网）
  let idxHits = null;
  if (p.usedIndex) {
    try { const gi = await loadGoodsIndex(); if (gi) idxHits = gi.hits; } catch (e) { idxHits = null; }
  }
  const BATCH = idxHits ? 25 : 1;
  const end = Math.min(cur + BATCH, targets.length);
  const lines = [];
  for (let i = cur; i < end; i++) {
    const m = targets[i];
    try {
      const mm = await resolveGoodsHit(cfg, idxHits, m);
      if (!mm || !mm.hit || !mm.hit.ptypeid) {
        // ERP 里确实没有：打标记（否则下次同步又把这批重查一遍，永远收敛不了）
        acc.failed++; acc.missed++;
        if (acc.fails.length < 10) acc.fails.push(m);
        if (acc.missSamples.length < 10) acc.missSamples.push(m);
        try { await markGoodsMissing(m); } catch (e) { /* 标记失败下次再试 */ }
        if (lines.length < 3) lines.push(m + '：ERP 里没有这个商品');
        continue;
      }
      await upsertGoodsMap(m, mm);
      acc.done++;
      if (mm.matchType === 'exact') {
        acc.doneExact++;
      } else {
        acc.doneLoose++;
        if (acc.looseModels.length < 10) acc.looseModels.push(m + '→' + (mm.hit.code || ''));
      }
      if (acc.okModels.length < 10) acc.okModels.push(m);
      if (lines.length < 3) lines.push(m + '：已映射' + (mm.matchType === 'exact' ? '' : '（容差，请复核）'));
    } catch (e) {
      acc.failed++;
      if (acc.fails.length < 10) acc.fails.push(m);
      if (lines.length < 3) lines.push(m + '：写入失败（' + ((e && e.message) || e) + '）');
    }
  }

  const nextIdx = end;
  const ended = nextIdx >= targets.length;
  const patch = {
    log: tail(log.concat(lines)),
    progress: '已处理 ' + nextIdx + '/' + targets.length + '（映射 ' + acc.done + ' / 无此商品 ' + acc.missed + '）',
    payload: Object.assign({}, acc, {
      phase: 'work', idx: nextIdx, limit: p.limit || 300, targets: targets,
      todo: p.todo, total: p.total || 0, usedIndex: !!p.usedIndex,
      indexTotal: p.indexTotal || 0, missingBefore: p.missingBefore || 0
    })
  };
  if (ended) {
    const fin = finish(null, await countMappedInDb());
    patch.state = fin.state;
    patch.progress = fin.progress;
    patch.result = fin.result;
  }
  const u = await stepJob(id, patch);
  return { success: true, done: ended, state: u ? u.state : 'running', progress: patch.progress, log: patch.log, result: patch.result || null };
}

// 撤销任务：一步做「清标记 + 尝试删除 ERP 单据」。
// 删除接口候选逐个推进，每步只试 1 个 —— 这样每步都只有 1 次 HTTPS 往返，不会撞 3 秒。
async function jobStepCancel(id, job, cfg) {
  const p = job.payload || {};
  const orderId = p.orderId || '';
  const phase = p.phase || 'lookup';
  const gateIdx = Number(p.gateIdx) || 0;
  // 🚨 tail 是各 jobStep 函数的局部约定（日志只留最后 30 行）——重写本函数时漏定义
  //    会让撤销第一步就抛 ReferenceError（harness 已抓到，勿删）。
  const tail = function (arr) { return arr.slice(-30); };
  const log = (job.log || []).slice();
  if (!orderId) {
    await stepJob(id, { state: 'failed', result: { errMsg: '任务缺少 orderId' } });
    return { success: false, state: 'failed', result: { errMsg: '任务缺少 orderId' } };
  }

  // 先读订单
  let o = null;
  try {
    o = (await db.collection('orders').doc(orderId).get()).data;
  } catch (e) {
    o = null;
  }
  if (!o) {
    const msg = '订单不存在或读取失败（orderId=' + orderId + '）';
    await stepJob(id, { state: 'failed', log: log.concat([msg]), result: { errMsg: msg } });
    return { success: false, state: 'failed', result: { errMsg: msg }, log: log.concat([msg]) };
  }

  // 本来就没开单记录：只清标记，直接完成（不需要连 ERP）
  if (o.erpStatus !== 'synced' || !o.erpBillNo) {
    await clearErpMark(orderId);
    log.push('该订单本来就没有开单记录，已清理小程序侧标记。');
    await stepJob(id, { state: 'done', log: log, result: { noErpBill: true, billNo: '' } });
    return { success: true, done: true, state: 'done', result: { noErpBill: true }, log: log };
  }

  // 🚨 dryRun 在这里是个陷阱：本任务的删除阶段会**真的调用删除接口**。
  //    只读探测已由 type=probe / probeBill 任务承担（一次删除都不发）。
  //    这里在任何连 ERP 的动作之前显式拒绝，避免有人传 dryRun 以为安全、结果真删了生产单据。
  if (p.dryRun) {
    const msg = 'dryRun 已废弃（它会真的调用删除接口）。请改用只读探测任务 type=probe。';
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log.slice(-30), result: { errMsg: msg } });
    return { success: false, done: true, state: 'failed', result: { errMsg: msg }, log: log };
  }

  // ============ 反查阶段（lookup → lookup2） ============
  // lookup：订单上已有 vchcode 就直接进门禁；没有就按单号反查（GetNextOrLastVchCode
  //         + LoadBill 单号全等核对，2026-10-14 实证，见 queryVchcodeByBillNo）。
  // lookup2：兜底「存在性查询」（IsExistVchNumber + pickVchcodeFromExist 三门禁）。
  if (phase === 'lookup') {
    let vchcode = String(o.erpVchcode || '').trim();
    if (vchcode) {
      log.push('订单已记录 ERP 内部单据ID（vchcode=' + vchcode + '），进入删除门禁。');
      const next = await stepJob(id, {
        log: tail(log), progress: '校验订单状态（1/3）…',
        payload: { orderId: orderId, phase: 'gates', gateIdx: 0 }
      });
      return { success: true, done: false, state: next ? next.state : 'running', progress: '校验订单状态（1/3）…', log: log };
    }
    try {
      const s2 = await ensureSession(cfg, log);
      const looked = await queryVchcodeByBillNo(o.erpBillNo, s2.cookie, cfg);
      if (looked) {
        try { await db.collection('orders').doc(orderId).update({ data: { erpVchcode: looked } }); } catch (e) {}
        log.push('已按单号反查到 ERP 内部单据ID（vchcode=' + looked + '，已通过 LoadBill 单号核对），进入删除门禁。');
        const next = await stepJob(id, {
          log: tail(log), progress: '校验订单状态（1/3）…',
          payload: { orderId: orderId, phase: 'gates', gateIdx: 0 }
        });
        return { success: true, done: false, state: next ? next.state : 'running', progress: '校验订单状态（1/3）…', log: log };
      }
      log.push('按单号反查未命中（GetNextOrLastVchCode/LoadBill 核对未通过）。');
    } catch (e) { log.push('反查 vchcode 失败：' + ((e && e.message) || e)); }
    const next = await stepJob(id, {
      log: tail(log), progress: '存在性查询…',
      payload: { orderId: orderId, phase: 'lookup2' }
    });
    return { success: true, done: false, state: next ? next.state : 'running', progress: '存在性查询…', log: log };
  }

  if (phase === 'lookup2') {
    // 兜底二：存在性查询（IsExistVchNumber，已证实可通的 billWeb 方法）。
    // 它只回答「在/不在」，响应里可能顺带带回已存在单据的内部ID。门禁极严
    // （pickVchcodeFromExist）：Result 必须 === true、键名必须像 ID、值必须纯数字且非 '0'。
    try {
      const s3 = await ensureSession(cfg, log);
      const ex = await apiPost('hHGrasp/areas/scheme/bill/billWeb/IsExistVchNumber', {
        vchcode: '0', vchcodenew: '0', vchtype: Number(VCHTYPE_ORDER),
        billdate: '', billnumber: o.erpBillNo, number: '', computer: '', nwork: 1
      }, s3.cookie);
      const picked = pickVchcodeFromExist(ex);
      if (picked) {
        try { await db.collection('orders').doc(orderId).update({ data: { erpVchcode: picked } }); } catch (e) {}
        log.push('已按单号查存在性拿到 ERP 内部单据ID（vchcode=' + picked + '），进入删除门禁。');
        const next = await stepJob(id, {
          log: tail(log), progress: '校验订单状态（1/3）…',
          payload: { orderId: orderId, phase: 'gates', gateIdx: 0 }
        });
        return { success: true, done: false, state: next ? next.state : 'running', progress: '校验订单状态（1/3）…', log: log };
      }
      log.push('存在性查询的响应里没有可用的内部单据ID（Result=' + (ex && ex.Result) + '）。');
    } catch (e) { log.push('存在性查询失败：' + ((e && e.message) || e)); }
    // 还是没有 vchcode 就无法程序化删除 —— 如实说明，并**不清标记**，
    // 否则会出现「小程序显示待开单、ERP 里单据还在」的两边不一致。
    const msg = '这张单没有记录 ERP 内部单号（vchcode），也无法按单号反查到，无法程序化删除。\n' +
      '请到管家婆手工删掉单据后，回到这里点「仅清标记」。\n' +
      '想查清为什么反查不到：点下方「诊断单据查询（只读）」，把日志发给开发。';
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log, result: { needManual: true, errMsg: msg, billNo: o.erpBillNo } });
    return { success: false, done: true, state: 'failed', needManual: true, result: { needManual: true, errMsg: msg }, log: log };
  }

  if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
    const msg = 'ERP 账号未配置完整，无法删除 ERP 单据。若已手工删除，请改用「仅清标记」。';
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log, result: { errMsg: msg } });
    return { success: false, done: true, state: 'failed', result: { errMsg: msg }, log: log };
  }

  let s = null;
  try {
    s = await ensureSession(cfg, log);
  } catch (e) {
    const msg = '建立 ERP 会话失败：' + ((e && e.message) || String(e));
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log, result: { errMsg: msg, locked: !!(e && e.locked) } });
    return { success: false, done: true, state: 'failed', result: { errMsg: msg }, log: log };
  }

  // ============ 门禁阶段（gates：三道只读校验，每步一道） ============
  // 对应管家婆「销售订单查询」页删除按钮的前置判断，语义一致（见 erpCancelGate）。
  if (phase === 'gates') {
    const vchcode = String(o.erpVchcode || p.vchcode || '').trim();
    if (!vchcode) {
      const msg = '门禁阶段丢失 vchcode（异常，请重试撤销）';
      log.push(msg);
      await stepJob(id, { state: 'failed', log: log.slice(-30), result: { errMsg: msg } });
      return { success: false, done: true, state: 'failed', result: { errMsg: msg }, log: log };
    }
    const g = await erpCancelGate(gateIdx, vchcode, VCHTYPE_ORDER, s.cookie);
    if (g.block) {
      // 🚩 门禁拦截：如实告知原因，**绝不清标记** —— 单据还在 ERP 里。
      const msg = '无法删除：' + g.reason + '\n（单据 ' + o.erpBillNo + ' 仍在 ERP 中，小程序标记保持不变。）';
      log.push('门禁 ' + (gateIdx + 1) + '/3 拦截：' + g.reason);
      log.push(msg);
      await stepJob(id, { state: 'failed', log: log.slice(-30), result: { errMsg: msg, billNo: o.erpBillNo, blocked: true } });
      return { success: false, done: true, state: 'failed', result: { errMsg: msg, blocked: true }, log: log };
    }
    log.push('门禁 ' + (gateIdx + 1) + '/3 通过。');
    if (gateIdx < 2) {
      const progress = '校验订单状态（' + (gateIdx + 2) + '/3）…';
      const next = await stepJob(id, {
        log: tail(log), progress: progress,
        payload: { orderId: orderId, phase: 'gates', gateIdx: gateIdx + 1 }
      });
      return { success: true, done: false, state: next ? next.state : 'running', progress: progress, log: log };
    }
    // 三道门禁全过 → 删除
    const next = await stepJob(id, {
      log: tail(log), progress: '正在删除 ERP 单据…',
      payload: { orderId: orderId, phase: 'delete' }
    });
    return { success: true, done: false, state: next ? next.state : 'running', progress: '正在删除 ERP 单据…', log: log };
  }

  // ============ 删除阶段（delete：实证接口 DeleteDlyOrderForm） ============
  // 前置已全部满足：vchcode 过了单号全等核对、三道门禁放行（未审核单）。
  // ⛔ 红冲禁令：这里只能调 deleteErpOrderForm（真删未审核单），不得改走任何红冲方法。
  const vchcode = String(o.erpVchcode || '').trim();
  if (!vchcode) {
    const msg = '删除阶段丢失 vchcode（异常，请重试撤销）';
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log.slice(-30), result: { errMsg: msg } });
    return { success: false, done: true, state: 'failed', result: { errMsg: msg }, log: log };
  }
  let ok = false, lastErr = '';
  try {
    ok = await deleteErpOrderForm(vchcode, VCHTYPE_ORDER, s.cookie);
    if (!ok) lastErr = 'DeleteDlyOrderForm 返回值非 0（ERP 未接受删除）';
  } catch (e) {
    lastErr = String((e && e.message) || e).split('\n')[0];
  }
  log.push('删除接口 DeleteDlyOrderForm → ' + (ok ? 'ERP 已接受（返回 0）' : ('被拒：' + lastErr)));

  if (ok) {
    // 删除成功才清标记 —— 顺序不能反，否则中途失败会两边不一致
    await clearErpMark(orderId);
    log.push('ERP 单据已删除，小程序侧标记已清除，订单回到「待开单」。');
    await stepJob(id, { state: 'done', log: log, result: { deleted: true, billNo: o.erpBillNo } });
    return { success: true, done: true, state: 'done', result: { deleted: true, billNo: o.erpBillNo }, log: log };
  }

  // 删除被拒：如实说明并保持标记。两种可能：① 单据还在（去管家婆手工删）；
  // ② 已被手工删过（直接「仅清标记」）。是否真删干净，以人在管家婆里看到的为准。
  const msg = '删除请求未被 ERP 接受' + (lastErr ? ('：' + lastErr) : '') + '。小程序侧标记保持不变。\n' +
    '请到管家婆里确认单据 ' + o.erpBillNo + '：\n' +
    '· 单据还在 → 手工删除后，回来点「撤销开单」重试或点「仅清标记」；\n' +
    '· 单据已不在 → 直接点「仅清标记」。';
  log.push(msg);
  await stepJob(id, { state: 'failed', log: log.slice(-30), result: { errMsg: msg, billNo: o.erpBillNo, needManual: true } });
  return { success: false, done: true, state: 'failed', needManual: true, result: { errMsg: msg, needManual: true }, log: log };
}

// 探测任务：每步只查一个「服务」的方法清单（1 次 GET），把命中结果攒在 payload 里。
// 全程只读 —— 不写单据、不改业务数据，只往 config 里记候选接口名。
async function jobStepProbe(id, job, cfg) {
  const payload = job.payload || {};
  const idx = Number(payload.probeIdx) || 0;
  const found = Array.isArray(payload.found) ? payload.found.slice() : [];
  const log = (job.log || []).slice();

  if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
    const msg = 'ERP 账号未配置完整，无法探测。请先在上方保存账号（公司/用户/密码/账套）。';
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log.slice(-30), result: { errMsg: msg } });
    return { success: false, done: true, state: 'failed', result: { errMsg: msg }, log: log };
  }

  // 全部服务都查完了 → 汇总
  if (idx >= PROBE_SERVICES.length) {
    const paths = [];
    found.forEach(function (f) {
      const p = fullApiPath(f.service, f.method);
      if (p && paths.indexOf(p) < 0) paths.push(p);
    });
    const capped = paths.slice(0, 8);
    let saved = false;
    if (capped.length) {
      try {
        const cur = (await db.collection('config').doc(CONFIG_ID).get()).data || {};
        const nxt = Object.assign({}, cur);
        delete nxt._id;
        nxt.deleteCandidates = capped;
        await db.collection('config').doc(CONFIG_ID).set({ data: nxt });
        saved = true;
      } catch (e) { /* 写不进去不影响展示 */ }
    }
    const msg = capped.length
      ? ('探测完成，共找到 ' + capped.length + ' 个候选删除接口' +
         (saved ? '，已写入配置（下次撤销会优先试它们）' : '（写入配置失败，可截图反馈）') + '：\n' +
         capped.join('\n'))
      : '探测完成：这些服务里都没有找到删除类方法。删除动作可能在其它服务里，请把上面的日志发给开发继续查。';
    log.push(msg);
    await stepJob(id, {
      state: 'done', log: log.slice(-30),
      result: { methods: capped, saved: saved, total: found.length }
    });
    return { success: true, done: true, state: 'done', result: { methods: capped, saved: saved }, log: log };
  }

  let s = null;
  try {
    s = await ensureSession(cfg, log);
  } catch (e) {
    const msg = '建立 ERP 会话失败：' + ((e && e.message) || String(e));
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log.slice(-30), result: { errMsg: msg, locked: !!(e && e.locked) } });
    return { success: false, done: true, state: 'failed', result: { errMsg: msg }, log: log };
  }

  const svc = PROBE_SERVICES[idx];
  const short = svc.split('/').pop();
  let hits = [];
  try {
    const r = await fetchServiceMethods(svc, s.cookie);
    if (r.status >= 400) {
      log.push('查服务 ' + short + ' → HTTP ' + r.status + '（该服务名不存在，跳过）');
    } else {
      hits = extractDeleteMethods(r.body);
      log.push('查服务 ' + short + ' → HTTP ' + r.status + '，' +
        (hits.length ? ('命中 ' + hits.length + ' 个：' + hits.slice(0, 8).join('、')) : '无删除类方法'));
    }
  } catch (e) {
    log.push('查服务 ' + short + ' → 失败：' + String((e && e.message) || e).split('\n')[0]);
  }

  const nextFound = found.concat(hits.map(function (h) { return { service: svc, method: h }; }));
  const next = await stepJob(id, {
    log: log.slice(-30),
    progress: '正在查服务清单（' + (idx + 1) + '/' + PROBE_SERVICES.length + '）',
    payload: { probeIdx: idx + 1, found: nextFound }
  });
  return {
    success: true, done: false, state: next ? next.state : 'running',
    progress: '正在查服务清单（' + (idx + 1) + '/' + PROBE_SERVICES.length + '）', log: log
  };
}

// 单据反查诊断（**全程只读**）：查清「按单号为什么反查不到 vchcode」。
//
// 背景（2026-10-14 线上实例）：订单 BJ202610130001 被误点「仅清除标记」后重开 →
//   撞同号 → 自动恢复「已开单」标记（这段按预期工作）→ 再点「撤销开单」却报
//   「没有 vchcode、按单号也反查不到」。用户在管家婆里确认单据还在、单号一致。
//   ⇒ 查询形态不对，不是单据不在。而我们手里没有销售订单列表页的抓包，
//     继续盲猜 modeName 是撞大运。正确做法：**让 ERP 自己把方法清单交出来**，
//     再把按单号查询的原始响应原样摊开，人一眼定位。
//
// 🚨 只读红线：本任务只发两类请求 —— GET 服务方法清单、一次 GetPagerData 查询。
//   一次写操作都不发（不 SaveBillData / 不删单），可以放心在生产账号上反复跑。
async function jobStepProbeBill(id, job, cfg) {
  const p = job.payload || {};
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };
  const fail = async function (msg, extra) {
    const r = Object.assign({ errMsg: msg }, extra || {});
    const l = tail(log.concat([msg]));
    await stepJob(id, { state: 'failed', log: l, result: r });
    return { success: false, done: true, state: 'failed', log: l, result: r };
  };

  if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
    return await fail('ERP 账号未配置完整，无法诊断。');
  }

  // 网格查询的「发起 + 完整摊开」（pager / pager2 两个阶段共用，提到任务顶部只定义一次）。
  // 🚨 2026-10-14 拆步的产物：原来 pager 一步顺序发 5+ 个请求（guid + 单据页 + 三次网格查询），
  //   在 3 秒硬上限下随时整步被杀 —— 被杀时 stepJob 还没轮到写，连失败日志都不留。
  //   现在每步最多 3 个请求；请求超时压到 2.2 秒（挂住也只损失这一条，留得下失败日志）。
  const dumpGrid = function (tag, modeName, raw) {
    if (raw && raw.__skip) {
      return '按单号查单据（modeName=' + modeName + '，' + tag + '）→ 跳过：' + raw.__skip;
    }
    if (raw && raw.__thrown) {
      return '按单号查单据（modeName=' + modeName + '，' + tag + '）→ 异常：' + raw.__thrown;
    }
    const items = (raw && raw.Result && raw.Result.itemList) || [];
    let dump = '按单号查单据（modeName=' + modeName + '，' + tag + '）→ HTTP ' + (raw && raw.__status)
      + '，Success=' + (raw && raw.Success) + '，返回 ' + items.length + ' 行'
      + ((raw && raw.Error && raw.Error.Message) ? '，Error=' + raw.Error.Message : '');
    if (raw && raw.Result && typeof raw.Result === 'object') {
      dump += '；Result 键：' + Object.keys(raw.Result).slice(0, 12).join(',');
    }
    if (items.length) {
      const keys = Object.keys(items[0] || {});
      dump += '\n  首行字段（' + keys.length + ' 个）：' + keys.slice(0, 40).join(',');
      const sample = {};
      keys.slice(0, 10).forEach(function (k) {
        sample[k] = String(items[0][k] == null ? '' : items[0][k]).slice(0, 30);
      });
      dump += '\n  首行值：' + JSON.stringify(sample);
    } else if (raw) {
      dump += '\n  （列表为空）；响应开头：' + snip(safeJson(raw), 300);
    }
    return dump;
  };
  // 不抛异常也不返回 null：跳过/失败都变成可摊开的标记，调用方一行 push 就有日志
  const runGrid = async function (g, num, modeName, sel, cookie, noFilter) {
    if (!g) return { __skip: '没拿到页面 guid' };
    try {
      return await apiPost('vanGo/application/page/pageCommon/GetPagerData',
        billGridBody(g, num, modeName, sel, cfg, { noFilter: !!noFilter }), cookie, 2200);
    } catch (e) {
      return { __thrown: String((e && e.message) || e).split('\n')[0] };
    }
  };

  // —— 第 1 步：读订单拿单号 + 建会话（登录慢，单独一步，避开冷启动撞 3 秒）——
  if (phase === 'login') {
    let billNo = p.billNo || '';
    if (!billNo && p.orderId) {
      try {
        const o = (await db.collection('orders').doc(p.orderId).get()).data;
        billNo = (o && o.erpBillNo) || '';
      } catch (e) { /* 读不到就只诊断方法清单 */ }
    }
    try {
      const s = await ensureSession(cfg, log);
      // 预热失败绝不能炸掉整个诊断：查询那步自己会再取一次 guid（2026-10-14 加固，
      // 原来是裸 await —— TcBasePage 抽一次风，整个诊断就只剩一句「连接 ERP 失败」）
      try { await newPageGuid(s.cookie); } catch (e) { /* 预热失败无所谓，查询步骤自带重取与兜底 */ }
    } catch (e) {
      return await fail('连接 ERP 失败：' + ((e && e.message) || String(e)), { locked: !!(e && e.locked) });
    }
    const patch = {
      log: tail(log.concat([DIAG_MARK('单据反查诊断 · 全程只读 · 阶段链 登录→方法清单→存在性→页面/JS包→网格查询'),
        billNo
        ? ('会话已建立，目标单据 ' + billNo)
        : '会话已建立（未取到单号，只诊断方法清单）'])),
      progress: '正在查 ERP 服务方法清单…',
      payload: { orderId: p.orderId || '', billNo: billNo, phase: 'methods', svcIdx: 0, methods: [] }
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 2..3 步：逐个服务列方法名（每步 1 次 GET，响应体实况全部落日志）——
  if (phase === 'methods') {
    const idx = Number(p.svcIdx) || 0;
    const methods = (p.methods || []).slice();
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    const svc = BILL_DIAG_SERVICES[idx];
    const short = svc.split('/').pop();
    let names = [];
    let note = '';
    try {
      const r = await fetchServiceMethods(svc, s.cookie);
      if (r.status >= 400) {
        note = '查服务 ' + short + ' → HTTP ' + r.status + '（该路径不存在，跳过）';
      } else {
        names = extractMethodNames(r.body);
        const fns = extractFunctionNames(r.body);
        // 🚨 响应体实况（类型/长度/开头）必须落日志：第一版诊断两个服务都抽到 0 个标识，
        //    却没记下响应体长什么样 —— 是 404 页、空体还是 JS 源码，看一眼开头就能分流。
        note = '服务 ' + short + ' → HTTP ' + r.status + '，' + (r.contentType || '未知类型')
          + '，' + r.length + ' 字节'
          + '；函数 ' + fns.length + ' 个：' + (fns.length ? fns.slice(0, 25).join(' , ') : '（无）')
          + '；标识 ' + names.length + ' 个：' + (names.length ? names.slice(0, 15).join(' , ') : '（无）')
          + '；开头：' + snip(r.body, 100);
      }
    } catch (e) {
      note = '查服务 ' + short + ' → 失败：' + String((e && e.message) || e).split('\n')[0];
    }
    const nextMethods = methods.concat([{ service: svc, names: names }]);
    const nextIdx = idx + 1;
    const patch = {
      log: tail(log.concat([note])),
      progress: nextIdx < BILL_DIAG_SERVICES.length
        ? ('正在查服务清单（' + (nextIdx + 1) + '/' + BILL_DIAG_SERVICES.length + '）…')
        : '正在按单号查存在性…',
      payload: {
        orderId: p.orderId || '', billNo: p.billNo || '',
        phase: nextIdx < BILL_DIAG_SERVICES.length ? 'methods' : 'exist',
        svcIdx: nextIdx, methods: nextMethods
      }
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 4 步：按单号查存在性（IsExistVchNumber，完整原始响应全部摊开）——
  // 这是**已证实可通**的 billWeb 方法（开单前查重一直在调它），按单号回答「在/不在」。
  // 它的响应里可能顺带带回已存在单据的内部ID —— 有它反查就不用再猜网格查询形态。
  // 只读：一次存在性查询，不写任何数据。
  if (phase === 'exist') {
    const billNo = p.billNo || '';
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    const lines = [];
    let exists = '';
    if (!billNo) {
      lines.push('没有目标单号，跳过存在性查询');
    } else {
      let dup = null;
      try {
        dup = await apiPost('hHGrasp/areas/scheme/bill/billWeb/IsExistVchNumber', {
          vchcode: '0', vchcodenew: '0',
          vchtype: Number(VCHTYPE_ORDER),
          billdate: '', billnumber: billNo, number: '', computer: '', nwork: 1
        }, s.cookie, 2200);
      } catch (e) {
        lines.push('按单号查存在性失败：' + String((e && e.message) || e).split('\n')[0]);
      }
      if (dup) {
        exists = dup.Result === true ? 'yes' : (dup.Result === false ? 'no' : '');
        lines.push('按单号查存在性 IsExistVchNumber(' + billNo + ') → '
          + (exists === 'yes' ? 'ERP 里**有**这个单号' : (exists === 'no' ? 'ERP 里没有这个单号' : '结果不确定'))
          + '；原始响应：' + snip(safeJson(dup), 600));
        const vcs = [];
        findVchcodeFields(dup, '', vcs, 0);
        lines.push(vcs.length
          ? '响应里带数字的 vch 字段（撤销链路会按「Result===true + 键名像 ID + 纯数字非 0」的门禁挑）：' + vcs.join(' , ')
          : '响应里没有带数字的 vch 字段（该方法只回答“在/不在”，不给内部ID）');
      }
    }
    const patch = {
      log: tail(log.concat(lines)),
      progress: '正在验证按单号反查（实证链路，只读）…',
      payload: Object.assign({}, p, { phase: 'reverse', exists: exists })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 4.5 步：按单号反查验证（实证链路，全程只读）——
  // 🚨 2026-10-14 坐实的真实方法：GetNextOrLastVchCode（调出指定单据）+ LoadBill 单号全等核对。
  //   诊断在这里跑一遍与撤销链路**完全相同**的调用（复用 queryVchcodeByBillNo），
  //   日志直接给出「反查能不能命中」的结论 —— 用户重跑诊断即可自证修复，不用再来回传日志。
  if (phase === 'reverse') {
    const billNo = p.billNo || '';
    const lines = [];
    let hit = '';
    if (!billNo) {
      lines.push('没有目标单号，跳过反查验证');
    } else {
      let s = null;
      try { s = await ensureSession(cfg, log); } catch (e) {
        return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
      }
      // 先单独跑解析步，把两步的原始响应都摊到日志里（撤销链路封装在函数里看不到）
      let vc = NaN;
      try {
        const j = await apiPost('hHGrasp/areas/scheme/bill/billWeb/GetNextOrLastVchCode', {
          vchtype: Number(VCHTYPE_ORDER), vchcode: 99999999, lastornext: 2, right: 0, number: billNo
        }, s.cookie, 2200);
        vc = unwrapErpValue(j);
        lines.push('① GetNextOrLastVchCode(' + billNo + ') → ' + (isFinite(vc) ? ('vchcode=' + vc) : ('结果不确定；原始响应：' + snip(safeJson(j), 300))));
      } catch (e) {
        lines.push('① GetNextOrLastVchCode 失败：' + String((e && e.message) || e).split('\n')[0]);
      }
      if (isFinite(vc) && vc > 0) {
        try {
          const j2 = await apiPost('hHGrasp/areas/scheme/bill/billWeb/LoadBill', {
            pageParams: {
              vchcode: 0, vchtype: Number(VCHTYPE_ORDER), ReadOnly: true, isnextlast: true,
              billopenstate: 1, newvchcode: vc, number: billNo
            },
            objectType: {
              details: 'BakDlyOrder', account: 'OrderBankCash', preferential: 'BakPref',
              lastOrNext: 2, right: 0
            }
          }, s.cookie, 2200);
          const res = j2 && j2.Result;
          if (res) {
            const backNo = String(res.number == null ? '' : res.number).trim();
            lines.push('② LoadBill → 单号=' + JSON.stringify(backNo) + '；vchcode=' + res.vchcode
              + '；日期=' + (res.date || '') + '；客户=' + (res.bfullname || '') + '；金额=' + (res.total || '')
              + '；审核状态=' + (res.auditstate === undefined ? '' : res.auditstate));
            if (backNo === billNo) {
              hit = String(res.vchcode);
              lines.push('✅ 单号全等核对通过：vchcode ' + hit + ' 确是 ' + billNo + ' —— 撤销开单可以自动删除这张单。');
            } else {
              lines.push('❌ 单号核对不通过（回读单号 ≠ ' + billNo + '），撤销链路会安全放弃，绝不拿它删单。');
            }
          } else {
            lines.push('② LoadBill 未返回单据（' + snip(safeJson(j2), 200) + '）');
          }
        } catch (e) {
          lines.push('② LoadBill 失败：' + String((e && e.message) || e).split('\n')[0]);
        }
      }
      // 再跑一遍与撤销链路完全相同的封装函数，确认「封装版」也命中
      try {
        const wrapped = await queryVchcodeByBillNo(billNo, s.cookie, cfg);
        lines.push(wrapped
          ? ('③ 撤销链路封装版反查 → vchcode=' + wrapped + '（一致，撤销开单可直接用）')
          : '③ 撤销链路封装版反查 → 未命中（与上面两步的明细对照看原因）');
        if (!hit && wrapped) hit = wrapped;
      } catch (e) {
        lines.push('③ 封装版反查异常：' + String((e && e.message) || e).split('\n')[0]);
      }
    }
    const patch = {
      log: tail(log.concat(lines)),
      progress: '正在找 ERP 前端页面与 JS 包…',
      payload: Object.assign({}, p, { phase: 'pages', reverseHit: hit })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 5 步：从已知页面 HTML 里找 JS 包和单据页 URL ——
  // 真实方法名只存在于 ERP 自己的前端代码里；页面路径（Xxx/YyyPage）是拿
  // **绑定在单据页上**的 pageRandomGuid 的前提（guid 认页面，档案页的 guid 查不到单据网格）。
  if (phase === 'pages') {
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    const lines = [];
    const srcs = [];
    const pageUrls = [];
    const targets = [
      { label: '基础档案页 Tc/TcBasePage', path: 'Tc/TcBasePage' },
      { label: '站点根目录', path: '' }
    ];
    for (let ti = 0; ti < targets.length; ti++) {
      const t = targets[ti];
      try {
        const r = await request(SESSION.base + '/yunerp362557/' + t.path, {
          method: 'GET', headers: { Cookie: s.cookie }, timeout: 2000
        });
        const body = String(r.body || '');
        const js = (body.match(/(?:src|href)\s*=\s*["'][^"']+\.js[^"']*["']/gi) || [])
          .map(function (x) { return x.replace(/^[^"']*["']/, '').replace(/["']$/, ''); });
        const pages = extractPagePaths(body);
        js.forEach(function (u) { if (srcs.indexOf(u) < 0 && srcs.length < 30) srcs.push(u); });
        pages.forEach(function (u) { if (pageUrls.indexOf(u) < 0 && pageUrls.length < 20) pageUrls.push(u); });
        lines.push(t.label + ' → HTTP ' + r.status + '，' + body.length + ' 字节'
          + '；JS 包 ' + js.length + ' 个：' + (js.slice(0, 10).join(' , ') || '（一个都没有）'));
        lines.push('  页面路径 ' + pages.length + ' 个：' + (pages.slice(0, 15).join(' , ') || '（无）')
          + '；开头：' + snip(body, 80));
      } catch (e) {
        lines.push(t.label + ' 取失败：' + String((e && e.message) || e).split('\n')[0]);
      }
    }
    const hasBundle = srcs.length > 0;
    const patch = {
      log: tail(log.concat(lines)),
      progress: hasBundle ? '正在读前端 JS 包，抽真实方法名…' : '正在原样查询单据网格…',
      payload: Object.assign({}, p, {
        phase: hasBundle ? 'bundle' : 'pager',
        bundleSrcs: srcs, bundleTried: [], bundleRound: 0, pageUrls: pageUrls
      })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 6..8 步：读前端 JS 包，抽真实「服务/方法」引用（每次 1 个包）——
  // 包里出现过的方法名是**真实存在**的，比猜 modeName / 方法名靠谱得多。
  if (phase === 'bundle') {
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    const srcs = (p.bundleSrcs || []).slice();
    const tried = (p.bundleTried || []).slice();
    const round = Number(p.bundleRound) || 0;
    // 选包：没试过的优先，名字像入口/单据相关的排前面；一次只读 1 个包
    //（云函数 3 秒硬上限，读完一个是一个；超大包会被 fetchWithBudget 掐断，拿到部分也算数）。
    const rest = srcs.filter(function (u) { return tried.indexOf(u) < 0; });
    const PREFER = /app|main|index|bill|vch|order|sale|script|bundle|vendor/i;
    rest.sort(function (a, b) {
      return (PREFER.test(b) ? 1 : 0) - (PREFER.test(a) ? 1 : 0);
    });
    const pick = rest[0] || '';
    const lines = [];
    let svcHits = [];
    if (!pick) {
      lines.push('没有更多 JS 包可读');
    } else {
      let abs = pick;
      if (!/^https?:/i.test(abs)) {
        try { abs = new URL(abs, SESSION.base + '/yunerp362557/').toString(); } catch (e) { /* 解析失败就用原样 */ }
      }
      try {
        const r = await fetchWithBudget(abs, s.cookie, 2097152, 2200);
        svcHits = extractServiceMethods(r.body);
        const pages = extractPagePaths(r.body);
        lines.push('JS 包 ' + pick + ' → HTTP ' + r.status + '，' + r.length + ' 字节'
          + (r.truncated ? '（超大包，只读了开头一部分）' : '')
          + '；服务/方法引用 ' + svcHits.length + ' 个：'
          + (svcHits.slice(0, 30).join(' , ') || '（一个都没匹配到）'));
        if (pages.length) lines.push('  其中的页面路径：' + pages.slice(0, 15).join(' , '));
      } catch (e) {
        lines.push('JS 包 ' + pick + ' 读取失败（可能太大或超时）：' + String((e && e.message) || e).split('\n')[0]);
      }
    }
    const nextTried = tried.concat(pick ? [pick] : []);
    const more = nextTried.length < srcs.length && round < 2;
    const patch = {
      log: tail(log.concat(lines)),
      progress: more ? '正在读下一个 JS 包…' : '正在原样查询单据网格…',
      payload: Object.assign({}, p, {
        phase: more ? 'bundle' : 'pager',
        bundleTried: nextTried, bundleRound: round + 1,
        bundleMethods: (p.bundleMethods || []).concat(svcHits).slice(0, 100)
      })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 倒数第二步：结论 + 两种网格形态（带单号过滤 / 不带过滤）——
  // 🚨 2026-10-14 拆步：原来这一步顺序发 5+ 个请求（guid + 单据页 + 三次网格查询），
  //   3 秒硬上限下随时整步被杀 —— 被杀时 stepJob 还没轮到写，连失败日志都不留。
  //   拆成 pager / pager2 两步后每步最多 3 个请求；结论与疑似方法放在前一步，
  //   即使后一步被掐，人也能拿到核心答案。
  if (phase === 'pager') {
    const billNo = p.billNo || '';
    const methods = p.methods || [];
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    let guid = '';
    try { guid = await newPageGuid(s.cookie); } catch (e) { /* 拿不到就跳过这步 */ }

    // 汇总「疑似可按单号取单据」的方法：名字带 取/查/单据 语义，
    // 且**绝不含删除语义** —— 诊断目的是找只读取数的方法，把删除方法列进来会诱导人去点，危险。
    // 来源有两个：服务清单端点 + 前端 JS 包里的真实调用（后者更可靠）。
    const suspects = [];
    const consider = function (n) {
      if (!n || DEL_WORD.test(n)) return;
      if (!/get|query|load|find|search|list|vch|bill|number|exist|check|info|data/i.test(n)) return;
      if (suspects.indexOf(n) < 0) suspects.push(n);
    };
    methods.forEach(function (m) {
      (m.names || []).forEach(consider);
    });
    (p.bundleMethods || []).forEach(consider);

    const lines = [];
    if (p.exists === 'yes') {
      lines.push('结论先行：单号 ' + billNo + ' 在 ERP 里**确实存在**（存在性查询确认）—— 反查不到纯粹是查询形态问题，不是单据不在。');
    } else if (p.exists === 'no') {
      lines.push('结论先行：存在性查询说 ERP 里没有 ' + billNo + ' —— 要么单号被改过，要么单据已删。');
    }
    lines.push(suspects.length
      ? ('疑似可「按单号取单据」的方法（' + suspects.length + ' 个）：' + suspects.slice(0, 20).join(' , '))
      : '服务清单和 JS 包里都没看到明显的「按单号取单据」方法 —— 请把上面的原始清单发给开发。');

    const modeName = BILL_GRID_MODES[0];
    // 形态①：带单号过滤（反查真实发出的请求，billGridBody 保证诊断与反查同形）。
    // 形态②：**不带任何过滤**列一遍 —— 能列出单据 ⇒ modeName 是对的，只是过滤姿势不对；
    //         列不出来 ⇒ modeName/页面形态就不对，别再在过滤条件上浪费时间。
    //         （第一版诊断只试了形态①，0 行时两种原因分不开。）
    const q1 = billNo ? await runGrid(guid, billNo, modeName, '', s.cookie, false) : null;
    if (q1) lines.push(dumpGrid('带单号过滤（反查原形）', modeName, q1));
    const q2 = await runGrid(guid, '', modeName, '', s.cookie, true);
    if (q2) lines.push(dumpGrid('不带过滤（验证形态能否列出单据）', modeName, q2));

    const patch = {
      log: tail(log.concat(lines)),
      progress: '正在换单据页 guid 再查一次…',
      payload: Object.assign({}, p, { phase: 'pager2', suspects: suspects.slice(0, 20) })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 最后一步：换「单据页」的 pageRandomGuid 再试 + 收尾汇总 ——
  // guid 是认页面的：拿档案页（TcBasePage）的 guid 查单据网格，查不到才是正常的。
  if (phase === 'pager2') {
    const billNo = p.billNo || '';
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    const lines = [];
    const modeName = BILL_GRID_MODES[0];
    const selJson = JSON.stringify({
      assistant7: '', assistant8: '', param: {},
      modeName: modeName,
      units: [4, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
      ktypeId: (cfg && cfg.ktypeid) || '00001', btypeId: '', wtypeId: ''
    });
    const pageUrls = (p.pageUrls || []).filter(function (u) {
      return /bill|vch|order/i.test(u) && !/\.js$/i.test(u);
    });
    let pageGuid = '';
    if (pageUrls.length) {
      const bp = pageUrls[0];
      try {
        const r = await request(SESSION.base + '/yunerp362557/' + bp, {
          method: 'GET', headers: { Cookie: s.cookie }, timeout: 2000
        });
        const m = String(r.body || '').match(/pageRandomGuid["']?\s*[:=]\s*["']?([0-9a-fA-F]{32})/);
        if (m) pageGuid = m[1];
        lines.push('单据页 ' + bp + ' → HTTP ' + r.status + '，'
          + (pageGuid ? '拿到页面 guid（' + pageGuid.slice(0, 8) + '…）' : '没拿到 pageRandomGuid'));
      } catch (e) {
        lines.push('单据页 ' + bp + ' 取失败：' + String((e && e.message) || e).split('\n')[0]);
      }
    }
    if (pageGuid && billNo) {
      const q3 = await runGrid(pageGuid, billNo, modeName, selJson, s.cookie, false);
      if (q3) lines.push(dumpGrid('单据页 guid + 带单号过滤', modeName, q3));
    }
    // 🚨 2026-10-14：按单号反查已按真实方法名接上（GetNextOrLastVchCode + LoadBill 单号核对，
    //   第 4.5 步 reverse 就是撤销链路的同款调用）。汇总口径改为「自证」而不是「求开发」。
    const reverseHit = p.reverseHit || '';
    lines.push('———— 诊断结论 ————');
    if (reverseHit) {
      lines.push('✅ 实证反查链路已接通：' + billNo + ' ↔ vchcode ' + reverseHit
        + '（GetNextOrLastVchCode 解析 + LoadBill 单号全等核对）。\n'
        + '「撤销开单」现在会：反查 → 三道门禁（审核/执行/可删）→ DeleteDlyOrderForm 删单 → 清标记。\n'
        + '对这张单点一次「撤销开单」即可验证全链路（未审核单才会被删，已审核单会被门禁拦下）。');
    } else {
      lines.push('⚠️ 本张单的反查验证未命中（明细见上方 ①②③ 步）。若单据在 ERP 里确实存在，'
        + '把上面完整日志发给开发继续查。');
    }
    lines.push(DIAG_MARK(reverseHit
      ? '诊断完成：反查链路已按真实方法名接通并自证通过。'
      : '把上面完整日志发给开发：反查验证未命中，需要继续排查。'));

    const r = {
      billNo: billNo,
      exists: p.exists || '',
      reverseHit: p.reverseHit || '',
      suspects: (p.suspects || []).slice(0, 20),
      services: (p.methods || []).map(function (m) { return m.service; }),
      bundleMethods: (p.bundleMethods || []).slice(0, 40),
      pageUrls: (p.pageUrls || []).slice(0, 10)
    };
    const l = tail(log.concat(lines));
    await stepJob(id, { state: 'done', log: l, result: r, progress: '诊断完成' });
    return { success: true, done: true, state: 'done', log: l, result: r };
  }

  return await fail('未知诊断阶段 ' + phase);
}

/* ================= 客户档案列名诊断（probeCust） =================
 *
 * 背景（2026-10-14）：经手人同步做了两轮都读不到 ——
 *   ① 默认 6 列（units [4,1,2,12,13,17]）里没有经手人列；
 *   ② v1.3.15 加宽到 units 1..17，50 个已绑客户**仍然**全判「没设经手人」。
 *   而用户在管家婆网页里亲眼看到：基本信息 → 单位信息列表**有「默认经手人」列**，
 *   值就是职员（郑印 / 兰越 / 张凯林…；职员表：编号 01~11、0000000000 + 姓名）。
 *   ⇒ 不是 ERP 没有，是我们问列的姿势不对：这一列的 unit 编号在 17 之外，
 *     或者压根不由 units 决定（由 ERP 按 modeName 默认列集给）。
 *
 * 本任务**全程只读**（一次写请求都不发：不 SaveBillData、不删单、不改映射），
 * 可以放心在生产账号上反复跑。一次点击把三路证据都拿回来：
 *   ① units 1..40 宽列查询 → 整行 key=value 摊开（列名 + 值都有，值能认出职员）；
 *   ② units 传**空数组** → 不指定列集，让 ERP 按 modeName 自己的默认列集返回；
 *   ③ 抓 TcBasePage / 站点根目录的前端 JS → grep「经手人 / vchbtype」，
 *      前端网格配置里藏着这一列真正的 dataField 与 units 编号。
 * 人把日志复制回来，按真实列名补进 pickHandler 候选表即可，不必再拿生产账号试错
 * （2026-10-09 就因为试错把账号试锁过）。
 */
// 宽列集：units 1..40。默认 6 列与 v1.3.15 的 1..17 都不含经手人列（50 个已绑客户实测），
// 而单位信息列表页明明显示「默认经手人」⇒ 这一列的 unit 编号只可能在 17 之外。
// ERP 会忽略无效 unit，多问不吃亏。
const CUST_PROBE_UNITS = [4, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17,
  18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40];

async function jobStepProbeCust(id, job, cfg) {
  const p = job.payload || {};
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };
  const fail = async function (msg, extra) {
    const r = Object.assign({ errMsg: msg }, extra || {});
    const l = tail(log.concat([msg]));
    await stepJob(id, { state: 'failed', log: l, result: r });
    return { success: false, done: true, state: 'failed', log: l, result: r };
  };

  if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
    return await fail('ERP 账号未配置完整，无法诊断。');
  }

  // —— 第 1 步：选一家「已绑 ERP 但没记经手人」的客户当靶子 + 建会话 ——
  //   （登录慢，单独一步，避开冷启动撞 3 秒）
  if (phase === 'login') {
    let kw = String(p.keyword || '').trim();
    let wantBt = '';
    let label = '';
    if (!kw) {
      try {
        const tg = await handlerSyncTargets(1);
        const t = (tg.batch || [])[0] || null;
        if (t) {
          kw = (t.erpCode || t.erpName || t.company || '').trim();
          wantBt = (t.btypeid || '').trim();
          label = (t.company || t.erpName || t.erpCode || '').trim();
        }
      } catch (e) { /* 选不到靶子就用空关键词全量查，诊断照样能摊列名 */ }
    }
    try {
      const s = await ensureSession(cfg, log);
      // 预热失败绝不能炸掉整个诊断：查询那步自己会再取一次 guid（2026-10-14 加固）
      try { await newPageGuid(s.cookie); } catch (e) { /* 预热失败无所谓，查询步骤自带重取与兜底 */ }
    } catch (e) {
      return await fail('连接 ERP 失败：' + ((e && e.message) || String(e)), { locked: !!(e && e.locked) });
    }
    const patch = {
      log: tail(log.concat([DIAG_MARK('客户档案列名诊断 · 全程只读 · 阶段链 登录→宽列1..40→默认列集→页面/JS包→汇总'),
        kw
        ? ('会话已建立，诊断目标 ' + (label || kw) + (wantBt ? '（ERP 编号 ' + wantBt + '）' : ''))
        : '会话已建立（没有待补经手人的客户，改用空关键词全量查）'])),
      progress: '正在用宽列（units 1..40）查询客户档案…',
      payload: { keyword: kw, wantBtypeid: wantBt, phase: 'unitsA' }
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 2 步：units 1..40 宽列查询，整行摊开 ——
  if (phase === 'unitsA') {
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    let lines = [];
    let verdict = null;
    try {
      const hits = await queryArchive(cfg, 'b', p.keyword || '', {
        units: CUST_PROBE_UNITS, raw: true, count: 5
      });
      lines = archiveDumpLines(hits, '宽列查询（units 1..40）', p.wantBtypeid || '');
      // 判定在此刻做（原始行还在手上）；默认列集那步会覆盖它，两次都没拿到行才算 nocoll
      verdict = handlerVerdictFromRow(hits, p.wantBtypeid || '');
    } catch (e) {
      lines = ['宽列查询（units 1..40）失败：' + String((e && e.message) || e).split('\n')[0]
        + '（ERP 可能不接受 17 以外的 unit，下一步再看默认列集）'];
    }
    const patch = {
      log: tail(log.concat(lines)),
      progress: '正在让 ERP 按默认列集再查一次…',
      payload: Object.assign({}, p, { phase: 'unitsB', verdict: verdict || p.verdict || null })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 3 步：units 传空数组（ERP 默认列集）再查一次 ——
  if (phase === 'unitsB') {
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    let lines = [];
    let verdict = null;
    try {
      const hits = await queryArchive(cfg, 'b', p.keyword || '', {
        units: [], raw: true, count: 5
      });
      lines = archiveDumpLines(hits, '默认列集查询（units 不指定，由 ERP 自己决定）', p.wantBtypeid || '');
      // 🚨 结论必须在这里（还拿得到原始行对象时）判定完，不能留到 summary 再去解析日志文本：
      //    日志每步都被 slice(-30) 截断，等 summary 时「整行值」早被裁掉 ⇒ 只会误判成 nocoll。
      verdict = handlerVerdictFromRow(hits, p.wantBtypeid || '');
    } catch (e) {
      lines = ['默认列集查询失败：' + String((e && e.message) || e).split('\n')[0]];
    }
    const patch = {
      log: tail(log.concat(lines)),
      progress: '正在抓 ERP 前端页面，找这一列的真实配置…',
      payload: Object.assign({}, p, {
        phase: 'pages', bundleSrcs: [], bundleTried: [], bundleRound: 0, pageUrls: [],
        // 默认列集查询拿不到行时，保留上一阶段（宽列）的判定，别让后面的阶段把它抹成 unknown
        verdict: verdict || p.verdict || null
      })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 4 步：抓前端页面（TcBasePage / 根目录），抽 JS 包与页面路径 ——
  if (phase === 'pages') {
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    const lines = [];
    const srcs = [];
    const pageUrls = [];
    const targets = [
      { label: '基础档案页 Tc/TcBasePage', path: 'Tc/TcBasePage' },
      { label: '站点根目录', path: '' }
    ];
    for (let ti = 0; ti < targets.length; ti++) {
      const t = targets[ti];
      try {
        const r = await request(SESSION.base + '/yunerp362557/' + t.path, {
          method: 'GET', headers: { Cookie: s.cookie }, timeout: 2000
        });
        const body = String(r.body || '');
        const js = (body.match(/(?:src|href)\s*=\s*["'][^"']+\.js[^"']*["']/gi) || [])
          .map(function (x) { return x.replace(/^[^"']*["']/, '').replace(/["']$/, ''); });
        const pages = extractPagePaths(body);
        js.forEach(function (u) { if (srcs.indexOf(u) < 0 && srcs.length < 30) srcs.push(u); });
        pages.forEach(function (u) { if (pageUrls.indexOf(u) < 0 && pageUrls.length < 20) pageUrls.push(u); });
        lines.push(t.label + ' → HTTP ' + r.status + '，' + body.length + ' 字节'
          + '；JS 包 ' + js.length + ' 个：' + (js.slice(0, 10).join(' , ') || '（一个都没有）'));
        lines.push('  页面路径 ' + pages.length + ' 个：' + (pages.slice(0, 15).join(' , ') || '（无）'));
        // 页面本身就可能带网格配置（caption「默认经手人」旁边就是 dataField）
        grepContext(body, '默认经手人|经手人|vchbtype', 3).forEach(function (c) {
          lines.push('  页面里命中：' + c);
        });
      } catch (e) {
        lines.push(t.label + ' 取失败：' + String((e && e.message) || e).split('\n')[0]);
      }
    }
    const hasBundle = srcs.length > 0;
    const patch = {
      log: tail(log.concat(lines)),
      progress: hasBundle ? '正在读前端 JS 包，找经手人列配置…' : '正在汇总诊断结果…',
      payload: Object.assign({}, p, {
        phase: hasBundle ? 'bundle' : 'summary',
        bundleSrcs: srcs, bundleTried: [], bundleRound: 0, pageUrls: pageUrls
      })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 5..6 步：读前端 JS 包，grep 经手人 / vchbtype 配置（每次 1 个包，最多 2 个）——
  if (phase === 'bundle') {
    let s = null;
    try { s = await ensureSession(cfg, log); } catch (e) {
      return await fail('建立 ERP 会话失败：' + ((e && e.message) || String(e)));
    }
    const srcs = (p.bundleSrcs || []).slice();
    const tried = (p.bundleTried || []).slice();
    const round = Number(p.bundleRound) || 0;
    const rest = srcs.filter(function (u) { return tried.indexOf(u) < 0; });
    const PREFER = /app|main|index|base|tc|archive|vch|btype|cust|unit|script|bundle|vendor/i;
    rest.sort(function (a, b) {
      return (PREFER.test(b) ? 1 : 0) - (PREFER.test(a) ? 1 : 0);
    });
    const pick = rest[0] || '';
    const lines = [];
    let hits = [];
    if (!pick) {
      lines.push('没有更多 JS 包可读');
    } else {
      let abs = pick;
      if (!/^https?:/i.test(abs)) {
        try { abs = new URL(abs, SESSION.base + '/yunerp362557/').toString(); } catch (e) { /* 解析失败就用原样 */ }
      }
      try {
        const r = await fetchWithBudget(abs, s.cookie, 2097152, 2200);
        hits = grepContext(r.body, '默认经手人|经手人', 4)
          .concat(grepContext(r.body, 'vchbtype', 2))
          .concat(grepContext(r.body, 'etypeid|etype_id', 3));
        lines.push('JS 包 ' + pick + ' → HTTP ' + r.status + '，' + r.length + ' 字节'
          + (r.truncated ? '（超大包，只读了开头一部分）' : '')
          + '；命中 ' + hits.length + ' 处');
        hits.slice(0, 6).forEach(function (h) { lines.push('  ' + h); });
      } catch (e) {
        lines.push('JS 包 ' + pick + ' 读取失败（可能太大或超时）：' + String((e && e.message) || e).split('\n')[0]);
      }
    }
    const nextTried = tried.concat(pick ? [pick] : []);
    const more = nextTried.length < srcs.length && round < 1;   // 最多读 2 个包
    const patch = {
      log: tail(log.concat(lines)),
      progress: more ? '正在读下一个 JS 包…' : '正在汇总诊断结果…',
      payload: Object.assign({}, p, {
        phase: more ? 'bundle' : 'summary',
        bundleTried: nextTried, bundleRound: round + 1,
        bundleHits: (p.bundleHits || []).concat(hits).slice(0, 20)
      })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 最后一步：汇总，直接给结论 ——
  // ⚠️ 不再让用户「找列名发给开发」——认证列已于两份独立日志坐实
  //   （btypeid_definput / btypeid_definputname，ERP 页面 dataField/caption「默认经手人」佐证）。
  //   再转一圈只是让用户白等；这里改成判定 + 指下一步该做什么。
  if (phase === 'summary') {
    const lines = [];
    // 判定结果由 unitsA / unitsB 在拿到原始行时就定好，放在 payload 里带过来。
    // 绝不能在这里回头解析日志文本 —— 每步只保留最后 30 行，整行值早被裁掉了。
    const pv = p.verdict || null;
    const v = (pv && pv.verdict)
      ? pv
      : { verdict: 'nocoll', id: null, name: null, noRow: true };
    lines.push('———— 诊断结论 ————');
    if (v.verdict === 'has') {
      lines.push('✅ 已读到经手人：btypeid_definput=' + (v.id || '（空）')
        + ' · btypeid_definputname=' + (v.name || '（空）'));
    } else if (v.verdict === 'empty') {
      lines.push('ℹ️ ' + HANDLER_VERDICT_ADVICE.empty.split('。')[0] + '。');
    } else {
      lines.push('⚠️ 认证列 btypeid_definput / btypeid_definputname 压根没返回，需要继续查。');
    }
    lines.push(HANDLER_VERDICT_ADVICE[v.verdict]);
    lines.push('（对照职员表：编号 01~11 与 0000000000；姓名 管理员/兰越/郑印/曹骞/商务/聂陈毅/罗红彬/凌郑/康江勇/康新欣/王秋改/张凯林。'
      + '若某列的值命中这份名单，它才是经手人列——上面已排除客户编号/联系人/标志位。）');
    lines.push(DIAG_MARK(v.verdict === 'empty'
      ? '诊断结束：ERP 里这家没设默认经手人，去管家婆「基本信息→单位信息→默认经手人」设一个，再点「同步经手人」回填。'
      : '把上面完整日志发给开发即可。'));
    const r = {
      keyword: p.keyword || '',
      wantBtypeid: p.wantBtypeid || '',
      pageUrls: (p.pageUrls || []).slice(0, 10),
      bundleHits: (p.bundleHits || []).slice(0, 20)
    };
    const l = tail(log.concat(lines));
    await stepJob(id, { state: 'done', log: l, result: r, progress: '诊断完成' });
    return { success: true, done: true, state: 'done', log: l, result: r };
  }

  return await fail('未知诊断阶段 ' + phase);
}

/* ================= 职员表诊断（probeEtype，全程只读） =================
 * 场景：经手人选择器/校验依赖职员表。职员档案字段名（etypeid/efullname/isstop）
 * 是从 ERP 前端源码实证的（definput ↔ efullname ↔ SystemDefine.ETYPEID 家族），
 * 生产用之前仍要一次真实查询坐实——与 probeCust 同款打法：让 ERP 自己摊列名。
 * 两步：登录 → 宽列查询（每步独立，避开冷启动撞 3 秒）。
 */
async function jobStepProbeEtype(id, job, cfg) {
  const p = job.payload || {};
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };
  const fail = async function (msg, extra) {
    const r = Object.assign({ errMsg: msg }, extra || {});
    const l = tail(log.concat([msg]));
    await stepJob(id, { state: 'failed', log: l, result: r });
    return { success: false, done: true, state: 'failed', log: l, result: r };
  };
  if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
    return await fail('ERP 账号未配置完整，无法诊断。');
  }

  // —— 第 1 步：登录（单独一步，登录慢，避开冷启动撞 3 秒）——
  if (phase === 'login') {
    try {
      const s = await ensureSession(cfg, log);
      try { await newPageGuid(s.cookie); } catch (e) { /* 预热失败无所谓，查询步骤自带重取 */ }
    } catch (e) {
      return await fail('连接 ERP 失败：' + ((e && e.message) || String(e)), { locked: !!(e && e.locked) });
    }
    const patch = {
      log: tail(log.concat([DIAG_MARK('职员表诊断 · 全程只读 · 阶段链 登录→宽列查询'), '会话已建立，开始查询职员档案（basetype e / units 1..17）…'])),
      progress: '正在查询 ERP 职员档案…',
      payload: Object.assign({}, p, { phase: 'query' })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  // —— 第 2 步：宽列查询 + 摊列名 + verdict ——
  if (phase === 'query') {
    let rows = [];
    let lines = [];
    let verdict = 'nocoll';
    try {
      const hits = await queryArchive(cfg, 'e', '', { wide: true, count: 50, rawRows: true });
      rows = (hits || []).slice(0, 3).map(function (row) {
        const cut = {};
        Object.keys(row || {}).forEach(function (k) {
          const v = row[k];
          cut[k] = (v == null) ? v : (typeof v === 'object' ? JSON.stringify(v).slice(0, 40) : String(v).slice(0, 40));
        });
        return { _etype: pickEtypeRow(row), _keys: pickEtypeKeys(row), _fields: cut };
      });
      rows.forEach(function (r, i) {
        lines.push('── 第 ' + (i + 1) + ' 行 ──');
        Object.keys(r._fields).forEach(function (k) {
          lines.push('  ' + k + ' = ' + r._fields[k]);
        });
        lines.push('  ⇒ 解析为：编号 ' + (r._etype.etypeid || '（空）') + '，姓名 ' + (r._etype.etypeName || '（空）') + (r._etype.stop ? '（已停用）' : ''));
        lines.push('  ⇒ 命中列名：编号列 ' + (r._keys.id || '（无）') + ' / 姓名列 ' + (r._keys.name || '（无）') + ' / 停用列 ' + (r._keys.stop || '（无）'));
      });
      if (!rows.length) {
        lines.push('查询成功但 0 行：职员表可能为空，或 basetype=e 的查询姿势不对');
      }
      // verdict 三档：has（解析出编号）/ nocoll（查到行但解析不出编号）/ empty（0 行）
      const anyOk = rows.some(function (r) { return !!r._etype.etypeid; });
      verdict = anyOk ? 'has' : (rows.length ? 'nocoll' : 'empty');
    } catch (e) {
      lines = ['职员档案查询失败：' + String((e && e.message) || e).split('\n')[0]];
      verdict = 'error';
    }
    const advice = verdict === 'has'
      ? '诊断完成：职员表可读，经手人选择与校验已按真实字段接通。'
      : (verdict === 'empty'
        ? '查询成功但返回 0 行：请确认管家婆里「职员」档案不为空（基础档案 → 职员）。'
        : '把上面完整日志发给开发：职员表列名解析失败，需按真实列名补 pickEtypeRow 候选表。');
    const etypes = verdict === 'has'
      ? (await (async function () {
        try { return (await fetchEtypeList(cfg, true)).list; } catch (e) { return []; }
      })())
      : [];
    const r = { success: verdict === 'has' || verdict === 'empty', verdict: verdict, etypes: etypes, advice: advice };
    const l = tail(log.concat(lines.concat([DIAG_MARK(advice)])));
    await stepJob(id, { state: 'done', log: l, result: r, progress: '诊断完成' });
    return { success: true, done: true, state: 'done', log: l, result: r };
  }

  return await fail('未知诊断阶段 ' + phase);
}

async function actionCancelOrder(orderId, cfg, ev) {
  const log = [];
  // ⚠️ doc().get() 命中不到文档时**会抛异常**（不是返回 null）。
  // 老写法 `(await ...).get()).data` 会直接炸出 catch，页面上只看到一句云函数失败。
  let o = null;
  try {
    o = (await db.collection('orders').doc(orderId).get()).data;
  } catch (e) {
    log.push('读取订单失败：' + ((e && e.message) || String(e)));
  }
  if (!o) {
    return { success: false, errMsg: '订单不存在或读取失败（orderId=' + orderId + '）', log };
  }
  if (o.erpStatus !== 'synced' || !o.erpBillNo) {
    // 本来就没开单，直接把可能残留的标记清干净即可，不必打扰 ERP
    const r = await clearErpMark(orderId);
    log.push('该订单本来就没有开单记录，已清理小程序侧标记，无需操作 ERP。');
    log.push('标记写入方式：' + (r.via === 'set' ? '整体覆盖（文档原本不存在或更新未命中）' : '字段更新'));
    return { success: true, noErpBill: true, log };
  }

  // 已发货的单子不建议在这里删：货已经发出去了，ERP 里删单会让业务单据和实际物流对不上。
  // 这属于业务决策，交给人判断，所以只提示不自动拦。
  if (o.status === 'shipped' || o.status === 'received') {
    log.push('注意：这张单已经发货，删除 ERP 单据后业务单据会与物流脱节。');
  }

  let vchcode = String(o.erpVchcode || '').trim();
  if (!vchcode) {
    // 保底：开单时若没存下 vchcode（SaveBillData 响应未带回），按单号反查一次。
    // 只读、单号严格交叉校验；查不到才退回人工删除，绝不拿对不上的 vchcode 去删单。
    try {
      const s2 = await ensureSession(cfg, log);
      const looked = await queryVchcodeByBillNo(o.erpBillNo, s2.cookie, cfg);
      if (looked) {
        vchcode = looked;
        try { await db.collection('orders').doc(orderId).update({ data: { erpVchcode: looked } }); } catch (e) {}
        log.push('已按单号反查到 ERP 内部单据ID（vchcode=' + vchcode + '），继续删除。');
      }
    } catch (e) { log.push('反查 vchcode 失败：' + ((e && e.message) || e)); }
    // 兜底二：存在性查询（与 jobStepCancel 同口径，门禁见 pickVchcodeFromExist）。
    if (!vchcode && o.erpBillNo) {
      try {
        const s3 = await ensureSession(cfg, log);
        const ex = await apiPost('hHGrasp/areas/scheme/bill/billWeb/IsExistVchNumber', {
          vchcode: '0', vchcodenew: '0', vchtype: Number(VCHTYPE_ORDER),
          billdate: '', billnumber: o.erpBillNo, number: '', computer: '', nwork: 1
        }, s3.cookie);
        const picked = pickVchcodeFromExist(ex);
        if (picked) {
          vchcode = picked;
          try { await db.collection('orders').doc(orderId).update({ data: { erpVchcode: picked } }); } catch (e) {}
          log.push('已按单号查存在性拿到 ERP 内部单据ID（vchcode=' + picked + '），继续删除。');
        } else {
          log.push('存在性查询的响应里没有可用的内部单据ID（Result=' + (ex && ex.Result) + '）。');
        }
      } catch (e) { log.push('存在性查询失败：' + ((e && e.message) || e)); }
    }
  }
  if (!vchcode) {
    log.push('订单上没有记录 ERP 内部单据ID（vchcode），也无法按单号反查到，无法定位待删单据。');
    log.push('请到管家婆里手动删除 ' + o.erpBillNo + '，然后点「仅清理标记」。');
    log.push('想查清为什么反查不到：在订单详情页点「诊断单据查询（只读）」，把日志发给开发。');
    return { success: false, needManual: true, errMsg: '缺少 ERP 单据ID，需人工在管家婆删除 ' + o.erpBillNo, log };
  }

  const s = await ensureSession(cfg, log);
  log.push('会话已建立，开始删除 ERP 单据 ' + (o.erpBillNo || '') + '（vchcode=' + vchcode + '）');

  let deleted = false, lastErr = '';
  const dryRun = ev.dryRun === true;
  // 🚨 dryRun 在旧实现里是致命误导：下面每个候选都会**真的调用删除接口**，
  //    只是在最后不清标记，日志却写「没有真的调用删除接口」——照它点下去就是真删生产单据。
  //    只读探测已由 type=probe 任务承担（只问方法清单，一次删除都不发），这里显式拒绝。
  if (dryRun) {
    log.push('dryRun 已废弃（它会真的调用删除接口）。探测请改用只读任务 type=probe。');
    return { success: false, errMsg: 'dryRun 已废弃，探测请改用只读任务 type=probe。', log };
  }
  const t0 = Date.now();
  // 🚨 2026-10-14 起改走实证接口（前端实际撤销走 jobStepCancel 接力，这里是同步兜底）：
  //   三道只读门禁（审核/执行/可删）→ DeleteDlyOrderForm（query 传参，返回 0 = 成功）。
  //   单次调用 3 秒上限：门禁逐道做，超时就刹车返回 partial，让用户再点一次继续。
  const GATE_TOTAL = 3;
  let gateIdx = 0;
  for (; gateIdx < GATE_TOTAL; gateIdx++) {
    if (gateIdx > 0 && Date.now() - t0 > 2400) {
      log.push('已到单次调用时限，门禁只过了 ' + gateIdx + '/' + GATE_TOTAL + '（未删任何数据，可再点一次继续）。');
      return { success: false, partial: true, tried: gateIdx, total: GATE_TOTAL, log,
        errMsg: '时间不够，本次未过完删除门禁。请再点一次「撤销开单」继续。' };
    }
    const g = await erpCancelGate(gateIdx, vchcode, VCHTYPE_ORDER, s.cookie);
    if (g.block) {
      log.push('门禁 ' + (gateIdx + 1) + '/' + GATE_TOTAL + ' 拦截：' + g.reason);
      return {
        success: false, blocked: true, log,
        errMsg: '无法删除：' + g.reason + '\n（单据 ' + (o.erpBillNo || '') + ' 仍在 ERP 中，小程序标记保持不变。）'
      };
    }
    log.push('门禁 ' + (gateIdx + 1) + '/' + GATE_TOTAL + ' 通过。');
  }
  if (Date.now() - t0 > 2400) {
    log.push('已到单次调用时限，门禁已全过但还没发删除请求（未删任何数据，可再点一次继续）。');
    return { success: false, partial: true, tried: GATE_TOTAL, total: GATE_TOTAL, log,
      errMsg: '时间不够，删除请求未发出。请再点一次「撤销开单」继续。' };
  }
  try {
    // ⛔ 红冲禁令：这里只能调 deleteErpOrderForm，不得改走任何红冲方法。
    deleted = await deleteErpOrderForm(vchcode, VCHTYPE_ORDER, s.cookie);
    log.push('删除接口 DeleteDlyOrderForm → ' + (deleted ? 'ERP 已接受（返回 0）' : '被拒：返回值非 0'));
    if (!deleted) lastErr = 'DeleteDlyOrderForm 返回值非 0（ERP 未接受删除）';
  } catch (e) {
    lastErr = ((e && e.message) || String(e)).split('\n')[0];
    log.push('删除接口 DeleteDlyOrderForm → 异常：' + lastErr);
  }

  if (!deleted) {
    log.push('删除请求未被 ERP 接受，订单标记保持不变（不会两边不一致）。');
    return {
      success: false, log, errMsg: '未能删除 ERP 单据：' + lastErr +
        '\n请到管家婆里确认单据 ' + (o.erpBillNo || '') + '：还在就手工删除后点「仅清理标记」；' +
        '已不在就直接点「仅清理标记」。'
    };
  }

  await clearErpMark(orderId);
  log.push('ERP 单据已删除，小程序侧开单标记已清除，订单回到「待开单」。');
  return { success: true, deleted: true, billNo: o.erpBillNo, log };
}

// 清掉订单上的开单痕迹（保留历史：把删掉的信息挪到 *History，方便日后追溯）
async function clearErpMark(orderId) {
  // ⚠️ doc().get() 命中不到文档时**会抛异常**（不是返回 null）。
  // 必须 try/catch：否则异常一路冒到入口的 catch，页面上只看到一句
  // 「document.get:fail ... document does not exist」—— 表现就是「点了没反应」。
  let o = null;
  try {
    o = (await db.collection('orders').doc(orderId).get()).data;
  } catch (e) {
    o = null;
  }
  // ⚠️ doc().update() 对「文档不存在」是**静默 0 行**（stats.updated=0，不抛异常），
  // 表现出来就是「点了没反应、也没报错」。所以这里必须校验 updated，
  // 为 0 时改为整体 set 覆盖（幂等，且能自动创建文档）。
  const patch = {
    erpStatus: '',
    erpBillNo: '',
    erpVchcode: '',
    erpError: '',
    // 撤销不是抹掉发生过的事：单号与时间留档，以后对账能查到「这张单开过又删了」
    erpCancelHistory: [
      { billNo: (o && o.erpBillNo) || '', vchcode: (o && o.erpVchcode) || '', at: db.serverDate() }
    ],
    erpCancelledAt: db.serverDate()
  };
  let stats = null;
  try {
    stats = await db.collection('orders').doc(orderId).update({ data: patch });
  } catch (e) {
    stats = null;
  }
  const updated = stats && stats.stats && typeof stats.stats.updated === 'number' ? stats.stats.updated : 0;
  if (updated > 0) return { cleared: true, via: 'update' };
  // 回退：整体覆盖写入（读 → 合并 → set），并删掉 _id
  try {
    const next = Object.assign({}, o || {}, patch);
    delete next._id;
    await db.collection('orders').doc(orderId).set({ data: next });
    return { cleared: true, via: 'set' };
  } catch (e) {
    throw new Error('清理标记失败：' + ((e && e.message) || String(e)));
  }
}


async function actionPushOrder(orderId, cfg, ev) {
  ev = ev || {};
  const o = (await db.collection('orders').doc(orderId).get()).data;
  if (!o) return { success: false, errMsg: '订单不存在' };
  // 🚨 一次性内部凭据（2026-11-03 加固）：createOrder 建单时写入 erpPushToken，
  //    由它发起 pushOrder 时带回来。这里逐字比对，通过后**立即清空**（用一次即废）。
  //    ⚠️ 只有带了凭据的调用才走到这里做校验；管理员手动推送没有凭据，走的是管理员校验，
  //       绝不能因为「管理员没带凭据」就把管理员拦掉。
  if (ev.erpPushToken) {
    const got = String(ev.erpPushToken);
    if (!o.erpPushToken || String(o.erpPushToken) !== got) {
      return { success: false, errMsg: '推送凭据无效或已失效' };
    }
    try {
      await db.collection('orders').doc(orderId).update({ data: { erpPushToken: '' } });
    } catch (e) { /* 作废失败不阻断本次开单：凭据本来就只对这张单有效 */ }
  }
  // 🚨 已开过单就不再开。判据用 erpBillNo **或** erpStatus==='synced'：
  //    只看 erpBillNo 时，「标记已 synced 但单号没落上」的中间态会被漏过，
  //    而那种单在 ERP 里往往已经存进去了 → 又开出一张，正是本次要堵的重复开单。
  //    误点「仅清理标记」把两边都清掉的场景不在此列 —— 那种由下面的
  //    IsExistVchNumber 查重恢复分支兜住（ERP 单还在 → 恢复标记，绝不开新单）。
  if (o.erpBillNo || o.erpStatus === 'synced') {
    return {
      success: true, skipped: true, billNo: o.erpBillNo || '',
      errMsg: '该订单已开过 ERP 单据' + (o.erpBillNo ? '（' + o.erpBillNo + '）' : '') + '，不会重复开单。'
    };
  }
  // 🚨 开单是 5~20 秒的长任务，动手前必须先落一个「处理中」标记（2026-11-03 排查「一直转圈」）：
  //    不写的话前端只能干等、订单始终显示「待开单」，而函数一旦被 60 秒超时掐断，
  //    界面上「根本没开始」与「跑到一半被掐死」长得一模一样 —— 永远查不出真因。
  //    有了 erpStartedAt，前端能算「已经跑了多少秒」，也能识别「跑了很久却没回来」。
  try {
    await db.collection('orders').doc(orderId).update({ data: {
      erpStatus: 'pushing', erpError: '', erpStartedAt: db.serverDate(),
      erpTrace: [], erpTraceMs: 0
    }});
  } catch (e) { /* 标记写失败不阻断开单 */ }

  // 分段计时：挂在 ev 上透传给 Core，每完成一步就落库一次（被强杀也留得下痕迹）
  const T = createTrace();
  ev.__t = T;
  T.mark('受理');

  // 🚨 失败必须把真实原因落库到 erpError，否则前端「ERP 提示」卡片永远是空的，
  // 管理员看不到为什么开不了单（之前各失败分支直接 throw，erpError 没写，刷新也查不到真因）。
  // 统一兜一层：任何 throw 都先写 erpStatus:'failed' + erpError，再原样抛出供调用方分支判断。
  try {
    return await actionPushOrderCore(orderId, cfg, ev, o);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    try {
      await db.collection('orders').doc(orderId).update({ data: {
        erpStatus: 'failed', erpError: msg, erpSyncedAt: db.serverDate(),
        erpTrace: (T && T.rows) ? T.rows.slice(-16) : [],
        erpTraceMs: (T && T.total) ? T.total() : 0
      }});
    } catch (_) { /* 写失败原因本身失败不影响 throw，同步调用方仍能从 errMsg 拿到 */ }
    throw e;
  }
}

// 开单核心逻辑（与 actionPushOrder 同参，o 为已拉取的订单；失败由外层统一写 erpError）
async function actionPushOrderCore(orderId, cfg, ev, o) {
  const T = ev && ev.__t;
  const mark = function (name) { return traceMark(orderId, T, name); };

  // ── 经手人（etypeid）：这笔业绩算谁的 ──────────────────────────
  // 取值优先级（**跟着客户走**，这是业务正解）：
  //   ① 本次开单显式指定（ev.etypeid）—— 例外情况手改
  //   ② 客户档案上的经手人（erpEtypeid）—— 默认走这条，见 resolveCustomerEtypeid
  //   ③ 管理员在「ERP 设置」配的默认经手人编号（cfg.etypeid）—— 兜底
  //   ④ 空串 —— 不归属任何人
  //
  // 🚨 三轮排查、两次翻车，结论钉在这里，别再走回头路：
  //   ① 「经手人是客户档案上的属性，ERP 会自动带出来」——
  //      **老板在管家婆网页端实测：手工开单确实不用填经手人，选了客户就自动带出该客户的经手人。**
  //      但那是因为 **ERP 的前端**替他把值填进了控件（那段逻辑在 goodpage.js，我们没有那份源码）；
  //      我们走的是接口，没有那个前端 ⇒ 不自己提交，单据就没有经手人。
  //      ⇒ 正解：**在绑定 ERP 客户时就把该客户的经手人读回来存下**，开单时自动带上，
  //        这样「帮同事开单」业绩归同事、谁来录单都不影响。
  //   ② 「传空字符串会被当成显式清空，所以宁可不传」——**错，且是历史故障的根因**。
  //      ERP 源码里取消勾选时写的就是空字符串，空值是合法状态；
  //      而**键不存在**会让服务端取不到该键 → 抛 Code 0 通用异常 → 所有单一律保存失败。
  const manualEtype = (ev && ev.etypeid != null) ? String(ev.etypeid).trim() : '';
  const custEtype = await resolveCustomerEtypeid(o);
  const etypeid = String(manualEtype || custEtype.value || (cfg.etypeid || '')).trim();
  // 🚨 开单前最后一道经手人校验（2026-10-15 用户实测：手填错编号也能保存，
  //    直到开单才在 ERP 报「对不上职员」）。这里对照 ERP 职员表拦一次：
  //    宁可这张单开不出去，也不能把一张「业绩算到不存在的人头上」的单推进 ERP。
  //    ERP 不可达（unverified）时放行——库存查询不可达也不该拦开单（货可能是真的），
  //    但经手人是每单必带、错了 100% 失败的字段，态度要比库存严：
  //    这里选择放行并记账，管理员可在「经手人总览」看到未经核验的编号。
  if (etypeid) {
    // 🚨 offline：开单路径上**只读本地快照，绝不扫 ERP 职员表全表**（见 fetchEtypeList 顶部）。
    //    这一句曾经是整条链路里唯一的「不确定耗时」环节，慢起来能把 60 秒预算吃光。
    const etypeChk = await checkEtypeValid(etypeid, cfg, { offline: true });
    if (!etypeChk.ok) {
      return { success: false, errMsg: '经手人（' + etypeid + '）无效：' + etypeChk.reason };
    }
    // 🚨 本地没有职员快照 ⇒ 放行，但**必须留痕**（2026-11-03）：
    //    拦下来等于「本地没数据就永远开不了单」，把「偶尔超时」换成「100% 失败」；
    //    可放行而不记账，等于这单业绩归到谁头上没人知道（ET8 那条守门就是防这个）。
    //    折中：单照开，订单上留一条「未核验」，管理员点开就能看到、能人工复核。
    if (etypeChk.reason === 'unverified') {
      try {
        await db.collection('orders').doc(orderId).update({ data: {
          erpEtypeUnverified: true,
          erpEtypeNote: '开单时本地没有 ERP 职员表快照，经手人 ' + etypeid + ' 未经核验（业绩归属请人工确认）'
        }});
      } catch (e) { /* 留痕失败不阻断开单 */ }
    }
  }
  await mark('经手人');
  // 这个编号是怎么来的：失败时一并报给管理员，一眼知道该去哪儿改（而不是对着编号发呆）
  const etypeFrom = manualEtype ? 'manual'
    : (custEtype.value ? custEtype.from : (String(cfg.etypeid || '').trim() ? 'global' : 'none'));
  // 落到订单上给对账看的「经手人姓名」：来源是客户档案时取客户侧读回来的名字，
  // 否则退回全局配置里填的名字（只有它是人手填的，可能为空）
  const usedHandlerName = (etypeFrom === 'manual' || etypeFrom === 'global')
    ? String(cfg.etypeName || '').trim() : String(custEtype.name || '').trim();

  // 本次开单**显式指定**了经手人 → 顺手记到订单上（best-effort）：
  // 万一这次开单失败、用户退出再进来，详情页还能把上次填的编号带出来，不用重敲一遍。
  if (manualEtype && manualEtype !== String(o.erpEtypeid || '')) {
    try {
      await db.collection('orders').doc(orderId).update({ data: { erpEtypeid: etypeid } });
    } catch (e) { /* 记不住偏好不影响开单，忽略 */ }
  }

  // 整单折扣：优先用本次开单请求指定的（管理员在详情页现填的），
  // 否则用订单上存的，最后回落 1（不打折）。
  const billDiscount = normDiscount(
    ev.billDiscount != null && ev.billDiscount !== '' ? ev.billDiscount : o.billDiscount
  );

  const maps = await loadMaps();
  // ── 客户路由 ──
  // 管理员代客开单：客户跟订单上的 forCustomer 快照（客户档案）走，绝不回落到
  // _openid 映射——否则会把单开到「管理员自己」的 ERP 客户头上，完全张冠李戴。
  // 档案没绑 ERP 客户时按公司名去 ERP 搜（与普通单同逻辑），但**不回写** erpCustomers：
  // 那张表是「下单人 openid → ERP 客户」的映射，管理员的 openid 不能被写成客户的 btypeid。
  const fc = o.forCustomer || null;
  let btypeid = '';
  let custName = '';
  if (fc) {
    if (fc.erpBtypeid) {
      btypeid = fc.erpBtypeid;
      custName = fc.company || '';
    }
    // fc 存在但没绑 ERP → 下方守卫拦截（代客单禁止走模糊搜索兜底，防张冠李戴）
  } else {
    const custMap = maps.custByOpenid[o._openid] || {};
    btypeid = custMap.btypeid || '';
    custName = custMap.erpName || '';
    // ── ERP 绑定双源兜底（根因修复 #239）──
    // 普通单（注册用户自己下单）此前只读 erpCustomers[openid]。若绑定只落在客户档案
    // （customers.erpBtypeid，例如「先绑 ERP 后合并」或「ERP 对接」只写档案字段的老数据），
    // erpCustomers 缺失 → 开不了单、也拉不到公司名。这里回落到「linkedOpenid = 下单人 openid」
    // 的客户档案字段，与列表 erpBoundOf 同口径。
    if (!btypeid && o._openid) {
      try {
        // 🚨 多成员公司：下单人是某档案的成员（主账号或 members 包含）都能找回 btypeid
        const arc = (await db.collection('customers').where(db.command.or([
          { linkedOpenid: o._openid }, { members: o._openid }
        ])).get()).data[0];
        if (arc) {
          btypeid = arc.erpBtypeid || '';
          if (!custName) custName = arc.erpName || '';
        }
      } catch (e) { /* 档案查不到就按原样走红线提示，不影响其他单 */ }
    }
  }
  if (!custName) {
    if (fc && fc.company) custName = fc.company;
    else {
      const u = (await db.collection('users').where({ _openid: o._openid }).get()).data[0] || {};
      custName = u.company || '';
    }
  }
  // 🚨 开单红线①：客户必须**已精确绑定** ERP 客户才允许开单，任何情况都不做模糊搜索兜底。
  //
  //    为什么连普通单（客户自己下单）也一起禁掉：
  //    原逻辑是「代客单拦、普通单放行并模糊搜索自动绑定」。但 ERP 的客户查询本身就是
  //    模糊匹配，按公司名搜出来的 hits[0] 完全可能是名字相近的**别的客户**——一旦自动
  //    回写进 erpCustomers，这个错误绑定就被固化了，之后该客户下的每一张单都会开到别人
  //    头上，而且很难发现。模糊搜索只解决「开得出单」，代价是「开错人」。
  //
  //    正确做法：绑定动作只发生在「客户管理 / ERP 对接」里由管理员逐条确认，
  //    开单时只消费已确认的 btypeid，绝不在开单链路上临时猜。
  if (!btypeid) {
    throw new Error('订单客户「' + (custName || '未命名客户') + '」未绑定 ERP 客户，已阻止开单。\n\n'
      + '开单只认已确认绑定的 ERP 客户，不做模糊搜索（避免开到名字相近的其他客户头上）。\n'
      + '请到「客户与授权管理」为该客户绑定 ERP 客户后，再回来开单。');
  }
  await mark('客户');

  // 商品：逐行取 ptypeid
  const details = [];
  const missing = [];
  let idx = 0;
  for (const it of (o.items || [])) {
    const model = (it.model || '').trim();
    idx++;
    // 🚨 开单红线②：商品与客户同一条铁律——只消费**已确认的映射**，不在开单链路上做搜索。
    //
    //    原逻辑是「映射里没有就去 ERP 搜，搜到后自动回写 erpGoods」。问题是 ERP 的商品查询
    //    同样是模糊匹配，型号稍有出入（RG-EG210G-P vs RG-EG210G-P V2）就会命中另一个货，
    //    而自动回写会把这个错误映射**固化**下来，之后每张单都开错货，且很难追溯。
    //    绑定只该在「商品管理 / ERP 对接」里由人逐条确认；开单时不猜。
    let ptypeid = (maps.goodsByModel[model] || {}).ptypeid || '';
    if (!ptypeid) { missing.push(model || '空型号'); continue; }
    const qty = Number(it.quantity) || 0;
    // 单价：小程序里已按「客户权限价 / 管理员手动改价」定稿，这里直接用，不要再按零售价重算
    const price = Number(it.unitPrice) || 0;
    const lineTotal = round2(price * qty);

    // 整单折扣落到每一行：管家婆的 discount / discountprice / discounttotal 都是**比率与折后值**口径。
    // 参照真实抓包（无折扣时 discount='1'、discountprice=price、discounttotal=lineTotal），
    // 打折时按同构写入：折扣率写 discount，折扣后单价写 discountprice，折扣后金额写 discounttotal。
    const discounted = billDiscount < 1;
    const dPrice = round2(price * billDiscount);
    const dTotal = round2(lineTotal * billDiscount);

    // 明细行的经手人必须与单据头**同值且同样存在**（真实报文每行都带 etypeid）；
    // 空串也照带 —— 少一个键就是历史故障。
    const rowExtra = { etypeid: etypeid };
    details.push(detailRow(Object.assign({
      colrowno: String(idx),
      ptypeid: ptypeid,
      btypeid: btypeid,
      ktypeid: cfg.ktypeid || '00001',
      qty: String(qty),
      price: String(price),
      total: String(lineTotal),
      // discount 为空时保持模板里的 '1'（=100%），别写 0——0 会被当成"0 折"
      discount: String(billDiscount),
      taxprice: String(dPrice),
      tax_total: String(dTotal),
      discountprice: String(dPrice),
      discounttotal: String(dTotal),
      assqty: String(qty),
      assprice: String(price),
      assdiscountprice: String(dPrice),
      asstaxprice: String(dPrice),
      fctotal: String(dTotal),
      lctotal: String(dTotal),
      comment: model
    }, rowExtra)));
  }
  // 🚨 任何一行没有 ERP 对应商品都**整单阻止**（用户明确要求：型号错误或没对应，不能开单）。
  //   只报「全部行都缺」才拦的话，一半开到错货一半开不了，比全不开更糟。
  if (missing.length) {
    throw new Error('以下型号还没有绑定 ERP 商品，已阻止开单：\n· ' + missing.join('\n· ') +
      '\n\n开单只认已确认绑定的商品映射，不会临时去 ERP 模糊搜索（避免开到型号相近的另一种货）。\n请到「商品管理」逐个完成 ERP 商品映射后，再回来开单。');
  }
  if (!details.length) throw new Error('订单没有可用的商品行');
  await mark('商品');

  // 单据总额 = 各行折后金额之和（ERP 界面口径：整单折扣已体现在行金额里，
  // 单据头 total 是行合计，不会再乘一次折扣，否则会重复打折）
  const total = round2(details.reduce((s, d) => s + (Number(d.discounttotal || d.total) || 0), 0));
  const guid = newGuid();

  // 订单备注 → ERP 销售订单「摘要」「附加说明」「单据备注(custom15)」（需求①）
  //   摘要(summary)：备注优先，无备注时回落「小程序订单+单号」来源上下文；
  //   附加说明(comment)：保留「小程序订单+单号」来源，再追加备注。
  //   单据备注(custom15)：2026-10-15 需求——ERP 界面上的「单据备注」列对应自定义字段 15，
  //     用户看到的备注要写进这里。三个字段都带同一份备注：summary/comment 是历史在用的
  //     字段（已实证可保存），custom15 是界面「单据备注」的落点；任一落点被 ERP 忽略也不影响
  //     另外两个。键无条件存在（值可为空串），与 etypeid 同一条教训：ERP 取值只认「键在不在」。
  const orderRemark = String(o.remark || '').trim();
  const orderTag = '小程序订单 ' + (o.orderNo || '');

  // ── ERP 单号：**永远等于小程序订单号** ──────────────────────────
  //
  // 🚨 历史设计（已废弃）：撤销/清标记后再开单时给单号加 `-R1` / `-R2` 后缀，
  //    「避免撞上以为删了其实还在的旧单」。实测这个设计正是事故源头：
  //      · 管理员误点「仅清理标记」→ ERP 里的单还在 → 再开单拿到 `-R1` 新号
  //        → 查重查的是新号，查不到 → ERP 开出**第二张单**；
  //      · 结果：ERP 两张单、小程序只显示一张，且两边单号对不上，对账全乱。
  //
  //   现在改成「单号恒定 = 小程序订单号」，把防重完全交给下面的 IsExistVchNumber：
  //      · ERP 里已有同号单据 → **恢复「已开单」标记，绝不开第二张单**（见下方 dup 分支）；
  //      · ERP 里确实没有（真删干净了）→ 用同一个号重开，两边单号依然一致。
  //   这样「小程序订单号 = ERP 单号」在任何路径下都成立，包括重开。
  //
  // ⚠️ billPrefix 是历史配置项，**默认留空**；一旦填了，ERP 单号就会与小程序订单号
  //    不一致（对账要手工加前缀）。设置页已注明「留空 = 两边单号一致」。
  const billNumber = (cfg.billPrefix || '') + (o.orderNo || '');
  // erpCancelHistory 仍然保留：它是「这张单开过又删了」的留档，对账要能查到。
  // erpReopenSeq 自本版起不再写入（旧订单里可能还有值，留着无害，也不再读取）。

  const bill = {
    guid: guid,
    vchcode: '0',
    date: today(),
    number: billNumber,
    vchtype: VCHTYPE_ORDER,
    hightauditstatus: '0', newnumberflag: '', nonecreatenumberflag: '',
    summary: orderRemark || orderTag,
    comment: orderTag + (orderRemark ? '｜' + orderRemark : ''),
    custom15: orderRemark,
    btypeid: btypeid, btypeid2: '', zctypeid: '',
    // 经手人：**无条件写入**（可为空串），理由见 detailRow 顶部注释。
    //   空串 = 不指定经手人 ⇒ 业绩不归属任何业务员 —— 正是「帮同事开单」要的效果；
    //   键缺失 = ERP 保存直接失败（本项目历史故障）。
    etypeid: etypeid,
    ktypeid: cfg.ktypeid || '00001', ktypeid2: '',
    atypeid: '', ifcheck: '', checke: '', period: '0', accounte: '',
    inputno: '00001', postno: '', draft: '0', redword: 'T', attach: '0',
    billtype: '', gatheringdate: today(), projectid: '00001',
    prtypeid: '',
    // 整单折扣（defdiscount）：ERP 自己的报文在「无整单折扣」时填的是 "0"（不是 "1"）——
    // 2026-09-29 save.har 实证（该单无折扣，表头 defdiscount="0"，行内 discount="1"，两者口径不同）。
    // 历史写法直接写 billDiscount（无折扣时为 "1"），与真实报文不符，这里对齐。
    vipcardid: '0', vipdiscount: '0', defdiscount: (billDiscount >= 1 ? '0' : String(billDiscount)), defaulttax: '0',
    total: String(total), invocetag: '0', lsfull: '0', fromordercode: '0',
    feebtypeid: '', savecardid: '0', isretail: '0', fctypeid: '', fcrate: '1',
    isfcauto: '0', olddata: null, wtypeid: '', wgtypeid: '', apportiontype: '-1',
    // vsfdata：真实报文是 40 个固定空键，不是 {}（见 emptyVsfData 注释）
    vsfdata: emptyVsfData(), pmtypeid: '', yearperiod: '1',
    // macaddress：真实报文带客户端 MAC（服务端可能用于客户端校验/审计），历史传空串。
    // 用配置值，缺省沿用抓包里的那个 MAC。
    macaddress: String(cfg.macaddress || 'FA163EDF50C7'),
    // 收货地址：跟订单上的 shipTo 快照走（用户下单时确认过的那个）。
    // 省市区不拆（地址是一整行文本），分别留空、整行写 address，与抓包结构字段保持一致。
    province: '', city: '', region: '',
    address: String((o.shipTo && o.shipTo.address) || '').slice(0, 200),
    // btypeholder / btypetel 是单据上的「客户联系人 / 联系电话」文本框（real 报文里也是空的），
    // 与业绩归属无关；真正的经手人是上面的 etypeid，不要在这里塞人。
    btypeholder: '', btypetel: '',
    qualitytesting: '0',
    details: details,
    accountdetails: [],
    billopenstate: '1',
    billsavestate: '3'
  };

  const s = await ensureSession(cfg);
  await mark('登录');

  // 🚨 单号重复防线：单号是我们主动传的（billPrefix + 订单号），同一订单再开还是同一个号。
  //   典型事故链：ERP 单没删 → 小程序点了「仅清标记」→ 再次开单 → 若 ERP 不查重，
  //   会出现**两张同号单据**，发货与对账全乱。管家婆界面保存前就是先调
  //   IsExistVchNumber 防重的（抓包实证：billnumber+vchtype:8 → Result:true 表示已存在），
  //   这里沿用同款检查。
  //   ⚠️ 只有拿到「确定已存在」的答复才拦；查重接口本身失败时放行并记警告，
  //      避免预检抖动把正常开单也堵死。
  let dupWarn = '';
  try {
    const dup = await apiPost('hHGrasp/areas/scheme/bill/billWeb/IsExistVchNumber', {
      vchcode: '0', vchcodenew: '0',
      vchtype: Number(VCHTYPE_ORDER),
      billdate: '', billnumber: bill.number, number: '', computer: '', nwork: 1
    }, s.cookie);
    if (dup && dup.Result === true) {
      // 🚩 同号单据真实存在 = 这张单其实早就开出来了。两种来路：
      //    ① 误点「仅清理标记」（ERP 里的单没删，只是小程序侧标记被清掉）；
      //    ② 「撤销开单」时管家婆没删干净。
      //    无论哪种，正确做法都是**恢复「已开单」标记、绝不开第二张单** ——
      //    否则 ERP 里两张同内容单据、小程序只显示一张，发货与对账全乱。
      //    同时把「撤销开单」按钮还给管理员（它因 erpStatus!=='synced' 被藏着）。
      const at = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
      let restored = false;
      let recoveredVch = '';
      // 恢复标记时一并反查 vchcode（只读、单号交叉校验），否则恢复后还是缺主键、撤销又卡死。
      try { recoveredVch = await queryVchcodeByBillNo(bill.number, s.cookie, cfg); } catch (e) { recoveredVch = ''; }
      // 网格反查没拿到时，试试存在性查询的响应 —— 它就在手里（dup，Result 已确认 === true），
      // 可能顺带带回内部单据ID。门禁见 pickVchcodeFromExist（键名像 ID + 纯数字 + 非 '0'）。
      if (!recoveredVch) {
        try { recoveredVch = pickVchcodeFromExist(dup); } catch (e) { recoveredVch = ''; }
      }
      try {
        const st = await db.collection('orders').doc(orderId).update({ data: {
          erpStatus: 'synced',
          erpBillNo: bill.number,
          erpVchcode: recoveredVch ? String(recoveredVch) : '',
          erpRestoredAt: db.serverDate(),
          erpError: 'ERP 里已存在同号单据「' + bill.number + '」（之前就开过单，后来只清了小程序侧标记）。\n'
            + '已自动恢复「已开单」标记 —— **没有开新单**，ERP 里仍然只有这一张。\n'
            + '若该单据内容与本订单不符，请点「撤销开单」删掉它后重开。（' + at + '）',
          erpSyncedAt: db.serverDate()
        }});
        restored = !!(st && st.stats && st.stats.updated);
      } catch (e) { restored = false; } // 恢复失败不阻断拦截本身，restored 如实带回
      return {
        success: false, dupBill: true, billNo: bill.number, restored: restored,
        errMsg: 'ERP 里已存在同号单据「' + bill.number + '」（之前开过单、后来只清了小程序标记）。\n' +
          (restored
            ? '已自动恢复「已开单」标记，**没有开新单** —— ERP 里仍然只有这一张。\n「撤销开单」按钮已恢复，点它即可删除 ERP 里这张单。'
            : '开单标记自动恢复失败，请刷新订单页查看；如仍未恢复请到管家婆人工处理。')
      };
    }
    if (dup && dup.Success === false) {
      dupWarn = '单号查重未完成：' + ((dup.Error && dup.Error.Message) || '未知原因') + '（本次继续开单）';
    }
  } catch (e) {
    const m = String((e && e.message) || e);
    if (m.indexOf('已存在同名') >= 0) throw e;   // 确定重复 → 必须拦
    dupWarn = '单号查重未完成：' + m.split('\n')[0] + '（本次继续开单）';
  }
  if (dupWarn) console.warn('[pushOrder] ' + dupWarn);
  await mark('查重');

  // ⚠️ 两个接口的**请求结构完全不同**，不能共用同一个对象（踩过：只传 {billdata} → ERP 直接 500 InternalServerError）：
  //   SaveBillData    → 平铺的单据本体（63 个顶层字段，details 直接挂在顶层）
  //   CheckVchDataNew → { billdata:{...}, userid, checkmode, createfromvchtype, ... } 共 60 个顶层字段
  //                      外层还带一批控制字段，缺一个后端解构就崩，所以这里按抓包结构补齐。
  const chk = await apiPost('hHGrasp/areas/scheme/bill/passVchBill/CheckVchDataNew', buildCheckPayload(bill), s.cookie);
  if (!chk || chk.Success === false) {
    const msg = (chk && chk.Error && chk.Error.Message) || '';
    const detailMsg = (chk && chk.Result && (chk.Result.message || chk.Result.Message)) || '';
    const chkRaw = safeJson(chk);
    // 原始响应留云端日志，便于事后定位（erpError 里只截断展示，避免卡片被塞爆）
    console.error('[pushOrder] CheckVchDataNew 未通过 HTTP=' + (chk ? chk.__status : '?') +
      ' 单号=' + (bill.number || '-') + ' 响应=' + chkRaw);
    throw new Error('ERP 校验未通过：' + (msg || detailMsg || '未知原因') +
      '\n（HTTP ' + (chk ? chk.__status : '?') + '，单号 ' + (bill.number || '-') + '）' +
      (chkRaw ? '\n原始响应：' + chkRaw.slice(0, 240) : ''));
  }
  await mark('校验');
  const saved = await apiPost('hHGrasp/areas/scheme/bill/passVchBill/SaveBillData', bill, s.cookie);
  await mark('保存');
  // 🚨 必须显式 Success===true：ERP 网关返回无 Success 字段的异常 JSON 时，
  //   旧写法（Success === false 才算失败）会把「未知」当成功 → 订单被标记 synced 但单据根本没存进去。
  if (!saved || saved.Success !== true) {
    // ── 失败原因必须「完整可见」──
    // 以前只取 Error.Message，遇到 ERP 返回别的形状（业务拒绝 / {d:{...}} / 500 HTML / 空体）
    // 就等于什么都没看到，管理员只能盲试。这里把 HTTP 状态 + Error.Code/Message + Result 提示
    // + 原始响应片段一起落进 erpError；完整响应打云端日志备查。
    const raw = safeJson(saved);
    console.error('[pushOrder] SaveBillData 未确认成功 HTTP=' + (saved ? saved.__status : '?') +
      ' 单号=' + (bill.number || '-') + ' 响应=' + raw);
    const ec = (saved && saved.Error && (saved.Error.Code != null ? saved.Error.Code : '')) || '';
    const em = (saved && saved.Error && saved.Error.Message) || '';
    const rm = (saved && saved.Result && (saved.Result.message || saved.Result.Message)) || '';
    const detail = [ec ? ('Code ' + ec) : '', em, rm].filter(Boolean).join(' / ');

    // ── 自愈：同号复核 ──
    // 「保存接口报错」有两种性质：① ERP 真的拒了；② 上一次开单其实已把单据写进 ERP，
    // 只是响应没等到（例如被 3 秒上限掐断）→ 再次开单必然报「单号已存在」。
    // 直接用「同号是否已存在」做硬判据复核一次：确认存在就恢复「已开单」标记，
    // 把「撤销开单」还给管理员；否则才是真失败。与上方 IsExistVchNumber 分支同口径。
    let stillDup = false;
    try {
      const again = await apiPost('hHGrasp/areas/scheme/bill/billWeb/IsExistVchNumber', {
        vchcode: '0', vchcodenew: '0', vchtype: Number(VCHTYPE_ORDER),
        billdate: '', billnumber: bill.number, number: '', computer: '', nwork: 1
      }, s.cookie);
      stillDup = !!(again && again.Result === true);
    } catch (e) { stillDup = false; }

    if (stillDup) {
      const at = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
      let rc = '';
      try { rc = await queryVchcodeByBillNo(bill.number, s.cookie, cfg); } catch (e) { rc = ''; }
      // 同上：存在性查询的响应就在手里（again，Result===true 已确认），可能带回内部单据ID。
      if (!rc) {
        try { rc = pickVchcodeFromExist(again); } catch (e) { rc = ''; }
      }
      let restored = false;
      try {
        const st = await db.collection('orders').doc(orderId).update({ data: {
          erpStatus: 'synced',
          erpBillNo: bill.number,
          erpVchcode: rc ? String(rc) : '',
          erpRestoredAt: db.serverDate(),
          erpError: '保存接口报错（' + (detail || '未返回原因') + '），但同号复核确认 ERP 已有单据「'
            + bill.number + '」——判定为这张单其实已经开出（多为上一次开单已落库，或被 3 秒上限掐断后重试）。\n'
            + '已自动恢复「已开单」标记，**没有开新单**，ERP 里仍然只有这一张（' + at + '）。'
            + '若该单据内容与本订单不符，请人工核对后再处理。',
          erpSyncedAt: db.serverDate()
        }});
        restored = !!(st && st.stats && st.stats.updated);
      } catch (e) { restored = false; }
      return {
        success: !!restored, dupBill: true, billNo: bill.number, restored: restored,
        errMsg: 'ERP 返回保存报错，但复核发现同号单据「' + bill.number + '」已存在。'
          + (restored
            ? '已恢复「已开单」标记，**没有开新单** —— ERP 里仍然只有这一张。\n「撤销开单」按钮已恢复，点它即可删除 ERP 里这张单。'
            : '标记自动恢复失败，请刷新订单页查看；如仍未恢复请到管家婆人工处理。')
      };
    }

    // 报文自检：ERP 保存失败只给一句笼统话术（Code 0 = 服务端未处理异常），
    // 所以把「字段名级」的差异 + 关键字段形状一并落进 erpError，管理员复制回来即可一步定位。
    const shape = payloadShapeDiff(bill);
    const fp = '报文比对：' + shape
      + '；macaddress=' + JSON.stringify(bill.macaddress)
      + '；defdiscount=' + JSON.stringify(bill.defdiscount)
      + '；vsfdata键数=' + Object.keys(bill.vsfdata || {}).length
      + '；summary=' + (bill.summary ? '已带' : '空')
      + '；comment=' + (bill.comment ? '已带' : '空')
      + '；custom15=' + (bill.custom15 ? '已带' : '空')
      + '；etypeid=' + (bill.etypeid ? ('已带 ' + bill.etypeid + '（来源 ' + etypeFrom + '）') : '已带（空值，来源 none）');
    console.error('[pushOrder] ' + fp);

    // 🚨 经手人（etypeid）专项提示（2026-10-13 三轮排查的最终结论）：
    //   我们现在**始终**会把 etypeid 写进报文（值允许为空串），所以这里不再是"缺字段"，
    //   而是"空值万一不被服务端接受"时的兜底动作 —— 给一条能照做、能自救的路，
    //   不让人对着「保存失败，请稍后重试。」发呆。
    // 经手人为空时的排查提示。
    // 🚨 口径（2026-10-13 老板定的）：客户档案上的经手人读不到时（宽列也读不到，50/50），
    //   **一律走「默认经手人编号」**。所以第一条建议就是去把它填上 —— 别再引导人去改客户档案，
    //   那条路目前是死的（列名还没查到）。空值本身 ERP 是支持的（它自己前端取消勾选就送空串）。
    const etypeHint = bill.etypeid ? ''
      : '\n\n⚠️ 本次报文的「经手人」（etypeid）是空的（这笔业绩不归属任何业务员）。'
        + 'ERP 支持空经手人，正常情况下可以直接保存成功。'
        + '若你看到的就是这句失败，请到「ERP 设置 → 默认经手人编号」填一个职员编号'
        + '（客户档案里的经手人目前读不到，开单都会统一用它），再重试。'
        + '\n（另：客户档案经手人的列名还在查；填了默认编号能成功的话，也告诉我一声。）';

    throw new Error('ERP 保存失败（HTTP ' + (saved ? saved.__status : '?') + '，单号 ' + (bill.number || '-') + '）：'
      + (detail || 'ERP 未确认保存成功')
      + (raw ? '\n原始响应：' + raw.slice(0, 240) : '')
      + '\n' + fp
      + etypeHint);
  }
  const billNo = (saved && saved.Result && (saved.Result.number || saved.Result.Number)) || bill.number;
  // ⚠️ 必须把 ERP 的**内部单据ID（vchcode）**一起落库。
  // 管家婆的删除单据接口是按 vchcode 定位的，不是按单号；只存单号的话撤销时无从下手，
  // 只能靠「按单号反查 vchcode」，多一次查询且容易查错。
  // 抓包里 SaveBillData 的响应体没抓到，所以这里从几个常见位置都取一遍，取不到就留空
  // （后续可以用 erpStatus='synced' + 单号去反查兜底，但优先直接存）。
  const vchcodeRaw = (saved && saved.Result && (saved.Result.vchcode || saved.Result.Vchcode || saved.Result.VchCode)) || '';
  let vchcode = vchcodeRaw ? String(vchcodeRaw) : '';
  // 保底：SaveBillData 响应没带 vchcode 时（管家婆该接口常不带），按单号反查一次。
  // 只读、单号严格交叉校验，绝不会删错单；查不到就留空，撤销时走诚实分支。
  if (!vchcode) {
    try {
      const looked = await queryVchcodeByBillNo(billNo, s.cookie, cfg);
      if (looked) vchcode = looked;
    } catch (e) { console.warn('[pushOrder] 反查 vchcode 失败（不影响开单）：' + ((e && e.message) || e)); }
  }
  // v1.8.55：备注落点回读 —— 是摘要(summary)/附加说明(comment)/单据备注(custom15) 哪几个真存进去了。
  //   只读、失败不影响开单；订单 erpRemarkCheck 记下回读结果，下次就能确认是否写到了「附加说明」。
  let remarkCheck = null;
  if (orderRemark) {
    try { remarkCheck = await readBillRemarkFields(billNo, s.cookie, cfg); } catch (eRc) { remarkCheck = { ok: false, err: 'exception' }; }
  }
  await db.collection('orders').doc(orderId).update({
    data: {
      erpStatus: 'synced',
      erpBillNo: billNo || '',
      erpVchcode: vchcode ? String(vchcode) : '',
      erpError: '',
      erpSyncedAt: db.serverDate(),
      // 记下这张单用的结算经手人：以后对账时能看出是按哪个口径开的
      erpEtypeid: etypeid,
      erpHandlerName: usedHandlerName,
      // 开单时的整单折扣落库，保证「ERP 单据」与「小程序订单」折扣口径一致可查
      billDiscount: billDiscount,
      erpTotal: total,
      // 分段耗时留档：以后「开单慢/超时」直接看这里，不用再猜卡在哪一步
      erpTrace: (T && T.rows) ? T.rows.slice(-16) : [],
      erpTraceMs: (T && T.total) ? T.total() : 0,
      // v1.8.55：备注落点回读（summary/comment/custom15）+ 期望值，下次一眼核对备注写没写进「附加说明」
      erpRemarkCheck: remarkCheck ? JSON.stringify(remarkCheck).slice(0, 900) : '',
      erpRemarkSent: orderRemark || ''
      // ⚠️ erpReopenSeq 自「单号恒定 = 订单号」改版后**不再写入**。
      //    旧订单里可能还留着历史值，读取端也已不再使用，留着纯为兼容，别当有效字段。
    }
  });
  // ── 开单成功 → 通知管理员（企微 + 微信订阅消息）──
  // 用户明确要求：推送发生在「开单到 ERP 之后」，不是「提交订单时」。
  // 因此放在 ERP 单据落库成功这里，而非 createOrder 的提交订单步骤。
  // 同样不阻塞返回：ERP 已写库，通知失败只记日志，不影响开单结果。
  try {
    cloud.callFunction({
      name: 'notifyAdmin',
      data: { action: 'pushOrder', orderId: orderId, orderNo: (o && o.orderNo) || '' }
    }).catch(function (e) {
      console.error('[pushOrder] 管理员通知（异步）异常（不影响开单结果）：', e);
    });
  } catch (e) {
    console.error('[pushOrder] 管理员通知发起失败（不影响开单结果）：', e);
  }
  return {
    success: true, billNo: billNo, vchcode: vchcode, custName: custName, missing: missing,
    etypeid: etypeid, billDiscount: billDiscount, total: total,
    warning: dupWarn || ''
  };
}

/* ---------------- 入口 ---------------- */

exports.main = async (event) => {
  const ctx = cloud.getWXContext();
  const OPENID = ctx.OPENID;
  const SOURCE = ctx.SOURCE;
  const ev = event || {};
  // 🚨 2026-11-03 安全修复（审计第 1 条）：`__internal` 原来是唯一的放行开关，
  //    而它**就是 ev 里的一个字段，客户端随便传** —— 任何登录用户都能
  //    `callFunction({name:'erpApi', data:{__internal:true, action:'saveConfig', ...}})`
  //    跳过管理员校验，改 ERP 口令、开单、撤单。
  //
  //    现在 `__internal` 只是「我想走内部通道」的**声明**，不再是通行证：
  //      · 内部通道只对 action='pushOrder' 开放，其它动作一律要管理员；
  //      · pushOrder 走内部通道时**必须带上订单里的一次性凭据 erpPushToken**
  //        （createOrder 建单时随机生成、随单写入，erpApi 校验通过后立即清空）。
  //        凭据不可猜、只用一次，客户端能拿到的最多是「自己那张单」的凭据 ——
  //        等于他只能触发自己订单开单，而这本来就是下单时必然发生的事。
  const claimedInternal = ev.__internal === true;
  // 🚨 定时触发的识别必须**两个信号都认**（v1.5.22 修复）：
  //    微信定时触发器调用时 SOURCE='wx_trigger'，同时 event 里带 { Type:'Timer', TriggerName:'...' }。
  //    之前只判 SOURCE：一旦运行时没给这个字段，定时触发就会落到下面「未获取到 openid」
  //    被直接挡回去 —— 触发器每小时照常“成功”执行，实际什么都没做，
  //    用户看到的现象就是「库存时间只对手动刷新有反应」。
  //    ⚠️ 必须带 !OPENID：客户端伪造 Type:'Timer' 也不能绕过管理员校验。
  const timerEvent = (ev.Type === 'Timer' || ev.type === 'timer' || !!ev.TriggerName);
  const scheduled = !OPENID && (SOURCE === 'wx_trigger' || timerEvent);
  if (!OPENID && !claimedInternal && !scheduled) {
    // 🚨 没有 openid、又不长成任何已知的定时触发形状 —— 最可能就是「定时触发但事件结构变了」。
    //    以前这里直接返回错误，什么痕迹都不留：触发器看着每小时都成功，库存却永远不更新。
    //    现在把原始字段记下来，前端能如实说「后台触发来了但没被识别」，而不是一律喊「没在跑」。
    await writeCronState({
      ok: false,
      phase: 'done',
      source: String(SOURCE || ''),
      type: String(ev.Type || ev.type || ''),
      trigger: String(ev.TriggerName || ''),
      note: '定时触发未被识别（无 openid），已拦下'
    });
    return { success: false, errMsg: '未获取到 openid' };
  }
  if (!scheduled) {
    const isAdmin = await resolveIsAdmin(OPENID);
    // v1.8.65：ERP 账号只有平台管理员才有 —— 非平台管理员（含公司管理员 / 公司员工）一律拒。
    //   原来的「我的 ERP 账号」personal 通道（getConfig + saveConfig personal:true）已关闭；
    //   唯一例外是 createOrder 内部带一次性凭据的 pushOrder。
    if (!isAdmin) {
      // 非管理员只剩一条合法通道：带一次性凭据的 pushOrder（createOrder 内部调用）。
      // 没有凭据的 pushOrder = 客户/游客想直接推别人的单 → 拒。
      const canTryToken = (ev.action === 'pushOrder') && !!ev.erpPushToken;
      if (!canTryToken) {
        // 🚨 被拒也必须留痕（2026-11-03）：直接 return 的话，前端只看到「一直转圈」，
        //    刷新订单页也什么都没有 —— 这正是「开单一直转圈、ERP 后台无单据」的一种来路
        //    （非管理员账号点「开单到 ERP」，2026-11-03 加鉴权后不再放行）。
        //    只允许写**自己的**订单：用 _openid 条件锁住，避免拿别人 orderId 乱改状态。
        if (ev.action === 'pushOrder' && ev.orderId) {
          try {
            await db.collection('orders')
              .where({ _id: String(ev.orderId), _openid: OPENID })
              .update({ data: {
                erpStatus: 'failed',
                erpError: '无权限：开单到 ERP 仅限管理员。\n当前账号不是管理员，也没有这张单的自动开单凭据，所以没有向 ERP 发送任何内容。\n请让管理员在「订单详情」里开单，或到「个人中心」确认自己的角色。'
              }});
          } catch (e) { /* 写不进去不影响拒绝本身 */ }
        }
        return { success: false, errMsg: '无权限（仅管理员）' };
      }
      // 凭据真伪在 actionPushOrder 里与订单文档比对（那里才拿得到订单）
    }
  }

  // 定时触发：自动同步库存（8~19 点每小时，自驱接力跑完即返回，不依赖前端轮询）
  if (scheduled) {
    const mark = {
      source: String(SOURCE || ''),
      type: String(ev.Type || ev.type || ''),
      trigger: String(ev.TriggerName || '')
    };
    // 🚨 先留一笔「开始了」再去干活（v1.5.28）：
    //    函数若被超时强杀，catch 和收尾痕迹都执行不到，云端只会留下一条「调用超时」，
    //    前端读到的是一片空白 —— 这和「触发器根本没跑」在界面上长得一模一样。
    //    这一笔是唯一能区分两者的证据：有 start 没有 done = 跑了但被掐断（改超时）；
    //    连 start 都没有 = 触发器没跑（去查触发器）。
    //    代价是一次几十字节的小文档写，与拉 ERP 全量相比可以忽略。
    await writeCronState(Object.assign({ ok: null, phase: 'start', note: '定时同步开始' }, mark));
    // v1.8.135/v1.8.138：每天 10:00 首次定时触发 → 自动刷新当日 1#铜/铅价，并把铜缆/光缆/电池商品三档价同步到今天
    //   失败/未到时间/今日已更新都在 cronDaily 内部判断并返回，不阻断下面的库存同步
    let dynPrice = null;
    try { dynPrice = await DYNP.cronDaily(db, cloud.downloadFile); } catch (eD) { dynPrice = { ok: false, error: String((eD && eD.message) || eD) }; }
    try {
      const cfg = await getConfig();
      const r = await autoStockSync(cfg);
      // 无论成功、失败、被防重入跳过，都留痕 —— 这一笔是「定时器到底有没有在跑」的唯一证据
      await writeCronState(Object.assign({
        ok: !!(r && r.success !== false && !r.errMsg),
        phase: 'done',
        total: (r && r.total) || 0,
        completed: !!(r && r.completed),
        skipped: !!(r && r.skipped),
        note: String((r && (r.note || r.errMsg || r.reason)) || '')
      }, mark));
      return Object.assign({ dynPrice: dynPrice }, r || {});
    } catch (e) {
      await writeCronState(Object.assign({ ok: false, phase: 'done', note: '异常：' + ((e && e.message) || String(e)) }, mark));
      return { success: false, source: 'timer', errMsg: (e && e.message) || String(e) };
    }
  }

  try {
    const cfg = await getConfigFor(OPENID);   // v1.5.99：个人 ERP 账号优先
    // v1.8.63：库存「详细数量」只给超管 + 平台管理员（其他人只给 有货/无货 —— 见 getProducts 的 stockStatus）。
    //   erpApi 的入口鉴权 resolveIsAdmin 含「公司管理员」，所以公司管理员能调到 stockAll / stock 拿到
    //   全库库存数字 → 这里把这两个 action 单独收紧到平台管理员（超管 + users.role==='admin'）。
    if (ev.action === 'stockAll' || ev.action === 'stock') {
      // scheduled = 定时触发（无 OPENID），不走这条；只有前端调用才会到这里
      const _plat = scheduled || (await isPlatformAdminOpenid(OPENID));
      if (!_plat) {
        return { success: false, errMsg: '库存详细数量仅超管/平台管理员可见（其他账号请查看商品卡上的「有货/无货」）' };
      }
    }
    switch (ev.action) {
      case 'getConfig': {
        // v1.8.65：入口只放平台管理员 → 回显 = 全局账套 + 个人账号（hasPassword/personal 反映「我的 ERP 账号」状态）
        const p = await getPersonalErp(OPENID);
        return { success: true, config: {
          company: cfg.company || '', user: cfg.user || '', dbName: cfg.dbName || '',
          ktypeid: cfg.ktypeid || '00001', etypeid: cfg.etypeid || '', etypeName: cfg.etypeName || '',
          billPrefix: cfg.billPrefix || '', autoPush: !!cfg.autoPush,
          hasPassword: !!(p ? p.password : cfg.password), enabled: !!cfg.enabled,
          personal: !!p
        } };
      }
      case 'saveConfig': {
        // ── 个人账号分支（v1.5.99）：只存 user/password，账套跟全局（同账套约束） ──
        if (ev.personal) {
          const user = (ev.user || '').trim();
          if (!user) return { success: false, errMsg: 'ERP 账号必填' };
          if (!ev.password && !cfg.personal) return { success: false, errMsg: 'ERP 密码必填' };
          const g = await getConfig();
          if (!g.company || !g.dbName) {
            return { success: false, errMsg: '系统尚未配置 ERP 账套，请先由平台管理员在「账套设置」完成配置' };
          }
          try { await db.createCollection('erpAccounts'); } catch (e2) { /* 已存在 */ }
          const password = ev.password
            ? (/^[0-9a-fA-F]{40}$/.test(ev.password) ? ev.password : sha1(ev.password))
            : cfg.password;
          const doc = { _openid: OPENID, user: user, password: password, updatedAt: db.serverDate() };
          const cur2 = await db.collection('erpAccounts').where({ _openid: OPENID }).get();
          if (cur2.data && cur2.data.length) {
            await db.collection('erpAccounts').doc(cur2.data[0]._id).set({ data: Object.assign({}, cur2.data[0], doc) });
          } else {
            await db.collection('erpAccounts').add({ data: Object.assign({ createdAt: db.serverDate() }, doc) });
          }
          // 账号变了：作废本人旧会话槽（其它账号的槽不动）
          SESSION = { cookie: '', base: '', at: 0, user: '' };
          delete SESSIONS[erpSKey(cfg)];
          delete PAGE_GUIDS[erpSKey(cfg)];
          return { success: true, personal: true, saved: { user: user, hasPassword: true, company: g.company || '', dbName: g.dbName || '' } };
        }
        // ── 全局账套分支：仅平台管理员（公司管理员改自己的账号走上面 personal 分支） ──
        if (!(await isPlatformAdminOpenid(OPENID))) {
          return { success: false, errMsg: '账套设置仅平台管理员可改；公司管理员请在「我的 ERP 账号」里配置自己的账号密码' };
        }
        const patch = {
          company: (ev.company || '').trim(),
          user: (ev.user || '').trim(),
          dbName: (ev.dbName || '').trim(),
          ktypeid: (ev.ktypeid || '00001').trim(),
          etypeid: (ev.etypeid || '').trim(),
          // 名称只是备忘/对账用，编号才是真正写进ERP 的东西
          etypeName: (ev.etypeName || '').trim(),
          billPrefix: (ev.billPrefix || '').trim(),
          autoPush: ev.autoPush === undefined ? !!cfg.autoPush : !!ev.autoPush,
          enabled: ev.enabled === undefined ? !!cfg.enabled : !!ev.enabled
        };
        // ⚠️ 不要在这里做「dbName 不能等于 company / 不能含中文」的拦截！
        // 管家婆登录页的账套下拉框是 <option value=DbName>显示 DbFullName</option>，
        // 两者长得几乎一样（DbFullName 常就是公司名），用户照界面抄公司名很常见，
        // 但真正要填的是 value 里的账套编号。这个校验只会把正确操作判成错误。
        if (ev.password) patch.password = /^[0-9a-fA-F]{40}$/.test(ev.password) ? ev.password : sha1(ev.password);
        const back = await putConfig(patch);
        SESSION = { cookie: '', base: '', at: 0, user: '' };
      SESSIONS = {}; PAGE_GUIDS = {}; LOGIN_LOCKS = {};   // v1.5.99 多账号：全量作废，各自重登 // 改配置后强制重登
        return { success: true, saved: { company: back.company || '', user: back.user || '', dbName: back.dbName || '', hasPassword: !!back.password } };
      }
      case 'diag': {
        // 纯网络诊断：不需要账号，只测「云函数能不能出网到 ERP」，把出网问题和账号问题彻底分开
        const log = [];
        const t0 = Date.now();
        // 1) 登录域名（https）
        try {
          const r = await request(LOGIN_URL, { method: 'GET', timeout: 8000 });
          log.push('① 登录域名 erplogin.hhyunerp.com (https:443) 可达，HTTP ' + r.status);
        } catch (e) { log.push('① 登录域名不可达 → ' + netErr(e, 'https 出网')); }
        // 2) 业务域名 http:80
        const bizHost = (cfg.bizBase || 'http://hw-bjyhherp-rj002.rwxyun.cn').replace(/\/+$/, '');
        try {
          const r = await request(bizHost + '/yunerp362557/', { method: 'GET', timeout: 8000 });
          log.push('② 业务域名 (http:80) 可达，HTTP ' + r.status);
        } catch (e) { log.push('② 业务域名不可达 → ' + netErr(e, 'http 出网')); }
        // 3) 业务域名 https:443（若能通，优先走 https 更稳）
        try {
          const r = await request(bizHost.replace(/^http:/, 'https:') + '/yunerp362557/', { method: 'GET', timeout: 8000 });
          log.push('③ 业务域名 https:443 也可达（HTTP ' + r.status + '），可优先用加密通道');
        } catch (e) { log.push('③ 业务域名 https:443 不可达（正常，只有 http）：' + ((e && e.code) || e.message)); }
        log.push('总耗时 ' + (Date.now() - t0) + 'ms');
        return { success: true, log, netOnly: true };
      }
      case 'accounts': {
        // 自动获取账套：让程序去管家婆查真实 DbName，用户不用照着界面猜
        if (!cfg.company || !cfg.user || !cfg.password) {
          return { success: false, errMsg: '需要公司名称、用户名、密码才能查账套' };
        }
        if (erpLock(cfg).until > Date.now()) {
          const wait = Math.ceil((erpLock(cfg).until - Date.now()) / 1000);
          return {
            success: false, locked: true,
            errMsg: '账号处于锁定中，本次不再尝试查询（避免延长锁定）。\n剩余 ' +
              Math.floor(wait / 60) + ' 分 ' + (wait % 60) + ' 秒。'
          };
        }
        try {
          const list = await fetchAccounts(cfg);
          return { success: true, list };
        } catch (e) {
          return { success: false, errMsg: netErr(e, '获取账套列表') };
        }
      }
      case 'test': {
        const log = [];
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: '还没填完整的 ERP 账号（公司 / 用户 / 密码 / 数据库名）', log };
        }
        const t0 = Date.now();
        // 每一步都单独兜底，任何一步失败都把已完成的诊断一并带回去，绝不只丢一句报错
        let s = null;
        try {
          s = await ensureSession(cfg, log);
        } catch (e) {
          log.push(netErr(e, '登录/建会话'));
          return {
            success: false, errMsg: ((e && e.message) || String(e)), log,
            step: 'login', locked: !!(e && e.locked), resultCode: (e && e.resultCode) || '',
            ms: Date.now() - t0
          };
        }
        let goods = [], cust = [];
        try {
          goods = await queryArchive(cfg, 'p', ev.keyword || 'RG');
          log.push('商品查询：' + goods.length + ' 条');
        } catch (e) { log.push(netErr(e, '商品查询')); }
        try {
          cust = await queryArchive(cfg, 'b', ev.custKeyword || '科技');
          log.push('客户查询：' + cust.length + ' 条');
        } catch (e) { log.push(netErr(e, '客户查询')); }
        log.push('总耗时 ' + (Date.now() - t0) + 'ms');
        return {
          success: true, log,
          goodsSample: goods.slice(0, 3),
          custSample: cust.slice(0, 3),
          ms: Date.now() - t0
        };
      }
      case 'queryGoods': {
        const list = await queryArchive(cfg, 'p', ev.keyword || '');
        return { success: true, list };
      }
      case 'queryCustomer': {
        const list = await queryArchive(cfg, 'b', ev.keyword || '');
        return { success: true, list };
      }
      case 'custImportMeta': {
        // v1.8.57：保留为只读查询（看「上次同步是什么时候/结果如何」用）；
        //   自动同步已取消 —— 前端不再用它决定要不要拉，只能手动点「从 ERP 同步客户」。
        const meta = await readCustSyncMeta();
        return { success: true, at: (meta && Number(meta.at)) || 0, meta: meta || null };
      }
      case 'ensureStock': {
        // 【按需自愈】定时触发器一旦失效，这里是唯一的后台刷新来源。
        // 调用方只发一次、不等结果（服务端要跑 10~50 秒，客户端 3 秒必然 -504003，
        // 但云端会继续跑完并写库）；下次读 stockAll 就能看到新时间与 ensure 状态。
        // 只有管理员能到这里 —— 全量同步要打 ERP 十几次，不能让普通账号反复触发。
        return await ensureStockNow(cfg, OPENID);
      }
      case 'stockAll': {
        // 【快路径】只读数据库里的库存快照，毫秒级返回。
        //
        //🚨 为什么必须分成「读快照」和「刷快照」两步：
        //    wx.cloud.callFunction 对同步调用有约 3 秒的客户端限制（比config.json 的
        //    timeout 更早生效），而拉 ERP 全量档案要 3~8 次 HTTPS 往返，实测十几秒。
        //    把它挂在首屏链路上必然 -504003 超时（用户已遇到）。
        //    所以：刷新动作独立成stockRefresh（可慢慢跑），列表只读快照（秒开）。
        //
        // 🚨 v1.5.75：本 action 现在每次都传 rd（本次真实读库次数）。它是全系统最热的
        //    路径（onShow + 5 分钟 tick），读几次直接决定额度烧多快，必须能一眼看见。
        rdReset();
        const snapshot = await readStockSnapshot();
        // 已映射型号集合（model 口径）：erpGoods 里有 erpCode/ptypeid 才算「映射成功、能拉库存」。
        // 与 erpSync 的 mapped 口径一致：缺这俩字段的映射记录不算数。
        // 前端据此把「未映射」标成红色，和「已映射但还没刷到数字」区分开（需求4）。
        // 同时用「ERP 编号(pusercode) → 我们的 model」反查表，供下方按 model 补键。
        //
        // 🚨🚨 v1.5.74：这里原来**每次调用**都用 fetchAll(erpGoods) 翻一遍全表
        //    （1867 条 ≈ 19 次读），而它是**比库存同步更猛的高频路径**：
        //    管理员身份下首页每 5 分钟对齐一次、每次切回首页（60s 节流）也会调一次
        //    → 一天几千次读。上一轮修读放大只看了 jobStepStock / fetchTierBand，
        //    漏了这里；守门里也没有对应判据 —— 这才是真正的假绿。
        //    映射表只跟 erpGoods 有关，改映射时 invalidateErpMap 会显式失效，所以可以缓存：
        //    冷容器 1 次小文档读，热容器 0 次。
        const em = await loadErpMap();
        if (em.degraded) {
          // 🚨 读不到映射表就**如实失败**，绝不能拿空 mapped 继续往下走：
          //    前端把「mapped 里没有这个型号」判成「未映射」，会把整页商品标红「未映射」，
          //    比「这次读慢一点」糟得多，而且用户完全无从判断这是错误。
          return {
            success: false,
            errMsg: '映射表读取失败（' + (em.errMsg || '未知原因') + '），本次不下发库存，避免误标「未映射」'
          };
        }
        const erpCodeToModel = em.codeToModel || {};
        const mapped = em.mapped || {};
        // 动态补 model 键：旧快照只有 pusercode 键，前端列表按库的 model 取库存会落空，
        // 表现为「已映射产品首页库存错/0/不显示」。这里读快照后用最新 erpGoods 反查把每条
        // 按 model 再建一个键（不覆盖已有键），前端无需重拉快照即可正确命中——
        // 这是「已映射产品首页库存错」的根治，因为首页只读快照、从不主动重拉。
        //
        // 🚨 v1.5.74：只下发**已映射型号**那套键（原本是两套键全发）。
        //    前端三个消费点（services/stock.js mergeStock / index.js 按库存排序 /
        //    order 页的 stock 接口）一律按 normModel(model) 查，pusercode 键**从来不被使用**，
        //    却占了整包一半体积（2003 + 1216 键 → 1216 键，约 -62%）。
        //    这直接降低「300KB JSON 卡住 3 秒客户端上限」的概率（历史上「只能出来 500 款 /
        //    云端调用失败」有一部分就出在这）。
        //    ⚠️ 未映射型号本来就不显示库存数字（前端查的是 model 键，pusercode 键它也查不到），
        //       所以行为不变。
        const src = snapshot.map || {};
        const outMap = {};
        Object.keys(src).forEach(function (k) {
          if (mapped[k] === true) outMap[k] = src[k];
        });
        // 🚨 v1.5.75：痕迹就在这份快照里（cron / ensure 两个字段），不再各读一个小文档。
        //    原来固定 3 次读（快照 + stockCron + stockEnsure），现在热容器 **1 次**：
        //    最热路径上每次都省 2 次，一天几千次调用就是几千次读。
        const cron = snapshot.cron;
        // 按需自愈的痕迹：让界面能说清「定时器没跑，但按需同步接住了」
        // 还是「按需同步也失败了（原因 xxx）」，而不是一句笼统的「没在跑」。
        const ens = snapshot.ensure;
        const rd = rdGet();
        // 把这次调用真的读了几次库写进日志：控制台只能看到「整个环境一天读了多少」，
        // 有了这一行，「一次 stockAll 读几次」才有据可查（守门也用这个口径做反向注入）。
        try {
          console.log('[stockAll] rd=' + rd + ' keys=' + Object.keys(outMap).length);
        } catch (e) { /* 日志失败不影响返回 */ }
        return {
          success: true, fromCache: true, rd: rd,
          map: outMap, mapped: mapped, updatedAt: snapshot.updatedAt || 0,
          stale: !snapshot.updatedAt || (Date.now() - snapshot.updatedAt) > STOCK_TTL,
          // 定时任务的执行痕迹（v1.5.22）：null = 从没跑过。
          // 前端据此把「每小时自动更新」这句话换成真话，并在定时器失效时自己接手。
          cron: cron ? {
            at: Number(cron.at) || 0,
            ok: !!cron.ok,
            // start / done：只有 start 没有 done = 这一轮被掐断了（超时最可能）。
            // 前端靠它区分「触发器没跑」和「跑了但没跑完」—— 两者要改的东西完全不同。
            phase: String(cron.phase || ''),
            total: Number(cron.total) || 0,
            skipped: !!cron.skipped,
            note: String(cron.note || '')
          } : null,
          // 按需同步痕迹（v1.5.63）：null = 从没跑过。
          ensure: ens ? {
            at: Number(ens.at) || 0,
            ok: (typeof ens.ok === 'boolean') ? ens.ok : null,
            phase: String(ens.phase || ''),
            updatedAt: Number(ens.updatedAt) || 0,
            total: Number(ens.total) || 0,
            note: String(ens.note || '')
          } : null,
          log: snapshot.updatedAt
            ? ['库存快照更新于 ' + new Date(snapshot.updatedAt).toLocaleString('zh-CN') + '（读取本地快照，未连ERP）']
            : ['还没有库存快照。点「刷新库存」从 ERP 拉一次。']
        };
      }
      case 'stockRefresh': {
        // 【慢路径·单步】一次只取 1 页（~1 次ERP 往返），远小于 3 秒上限。
        // 前端连续调用若干次即可取全 —— 见「后台任务接力」注释。
        // ev.fromJob 为 true 时：由任务推进器调用，进度写回任务表。
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: 'ERP 账号未配置完整' };
        }
        const log = [];
        const t0 = Date.now();
        // 与 jobStepStock 同口径：200/页（ERP 实测支持），上限 15 页=3000 条安全阀。
        // ⚠️ 曾被写死成「50 × 20 = 1000 条」而 ERP 档案有 1867 条 → 后半段商品永远无库存。
        const PAGE = 200;
        const MAX_PAGES = 15;
        const jobId = ev.jobId || '';
        let page = Math.max(0, Number(ev.page) || 0);

        const list = await queryArchive(cfg, 'p', '', { skip: page * PAGE, count: PAGE });
        const erpCodeToModel = await loadErpCodeToModel();
        const map = buildStockMap(list, erpCodeToModel);
        const snap = await writeStockSnapshot(map, 0);
        const mergedCount = Object.keys(snap.map || {}).length;
        // 取完了没：以 ERP 档案总数(itemCount)为准，而不是「本页够不够 PAGE」
        const erpTotal = Number(list.itemCount) || 0;
        const fetched = page * PAGE + list.length;
        const reachedEnd = list.length < PAGE;
        const byTotal = erpTotal > 0 && fetched >= erpTotal;
        const capped = (page + 1) >= MAX_PAGES && !reachedEnd && !byTotal;
        const done = reachedEnd || byTotal || (page + 1) >= MAX_PAGES;
        log.push('第 ' + (page + 1) + ' 页取到 ' + list.length + ' 条，档案共 ' + (erpTotal || '?') +
          ' 条，已取 ' + fetched + '，累计 ' + mergedCount + ' 款，耗时 ' + (Date.now() - t0) + 'ms');
        if (done && !capped) log.push('✅ 库存已取全，共 ' + mergedCount + ' 款。');
        if (capped) log.push('⚠️ 撞单次取数上限（' + (PAGE * MAX_PAGES) + ' 条），档案还有未取到的，请再点一次刷新。');

        const out = {
          success: true, page: page, done: done,
          fetched: fetched, erpTotal: erpTotal, total: mergedCount,
          partial: capped, capped: capped,
          updatedAt: snap.updatedAt, map: snap.map, log: log
        };
        if (jobId) await stepJob(jobId, { progress: '第 ' + (page + 1) + ' 页', done: done, log: log, snapshot: { total: mergedCount } });
        return out;
      }
      // ===== 后台任务：启动 / 推进 / 查询 =====
      // 前端只调这三样，全程不阻塞 UI：
      //   jobStart → 立刻返回 jobId（毫秒级）
      //   jobStep  → 每次推进一小步（远小于 3 秒）
      //   jobPoll  → 只读任务状态（毫秒级）
      case 'jobStart': {
        if (ev.type === 'stock') {
          const snapshot = await readStockSnapshot();
          const fresh = snapshot.updatedAt && (Date.now() - snapshot.updatedAt) < STOCK_TTL;
          if (fresh && !ev.force) {
            return { success: true, skipped: true, reason: '库存快照仍在有效期内（30 分钟），无需重拉。', total: snapshot.total || 0, updatedAt: snapshot.updatedAt };
          }
          const j = await putJob({ id: 'stock', type: 'stock', payload: { page: 0 }, progress: '准备中…' });
          return { success: true, jobId: 'stock', progress: j.progress };
        }
        if (ev.type === 'cancel') {
          const orderId = ev.orderId;
          if (!orderId) return { success: false, errMsg: '缺少 orderId' };
          const j = await putJob({ id: 'cancel_' + orderId, type: 'cancel', payload: { orderId: orderId }, progress: '准备中…' });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'probe') {
          // 探测是只读的，可以反复跑；用固定 id 覆盖上一次的结果，避免堆积僵尸任务
          const j = await putJob({ id: 'probe', type: 'probe', payload: { probeIdx: 0, found: [] }, progress: '准备中…' });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'probeBill') {
          // 单据反查诊断（只读）：固定 id 覆盖上一次。orderId 用来拿 erpBillNo
          const orderId = String(ev.orderId || '').trim();
          const j = await putJob({
            id: 'probeBill', type: 'probeBill',
            payload: { orderId: orderId, phase: 'login' }, progress: '准备中…'
          });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'probeCust') {
          // 客户档案列名诊断（只读）：固定 id 覆盖上一次。keyword 可空 ——
          // 空则自动选一家「已绑 ERP 但没记经手人」的客户当靶子。
          const kw = String(ev.keyword || '').trim();
          const j = await putJob({
            id: 'probeCust', type: 'probeCust',
            payload: { keyword: kw, phase: 'login' }, progress: '准备中…'
          });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'probeEtype') {
          // 职员表诊断（只读）：坐实 basetype=e 的档案字段（etypeid/efullname/isstop）。
          const j = await putJob({
            id: 'probeEtype', type: 'probeEtype',
            payload: { phase: 'login' }, progress: '准备中…'
          });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'custQuery') {
          // 客户档案搜索：用固定 id，每次覆盖上一次的结果（搜索是幂等的，留历史没意义）
          const kw = String(ev.keyword || '').trim();
          if (!kw) return { success: false, errMsg: '缺少搜索关键词' };
          const j = await putJob({ id: 'custQuery', type: 'custQuery', payload: { keyword: kw, phase: 'login' }, progress: '准备连接 ERP…' });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'goodsSync') {
          // 商品批量映射：每个型号一步（每步 1 次 ERP 查询）
          const j = await putJob({
            id: 'goodsSync', type: 'goodsSync', progress: '准备连接 ERP…',
            payload: { phase: 'login', limit: Number(ev.limit) || 40, idx: 0, done: 0, failed: 0, fails: [], okModels: [] }
          });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'custSync') {
          // 客户映射批量匹配：每个客户一步（每步 1 次 ERP 查询）
          const j = await putJob({
            id: 'custSync', type: 'custSync', progress: '准备连接 ERP…',
            payload: { phase: 'login', limit: Number(ev.limit) || 20, idx: 0, done: 0, failed: 0, profiles: 0, fails: [], okNames: [] }
          });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'handlerSync') {
          // 经手人回填：给「已绑 ERP 但没记经手人」的客户补读经手人（每个客户一步）
          const j = await putJob({
            id: 'handlerSync', type: 'handlerSync', progress: '准备连接 ERP…',
            payload: { phase: 'login', limit: Number(ev.limit) || 20, idx: 0, done: 0, noHandler: 0, failed: 0, fails: [], okNames: [] }
          });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        if (ev.type === 'custImport') {
          // 从 ERP 抓取客户档案 → customers（每页 20 条一步；固定 id 覆盖上一次）
          const j = await putJob({
            id: 'custImport', type: 'custImport', progress: '准备连接 ERP…',
            payload: { phase: 'login', skip: 0, total: 0, added: 0, bound: 0, updated: 0, skipped: 0, conflict: 0, failed: 0, fails: [], clashes: [], addedNames: [], idx: [] }
          });
          return { success: true, jobId: j.id, progress: j.progress };
        }
        return { success: false, errMsg: '未知任务类型：' + ev.type };
      }
      case 'jobStep': {
        // 推进一步就返回，用户界面始终可读
        const id = ev.jobId;
        if (!id) return { success: false, errMsg: '缺少 jobId' };
        const job = await getJob(id);
        if (!job) return { success: true, missing: true, state: 'missing' };
        if (job.state === 'done' || job.state === 'failed') {
          return { success: true, state: job.state, result: job.result, log: job.log || [], progress: job.progress || '', done: true };
        }
        if (job.type === 'stock') return await jobStepStock(id, job, cfg);
        if (job.type === 'cancel') return await jobStepCancel(id, job, cfg);
        if (job.type === 'probe') return await jobStepProbe(id, job, cfg);
        if (job.type === 'probeBill') return await jobStepProbeBill(id, job, cfg);
        if (job.type === 'probeCust') return await jobStepProbeCust(id, job, cfg);
        if (job.type === 'probeEtype') return await jobStepProbeEtype(id, job, cfg);
        if (job.type === 'custQuery') return await jobStepCustQuery(id, job, cfg);
        if (job.type === 'goodsSync') return await jobStepGoodsSync(id, job, cfg);
        if (job.type === 'custSync') return await jobStepCustSync(id, job, cfg);
        if (job.type === 'custImport') return await jobStepCustImport(id, job, cfg);
        if (job.type === 'handlerSync') return await jobStepHandlerSync(id, job, cfg);
        await stepJob(id, { state: 'failed', result: { errMsg: '未知任务类型 ' + job.type } });
        return { success: false, errMsg: '未知任务类型 ' + job.type };
      }
      case 'jobPoll': {
        // 只读状态：毫秒级，可以放心高频轮询
        const id = ev.jobId;
        if (!id) return { success: false, errMsg: '缺少 jobId' };
        const job = await getJob(id);
        if (!job) return { success: true, missing: true, state: 'missing', log: [] };
        return {
          success: true, state: job.state, progress: job.progress || '',
          log: job.log || [], result: job.result, updatedAt: job.updatedAt
        };
      }
      case 'stock': {
        // 开单前的缺货核对：**读库存快照，不连ERP**。
        //
        // 🚩 原来这里是「拿订单里的型号逐个查 ERP」，分批并发 5 —— 订单里 5 个型号
        //   就是 5 次 HTTPS 往返，加上建会话必然超过同步调用 3 秒上限（用户已遇到 -504003）。
        //   库存是「参考信息」不是结算依据，用 30 分钟内的快照足够判断够不够发货，
        //   真要精确数字，由管理员在产品列表点「刷新库存」主动更新快照。
        const models = (ev.models || []).map((m) => String(m || '').trim()).filter((m) => m);
        if (!models.length) return { success: true, fromCache: true, map: {}, log: [] };
        const snapshot = await readStockSnapshot();
        const map = {};
        const log = [];
        models.forEach(function (m) {
          const key = normModelKey(m);
          const hit = snapshot.map[key];
          if (hit != null) map[m] = Number(hit.qty) || 0;
        });
        const miss = models.filter(function (m) { return map[m] == null; });
        log.push('库存来自' + (snapshot.updatedAt ? new Date(snapshot.updatedAt).toLocaleString('zh-CN') + ' 的快照' : '空快照') + '（未连ERP）');
        if (miss.length) log.push('快照里没有这些型号：' + miss.join('、') + '（可在产品列表点「刷新库存」更新）');
        return {
          success: true, fromCache: true, map: map, log: log,
          updatedAt: snapshot.updatedAt || 0,
          // 没取到库存时前端必须说「未取到」而不是当成 0（缺货与未知是两件事）
          stockKnown: Object.keys(map).length > 0
        };
      }
      case 'verifyCustomer': {
        // 需求2/3：手动保存客户映射前，先到 ERP 验证「名称/编号」是否真有这条客户。
        // 规则3：名称或编号任意一项即可；两项都填，必须两项都通过且指向同一客户。
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: 'ERP 账号未配置完整，无法验证映射' };
        }
        if (erpLock(cfg).until > Date.now()) {
          const wait = Math.ceil((erpLock(cfg).until - Date.now()) / 1000);
          return { success: false, locked: true, errMsg: '账号锁定中，暂不能验证（剩余 ' + Math.floor(wait / 60) + ' 分 ' + (wait % 60) + ' 秒）' };
        }
        const name = (ev.name || '').trim();
        const code = (ev.code || '').trim();
        if (!name && !code) return { success: false, errMsg: '请至少填写 ERP 客户名称或编号' };
        try {
          let nameHit = null, nameKeys = [];
          if (name) {
            // queryCustomerRich：默认那 6 个 unit 里没有经手人列，它会自动用宽列补读一次
            const r = await queryCustomerRich(cfg, name, function (h) {
              return normCustKey(h.name) === normCustKey(name) || normCustKey(h.code) === normCustKey(name);
            });
            // rawKeys 挂在**数组**上（ERP 该次返回的真实列名），不在条目上 —— 别取错层级
            nameKeys = (r.hits && r.hits.rawKeys) || [];
            nameHit = r.hit;
          }
          let codeHit = null;
          if (code) {
            const r2 = await queryCustomerRich(cfg, code, function (h) {
              return normCustKey(h.code) === normCustKey(code) || normCustKey(h.name) === normCustKey(code);
            });
            if (!nameKeys.length) nameKeys = (r2.hits && r2.hits.rawKeys) || [];
            codeHit = r2.hit;
          }
          if (name && code) {
            // 两项都填：必须都命中且 btypeid 一致，否则视为不一致、不落库
            if (!nameHit || !nameHit.btypeid) return { success: false, reason: 'ERP 中按名称找不到匹配的客户「' + name + '」' };
            if (!codeHit || !codeHit.btypeid) return { success: false, reason: 'ERP 中按编号找不到匹配的客户「' + code + '」' };
            if (nameHit.btypeid !== codeHit.btypeid) {
              return {
                success: false,
                reason: '名称与编号指向了不同的 ERP 客户，请核对：\n名称→ ' + (nameHit.name || '') + '（' + (nameHit.code || '') + '）\n编号→ ' + (codeHit.name || '') + '（' + (codeHit.code || '') + '）'
              };
            }
            return {
              success: true,
              matched: {
                erpName: nameHit.name || name, erpCode: nameHit.code || code, btypeid: nameHit.btypeid,
                etypeid: nameHit.etypeid || '', etypeName: nameHit.etypeName || '',
                rawKeys: nameKeys
              }
            };
          }
          const hit = name ? nameHit : codeHit;
          if (!hit || !hit.btypeid) {
            const kw = name || code;
            return { success: false, reason: 'ERP 中找不到与「' + kw + '」匹配的客户，请核对名称/编号' };
          }
          return {
            success: true,
            matched: {
              erpName: hit.name || name, erpCode: hit.code || code, btypeid: hit.btypeid,
              etypeid: hit.etypeid || '', etypeName: hit.etypeName || '',
              rawKeys: nameKeys
            }
          };
        } catch (e) {
          return { success: false, errMsg: netErr(e, '验证客户映射') };
        }
      }
      case 'probeCust': {
        // 只读诊断：把 ERP 客户档案**原始返回**摊出来看一眼。
        // 用途很窄但很关键 —— 我们手里没有这份档案查询的真实返回（save.har 只录了单据保存），
        // 「经手人」在档案里到底叫什么列名只能由 ERP 自己说了算。
        // 正常路径靠 pickHandler 的候选名自动命中；命中不了时用这个一键拿到列名，
        // 而不是拿生产账号去试错（2026-10-09 就因为试错把账号试锁过）。
        // 只读，不写任何单据。
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: 'ERP 账号未配置完整' };
        }
        if (erpLock(cfg).until > Date.now()) {
          const wait = Math.ceil((erpLock(cfg).until - Date.now()) / 1000);
          return { success: false, locked: true, errMsg: '账号锁定中，暂不能（剩余 ' + Math.floor(wait / 60) + ' 分 ' + (wait % 60) + ' 秒）' };
        }
        const kw = (ev.keyword || '').trim();
        if (!kw) return { success: false, errMsg: '请填写客户名称或编号' };
        try {
          // wide：把 units 1..17 全问一遍。默认那 6 个 unit 里**没有经手人列**，
          // 不扩宽就等于「诊断一个本来就看不到的东西」，白跑一趟。
          const hits = await queryArchive(cfg, 'b', kw, { raw: true, wide: true, count: 10 });
          const rawItems = (hits.rawItems || []).map(function (row) {
            const cut = {};
            Object.keys(row).forEach(function (k) {
              const v = row[k];
              cut[k] = (v == null) ? v
                : (typeof v === 'object' ? JSON.stringify(v).slice(0, 40) : String(v).slice(0, 40));
            });
            return { _handler: pickHandler(row), _fields: cut };
          });
          return {
            success: true,
            keyword: kw,
            count: hits.length,
            rawKeys: hits.rawKeys || [],
            rawItems: rawItems
          };
        } catch (e) {
          return { success: false, errMsg: netErr(e, '读取客户档案原始字段') };
        }
      }
      case 'etypeList': {
        // 经手人选择器的数据源：**读持久快照**（毫秒级，不连 ERP）。
        // 快照空/过期时 stale:true，前端提示「正在同步职员列表」并调 etypeRefresh。
        // 🚨 为什么不直接连 ERP：同步调用 3 秒上限，冷启动+登录+查询必超时（-504003），
        //    与库存快照拆成「读快照 / 刷快照」两步是同一条经验（见 stockAll/stockRefresh）。
        const snap = await readEtypeSnapshot();
        // 空列表也算过期：不能因为「updatedAt 新」就让界面一直空着不再重拉
        // （空快照只有历史版本才会留下 —— writeEtypeSnapshot 现在拒绝写空表）
        const stale = !snap.list.length || !snap.updatedAt
          || (Date.now() - new Date(snap.updatedAt).getTime()) > ETYPE_TTL;
        let list = snap.list;
        let from = 'snapshot';
        if (ETYPE_MEM.ok && (Date.now() - ETYPE_MEM.at) < ETYPE_TTL) {
          list = ETYPE_MEM.list; from = 'mem';
        }
        // 职员表读不到（本 ERP 实测恒 0 行）→ 退回客户档案上用过的经手人，
        // 让「默认经手人」至少能选，而不是一个永远空着的弹层。
        let erpUnavailable = false;
        if (!list.length) {
          const local = await listEtypesFromLocal();
          if (local.length) {
            list = local;
            from = 'local';
            erpUnavailable = true;
          }
        }
        return {
          success: true, list: list, updatedAt: snap.updatedAt || 0,
          // 本地兜底不是「过期」：不要让前端每次都去撞一次读不到的 ERP 职员表
          stale: erpUnavailable ? false : !!stale, from: from,
          erpUnavailable: erpUnavailable,
          // 诊断：上次同步时 ERP 回了几行、列名叫什么（界面在「空列表」时直接摊出来）
          rows: (from === 'mem' ? ETYPE_MEM.rows : snap.rows) || 0,
          rawKeys: (from === 'mem' ? ETYPE_MEM.rawKeys : snap.rawKeys) || []
        };
      }
      case 'etypeRefresh': {
        // 刷新职员表快照：连 ERP 拉全量并写 erpEtypes 集合。
        // 职员表通常 10~50 条，一次分页（count 200）就够，仍可能撞 3 秒——
        // 失败时把 errMsg 如实返回，前端提示重试，绝不在前端假装成功。
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: 'ERP 账号未配置完整，无法同步职员列表' };
        }
        if (erpLock(cfg).until > Date.now()) {
          const wait = Math.ceil((erpLock(cfg).until - Date.now()) / 1000);
          return { success: false, locked: true, errMsg: '账号锁定中，暂不能同步（剩余 ' + Math.floor(wait / 60) + ' 分 ' + (wait % 60) + ' 秒）' };
        }
        try {
          const r = await fetchEtypeList(cfg, true);
          if (r.list && r.list.length) {
            return {
              success: true, list: r.list, total: r.list.length,
              rows: r.rows || 0, rawKeys: r.rawKeys || []
            };
          }
          // ERP 读不到职员（本账套实测恒 0 行）→ 刷新也照样给本地兜底候选，
          // 但必须把「ERP 那边读不到」这件事如实带回去（success:false 会把候选一起吞掉）。
          const local = await listEtypesFromLocal();
          return {
            success: true, list: local, total: local.length,
            rows: r.rows || 0, rawKeys: r.rawKeys || [],
            erpUnavailable: true,
            // 一行都没回 = 查询姿势/权限；回了 N 行却没认出编号 = 列名对不上
            note: (r.rows || 0)
              ? ('ERP 回了 ' + r.rows + ' 行职员，但认不出「职员编号」列。列名：' + (r.rawKeys || []).join('、'))
              : 'ERP 没有返回任何职员记录（该账号可能没有「职员档案」查看权限，或账套里没建职员）'
          };
        } catch (e) {
          // 连不上 ERP 时同样给本地兜底：不然用户连一个能选的编号都没有
          let local = [];
          try { local = await listEtypesFromLocal(); } catch (e2) { local = []; }
          return {
            success: local.length ? true : false,
            list: local, total: local.length,
            erpUnavailable: true,
            errMsg: netErr(e, '同步职员列表')
          };
        }
      }
      case 'verifyGoods': {
        // 需求2：手动保存商品映射前，先到 ERP 验证「型号」是否真有对应商品。
        // 编号 / ptypeid 任一填写则需匹配；两项都填须都匹配（与客户同一条铁律）。
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: 'ERP 账号未配置完整，无法验证映射' };
        }
        if (erpLock(cfg).until > Date.now()) {
          const wait = Math.ceil((erpLock(cfg).until - Date.now()) / 1000);
          return { success: false, locked: true, errMsg: '账号锁定中，暂不能验证（剩余 ' + Math.floor(wait / 60) + ' 分 ' + (wait % 60) + ' 秒）' };
        }
        const model = (ev.model || '').trim();
        const code = (ev.code || '').trim();
        const ptypeid = (ev.ptypeid || '').trim();
        if (!model) return { success: false, errMsg: '缺少商品型号（映射主键）' };
        try {
          // 三级匹配 + 型号候选回退：model 是长商品名时自动抽型号码段再搜（见 findErpHit）。
          // 管理员**手工填写**的编号/ID 仍走严格相等校验——容差只用于「没填、按型号查」这条路径。
          const mm = await findErpHit(cfg, model);
          if (!mm || !mm.hit.ptypeid) {
            return { success: false, reason: 'ERP 中找不到与型号「' + model + '」对得上的商品' };
          }
          const hit = mm.hit;
          if (code && hit.code && normModelKey(code) !== normModelKey(hit.code)) {
            return { success: false, reason: '填写的 ERP 商品编号「' + code + '」与 ERP 中该型号实际编号「' + (hit.code || '') + '」不一致' };
          }
          if (ptypeid && hit.ptypeid && ptypeid !== hit.ptypeid) {
            return { success: false, reason: '填写的商品ID「' + ptypeid + '」与 ERP 中该型号实际ID「' + (hit.ptypeid || '') + '」不一致' };
          }
          return { success: true, matched: { ptypeid: hit.ptypeid, erpCode: hit.code || '', name: hit.name || '', unit: hit.unit || '', stock: Number(hit.stock) || 0, matchType: mm.matchType } };
        } catch (e) {
          return { success: false, errMsg: netErr(e, '验证商品映射') };
        }
      }
      case 'syncGoods': {
        // 批量把未映射型号换成真实 ptypeid（一次性版本，前端一般走 goodsSync 接力任务）
        if (!cfg.enabled) return { success: false, errMsg: 'ERP 直连未启用' };
        let products = [];
        try { products = await fetchAll(db.collection('products'), { model: true }); } catch (e) {}
        const models = [];
        products.forEach((p) => { const m = (p.model || '').trim(); if (m && models.indexOf(m) < 0) models.push(m); });
        try { await db.createCollection('erpGoods'); } catch (e) {}
        // 🚨 必须跳过「已映射」和「已确认 ERP 无此商品」的型号：
        //    旧逻辑直接 models.slice(0, limit) 取前 N 个，每次点的都是同一批 ——
        //    前 60 个映射完了，第二次点还在重做这 60 个，后面的型号永远轮不到。
        const mapped = {};
        let missingBefore = 0;
        try {
          const rows = await fetchAll(db.collection('erpGoods'), { model: true, erpCode: true, ptypeid: true, erpMissing: true, erpMissingAt: true });
          const now = Date.now();
          rows.forEach((r) => {
            const m = (r.model || '').trim();
            if (!m) return;
            if (r.ptypeid || r.erpCode) { mapped[m] = 1; return; }
            if (r.erpMissing) {
              const at = r.erpMissingAt ? new Date(r.erpMissingAt).getTime() : 0;
              if (at && (now - at) < MISS_TTL) { mapped[m] = 1; missingBefore++; }
            }
          });
        } catch (e) {}
        const todo = models.filter((m) => !mapped[m]);
        // 有全量索引就走内存匹配（快两个数量级），没有就退回逐型号搜 ERP
        let gidx = null;
        try { gidx = await loadGoodsIndex(); } catch (e) { gidx = null; }
        const idxHits = gidx ? gidx.hits : null;
        let done = 0, failed = 0, missed = 0, doneExact = 0, doneLoose = 0;
        const fails = [];
        const missSamples = [];
        const looseModels = [];
        for (const m of todo.slice(0, (ev.limit || 60))) {
          try {
            const mm = await resolveGoodsHit(cfg, idxHits, m);
            if (!mm || !mm.hit || !mm.hit.ptypeid) {
              failed++; missed++;
              if (fails.length < 10) fails.push(m);
              if (missSamples.length < 10) missSamples.push(m);
              await markGoodsMissing(m);
              continue;
            }
            await upsertGoodsMap(m, mm);
            done++;
            if (mm.matchType === 'exact') doneExact++;
            else {
              doneLoose++;
              if (looseModels.length < 10) looseModels.push(m + '→' + (mm.hit.code || ''));
            }
          } catch (e) { failed++; if (fails.length < 10) fails.push(m); }
        }
        let dbMapped = -1;
        try { dbMapped = (await db.collection('erpGoods').count()).total || 0; } catch (e) {}
        return {
          success: true, done, failed, missed, doneExact, doneLoose, looseModels,
          fails, missSamples, total: models.length,
          unmapped: todo.length,                      // 本次开始前的待映射数
          remaining: Math.max(todo.length - done - missed, 0), // 还没处理的（前端据此决定是否继续）
          missingBefore: missingBefore,
          usedIndex: !!idxHits, indexTotal: gidx ? gidx.total : 0,
          dbMapped: dbMapped
        };
      }
      case 'goodsIndexBuild': {
        // 把 ERP 商品档案整份拉成索引（前端按 chunk 循环，每片 400 行 ≈ 2 页）。
        // 只读档案，不写 ERP；建好后商品映射全部走本地比对。
        if (!cfg.enabled) return { success: false, errMsg: 'ERP 直连未启用' };
        try {
          const r = await goodsIndexStep(cfg, Number(ev.chunk) || 0);
          return Object.assign({ success: true }, r);
        } catch (e) {
          return { success: false, errMsg: netErr(e, '拉取 ERP 商品档案') };
        }
      }
      case 'syncCustomers': {
        // 客户映射「一键导入」：拿每个用户的公司名去 ERP 查客户档案，
        // **只有档案名与公司名完全一致**才写映射 —— 不允许模糊对应。
        // 模糊对应的代价：名字差一个字就绑定到别的客户头上，之后每张单都开错人，
        // 而且错得很安静（ERP 里单据照样生成），对账时才发现。
        if (!cfg.enabled) return { success: false, errMsg: 'ERP 直连未启用' };
        let users = [];
        try { users = await fetchAll(db.collection('users'), { _openid: true, company: true }); } catch (e) { users = []; }
        // 已有映射的不动：避免把管理员手工配好的覆盖掉
        let maps = [];
        try { maps = await fetchAll(db.collection('erpCustomers'), {}); } catch (e) { maps = []; }
        const already = {};
        maps.forEach((m) => { if (m._openid && erpBoundOf(m)) already[m._openid] = 1; });

        const targets = [];
        users.forEach((u) => {
          const c = (u.company || '').trim();
          if (c && u._openid && !already[u._openid]) targets.push({ openid: u._openid, company: c });
        });

        const LIMIT = Math.min(Number(ev.limit) || 20, 50); // 每次连 ERP 查询，控制在不撞 3 秒上限
        const batch = targets.slice(0, LIMIT);
        let done = 0, failed = 0, profiles = 0;
        const fails = [];
        const okNames = [];
        for (const t of batch) {
          try {
            const hits = await queryArchive(cfg, 'b', t.company);
            const want = normCustKey(t.company);
            const exact = hits.find(function (h) {
              return normCustKey(h.name) === want || normCustKey(h.code) === want;
            });
            if (!exact || !exact.btypeid) { failed++; fails.push(t.company); continue; }
            const w = await writeCustomerMap(t.openid, t.company, {
              erpName: exact.name || t.company,
              erpCode: exact.code || '',
              btypeid: exact.btypeid || '',
              erpEtypeid: exact.etypeid || '',
              erpEtypeName: exact.etypeName || ''
            });
            profiles += w.profiles || 0;
            done++;
            if (okNames.length < 10) okNames.push(t.company);
          } catch (e) { failed++; fails.push(t.company); }
        }
        return {
          success: true, done, failed, profiles,
          fails: fails.slice(0, 10),
          todo: targets.length, total: users.length,
          batch: batch.length,
          okNames: okNames
        };
      }
      case 'pushOrder': {
        // 🚨 2026-11-03 事故修复：这里原本写着 `internal`，而入口的变量已改名 `claimedInternal`
        //    → ReferenceError: internal is not defined → 被 main 的 try/catch 兜成 errMsg，
        //    用户只看到弹窗「开单失败 internal is not defined」，任何人的任何单都开不出去。
        //    ⚠️ 判据刻意用「带了凭据」而不是 `__internal`：`__internal` 是客户端能随便传的字段，
        //       用它判断「是不是下单流程自动触发」等于让客户端决定要不要受开关约束。
        //       带 erpPushToken 的调用只可能来自 createOrder（凭据真伪在 actionPushOrder 里比对）。
        const viaAuto = !!ev.erpPushToken;
        // 🚨 下面三种是「配置状态」，不是「开单失败」，只回 errMsg、**不写 erpStatus:'failed'**：
        //    前端手动点「开单到 ERP」会拿到 errMsg 立即弹窗（不再静默），
        //    而写 failed 会让订单永久挂着红色错误，管理员以为是单据本身出了问题。
        //    「留痕」的边界是「不能让用户以为没反应」，不是「把所有拒绝都记成失败」。
        if (!cfg.enabled) {
          return { success: false, errMsg: 'ERP 直连未启用：到「ERP 设置」把「启用 ERP 直连」打开后再开单。' };
        }
        // 下单流程自动触发时必须显式开启「下单自动开单」；管理员手动点则不看这个开关
        if (viaAuto && !cfg.autoPush) {
          return { success: false, errMsg: '未开启「下单自动开单」：下单不会自动推 ERP，需管理员在订单详情里手动开单。' };
        }
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: 'ERP 账号未配置完整（公司名 / 账号 / 口令 / 账套名）：到「ERP 设置」补全后再开单。' };
        }
        const r = await actionPushOrder(ev.orderId, cfg, ev);
        // 🚨 早退的失败分支（经手人无效 / 客户没绑定 ERP / 商品型号查不到 / 缺货…）
        //    都只是 return，不抛异常 —— 以前既不写 erpStatus 也不写 erpError，
        //    前端 fire-and-forget 又把返回值吞了，结果就是按钮一直转、订单一直「待开单」，
        //    刷新也看不到任何原因（2026-11-03「开单一直转圈」就是这样）。这里统一落库。
        if (r && r.success === false && ev.orderId && !r.skipped) {
          try {
            await db.collection('orders').doc(ev.orderId).update({ data: {
              erpStatus: 'failed',
              erpError: String(r.errMsg || '开单失败（ERP 未给出原因）')
            }});
          } catch (e) { /* 落库失败不影响返回值 */ }
        }
        return r;
      }
      case 'cancelOrder': {
        if (!ev.orderId) return { success: false, errMsg: '缺少 orderId' };
        // ⚠️「仅清标记」不需要 ERP 账号，必须放在账号校验**之前**。
        // 之前放在之后，ERP 配置一有问题「仅清标记」也点不动 ——
        // 而这个动作本来就是救场用的（ERP 登不上、配置坏了的时候更需要它）。
        if (ev.clearOnly === true) {
          const r = await clearErpMark(ev.orderId);
          return {
            success: true, cleared: true,
            log: [
              '已仅清理小程序侧标记，未操作 ERP。',
              '标记写入方式：' + (r.via === 'set' ? '整体覆盖' : '字段更新')
            ]
          };
        }
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return {
            success: false,
            errMsg: 'ERP 账号未配置完整，无法删除 ERP 单据。\n若你已在管家婆手工删掉单据，请改用「仅清标记」。'
          };
        }
        return await actionCancelOrder(ev.orderId, cfg, ev);
      }
      default:
        return { success: false, errMsg: '未知操作：' + ev.action };
    }
  } catch (e) {
    return { success: false, errMsg: (e && e.message) || String(e) };
  }
};
