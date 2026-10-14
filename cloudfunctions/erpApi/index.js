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

const CONFIG_ID = 'erpApi';
const LOGIN_URL = 'https://erplogin.hhyunerp.com/Account/UserLogin';
const VCHTYPE_ORDER = '8'; // 销售订单

// 会话缓存：云函数容器复用时省掉重复登录
let SESSION = { cookie: '', base: '', at: 0 };
// 页面实例 guid 的短期缓存：见 newPageGuid 的注释（减少每页 1 次出网）
let PAGE_GUID = { guid: '', cookie: '', at: 0 };
const SESSION_TTL = 20 * 60 * 1000;
// 登录熔断：一旦触发管家婆的账号风控，短时间内一律不再尝试，
// 否则每次点击都会把锁定期往后推 15 分钟，永远解不开。
let LOGIN_LOCK = { until: 0, msg: '' };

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
  if (!force && SESSION.cookie && SESSION.base && Date.now() - SESSION.at < SESSION_TTL) {
    return SESSION;
  }
  if (LOGIN_LOCK.until > Date.now()) {
    const wait = Math.ceil((LOGIN_LOCK.until - Date.now()) / 1000);
    const e = new Error('管家婆已锁定该账号，本次不再重试（避免延长锁定）。\n' +
      '剩余等待 ' + Math.floor(wait / 60) + ' 分 ' + (wait % 60) + ' 秒。\n' + LOGIN_LOCK.msg);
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
  SESSION = { cookie, base, at: Date.now() };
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
  if (!j) throw new Error('接口返回非 JSON（HTTP ' + r.status + '）：' + r.body.slice(0, 100));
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
        __BaseInfoColumns: [isGoods ? 'ptype_ptypeid' : 'btype_btypeid'], ctrl: 'Grid'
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
  const out = items.map((i) => isGoods ? {
    ptypeid: i.ptypeid || '', code: i.pusercode || '', name: i.pfullname || '', unit: i.punitname || i.baseunit || '',
    price: i.recprice || 0,
    // 库存：GetPagerData 在 havqty:true 时会带回 qty（当前可用库存数量）。
    // 原字段名一并带出，字段名若变能立刻从诊断里看出来，不用瞎猜。
    stock: Number(i.qty),
    stockRaw: (i.qty === undefined || i.qty === null) ? '' : String(i.qty)
  } : Object.assign({
    btypeid: i.btypeid || '', code: i.busercode || '', name: i.bfullname || ''
  }, pickHandler(i)));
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

async function resolveIsAdmin(openid) {
  try {
    const r = await db.collection('config').doc('adminWhitelist').get();
    const list = (r.data && r.data.openids) || [];
    if (Array.isArray(list) && list.indexOf(openid) >= 0) return true;
  } catch (e) {}
  try {
    const u = await db.collection('users').where({ _openid: openid }).get();
    return !!(u.data[0] && u.data[0].role === 'admin');
  } catch (e) { return false; }
}

/* ---------------- 开单 ---------------- */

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

async function fetchAll(col, field) {
  const LIMIT = 100; let out = [];
  for (let skip = 0; skip <= 20000; skip += LIMIT) {
    const res = field ? await col.field(field).skip(skip).limit(LIMIT).get() : await col.skip(skip).limit(LIMIT).get();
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
  'etypeid', 'etype', 'etype_id',          // ERP 单据里经手人就叫 etypeid，档案同名最可能
  'busereid', 'buserid', 'busere',          // 管家婆「业务员」一族
  'salerid', 'salemid', 'clerkid',
  'employeeid', 'empid', 'bempid', 'bemp',
  'handlerid', 'handleid', 'jobmancode'
];
const HANDLER_NAME_KEYS = [
  'efullname', 'etypename', 'ename',
  'buserefullname', 'buserfullname', 'busername',
  'salerfullname', 'clerkfullname',
  'employeename', 'empname', 'handlename'
];

// 从 ERP 档案行里挑出经手人（编号 + 姓名），挑不到就返回空
function pickHandler(row) {
  const nonEmpty = function (k) {
    return row && Object.prototype.hasOwnProperty.call(row, k)
      && String(row[k] == null ? '' : row[k]).trim() !== '';
  };
  let id = '';
  let name = '';
  // ① 先按候选名精确试（命中即止，顺序即优先级）
  for (let i = 0; i < HANDLER_ID_KEYS.length; i++) {
    if (nonEmpty(HANDLER_ID_KEYS[i])) { id = String(row[HANDLER_ID_KEYS[i]]).trim(); break; }
  }
  for (let j = 0; j < HANDLER_NAME_KEYS.length; j++) {
    if (nonEmpty(HANDLER_NAME_KEYS[j])) { name = String(row[HANDLER_NAME_KEYS[j]]).trim(); break; }
  }
  // ② 兜底：候选名一个都没中时，按管家婆的命名习惯扫一遍 —— 经手人在报表里一定落在
  //    「*etype*」这一族（etypeid / etype_id / btype_etypeid …），且值非空。
  //    只认编号（键名以 id 结尾）；姓名是锦上添花，扫不到就留空，绝不影响编号。
  //    ⚠️ 兜底只在 ① 完全落空时才跑，永远不会覆盖 ① 的结论。
  if (!id) {
    const keys = Object.keys(row || {});
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      if (!/etype/i.test(key) || !/id$/i.test(key) || !nonEmpty(key)) continue;
      id = String(row[key]).trim();
      break;
    }
  }
  return { etypeid: id, etypeName: name };
}

// 「这张单该算谁的业绩」——按客户解析经手人编号。
// 全部来自**本地数据库读**（不出网，不占云函数那 3 秒预算）：
//   ① 订单上的客户快照 forCustomer.erpEtypeid（建单时快照，最准，订单冻结那一刻的口径）
//   ② 客户档案 customers[customerId].erpEtypeid（老单没有快照 / 档案后来补绑了）
//   ③ 普通单（客户自己下单）：erpCustomers[下单人 openid].erpEtypeid
// 值来自 ERP 客户档案，在**绑定 ERP 客户时**由 verifyCustomer / 一键匹配读回并存下。
async function resolveCustomerEtypeid(o) {
  const fc = o.forCustomer || null;
  if (fc && fc.erpEtypeid) {
    return { value: String(fc.erpEtypeid).trim(), name: String(fc.erpEtypeName || '').trim(), from: 'order' };
  }
  if (fc && fc.customerId) {
    try {
      const r = await db.collection('customers').doc(fc.customerId).get();
      const c = r && r.data;
      if (c && c.erpEtypeid) {
        return { value: String(c.erpEtypeid).trim(), name: String(c.erpEtypeName || '').trim(), from: 'customer' };
      }
    } catch (e) { /* 档案读不到就往下走 */ }
  }
  if (!fc && o._openid) {
    try {
      const m = (await db.collection('erpCustomers').where({ _openid: o._openid }).get()).data[0];
      if (m && m.erpEtypeid) {
        return { value: String(m.erpEtypeid).trim(), name: String(m.erpEtypeName || '').trim(), from: 'map' };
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

// 构造「ERP 编号(pusercode) → 我们的 model」反查表，供库存快照按 model 建键。
async function loadErpCodeToModel() {
  const out = {};
  try {
    const goods = await fetchAll(db.collection('erpGoods'), {});
    (goods || []).forEach(function (g) {
      const m = (g.model || '').trim();
      const code = (g.erpCode || g.ptypeid || '').toString().trim();
      const ck = normModelKey(code);
      if (m && ck) out[ck] = m;
    });
  } catch (e) {}
  return out;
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

const DELETE_CANDIDATES = [
  'hHGrasp/areas/scheme/bill/passVchBill/DeleteVchBill',
  'hHGrasp/areas/scheme/bill/passVchBill/DeleteBill',
  'hHGrasp/areas/scheme/bill/passVchBill/DelBill',
  'hHGrasp/areas/scheme/bill/passVchBill/DeleteBillData'
];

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
const DIAG_BUILD = 'v1.3.21';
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

// 删除请求体：管家婆按 vchtype + vchcode 定位单据。
// 字段名与 PassVch 保持一致（那批是抓包实证的），多带几个别名提高命中概率——
// 服务端一般按名字解构，多余字段会被忽略。
// ⚠️ vchtype / vchcode 传**数字**而不是字符串：抓包里 PassVch 的实证值是
// vchtype: 8、vchcode: 18929，都是 number。管家婆后端做类型比较时，
// 传 "8" 可能匹配不上（踩过 CheckVchDataNew 结构不对直接 500 的坑，这类后端很敏感）。
function deletePayload(vchcode, vchtype) {
  const vc = Number(vchcode);
  const vt = Number(vchtype);
  return {
    vchcode: isFinite(vc) ? vc : vchcode,
    vchtype: isFinite(vt) ? vt : vchtype,
    // 部分版本用这个字段名定位
    VchCode: isFinite(vc) ? vc : vchcode,
    VchType: isFinite(vt) ? vt : vchtype,
    isdel: 1,
    redword: 'T'
  };
}

// 按单号反查 ERP 内部单据ID（vchcode）。
// ⚠️ 安全底线（删生产单的高危操作，绝不能有闪失）：
//   只接受「返回行里的单号 === 我们的单号」的那条记录的 vchcode，且必须是纯数字；
//   拿一个对不上的 vchcode 去删单 = 删错生产单据。查不到 / 任何异常都回 ''，绝不抛错。
// 机制：复用 GetPagerData 分页器，逐个试「销售订单列表」的候选查询形态，命中即用。
//   🚨 为什么是「多个形态」而不是一个：我们**没有**销售订单列表页的原始抓包
//   （save.har 只覆盖开单链路），modeName / selectormode 全是推断。
//   2026-10-14 实测：对一个**确实存在**的单号（用户已在管家婆里看到单据、单号一致），
//   原形态返回空 —— 说明形态不对，不是单据不在。多试几个形态不降低安全性：
//   命中后仍以「行内单号全等 + vchcode 纯数字」双重校验，认不出来的行一律跳过。
//   同步调用路径有 3 秒客户端上限，整体反查最多给 1500ms，超时即视为查不到（安全退回人工）。
const BILL_NO_KEYS = ['billnumber', 'number', 'billno', 'billNumber', 'vchnumber', 'vch_number'];
const VCHCODE_KEYS = ['vchcode', 'Vchcode', 'VchCode', 'vch_code'];
const BILL_GRID_MODES = ['vchsaleorder', 'vchgridsaleorder', 'vchordersale', 'saleorder', 'vchgridsale'];

// 单据网格查询体（反查与诊断**共用**，保证诊断复现的就是反查真实发出去的请求）。
// opts.noFilter：不带任何过滤条件列一遍（queryAction=QueryNone，与 queryArchive 拉全量同形态）。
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

// 从一行里挑出「与 num 全等」的单号所对应的纯数字 vchcode；认不出回 null。
// 多认几个字段名是安全的：必须**一字不差等于我们的单号**才往下走，
// 除非另一列恰好完整等于我们的单号（实际上不可能），否则不会误配。
function matchBillRow(it, num) {
  if (!it) return null;
  let rowNo = '';
  for (let i = 0; i < BILL_NO_KEYS.length; i++) {
    const v = String(it[BILL_NO_KEYS[i]] == null ? '' : it[BILL_NO_KEYS[i]]).trim();
    if (v) { rowNo = v; break; }
  }
  if (!rowNo || rowNo !== num) return null;
  for (let j = 0; j < VCHCODE_KEYS.length; j++) {
    const vc = String(it[VCHCODE_KEYS[j]] == null ? '' : it[VCHCODE_KEYS[j]]).trim();
    if (/^\d+$/.test(vc)) return vc; // 只接受纯数字 vchcode
  }
  return null;
}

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

async function queryVchcodeByBillNo(billNo, cookie, cfg) {
  const num = String(billNo || '').trim();
  if (!num || !cookie) return '';
  let guid;
  try { guid = await newPageGuid(cookie); } catch (e) { return ''; }
  // 形态 A：selectormode 留空（原样）
  // 形态 B：selectormode 带上 modeName + units —— 与**已验证可用**的档案查询同构
  //   （queryArchive 的 selectormode 里就带 modeName 和 units，那是唯一跑通的 GetPagerData 形态）
  const OVERALL_MS = 1500;
  const started = Date.now();
  const run = async function () {
    for (let si = 0; si < 2; si++) {
      for (let mi = 0; mi < BILL_GRID_MODES.length; mi++) {
        if (Date.now() - started > OVERALL_MS) return '';
        const modeName = BILL_GRID_MODES[mi];
        const sel = si === 0 ? '' : JSON.stringify({
          assistant7: '', assistant8: '', param: {},
          modeName: modeName,
          units: [4, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
          ktypeId: (cfg && cfg.ktypeid) || '00001', btypeId: '', wtypeId: ''
        });
        try {
          const j = await apiPost('vanGo/application/page/pageCommon/GetPagerData',
            billGridBody(guid, num, modeName, sel, cfg), cookie);
          const items = (j && j.Result && j.Result.itemList) || [];
          for (let k = 0; k < items.length; k++) {
            const vc = matchBillRow(items[k], num);
            if (vc) return vc;
          }
        } catch (e) { /* 试下一个形态 */ }
      }
    }
    return '';
  };
  try {
    return await Promise.race([run(), new Promise(function (_, rej) {
      setTimeout(function () { rej(new Error('timeout')); }, OVERALL_MS + 500);
    })]);
  } catch (e) { return ''; }
}

// 撤销一张已开单的订单：删ERP 单据 + 清掉订单上的开单标记。
// 库存快照：把 ERP 全量档案落到数据库，让列表页读库而不是等ERP。
// 这是绕开「同步调用 3 秒上限」的关键——慢的是 ERP，快的是数据库。
const STOCK_SNAPSHOT_ID = 'snapshot';
const STOCK_TTL = 30 * 60 * 1000;   // 30 分钟：库存不会按分钟变，过期只影响「新鲜度」提示

async function readStockSnapshot() {
  // 集合可能没建：没建就当作「还没有快照」，不能因此让整个调用失败
  try { await db.createCollection('erpStock'); } catch (e) { /* 已存在 */ }
  try {
    const d = (await db.collection('erpStock').doc(STOCK_SNAPSHOT_ID).get()).data;
    if (!d || !d.map || !Object.keys(d.map).length) return { map: {}, updatedAt: 0 };
    return { map: d.map || {}, updatedAt: d.updatedAt || 0, total: d.total || 0 };
  } catch (e) {
    return { map: {}, updatedAt: 0 };
  }
}

async function writeStockSnapshot(map, total) {
  try { await db.createCollection('erpStock'); } catch (e) { /* 已存在 */ }
  const prev = await readStockSnapshot();
  // 🚩 合并而非覆盖：分页接力时每次只取到一部分，整体覆盖会把上一轮已取到的型号抹掉，
  //   表现为「刷新很多次库存反而不全」。这里以 key 为粒度合并，updatedAt 取本轮。
  const merged = Object.assign({}, prev.map || {}, map || {});
  const payload = {
    map: merged,
    total: total || Object.keys(merged).length,
    updatedAt: Date.now()
  };
  // ⚠️ 用set 整体覆盖而不是 update：文档首次写入时 update 是**静默 0 行**（不报错），
  //    表现为「刷新成功了但下次还是没数据」。参考 notifyAdmin / clearErpMark 的同类教训。
  try {
    await db.collection('erpStock').doc(STOCK_SNAPSHOT_ID).set({ data: payload });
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
  try { await db.createCollection(JOB_COLL); } catch (e) { /* 已存在 */ }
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
  try { await db.createCollection(JOB_COLL); } catch (e) { /* 已存在 */ }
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

function getJob(id) {
  try { return db.collection(JOB_COLL).doc(id).get().then(r => (r && r.data) || null); }
  catch (e) { return Promise.resolve(null); }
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
async function jobStepStock(id, job, cfg) {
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
  const erpCodeToModel = await loadErpCodeToModel();
  const map = buildStockMap(list, erpCodeToModel);
  const snap = await writeStockSnapshot(map, 0);
  const mergedCount = Object.keys(snap.map || {}).length;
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
  const patch = {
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
      total: mergedCount, pages: page + 1, updatedAt: snap.updatedAt,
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
      SESSION = { cookie: '', base: '', at: 0 };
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
    if (c.erpEtypeid) return;        // 已经记了经手人，不反复覆盖（管理员手工改过就要尊重）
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
    if (m.erpEtypeid) return;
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
    } else if (!hit.etypeid) {
      // 没读到经手人。注意：**这不等于「客户在 ERP 里没设」** ——
      // 原始查询只向 ERP 要了 6 个列（units [4,1,2,12,13,17]），经手人那一列压根不在请求里，
      // ERP 就不会返回它。实测 50 个已绑客户全落在这里，就是这个原因。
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
async function goodsSyncTargets(limit) {  let products = [];
  try { products = await fetchAll(db.collection('products'), { model: true, brand: true }); } catch (e) { products = []; }
  let maps = [];
  try { maps = await fetchAll(db.collection('erpGoods'), {}); } catch (e) { maps = []; }
  const already = {};
  maps.forEach((m) => { if (m && m.model && (m.ptypeid || m.erpCode)) already[m.model] = 1; });
  const targets = [];
  products.forEach((p) => {
    const m = ((p && p.model) || '').trim();
    if (m && !already[m] && targets.indexOf(m) < 0) targets.push(m);
  });
  const n = Math.min(Number(limit) || 40, 200);
  return { batch: targets.slice(0, n), todo: targets.length, total: products.length };
}

// 商品批量映射：① 建会话 + 算名单 → ② 每个型号一步（每步 1 次 ERP 查询）
//
// 🚨 与同步 action `syncGoods` 的区别：那个在一个请求里循环查 60 个型号 = 60 次 ERP 往返，
//    必撞 wx.cloud.callFunction 的 3 秒客户端硬上限（-504003）。这里沿用 custSync 的接力模式，
//    每步只处理 1 个型号，界面还能实时看到进度。
// 🚨 红线不变：只认「型号完全一致」，模糊命中绝不写映射（写错一次，以后每张单都开错货）。
async function jobStepGoodsSync(id, job, cfg) {
  const p = job.payload || {};
  const phase = p.phase || 'login';
  const log = (job.log || []).slice();
  const tail = function (arr) { return arr.slice(-30); };
  const acc = {
    done: Number(p.done) || 0,
    failed: Number(p.failed) || 0,
    fails: p.fails || [],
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
    let tg = { batch: [], todo: 0, total: 0 };
    try { tg = await goodsSyncTargets(p.limit || 40); } catch (e) {}
    if (!tg.batch.length) {
      const patch = {
        log: tail(log.concat(['没有待映射的型号（都已映射）'])),
        progress: '没有待映射的型号', state: 'done',
        result: { done: 0, failed: 0, todo: tg.todo, total: tg.total, batch: 0, fails: [], okModels: [] }
      };
      const u = await stepJob(id, patch);
      return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
    }
    const patch = {
      log: tail(log.concat(['待映射 ' + tg.batch.length + ' 个（剩余 ' + tg.todo + '）'])),
      progress: '开始映射，共 ' + tg.batch.length + ' 个…',
      payload: Object.assign({}, acc, { phase: 'work', idx: 0, limit: p.limit || 40, targets: tg.batch, todo: tg.todo, total: tg.total })
    };
    const u = await stepJob(id, patch);
    return { success: true, done: false, state: u ? u.state : 'running', progress: patch.progress, log: patch.log };
  }

  const targets = p.targets || [];
  const idx = Number(p.idx) || 0;
  const finish = function (extraLog) {
    return {
      log: tail(log.concat(extraLog ? [extraLog] : [])),
      progress: '✅ 完成：成功 ' + acc.done + ' / 对不上 ' + acc.failed,
      state: 'done',
      result: {
        done: acc.done, failed: acc.failed,
        todo: p.todo || targets.length, total: p.total || 0, batch: targets.length,
        fails: acc.fails.slice(0, 10), okModels: acc.okModels.slice(0, 10)
      }
    };
  };
  if (idx >= targets.length) {
    const patch = finish('✅ 全部比对完毕');
    const u = await stepJob(id, patch);
    return { success: true, done: true, state: u ? u.state : 'done', progress: patch.progress, log: patch.log, result: patch.result };
  }

  const m = targets[idx];
  let line = '';
  try {
    const hits = await queryArchive(cfg, 'p', m);
    const want = normModelKey(m);
    const exact = hits.find(function (h) {
      return normModelKey(h.code) === want || normModelKey(h.name) === want;
    });
    if (!exact || !exact.ptypeid) {
      acc.failed++; acc.fails.push(m);
      line = m + '：ERP 里没有完全一致（保持未映射）';
    } else {
      try { await db.createCollection('erpGoods'); } catch (e) {}
      const exist = await db.collection('erpGoods').where({ model: m }).get();
      const patchData = { ptypeid: exact.ptypeid, erpCode: exact.code || m, updatedAt: db.serverDate() };
      if (exist.data && exist.data.length) {
        await db.collection('erpGoods').doc(exist.data[0]._id).update({ data: patchData });
      } else {
        await db.collection('erpGoods').add({ data: Object.assign({ model: m }, patchData) });
      }
      acc.done++;
      if (acc.okModels.length < 10) acc.okModels.push(m);
      line = m + '：已映射';
    }
  } catch (e) {
    acc.failed++; acc.fails.push(m);
    line = m + '：查询失败（' + ((e && e.message) || e) + '）';
  }

  const nextIdx = idx + 1;
  const ended = nextIdx >= targets.length;
  const patch = {
    log: tail(log.concat([line])),
    progress: '已完成 ' + nextIdx + '/' + targets.length,
    payload: Object.assign({}, acc, { phase: 'work', idx: nextIdx, limit: p.limit || 40, targets: targets, todo: p.todo || targets.length, total: p.total || 0 })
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

// 撤销任务：一步做「清标记 + 尝试删除 ERP 单据」。
// 删除接口候选逐个推进，每步只试 1 个 —— 这样每步都只有 1 次 HTTPS 往返，不会撞 3 秒。
async function jobStepCancel(id, job, cfg) {
  const orderId = (job.payload && job.payload.orderId) || '';
  const candIdx = (job.payload && Number(job.payload.candIdx)) || 0;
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

  let vchcode = String(o.erpVchcode || '').trim();
  if (!vchcode) {
    // 保底：开单时若没存下 vchcode，按单号反查一次（任务式撤销无 3 秒压力，可放心查）。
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
    // 兜底二：存在性查询（IsExistVchNumber，已证实可通的 billWeb 方法）。
    // 它只回答「在/不在」，但响应里可能顺带带回已存在单据的内部ID —— 拿到就能直接删，
    // 不必再猜网格查询形态。门禁极严（pickVchcodeFromExist）：Result 必须 === true、
    // 键名必须像 ID、值必须纯数字且非 '0'，任一不满足就继续走人工分支。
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
    // 没有 vchcode 就无法程序化删除 —— 如实说明，并**不清标记**，
    // 否则会出现「小程序显示待开单、ERP 里单据还在」的两边不一致。
    // 🚩 2026-10-14 实测：用户确认 ERP 里单据还在、单号一致，却反查不到 ⇒ 查询形态不对。
    //   所以这里必须把「诊断」入口指出来 —— 否则用户只能手工删，问题永远查不清。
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

  // 🚨 dryRun 在这里是个陷阱：本任务的每一步都会**真的调用删除接口**，
  //    dryRun 只影响「最后清不清标记」。也就是说打上 dryRun 也会把 ERP 单据删掉。
  //    只读探测已改由 type=probe 任务承担（只问 ERP 有哪些方法，一次删除都不发）。
  //    这里显式拒绝，避免将来有人传 dryRun 以为安全、结果真删了生产单据。
  if (job.payload && job.payload.dryRun) {
    const msg = 'dryRun 已废弃（它会真的调用删除接口）。请改用只读探测任务 type=probe。';
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log.slice(-30), result: { errMsg: msg } });
    return { success: false, done: true, state: 'failed', result: { errMsg: msg }, log: log };
  }

  // 候选接口逐个试：每次只试一个候选。
  // 顺序：已验证可用的(deleteApiPath) → 探测到的(deleteCandidates) → 兜底猜测(DELETE_CANDIDATES)
  const known = cfg.deleteApiPath || '';
  const probed = Array.isArray(cfg.deleteCandidates) ? cfg.deleteCandidates.filter(Boolean) : [];
  let candidates = probed.concat(DELETE_CANDIDATES.filter(function (p) { return probed.indexOf(p) < 0; }));
  if (known) candidates = [known].concat(candidates.filter(function (p) { return p !== known; }));
  if (candIdx >= candidates.length) {
    // 🚩 ERP 已手工删过单的典型表现：所有删除候选都被拒，且错误都指向「单据不存在」。
    //   此时必须如实告诉用户「很可能已手工删除」并引导走「仅清标记」，
    //   而不是让他以为单据还留在 ERP 里（旧文案「单据可能仍在 ERP 中」会误导人反复去 ERP 找）。
    //   标记依然保持不变 —— 是否真的删干净了，以人在管家婆里看到的为准。
    const rejects = log.filter(function (l) { return l.indexOf('被拒：') >= 0; });
    const notFound = rejects.length > 0 && rejects.every(function (l) {
      return /不存在|没有找到|未找到|找不到|无此|无效|not\s*exist|notfound/i.test(l);
    });
    // 🚩 必须把「HTTP 500」单独识别出来：500 在本项目的含义是
    //    **接口路径或请求体结构不被 ERP 接受**（CheckVchDataNew 结构错就是裸 500），
    //    和「单据不存在」是完全不同的两种故障。混成一句「单据可能仍在 ERP 中」会误导
    //    用户反复去 ERP 里找单据，而真正的问题是程序没找对接口。
    const all500 = rejects.length > 0 && rejects.every(function (l) { return /HTTP\s*5\d\d/.test(l); });
    const msg = notFound
      ? 'ERP 对所有删除请求都返回「单据不存在」——这张单很可能已经被手工删除了。\n' +
        '如果确认管家婆里已没有单据 ' + o.erpBillNo + '，请点「仅清标记」收尾。'
      : (all500
        ? 'ERP 对所有删除请求都返回 HTTP 500 —— 这不是「单据不存在」，而是**程序没找对删除接口**' +
          '（路径或参数格式不被接受）。程序暂时删不掉这张单。\n\n' +
          '请这样收尾：\n' +
          '① 到管家婆里手工删除单据 ' + o.erpBillNo + '；\n' +
          '② 回到本页点「仅清标记」。\n\n' +
          '想让程序以后能自动删：到「我的 → ERP对接」点「探测删除接口」，' +
          '让程序去管家婆查真实接口名，查到后下次撤销就会自动用。'
        : '所有候选删除接口都没被 ERP 接受，单据可能仍在 ERP 中。小程序侧标记保持不变。');
    // needManual：两种情况都需要人去收尾 —— 已手工删过（清标记）/ 程序删不掉（手工删+清标记）
    const manual = notFound || all500;
    log.push(msg);
    await stepJob(id, { state: 'failed', log: log, result: { errMsg: msg, billNo: o.erpBillNo, needManual: manual } });
    return { success: false, done: true, state: 'failed', needManual: manual, result: { errMsg: msg, needManual: manual }, log: log };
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

  const path = candidates[candIdx];
  let ok = false, lastErr = '';
  try {
    const r = await apiPost(path, deletePayload(vchcode, VCHTYPE_ORDER), s.cookie);
    // 🚨 必须显式 Success===true 才算成功。旧写法 r.Success !== false 在 ERP 返回
    //   不带 Success 字段的异常 JSON（网关错误页等）时会**误判为删除成功**，
    //   接着清掉小程序标记 → ERP 单据还在、小程序显示待开单，两边不一致。
    //   宁可保守（删不掉 → 保持标记 → 引导人工），绝不把「未知」当「成功」。
    ok = !!(r && r.Success === true);
    lastErr = (r && r.Error && r.Error.Message) || ('HTTP ' + (r && r.__status));
  } catch (e) {
    lastErr = String((e && e.message) || e).split('\n')[0];
  }
  const shortName = path.split('/').pop();
  log.push('试删除接口 ' + shortName + ' → ' + (ok ? 'ERP 已接受' : ('被拒：' + lastErr)));

  if (ok) {
    // 删除成功才清标记 —— 顺序不能反，否则中途失败会两边不一致
    await clearErpMark(orderId);
    log.push('ERP 单据已删除，小程序侧标记已清除，订单回到「待开单」。');
    if (path !== known) {
      try {
        const cur = (await db.collection('config').doc(CONFIG_ID).get()).data || {};
        const next = Object.assign({}, cur);
        delete next._id;
        next.deleteApiPath = path;
        await db.collection('config').doc(CONFIG_ID).set({ data: next });
        log.push('已记住该删除接口，下次撤销更快。');
      } catch (e) { /* 记住失败不影响结果 */ }
    }
    await stepJob(id, { state: 'done', log: log, result: { deleted: true, billNo: o.erpBillNo } });
    return { success: true, done: true, state: 'done', result: { deleted: true, billNo: o.erpBillNo }, log: log };
  }

  // 换下一个候选，继续推进
  const next = await stepJob(id, {
    log: log.slice(-30),
    progress: '正在试删除接口（' + (candIdx + 1) + '/' + candidates.length + '）',
    payload: { orderId: orderId, candIdx: candIdx + 1 }
  });
  return {
    success: true, done: false, state: next ? next.state : 'running',
    progress: '正在试删除接口（' + (candIdx + 1) + '/' + candidates.length + '）', log: log
  };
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
      progress: '正在找 ERP 前端页面与 JS 包…',
      payload: Object.assign({}, p, { phase: 'pages', exists: exists })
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
    lines.push(DIAG_MARK('把上面完整日志发给开发：按真实方法名接上反查后，「撤销开单」才能自动删除 ERP 单据。'));

    const r = {
      billNo: billNo,
      exists: p.exists || '',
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
    try {
      const hits = await queryArchive(cfg, 'b', p.keyword || '', {
        units: CUST_PROBE_UNITS, raw: true, count: 5
      });
      lines = archiveDumpLines(hits, '宽列查询（units 1..40）', p.wantBtypeid || '');
    } catch (e) {
      lines = ['宽列查询（units 1..40）失败：' + String((e && e.message) || e).split('\n')[0]
        + '（ERP 可能不接受 17 以外的 unit，下一步再看默认列集）'];
    }
    const patch = {
      log: tail(log.concat(lines)),
      progress: '正在让 ERP 按默认列集再查一次…',
      payload: Object.assign({}, p, { phase: 'unitsB' })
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
    try {
      const hits = await queryArchive(cfg, 'b', p.keyword || '', {
        units: [], raw: true, count: 5
      });
      lines = archiveDumpLines(hits, '默认列集查询（units 不指定，由 ERP 自己决定）', p.wantBtypeid || '');
    } catch (e) {
      lines = ['默认列集查询失败：' + String((e && e.message) || e).split('\n')[0]];
    }
    const patch = {
      log: tail(log.concat(lines)),
      progress: '正在抓 ERP 前端页面，找这一列的真实配置…',
      payload: Object.assign({}, p, {
        phase: 'pages', bundleSrcs: [], bundleTried: [], bundleRound: 0, pageUrls: []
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

  // —— 最后一步：汇总，告诉人怎么读这份日志 ——
  if (phase === 'summary') {
    const lines = [];
    lines.push('怎么读这份日志：在上面任意一次查询的「整行值」里，找出**值是职员编号或职员姓名**的那一列。');
    lines.push('职员表长这样：编号 01~11 与 0000000000；姓名 管理员/兰越/郑印/曹骞/商务/聂陈毅/罗红彬/凌郑/康江勇/康新欣/王秋改/张凯林。');
    lines.push('找到后把「列名=值」发给开发，补进 pickHandler 候选表，再点一次「同步经手人」即可。');
    lines.push('若两次查询都没有经手人列 ⇒ 看 JS 包里 vchbtype / 经手人 的上下文，那里有这一列真正的请求方式（units 编号或 dataField）。');
    lines.push(DIAG_MARK('把上面完整日志发给开发：按真实列名补进 pickHandler 候选表，再点一次「同步经手人」即可闭环。'));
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

  let deleted = false, lastErr = '', hitPath = '';
  const dryRun = ev.dryRun === true;
  // 🚨 dryRun 在旧实现里是致命误导：下面每个候选都会**真的调用删除接口**，
  //    只是在最后不清标记，日志却写「没有真的调用删除接口」——照它点下去就是真删生产单据。
  //    只读探测已由 type=probe 任务承担（只问方法清单，一次删除都不发），这里显式拒绝。
  if (dryRun) {
    log.push('dryRun 已废弃（它会真的调用删除接口）。探测请改用只读任务 type=probe。');
    return { success: false, errMsg: 'dryRun 已废弃，探测请改用只读任务 type=probe。', log };
  }
  const t0 = Date.now();
  // 🚩 探测阶段已经把「哪个接口被 ERP 接受」记下来了。真删时优先只调那一个，
  //   而不是每次都把 4 个候选重试一遍 —— 4 次 HTTPS 往返必然撞 3 秒上限，
  //   表现就是「点了没反应」（用户已遇到：探测能过，撤销却无响应）。
  const KNOWN_KEY = 'deleteApiPath';
  let known = '';
  try { known = String((await db.collection('config').doc(CONFIG_ID).get()).data[KNOWN_KEY] || '').trim(); } catch (e) {}

  // 候选顺序：已验证成功的 → 探测到的 → 兜底猜测（与 jobStepCancel 同口径）
  const probed = Array.isArray(cfg.deleteCandidates) ? cfg.deleteCandidates.filter(Boolean) : [];
  let candidates = probed.concat(DELETE_CANDIDATES.filter(function (p) { return probed.indexOf(p) < 0; }));
  if (known) {
    candidates = [known].concat(candidates.filter(function (p) { return p !== known; }));
    log.push('优先使用上次验证成功的接口：' + known.split('/').pop());
  }

  for (let i = 0; i < candidates.length; i++) {
    const path = candidates[i];
    // 🚩 单次调用 3 秒上限：建会话已花掉大半，必须留出余量在这里刹车。
    //   超时就返回已完成的日志，由前端显示「进度」并再次点击继续，绝不硬撞超时。
    if (i > 0 && Date.now() - t0 > 2400) {
      log.push('已到单次调用时限，本次只试了前 ' + i + ' 个候选（不会改动订单，可再点一次继续）。');
      return { success: false, partial: true, tried: i, total: candidates.length, log,
        errMsg: '时间不够，本次未试完所有候选接口。请再点一次「撤销开单」继续。' };
    }
    try {
      const r = await apiPost(path, deletePayload(vchcode, VCHTYPE_ORDER), s.cookie);
      // 与 jobStepCancel 同一条铁律：显式 Success===true 才算删除成功
      const ok = !!(r && r.Success === true);
      log.push('候选 ' + (i + 1) + '/' + candidates.length + ' ' + path.split('/').pop() +
        ' → ' + (ok ? 'ERP 已接受' : ('被拒：' + ((r.Error && r.Error.Message) || '未知') + '（HTTP ' + r.__status + '）')));
      if (ok) {
        deleted = true;
        hitPath = path;
        // 把命中的接口记下来，下次撤销就只调它一次（省掉 3 次往返）
        if (path !== known) {
          try {
            const cur = (await db.collection('config').doc(CONFIG_ID).get()).data || {};
            const next = Object.assign({}, cur); delete next._id;
            next[KNOWN_KEY] = path;
            await db.collection('config').doc(CONFIG_ID).set({ data: next });
            log.push('已记住这个删除接口，下次撤销只需一次请求。');
          } catch (e) { log.push('（记住接口失败，不影响本次结果）'); }
        }
        break;
      }
      lastErr = (r.Error && r.Error.Message) || ('HTTP ' + r.__status);
    } catch (e) {
      lastErr = ((e && e.message) || String(e)).split('\n')[0];
      log.push('候选 ' + (i + 1) + '/' + candidates.length + ' ' + path.split('/').pop() + ' → 异常：' + lastErr);
    }
  }

  if (!deleted) {
    log.push('所有候选接口都没被 ERP 接受，订单标记保持不变（不会两边不一致）。');
    return {
      success: false, log, errMsg: '未能删除 ERP 单据：所有候选接口都被拒绝。\n最后一条错误：' + lastErr +
        '\n请到管家婆里手动删除 ' + (o.erpBillNo || '') + '，再点「仅清理标记」。'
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
  // 🚨 失败必须把真实原因落库到 erpError，否则前端「ERP 提示」卡片永远是空的，
  // 管理员看不到为什么开不了单（之前各失败分支直接 throw，erpError 没写，刷新也查不到真因）。
  // 统一兜一层：任何 throw 都先写 erpStatus:'failed' + erpError，再原样抛出供调用方分支判断。
  try {
    return await actionPushOrderCore(orderId, cfg, ev, o);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    try {
      await db.collection('orders').doc(orderId).update({ data: {
        erpStatus: 'failed', erpError: msg, erpSyncedAt: db.serverDate()
      }});
    } catch (_) { /* 写失败原因本身失败不影响 throw，同步调用方仍能从 errMsg 拿到 */ }
    throw e;
  }
}

// 开单核心逻辑（与 actionPushOrder 同参，o 为已拉取的订单；失败由外层统一写 erpError）
async function actionPushOrderCore(orderId, cfg, ev, o) {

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
        const arc = (await db.collection('customers').where({ linkedOpenid: o._openid }).get()).data[0];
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

  // 单据总额 = 各行折后金额之和（ERP 界面口径：整单折扣已体现在行金额里，
  // 单据头 total 是行合计，不会再乘一次折扣，否则会重复打折）
  const total = round2(details.reduce((s, d) => s + (Number(d.discounttotal || d.total) || 0), 0));
  const guid = newGuid();

  // 订单备注 → ERP 销售订单「摘要」与「附加说明」双字段（需求①）
  //   摘要(summary)：备注优先，无备注时回落「小程序订单+单号」来源上下文；
  //   附加说明(comment)：保留「小程序订单+单号」来源，再追加备注。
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
  const saved = await apiPost('hHGrasp/areas/scheme/bill/passVchBill/SaveBillData', bill, s.cookie);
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
      erpTotal: total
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
  const { OPENID } = cloud.getWXContext();
  const ev = event || {};
  const internal = ev.__internal === true; // createOrder 云函数调用时放行
  if (!OPENID && !internal) return { success: false, errMsg: '未获取到 openid' };
  if (!internal) {
    const isAdmin = await resolveIsAdmin(OPENID);
    if (!isAdmin) return { success: false, errMsg: '无权限（仅管理员）' };
  }

  try {
    const cfg = await getConfig();
    switch (ev.action) {
      case 'getConfig': {
        return { success: true, config: {
          company: cfg.company || '', user: cfg.user || '', dbName: cfg.dbName || '',
          ktypeid: cfg.ktypeid || '00001', etypeid: cfg.etypeid || '', etypeName: cfg.etypeName || '',
          billPrefix: cfg.billPrefix || '', autoPush: !!cfg.autoPush,
          hasPassword: !!cfg.password, enabled: !!cfg.enabled
        } };
      }
      case 'saveConfig': {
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
        SESSION = { cookie: '', base: '', at: 0 }; // 改配置后强制重登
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
        if (LOGIN_LOCK.until > Date.now()) {
          const wait = Math.ceil((LOGIN_LOCK.until - Date.now()) / 1000);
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
      case 'stockAll': {
        // 【快路径】只读数据库里的库存快照，毫秒级返回。
        //
        //🚨 为什么必须分成「读快照」和「刷快照」两步：
        //    wx.cloud.callFunction 对同步调用有约 3 秒的客户端限制（比config.json 的
        //    timeout 更早生效），而拉 ERP 全量档案要 3~8 次 HTTPS 往返，实测十几秒。
        //    把它挂在首屏链路上必然 -504003 超时（用户已遇到）。
        //    所以：刷新动作独立成stockRefresh（可慢慢跑），列表只读快照（秒开）。
        const snapshot = await readStockSnapshot();
        // 已映射型号集合（model 口径）：erpGoods 里有 erpCode/ptypeid 才算「映射成功、能拉库存」。
        // 与 erpSync 的 mapped 口径一致：缺这俩字段的映射记录不算数。
        // 前端据此把「未映射」标成红色，和「已映射但还没刷到数字」区分开（需求4）。
        // 同时构造「ERP 编号(pusercode) → 我们的 model」反查表，供下方按 model 补键。
        let mapped = {};
        const erpCodeToModel = {};
        try {
          const goods = await fetchAll(db.collection('erpGoods'), {});
          (goods || []).forEach(function (g) {
            const m = (g.model || '').trim();
            const code = (g.erpCode || g.ptypeid || '').toString().trim();
            const ck = normModelKey(code);
            if (m && ck) erpCodeToModel[ck] = m;
            if (m && (g.erpCode || g.ptypeid)) mapped[normModelKey(m)] = true;
          });
        } catch (e) {}
        // 动态补 model 键：旧快照只有 pusercode 键，前端列表按库的 model 取库存会落空，
        // 表现为「已映射产品首页库存错/0/不显示」。这里读快照后用最新 erpGoods 反查把每条
        // 按 model 再建一个键（不覆盖已有键），前端无需重拉快照即可正确命中——
        // 这是「已映射产品首页库存错」的根治，因为首页只读快照、从不主动重拉。
        const src = snapshot.map || {};
        const outMap = {};
        Object.keys(src).forEach(function (k) {
          outMap[k] = src[k];
          if (erpCodeToModel[k]) {
            const mk = normModelKey(erpCodeToModel[k]);
            if (!outMap[mk]) outMap[mk] = src[k];
          }
        });
        return {
          success: true, fromCache: true,
          map: outMap, mapped: mapped, updatedAt: snapshot.updatedAt || 0,
          stale: !snapshot.updatedAt || (Date.now() - snapshot.updatedAt) > STOCK_TTL,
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
        if (job.type === 'custQuery') return await jobStepCustQuery(id, job, cfg);
        if (job.type === 'goodsSync') return await jobStepGoodsSync(id, job, cfg);
        if (job.type === 'custSync') return await jobStepCustSync(id, job, cfg);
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
        if (LOGIN_LOCK.until > Date.now()) {
          const wait = Math.ceil((LOGIN_LOCK.until - Date.now()) / 1000);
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
        if (LOGIN_LOCK.until > Date.now()) {
          const wait = Math.ceil((LOGIN_LOCK.until - Date.now()) / 1000);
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
      case 'verifyGoods': {
        // 需求2：手动保存商品映射前，先到 ERP 验证「型号」是否真有对应商品。
        // 编号 / ptypeid 任一填写则需匹配；两项都填须都匹配（与客户同一条铁律）。
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: 'ERP 账号未配置完整，无法验证映射' };
        }
        if (LOGIN_LOCK.until > Date.now()) {
          const wait = Math.ceil((LOGIN_LOCK.until - Date.now()) / 1000);
          return { success: false, locked: true, errMsg: '账号锁定中，暂不能验证（剩余 ' + Math.floor(wait / 60) + ' 分 ' + (wait % 60) + ' 秒）' };
        }
        const model = (ev.model || '').trim();
        const code = (ev.code || '').trim();
        const ptypeid = (ev.ptypeid || '').trim();
        if (!model) return { success: false, errMsg: '缺少商品型号（映射主键）' };
        try {
          const hits = await queryArchive(cfg, 'p', model);
          const want = normModelKey(model);
          const hit = hits.find(function (h) {
            return normModelKey(h.code) === want || normModelKey(h.name) === want;
          });
          if (!hit || !hit.ptypeid) {
            return { success: false, reason: 'ERP 中找不到与型号「' + model + '」完全一致的商品' };
          }
          if (code && hit.code && normModelKey(code) !== normModelKey(hit.code)) {
            return { success: false, reason: '填写的 ERP 商品编号「' + code + '」与 ERP 中该型号实际编号「' + (hit.code || '') + '」不一致' };
          }
          if (ptypeid && hit.ptypeid && ptypeid !== hit.ptypeid) {
            return { success: false, reason: '填写的商品ID「' + ptypeid + '」与 ERP 中该型号实际ID「' + (hit.ptypeid || '') + '」不一致' };
          }
          return { success: true, matched: { ptypeid: hit.ptypeid, erpCode: hit.code || '', name: hit.name || '', unit: hit.unit || '', stock: Number(hit.stock) || 0 } };
        } catch (e) {
          return { success: false, errMsg: netErr(e, '验证商品映射') };
        }
      }
      case 'syncGoods': {
        // 批量把未映射型号换成真实 ptypeid
        let products = [];
        try { products = await fetchAll(db.collection('products'), { model: true }); } catch (e) {}
        const models = [];
        products.forEach((p) => { const m = (p.model || '').trim(); if (m && models.indexOf(m) < 0) models.push(m); });
        try { await db.createCollection('erpGoods'); } catch (e) {}
        let done = 0, failed = 0;
        const fails = [];
        for (const m of models.slice(0, (ev.limit || 60))) {
          try {
            const hits = await queryArchive(cfg, 'p', m);
            // 与 pushOrder 同一条铁律：模糊搜索结果必须**精确匹配**才允许写映射，
            // 否则型号错一点就把映射固化到别的商品上，以后每次开单都开错货。
            const want = normModelKey(m);
            const exact = hits.find(function (h) {
              return normModelKey(h.code) === want || normModelKey(h.name) === want;
            });
            if (!exact) { failed++; fails.push(m); continue; }
            const exist = await db.collection('erpGoods').where({ model: m }).get();
            const patch = { ptypeid: exact.ptypeid, erpCode: exact.code || m, updatedAt: db.serverDate() };
            if (exist.data && exist.data.length) await db.collection('erpGoods').doc(exist.data[0]._id).update({ data: patch });
            else await db.collection('erpGoods').add({ data: Object.assign({ model: m }, patch) });
            done++;
          } catch (e) { failed++; fails.push(m); }
        }
        return { success: true, done, failed, fails: fails.slice(0, 10), total: models.length };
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
        if (!cfg.enabled) return { success: false, errMsg: 'ERP 直连未启用' };
        // 下单流程自动触发时必须显式开启「下单自动开单」；管理员手动点则不看这个开关
        if (internal && !cfg.autoPush) return { success: false, errMsg: '未开启自动开单' };
        if (!cfg.company || !cfg.user || !cfg.password || !cfg.dbName) {
          return { success: false, errMsg: 'ERP 账号未配置完整' };
        }
        const r = await actionPushOrder(ev.orderId, cfg, ev);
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
