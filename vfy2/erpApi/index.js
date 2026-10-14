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

async function apiPost(path, payload, cookie) {
  const base = SESSION.base;
  const url = base + '/yunerp362557/api/services/' + path;
  const r = await request(url, {
    body: JSON.stringify(payload),
    headers: { Cookie: cookie, 'X-Requested-With': 'XMLHttpRequest', Referer: base + '/yunerp362557/' }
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
  const sel = JSON.stringify({
    assistant7: '', assistant8: '',
    param: isGoods ? { vchtype: 8, sltypeid: '', ptypeid: '', kwtypeid: '', searchType: 0 } : {},
    modeName: modeName,
    units: isGoods ? [4, 1, 12, 13, 14, 15, 9, 17, 2, 8] : [4, 1, 2, 12, 13, 17],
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
  } : {
    btypeid: i.btypeid || '', code: i.busercode || '', name: i.bfullname || ''
  });
  // 🚨 itemCount = ERP 里的**档案总数**（与本次 count 无关），是分页「取完了没」的唯一可靠依据。
  //   实测两个坑：
  //     ① ERP 商品档案 1867 条，而代码原来按「最多 20 页 × 50」截到 1000 条 → 第 1001 条之后
  //        的商品永远抓不到库存，表现就是「很多型号没数字、只覆盖一部分」；
  //     ② **越界页返回 Success=true + 0 条**，只看「本页是否满 50」会把「还没取完」误判成「取完了」。
  //   挂成数组属性不改变数组语义（.map/.length/JSON.stringify 都照旧），
  //   只给内部调用方（jobStepStock）读，前端拿到的 list 仍是纯数组。
  try { out.itemCount = Number(j.Result && j.Result.itemCount) || 0; } catch (e) { out.itemCount = 0; }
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

// 明细行模板：字段取自真实保存报文（缺一个都可能被服务端判为非法）
function detailRow(o) {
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
    bomtype: '0', bomvchcode: '0', customer: '',
    // 真实抓包里单据行还有这 3 个字段，缺了后端可能报 500
    pjobmancode: '0', sdate: today(), stablename: 'Sn_DLYORDER'
  }, o || {});
  // 经手人：只有调用方明确给了才带上。空字符串会被服务端当成"清空经手人"，
  // 而经手人本就该沿用客户档案（建档时已固定），所以宁可不传这个字段。
  const et = (o && o.etypeid != null) ? String(o.etypeid).trim() : '';
  if (et) row.etypeid = et;
  return row;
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
      ? { erpName: hit.erpName || '', erpCode: hit.erpCode || '', erpBtypeid: hit.btypeid || '', updatedAt: db.serverDate() }
      : { erpName: '', erpCode: '', erpBtypeid: '', updatedAt: db.serverDate() };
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
    btypeid: hit.btypeid || ''
  };
  let profiles = 0;

  // ① 先按档案 id 精确写入（导入客户的唯一可靠路径）
  if (cid) {
    try {
      const st = await db.collection('customers').doc(cid).update({
        data: {
          erpName: patch.erpName, erpCode: patch.erpCode, erpBtypeid: patch.btypeid,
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

// 从服务清单响应里抽出「像删除方法」的标识。
// 清单可能是 JSON（递归取字符串），也可能是 JS 源码（正则扫标识符），两条路都走。
function extractDeleteMethods(body) {
  const text = String(body || '');
  const pool = [];
  const j = parseJson(text);
  if (j) collectStrings(j, pool, 0);
  const ids = text.match(/[A-Za-z][A-Za-z0-9_]*(\/[A-Za-z][A-Za-z0-9_]*)*/g) || [];
  ids.forEach(function (t) { pool.push(t); });

  const hits = [];
  pool.forEach(function (raw) {
    const s = String(raw).trim();
    // 太长/含空格的多半是 URL 或句子，不是方法名
    if (!s || s.length > 90 || /\s/.test(s)) return;
    if (!DEL_WORD.test(s)) return;
    if (hits.indexOf(s) < 0) hits.push(s);
  });
  return hits.slice(0, 40);
}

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
    }
  });
  return { status: r.status, body: String(r.body || '') };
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
// 机制：复用已验证的 GetPagerData 分页器（与库存/档案查询同款），逐个试销售订单列表的常见 modeName，
//   命中即用。全部只读，失败回退到上层「引导人工删除」的诚实分支。
//   同步撤销路径有 3 秒客户端上限，整体反查最多给 1500ms，超时即视为查不到（退回人工删除，安全）。
async function queryVchcodeByBillNo(billNo, cookie, cfg) {
  const num = String(billNo || '').trim();
  if (!num || !cookie) return '';
  const modeCandidates = ['vchsaleorder', 'vchgridsaleorder', 'vchordersale', 'saleorder', 'vchgridsale'];
  let guid;
  try { guid = await newPageGuid(cookie); } catch (e) { return ''; }
  const run = async function () {
    for (let mi = 0; mi < modeCandidates.length; mi++) {
      try {
        const modeName = modeCandidates[mi];
        const body = {
          pageId: { controllerName: 'tc', actionName: 'tcBasePage', pageRandomGuid: guid, pagerDataSource: 'GridDataSource' },
          gridDataSource: 'GridDataSource',
          first: 0, count: 50,
          pagerQuery: {
            queryAction: 'QueryParams',
            queryParams: {
              filter: num, basetype: '', selectormode: '', parid: '00000', replace: 0, nmode: '0',
              operatorid: '00001', modename: modeName, displaystop: 0, szbtypeid: '', btypeid: '', menid: '',
              mentype: '0', havqty: false, baseunit: '', usedtype: 0, ptypetype: 0, ptypeitem: 0, costmode: -1,
              ktypevalue: (cfg && cfg.ktypeid) || '00001', isweight: '0', pcustom2: 1,
              Qtype: 'List', treeorlist: 'List',
              taskVchcode: 0, craftCode: '', HHMultiSelect: true, CanSeleParNode: false,
              szwtypeid: '', sltypeid: '', vchtype: Number(VCHTYPE_ORDER), typename: '销售订单',
              findtype: '', notzerov: false, notzeroc: false, isrepalce: false, hashinsert: true,
              ftreelistmode: 0, baseparid: '00000', searchstring: num,
              issearch: true, isfirst: false, remember: true,
              __BaseInfoColumns: ['vchcode'], ctrl: 'Grid'
            },
            queryFilter: { items: [], append: false },
            queryOrder: { orders: [] },
            querySummary: { dataSumList: [] }
          },
          expandParams: { expressColumns: [] },
          gridId: 'tc$tcBasePage$' + Date.now()
        };
        const j = await apiPost('vanGo/application/page/pageCommon/GetPagerData', body, cookie);
        const items = (j && j.Result && j.Result.itemList) || [];
        for (let k = 0; k < items.length; k++) {
          const it = items[k] || {};
          const rowNo = String(it.billnumber || it.number || it.billno || it.billNumber || '').trim();
          if (rowNo && rowNo === num) {
            const vc = String(it.vchcode || it.Vchcode || it.VchCode || '').trim();
            if (/^\d+$/.test(vc)) return vc; // 只接受纯数字 vchcode
          }
        }
      } catch (e) { /* 试下一个 modeName */ }
    }
    return '';
  };
  try {
    return await Promise.race([run(), new Promise(function (_, rej) { setTimeout(function () { rej(new Error('timeout')); }, 1500); })]);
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
    const hits = await queryArchive(cfg, 'b', t.company);
    const want = normCustKey(t.company);
    // 🚨 全字段命中红线（用户明确要求）：客户映射**严禁模糊搜索**，只认「归一化后完全一致」。
    //    不做「搜到 1 条就自动绑定」之类的兜底 —— ERP 查询本身就是模糊的，近似命中就可能绑错人，
    //    而映射一旦写错，之后该客户的每张单都会开到别人头上。绑不上就留给管理员逐条确认。
    const exact = hits.find(function (h) {
      return normCustKey(h.name) === want || normCustKey(h.code) === want;
    });
    if (!exact || !exact.btypeid) {
      acc.failed++; acc.fails.push(t.company);
      line = t.company + '：ERP 无全字段一致的客户（保持未映射，请手动绑定）';
    } else {
      // t.cid：客户档案 _id（导入/手动客户没有 openid，靠它精确更新档案）
      const w = await writeCustomerMap(t.openid, t.company, {
        erpName: exact.name || t.company, erpCode: exact.code || '', btypeid: exact.btypeid || ''
      }, t.cid);
      acc.profiles += w.profiles || 0;
      acc.done++;
      if (acc.okNames.length < 10) acc.okNames.push(t.company);
      line = t.company + '：已匹配';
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

// 商品批量映射的目标名单：所有「还没映射」的型号（已有 ptypeid/erpCode 的一律不动，
// 避免覆盖管理员手工配好的映射）。
async function goodsSyncTargets(limit) {
  let products = [];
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
  }
  if (!vchcode) {
    // 没有 vchcode 就无法程序化删除 —— 如实说明，并**不清标记**，
    // 否则会出现「小程序显示待开单、ERP 里单据还在」的两边不一致。
    const msg = '这张单没有记录 ERP 内部单号（vchcode），也无法按单号反查到，无法程序化删除。\n' +
      '请到管家婆手工删掉单据后，回到这里点「仅清标记」。';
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
  }
  if (!vchcode) {
    log.push('订单上没有记录 ERP 内部单据ID（vchcode），也无法按单号反查到，无法定位待删单据。');
    log.push('请到管家婆里手动删除 ' + o.erpBillNo + '，然后点「仅清理标记」。');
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
  if (o.erpBillNo) return { success: true, skipped: true, billNo: o.erpBillNo, errMsg: '该订单已开过 ERP 单据' };

  // ⚠️ 经手人（etypeid）刻意不写死。
  // 在管家婆里，经手人是**客户档案上的属性**：客户建档时就定好了，之后任何��开单，
  // ERP 都会自动把该客户的经手人带出来，这正是老板要的"经手人固定、方便业务结算"。
  //
  // 所以这里必须"不传"而不是"传一个值"：
  //   · 传空字符串 → 服务端可能当成"显式清空"，把客户档案上的经手人抹掉；
  //   · 传一个写死的编号 → 覆盖掉客户自己的经手人，所有客户都变成同一个人，反而错了。
  // 因此只有管理员显式配置时才带上，没配就完全不出现这个字段。
  const etypeid = String(cfg.etypeid || '').trim();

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

    // 明细行的经手人同理：没配就不传，让它跟着单据头/客户档案走
    const rowExtra = etypeid ? { etypeid: etypeid } : {};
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

  // 🚨 撤销后再开单：复用原 orderNo 会让 ERP 单号撞上那张「以为删了、实际还在」的旧单
  //   （管家婆删除是尽力删，删不掉也不报错；IsExistVchNumber 查重接口偶发失准），
  //   进而 SaveBillData 报「ERP 保存失败：…单号已存在」。
  //   命中撤销历史时，给 ERP 单号追加重开序号（-R1 / -R2 …），保证永远不重复、开单必成功；
  //   erpReopenSeq 跨多次撤销累加（clearErpMark 不清它），所以同一订单每次重开序号都更大、互不相同。
  //   新单号在 erpCancelHistory（旧号留档）+ erpBillNo（新号）两处可追溯，对账无歧义。
  const baseNumber = (cfg.billPrefix || '') + (o.orderNo || '');
  const cancels = (o.erpCancelHistory && o.erpCancelHistory.length) || 0;
  const reopenSeq = cancels > 0 ? (Number(o.erpReopenSeq) || 0) + 1 : 0;
  const billNumber = reopenSeq > 0 ? (baseNumber + '-R' + reopenSeq) : baseNumber;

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
    ktypeid: cfg.ktypeid || '00001', ktypeid2: '',
    atypeid: '', ifcheck: '', checke: '', period: '0', accounte: '',
    inputno: '00001', postno: '', draft: '0', redword: 'T', attach: '0',
    billtype: '', gatheringdate: today(), projectid: '00001',
    prtypeid: '',
    // 整单折扣：比率口径（0.95 = 95折）。对应管家婆销售订单的「整单折扣」defdiscount。
    // 取值来自 orderBill.js：billData["defdiscount"] = formatData.formatDiscount(VchModel.DefDiscount)
    vipcardid: '0', vipdiscount: '0', defdiscount: String(billDiscount), defaulttax: '0',
    total: String(total), invocetag: '0', lsfull: '0', fromordercode: '0',
    feebtypeid: '', savecardid: '0', isretail: '0', fctypeid: '', fcrate: '1',
    isfcauto: '0', olddata: null, wtypeid: '', wgtypeid: '', apportiontype: '-1',
    vsfdata: {}, pmtypeid: '', yearperiod: '1', macaddress: '',
    // 收货地址：跟订单上的 shipTo 快照走（用户下单时确认过的那个）。
    // 省市区不拆（地址是一整行文本），分别留空、整行写 address，与抓包结构字段保持一致。
    province: '', city: '', region: '',
    address: String((o.shipTo && o.shipTo.address) || '').slice(0, 200),
    // btypeholder 是"客户侧经手人"，同样属于客户档案的属性，留空由 ERP 自动带出，不要覆盖
    btypeholder: '', btypetel: '',
    qualitytesting: '0',
    details: details,
    accountdetails: [],
    billopenstate: '1',
    billsavestate: '3'
  };

  // 经手人：只在管理员显式配置了编号时才写进单据。
  // 没配就"整个字段不出现"，让ERP 沿用客户档案上建档时定下的经手人——
  // 这才是"任何人开单、经手人都是客户自己的那个固定人"。
  // 传空字符串不行（会被当成显式清空），写死一个编号也不行（会覆盖客户档案）。
  if (etypeid) bill.etypeid = etypeid;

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
      // 🚩 同号单据真实存在 = 「仅清标记」多半清错了（ERP 里的单没删）。
      //   此时「撤销开单」按钮因 erpStatus!=='synced' 被藏起来——人明知单在 ERP 却无从下手，死锁。
      //   IsExistVchNumber 返回存在就是单据存在的硬证据，顺势恢复标记，让撤销按钮回来。
      //   注：该接口不返回 vchcode，erpVchcode 恢复不了；撤销时会走「缺单据ID → 引导手工删」的诚实分支。
      const at = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
      let restored = false;
      let recoveredVch = '';
      // 恢复标记时一并反查 vchcode（只读、单号交叉校验），否则恢复后还是缺主键、撤销又卡死。
      try { recoveredVch = await queryVchcodeByBillNo(bill.number, s.cookie, cfg); } catch (e) { recoveredVch = ''; }
      try {
        const st = await db.collection('orders').doc(orderId).update({ data: {
          erpStatus: 'synced',
          erpBillNo: bill.number,
          erpVchcode: recoveredVch ? String(recoveredVch) : '',
          erpError: '检测到 ERP 已存在同号单据「' + bill.number + '」，已自动恢复开单标记（' + at + '）。若该单据与本订单无关，请人工核对。',
          erpSyncedAt: db.serverDate()
        }});
        restored = !!(st && st.stats && st.stats.updated);
      } catch (e) { restored = false; } // 恢复失败不阻断拦截本身，restored 如实带回
      return {
        success: false, dupBill: true, billNo: bill.number, restored: restored,
        errMsg: 'ERP 里已存在同号单据「' + bill.number + '」（之前开过单、后来只清了小程序标记）。\n' +
          (restored
            ? '已自动恢复「已开单」标记——「撤销开单」按钮已恢复，点它即可删除 ERP 里这张单。'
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
    throw new Error('ERP 校验未通过：' + (msg || detailMsg || '未知原因') +
      '\n（HTTP ' + (chk ? chk.__status : '?') + '，单号 ' + (bill.number || '-') + '）');
  }
  const saved = await apiPost('hHGrasp/areas/scheme/bill/passVchBill/SaveBillData', bill, s.cookie);
  // 🚨 必须显式 Success===true：ERP 网关返回无 Success 字段的异常 JSON 时，
  //   旧写法（Success === false 才算失败）会把「未知」当成功 → 订单被标记 synced 但单据根本没存进去。
  if (!saved || saved.Success !== true) {
    throw new Error('ERP 保存失败：' + ((saved && saved.Error && saved.Error.Message) || 'ERP 未确认保存成功（HTTP ' + (saved ? saved.__status : '?') + '）'));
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
      erpHandlerName: (cfg.etypeName || '').trim(),
      // 开单时的整单折扣落库，保证「ERP 单据」与「小程序订单」折扣口径一致可查
      billDiscount: billDiscount,
      erpTotal: total,
      // 重开序号：跨多次「撤销→再开单」累加，配合 erpCancelHistory 让每次重开单号互不重复
      erpReopenSeq: reopenSeq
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
        if (job.type === 'custQuery') return await jobStepCustQuery(id, job, cfg);
        if (job.type === 'goodsSync') return await jobStepGoodsSync(id, job, cfg);
        if (job.type === 'custSync') return await jobStepCustSync(id, job, cfg);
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
          let nameHit = null, codeHit = null;
          if (name) {
            const hits = await queryArchive(cfg, 'b', name);
            nameHit = hits.find(function (h) { return normCustKey(h.name) === normCustKey(name) || normCustKey(h.code) === normCustKey(name); });
          }
          if (code) {
            const hits = await queryArchive(cfg, 'b', code);
            codeHit = hits.find(function (h) { return normCustKey(h.code) === normCustKey(code) || normCustKey(h.name) === normCustKey(code); });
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
            return { success: true, matched: { erpName: nameHit.name || name, erpCode: nameHit.code || code, btypeid: nameHit.btypeid } };
          }
          const hit = name ? nameHit : codeHit;
          if (!hit || !hit.btypeid) {
            const kw = name || code;
            return { success: false, reason: 'ERP 中找不到与「' + kw + '」匹配的客户，请核对名称/编号' };
          }
          return { success: true, matched: { erpName: hit.name || name, erpCode: hit.code || code, btypeid: hit.btypeid } };
        } catch (e) {
          return { success: false, errMsg: netErr(e, '验证客户映射') };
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
              btypeid: exact.btypeid || ''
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
