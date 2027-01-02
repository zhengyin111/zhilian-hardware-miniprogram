// cloudfunctions/aiConfig/index.js
// AI 配单 · 配置与知识库服务（v1.6.0）
//
// 作用：
//   · 模型配置：平台模型（config/aiModel，超管配置，可「开放给所有人用」）、公司模型（aiCompanyKeys 按 companyId）、
//     个人模型（aiUserKeys 按 openid）—— **apiKey 只写不读**（返回只给 hasKey）
//   · 知识库：全局库（scope:'global'，仅超管维护）、公司库（scope:'company' + companyId，仅本公司可查）
//   · 查询本公司的模型/知识库时，必须用调用者本人 openid 反查所属公司（customers），
//     **不接受前端传 companyId** —— 越权从源头堵死
//   · 用量：每人每天平台模型的调用次数（config/aiQuota: { day, used: {openid: n} }）
//
// 所有读写走云函数（客户端不直连数据库）；apiKey 加密（见 _crypto.js）
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const crypto = require('./_crypto');
const _embed = require('./_embed');
const RULES = require('./_rules');   // v1.6.135：配单规则库 / 记忆库
const RELS = require('./_relations');  // v1.6.158：产品关联 / 必配关系
const GROWTH = require('./_growth');   // v1.8.48：成长闭环纯函数（归因/冲突/记忆/评测）
const WB_PACK = require('./workbuddy_pack'); // v1.8.130：WorkBuddy 知识与技能干净基线移交包
const DPRICE = require('./_dynamicPrice').createDynamicPrice(db, cloud.downloadFile); // v1.8.132：动态价库 + 当日铜/铅价
const DYNP = require('./_dynProducts'); // v1.8.135：动态价库 → 商品库（网线/电池）同步与每日更新
const https = require('https');
function day0() { return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10); }

// ── v1.6.146：平台模型「按身份开放」───────────────────────────
//   旧字段 openToAll（所有人 / 关闭）升级为 openRoles（可多选：访客 / 工程商 / 经销商）。
//   兼容老数据：openRoles 缺失时按 openToAll 反推（true → 三种身份；false → 空）。
//   超管始终可用平台模型（不受身份限制）。
const PLATFORM_ROLES = ['visitor', 'wholesaler', 'dealer'];
function normalizeOpenRoles(m) {
  if (!m) return [];
  if (Array.isArray(m.openRoles)) {
    return PLATFORM_ROLES.filter(function (r) { return m.openRoles.indexOf(r) >= 0; });
  }
  return m.openToAll ? PLATFORM_ROLES.slice() : [];
}
// 当前用户的身份（与 aiChat.loadUserProfile 同口径：admin > dealer > wholesaler > visitor）
async function userRoleOf(openid) {
  let role = 'visitor';
  try {
    const r = await db.collection('users').where({ _openid: openid }).limit(5).get();
    (r.data || []).forEach(function (u) {
      if (!u) return;
      if (u.role === 'admin') role = 'admin';
      else if (u.role === 'dealer' && role !== 'admin') role = 'dealer';
      else if (u.role === 'wholesaler' && role === 'visitor') role = 'wholesaler';
    });
  } catch (e) { /* 查不到按 visitor */ }
  return role;
}
// 平台模型是否对当前用户开放（super 超管始终可用）
function isPlatformOpenFor(m, userRole, isSuper) {
  if (!m || !m.enabled) return false;
  if (isSuper) return true;
  const roles = normalizeOpenRoles(m);
  if (!roles.length) return false;
  // role=admin（平台管理员）按 经销商 身份算「已授权」，与价目档同口径；
  // 访客没有价目授权 → 按 visitor 判断
  const r = userRole === 'admin' ? 'dealer' : (userRole || 'visitor');
  return roles.indexOf(r) >= 0;
}

// ── 模型连通性测试（v1.6.3）─────────────────────────────────
// 与 aiChat 的 callChatModel 同一口径（OpenAI 兼容 /chat/completions）。
// 注意：这里只发一条极小的 hello 消息（max_tokens 16、temperature 0），不消耗额度；
// apiKey 只在云函数内解密使用，绝不出现在返回值/日志里。
const PROBE_PROVIDERS = {
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
  qwen: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen4-max' },
  doubao: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2-2-turbo-261215' },
  custom: { baseUrl: '', model: '' }
};

// v1.6.54：千问 Key 与接口地址自动匹配 —— sk-sp-（Token Plan 订阅）配专属地址；普通 sk-（按量付费）配 dashscope。
// 用户即便在界面上存了不配套的地址，这里也按 Key 类型纠正，避免 401（Invalid API-key provided）。
const QWEN_TOKENPLAN_BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
const QWEN_PAYG_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
function probeBaseUrl(cfg) {
  let base = cfg.baseUrl ? String(cfg.baseUrl).replace(/\/+$/, '') : '';
  const key = String(cfg.apiKey || '');
  if (cfg.provider === 'qwen') {
    const isPlan = key.indexOf('sk-sp-') === 0;
    if (isPlan && (!base || base === QWEN_PAYG_BASE)) base = QWEN_TOKENPLAN_BASE;
    else if (!isPlan && key.indexOf('sk-') === 0 && base === QWEN_TOKENPLAN_BASE) base = QWEN_PAYG_BASE;
  }
  if (!base) base = (PROBE_PROVIDERS[cfg.provider] || PROBE_PROVIDERS.deepseek).baseUrl;
  return base;
}

function probeHttps(urlStr, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    let u;
    try { u = new URL(urlStr); } catch (e) { reject(new Error('接口地址不合法（baseUrl）')); return; }
    const mod = u.protocol === 'http:' ? require('http') : https;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      method: opts.method || 'POST',
      headers: opts.headers || {}
    }, function (res) {
      const chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () { resolve({ statusCode: res.statusCode || 0, body: Buffer.concat(chunks) }); });
    });
    req.setTimeout(opts.timeout || 12000, function () { req.destroy(new Error('连接超时（12s 无响应）')); });
    req.on('error', function (e) {
      const code = e && e.code;
      if (code === 'ENOTFOUND') reject(new Error('域名无法解析，请检查供应商 / baseUrl'));
      else if (code === 'ECONNREFUSED') reject(new Error('接口拒绝连接，请检查 baseUrl'));
      else reject(new Error('网络异常：' + ((e && e.message) || String(e))));
    });
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

// 用一份配置试发一条最小请求；成功返回 { ok:true, model, reply }，失败抛带可读原因的 Error
async function probeModel(cfg) {
  const provider = cfg.provider || 'deepseek';
  const providerCfg = PROBE_PROVIDERS[provider] || PROBE_PROVIDERS.deepseek;
  const model = cfg.model || providerCfg.model;
  if (!model) throw new Error('未填写模型名');
  if (!cfg.apiKey) throw new Error('未配置 API Key');
  const base = probeBaseUrl({ provider: provider, baseUrl: cfg.baseUrl || '', apiKey: cfg.apiKey || '' });
  if (!base) throw new Error('自定义供应商需要填写 baseUrl');
  let res;
  try {
    res = await probeHttps(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey },
      body: JSON.stringify({
        model: model,
        messages: [{ role: 'user', content: '你好，只回复：OK' }],
        max_tokens: 16, temperature: 0, stream: false
      }),
      timeout: 12000
    });
  } catch (e) {
    throw new Error((e && e.message) || '请求失败');
  }
  let j = null;
  try { j = JSON.parse(res.body.toString('utf8')); } catch (e) {}
  if (res.statusCode < 200 || res.statusCode >= 300) {
    const raw = (j && j.error && (j.error.message || j.error.code)) || ('HTTP ' + res.statusCode);
    const msg = String(raw).slice(0, 160);
    if (res.statusCode === 401 || res.statusCode === 403) {
      // v1.6.54：千问鉴权失败时，按 Key 前缀给出套餐/地址配套提示
      let hint = '';
      if (provider === 'qwen') {
        hint = String(cfg.apiKey || '').indexOf('sk-sp-') === 0
          ? '；你的 Key 是 Token Plan 套餐（sk-sp-），接口地址请用 Token Plan 专属地址'
          : '；你的 Key 若来自 Token Plan 套餐，请确认 Key 为 sk-sp- 开头并选择 Token Plan 地址';
      }
      throw new Error('API Key 无效或已失效（' + msg + '）' + hint);
    }
    if (res.statusCode === 404) throw new Error('模型名或接口地址不对（' + msg + '）');
    if (res.statusCode === 429) throw new Error('请求被限流（' + msg + '）');
    throw new Error('接口返回错误：' + msg);
  }
  if (!j || !j.choices || !j.choices[0]) throw new Error('模型返回为空，请检查模型名');
  const m = j.choices[0].message || {};
  const reply = String(m.content || '').trim().slice(0, 60);
  return { model: model, reply: reply };
}

// ── v1.6.30：模型余额查询 ─────────────────────────────────────
// 各供应商余额接口（只读，不消耗 token）：
//   · DeepSeek：GET {base}/user/balance  → { balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] }
//   · 通义千问：无公开余额接口（DashScope 不返回额度）→ 返回 unsupported
//   · 豆包：无公开余额接口 → 返回 unsupported
//   · 自定义（OpenAI 兼容）：部分中转站有 /dashboard/billing/subscription + /v1/dashboard/billing/credit_grants，
//     先试 credit_grants（{ total_granted, total_used, total_available }），不行返回 unsupported。
// 统一返回 { success:true, ok:true|false, balance:{ currency, total, text } | null, errMsg? }
async function queryBalance(cfg) {
  const provider = String(cfg.provider || 'deepseek');
  const base = probeBaseUrl({ provider: provider, baseUrl: cfg.baseUrl || '', apiKey: cfg.apiKey || '' });
  const apiKey = cfg.apiKey || '';
  if (!apiKey) return { success: true, ok: false, balance: null, errMsg: '未配置 API Key' };
  const tryGet = async function (url) {
    const res = await probeHttps(url, { method: 'GET', headers: { 'Authorization': 'Bearer ' + apiKey }, timeout: 8000 });
    let j = null;
    try { j = JSON.parse(res.body.toString('utf8')); } catch (e) {}
    return { status: res.statusCode || 0, j: j };
  };
  try {
    if (provider === 'deepseek') {
      const r = await tryGet(base + '/user/balance');
      if (r.status < 200 || r.status >= 300) {
        const msg = (r.j && r.j.error && (r.j.error.message || r.j.error.code)) || ('HTTP ' + r.status);
        return { success: true, ok: false, balance: null, errMsg: String(msg).slice(0, 120) };
      }
      const infos = (r.j && Array.isArray(r.j.balance_infos)) ? r.j.balance_infos : [];
      const cny = infos.find(function (x) { return x && x.currency === 'CNY'; }) || infos[0] || null;
      if (!cny) return { success: true, ok: false, balance: null, errMsg: '接口未返回余额' };
      const total = Number(cny.total_balance);
      const cur = cny.currency === 'CNY' ? '¥' : (cny.currency === 'USD' ? '$' : (cny.currency || '') + ' ');
      const text = cur + (isFinite(total) ? total.toFixed(2) : String(cny.total_balance || '0'))
        + (cny.granted_balance !== undefined ? '（赠送 ' + cur + Number(cny.granted_balance).toFixed(2) + ' / 充值 ' + cur + Number(cny.topped_up_balance || 0).toFixed(2) + '）' : '');
      return { success: true, ok: true, balance: { currency: cny.currency || 'CNY', total: isFinite(total) ? total : null, text: text } };
    }
    if (provider === 'qwen' || provider === 'doubao' || provider === 'custom') {
      // OpenAI 兼容中转站：先试 credit_grants，再试 subscription
      let r = await tryGet(base + '/dashboard/billing/credit_grants');
      if (r.status >= 200 && r.status < 300 && r.j && r.j.total_available !== undefined) {
        const avail = Number(r.j.total_available);
        return { success: true, ok: true, balance: { currency: 'USD', total: isFinite(avail) ? avail : null, text: '$' + (isFinite(avail) ? avail.toFixed(2) : String(r.j.total_available)) + '（已用 $' + Number(r.j.total_used || 0).toFixed(2) + '）' } };
      }
      r = await tryGet(base + '/dashboard/billing/subscription');
      if (r.status >= 200 && r.status < 300 && r.j && (r.j.hard_limit_usd !== undefined || r.j.soft_limit_usd !== undefined)) {
        const lim = Number(r.j.hard_limit_usd !== undefined ? r.j.hard_limit_usd : r.j.soft_limit_usd);
        return { success: true, ok: true, balance: { currency: 'USD', total: isFinite(lim) ? lim : null, text: '额度 $' + (isFinite(lim) ? lim.toFixed(2) : String(lim)) } };
      }
      return { success: true, ok: false, balance: null, errMsg: provider === 'custom' ? '该接口未提供余额查询' : '该供应商未提供余额查询接口（可在供应商官网查看）' };
    }
    return { success: true, ok: false, balance: null, errMsg: '该供应商暂不支持余额查询' };
  } catch (e) {
    return { success: true, ok: false, balance: null, errMsg: (e && e.message) || '余额查询失败' };
  }
}

// 平台管理员判定（与 _guard.js 同口径，但这里用精简本地实现避免路径问题）
async function isPlatformAdmin(openid) {
  if (!openid) return false;
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
      db.collection('users').where({ openid: openid }).field({ role: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.role === 'admin');
    return hit(a.data) || hit(b.data);
  } catch (e) { return false; }
}

// v1.6.11：超管（平台所有者）判定 —— 只有超管可管「超管专属」：平台模型 / 全局知识库。
// 公司里被标成平台管理员档的员工（非超管）和普通员工一样：只能管本公司的模型与知识库。
async function isSuperAdmin(openid) {
  if (!openid) return false;
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    if (doc && Array.isArray(doc.openids) && doc.openids.indexOf(openid) >= 0) return true;
  } catch (e) {}
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ isSuper: true }).get(),
      db.collection('users').where({ openid: openid }).field({ isSuper: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.isSuper === true);
    if (hit(a.data) || hit(b.data)) return true;
  } catch (e) { /* 继续兜底 */ }
  return await legacyAdminNoSuper(openid);
}

// v1.6.11 补：系统里一个超管都没登记时（名单空 且 users 无 isSuper）→ 老口径兜底：role==='admin' 视为超管。
async function legacyAdminNoSuper(openid) {
  if (!openid) return false;
  try {
    try {
      const ps = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
      const pd = ps && ps.data; const pdoc = Array.isArray(pd) ? pd[0] : pd;
      if (pdoc && Array.isArray(pdoc.openids) && pdoc.openids.length > 0) return false;
    } catch (e2) {}
    const su = await db.collection('users').where({ isSuper: true }).limit(1).get().catch(function () { return null; });
    if (su && (su.data || []).length > 0) return false;
    // v1.6.19：只有整个系统唯一 admin 才兜底成超管；有多个 admin（你 + 员工）时不再把员工全当超管
    const allA = await db.collection('users').where({ role: 'admin' }).field({ _openid: true }).limit(50).get().catch(function () { return { data: [] }; });
    const ids = (allA.data || []).map(function (u) { return u && u._openid; }).filter(Boolean);
    if (ids.length === 1) return ids[0] === openid;
    if (ids.indexOf(openid) < 0) return false;
    // v1.6.60：公司级 platformAdmin 兜底已下线（平台管理员是个人身份，不再按公司认定超管）
    return false;
  } catch (e3) { return false; }
}

// 调用者所属公司（创建者 / admins 名单 / 普通成员）：返回 companyId / isManager
async function myCompany(openid) {
  if (!openid) return null;
  // v1.6.10：与 customers.findMyCompany 同口径精确查，不再全表扫描（全表 2000 条截断 / 不含 linkedOpenid
  // 会导致「我有公司却提示没有公司」）。顺序：创建者/主账号 → linkedOpenid → members。
  try {
    const col = db.collection('customers');
    let hit = null;
    try {
      const r1 = await col.where(_.or([{ ownerOpenid: openid }, { linkedOpenid: openid }])).limit(1).get();
      hit = (r1.data || [])[0] || null;
    } catch (e) { hit = null; }
    if (!hit) {
      try {
        const r2 = await col.where({ members: openid }).limit(1).get();
        hit = (r2.data || [])[0] || null;
      } catch (e) { hit = null; }
    }
    if (!hit) {
      try {
        const r3 = await col.where({ admins: openid }).limit(1).get();
        hit = (r3.data || [])[0] || null;
      } catch (e) { hit = null; }
    }
    // v1.6.30：兜底 —— users 里若记录了 companyId / company（老档案可能只在用户表挂了公司），按它找
    if (!hit) {
      try {
        const ur = await db.collection('users').where({ _openid: openid }).limit(5).get();
        const u = (ur.data || []).find(function (x) { return x && (x.companyId || x.company); });
        if (u && u.companyId) {
          const r4 = await col.where({ _id: u.companyId }).limit(1).get();
          hit = (r4.data || [])[0] || null;
        }
      } catch (e) { hit = null; }
    }
    if (!hit) return null;
    const admins = Array.isArray(hit.admins) ? hit.admins : [];
    const isManager = hit.ownerOpenid === openid || admins.indexOf(openid) >= 0;
    return { id: hit._id, name: hit.company || '', isManager: isManager };
  } catch (e) { return null; }
}

// ── 集合兜底（v1.6.6）──────────────────────────────────────────
// 云开发新环境没有预建集合时，add/set 抛 -502005「collection not exists」。
// 这里统一「写失败且是缺集合 → createCollection 后重试一次」，首次使用即可自愈。
async function ensureCollection(name) {
  try { await db.createCollection(name); } catch (e) { /* 已存在 */ }
}
async function addWithEnsure(col, doc) {
  try {
    return await db.collection(col).add({ data: doc });
  } catch (e) {
    const msg = String((e && e.message) || '');
    if (/collection not exists|-502005/i.test(msg) || (e && e.errCode === -502005)) {
      await ensureCollection(col);
      return await db.collection(col).add({ data: doc });
    }
    throw e;
  }
}

// ── 模型配置读写 ──────────────────────────────────────────────
const MODEL_DOC = 'aiModel'; // config/aiModel

// v1.6.16：公司知识库上传开关（config/aiKbSwitch）：allowCompanyUpload=false 时公司不可上传/编辑/删除本公司知识库
// v1.6.53：默认关闭 —— 未配置/读取失败时一律不允许公司上传，只有超管显式开启（写入 true）才放行
async function getKbSwitch() {
  try {
    const r = await db.collection('config').doc('aiKbSwitch').get();
    const d = r && r.data;
    const doc = Array.isArray(d) ? d[0] : d;
    if (doc && typeof doc.allowCompanyUpload === 'boolean') return { allowCompanyUpload: doc.allowCompanyUpload };
  } catch (e) { /* 无配置默认关闭 */ }
  return { allowCompanyUpload: false };
}

// v1.8.20：★ 知识沉淀「目标库」统一路由（取代模型自报「目标库：…」的不可靠判断）
//   · 超管：一律平台知识库（超管视角默认平台库，不再让模型判断去平台还是公司）
//   · 公司知识库上传开关未开启（allowCompanyUpload=false）：不允许把训练知识推给公司库 → 退到平台知识库
//   · 其余：有公司且开关开启 → 公司知识库；没公司 → 平台知识库
function resolveLearnScope(isAdmin, co, sw) {
  // 只按「身份 + 公司知识库上传开关」判断，不接受任何前端/模型传的 scopeHint（防止误路由）
  if (isAdmin) return { scope: 'global', scopeName: '平台知识库', companyId: '', reason: 'superAdmin' };
  const allowCompany = !!(sw && sw.allowCompanyUpload);
  const hasCompany = !!(co && co.id);
  if (hasCompany && allowCompany) return { scope: 'company', scopeName: '公司知识库', companyId: co.id, reason: 'company' };
  if (hasCompany && !allowCompany) return { scope: 'global', scopeName: '平台知识库', companyId: '', reason: 'companySwitchOff' };
  return { scope: 'global', scopeName: '平台知识库', companyId: '', reason: 'noCompany' };
}

async function getPlatformModel() {
  try {
    const r = await db.collection('config').doc(MODEL_DOC).get();
    const d = r && r.data;
    return d && typeof d === 'object' ? d : null;
  } catch (e) { return null; }
}

// 公司模型：aiCompanyKeys 按 companyId 一条
async function getCompanyModel(companyId) {
  if (!companyId) return null;
  try {
    const r = await db.collection('aiCompanyKeys').where({ companyId: companyId }).limit(1).get();
    return (r.data || [])[0] || null;
  } catch (e) { return null; }
}

// 个人模型：aiUserKeys 按 openid 一条
async function getUserModel(openid) {
  if (!openid) return null;
  try {
    const r = await db.collection('aiUserKeys').where({ _openid: openid }).limit(1).get();
    return (r.data || [])[0] || null;
  } catch (e) { return null; }
}

// 对外回显（绝不带明文 apiKey）
function safeModel(m) {
  if (!m) return null;
  return {
    provider: m.provider || 'deepseek',
    model: m.model || '',
    visionModel: m.visionModel || '',
    baseUrl: m.baseUrl || '',
    hasKey: !!(m.apiKey),
    enabled: !!m.enabled,
    openToAll: !!m.openToAll,
    // v1.6.146：按身份开放（缺省按 openToAll 反推，兼容老数据）
    openRoles: normalizeOpenRoles(m),
    updatedAt: m.updatedAt || 0
  };
}

async function handleModel(ev, OPENID) {
  const action = ev.action || '';
  const isAdmin = await isPlatformAdmin(OPENID);
  const isSuper = await isSuperAdmin(OPENID);   // v1.6.11：平台模型等超管专属能力只认超管
  switch (action) {
    case 'getMy': { // 当前用户可用模型 + 选择状态
      const mine = await getUserModel(OPENID);
      const co = await myCompany(OPENID);
      const comp = co ? await getCompanyModel(co.id) : null;
      const plat = await getPlatformModel();
      // v1.6.146：平台模型不再是「所有人 / 关闭」，改为按身份开放（访客 / 工程商 / 经销商）
      const __userRole = await userRoleOf(OPENID);
      const platOpen = isPlatformOpenFor(plat, __userRole, isSuper);
      // v1.6.30：company 字段表示「我所在的公司」（不管有没有配公司模型）—— 之前 comp 为 null 时整字段为 null，
      //   前端误显示「你还没有加入公司」。模型配置本身放在 company.hasKey/hasModel 里。
      const companyInfo = co ? Object.assign(
        comp ? safeModel(comp) : { provider: 'deepseek', model: '', visionModel: '', baseUrl: '', hasKey: false, hasModel: false },
        { companyId: co.id, companyName: co.name, canEdit: !!co.isManager, hasModel: !!comp }
      ) : null;
      return {
        success: true,
        useMode: ev.useMode || 'admin',       // 前端本机存的偏好回传（服务端不存）
        isSuperAdmin: isSuper,                // v1.6.11：是否超管（决定能否配置平台模型）
        kbSwitch: await getKbSwitch(),        // v1.6.16：公司知识库上传开关（前端据此提示/隐藏）
        // v1.6.30：把「实际生效的来源」算好给前端（本机偏好失效时自动回落，对账不飘）
        effectiveMode: (function () {
          const want = ev.useMode || 'admin';
          const hasMy = !!(mine && mine.apiKey && mine.model);
          const hasCo = !!(comp && comp.apiKey && comp.model);
          if (want === 'my' && hasMy) return 'my';
          if (want === 'company' && hasCo) return 'company';
          if (want === 'admin' && platOpen) return 'admin';
          if (hasMy) return 'my';
          if (hasCo) return 'company';
          if (platOpen) return 'admin';
          return '';
        })(),
        my: safeModel(mine),
        company: companyInfo,
        platform: platOpen ? {
          available: true, provider: plat.provider || '', model: plat.model || '', visionModel: plat.visionModel || '',
          hasKey: !!(plat.apiKey),
          // v1.6.146：给前端回显「按身份开放」的勾选（超管编辑用）；以及当前用户是否被开放（普通用户判断能否勾选平台模型）
          openRoles: normalizeOpenRoles(plat), myRole: __userRole, openForMe: true
        } : { available: false, provider: (plat && plat.provider) || '', model: (plat && plat.model) || '', visionModel: (plat && plat.visionModel) || '', hasKey: !!(plat && plat.apiKey), openRoles: plat ? normalizeOpenRoles(plat) : [], myRole: __userRole, openForMe: false }
      };
    }
    case 'saveMine': { // 保存个人模型（只存密文）
      const provider = String(ev.provider || 'deepseek');
      const model = String(ev.model || '').trim();
      if (!model) return { success: false, errMsg: '请填写模型名' };
      const patch = {
        _openid: OPENID,
        provider: provider,
        model: model,
        visionModel: String(ev.visionModel || '').trim(),
        baseUrl: String(ev.baseUrl || '').trim(),
        updatedAt: Date.now()
      };
      if (ev.apiKey) patch.apiKey = crypto.encrypt(String(ev.apiKey));
      // 已有记录且本次没传 key → 保留旧 key
      const cur = await getUserModel(OPENID);
      if (cur && !ev.apiKey) {
        const r = await db.collection('aiUserKeys').doc(cur._id).update({ data: patch });
        if (!r || !r.stats || r.stats.updated !== 1) {
          await db.collection('aiUserKeys').doc(cur._id).set({ data: Object.assign({}, patch, { _id: cur._id, apiKey: cur.apiKey }) });
        }
      } else if (cur) {
        const r = await db.collection('aiUserKeys').doc(cur._id).update({ data: patch });
        if (!r || !r.stats || r.stats.updated !== 1) {
          await db.collection('aiUserKeys').doc(cur._id).set({ data: Object.assign({}, patch, { _id: cur._id }) });
        }
      } else {
        await addWithEnsure('aiUserKeys', patch);
      }
      return { success: true };
    }
    case 'deleteMine': {
      const cur = await getUserModel(OPENID);
      if (cur) await db.collection('aiUserKeys').doc(cur._id).remove().catch(function () { return null; });
      return { success: true };
    }
    case 'savePlatform': { // v1.6.11：仅超管
      if (!isSuper) return { success: false, errMsg: '仅超级管理员可配置平台模型' };
      const provider = String(ev.provider || 'deepseek');
      const model = String(ev.model || '').trim();
      if (!model) return { success: false, errMsg: '请填写模型名' };
      const cur = await getPlatformModel();
      const patch = {
        provider: provider,
        model: model,
        visionModel: String(ev.visionModel || '').trim(),
        baseUrl: String(ev.baseUrl || '').trim(),
        enabled: ev.enabled !== undefined ? !!ev.enabled : (cur ? !!cur.enabled : true),
        // v1.6.146：按身份开放（数组）优先；没传就保留原值；老调用方只传 openToAll 时反推
        openRoles: Array.isArray(ev.openRoles)
          ? PLATFORM_ROLES.filter(function (r) { return ev.openRoles.indexOf(r) >= 0; })
          : (cur ? normalizeOpenRoles(cur) : PLATFORM_ROLES.slice()),
        openToAll: (Array.isArray(ev.openRoles)
          ? ev.openRoles.length > 0
          : (ev.openToAll !== undefined ? !!ev.openToAll : (cur ? !!cur.openToAll : false))),
        updatedBy: OPENID,
        updatedAt: Date.now()
      };
      if (ev.apiKey) patch.apiKey = crypto.encrypt(String(ev.apiKey));
      else if (cur && cur.apiKey) patch.apiKey = cur.apiKey;
      // 单文档 set（不存在时创建；存在则整体替换，带上旧 key）
      await db.collection('config').doc(MODEL_DOC).set({ data: patch });
      return { success: true };
    }
    case 'togglePlatformOpen': { // 超管一键开放 / 关闭
      if (!isSuper) return { success: false, errMsg: '仅超级管理员可操作' };
      const cur = await getPlatformModel();
      if (!cur) return { success: false, errMsg: '请先配置平台模型' };
      const __roles = ev.open ? PLATFORM_ROLES.slice() : [];
      await db.collection('config').doc(MODEL_DOC).set({ data: Object.assign({}, cur, { openRoles: __roles, openToAll: !!ev.open, updatedBy: OPENID, updatedAt: Date.now() }) });
      return { success: true, openToAll: !!ev.open, openRoles: __roles };
    }
    case 'saveCompany': { // 公司管理员配置本公司模型
      const co = await myCompany(OPENID);
      if (!co) return { success: false, errMsg: '你不在任何公司' };
      if (!co.isManager) return { success: false, errMsg: '仅公司管理员可配置公司模型' };
      const provider = String(ev.provider || 'deepseek');
      const model = String(ev.model || '').trim();
      if (!model) return { success: false, errMsg: '请填写模型名' };
      const patch = {
        companyId: co.id,
        provider: provider,
        model: model,
        visionModel: String(ev.visionModel || '').trim(),
        baseUrl: String(ev.baseUrl || '').trim(),
        updatedBy: OPENID,
        updatedAt: Date.now()
      };
      if (ev.apiKey) patch.apiKey = crypto.encrypt(String(ev.apiKey));
      const cur = await getCompanyModel(co.id);
      if (cur) {
        if (!ev.apiKey && cur.apiKey) patch.apiKey = cur.apiKey;
        await db.collection('aiCompanyKeys').doc(cur._id).set({ data: Object.assign({}, patch, { _id: cur._id }) });
      } else {
        await addWithEnsure('aiCompanyKeys', patch);
      }
      return { success: true };
    }
    case 'test': { // v1.6.3：测试某个配置是否可用（用当前表单里未保存的值；空字段回退到已保存的值）
      const target = String(ev.target || 'my'); // my | company | admin
      let saved = null;
      if (target === 'admin') {
        if (!isSuper) return { success: false, errMsg: '仅超级管理员可测试平台模型' };
        saved = await getPlatformModel();
      } else if (target === 'company') {
        const co = await myCompany(OPENID);
        if (!co) return { success: false, errMsg: '你不在任何公司' };
        if (!co.isManager) return { success: false, errMsg: '仅公司管理员可测试公司模型' };
        saved = await getCompanyModel(co.id);
      } else {
        saved = await getUserModel(OPENID);
      }
      const provider = String(ev.provider || (saved && saved.provider) || 'deepseek');
      const model = String(ev.model || '').trim() || (saved && saved.model) || '';
      const baseUrl = String(ev.baseUrl || '').trim() || (saved && saved.baseUrl) || '';
      const apiKey = ev.apiKey ? String(ev.apiKey) : (saved && saved.apiKey ? crypto.decrypt(saved.apiKey) : '');
      try {
        const r = await probeModel({ provider: provider, model: model, baseUrl: baseUrl, apiKey: apiKey });
        return { success: true, ok: true, model: r.model, reply: r.reply };
      } catch (e) {
        return { success: true, ok: false, errMsg: (e && e.message) || '连接失败' };
      }
    }
    case 'balance': { // v1.6.30：查某个模型配置的余额（target: my|company|admin；用已保存的 Key，或表单里临时传的 key）
      const target = String(ev.target || 'my');
      let saved = null;
      if (target === 'admin') {
        if (!isSuper) return { success: false, errMsg: '仅超级管理员可查询平台模型余额' };
        saved = await getPlatformModel();
      } else if (target === 'company') {
        const co = await myCompany(OPENID);
        if (!co) return { success: false, errMsg: '你不在任何公司' };
        saved = await getCompanyModel(co.id);
      } else {
        saved = await getUserModel(OPENID);
      }
      if (!saved && !ev.apiKey) return { success: true, ok: false, balance: null, errMsg: '尚未保存模型配置' };
      const provider = String(ev.provider || (saved && saved.provider) || 'deepseek');
      const baseUrl = String(ev.baseUrl || '').trim() || (saved && saved.baseUrl) || '';
      const apiKey = ev.apiKey ? String(ev.apiKey) : (saved && saved.apiKey ? crypto.decrypt(saved.apiKey) : '');
      return await queryBalance({ provider: provider, baseUrl: baseUrl, apiKey: apiKey });
    }
    case 'deleteCompanyModel': {
      const co = await myCompany(OPENID);
      if (!co || !co.isManager) return { success: false, errMsg: '仅公司管理员可操作' };
      const cur = await getCompanyModel(co.id);
      if (cur) await db.collection('aiCompanyKeys').doc(cur._id).remove().catch(function () { return null; });
      return { success: true };
    }
    default:
      return { success: false, errMsg: '未知操作' };
  }
}

// ── v1.6.43：embedding 配置 + 知识条目向量化 ────────────────────
const EMB_DOC = _embed.EMB_DOC;

async function getEmbedConfig() {
  try {
    const r = await db.collection('config').doc(EMB_DOC).get();
    const d = r && r.data;
    if (d && d.apiKey) {
      return { provider: d.provider || 'qwen', model: d.model || '', baseUrl: d.baseUrl || '', apiKey: crypto.decrypt(d.apiKey), enabled: d.enabled !== false, hasKey: !!d.apiKey, baseUrlRest: '' };
    }
  } catch (e) {}
  // 回退：平台模型（若它的 provider 有 embedding 接口）
  try {
    const r2 = await db.collection('config').doc('aiModel').get();
    const m = r2 && r2.data;
    if (m && m.apiKey && (m.provider === 'qwen' || m.provider === 'zhipu' || m.provider === 'custom')) {
      return { provider: m.provider, model: (m.provider === 'qwen' ? 'text-embedding-v3' : (m.provider === 'zhipu' ? 'embedding-3' : '')), baseUrl: m.baseUrl || '', apiKey: crypto.decrypt(m.apiKey), enabled: true, hasKey: !!m.apiKey, fallbackFrom: 'aiModel' };
    }
  } catch (e) {}
  return { provider: 'qwen', model: 'text-embedding-v3', baseUrl: '', apiKey: '', enabled: false, hasKey: false };
}

// 给一条知识算向量（失败返回 null 不阻断写入）
async function embedOne(title, content) {
  try {
    const cfgE = await getEmbedConfig();
    if (!cfgE || !cfgE.enabled || !cfgE.apiKey) return null;
    const rr = await _embed.callEmbeddings(cfgE, [((String(title || '') + '\n' + String(content || '')).slice(0, 2000))]);
    return (rr.vectors && rr.vectors[0]) || null;
  } catch (e) { return null; }
}

// ── v1.8.1：意图理解（把一次管理员替换动作提炼成「可泛化的选型经验」）──────
//   选模型：公司管理员优先本公司模型；超管/其余用平台模型（须对当前身份开放）；失败返回 null
async function resolveLearningModel(openid, co, isAdmin) {
  const role = await userRoleOf(openid);
  const cands = [];
  if (co && co.id) {
    const cm = await getCompanyModel(co.id);
    if (cm) cands.push({ cfg: cm, checkOpen: false });
  }
  const pm = await getPlatformModel();
  if (pm) cands.push({ cfg: pm, checkOpen: true });
  const um = await getUserModel(openid);
  if (um) cands.push({ cfg: um, checkOpen: false });
  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const m = c.cfg;
    if (!m || !m.enabled || !m.apiKey) continue;
    if (c.checkOpen && !isPlatformOpenFor(m, role, isAdmin)) continue;
    const prov = m.provider || 'deepseek';
    const def = PROBE_PROVIDERS[prov] || PROBE_PROVIDERS.deepseek;
    return {
      provider: prov,
      model: m.model || def.model,
      baseUrl: probeBaseUrl(m),
      apiKey: crypto.decrypt(m.apiKey)
    };
  }
  return null;
}

// 单次 JSON 输出（关闭思考、小 token、短超时；不给正则兜底，提炼失败就不入库）
async function chatJsonOnce(cfg, messages) {
  if (!cfg || !cfg.apiKey) throw new Error('未配置可用模型');
  const body = {
    model: cfg.model,
    messages: messages,
    temperature: 0,
    max_tokens: 900,
    stream: false,
    enable_thinking: false
  };
  if (/dashscope|aliyuncs/i.test(cfg.baseUrl)) body.thinking_budget = 0;
  else if (/deepseek|doubao|volces|ark\./i.test(cfg.baseUrl + ' ' + String(cfg.model || ''))) body.thinking = { type: 'disabled' };
  const res = await probeHttps(cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey },
    body: JSON.stringify(body),
    timeout: 28000
  });
  let j = null;
  try { j = JSON.parse(res.body.toString('utf8')); } catch (e) {}
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error((j && j.error && j.error.message) || ('HTTP ' + res.statusCode));
  }
  const text = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (!text) throw new Error('模型返回为空');
  const s = String(text).replace(/```(?:json)?/gi, '').trim();
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('模型未返回 JSON');
  return JSON.parse(s.slice(a, b + 1));
}

// 校验提炼结果是否是可泛化的判断原则（拒绝机械的「把 A 换成 B」硬编码）
function isGeneralizablePrinciple(text) {
  const t = String(text || '').trim();
  if (t.length < 20) return false;
  if (/把\s*[A-Za-z0-9-]{4,}\s*(换成|改为|替换为)|将\s*[A-Za-z0-9-]{4,}\s*(换成|改为|替换为)/.test(t)) return false;
  return true;
}

// 通知 aiChat 清掉 5 分钟知识库内存缓存（成本一次 config doc 写入，10 秒内生效）
async function bumpKbVersion() {
  try {
    await db.collection('config').doc('aiKbVersion').set({ data: { at: Date.now() } });
  } catch (e) {
    try { await db.createCollection('config'); } catch (e2) {}
    try { await db.collection('config').doc('aiKbVersion').set({ data: { at: Date.now() } }); } catch (e3) {}
  }
}

// v1.8.7：确认后把候选经验真正落进对应权限的知识库 aiKnowledge（算向量 / 去重累次 / 刷版本）
async function commitLearningDoc(d, OPENID) {
  const emb = await embedOne(d.title, d.content);
  const _src = d.source || 'adminSwapLearning';
  const dup = await db.collection('aiKnowledge').where({
    scope: d.scope, companyId: d.companyId || '', source: _src, intentKey: d.intentKey
  }).orderBy('updatedAt', 'desc').limit(1).get();
  const old = dup && dup.data && dup.data[0];
  const tags = Array.isArray(d.tags) ? d.tags : [];
  if (old) {
    const patch = {
      title: d.title, content: d.content, tags: tags, updatedAt: Date.now(),
      hits: (Number(old.hits) || 0) + 1, trainedBy: OPENID
    };
    if (d.memoryKind) patch.memoryKind = d.memoryKind;
    if (emb) patch.emb = emb;
    await db.collection('aiKnowledge').doc(old._id).update({ data: patch });
    await bumpKbVersion();
    return { id: old._id, updated: true, embedded: !!emb };
  }
  const doc = {
    scope: d.scope, companyId: d.companyId || '', title: d.title, content: d.content, tags: tags,
    visibleRoles: ALL_ROLES.slice(), source: _src,
    intentKey: d.intentKey, hits: 1, trainedBy: OPENID,
    createdBy: OPENID, createdAt: Date.now(), updatedAt: Date.now()
  };
  if (d.memoryKind) doc.memoryKind = d.memoryKind;
  if (emb) doc.emb = emb;
  const res = await addWithEnsure('aiKnowledge', doc);
  await bumpKbVersion();
  return { id: res && res._id, updated: false, embedded: !!emb };
}

// v1.8.11：候选知识沉淀权限口径 ——
//   · 只认目标库管理权，不再限制「只有原提交人能审」：普通用户触发的候选推给对应权限管理员审；
//   · scope='global'（平台知识库）→ 超管可审；scope='company'（公司知识库）→ 本公司管理员可审；
//   · scope='kbbase'（小程序知识库）永不进入沉淀推送，只与商品库互通；
//   · 候选与审阅历史永久留存（不删除记录、不设 7 天过期）。
function canReviewPending(p, isAdmin, co) {
  if (!p) return false;
  if (p.scope === 'global') return !!isAdmin;
  if (p.scope === 'company') return !!((co && co.isManager && co.id && co.id === p.companyId) || isAdmin);
  return false;
}

function fmtKbTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '';
  try {
    const d = new Date(n + 8 * 3600 * 1000);
    const p2 = function (x) { return x < 10 ? ('0' + x) : String(x); };
    return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()) + ' ' + p2(d.getUTCHours()) + ':' + p2(d.getUTCMinutes());
  } catch (e) { return ''; }
}

// v1.8.7/v1.8.11：人工采用写入 / 丢弃候选知识沉淀 —— 按目标库管理权限校验，处理后记录留存供历史回看
async function confirmLearn(ev, OPENID, isAdmin, co) {
  const id = String(ev.id || ev.pendingId || '').trim();
  const approve = ev.approve !== false && ev.approve !== 'false' && ev.approve !== 0;
  if (!id) return { success: false, errMsg: '缺少待确认条目' };
  let p = null;
  try { const r = await db.collection('aiKbPending').doc(id).get(); p = r && r.data ? Object.assign({ _id: id }, r.data) : null; } catch (e) {}
  if (!p) return { success: false, errMsg: '待确认条目不存在' };
  if (p.scope === 'kbbase') return { success: false, errMsg: '小程序知识库只与商品库互通，不接受沉淀推送' };
  if (p.status !== 'pending') return { success: false, errMsg: '该候选已被处理，请刷新列表' };
  if (!canReviewPending(p, isAdmin, co)) {
    return { success: false, errMsg: p.scope === 'global' ? '仅超级管理员可采用/丢弃平台知识库候选' : '仅本公司管理员可采用/丢弃公司知识库候选' };
  }
  const now = Date.now();
  if (!approve) {
    // 丢弃不写知识库；上传开关关闭也允许丢弃。记录永久保留在 aiKbPending 供历史查询。
    try {
      await db.collection('aiKbPending').doc(id).update({
        data: { status: 'ignored', reviewAction: 'discard', reviewNote: '丢弃，未写入知识库', reviewedBy: OPENID, reviewedAt: now, updatedAt: now }
      });
    } catch (e) { return { success: false, errMsg: '处理失败，请稍后重试' }; }
    // v1.8.39：AI 自动抓取的「数量联动」记忆被管理员丢弃 → 同步标记 ignored（以后不再参与配单）
    try { if (p.source === 'aiQtyRuleLearn' && p.learnMemId) await db.collection('aiLearnMem').doc(p.learnMemId).update({ data: { status: 'ignored', updatedAt: now } }); } catch (eIgM) {}
    return { success: true, ignored: true, status: 'ignored' };
  }
  // v1.8.39：AI 自动抓取的「数量联动」记忆被采用 → 转 approved（从此归入训练沉淀，永久生效）
  try { if (p.source === 'aiQtyRuleLearn' && p.learnMemId) await db.collection('aiLearnMem').doc(p.learnMemId).update({ data: { status: 'approved', updatedAt: now } }); } catch (eApM) {}
  // v1.8.60：★ 技能候选（aiChat.autoWriteSkill 推来的 source:'skillCandidate'）→ 采用 = 写进【技能库】aiSkills，
  //   不是写知识库（原来走 commitLearningDoc 会被当成知识条目塞进 aiKnowledge，模型把它当知识摘录，技能形态丢了）。
  if (p.source === 'skillCandidate') {
    try {
      const skName = String(p.title || '').replace(/^【技能候选】\s*/, '').trim().slice(0, 60) || '用户推送技能';
      const skContent = String(p.content || '').trim().slice(0, 8000);
      // 同名技能已存在 → 更新内容而不是重复建
      let old = null;
      try { const r0 = await db.collection('aiSkills').where({ name: skName }).limit(1).get(); old = r0 && r0.data && r0.data[0]; } catch (e0) {}
      let skillId = '';
      if (old) {
        await db.collection('aiSkills').doc(old._id).update({ data: { content: skContent, updatedAt: now } });
        skillId = old._id;
      } else {
        const sr = await addWithEnsure('aiSkills', {
          name: skName, desc: String(p.principle || '').slice(0, 200), content: skContent,
          tags: ['用户推送'], visibleRoles: ['visitor', 'wholesaler', 'dealer'], callableRoles: ['visitor', 'wholesaler', 'dealer'],
          enabled: true, isDefault: false, source: 'candidateAdopted', createdBy: OPENID, createdAt: now, updatedAt: now
        });
        skillId = (sr && sr._id) || '';
      }
      await db.collection('aiKbPending').doc(id).update({
        data: { status: 'approved', reviewAction: 'adopt', reviewNote: '采用并写入技能库', skillId: skillId, reviewedBy: OPENID, reviewedAt: now, updatedAt: now }
      });
      return { success: true, skipped: false, id: skillId, scope: p.scope, status: 'approved', scopeName: '技能库', title: p.title, updated: !!old };
    } catch (eSkA) { return { success: false, errMsg: '技能库写入失败' }; }
  }
  // 采用写入时才校验公司知识库上传开关（丢弃不受开关限制）
  if (p.scope === 'company') {
    const sw = await getKbSwitch();
    if (!sw || !sw.allowCompanyUpload) return { success: false, errMsg: '公司知识库上传开关未开启，请超管开启后再采用' };
  }
  try {
    const done = await commitLearningDoc(p, p.trainedBy || OPENID);
    await db.collection('aiKbPending').doc(id).update({
      data: { status: 'approved', reviewAction: 'adopt', reviewNote: '采用并写入知识库', knowledgeId: done.id, reviewedBy: OPENID, reviewedAt: now, updatedAt: now }
    });
    return {
      success: true, skipped: false, id: done.id, scope: p.scope, status: 'approved',
      scopeName: p.scope === 'global' ? '平台知识库' : '公司知识库',
      title: p.title, updated: done.updated, embedded: done.embedded
    };
  } catch (e) {
    return { success: false, errMsg: '知识库写入失败' };
  }
}

// v1.8.11：管理员待审角标计数（按各自权限分别统计平台库 / 公司库待审数；非管理员全为 0）
async function kbPendingCount(OPENID, isAdmin, co) {
  let globalCount = 0, companyCount = 0;
  if (isAdmin) {
    try { const c = await db.collection('aiKbPending').where({ scope: 'global', status: 'pending' }).count(); globalCount = c.total || 0; } catch (e) {}
  }
  if (co && co.isManager && co.id) {
    try { const c = await db.collection('aiKbPending').where({ scope: 'company', companyId: co.id, status: 'pending' }).count(); companyCount = c.total || 0; } catch (e) {}
  }
  return { success: true, globalCount: globalCount, companyCount: companyCount, totalCount: globalCount + companyCount, isSuper: !!isAdmin, canCompany: !!(co && co.isManager && co.id) };
}

// v1.8.11：管理员审阅列表（pending=待审堆叠卡 / history=全部历史记录，含已采用与已丢弃，记录永不删）
async function kbPendingList(ev, OPENID, isAdmin, co) {
  const rawScope = String(ev.scope || '');
  if (rawScope === 'kbbase') return { success: false, errMsg: '小程序知识库只与商品库互通，无沉淀审阅' };
  const scope = rawScope === 'company' ? 'company' : 'global';
  const mode = ev.mode === 'history' ? 'history' : 'pending';
  const skip = Math.max(0, Number(ev.skip) || 0);
  const limit = Math.max(1, Math.min(50, Number(ev.limit) || 30));
  let companyId = '';
  if (scope === 'global') {
    if (!isAdmin) return { success: false, errMsg: '仅超级管理员可查看平台知识库待审' };
  } else {
    if (co && co.isManager && co.id) companyId = co.id;
    else if (isAdmin) companyId = String(ev.companyId || '').trim();
    if (!companyId) return { success: false, errMsg: '仅本公司管理员可查看公司知识库待审' };
  }
  const whereQ = { scope: scope, status: mode === 'pending' ? 'pending' : _.neq('pending') };
  if (scope === 'company') whereQ.companyId = companyId;
  try {
    const cnt = await db.collection('aiKbPending').where(whereQ).count().catch(function () { return { total: 0 }; });
    const r = await db.collection('aiKbPending').where(whereQ)
      .orderBy('createdAt', mode === 'pending' ? 'asc' : 'desc')
      .skip(skip).limit(limit).get();
    const rows = (r.data || []).map(function (d) {
      let principle = String(d.principle || '').trim();
      if (!principle) { const m = String(d.content || '').match(/【判断原则】([^\n]+)/); principle = m ? m[1].trim() : ''; }
      const st = String(d.status || '');
      return {
        _id: d._id, id: d._id, scope: d.scope, scopeName: d.scope === 'global' ? '平台知识库' : '公司知识库',
        status: st,
        statusLabel: st === 'pending' ? '待审核' : (st === 'approved' ? '已采用写入' : (st === 'expired' ? '已失效' : '已丢弃')),
        title: String(d.title || '').slice(0, 80),
        principle: principle.slice(0, 500),
        question: String(d.question || '').slice(0, 300),
        fromModel: String(d.fromModel || ''), toModel: String(d.toModel || ''),
        sourceLabel: d.source === 'adminSwapLearning' ? '备选替换触发' : '偏好规则触发',
        originRoleLabel: String(d.originRoleLabel || '用户'),
        originTail: String(d.trainedBy || d.originBy || '').slice(-6),
        timeText: fmtKbTime(mode === 'pending' ? d.createdAt : (d.reviewedAt || d.updatedAt || d.createdAt)),
        reviewed: mode !== 'pending',
        reviewNote: String(d.reviewNote || '')
      };
    });
    let pendingCount = 0;
    try {
      const pw = { scope: scope, status: 'pending' };
      if (scope === 'company') pw.companyId = companyId;
      const pc = await db.collection('aiKbPending').where(pw).count();
      pendingCount = pc.total || 0;
    } catch (eC) {}
    return { success: true, scope: scope, mode: mode, items: rows, total: cnt.total || 0, pendingCount: pendingCount, hasMore: skip + rows.length < (cnt.total || 0) };
  } catch (e) {
    return { success: false, errMsg: '读取候选失败，请稍后重试' };
  }
}

// v1.8.14：回写「知识沉淀候选」状态 —— 管理员审完后，提交人的聊天卡能刷新成「已采用写入 / 已丢弃」。
//   只允许「提交人本人」或「目标库管理员（平台→超管；公司→本公司管理员）」查看；返回 { id: status }。
async function kbPendingStatus(ev, OPENID, isAdmin, co) {
  const ids = (Array.isArray(ev.ids) ? ev.ids : []).map(function (x) { return String(x || '').trim(); }).filter(Boolean).slice(0, 20);
  if (!ids.length) return { success: true, statuses: {} };
  const out = {};
  try {
    const r = await db.collection('aiKbPending').where({ _id: _.in(ids) }).limit(ids.length).get();
    const rows = r.data || [];
    const canReviewAny = isAdmin || (co && co.isManager && co.id);
    for (let i = 0; i < rows.length; i++) {
      const d = rows[i];
      if (!d || !d._id) continue;
      const isOwner = String(d.trainedBy || d.originBy || d.createdBy || '') === String(OPENID || '');
      const canReviewThis = canReviewPending(d, isAdmin, co);
      if (!isOwner && !canReviewThis && !canReviewAny) continue;
      const st = String(d.status || 'pending');
      out[d._id] = { status: st, statusLabel: st === 'pending' ? '待审核' : (st === 'approved' ? '已采用写入' : (st === 'expired' ? '已失效' : '已丢弃')), scopeName: d.scope === 'global' ? '平台知识库' : '公司知识库' };
    }
  } catch (e) {}
  return { success: true, statuses: out };
}

// v1.8.1：管理员在清单里点备选完成替换 → 理解意图 → 生成待确认候选（v1.8.7 起不直接写库，必须人工确认）
//   · 权限完全由 OPENID 反查，绝不接受前端传 scope / companyId
//   · 超管 → 平台知识库（global）；公司管理员 → 本公司知识库（company + companyId，受上传开关约束）
//   · 普通用户 / 开关未开 / 上下文不足 / 意图不可泛化 → 静默跳过，绝不乱写
async function learnFromSwap(ev, OPENID, isAdmin, co) {
  const SKIP = function (reason) { return { success: true, skipped: true, reason: reason }; };
  // v1.8.11：普通用户触发替换沉淀条件时同样提炼，按目标库推送管理员审阅（公司库→公司管理员，平台库→超管），
  //   不再因「不是管理员」或「上传开关未开」在提案阶段直接丢弃（开关只在最终采用写入时把关）。
  let scope = '', scopeName = '', roleLabel = '', originRoleLabel = '';
  originRoleLabel = isAdmin ? '超级管理员' : ((co && co.isManager && co.id) ? '公司管理员' : '普通用户');
  roleLabel = originRoleLabel;
  // v1.8.20：统一路由（超管→平台；公司知识库上传开关未开启→不推公司、退平台）
  const _swLearn = await getKbSwitch();
  const _routedSwap = resolveLearnScope(isAdmin, co, _swLearn);
  scope = _routedSwap.scope; scopeName = _routedSwap.scopeName;
  const companyId = _routedSwap.companyId;
  const obj = function (v) { return v && typeof v === 'object' ? v : {}; };
  const from = obj(ev.from);
  const to = obj(ev.to);
  const fromModel = String(ev.fromModel || from.model || (typeof ev.from === 'string' ? ev.from : '') || '').trim().slice(0, 80);
  const toModel = String(ev.toModel || to.model || (typeof ev.to === 'string' ? ev.to : '') || '').trim().slice(0, 80);
  const question = String(ev.question || '').trim().slice(0, 600);
  const altReason = String(ev.altReason || ev.reason || '').trim().slice(0, 300);
  if (!fromModel || !toModel || fromModel.toUpperCase() === toModel.toUpperCase()) return SKIP('无效替换样本');
  if (!question && !altReason) return SKIP('缺少需求上下文，无法理解替换意图，未入库');

  const metaOf = function (o) {
    return [o.brand, o.category, Array.isArray(o.paramsText) ? o.paramsText.join(' ') : String(o.paramsText || '').slice(0, 160), o.note ? ('备注：' + String(o.note).slice(0, 120)) : '']
      .filter(Boolean).join(' / ').slice(0, 260);
  };
  const contextRows = Array.isArray(ev.context) ? ev.context.slice(0, 12) : [];
  const contextText = contextRows.map(function (r) {
    const x = obj(r);
    return [x.model, x.brand, x.category, x.qty ? ('×' + x.qty) : ''].filter(Boolean).join(' / ');
  }).join('；').slice(0, 600);

  const modelCfg = await resolveLearningModel(OPENID, co, isAdmin).catch(function () { return null; });
  if (!modelCfg) return SKIP('未配置可用模型，本次替换未入库');

  const systemPrompt = '你是硬件配单知识沉淀助手。给你一次「管理员把清单中的原推荐型号改选为备选型号」的完整上下文，请真正理解这次替换背后的需求意图，提炼成一条将来遇到同类需求时可复用的选型判断经验，而不是机械记录型号替换。\n'
    + '硬性要求：\n'
    + '1) 先理解用户真正要的是什么（实体品类词、接口/规格、安装方式、应用场景），再判断原推荐为什么偏离、备选为什么更贴近。\n'
    + '2) principle（判断原则）必须是可泛化的通用判断逻辑，不得写成「把某型号换成某型号」「以后改选某型号」这类硬替换，也不要写死具体型号编号；型号只作为来源例证由系统另附。\n'
    + '3) 如果这次只是同档平替、价格或个人口味，没有可泛化的选型逻辑，请返回 generalizable=false，不要硬凑。\n'
    + '4) conditions 填未来可被检索命中的触发特征词（品类词、规格词、安装方式、场景词，逗号分隔）。\n'
    + '5) 只输出一个 JSON 对象，不要输出任何解释文字，字段：generalizable(true/false), intentKey(≤24字稳定去重键), title(≤36字，描述判断主题而非型号替换), intent(需求意图，30~120字), conflict(原推荐偏离点，30~120字), principle(可泛化判断原则，60~220字), conditions(触发特征词), tags(2~5个字符串数组)。';
  const userPrompt = '操作者：' + roleLabel + '（写入范围：' + scopeName + '）\n'
    + '原始需求：' + (question || '（未提供）') + '\n'
    + '原推荐行：' + fromModel + '；' + (metaOf(from) || '无更多属性') + '\n'
    + '改选目标：' + toModel + '；' + (metaOf(to) || '无更多属性') + '\n'
    + '备选理由/适用条件：' + (altReason || '（未提供）') + '\n'
    + '同单其他行：' + (contextText || '（无）');

  let j = null;
  try {
    j = await chatJsonOnce(modelCfg, [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }]);
    if (j && !isGeneralizablePrinciple(j.principle)) {
      j = await chatJsonOnce(modelCfg, [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt + '\n\n上一次输出把原则写成了具体型号替换，请重写：principle 只能描述「什么需求特征下该按什么品类/规格/安装方式判断」，不得出现具体型号或替换动作，仍只输出 JSON。' }
      ]);
    }
  } catch (e) {
    return SKIP('替换意图理解未完成（' + String((e && e.message) || e).slice(0, 80) + '），本次未入库');
  }
  if (!j || j.generalizable === false || !isGeneralizablePrinciple(j.principle)) return SKIP('本次替换未提炼出可泛化的选型意图，未入库');

  const intent = String(j.intent || '').trim().slice(0, 300);
  const conflict = String(j.conflict || '').trim().slice(0, 300);
  const principle = String(j.principle || '').trim().slice(0, 400);
  const conditions = String(j.conditions || '').trim().slice(0, 240);
  const title = String(j.title || (fromModel + ' 与 ' + toModel + ' 的选型辨析')).trim().slice(0, 60);
  const intentKey = String(j.intentKey || (conditions || title)).trim().toLowerCase().replace(/[\s,，。；;:：、（）()\-_]/g, '').slice(0, 32);
  const tags = (Array.isArray(j.tags) ? j.tags : []).slice(0, 5).map(function (t) { return String(t || '').trim().slice(0, 20); }).filter(Boolean);
  tags.push('训练沉淀', scope === 'company' ? '公司训练' : '平台训练');

  const content = [
    conditions ? ('【适用场景 / 触发特征】' + conditions) : '',
    intent ? ('【需求意图】' + intent) : '',
    conflict ? ('【冲突辨析】' + conflict) : '',
    ('【判断原则】' + principle),
    ('【来源例证】' + roleLabel + '在「' + (question || '配单清单调整').slice(0, 180) + '」中，将原推荐的 ' + fromModel + (metaOf(from) ? '（' + metaOf(from) + '）' : '') + ' 改选为 ' + toModel + (metaOf(to) ? '（' + metaOf(to) + '）' : '') + (altReason ? '；备选说明：' + altReason : '') + '。'),
    '说明：本条沉淀的是历史选型意图与判断经验，不是强制替换规则；遇到新需求仍以本次需求、品类定义与安装方式事实为先。'
  ].filter(Boolean).join('\n').slice(0, 6000);
  const fullTitle = ('【训练沉淀】' + title).slice(0, 80);

  // v1.8.7：不直接写知识库 —— 先存「待确认候选」，由管理员看过提炼结果后点「确认写入」才真正落库
  try {
    const pending = {
      status: 'pending', scope: scope, companyId: companyId,
      scopeName: scopeName, targetRole: scope === 'global' ? 'super' : 'companyManager',
      title: fullTitle, content: content, tags: tags, intentKey: intentKey,
      source: 'adminSwapLearning', trainedBy: OPENID, originBy: OPENID, createdBy: OPENID,
      originRoleLabel: originRoleLabel,
      fromModel: fromModel, toModel: toModel, question: question, principle: principle,
      createdAt: Date.now(), updatedAt: Date.now()
    };
    const res = await addWithEnsure('aiKbPending', pending);
    const canReview = canReviewPending(pending, isAdmin, co);
    return {
      success: true, pending: true, routedToAdmin: true, id: res && res._id,
      scope: scope, scopeName: scopeName, title: fullTitle,
      principle: principle, fromModel: fromModel, toModel: toModel,
      canReview: canReview, pushedToLabel: scope === 'global' ? '超管' : '公司管理员'
    };
  } catch (e) {
    return SKIP('知识沉淀候选保存失败，本次未入库');
  }
}

// v1.8.10：★ 用户直接口述偏好/规则（「记住需求…以后不要一下到顶或到底」）→ 先生成待确认知识沉淀候选，
//   · 权限完全由 OPENID 反查：超管→平台库，公司管理员→本公司库（受上传开关约束），普通用户静默跳过
//   · 不直接写 aiKnowledge，沿用 v1.8.7 的「确认写入 / 忽略」人工确认闭环
async function proposeRule(ev, OPENID, isAdmin, co) {
  const SKIP = function (reason) { return { success: true, skipped: true, reason: reason }; };
  const question = String(ev.question || '').trim().slice(0, 600);
  const principle = String(ev.principle || '').trim().slice(0, 400);
  if (!question && !principle) return SKIP('缺少规则内容，未生成候选');

  // v1.8.11：★ 普通用户也能触发知识沉淀 —— 不直接写库，而是按目标库推送给有权限的管理员：
  //   · 触发公司知识库 → 本公司管理员审；触发平台知识库 → 超管审。
  //   · companyId 只从服务端 myCompany 反查（绝不取前端传值）；scope 只可能是 company / global，绝不进 kbbase（小程序知识库只与商品库互通）。
  //   · 上传开关只在最终「采用写入」时校验，提案阶段不因开关未开把普通用户的触发丢掉。
  // v1.8.20：改由服务端统一路由（超管→平台；公司开关未开启→不推公司、退平台），不再信模型自报 / 前端传的 scopeHint
  const _sw = await getKbSwitch();
  const _routed = resolveLearnScope(isAdmin, co, _sw);
  let scope = _routed.scope, scopeName = _routed.scopeName, companyId = _routed.companyId;
  const originRoleLabel = isAdmin ? '超级管理员' : ((co && co.isManager && co.id) ? '公司管理员' : '普通用户');

  const title = ('【训练沉淀·偏好规则】' + (principle || question).slice(0, 36)).slice(0, 80);
  const content = [
    '【适用场景】每次回答与思考（含配单说明、配单思路、备注与技术问答）',
    '【判断原则】' + (principle || question),
    '【来源原话】' + question,
    '说明：本条为行为/表达偏好，每次回答与思考均需落实；具体型号选择仍以本次需求与商品库事实为准。'
  ].filter(Boolean).join('\n').slice(0, 6000);
  const intentKey = ('rule:' + (principle || question).replace(/[\s,，。；;:：、（）()\-_]/g, '').slice(0, 26)).slice(0, 34);
  const tags = ['训练沉淀', '偏好规则', scope === 'company' ? '公司训练' : '平台训练'];
  try {
    const pending = {
      status: 'pending', scope: scope, companyId: companyId,
      scopeName: scopeName, targetRole: scope === 'global' ? 'super' : 'companyManager',
      title: title, content: content, tags: tags, intentKey: intentKey,
      source: 'chatRuleLearning', memoryKind: 'behavior', trainedBy: OPENID, originBy: OPENID, createdBy: OPENID,
      originRoleLabel: originRoleLabel,
      question: question, principle: principle,
      createdAt: Date.now(), updatedAt: Date.now()
    };
    const res = await addWithEnsure('aiKbPending', pending);
    const canReview = canReviewPending(pending, isAdmin, co);
    return {
      success: true, pending: true, routedToAdmin: true, id: res && res._id,
      scope: scope, scopeName: scopeName, title: title, principle: principle || question,
      canReview: canReview, pushedToLabel: scope === 'global' ? '超管' : '公司管理员'
    };
  } catch (e) {
    return SKIP('规则候选保存失败，本次未入库');
  }
}

// ── v1.8.134：内置配单包全量同步（upsert 当前包 + 清理旧名/旧版本残留）──
//   包内技能改名后按 name upsert 会产生新旧两份 → 这里按 source:'workbuddy_pack' 全量对齐：
//   只保留当前包里的技能名与知识标题，其余旧包条目删除（不动用户自己的内容）。
async function syncWorkbuddyPack(openid) {
  const pack = WB_PACK;
  const now = Date.now();
  let sAdd = 0, sUpd = 0, kAdd = 0, kUpd = 0, sDel = 0, kDel = 0, errs = [];
  try { await ensureCollection('aiSkills'); } catch (e) {}
  const skillNames = {}, kbTitles = {};
  for (let i = 0; i < pack.skills.length; i++) {
    const sk = pack.skills[i];
    skillNames[sk.name] = 1;
    try {
      const ex = await db.collection('aiSkills').where({ name: sk.name }).limit(1).get();
      const row = (ex.data || [])[0];
      const doc = { name: sk.name, desc: sk.desc || '', content: String(sk.content || '').slice(0, 20000),
        tags: sk.tags || [], source: 'workbuddy_pack', packVersion: pack.packVersion,
        enabled: true, visibleRoles: ALL_ROLES.slice(), callableRoles: ALL_ROLES.slice(), updatedAt: now };
      if (row) { await db.collection('aiSkills').doc(row._id).update({ data: doc }); sUpd++; }
      else { await addWithEnsure('aiSkills', Object.assign(doc, { createdAt: now })); sAdd++; }
    } catch (e) { errs.push('skill:' + sk.name + ':' + String((e && e.message) || e).slice(0, 60)); }
  }
  for (let i = 0; i < pack.knowledge.length; i++) {
    const kn = pack.knowledge[i];
    kbTitles[kn.title] = 1;
    try {
      const ex = await db.collection('aiKnowledge').where({ title: kn.title }).limit(1).get();
      const row = (ex.data || [])[0];
      const doc = { title: kn.title, content: String(kn.content || '').slice(0, 20000),
        tags: kn.tags || [], source: 'workbuddy_pack', packVersion: pack.packVersion,
        scope: 'global', companyId: '', visibleRoles: ALL_ROLES.slice(), updatedAt: now };
      if (row) { await db.collection('aiKnowledge').doc(row._id).update({ data: doc }); kUpd++; }
      else { await addWithEnsure('aiKnowledge', Object.assign(doc, { createdBy: openid, createdAt: now })); kAdd++; }
    } catch (e) { errs.push('kb:' + kn.title + ':' + String((e && e.message) || e).slice(0, 60)); }
  }
  // 清理旧包残留（改名/删条后的旧记录）
  try {
    const oldS = await db.collection('aiSkills').where({ source: 'workbuddy_pack' }).limit(100).get();
    for (let i = 0; i < (oldS.data || []).length; i++) {
      const d = oldS.data[i];
      if (d && d._id && !skillNames[d.name]) { try { await db.collection('aiSkills').doc(d._id).remove(); sDel++; } catch (eDS) {} }
    }
  } catch (e) {}
  try {
    const oldK = await db.collection('aiKnowledge').where({ source: 'workbuddy_pack' }).limit(100).get();
    for (let i = 0; i < (oldK.data || []).length; i++) {
      const d = oldK.data[i];
      if (d && d._id && !kbTitles[d.title]) { try { await db.collection('aiKnowledge').doc(d._id).remove(); kDel++; } catch (eDK) {} }
    }
  } catch (e) {}
  try { await bumpKbVersion(); } catch (eBV) {}
  return { success: errs.length === 0, packVersion: pack.packVersion, skillsAdded: sAdd, skillsUpdated: sUpd, knowledgeAdded: kAdd, knowledgeUpdated: kUpd, skillsRemoved: sDel, knowledgeRemoved: kDel, errors: errs.slice(0, 10) };
}

// ── 知识库 ────────────────────────────────────────────────────
async function handleKb(ev, OPENID) {
  const action = ev.action || '';
  const isAdmin = await isSuperAdmin(OPENID);   // v1.6.11：全局知识库只归超管；公司知识库走 co.isManager
  const co = await myCompany(OPENID);

  switch (action) {
    case 'learnFromSwap': { // v1.8.1/v1.8.7：理解替换意图 → 只生成待确认候选，不直接写库
      return await learnFromSwap(ev, OPENID, isAdmin, co);
    }
    case 'confirmLearn': { // v1.8.7：人工确认 / 忽略候选知识沉淀，确认后才写对应权限知识库
      return await confirmLearn(ev, OPENID, isAdmin, co);
    }
    case 'proposeRule': { // v1.8.10/v1.8.11：口述偏好/规则 → 候选推送对应权限管理员审（含普通用户触发）
      return await proposeRule(ev, OPENID, isAdmin, co);
    }
    case 'kbPendingCount': { // v1.8.11：管理员入口数字角标（平台待审 / 公司待审）
      return await kbPendingCount(OPENID, isAdmin, co);
    }
    case 'kbPendingList': { // v1.8.11：待审堆叠卡列表 / 历史记录列表
      return await kbPendingList(ev, OPENID, isAdmin, co);
    }
    case 'kbPendingStatus': { // v1.8.14：提交人聊天卡刷新候选状态（已采用/已丢弃）
      return await kbPendingStatus(ev, OPENID, isAdmin, co);
    }
    const SYN_LIST_MAX = 200;   // v1.8.23：自动学习列表一次最多取 200 条
    // v1.8.24：自动学习总开关 —— config/aiAutoLearn.enabled（缺省 true）。超管可一键关闭/开启：
    //   关闭后 aiChat 不再学新同义叫法、不写学习日志、不生成纠偏候选；已学到的同义组与训练沉淀照常用于配单。
    case 'autoLearnSwitch': {
      if (ev.set !== undefined) {
        if (!isAdmin) return { success: false, errMsg: '仅超级管理员可设置' };
        const allow = !!ev.set;
        try {
          await db.collection('config').doc('aiAutoLearn').set({ data: { enabled: allow, updatedBy: OPENID, updatedAt: Date.now() } });
        } catch (e) {
          try { await db.createCollection('config'); } catch (e2) {}
          await db.collection('config').doc('aiAutoLearn').set({ data: { enabled: allow, updatedBy: OPENID, updatedAt: Date.now() } });
        }
        return { success: true, enabled: allow };
      }
      let on = true;
      try { const r = await db.collection('config').doc('aiAutoLearn').get(); const d = r && r.data; if (d && d.enabled === false) on = false; } catch (e) { on = true; }
      return { success: true, enabled: on };
    }
    // ── v1.8.130：干净基线（仅超管）—— 清空旧知识/规则/技能、导入 WorkBuddy 移交包、关闭自主学习 ──
    case 'cleanBaseStatus': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可查看干净基线' };
      let enabled = false, storedVer = '';
      try { const r = await db.collection('config').doc('aiCleanBase').get(); enabled = !!(r && r.data && r.data.enabled === true); storedVer = (r && r.data && r.data.packVersion) || ''; } catch (e) {}
      // v1.8.134：旧版本内置包自动对齐（如技能改名后旧名残留）—— 有变化才重写，失败不阻塞状态查询
      let autoSync = null;
      if (enabled && storedVer !== WB_PACK.packVersion) {
        try {
          autoSync = await syncWorkbuddyPack(OPENID);
          try { await db.collection('config').doc('aiCleanBase').update({ data: { packVersion: WB_PACK.packVersion, updatedAt: Date.now() } }); } catch (ePU) {}
        } catch (eAS) { autoSync = { success: false, errMsg: String((eAS && eAS.message) || eAS).slice(0, 80) }; }
      }
      const cols = ['aiRules', 'aiKnowledge', 'aiLearnMem', 'aiSynonyms', 'aiSkills', 'aiSkillCandidates', 'aiKbPending', 'aiLearnLog', 'aiRelations', 'aiFailureCase'];
      const counts = {};
      for (let i = 0; i < cols.length; i++) {
        try { const r = await db.collection(cols[i]).count(); counts[cols[i]] = r.total || 0; } catch (e) { counts[cols[i]] = 0; }
      }
      return { success: true, enabled: enabled, packVersion: WB_PACK.packVersion, packSkills: WB_PACK.skills.length, packKnowledge: WB_PACK.knowledge.length, counts: counts, autoSync: autoSync };
    }
    case 'cleanBaseSet': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可设置干净基线' };
      const allow = !!ev.set;
      try {
        await db.collection('config').doc('aiCleanBase').set({ data: { enabled: allow, updatedBy: OPENID, updatedAt: Date.now() } });
      } catch (e) {
        try { await ensureCollection('config'); } catch (e2) {}
        await db.collection('config').doc('aiCleanBase').set({ data: { enabled: allow, updatedBy: OPENID, updatedAt: Date.now() } });
      }
      return { success: true, enabled: allow };
    }
    case 'cleanBaseWipe': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可清空知识规则' };
      if (String(ev.confirm || '') !== '清空全部知识规则') return { success: false, errMsg: '请输入确认口令「清空全部知识规则」后再执行' };
      const cols = ['aiRules', 'aiKnowledge', 'aiLearnMem', 'aiSynonyms', 'aiSkills', 'aiSkillCandidates', 'aiKbPending', 'aiLearnLog', 'aiRelations', 'aiFailureCase', 'aiToolMetrics', 'aiSkillMetrics'];
      const ts = Date.now();
      const backupId = 'aiCleanBackup_' + ts;
      const backup = { at: ts, by: OPENID, confirm: '清空全部知识规则', collections: {}, truncated: false };
      const removed = {};
      // 先全量收集并落盘备份，备份成功后再删除（防止删除中途失败导致不可恢复）
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i];
        let rows = [];
        try { const r = await db.collection(c).limit(100).get(); rows = r.data || []; } catch (e) { rows = []; }
        backup.collections[c] = rows;
        if (rows.length >= 100) backup.truncated = true;
      }
      // 写入已存在的 config 集合（新建集合后立刻写会报 -502005 collection not exists）
      try { await db.collection('config').doc(backupId).set({ data: backup }); }
      catch (eBs) { return { success: false, errMsg: '备份写入失败，已中止清空：' + String((eBs && eBs.message) || eBs).slice(0, 100) }; }
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i];
        const rows = backup.collections[c] || [];
        let n = 0;
        for (let j = 0; j < rows.length; j += 20) {
          const batch = rows.slice(j, j + 20);
          const res = await Promise.all(batch.map(function (d) { return db.collection(c).doc(d._id).remove().then(function () { return 1; }).catch(function () { return 0; }); }));
          n += res.reduce(function (a, b) { return a + b; }, 0);
        }
        removed[c] = n;
      }
      try { await bumpKbVersion(); } catch (eBV) {}
      return { success: true, backupId: backupId, truncated: backup.truncated, removed: removed, totalRemoved: Object.keys(removed).reduce(function (a, k) { return a + removed[k]; }, 0) };
    }
    case 'cleanBaseImport': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可导入内置配单知识技能包' };
      const ret = await syncWorkbuddyPack(OPENID);
      // 记下已对齐的包版本，避免下次打开状态页重复同步
      try { await db.collection('config').doc('aiCleanBase').update({ data: { packVersion: WB_PACK.packVersion, updatedAt: Date.now() } }); } catch (ePV) {}
      return ret;
    }

    // ── v1.8.132：动态价库（仅超管）—— 当日铜/铅价查看、手工设定、刷新 ──
    case 'livePriceStatus': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可查看动态价库' };
      const day = DPRICE.dayKeyCN();
      let rec = null;
      try { const r = await db.collection('config').doc('metalPriceDaily').get(); rec = r && r.data ? r.data : null; } catch (e) { rec = null; }
      let meta = null;
      try { const rm = await db.collection('config').doc('dynPriceMeta').get(); meta = rm && rm.data ? rm.data : null; } catch (e) { meta = null; }
      try { await DPRICE.hydrate({ force: false }); } catch (eH) {}
      const stats = DPRICE.stats();
      const tables = {
        copper: (meta && meta.copper) ? { name: meta.copper.name || '', at: meta.copper.at || 0, models: meta.copper.models || 0, source: 'uploaded' } : { name: '内置价库', at: 0, models: stats.copperModels || 0, source: 'builtin' },
        battery: (meta && meta.battery) ? { name: meta.battery.name || '', at: meta.battery.at || 0, models: meta.battery.models || 0, source: 'uploaded' } : { name: '内置价库', at: 0, models: stats.batteryModels || 0, source: 'builtin' },
      };
      return {
        success: true, date: day,
        copper: rec && rec.date === day && rec.copper != null ? rec.copper : null,
        copperRef: rec && rec.date === day && rec.copperRef != null ? rec.copperRef : null,
        lead: rec && rec.date === day && rec.lead != null ? rec.lead : null,
        leadBand: rec && rec.date === day && rec.leadBand != null ? rec.leadBand : null,
        mode: rec && rec.date === day ? (rec.mode || 'auto') : 'none',
        sourceCopper: rec && rec.date === day ? (rec.sourceCopper || '') : '',
        sourceLead: rec && rec.date === day ? (rec.sourceLead || '') : '',
        updatedAt: rec && rec.date === day ? (rec.updatedAt || null) : null,
        autoCronDay: rec && rec.autoCronDay ? rec.autoCronDay : '',
        autoCronAt: rec && rec.autoCronAt ? rec.autoCronAt : 0,
        productsAt: rec && rec.productsAt ? rec.productsAt : 0,
        autoTryDay: rec && rec.autoTryDay ? rec.autoTryDay : '',
        autoTryAt: rec && rec.autoTryAt ? rec.autoTryAt : 0,
        autoErr: rec && rec.autoErr ? rec.autoErr : '',
        autoSchedule: '10:00',
        autoEnabled: true,
        cnHour: Number(new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(11, 13)),
        tables: tables,
        stats: stats,
      };
    }
    case 'livePriceSet': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可设定当日金属价' };
      const day = DPRICE.dayKeyCN();
      const data = DPRICE.loadPriceData();
      let cur = null;
      try { const r = await db.collection('config').doc('metalPriceDaily').get(); cur = r && r.data ? r.data : null; } catch (e) { cur = null; }
      const valid = function (v) { return v !== null && v !== undefined && v !== '' && isFinite(Number(v)); };
      let copper = null, lead = null;
      if (ev.clear === true) {
        // 恢复自动抓取：保留当日已有值作参考，但改回 auto 模式
        copper = cur && cur.date === day && valid(cur.copper) ? Number(cur.copper) : null;
        lead = cur && cur.date === day && valid(cur.lead) ? Number(cur.lead) : null;
      } else {
        copper = valid(ev.copper) ? Number(ev.copper) : (cur && cur.date === day && valid(cur.copper) ? Number(cur.copper) : null);
        lead = valid(ev.lead) ? Number(ev.lead) : (cur && cur.date === day && valid(cur.lead) ? Number(cur.lead) : null);
      }
      if (copper === null && lead === null) return { success: false, errMsg: '请填写有效的当日 1#铜价或 1#铅价（元/吨）' };
      const rec = {
        date: day,
        copper: copper,
        copperRef: copper !== null ? DPRICE.roundK(copper) : null,
        lead: lead,
        leadBand: lead !== null ? DPRICE.bandOfLead(lead, data) : null,
        sourceCopper: ev.clear === true ? '' : (copper !== null ? '管理员当日设定' : ''),
        sourceLead: ev.clear === true ? '' : (lead !== null ? '管理员当日设定' : ''),
        mode: ev.clear === true ? 'auto' : 'manual',
        autoCronDay: cur && cur.date === day && cur.autoCronDay ? cur.autoCronDay : '',
        autoCronAt: cur && cur.date === day && cur.autoCronAt ? cur.autoCronAt : 0,
        autoErr: '',
        updatedBy: OPENID,
        updatedAt: Date.now(),
      };
      try { await db.collection('config').doc('metalPriceDaily').set({ data: rec }); }
      catch (e) { try { await ensureCollection('config'); await db.collection('config').doc('metalPriceDaily').set({ data: rec }); } catch (e2) { return { success: false, errMsg: '写入当日金属价失败：' + String((e2 && e2.message) || e2).slice(0, 80) }; } }
      // v1.8.135：当日价变了 → 立刻把商品库里网线/电池的三档价同步到今天
      let products = null;
      try { products = await DYNP.apply(db, { downloadFile: cloud.downloadFile }); } catch (ePS) { products = null; }
      if (products && products.ok) { try { await db.collection('config').doc('metalPriceDaily').update({ data: { productsAt: Date.now() } }); } catch (ePU) {} }
      return { success: true, record: rec, products: products };
    }
    case 'livePriceRefresh': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可刷新当日金属价' };
      const live = await DPRICE.getLivePrice({ db: db, forceFetch: true });
      let products = null;
      try { products = await DYNP.apply(db, { live: live, downloadFile: cloud.downloadFile }); } catch (ePS) { products = null; }
      if (products && products.ok) { try { await db.collection('config').doc('metalPriceDaily').update({ data: { productsAt: Date.now() } }); } catch (ePU) {} }
      return { success: !!live.ok, live: live, products: products };
    }
    // v1.8.135：手动把动态价库的网线/电池商品同步进商品库（超管）
    case 'livePriceSyncProducts': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可同步商品' };
      const r = await DYNP.apply(db, { downloadFile: cloud.downloadFile, forceFetch: ev.refresh === true });
      return Object.assign({ success: !!(r && r.ok) }, r || {});
    }
    // v1.8.135：上传供应商原始报价表（小程序端已解析成 JSON 并上传云存储，这里校验后落 meta + 同步商品价格）
    case 'livePriceImport': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可上传价表' };
      const kind = ev.kind === 'battery' ? 'battery' : (ev.kind === 'copper' ? 'copper' : '');
      const fileID = String(ev.fileID || '');
      const name = String(ev.name || '').slice(0, 120);
      if (!kind || !fileID) return { success: false, errMsg: '缺少价表类型或文件' };
      let obj = null;
      try {
        const dv = await cloud.downloadFile({ fileID: fileID });
        obj = JSON.parse(Buffer.from(dv.fileContent).toString('utf8'));
      } catch (e) { return { success: false, errMsg: '价表数据读取失败，请重新上传' }; }
      if (!obj || !Array.isArray(obj.models) || !obj.models.length) return { success: false, errMsg: '价表内容为空，未写入' };
      if (kind === 'copper' && (!Array.isArray(obj.sheets) || !obj.sheets.length)) return { success: false, errMsg: '铜缆价表缺少铜价档结构，未写入' };
      if (kind === 'battery' && (!Array.isArray(obj.bands) || !obj.bands.length)) return { success: false, errMsg: '蓄电池价表缺少铅价档结构，未写入' };
      // 只保留必要字段，避免脏数据入库
      const clean = kind === 'copper'
        ? { source: name || obj.source || '', sheets: obj.sheets, models: obj.models }
        : { source: name || obj.source || '', brand: obj.brand || '力锐斯', category: obj.category || '蓄电池', source_date: obj.source_date || day0(), unit: obj.unit || '元/只', band_width: obj.band_width || 500, bands: obj.bands, series: obj.series || [], models: obj.models };
      let cur = null;
      try { const r = await db.collection('config').doc('dynPriceMeta').get(); cur = r && r.data ? r.data : null; } catch (e) { cur = null; }
      const base = {};
      Object.keys(cur || {}).forEach(function (k) { if (k !== '_id') base[k] = cur[k]; });
      base[kind] = { fileID: fileID, name: name || clean.source || (kind === 'copper' ? '铜缆报价表' : '蓄电池报价表'), at: Date.now(), models: clean.models.length, updatedBy: OPENID };
      base.updatedAt = Date.now();
      try { await db.collection('config').doc('dynPriceMeta').set({ data: base }); }
      catch (e) { try { await ensureCollection('config'); await db.collection('config').doc('dynPriceMeta').set({ data: base }); } catch (e2) { return { success: false, errMsg: '写入价表信息失败：' + String((e2 && e2.message) || e2).slice(0, 80) }; } }
      try { DPRICE.resetOverrideCache(); await DPRICE.hydrate({ force: true }); } catch (eR) {}
      let products = null;
      try { products = await DYNP.apply(db, { downloadFile: cloud.downloadFile }); } catch (ePS) { products = null; }
      return { success: true, kind: kind, models: clean.models.length, sheets: kind === 'copper' ? clean.sheets.length : 0, bands: kind === 'battery' ? clean.bands.length : 0, tableName: base[kind].name, products: products };
    }

    // v1.8.23：★ 自动学习管理 —— 超管查看 / 删除「自动学到的同义叫法 + 学习日志」，
    //   解决「AI 自己学歪了怎么纠偏」：每条学习记录管理员都能删，删后 aiChat 60 秒内（缓存到期）不再使用。
    case 'synList': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可查看' };
      let rows = [];
      try {
        const r = await db.collection('aiSynonyms').orderBy('updatedAt', 'desc').limit(SYN_LIST_MAX).get();
        rows = r.data || [];
      } catch (e) { rows = []; }
      const items = rows.map(function (d) {
        const g = Array.isArray(d.group) ? d.group : [];
        return { id: d._id, _id: d._id, term: String(d.term || ''), group: g, groupText: g.join(' ↔ '), source: d.source || 'auto', count: Number(d.count) || 1, updatedAt: d.updatedAt || 0, timeText: fmtKbTime(d.updatedAt || d.createdAt) };
      });
      return { success: true, items: items, total: items.length };
    }
    case 'synAdd': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可添加' };
      const term = String(ev.term || '').trim().toLowerCase();
      const group = (Array.isArray(ev.group) ? ev.group : String(ev.group || '').split(/[,，、|↔]/)).map(function (x) { return String(x || '').trim().toLowerCase(); }).filter(Boolean).slice(0, 12);
      if (!term || !group.length) return { success: false, errMsg: '请填写标准词与同义词' };
      const merged = [term].concat(group).filter(function (x, i, arr) { return arr.indexOf(x) === i; });
      try {
        const old = (await db.collection('aiSynonyms').where({ term: term }).limit(1).get()).data || [];
        if (old.length) {
          await db.collection('aiSynonyms').doc(old[0]._id).update({ data: { group: merged, source: 'manual', updatedAt: Date.now() } });
          return { success: true, id: old[0]._id, updated: true };
        }
        const res = await addWithEnsure('aiSynonyms', { term: term, group: merged, source: 'manual', count: 1, createdAt: Date.now(), updatedAt: Date.now() });
        return { success: true, id: res && res._id };
      } catch (e) { return { success: false, errMsg: '保存失败' }; }
    }
    case 'synRemove': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可删除' };
      const id = String(ev.id || '').trim();
      if (!id) return { success: false, errMsg: '缺少记录 ID' };
      try { await db.collection('aiSynonyms').doc(id).remove(); return { success: true }; }
      catch (e) { return { success: false, errMsg: '删除失败' }; }
    }
    case 'learnLog': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可查看' };
      let rows = [];
      try {
        const r = await db.collection('aiLearnLog').orderBy('createdAt', 'desc').limit(60).get();
        rows = r.data || [];
      } catch (e) { rows = []; }
      const items = rows.map(function (d) {
        const kind = String(d.kind || '');
        return {
          id: d._id, kind: kind,
          kindLabel: kind === 'synonymLearned' ? '自动学到同义叫法' : (kind === 'trainingUsed' ? '训练沉淀被用到' : (kind === 'correction' ? '纠偏建议' : (kind === 'skillUsed' ? '技能被调用' : (kind === 'skillMiss' ? '技能未生效' : (kind === 'qtyLinkLearned' ? '自动学到数量联动' : (kind === 'relationAuto' ? '自动识别产品关联' : kind)))))),
          text: kind === 'synonymLearned'
            ? (String(d.term || '') + ' ↔ ' + (Array.isArray(d.group) ? d.group.filter(function (x) { return x !== d.term; }).join(' / ') : ''))
            : (String(d.title || '') + (d.question ? '（' + String(d.question).slice(0, 40) + '）' : '')),
          timeText: fmtKbTime(d.createdAt)
        };
      });
      return { success: true, items: items, total: items.length };
    }
    // v1.8.43 / v1.8.48：★ 长期记忆体管理 —— 普通用户只能管理自己的记忆，超管可按人筛选/审核全部
    case 'memLongList': {
      let rows = [];
      try {
        let col = db.collection('aiMemoryLong');
        if (!isAdmin || ev.mine === true) col = col.where({ _openid: String(OPENID || '') });
        else if (ev.openid) col = col.where({ _openid: String(ev.openid) });
        const r = await col.orderBy('updatedAt', 'desc').limit(isAdmin ? 100 : 60).get();
        rows = r.data || [];
      } catch (e) { rows = []; }
      if (ev.status) rows = rows.filter(function (x) { return String(x.status || 'pending') === String(ev.status); });
      const items = rows.map(function (d) {
        return { id: d._id, kind: String(d.kind || 'preference'), text: String(d.text || '').slice(0, 200), status: String(d.status || 'pending'), why: String(d.why || ''), question: String(d.question || '').slice(0, 80), openid: isAdmin ? String(d._openid || '') : undefined, updatedAt: d.updatedAt || 0, timeText: fmtKbTime(d.updatedAt || d.createdAt) };
      });
      return { success: true, items: items, pendingCount: items.filter(function (x) { return x.status === 'pending'; }).length, canReviewAll: isAdmin };
    }
    case 'memLongDecide': {
      const id = String(ev.id || '').trim();
      if (!id) return { success: false, errMsg: '缺少记忆 ID' };
      let old = null;
      try { const g = await db.collection('aiMemoryLong').doc(id).get(); old = g && g.data ? (Array.isArray(g.data) ? g.data[0] : g.data) : null; } catch (e) {}
      if (!old) return { success: false, errMsg: '记忆不存在' };
      if (!isAdmin && String(old._openid || '') !== String(OPENID || '')) return { success: false, errMsg: '只能管理自己的记忆' };
      const approve = ev.approve !== false && ev.approve !== 'false' && ev.approve !== 0;
      try {
        await db.collection('aiMemoryLong').doc(id).update({ data: { status: approve ? 'approved' : 'ignored', reviewedBy: OPENID, reviewedAt: Date.now(), updatedAt: Date.now() } });
        return { success: true, status: approve ? 'approved' : 'ignored' };
      } catch (e) { return { success: false, errMsg: '操作失败' }; }
    }
    case 'kbSwitch': { // v1.6.16：查询 / 设置公司知识库上传开关（仅超管可设）
      if (ev.set !== undefined) {
        if (!isAdmin) return { success: false, errMsg: '仅超级管理员可设置' };
        const allow = !!ev.set;
        try {
          await db.collection('config').doc('aiKbSwitch').set({ data: { allowCompanyUpload: allow, updatedBy: OPENID, updatedAt: Date.now() } });
        } catch (e) {
          try { await db.createCollection('config'); } catch (e2) {}
          await db.collection('config').doc('aiKbSwitch').set({ data: { allowCompanyUpload: allow, updatedBy: OPENID, updatedAt: Date.now() } });
        }
        return { success: true, allowCompanyUpload: allow };
      }
      const sw = await getKbSwitch();
      return { success: true, allowCompanyUpload: sw.allowCompanyUpload };
    }
    case 'list': { // 管理员：全局库；所有人：本公司库（若有）；v1.6.102：kbbase=小程序知识库（与全局库平权，仅超管可管理）
      const scope = (ev.scope === 'company' || ev.scope === 'kbbase') ? ev.scope : 'global';
      // v1.6.81：★ 分页 / 按需 —— 原来 fetchKbAll 一次性把全库读出来（每页 100 条逐页串行），
      //   3000 条就要翻 30 页 → 云函数常常跑 3 秒以上，被客户端硬超时掐断（「响应超时（客户端 3 秒上限）」）。
      //   现在：只取一页（limit + skip 或游标），并可选带 kw 搜索；总数用 count()。
      //   兼容老调用：不传 limit 时默认 60 条（前端滚动到底再加载下一页）。
      const limit = Math.min(200, Math.max(1, Number(ev.limit) || 60));
      const skip = Math.max(0, Number(ev.skip) || 0);
      const kw = String(ev.kw || '').trim();
      const where = scope === 'company' ? { scope: 'company', companyId: (co && co.id) || '__none__' } : { scope: scope };
      if (scope === 'global' || scope === 'kbbase') {
        if (!isAdmin) return { success: false, errMsg: '仅超级管理员可管理' + (scope === 'kbbase' ? '小程序知识库' : '全局知识库') };
      } else if (!co) {
        return { success: true, items: [], total: 0, hasMore: false, kbSwitch: await getKbSwitch() };
      }
      let rows = [];
      let total = 0;
      try {
        const col = db.collection('aiKnowledge');
        // 关键词：标题 / 内容 模糊匹配（db.RegExp 正则），只做「包含」不区分大小写
        let query;
        if (kw) {
          query = col.where(_.and([
            where,
            _.or([
              { title: db.RegExp({ regexp: escRe(kw), options: 'i' }) },
              { content: db.RegExp({ regexp: escRe(kw), options: 'i' }) }
            ])
          ]));
        } else {
          query = col.where(where);
        }
        const q = query.orderBy('_id', 'asc').skip(skip).limit(limit);
        const r = await q.get();
        rows = r.data || [];
        // v1.6.86：★ 总数始终按「条件」count（不受 skip 影响）—— 之前 skip>0 时 total=-1，
        //   前端把 -1 当 total<0 走回退：append ? kbTotal : pageItems.length —— 第 2 页起变成「当前页条数」，
        //   于是「全局条目」永远显示 60（只看到第一页条数），「加载更多（已显示 60 / 60）」也点不动。
        //   现在：首页、后续页都用 query.count() 拿真实总数（count 不走 skip）。
        try { const c = await query.count(); total = (c && c.total) || 0; } catch (eC) { total = rows.length; }
      } catch (e) {
        const msg = String((e && e.message) || '');
        if (/collection not exists|-502005|collection\.get:fail/i.test(msg) || (e && e.errCode === -502005)) {
          await ensureCollection('aiKnowledge');
          rows = []; total = 0;
        } else {
          return { success: false, errMsg: '读取知识库失败：' + msg.slice(0, 100) };
        }
      }
      const out = { success: true, items: rows.map(safeKb), page: { skip: skip, limit: limit, size: rows.length }, hasMore: rows.length >= limit, total: total };
      if (scope === 'company') {
        const sw = await getKbSwitch();
        out.companyName = co.name; out.canEdit = co.isManager && sw.allowCompanyUpload; out.kbSwitch = sw;
      }
      return out;
    }
    case 'add': {
      // v1.6.121：★ 支持 kbbase（小程序知识库）—— 之前只认 company/global，kbbase 被静默当成 global，
      //   在小程序知识库点「增加一条新知识」实际写进了平台知识库 → AI 问时只看平台库，看起来「小程序知识库不调用」。
      const scope = ev.scope === 'company' ? 'company' : (ev.scope === 'kbbase' ? 'kbbase' : 'global');
      const title = String(ev.title || '').trim().slice(0, 80);
      const content = String(ev.content || '').trim();
      const tags = Array.isArray(ev.tags) ? ev.tags.slice(0, 12).map((t) => String(t).slice(0, 20)) : [];
      if (!title || !content) return { success: false, errMsg: '标题和内容必填' };
      if (content.length > 20000) return { success: false, errMsg: '内容过长（≤20000 字）' };
      let companyId = '';
      if (scope === 'company') {
        if (!co) return { success: false, errMsg: '你不在任何公司' };
        if (!co.isManager) return { success: false, errMsg: '仅公司管理员可上传公司知识' };
        if (!(await getKbSwitch()).allowCompanyUpload) return { success: false, errMsg: '公司知识库上传暂未开放，请联系超级管理员开启' };
        companyId = co.id;
      } else if (!isAdmin) {
        return { success: false, errMsg: '仅超级管理员可上传全局知识' };
      }
      const doc = {
        scope: scope, companyId: companyId, title: title, content: content, tags: tags,
        visibleRoles: normVisibleRoles(ev.visibleRoles) || ALL_ROLES.slice(),   // v1.6.18 可见范围（缺省=全员可见）
        createdBy: OPENID, updatedAt: Date.now()
      };
      // v1.8.23：手工录入「【训练沉淀】…」标题的条目 → 自动打训练标签 + memoryKind=training，配单时每次必带
      if (/^【训练沉淀】/.test(title) && doc.tags.indexOf('训练沉淀') < 0) doc.tags = doc.tags.concat(['训练沉淀']);
      if (/^【训练沉淀】/.test(title) && doc.tags.indexOf('训练沉淀') >= 0) doc.memoryKind = 'training';
      // v1.6.43：写入时顺带算一条向量（没有配置 embedding → emb 为 null，检索走关键词）
      const emb = await embedOne(title, content);
      if (emb) doc.emb = emb;
      const res = await addWithEnsure('aiKnowledge', doc);
      try { await bumpKbVersion(); } catch (eBV) {}
      return { success: true, id: res._id, embedded: !!emb };
    }
    case 'addMany': { // v1.6.1 批量导入；权限同 add
      // v1.6.17：不再截断 80 条（原来 slice(0,80) 只导入前 80 条）；一次最多 500 条防超时
      // v1.6.121：支持 kbbase（之前 kbbase 被归一成 global → 小程序知识库批量导入全进了平台库）
      const scope = ev.scope === 'company' ? 'company' : (ev.scope === 'kbbase' ? 'kbbase' : 'global');
      const list = Array.isArray(ev.items) ? ev.items.slice(0, 500) : [];
      if (!list.length) return { success: false, errMsg: '没有可导入的条目' };
      let companyId = '';
      if (scope === 'company') {
        if (!co) return { success: false, errMsg: '你不在任何公司' };
        if (!co.isManager) return { success: false, errMsg: '仅公司管理员可上传公司知识' };
        if (!(await getKbSwitch()).allowCompanyUpload) return { success: false, errMsg: '公司知识库上传暂未开放，请联系超级管理员开启' };
        companyId = co.id;
      } else if (!isAdmin) {
        return { success: false, errMsg: '仅超级管理员可上传全局知识' };
      }
      const now = Date.now();
      let okCount = 0, failCount = 0, skipCount = 0;
      for (let i = 0; i < list.length; i++) {
        const it = list[i] || {};
        const title = String(it.title || '').trim().slice(0, 80);
        const content = String(it.content || '').trim();
        const tags = Array.isArray(it.tags) ? it.tags.slice(0, 12).map((t) => String(t).slice(0, 20)) : [];
        if (!title || !content) { skipCount++; continue; }
        // 去重：同 scope 下同标题已存在 → 跳过（避免重复导入）
        try {
          const dup = await db.collection('aiKnowledge').where({ scope: scope, companyId: companyId, title: title }).limit(1).count();
          if ((dup.total || 0) > 0) { skipCount++; continue; }
        } catch (e) { /* 查询失败照常写入 */ }
        try {
          const _docMany = { scope: scope, companyId: companyId, title: title, content: content.slice(0, 20000), tags: tags,
              visibleRoles: normVisibleRoles(it.visibleRoles) || ALL_ROLES.slice(), createdBy: OPENID, updatedAt: now };
          if (/^【训练沉淀】/.test(title)) { if (_docMany.tags.indexOf('训练沉淀') < 0) _docMany.tags = _docMany.tags.concat(['训练沉淀']); _docMany.memoryKind = 'training'; }
          await addWithEnsure('aiKnowledge', { data: _docMany });
          okCount++;
        } catch (e2) { failCount++; }
      }
      try { if (okCount > 0) await bumpKbVersion(); } catch (eBV2) {}
      return { success: true, added: okCount, skipped: skipCount, failed: failCount, total: list.length };
    }
    case 'update': {
      const id = String(ev.id || '');
      const it = await getKb(id);
      if (!it) return { success: false, errMsg: '条目不存在' };
      if (!(await canEditKb(it, OPENID, isAdmin, co))) return { success: false, errMsg: '无权限编辑该条目' };
      const patch = { updatedAt: Date.now() };
      if (ev.title !== undefined) patch.title = String(ev.title).trim().slice(0, 80);
      if (ev.content !== undefined) patch.content = String(ev.content).trim().slice(0, 20000);
      if (ev.tags !== undefined) patch.tags = Array.isArray(ev.tags) ? ev.tags.slice(0, 12) : [];
      if (ev.visibleRoles !== undefined) patch.visibleRoles = normVisibleRoles(ev.visibleRoles) || ALL_ROLES.slice();   // v1.6.18
      // v1.8.23：标题带【训练沉淀】→ memoryKind=training（配单每次必带）；去掉标题前缀则取消
      if (patch.title !== undefined) {
        if (/^【训练沉淀】/.test(patch.title)) patch.memoryKind = 'training';
        else if (String(it.memoryKind || '') === 'training') patch.memoryKind = '';
      }
      // v1.6.43：标题/内容变更 → 重算向量（失败保留旧向量不影响编辑）
      if (patch.title !== undefined || patch.content !== undefined) {
        const emb2 = await embedOne(patch.title !== undefined ? patch.title : it.title, patch.content !== undefined ? patch.content : it.content);
        if (emb2) patch.emb = emb2;
      }
      await db.collection('aiKnowledge').doc(id).update({ data: patch });
      try { await bumpKbVersion(); } catch (eBV3) {}
      return { success: true };
    }
    // ── v1.6.43：embedding（语义检索）配置：get / save / test / reembed ──
    case 'getEmbed': {
      const e = await getEmbedConfig();
      return { success: true, provider: e.provider, model: e.model, baseUrl: e.baseUrl || '', hasKey: !!e.hasKey, enabled: !!e.enabled, fallbackFrom: e.fallbackFrom || '', isSuper: isAdmin };
    }
    case 'saveEmbed': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可配置语义检索（embedding）' };
      const provider = String(ev.provider || 'qwen');
      const model = String(ev.model || '');
      const baseUrl = String(ev.baseUrl || '').trim();
      const apiKey = ev.apiKey ? String(ev.apiKey) : '';
      if (!model) return { success: false, errMsg: '请填写 embedding 模型名' };
      if (!apiKey) {
        // 没填新 key：若已有配置则保留旧 key
        const cur = await getEmbedConfig();
        if (!cur.hasKey || cur.fallbackFrom) return { success: false, errMsg: '请填写 API Key（DeepSeek 不提供 embedding，需另配通义/智谱的 Key）' };
      }
      const data = { provider: provider, model: model, baseUrl: baseUrl, enabled: true, updatedBy: OPENID, updatedAt: Date.now() };
      if (apiKey) data.apiKey = crypto.encrypt(apiKey);
      try {
        await db.collection('config').doc(EMB_DOC).set({ data: data });
      } catch (e) {
        try { await db.createCollection('config'); } catch (e2) {}
        await db.collection('config').doc(EMB_DOC).set({ data: data });
      }
      return { success: true };
    }
    case 'testEmbed': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可测试' };
      const e = await getEmbedConfig();
      const cfgE = { provider: String(ev.provider || e.provider || 'qwen'), model: String(ev.model || e.model || ''), baseUrl: String(ev.baseUrl || '').trim() || e.baseUrl || '', apiKey: ev.apiKey ? String(ev.apiKey) : e.apiKey };
      if (!cfgE.apiKey) return { success: true, ok: false, errMsg: '未配置 API Key' };
      try {
        const t0 = Date.now();
        const rr = await _embed.callEmbeddings(cfgE, ['订单报价 embedding 连通性测试']);
        return { success: true, ok: true, ms: Date.now() - t0, dim: (rr.vectors && rr.vectors[0] && rr.vectors[0].length) || 0 };
      } catch (err) { return { success: true, ok: false, errMsg: String((err && err.message) || err).slice(0, 200) }; }
    }
    case 'embedDiag': {
      if (!isAdmin) return { success: false, errMsg: '仅超级管理员可查看' };
      const e = await getEmbedConfig();
      // 知识库条目总数 / 带向量条数（分批 count，避免全表读）
      let total = 0, withEmb = 0;
      try { const c1 = await db.collection('aiKnowledge').count(); total = c1.total || 0; } catch (e1) {}
      try {
        const c2 = await db.collection('aiKnowledge').where({ emb: _.neq(null) }).count();
        withEmb = c2.total || 0;
      } catch (e2) {
        // 老数据里 emb 字段可能不存在（不是 null）→ 再按 exists 试一次
        try { const c3 = await db.collection('aiKnowledge').where({ emb: _.exists(true) }).count(); withEmb = c3.total || 0; } catch (e3) {}
      }
      // 上次 AI 配单检索有没有走语义（aiTasks 里最新一条 result.embUsed）
      let lastEmbUsed = null;
      try {
        const tr = await db.collection('aiTasks').orderBy('createdAt', 'desc').limit(5).get();
        for (let i = 0; i < (tr.data || []).length; i++) {
          const t = tr.data[i];
          if (t && t.result && t.status === 'done') { lastEmbUsed = (t.result.embUsed === true); break; }
        }
      } catch (e4) {}
      return {
        success: true, hasKey: !!e.hasKey, enabled: !!e.enabled, provider: e.provider || '', model: e.model || '',
        fallbackFrom: e.fallbackFrom || '', kbTotal: total, kbWithEmb: withEmb, lastEmbUsed: lastEmbUsed
      };
    }
    // v1.6.122：★ 补向量改为「任务模式」—— 之前一次同步跑 20 条、每条调一次外部 embedding API，
    //   20 次网络往返必然超过客户端 3 秒上限 → 点「为老知识补向量」直接报「超时 3 秒」。
    //   现在：不带 taskId = 建任务立刻返回（毫秒级）；带 taskId = 推进一小片（≤2.2 秒 / 10 条，在 3 秒内返回）；
    //   前端每 1.2 秒轮询 reembedPoll（只读进度，毫秒级）。
    case 'reembedAll': {
      const taskId = String(ev.taskId || '');
      // ① 首次：校验 + 建任务，立刻返回
      if (!taskId) {
        if (!isAdmin) return { success: false, errMsg: '仅超级管理员可操作' };
        const e0 = await getEmbedConfig();
        if (!e0.hasKey || !e0.apiKey) return { success: false, errMsg: '请先配置 embedding API Key' };
        if (e0.fallbackFrom) return { success: false, errMsg: '当前只是回退平台模型的 Key，请先单独配置 embedding（通义/智谱）再补向量' };
        if (!e0.enabled) return { success: false, errMsg: '语义检索处于关闭状态' };
        let remain = 0;
        try {
          const c1 = await db.collection('aiKnowledge').where({ emb: _.exists(false) }).count();
          remain = (c1 && c1.total) || 0;
          if (!remain) { const c2 = await db.collection('aiKnowledge').where({ emb: _.eq(null) }).count(); remain = (c2 && c2.total) || 0; }
        } catch (eC) { remain = 0; }
        if (!remain) return { success: true, done: 0, fail: 0, remain: 0, finished: true };
        try {
          const r = await db.collection('aiTasks').add({ data: {
            _openid: OPENID, kind: 'kbReembed', status: 'running',
            payload: {}, cursor: '', createdBy: 'reembedAll-v122',
            progress: { done: 0, fail: 0, remain: remain, processed: 0 },
            createdAt: Date.now(), updatedAt: Date.now()
          } });
          return { success: true, taskId: r._id, done: 0, fail: 0, remain: remain, finished: false, task: true };
        } catch (e) {
          const msg0 = String((e && e.message) || e);
          if (/collection not exists|-502005|not exist/i.test(msg0)) {
            try { await db.createCollection('aiTasks'); } catch (eC0) {}
            try {
              const r2 = await db.collection('aiTasks').add({ data: {
                _openid: OPENID, kind: 'kbReembed', status: 'running',
                payload: {}, cursor: '', createdBy: 'reembedAll-v122',
                progress: { done: 0, fail: 0, remain: remain, processed: 0 },
                createdAt: Date.now(), updatedAt: Date.now()
              } });
              return { success: true, taskId: r2._id, done: 0, fail: 0, remain: remain, finished: false, task: true };
            } catch (e2) {}
          }
          return { success: false, errMsg: '创建补向量任务失败：' + msg0.slice(0, 60) };
        }
      }
      // ② 推进一片（带 taskId）：≤2.2 秒 / ≤10 条
      const t0 = Date.now();
      let t = null;
      try { const tr = await db.collection('aiTasks').doc(taskId).get(); t = tr && tr.data ? (Array.isArray(tr.data) ? tr.data[0] : tr.data) : null; } catch (e) { t = null; }
      if (!t) return { success: true, taskId: taskId, done: 0, fail: 0, remain: 0, finished: true };
      if (String(t._openid || '') !== OPENID) return { success: false, errMsg: '无权操作该任务' };
      if (t.status === 'done') { const pr0 = t.progress || {}; return { success: true, taskId: taskId, done: 0, fail: 0, remain: 0, processed: 0, finished: true, totalDone: pr0.done || 0, totalFail: pr0.fail || 0 }; }
      const e = await getEmbedConfig();
      if (!e.hasKey || !e.apiKey || !e.enabled || e.fallbackFrom) {
        await db.collection('aiTasks').doc(taskId).update({ data: { status: 'error', error: 'embedding 配置不可用', updatedAt: Date.now() } }).catch(function () {});
        return { success: false, errMsg: 'embedding 配置不可用' };
      }
      const pr = t.progress || {};
      let totalDone = Number(pr.done) || 0, totalFail = Number(pr.fail) || 0, removedNow = 0;
      let cursor = String(t.cursor || '');
      let processed = 0, finished = false;
      try {
        while (processed < 10 && Date.now() - t0 < 2200) {
          // 不用 _.or 跨字段（云开发 command.or 不支持两个不同字段）→ 分两次查后合并（按 _id 去重，_id 升序）
          const w1 = cursor ? { _id: _.gt(cursor), emb: _.exists(false) } : { emb: _.exists(false) };
          const w2 = cursor ? { _id: _.gt(cursor), emb: _.eq(null) } : { emb: _.eq(null) };
          let rows = [];
          try {
            const rA = await db.collection('aiKnowledge').where(w1).orderBy('_id', 'asc').limit(20).get();
            const rB = await db.collection('aiKnowledge').where(w2).orderBy('_id', 'asc').limit(20).get();
            const seen = {};
            (rA.data || []).concat(rB.data || []).forEach(function (x) { if (x && x._id && !seen[x._id]) { seen[x._id] = 1; rows.push(x); } });
            rows.sort(function (a, b) { return String(a._id) < String(b._id) ? -1 : 1; });
            rows = rows.slice(0, 20);
          } catch (eR) { break; }
          if (!rows.length) { finished = true; break; }
          for (let i = 0; i < rows.length; i++) {
            if (processed >= 10 || Date.now() - t0 > 2200) break;
            const it = rows[i];
            if (!it || !it._id) continue;
            processed++;
            const txt = String((it.title || '') + '\n' + (it.content || '')).slice(0, 2000);
            try {
              const rr2 = await _embed.callEmbeddings(e, [txt]);
              const v = rr2.vectors && rr2.vectors[0];
              if (v && v.length) { await db.collection('aiKnowledge').doc(it._id).update({ data: { emb: v, embAt: Date.now() } }); totalDone++; }
              else totalFail++;
            } catch (e3) { totalFail++; }
            cursor = it._id;
          }
          if (rows.length < 20) { finished = true; break; }
        }
      } catch (e) {}
      let remain = 0;
      try {
        let c1 = 0, c2 = 0;
        try { const cc1 = await db.collection('aiKnowledge').where({ emb: _.exists(false) }).count(); c1 = (cc1 && cc1.total) || 0; } catch (e41) {}
        try { const cc2 = await db.collection('aiKnowledge').where({ emb: _.eq(null) }).count(); c2 = (cc2 && cc2.total) || 0; } catch (e42) {}
        remain = c1 + c2;
      } catch (e4) {}
      if (remain <= 0) finished = true;
      try {
        await db.collection('aiTasks').doc(taskId).update({ data: {
          cursor: cursor, 'progress.done': totalDone, 'progress.fail': totalFail, 'progress.remain': remain, 'progress.processed': (Number(pr.processed) || 0) + processed,
          status: finished ? 'done' : 'running', lastBeat: Date.now(), updatedAt: Date.now()
        } });
      } catch (e) {}
      return { success: true, taskId: taskId, done: processed - 0, fail: 0, remain: remain, processed: processed, totalDone: totalDone, totalFail: totalFail, finished: finished };
    }
    // v1.6.122：补向量「查进度」（只读任务文档，毫秒级）
    case 'reembedPoll': {
      const taskId = String(ev.taskId || '');
      if (!taskId) return { success: false, errMsg: '缺少 taskId' };
      let t = null;
      try { const tr = await db.collection('aiTasks').doc(taskId).get(); t = tr && tr.data ? (Array.isArray(tr.data) ? tr.data[0] : tr.data) : null; } catch (e) { t = null; }
      if (!t) return { success: true, status: 'missing', finished: true, done: 0, remain: 0 };
      const pr = t.progress || {};
      return { success: true, status: t.status || 'running', finished: t.status === 'done' || t.status === 'error', done: Number(pr.done) || 0, fail: Number(pr.fail) || 0, remain: Number(pr.remain) || 0, errMsg: t.error || '' };
    }
    case 'remove': {
      const id = String(ev.id || '');
      const it = await getKb(id);
      if (!it) return { success: false, errMsg: '条目不存在' };
      if (!(await canEditKb(it, OPENID, isAdmin, co))) return { success: false, errMsg: '无权限删除该条目' };
      await db.collection('aiKnowledge').doc(id).remove();
      try { await bumpKbVersion(); } catch (eBV4) {}
      return { success: true };
    }
    // v1.6.112：批量按 id 删除（多选删除用；一次最多 50 条，逐条校验权限）
    // v1.6.118：★ removeMany 改为「后台任务」—— 之前一次同步逐条删 50 条（每次 getKb + canEditKb + remove ≈ 4 次往返 × 50）
    //   必然超过 3 秒客户端上限 → 每次只删掉 10 条左右就断开（用户反馈「选 60 只能删掉 10」）。
    //   现在：只建任务（kind='kbBulkIds'，毫秒级返回 taskId），真正删除由 aiChat 定时触发器每片 500 条推进，
    //   前端轮询 kbCleanPoll 看进度（与按关键词清理同一套）。
    case 'removeMany': {
      const taskId = String(ev.taskId || '');
      // ① 首次：校验 + 建任务，立刻返回（不删任何东西）
      if (!taskId) {
        const ids = Array.isArray(ev.ids) ? ev.ids.slice(0, 2000).map(String).filter(Boolean) : [];
        if (!ids.length) return { success: false, errMsg: '没有要删除的条目' };
        // 校验权限：每个条目要能编辑（逐条 getKb 太多 → 抽 5 条抽样校验 + 全量在删除时逐条 canEditKb）
        for (let i = 0; i < Math.min(ids.length, 5); i++) {
          const it = await getKb(ids[i]);
          if (it && !(await canEditKb(it, OPENID, isAdmin, co))) return { success: false, errMsg: '无权限删除其中部分条目' };
        }
        try {
          const r = await db.collection('aiTasks').add({ data: {
            _openid: OPENID, kind: 'kbBulkIds', status: 'running',
            payload: { ids: ids, companyId: co ? co.id : '' },
            progress: { removed: 0, done: false, state: 'cleaning' },
            cursor: 0,             // 已处理到的下标（ids 分批用下标推进，不用 _id 游标）
            createdBy: 'kbBulkIds-v118',
            createdAt: Date.now(), updatedAt: Date.now()
          } });
          return { success: true, taskId: r._id, removed: 0, done: false, cloud: true, pending: ids.length };
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (/collection not exists|-502005|not exist/i.test(msg) || (e && e.errCode === -502005)) {
            try { await db.createCollection('aiTasks'); } catch (eC) {}
            try {
              const r2 = await db.collection('aiTasks').add({ data: {
                _openid: OPENID, kind: 'kbBulkIds', status: 'running',
                payload: { ids: ids, companyId: co ? co.id : '' },
                progress: { removed: 0, done: false, state: 'cleaning' },
                cursor: 0, createdBy: 'kbBulkIds-v118',
                createdAt: Date.now(), updatedAt: Date.now()
              } });
              return { success: true, taskId: r2._id, removed: 0, done: false, cloud: true, pending: ids.length };
            } catch (e2) {}
          }
          return { success: false, errMsg: '创建删除任务失败：' + msg.slice(0, 60) };
        }
      }
      // ② 推进一片（带 taskId）：2.2 秒 / 25 条（兜底；主力是 aiChat 定时器每片 500 条）
      const t0 = Date.now();
      let t = null;
      try { const tr = await db.collection('aiTasks').doc(taskId).get(); t = tr && tr.data ? (Array.isArray(tr.data) ? tr.data[0] : tr.data) : null; } catch (e) { t = null; }
      if (!t) return { success: true, taskId: taskId, removed: 0, done: true };
      if (String(t._openid || '') !== OPENID) return { success: false, errMsg: '无权操作该任务' };
      if (t.status === 'done' || t.status === 'canceled') return { success: true, taskId: taskId, removed: 0, totalRemoved: (t.progress && t.progress.removed) || 0, done: true, status: t.status };
      const ids = (t.payload && t.payload.ids) || [];
      let idx = Number(t.cursor) || 0;
      const pr = t.progress || {};
      let removedTotal = Number(pr.removed) || 0, removedNow = 0;
      for (; idx < ids.length; idx++) {
        if (removedNow >= 25 || Date.now() - t0 > 2200) break;
        try {
          const it = await getKb(ids[idx]);
          if (it && (await canEditKb(it, OPENID, isAdmin, co))) { await db.collection('aiKnowledge').doc(ids[idx]).remove(); removedNow++; removedTotal++; }
        } catch (e) {}
      }
      const finished = idx >= ids.length;
      try {
        await db.collection('aiTasks').doc(taskId).update({ data: {
          cursor: idx, 'progress.removed': removedTotal, 'progress.done': !!finished,
          status: finished ? 'done' : 'running', updatedAt: Date.now()
        } });
      } catch (e) {}
      return { success: true, taskId: taskId, removed: removedNow, totalRemoved: removedTotal, done: !!finished };
    }
    // v1.6.112：★ 按关键词整批清理（如「把某个文件上传产生的旧条目全删掉」）——
    //   在 scope 内按标题/内容包含 kw 的条目匹配，最多删 max 条（默认 100，循环调用直到 remaining=0）。
    //   权限：global/kbbase 仅超管；company 仅本公司管理员（还要求上传开关开着，与编辑同口径）。
    // v1.6.115：★★ 批量清理「提到云端」—— 不再由前端一次一次打 3 秒的推进调用（几千条 = 几百次 3 秒网
    //   络往返，慢得像卡死，还怕中途断）。现在：只建任务就返回（毫秒级）；真正的删除在 aiChat 定时触发器
    //   里每 20 秒自己推一片（不依赖前端在线），前端轮询 kbCleanPoll 看进度（progress.removed / done）。
    //   同时保留「带 taskId 推进一片」的同步入口：给前端一个「立即执行一次（8 秒预算）」兜底，定时器没跑时也能推进。
    case 'removeByKeyword': {
      const taskId = String(ev.taskId || '');
      // ① 首次（没有 taskId）：校验权限、建任务文档，立刻返回
      if (!taskId) {
        const scope = ev.scope === 'company' ? 'company' : (ev.scope === 'kbbase' ? 'kbbase' : 'global');
        const kw = String(ev.kw || '').trim();
        if (!kw) return { success: false, errMsg: '请填写要匹配的关键词（如型号前缀或文件名片段）' };
        if (scope === 'company') {
          if (!co) return { success: false, errMsg: '你不在任何公司' };
          if (!co.isManager) return { success: false, errMsg: '仅公司管理员可操作' };
          if (!(await getKbSwitch()).allowCompanyUpload) return { success: false, errMsg: '公司知识库上传暂未开放' };
        } else if (!isAdmin) return { success: false, errMsg: '仅超级管理员可操作' };
        try {
          const r = await db.collection('aiTasks').add({ data: {
            _openid: OPENID, kind: 'kbBulkClean', status: 'running',
            payload: { scope: scope, kw: kw, companyId: scope === 'company' ? co.id : '' },
            progress: { removed: 0, done: false, state: 'cleaning' },
            cursor: '',          // 上一批最后一条 _id（游标翻页，不用 skip，删了也不漏）
            createdBy: 'kbBulkClean-v116',
            createdAt: Date.now(), updatedAt: Date.now()
          } });
          return { success: true, taskId: r._id, removed: 0, done: false, cloud: true };
        } catch (e) {
          const msg = String((e && e.message) || e);
          // v1.6.116：集合不存在 → 建一次再试（aiTasks 由 aiChat 先建，但老环境可能没有）
          if (/collection not exists|-502005|not exist/i.test(msg) || (e && e.errCode === -502005)) {
            try { await db.createCollection('aiTasks'); } catch (eC) {}
            try {
              const r2 = await db.collection('aiTasks').add({ data: {
                _openid: OPENID, kind: 'kbBulkClean', status: 'running',
                payload: { scope: scope, kw: kw, companyId: scope === 'company' ? co.id : '' },
                progress: { removed: 0, done: false, state: 'cleaning' },
                cursor: '', createdBy: 'kbBulkClean-v116',
                createdAt: Date.now(), updatedAt: Date.now()
              } });
              return { success: true, taskId: r2._id, removed: 0, done: false, cloud: true };
            } catch (e2) {}
          }
          return { success: false, errMsg: '创建清理任务失败：' + msg.slice(0, 60) };
        }
      }
      // ② 推进（带 taskId）：兜底用 —— 最多 2.2 秒 / 删 ≤40 条（必须在客户端 3 秒上限内返回；主力是 aiChat 定时器每片 500 条）
      const t0 = Date.now();
      let t = null;
      try { const tr = await db.collection('aiTasks').doc(taskId).get(); t = tr && tr.data ? (Array.isArray(tr.data) ? tr.data[0] : tr.data) : null; } catch (e) { t = null; }
      if (!t) return { success: true, taskId: taskId, removed: 0, done: true };
      if (String(t._openid || '') !== OPENID) return { success: false, errMsg: '无权操作该任务' };
      if (t.status === 'done') return { success: true, taskId: taskId, removed: 0, totalRemoved: (t.progress && t.progress.removed) || 0, done: true };
      const payload = t.payload || {};
      const scope = payload.scope || 'global';
      const kw = String(payload.kw || '');
      const re = new RegExp(escRe(kw), 'i');
      const baseWhere = scope === 'company' ? { scope: 'company', companyId: payload.companyId || '' } : { scope: scope };
      let cursor = String(t.cursor || '');
      const pr = t.progress || {};
      let removedTotal = Number(pr.removed) || 0;
      let removedNow = 0;
      let finished = false;
      try {
        while (removedNow < 40 && Date.now() - t0 < 2200) {
          const w = Object.assign({}, baseWhere);
          if (cursor) w._id = _.gt(cursor);
          let rows = [];
          try { const r = await db.collection('aiKnowledge').where(w).orderBy('_id', 'asc').limit(100).get(); rows = r.data || []; } catch (e) { break; }
          if (!rows.length) { finished = true; break; }
          for (let i = 0; i < rows.length; i++) {
            if (Date.now() - t0 > 2200 || removedNow >= 40) break;
            const it = rows[i];
            if (!it || !it._id) continue;
            const hit = re.test(String(it.title || '')) || re.test(String(it.content || '')) || (Array.isArray(it.tags) && it.tags.some(function (x) { return re.test(String(x)); }));
            if (!hit) continue;
            try { await db.collection('aiKnowledge').doc(it._id).remove(); removedNow++; removedTotal++; } catch (e2) {}
          }
          cursor = rows[rows.length - 1]._id || '';
          if (rows.length < 100) { finished = true; break; }
        }
      } catch (e) { /* 中途异常：保留已删，下一轮继续 */ }
      try {
        await db.collection('aiTasks').doc(taskId).update({ data: {
          cursor: cursor, 'progress.removed': removedTotal, 'progress.done': !!finished,
          status: finished ? 'done' : 'running', updatedAt: Date.now()
        } });
      } catch (e) {}
      return { success: true, taskId: taskId, removed: removedNow, totalRemoved: removedTotal, done: !!finished };
    }
    // v1.6.117：★ 停止批量清理 —— 把任务标成 canceled（定时器下一片开始前会检查，不再删）；
    //   已经删掉的条目不可恢复，这里只保证「不再继续删」。权限：仅任务创建者本人或超管。
    case 'kbCleanStop': {
      const taskId = String(ev.taskId || '');
      if (!taskId) return { success: false, errMsg: '缺少 taskId' };
      let t = null;
      try { const tr = await db.collection('aiTasks').doc(taskId).get(); t = tr && tr.data ? (Array.isArray(tr.data) ? tr.data[0] : tr.data) : null; } catch (e) { t = null; }
      if (!t) return { success: true, status: 'missing', done: true };
      const owner = String(t._openid || '');
      if (owner !== OPENID && !isAdmin) return { success: false, errMsg: '无权停止该任务' };
      if (t.status === 'done' || t.status === 'canceled') {
        return { success: true, status: t.status, removed: (t.progress && t.progress.removed) || 0, done: true };
      }
      await db.collection('aiTasks').doc(taskId).update({ data: {
        status: 'canceled', canceledAt: Date.now(), updatedAt: Date.now()
      } });
      return { success: true, status: 'canceled', removed: (t.progress && t.progress.removed) || 0, done: true };
    }
    // v1.6.115：批量清理「查进度」—— 只读任务文档，毫秒级，不删任何东西（前端轮询用）
    case 'kbCleanPoll': {
      const taskId = String(ev.taskId || '');
      if (!taskId) return { success: false, errMsg: '缺少 taskId' };
      let t = null;
      try { const tr = await db.collection('aiTasks').doc(taskId).get(); t = tr && tr.data ? (Array.isArray(tr.data) ? tr.data[0] : tr.data) : null; } catch (e) { t = null; }
      if (!t) return { success: true, status: 'missing', progress: { removed: 0 }, done: false };
      // v1.6.119：★ 带 push=1 时顺带推进一小片（≤2.2 秒 / 40 条）—— 不依赖定时触发器，
      //   前端每 2 秒轮询一次，进度就能往前涨；定时器只是加速（每片 500 条）。
      if (ev.push && String(t._openid || '') === OPENID && t.status !== 'done' && t.status !== 'canceled') {
        try {
          const kind = String(t.kind || '');
          const p0 = Date.now();
          const payload = t.payload || {};
          if (kind === 'kbBulkClean') {
            const kw = String(payload.kw || '');
            const re = new RegExp(escRe(kw), 'i');
            const scope = payload.scope || 'global';
            const baseWhere = scope === 'company' ? { scope: 'company', companyId: payload.companyId || '' } : { scope: scope };
            let cursor = String(t.cursor || '');
            let removedNow = 0;
            const pr0 = t.progress || {};
            let removedTotal = Number(pr0.removed) || 0;
            let finished = false;
            while (removedNow < 40 && Date.now() - p0 < 2200) {
              const w = Object.assign({}, baseWhere);
              if (cursor) w._id = _.gt(cursor);
              let rows = [];
              try { const rr = await db.collection('aiKnowledge').where(w).orderBy('_id', 'asc').limit(100).get(); rows = rr.data || []; } catch (eR) { break; }
              if (!rows.length) { finished = true; break; }
              for (let i = 0; i < rows.length; i++) {
                if (Date.now() - p0 > 2200 || removedNow >= 40) break;
                const it = rows[i];
                if (!it || !it._id) continue;
                const hit = re.test(String(it.title || '')) || re.test(String(it.content || '')) || (Array.isArray(it.tags) && it.tags.some(function (x) { return re.test(String(x)); }));
                if (!hit) continue;
                try { await db.collection('aiKnowledge').doc(it._id).remove(); removedNow++; removedTotal++; } catch (e2) {}
              }
              cursor = rows[rows.length - 1]._id || '';
              if (rows.length < 100) { finished = true; break; }
            }
            await db.collection('aiTasks').doc(taskId).update({ data: {
              cursor: cursor, 'progress.removed': removedTotal, 'progress.done': !!finished,
              status: finished ? 'done' : 'running', updatedAt: Date.now()
            } }).catch(function () {});
            t = Object.assign({}, t, { cursor: cursor, status: finished ? 'done' : 'running', progress: Object.assign({}, pr0, { removed: removedTotal, done: !!finished }) });
          } else if (kind === 'kbBulkIds') {
            const ids = (payload.ids || []);
            let idx = Number(t.cursor) || 0;
            const pr0 = t.progress || {};
            let removedTotal = Number(pr0.removed) || 0, removedNow = 0;
            for (; idx < ids.length; idx++) {
              if (removedNow >= 40 || Date.now() - p0 > 2200) break;
              const id = String(ids[idx] || '');
              if (!id) continue;
              try { await db.collection('aiKnowledge').doc(id).remove(); removedNow++; removedTotal++; } catch (eRm) {}
            }
            const finished = idx >= ids.length;
            await db.collection('aiTasks').doc(taskId).update({ data: {
              cursor: idx, 'progress.removed': removedTotal, 'progress.done': !!finished,
              status: finished ? 'done' : 'running', updatedAt: Date.now()
            } }).catch(function () {});
            t = Object.assign({}, t, { cursor: idx, status: finished ? 'done' : 'running', progress: Object.assign({}, pr0, { removed: removedTotal, done: !!finished }) });
          }
        } catch (ePush) {}
      }
      if (String(t._openid || '') !== OPENID) return { success: false, errMsg: '无权查看该任务' };
      const pr = t.progress || {};
      // v1.6.117：canceled（用户点了停止）也视作「已结束」，status 原样回传方便前端区分文案
      const isDone = t.status === 'done' || t.status === 'canceled' || !!pr.done;
      const stOut = t.status === 'canceled' ? 'canceled' : (t.status === 'done' || !!pr.done ? 'done' : (t.status || 'running'));
      return { success: true, status: stOut, done: isDone, progress: { removed: Number(pr.removed) || 0, done: !!pr.done }, errMsg: t.error || '' };
    }
    case 'count': { // 首页/设置页显示条数（不泄露别家内容）
      // v1.6.76：不再把查询异常静默吞成 0 —— 失败返回 success:false + errMsg，界面能区分「真 0 条」和「查失败了」
      let gTotal = 0, cTotal = 0, gErr = '', cErr = '';
      try {
        const g = await db.collection('aiKnowledge').where({ scope: 'global' }).count();
        gTotal = (g && g.total) || 0;
      } catch (e) {
        const msg = String((e && e.message) || e || '');
        if (/collection not exist|-502005/i.test(msg) || (e && e.errCode === -502005)) { try { await ensureCollection('aiKnowledge'); } catch (e2) {} gErr = '集合尚未创建（暂无条目）'; }
        else gErr = msg.slice(0, 120);
      }
      if (co) {
        try {
          const cr = await db.collection('aiKnowledge').where({ scope: 'company', companyId: co.id }).count();
          cTotal = (cr && cr.total) || 0;
        } catch (e) {
          cErr = String((e && e.message) || e).slice(0, 120);
        }
      }
      let bTotal = 0;
      try { const b = await db.collection('aiKnowledge').where({ scope: 'kbbase' }).count(); bTotal = (b && b.total) || 0; } catch (eB) { bTotal = 0; }
      return { success: true, globalCount: gTotal, companyCount: cTotal, kbbaseCount: bTotal, error: gErr || cErr || '' };
    }
    default:
      return { success: false, errMsg: '未知操作' };
  }
}

// v1.6.16：知识库全量读取（分页，不再限制 200/300 条 —— 限制条数会让配单召回不全、结果不准）
// 云数据库单次 get 上限 100 条，按 _id 升序翻页把所有条目读全。
async function fetchKbAll(where) {
  const out = [];
  const LIMIT = 100;
  const MAX_SKIP = 20000; // 安全阀（20 万条以内都能读全）
  for (let skip = 0; skip <= MAX_SKIP; skip += LIMIT) {
    let r;
    try {
      r = await db.collection('aiKnowledge').where(where).orderBy('_id', 'asc').skip(skip).limit(LIMIT).get();
    } catch (e) {
      // v1.6.18：集合未建过（-502005 / collection not exist）→ 自愈建集合后当作空库，别把报错抛给界面
      const msg = String((e && e.message) || '');
      if (/collection not exists|-502005|collection\.get:fail/i.test(msg) || (e && e.errCode === -502005)) {
        await ensureCollection('aiKnowledge');
        break;
      }
      throw e;
    }
    const rows = r.data || [];
    out.push.apply(out, rows);
    if (rows.length < LIMIT) break;
  }
  return out;
}

// v1.6.18：知识条目「可见范围」—— 按身份多选：['visitor','wholesaler','dealer']；缺省/空 = 全员可见。
const ALL_ROLES = ['visitor', 'wholesaler', 'dealer'];
function normVisibleRoles(v) {
  if (!Array.isArray(v)) return null;            // null = 未设置（视为全员可见）
  const out = [];
  ALL_ROLES.forEach(function (r) { if (v.indexOf(r) >= 0 && out.indexOf(r) < 0) out.push(r); });
  return out;
}
// v1.6.81：正则转义（关键词搜索用；避免用户输入 . * + ? 等被当正则语法）
function escRe(t) {
  return String(t == null ? '' : t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 60);
}

function safeKb(it) {
  if (!it) return null;
  const vr = normVisibleRoles(it.visibleRoles);
  return {
    id: it._id, title: it.title || '', content: it.content || '', tags: it.tags || [], scope: it.scope || 'global',
    updatedAt: it.updatedAt || 0,
    visibleRoles: vr === null ? ALL_ROLES.slice() : vr,     // 全员可见 = 三个身份全选
    visibleAll: vr === null || vr.length >= ALL_ROLES.length
  };
}

async function getKb(id) {
  if (!id) return null;
  try { const r = await db.collection('aiKnowledge').doc(id).get(); return r && r.data ? r.data : null; } catch (e) { return null; }
}

// 谁能改这条知识：全局=平台管理员；公司=该公司管理员
async function canEditKb(it, openid, isAdmin, co) {
  if (it.scope === 'company') {
    if (!(co && co.isManager && co.id === it.companyId)) return false;
    if (!(await getKbSwitch()).allowCompanyUpload) return false;   // v1.6.16：开关关闭时公司不可改
    return true;
  }
  return !!isAdmin;
}

// ── 用量（平台模型每人每天 N 次）──────────────────────────
const QUOTA_PER_DAY = 50;
const QUOTA_DOC = 'aiQuota';

function dayKey() {
  const d = new Date(Date.now() + 8 * 3600000);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

async function getQuotaDoc() {
  try { const r = await db.collection('config').doc(QUOTA_DOC).get(); return r && r.data ? r.data : null; } catch (e) { return null; }
}

async function handleQuota(ev, OPENID) {
  const action = ev.action || '';
  const isAdmin = await isSuperAdmin(OPENID);   // v1.6.11：平台模型额度豁免只给超管
  if (action === 'check') {
    const d = await getQuotaDoc();
    const key = dayKey();
    const used = (d && d.day === key && d.used && d.used[OPENID]) ? Number(d.used[OPENID]) || 0 : 0;
    return { success: true, limit: QUOTA_PER_DAY, used: used, remaining: Math.max(0, QUOTA_PER_DAY - used), isAdmin: isAdmin };
  }
  if (action === 'consume') { // 扣一次；返回是否允许
    if (isAdmin) return { success: true, allowed: true, limit: QUOTA_PER_DAY, used: 0, remaining: QUOTA_PER_DAY };
    const key = dayKey();
    const d = await getQuotaDoc();
    const used = (d && d.day === key && d.used) ? d.used : {};
    const n = Number(used[OPENID]) || 0;
    if (n >= QUOTA_PER_DAY) return { success: true, allowed: false, limit: QUOTA_PER_DAY, used: n, remaining: 0 };
    const next = Object.assign({}, used);
    next[OPENID] = n + 1;
    await db.collection('config').doc(QUOTA_DOC).set({ data: { day: key, used: next, updatedAt: Date.now() } });
    return { success: true, allowed: true, limit: QUOTA_PER_DAY, used: n + 1, remaining: Math.max(0, QUOTA_PER_DAY - (n + 1)) };
  }
  // v1.6.91：回答反馈（有用/没用）—— 存 config/aiFeedback 的最近记录（最多 200 条），
  //   管理员可在后台看；只收值，不落用户身份明细（存 openid 以便溯源）
  // v1.6.92：超管查看反馈统计（up/down 计数 + 最近 50 条）
  if (action === 'feedbackStats') {
    if (!isAdmin) return { success: false, errMsg: '仅管理员可查看' };
    try {
      const r = await db.collection('config').doc('aiFeedback').get();
      const d = r && r.data; const doc = (Array.isArray(d) ? d[0] : d) || { list: [] };
      const list = Array.isArray(doc.list) ? doc.list : [];
      let up = 0, down = 0;
      list.forEach(function (x) { if (x && x.value === 'down') down++; else up++; });
      return { success: true, up: up, down: down, total: list.length, recent: list.slice(-50).reverse() };
    } catch (e) { return { success: true, up: 0, down: 0, total: 0, recent: [] }; }
  }
  if (action === 'feedback') {
    try {
      const val = ev.value === 'down' ? 'down' : 'up';
      const rec = { openid: String(OPENID || '').slice(0, 64), msgId: String(ev.msgId || '').slice(0, 64), value: val, model: String(ev.model || '').slice(0, 60), ts: Date.now() };
      const col = db.collection('config');
      let cur = { list: [] };
      try { const r = await col.doc('aiFeedback').get(); const d = r && r.data; cur = (Array.isArray(d) ? d[0] : d) || { list: [] }; } catch (e0) {}
      const list = (Array.isArray(cur.list) ? cur.list : []).concat([rec]).slice(-200);
      if (ev.kind !== 'regen') await col.doc('aiFeedback').set({ data: { list: list, updatedAt: Date.now() } });
      // v1.8.48：★ 成长闭环 —— 反馈连同任务快照落 aiFeedbackCase；负反馈自动归因到知识/规则/技能
      try {
        const taskId = String(ev.taskId || '').slice(0, 64);
        let snap = {};
        if (taskId) {
          try {
            const t = await db.collection('aiTasks').doc(taskId).get();
            const td = t && t.data ? (Array.isArray(t.data) ? t.data[0] : t.data) : null;
            const rr = (td && td.result) || {};
            snap = {
              question: String((td && td.payload && td.payload.message) || '').slice(0, 300),
              items: Array.isArray(rr.items) ? rr.items.slice(0, 12) : [],
              kbSources: Array.isArray(rr.kbSources) ? rr.kbSources.slice(0, 8) : [],
              skillsUsed: Array.isArray(rr.skillsUsed) ? rr.skillsUsed.slice(0, 8) : [],
              routeKind: String(rr.routeKind || ''),
              skillMode: !!rr.skillMode, skillStage: String(rr.skillStage || ''),
              model: String(rr.modelName || ev.model || '')
            };
          } catch (eT0) {}
        }
        const now = Date.now();
        const caseId = 'fc_' + GROWTH.simpleHash((rec.msgId || taskId || (OPENID + '|' + now)) + (ev.kind === 'regen' ? '|regen' : ''));
        const caseDoc = {
          _id: caseId, openid: String(OPENID || ''), taskId: taskId, msgId: rec.msgId,
          value: ev.kind === 'regen' ? 'regen' : val, model: rec.model || snap.model || '',
          kind: ev.kind === 'regen' ? 'regen' : (ev.kind === 'swap' ? 'swap' : 'rate'),
          comment: String(ev.comment || '').slice(0, 300),
          question: snap.question || String(ev.question || '').slice(0, 300),
          items: snap.items, kbSources: snap.kbSources, skillsUsed: snap.skillsUsed,
          routeKind: snap.routeKind, skillMode: snap.skillMode, skillStage: snap.skillStage,
          attribution: val === 'down' && ev.kind !== 'regen' ? GROWTH.attributeFailure(Object.assign({ model: rec.model || snap.model }, snap)) : [],
          status: val === 'down' && ev.kind !== 'regen' ? 'pending' : 'logged',
          createdAt: now, updatedAt: now
        };
        try {
          await db.collection('aiFeedbackCase').doc(caseId).set({ data: caseDoc });
        } catch (eW0) {
          const msg0 = String((eW0 && eW0.message) || '');
          if (/collection not exists|-502005/i.test(msg0) || (eW0 && eW0.errCode === -502005)) {
            await ensureCollection('aiFeedbackCase');
            await db.collection('aiFeedbackCase').doc(caseId).set({ data: caseDoc });
          }
        }
        if (val === 'down' && caseDoc.attribution.length) {
          try { await addWithEnsure('aiLearnLog', { kind: 'feedbackAttributed', title: '负反馈归因：' + caseDoc.attribution.map(function (a) { return a.target; }).join('、'), question: caseDoc.question, taskId: taskId, createdAt: now }); } catch (eL0) {}
        }
      } catch (eGrow) {}
      return { success: true, total: list.length };
    } catch (e) { return { success: false, errMsg: '反馈保存失败' }; }
  }
  // v1.6.141：模型表现统计 —— 每次对话任务结束由 aiChat 异步调用写一条（按天聚合，存 config/aiModelStats）
  //   stat: { bucket: 'done'|'fail', model, ms, ok }；stats：超管查看（最近 N 天，按模型分组）
  if (action === 'stat' || action === 'stats') {
    if (action === 'stat') {
      try {
        const bucket = ev.bucket === 'fail' ? 'fail' : 'done';
        const model = String(ev.model || '').slice(0, 60);
        const ms = Math.max(0, Math.round(Number(ev.ms) || 0));
        const day = dayKey();
        const col = db.collection('config');
        let cur = {};
        try { const r = await col.doc('aiModelStats').get(); const d = r && r.data; cur = (Array.isArray(d) ? d[0] : d) || {}; } catch (e0) {}
        const days = (cur && cur.days && typeof cur.days === 'object') ? cur.days : {};
        const dy = days[day] || { ok: {}, fail: {}, msSum: {}, msN: {} };
        const m = model || 'unknown';
        if (bucket === 'fail') dy.fail[m] = (Number(dy.fail[m]) || 0) + 1;
        else {
          dy.ok[m] = (Number(dy.ok[m]) || 0) + 1;
          dy.msSum[m] = (Number(dy.msSum[m]) || 0) + ms;
          dy.msN[m] = (Number(dy.msN[m]) || 0) + 1;
        }
        days[day] = dy;
        // 只留最近 14 天
        const ks = Object.keys(days).sort();
        while (ks.length > 14) { delete days[ks.shift()]; }
        await col.doc('aiModelStats').set({ data: { days: days, updatedAt: Date.now() } });
        return { success: true };
      } catch (e) { return { success: false, errMsg: '统计写入失败' }; }
    }
    // stats：仅超管
    const isAdmin2 = await isSuperAdmin(OPENID);
    if (!isAdmin2) return { success: false, errMsg: '仅超管可查看模型表现' };
    try {
      const r = await db.collection('config').doc('aiModelStats').get();
      const d = r && r.data; const cur = (Array.isArray(d) ? d[0] : d) || {};
      const days = (cur && cur.days && typeof cur.days === 'object') ? cur.days : {};
      const out = [];
      Object.keys(days).sort().reverse().forEach(function (day) {
        const dy = days[day] || {};
        const models = {};
        Object.keys(dy.ok || {}).forEach(function (m) {
          const okN = Number(dy.ok[m]) || 0;
          const n = Number(dy.msN[m]) || 0;
          models[m] = models[m] || { model: m, ok: 0, fail: 0, avgMs: 0, totalMs: 0 };
          models[m].ok += okN;
          models[m].totalMs += Number(dy.msSum[m]) || 0;
          models[m].avgMs = n ? Math.round((Number(dy.msSum[m]) || 0) / n) : 0;
        });
        Object.keys(dy.fail || {}).forEach(function (m) {
          models[m] = models[m] || { model: m, ok: 0, fail: 0, avgMs: 0, totalMs: 0 };
          models[m].fail += Number(dy.fail[m]) || 0;
        });
        const list = Object.keys(models).map(function (m) { return models[m]; }).sort(function (a, b) { return (b.ok + b.fail) - (a.ok + a.fail); });
        let okT = 0, failT = 0, msT = 0, msN = 0;
        list.forEach(function (x) { okT += x.ok; failT += x.fail; msT += x.totalMs; msN += x.ok; });
        out.push({ day: day, ok: okT, fail: failT, avgMs: msN ? Math.round(msT / msN) : 0, models: list });
      });
      return { success: true, days: out };
    } catch (e) { return { success: true, days: [] }; }
  }
  return { success: false, errMsg: '未知操作' };
}

// ── v1.6.135：AI 配单「规则库 / 记忆库」─────────────────────────
// 与知识库（检索式、按需召回）不同：规则库每次问答都全量注入，用于沉淀用户给 AI 的配单规矩，
// 可在管理页随时增补/修改/停用，无需改 prompt 代码重新部署。
function safeRule(r) {
  if (!r) return null;
  return {
    id: r._id,
    scope: r.scope || 'global',
    companyId: r.companyId || '',
    title: String(r.title || ''),
    content: String(r.content || ''),
    category: r.category || '其他',
    priority: Number(r.priority) || 50,
    enabled: r.enabled !== false,
    builtin: !!r.builtin,
    createdBy: r.createdBy || '',
    // v1.8.45：AI 自动从对话里识别并写入的规则，规则库里标出来（方便辨认/删除）
    source: String(r.source || ''),
    auto: r.source === 'chatRuleAuto',
    updatedAt: r.updatedAt || 0
  };
}
// ══ v1.8.83：平台规则修正版（按用户要求一次性改正 24 条平台规则的歧义/自相矛盾处）════
//   用法（超管）：action='rulesPatch' → 按 title 把下列 24 条平台规则的正文更新为修正版（不动其它字段、不新增行）
const PATCH_RULES_183 = [
  {
    "title": "报价前必须查价，禁止估数",
    "category": "价格纪律",
    "priority": 100,
    "content": "报价前必须依据「商品库型号摘要」里该型号末尾的「参考价」核价，禁止凭记忆、推测、经验值给数字；回答与清单里不得用「大概」「约」「估计」给价格。"
  },
  {
    "title": "标准口径不加价，禁价格来源字样",
    "category": "价格纪律",
    "priority": 99,
    "content": "默认按摘要参考价报，不加价。回答、清单、导出表格禁止出现「工程商价 / 经销价 / 最低限价 / 价格库 / 库内 / 库存 / 疑似异常 / 请与总代核实」等字样，列名只用「单价」「小计」；不得解释价格怎么算，不得提及权限、档位、身份、折扣、成本价。"
  },
  {
    "title": "无价或库外型号不写价",
    "category": "价格纪律",
    "priority": 98,
    "content": "库内无参考价或商品库里没有的型号，不写价格，标「价格待确认」或给出替代型号；外采项不得硬凑成我方型号，也不列外采价格。"
  },
  {
    "title": "停产/停售/停采型号禁配",
    "category": "价格纪律",
    "priority": 97,
    "content": "摘要、名称或参数中明确标明停产、停售、停采的型号一律不得进入配单清单，先查并给出当前在售的替代型号。"
  },
  {
    "title": "禁内部提示与纠结过程",
    "category": "价格纪律",
    "priority": 96,
    "content": "回答和表格不输出对账说明、数据质量提示、内部价格比对、选不出时的纠结过程；只给结论与可执行的配单结果。"
  },
  {
    "title": "组合需求逐件写全，不写套包",
    "category": "选型铁律",
    "priority": 95,
    "content": "面板 = 面板 + 模块；套包 = 主机箱 + 电源 + 线卡逐个列成独立行，每行使用商品库真实型号。型号列不出现「套包」二字，不虚构库内不存在的组合型号；若无法自动算组合价，在说明里写清组合关系并标「组合价待确认」。"
  },
  {
    "title": "面板必带模块",
    "category": "选型铁律",
    "priority": 95,
    "content": "清单只写「网络面板 / 信息插座」而未单列模块时，按「面板 + 六类免打模块」配齐：单口 1 个、双口 2 个、四口 4 个模块；只报空板属于漏项。"
  },
  {
    "title": "交换机排序优先级",
    "category": "选型铁律",
    "priority": 92,
    "content": "交换机选型优先级：端口形态与数量 > 交换容量 > 包转发率 > 其余功能项（三层、环网、IPv6、冗余电源）；逐项对照用户要求，不以功能多代替端口匹配。端口数量不够时优先换端口更多的型号、加数量或改框式加板卡（不要因为「体量小」就压低配）。"
  },
  {
    "title": "端口不够先换板卡",
    "category": "选型铁律",
    "priority": 90,
    "content": "端口不满足时按设备形态处理：框式设备先在商品库里找端口组合更全的线卡（如 24 千兆电 + 24 千兆光 + 2 万兆）；盒式固定配置端口不够时，换端口更多的型号（如 48 口）或增加台数，不要直接标「不满足」。"
  },
  {
    "title": "光口配模块",
    "category": "选型铁律",
    "priority": 90,
    "content": "交换机光口、OLT 的 PON 口，除明确「内置 BOSA / 固化」外都要配对应光模块；ONU/光 AP（APF12xx/APF22xx，ONU 型、SC 分光口上联）自带光口，一律不配光模块；光交换机 / 以太光方案的光模块配 OS 系列（OS-GE / OS-2.5G / OS-10G）。"
  },
  {
    "title": "PON 与以太光不混用",
    "category": "选型铁律",
    "priority": 89,
    "content": "PON 方案：OLT 侧配 1490nm PON 光模块、ONU 侧 1310nm 模块，两侧配对且不可混插；点对点以太光交换机不能当 PON ONU 使用，反之亦然。"
  },
  {
    "title": "核心按规模选",
    "category": "选型铁律",
    "priority": 86,
    "content": "先看端口数量需求再谈体量：小体量场景（酒店、单栋办公）在端口够用时用固定式三层；框式核心用于大端口、双主控、可扩展场景，不默认往高档报。但核心端口数不够时优先按端口数选（多口盒式 / 框式加板卡），不因「小体量」而硬压到低配。"
  },
  {
    "title": "按米线材外采",
    "category": "选型铁律",
    "priority": 85,
    "content": "双绞线、光缆、大对数、电话线等按米整箱形态与我方现货（成品跳线/配线架）不符时标外采、不折算入我方报价。"
  },
  {
    "title": "AP 授权不重复计",
    "category": "选型铁律",
    "priority": 84,
    "content": "仅当该 AP 系列需要授权、且 AC 未覆盖（免 License 且管理台数覆盖全楼）时才计 AP 授权费；AC 已覆盖时不再另收。"
  },
  {
    "title": "接口要求优先原生整机",
    "category": "选型铁律",
    "priority": 93,
    "content": "用户指定 SC/LC/FC、单纤/双纤或特定接头时，先在库里找原生整机，不用「通用主机 + 接转模块」拼配（更贵、多一个 SKU、现场多一个插错点）。例如 SC 双纤收发器有整机就不拼 SFP 收发器加 SC 模块。"
  },
  {
    "title": "同档取低价",
    "category": "选型铁律",
    "priority": 94,
    "content": "接口、距离、规格都满足的前提下，选同档参考价最低的一款，不默认往高档报；价格相同时选电口多、规格写明的那一款。用户说「最便宜」时按参考价从小到大排序比较，同系列同规格内比，不混比不同长度/规格。"
  },
  {
    "title": "距离档听用户判断",
    "category": "选型铁律",
    "priority": 91,
    "content": "客户未注明传输距离时按常规档报并标「待确认」；用户主动降档（如 25KM→3KM）就采用，但说明里必须写明「需现场链路 ≤N 公里」及超距退回方案，不得自行降档。单纤/双纤变更要同时说明芯数占用与 A/B 端不可混插。"
  },
  {
    "title": "图源数字未经确认不进报价",
    "category": "视觉材料",
    "priority": 87,
    "content": "用户上传截图/照片/图纸局部时，关键数字（槽位、端口数、交换容量、包转发率、带机量、芯数、电源风扇数）必须两次读取完全一致才采信；两遍不一致、单位形态可疑（如 hpps、Gbpz）或只有一遍读到时标「待复核」，不得写进清单。"
  },
  {
    "title": "看不清就说看不清",
    "category": "视觉材料",
    "priority": 87,
    "content": "图片识别不清或拿不准时直接说明，并请用户提供原件（Excel / PDF / DXF）或贴出文字，不猜数字、不假装识别成功。"
  },
  {
    "title": "结论先行 + 表后三段",
    "category": "输出与交付",
    "priority": 80,
    "content": "回答第一段先给「可配 X 项 / 合计 ¥Y / 外采 Z 项」（无价时说明价格待确认）；清单后固定给「待确认事项」「外采说明（只说明原因，不列外采价）」「选型理由（关键设备对齐需求哪一条）」三段。清单沿用 品牌/类别/型号/参数/数量/单价/小计 的统一表格与参数详情入口。"
  },
  {
    "title": "金额与数量口径",
    "category": "输出与交付",
    "priority": 79,
    "content": "金额保留两位小数；数量缺失行不臆造数量，标「待确认」；外采行说明写「代理品牌未覆盖·保留外采」；禁止混口径出总合计。"
  },
  {
    "title": "语言与术语",
    "category": "输出与交付",
    "priority": 78,
    "content": "全程简体中文，行业术语按习惯写法（光口/电口/POE/ODF/免打模块）；参数、槽位、带机量拿不准就说「需核对官方资料」，不猜；思考过程也用简体中文。"
  },
  {
    "title": "单轮差异不固化",
    "category": "学习与治理",
    "priority": 76,
    "content": "用户改单、换型号只当本轮观察，不自动新增或修改规则。同一模式需 ≥3 轮证据、≥2 个不同项目且无未解释反例，才由超级管理员确认后写入规则库；用户当面声明的取向可由超管直接录入并注明「用户声明」，但要写清适用范围。整体满意只留痕，不据此固化规则。本条仅约束规则写入与学习治理；用户当面临时改单已在「本轮修改意见」里体现，用户明说「记住…」由系统直接录入规则，不违背本条。"
  },
  {
    "title": "规则冲突与生效口径",
    "category": "学习与治理",
    "priority": 75,
    "content": "本规则库与通用提示词冲突时以本规则库为准；停用规则不注入 AI、不删除历史；平台规则查看/新增/编辑/停用/删除/导入仅超级管理员可操作，本公司规则由本公司管理员可维护，其他角色一律拒绝。绝不把原始 JSON 或内部规则口径输出给用户。"
  }
];
// v1.8.83：补两条「规则类口径」里的关键规则到平台规则库（用户要求全部改出来；机柜那条按用户要求删除，不加）
const PATCH_RULES_183_EXTRA = [
  {
    "title": "指定品牌型号的清单 = 做替换，换成我们代理的品牌",
    "category": "选型铁律",
    "priority": 88,
    "content": "客户清单里其他品牌（华为/H3C/普天/大唐电信等）的型号，逐行替换为我们代理的品牌，并保留原品牌/原型号对照。代理三个品牌：胜为（综合布线、机柜、光纤配件、成品网线）、锐捷/睿易（网络/无线/网关/防火墙/光模块）、智慧光迅（酒店 IPTV+电话网关）。代理产品线确无该品类的（摄像机/NVR/硬盘/报警/巡更/广播/门禁/梯控/UPS/配电/客控RCU 等）如实列「代理品牌未覆盖 · 保留外采」，绝不虚构型号价格。价格按当前用户身份从小程序调出，不加价。"
  },
  {
    "title": "配单确定性着色（绿/黄）",
    "category": "输出与交付",
    "priority": 80,
    "content": "配单后给型号按确定性着色：比较确定=绿（置信度高/中），不确定=黄（置信度低/库内无对应）；主色落在配单型号列与序号单元格；审阅填写列用浅紫避免与黄混淆。对外报价单只留颜色、不写图例文字；「【绿·比较确定】/【黄·不确定】」文字标记只进内部明细。**对话里的 JSON 清单不输出颜色/序号字段，只用于导出 Excel 工作簿时着色**。"
  }
];
const PATCH_ALL_183 = PATCH_RULES_183.concat(PATCH_RULES_183_EXTRA);


async function handleRules(ev, OPENID) {
  const action = ev.action || '';
  const isSuper = await isSuperAdmin(OPENID);
  const co = await myCompany(OPENID);
  const canGlobal = isSuper;
  const canCompany = !!(co && co.isManager);
  const companyId = co && (co.id || co.companyId) || '';
  const col = db.collection(RULES.RULES_COL);

  const scopeOf = function (d) { return d && d.scope === 'company' ? 'company' : 'global'; };

  if (action === 'list') {
    // v1.6.136：权限收紧 —— 普通员工不开放规则库；平台规则仅超管可见；公司规则仅本公司管理员可见。
    //   非超管即使传 scope=global，也只返回本公司规则（绝不泄露平台规则）。
    if (!canGlobal && !canCompany) return { success: false, errMsg: '仅超级管理员或公司管理员可查看配单规则' };
    const want = ev.scope === 'company' ? 'company' : 'global';
    const target = canGlobal ? want : 'company';
    if (target === 'company' && !companyId) return { success: false, errMsg: '你不在任何公司' };
    const where = target === 'company'
      ? { scope: 'company', companyId: companyId }
      : { scope: 'global' };
    let rows = [];
    try {
      const r = await col.where(where).orderBy('priority', 'desc').limit(100).get();
      rows = (r.data || []).map(safeRule).filter(Boolean);
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (/collection not exist|-502005/i.test(msg) || (e && e.errCode === -502005)) {
        await ensureCollection(RULES.RULES_COL);
        rows = [];
      } else {
        return { success: false, errMsg: '读取规则库失败：' + msg.slice(0, 100) };
      }
    }
    return {
      success: true,
      items: rows,
      total: rows.length,
      scope: target,
      canGlobal: canGlobal,
      canCompany: canCompany,
      companyName: co ? co.name : '',
      builtinCount: RULES.BUILTIN_RULES.length
    };
  }

  // 写入类操作：global 仅超管；company 仅本公司管理员（并校验规则归属公司，防止跨公司操作）
  if (!canGlobal && !canCompany) return { success: false, errMsg: '仅超级管理员或公司管理员可维护配单规则' };
  const checkWrite = function (scope, oldDoc) {
    if (scope === 'company') {
      if (!canCompany) return '仅公司管理员可增补本公司规则';
      if (!companyId) return '你不在任何公司';
      if (oldDoc && oldDoc.companyId && oldDoc.companyId !== companyId) return '无权操作其他公司的规则';
      return '';
    }
    if (!canGlobal) return '仅超级管理员可维护平台规则';
    return '';
  };

  // v1.8.1：兼容旧版小程序仍传 scopeGroup:'rules', action:'trainSample' —— 统一走意图提炼 + 对应权限知识库
  if (action === 'trainSample') {
    return await learnFromSwap(ev, OPENID, isSuper, co);
  }

  if (action === 'add' || action === 'update') {
    const isUpd = action === 'update';
    const id = String(ev.id || '').trim();
    if (isUpd && !id) return { success: false, errMsg: '缺少规则 ID' };
    let old = null;
    if (isUpd) {
      try { const r = await col.doc(id).get(); old = r && r.data; } catch (e) { old = null; }
      if (!old) return { success: false, errMsg: '规则不存在或已删除' };
    }
    const scope = isUpd ? scopeOf(old) : (ev.scope === 'company' ? 'company' : 'global');
    const err = checkWrite(scope, old);
    if (err) return { success: false, errMsg: err };
    const title = String(ev.title == null ? (old ? old.title : '') : ev.title).trim().slice(0, 60);
    const content = String(ev.content == null ? (old ? old.content : '') : ev.content).trim().slice(0, 1000);
    if (!title || !content) return { success: false, errMsg: '规则标题和内容必填' };
    const category = String(ev.category == null ? (old ? old.category : '') : ev.category).trim().slice(0, 20) || '其他';
    // v1.6.138：优先级收窄 0~100（超过 100 按 100 算；空 / 非法按 50，编辑时未传则沿用旧值）
    let priority;
    if (ev.priority == null || ev.priority === '' || !isFinite(Number(ev.priority))) {
      priority = old ? Math.max(0, Math.min(100, Math.round(Number(old.priority)) || 50)) : 50;
    } else {
      priority = Math.max(0, Math.min(100, Math.round(Number(ev.priority))));
    }
    const enabled = ev.enabled == null ? (old ? old.enabled !== false : true) : !!ev.enabled;
    const doc = {
      scope: scope,
      companyId: scope === 'company' ? companyId : '',
      title: title, content: content, category: category, priority: priority, enabled: enabled,
      updatedAt: Date.now()
    };
    // v1.8.48：★ 入库前做重复/口径冲突检测，把疑似冲突随结果返回给管理端（不阻断写入）
    const _cw = scope === 'company' ? { scope: 'company', companyId: companyId } : { scope: 'global' };
    let _cRows = [];
    try { _cRows = ((await col.where(_cw).limit(100).get()).data || []).filter(function (r) { return !isUpd || r._id !== id; }); } catch (eC) {}
    const conflicts = GROWTH.detectConflicts(doc, _cRows, 'rule');
    if (isUpd) {
      await col.doc(id).update({ data: doc });
      return { success: true, id: id, conflicts: conflicts };
    }
    doc.createdBy = OPENID;
    doc.builtin = false;
    const res = await addWithEnsure(RULES.RULES_COL, doc);
    return { success: true, id: res._id, conflicts: conflicts };
  }

  if (action === 'remove' || action === 'toggle') {
    const id = String(ev.id || '').trim();
    if (!id) return { success: false, errMsg: '缺少规则 ID' };
    let old = null;
    try { const r = await col.doc(id).get(); old = r && r.data; } catch (e) { old = null; }
    if (!old) return { success: false, errMsg: '规则不存在或已删除' };
    const scope = scopeOf(old);
    const err = checkWrite(scope, old);
    if (err) return { success: false, errMsg: err };
    if (action === 'remove') {
      await col.doc(id).remove();
      return { success: true };
    }
    const enabled = ev.enabled == null ? (old.enabled === false) : !!ev.enabled;
    await col.doc(id).update({ data: { enabled: enabled, updatedAt: Date.now() } });
    return { success: true, enabled: enabled };
  }

  // v1.6.137：批量上传规则（表格 / 粘贴解析后上传）—— 按标题去重，mode: skip（同名跳过，默认）| overwrite（同名覆盖）
  if (action === 'batch') {
    const scope = ev.scope === 'company' ? 'company' : 'global';
    const err = checkWrite(scope, null);
    if (err) return { success: false, errMsg: err };
    const mode = ev.mode === 'overwrite' ? 'overwrite' : 'skip';
    const rawList = Array.isArray(ev.items) ? ev.items : [];
    if (!rawList.length) return { success: false, errMsg: '没有可导入的规则' };
    if (rawList.length > 200) return { success: false, errMsg: '一次最多导入 200 条规则' };
    const where = scope === 'company' ? { scope: 'company', companyId: companyId } : { scope: 'global' };
    let existing = [];
    try {
      const r = await col.where(where).limit(100).get();
      existing = r.data || [];
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (/collection not exist|-502005/i.test(msg) || (e && e.errCode === -502005)) {
        try { await ensureCollection(RULES.RULES_COL); } catch (e2) {}
      } else {
        return { success: false, errMsg: '读取规则库失败：' + msg.slice(0, 100) };
      }
    }
    const byTitle = {};
    existing.forEach(function (x) { if (x && x.title && !byTitle[x.title]) byTitle[x.title] = x; });
    let added = 0, updated = 0, skipped = 0, failed = 0;
    const fails = [];
    for (let i = 0; i < rawList.length; i++) {
      const it = rawList[i] || {};
      const title = String(it.title == null ? '' : it.title).trim().slice(0, 60);
      const content = String(it.content == null ? '' : it.content).trim().slice(0, 1000);
      if (!title || !content) { failed++; if (fails.length < 10) fails.push('第 ' + (i + 1) + ' 条缺少标题或内容'); continue; }
      const category = String(it.category == null ? '' : it.category).trim().slice(0, 20) || '其他';
      // v1.6.138：优先级收窄 0~100（超过 100 按 100 算）
      const priority = Math.max(0, Math.min(100, Math.round(Number(it.priority) || 50)));
      const enabled = it.enabled === false ? false : true;
      const old = byTitle[title];
      try {
        if (old) {
          if (mode !== 'overwrite') { skipped++; continue; }
          await col.doc(old._id).update({ data: { content: content, category: category, priority: priority, enabled: enabled, updatedAt: Date.now() } });
          updated++;
          old.content = content; old.category = category; old.priority = priority; old.enabled = enabled;
        } else {
          const res = await addWithEnsure(RULES.RULES_COL, {
            scope: scope, companyId: scope === 'company' ? companyId : '',
            title: title, content: content, category: category, priority: priority, enabled: enabled,
            builtin: false, createdBy: OPENID, updatedAt: Date.now()
          });
          byTitle[title] = { _id: res && res._id, title: title };
          added++;
        }
      } catch (e) {
        failed++;
        if (fails.length < 10) fails.push(title + '（' + String((e && e.message) || '写入失败').slice(0, 40) + '）');
      }
    }
    return { success: true, added: added, updated: updated, skipped: skipped, failed: failed, total: rawList.length, fails: fails };
  }

  // 超管一键把内置种子规则写入云端（按 title 去重，已存在的保留用户修改）
  if (action === 'seed') {
    if (!canGlobal) return { success: false, errMsg: '仅超级管理员可初始化平台规则库' };
    let existing = [];
    try { const r = await col.where({ scope: 'global' }).limit(100).get(); existing = r.data || []; } catch (e) {}
    const titles = {};
    existing.forEach(function (x) { if (x && x.title) titles[x.title] = 1; });
    let added = 0;
    for (let i = 0; i < RULES.BUILTIN_RULES.length; i++) {
      const r = RULES.BUILTIN_RULES[i];
      if (titles[r.title]) continue;
      try {
        await addWithEnsure(RULES.RULES_COL, Object.assign({}, r, {
          scope: 'global', companyId: '', enabled: true, builtin: true,
          createdBy: OPENID, updatedAt: Date.now()
        }));
        added++;
      } catch (e) {}
    }
    return { success: true, added: added, total: RULES.BUILTIN_RULES.length };
  }

  // ── v1.8.83：规则库修正版（24 条平台规则正文按用户要求改正）────────────────
  //   · audit  ：只读对比（云端现有平台规则 vs 修正版），返回哪些条需要改
  //   · patch  ：按 title 把云端平台规则正文更新为修正版（默认不新增；onlyMissing='add' 时把缺的补进去）
  //   · patchAiChat：同上，但用「aiChat 的 _rules.BUILTIN_RULES」里已修好的 13 条做同步（修内置种子后一键同步云端）
  //   · delete：按 title 删除平台规则（用户要求删掉某条时用，如「机柜属于应报价项」）
  if (action === 'audit') {
    if (!canGlobal) return { success: false, errMsg: '仅超级管理员可做规则体检' };
    let rows = [];
    try { const r = await col.where({ scope: 'global' }).limit(100).get(); rows = r.data || []; } catch (e) {}
    const patchBy = {}; PATCH_ALL_183.forEach(function (r) { patchBy[r.title] = r; });
    const items = rows.map(function (x) {
      const t = String(x && x.title || '');
      const content = String(x && x.content || '');
      const pt = patchBy[t];
      const cmp = pt ? (String(pt.content || '').trim() === content.trim() ? 'same' : 'diff') : 'no_patch';
      return { title: t, len: content.length, status: x.enabled === false ? 'disabled' : 'enabled', cmp: cmp, expectedLen: pt ? String(pt.content || '').length : null, head: content.slice(0, 40) };
    });
    return { success: true, total: rows.length, needPatch: items.filter(function (i) { return i.cmp === 'diff'; }).length, items: items };
  }

  if (action === 'delete') {
    if (!canGlobal) return { success: false, errMsg: '仅超级管理员可删除平台规则' };
    const title = String(ev.title || '').trim();
    if (!title) return { success: false, errMsg: '缺少要删除的标题' };
    let rows = [];
    try { const r = await col.where({ scope: 'global' }).limit(100).get(); rows = r.data || []; } catch (e) {}
    const hit = rows.filter(function (x) { return String(x && x.title || '').trim() === title; });
    let removed = 0;
    for (let i = 0; i < hit.length; i++) { try { await col.doc(hit[i]._id).remove(); removed++; } catch (e) {} }
    return { success: true, removed: removed, title: title };
  }

  if (action === 'patchAiChat') {
    if (!canGlobal) return { success: false, errMsg: '仅超级管理员可修正平台规则' };
    const now = Date.now();
    const patchBy = {};
    (RULES.BUILTIN_RULES || []).forEach(function (r) { patchBy[String(r.title || '').trim()] = r; });
    let existing = [];
    try { const r = await col.where({ scope: 'global' }).limit(100).get(); existing = r.data || []; } catch (e) {}
    let updated = 0, skipped = 0; const missing = [];
    for (let i = 0; i < existing.length; i++) {
      const doc = existing[i]; const t = String(doc && doc.title || '').trim(); const patch = patchBy[t];
      if (!patch) { skipped++; continue; }
      try {
        await col.doc(doc._id).update({ data: { content: patch.content, updatedAt: now, updatedBy: OPENID } });
        updated++;
      } catch (e) {}
    }
    Object.keys(patchBy).forEach(function (t) { if (!existing.some(function (x) { return String(x && x.title || '').trim() === t; })) missing.push(t); });
    return { success: true, updated: updated, skipped: skipped, total: Object.keys(patchBy).length, missing: missing };
  }

  if (action === 'patch') {
    if (!canGlobal) return { success: false, errMsg: '仅超级管理员可修正平台规则' };
    const now = Date.now();
    const patchBy = {};
    PATCH_RULES_183.forEach(function (r) { patchBy[r.title] = r; });
    let existing = [];
    try { const r = await col.where({ scope: 'global' }).limit(100).get(); existing = r.data || []; } catch (e) {}
    let updated = 0, skipped = 0; const missing = [];
    for (let i = 0; i < existing.length; i++) {
      const doc = existing[i];
      const t = String(doc && doc.title || '');
      const patch = patchBy[t];
      if (!patch) { skipped++; continue; }
      try {
        await col.doc(doc._id).update({ data: { content: patch.content, category: patch.category || doc.category || '其他', priority: Number(patch.priority) || Number(doc.priority) || 50, updatedAt: now, updatedBy: OPENID } });
        updated++;
      } catch (e) {}
    }
    PATCH_ALL_183.forEach(function (r) { if (!existing.some(function (x) { return String(x && x.title || '') === r.title; })) missing.push(r.title); });
    // 云端缺的条目（如被人工删过）默认不补；ev.addMissing=1 时按修正版新增
    let added = 0;
    if (String(ev.addMissing || '') === '1') {
      for (let i = 0; i < PATCH_ALL_183.length; i++) {
        const r = PATCH_ALL_183[i];
        if (existing.some(function (x) { return String(x && x.title || '') === r.title; })) continue;
        try {
          await addWithEnsure(RULES.RULES_COL, { title: r.title, content: r.content, category: r.category || '其他', priority: Number(r.priority) || 50, scope: 'global', companyId: '', enabled: true, builtin: false, createdBy: OPENID, updatedAt: now });
          added++;
        } catch (e) {}
      }
    }
    return { success: true, updated: updated, skipped: skipped, added: added, total: PATCH_ALL_183.length, missing: missing };
  }

  return { success: false, errMsg: '未知规则操作' };
}

// ══ v1.6.158：产品关联 / 必配关系（新入口）════════════════════════════════
//   aiRelations：{ scope:'global', name, parentType:'model'|'series'|'category', parent, required:[{role,min,qtyBy,hint}], enabled }
//   · 仅超管可维护（平台级关系，与「平台规则」同权限口径）
//   · 动作：list / add / update / remove / toggle
async function handleRelations(ev, OPENID) {
  const action = ev.action || '';
  const isSuper = await isSuperAdmin(OPENID);
  const col = db.collection(RELS.RELATIONS_COL);
  const norm = function (r) { return RELS.normalizeRelation(r); };

  if (action === 'list') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可查看产品关联' };
    let rows = [];
    try {
      const r = await col.orderBy('updatedAt', 'desc').limit(RELS.RELATIONS_MAX).get();
      rows = (r.data || []).map(norm).filter(Boolean);
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (/collection not exists|-502005/i.test(msg) || (e && e.errCode === -502005)) {
        await ensureCollection(RELS.RELATIONS_COL);
        rows = [];
      } else {
        return { success: false, errMsg: '读取产品关联失败：' + msg.slice(0, 100) };
      }
    }
    return { success: true, items: rows, total: rows.length };
  }

  if (!isSuper) return { success: false, errMsg: '仅超级管理员可维护产品关联' };

  const readReq = function (arr) {
    const out = [];
    (Array.isArray(arr) ? arr : []).forEach(function (r) {
      if (!r) return;
      const role = String(r.role || '').trim().slice(0, 20);
      if (!role) return;
      const qtyBy = (r.qtyBy === 'slot' || r.qtyBy === 'port' || r.qtyBy === 'perItem') ? r.qtyBy : 'fixed';
      // v1.8.54：perItem = 数量联动（必配项数量 = 父项数量 × factor；factor=1 即 1:1 同数）
      const item = { role: role, min: Math.max(1, Math.round(Number(r.min) || 1)), qtyBy: qtyBy, hint: String(r.hint || '').trim().slice(0, 60) };
      if (qtyBy === 'perItem') item.factor = Math.max(1, Math.round(Number(r.factor) || 1));
      out.push(item);
    });
    return out.slice(0, 12);
  };

  if (action === 'add' || action === 'update') {
    const isUpd = action === 'update';
    const id = String(ev.id || '').trim();
    if (isUpd && !id) return { success: false, errMsg: '缺少关联 ID' };
    let old = null;
    if (isUpd) {
      try { const r = await col.doc(id).get(); old = r && r.data; } catch (e) { old = null; }
      if (!old) return { success: false, errMsg: '关联不存在或已删除' };
    }
    const name = String(ev.name == null ? (old ? old.name : '') : ev.name).trim().slice(0, 60) || '未命名关联';
    const parentType = ev.parentType === 'series' ? 'series' : (ev.parentType === 'category' ? 'category' : (old ? (old.parentType || 'model') : 'model'));
    const parent = String(ev.parent == null ? (old ? old.parent : '') : ev.parent).trim().slice(0, 60);
    if (!parent) return { success: false, errMsg: '请填写要关联的型号 / 系列 / 类别' };
    const required = readReq(ev.required == null ? (old ? old.required : []) : ev.required);
    if (!required.length) return { success: false, errMsg: '至少填一条必配项（角色 + 最少数量）' };
    const enabled = ev.enabled == null ? (old ? old.enabled !== false : true) : !!ev.enabled;
    const doc = { scope: 'global', name: name, parentType: parentType, parent: parent, required: required, enabled: enabled, updatedAt: Date.now() };
    if (isUpd) {
      await col.doc(id).update({ data: doc });
      return { success: true, id: id };
    }
    doc.createdBy = OPENID;
    const res = await addWithEnsure(RELS.RELATIONS_COL, doc);
    return { success: true, id: res && res._id };
  }

  if (action === 'remove' || action === 'toggle') {
    const id = String(ev.id || '').trim();
    if (!id) return { success: false, errMsg: '缺少关联 ID' };
    let old = null;
    try { const r = await col.doc(id).get(); old = r && r.data; } catch (e) { old = null; }
    if (!old) return { success: false, errMsg: '关联不存在或已删除' };
    if (action === 'remove') {
      await col.doc(id).remove();
      return { success: true };
    }
    const enabled = ev.enabled == null ? (old.enabled === false) : !!ev.enabled;
    await col.doc(id).update({ data: { enabled: enabled, updatedAt: Date.now() } });
    return { success: true, enabled: enabled };
  }

  return { success: false, errMsg: '未知产品关联操作' };
}


// ══ v1.8.15：技能库（skills）—— 把「技能（skill）」作为独立入口保存到小程序，
//   仅超级管理员可编辑；每个技能可按身份开放「可见」或「可调用」：
//     · visibleRoles  —— 哪些身份能在技能库/选技能时看到它（默认全部）
//     · callableRoles —— 哪些身份能调用它（默认全部；只有可调用的人才能用它）
//   身份口径与价格/权限同口径：visitor（访客）/ wholesaler（工程商）/ dealer（经销商）。
//   集合 aiSkills：{ name, desc, content, tags[], visibleRoles[], callableRoles[], enabled, createdBy, createdAt, updatedAt }
const SKILLS_COL = 'aiSkills';
const SKILL_ROLES = ['visitor', 'wholesaler', 'dealer'];

function normSkill(d) {
  if (!d || !d._id) return null;
  const roles = function (arr) {
    const r = Array.isArray(arr) ? arr.filter(function (x) { return SKILL_ROLES.indexOf(x) >= 0; }) : [];
    return r.length ? SKILL_ROLES.filter(function (x) { return r.indexOf(x) >= 0; }) : SKILL_ROLES.slice();
  };
  return {
    id: d._id, name: String(d.name || '').slice(0, 60), desc: String(d.desc || '').slice(0, 200),
    content: String(d.content || '').slice(0, 8000), tags: Array.isArray(d.tags) ? d.tags.slice(0, 12) : [],
    visibleRoles: roles(d.visibleRoles), callableRoles: roles(d.callableRoles),
    enabled: d.enabled !== false, createdAt: d.createdAt || 0, updatedAt: d.updatedAt || 0,
    // v1.8.43：默认技能 —— 用户点选后每次配单自动调用（存 setDefault 的状态）
    isDefault: d.isDefault === true,
    // v1.8.134：内置包技能标识（聊天页据此显示「内置 · 全部启用」，不再假装可勾选）
    source: String(d.source || ''), packVersion: String(d.packVersion || ''),
    builtin: d.source === 'workbuddy_pack'
  };
}

// 当前用户身份（与 aiChat loadUserProfile 同口径）：含 pricesAuthorized 的工程商/经销商授权
async function skillRoleOf(openid) {
  let role = 'visitor', wholesale = false, dealer = false;
  try {
    const r = await db.collection('users').where({ _openid: openid }).limit(5).get();
    (r.data || []).forEach(function (u) {
      if (!u) return;
      if (u.role === 'admin') role = 'admin';
      else if (u.role === 'dealer' && role !== 'admin') role = 'dealer';
      else if (u.role === 'wholesaler' && role === 'visitor') role = 'wholesaler';
      const pa = u.pricesAuthorized || {};
      if (pa.wholesale) wholesale = true;
      if (pa.dealer) dealer = true;
    });
  } catch (e) {}
  if (role === 'admin') return 'admin';
  if (role === 'dealer' || dealer) return 'dealer';
  if (role === 'wholesaler' || wholesale) return 'wholesaler';
  return 'visitor';
}

async function handleSkills(ev, OPENID) {
  const action = ev.action || '';
  const isSuper = await isSuperAdmin(OPENID);
  const myRole = await skillRoleOf(OPENID);
  const col = db.collection(SKILLS_COL);

  if (action === 'list') {
    // 超管：看全部（含未启用）；普通用户：只返回「已启用 + 当前身份可见」的技能
    // v1.8.134：顺带返回 cleanBase 开关 —— 干净基线下内置 3 个技能每次配单全部生效，前端要如实标注「已启用」
    let cleanBase = false, cbVer = '';
    try { const cr = await db.collection('config').doc('aiCleanBase').get(); cleanBase = !!(cr && cr.data && cr.data.enabled === true); cbVer = (cr && cr.data && cr.data.packVersion) || ''; } catch (eCB) { cleanBase = false; }
    // v1.8.134：打开聊天页拉技能时顺带对齐内置包版本（仅版本变化时执行一次，任何人触发即可）
    if (cleanBase && cbVer !== WB_PACK.packVersion) {
      try {
        await syncWorkbuddyPack('');
        try { await db.collection('config').doc('aiCleanBase').update({ data: { packVersion: WB_PACK.packVersion, updatedAt: Date.now() } }); } catch (ePV0) {}
      } catch (eAS0) {}
    }
    let rows = [];
    try {
      const r = await col.orderBy('updatedAt', 'desc').limit(100).get();
      rows = (r.data || []).map(normSkill).filter(Boolean);
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (/collection not exist|-502005/i.test(msg) || (e && e.errCode === -502005)) {
        await ensureCollection(SKILLS_COL);
        rows = [];
      } else {
        return { success: false, errMsg: '读取技能库失败：' + msg.slice(0, 100) };
      }
    }
    if (!isSuper) {
      rows = rows.filter(function (s) {
        return s.enabled && (myRole === 'admin' || s.visibleRoles.indexOf(myRole) >= 0);
      }).map(function (s) {
        s.callable = s.callableRoles.indexOf(myRole) >= 0;
        return s;
      });
    }
    return { success: true, items: rows, total: rows.length, canEdit: isSuper, myRole: myRole, cleanBase: cleanBase };
  }

  // v1.8.43：设/取消「默认技能」（仅超管）—— 设置后用户每次配单默认调用；同一时间只能有一个默认
  if (action === 'setDefault') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可设置默认技能' };
    const id = String(ev.id || '').trim();
    const on = ev.on !== false && ev.on !== 'false' && ev.on !== 0;
    try {
      if (on && id) {
        // 先取消其它默认，再设这个
        const all = await col.orderBy('updatedAt', 'desc').limit(100).get();
        for (let i = 0; i < (all.data || []).length; i++) {
          const x = all.data[i];
          if (x && x._id !== id && x.isDefault === true) { try { await col.doc(x._id).update({ data: { isDefault: false, updatedAt: Date.now() } }); } catch (eU) {} }
        }
        const r = await col.doc(id).get();
        if (!r || !r.data) return { success: false, errMsg: '技能不存在或已删除' };
        await col.doc(id).update({ data: { isDefault: true, updatedAt: Date.now() } });
        return { success: true, id: id, isDefault: true };
      }
      if (id) { try { await col.doc(id).update({ data: { isDefault: false, updatedAt: Date.now() } }); } catch (eU2) {} }
      return { success: true, id: id, isDefault: false };
    } catch (e) {
      return { success: false, errMsg: '设置默认技能失败：' + String((e && e.message) || e).slice(0, 80) };
    }
  }

  // 调用校验：某个技能当前用户能不能调用（前端点「调用」前先确认）
  if (action === 'canCall') {
    const id = String(ev.id || '').trim();
    if (!id) return { success: false, errMsg: '缺少技能 ID' };
    let d = null;
    try { const r = await col.doc(id).get(); d = r && r.data ? Object.assign({ _id: id }, r.data) : null; } catch (e) {}
    if (!d) return { success: false, errMsg: '技能不存在或已删除' };
    const s = normSkill(d);
    if (isSuper) return { success: true, canCall: true };
    const ok = s.enabled && s.visibleRoles.indexOf(myRole) >= 0 && s.callableRoles.indexOf(myRole) >= 0;
    return { success: true, canCall: ok, reason: ok ? '' : '当前身份无权调用该技能' };
  }

  // 写入类：仅超级管理员
  if (!isSuper) return { success: false, errMsg: '仅超级管理员可维护技能库' };

  if (action === 'add' || action === 'update') {
    const isUpd = action === 'update';
    const id = String(ev.id || '').trim();
    if (isUpd && !id) return { success: false, errMsg: '缺少技能 ID' };
    let old = null;
    if (isUpd) {
      try { const r = await col.doc(id).get(); old = r && r.data; } catch (e) { old = null; }
      if (!old) return { success: false, errMsg: '技能不存在或已删除' };
    }
    const name = String(ev.name == null ? (old ? old.name : '') : ev.name).trim().slice(0, 60);
    const content = String(ev.content == null ? (old ? old.content : '') : ev.content).trim().slice(0, 8000);
    if (!name || !content) return { success: false, errMsg: '技能名称和内容必填' };
    const desc = String(ev.desc == null ? (old ? old.desc : '') : ev.desc).trim().slice(0, 200);
    const pick = function (arr, fallback) {
      const r = Array.isArray(arr) ? arr.filter(function (x) { return SKILL_ROLES.indexOf(x) >= 0; }) : null;
      if (!r || !r.length) return fallback;
      return SKILL_ROLES.filter(function (x) { return r.indexOf(x) >= 0; });
    };
    const visibleRoles = pick(ev.visibleRoles, old ? (old.visibleRoles || SKILL_ROLES) : SKILL_ROLES);
    const callableRoles = pick(ev.callableRoles, old ? (old.callableRoles || SKILL_ROLES) : SKILL_ROLES);
    const tags = Array.isArray(ev.tags) ? ev.tags.slice(0, 12).map(function (x) { return String(x || '').trim().slice(0, 20); }).filter(Boolean) : (old && Array.isArray(old.tags) ? old.tags : []);
    const enabled = ev.enabled == null ? (old ? old.enabled !== false : true) : !!ev.enabled;
    const doc = { name: name, desc: desc, content: content, tags: tags, visibleRoles: visibleRoles, callableRoles: callableRoles, enabled: enabled, updatedAt: Date.now() };
    // v1.8.43：isDefault 由「设默认」单独控制（setDefault）；这里原样带上，避免更新时丢
    if (ev.isDefault !== undefined) doc.isDefault = !!ev.isDefault;
    if (isUpd) {
      await col.doc(id).update({ data: doc });
      return { success: true, id: id };
    }
    doc.createdBy = OPENID; doc.createdAt = Date.now();
    const res = await addWithEnsure(SKILLS_COL, doc);
    return { success: true, id: res && res._id };
  }

  if (action === 'batch') {
    const mode = ev.mode === 'overwrite' ? 'overwrite' : 'skip';
    const rawList = Array.isArray(ev.items) ? ev.items : [];
    if (!rawList.length) return { success: false, errMsg: '没有可导入的技能' };
    if (rawList.length > 50) return { success: false, errMsg: '一次最多导入 50 个技能' };
    let existing = [];
    try {
      const r = await col.limit(100).get();
      existing = r.data || [];
    } catch (e) {
      const msg = String((e && e.message) || '');
      if (/collection not exist|-502005/i.test(msg) || (e && e.errCode === -502005)) {
        try { await ensureCollection(SKILLS_COL); } catch (e2) {}
      } else {
        return { success: false, errMsg: '读取技能库失败：' + msg.slice(0, 100) };
      }
    }
    const byName = {};
    existing.forEach(function (x) { if (x && x.name && !byName[x.name]) byName[x.name] = x; });
    let added = 0, updated = 0, skipped = 0, failed = 0;
    const fails = [];
    for (let i = 0; i < rawList.length; i++) {
      const it = rawList[i] || {};
      const name = String(it.name == null ? '' : it.name).trim().slice(0, 60);
      const content = String(it.content == null ? '' : it.content).trim().slice(0, 8000);
      if (!name || !content) { failed++; if (fails.length < 10) fails.push('第 ' + (i + 1) + ' 条缺少技能名称或内容'); continue; }
      const desc = String(it.desc == null ? '' : it.desc).trim().slice(0, 200);
      const pickRoles = function (arr) {
        const r = Array.isArray(arr) ? arr.filter(function (x) { return SKILL_ROLES.indexOf(x) >= 0; }) : [];
        return r.length ? SKILL_ROLES.filter(function (x) { return r.indexOf(x) >= 0; }) : SKILL_ROLES.slice();
      };
      const visibleRoles = pickRoles(it.visibleRoles);
      const callableRoles = pickRoles(it.callableRoles);
      const tags = Array.isArray(it.tags) ? it.tags.slice(0, 12).map(function (x) { return String(x || '').trim().slice(0, 20); }).filter(Boolean) : [];
      const enabled = it.enabled === false ? false : true;
      const old = byName[name];
      try {
        if (old) {
          if (mode !== 'overwrite') { skipped++; continue; }
          await col.doc(old._id).update({ data: { desc: desc, content: content, tags: tags, visibleRoles: visibleRoles, callableRoles: callableRoles, enabled: enabled, updatedAt: Date.now() } });
          updated++;
          byName[name] = old;
        } else {
          const res = await addWithEnsure(SKILLS_COL, {
            name: name, desc: desc, content: content, tags: tags,
            visibleRoles: visibleRoles, callableRoles: callableRoles, enabled: enabled,
            createdBy: OPENID, createdAt: Date.now(), updatedAt: Date.now()
          });
          byName[name] = { _id: res && res._id, name: name };
          added++;
        }
      } catch (e) {
        failed++;
        if (fails.length < 10) fails.push(name + '（' + String((e && e.message) || '写入失败').slice(0, 40) + '）');
      }
    }
    return { success: true, added: added, updated: updated, skipped: skipped, failed: failed, total: rawList.length, fails: fails };
  }

  if (action === 'remove' || action === 'toggle') {
    const id = String(ev.id || '').trim();
    if (!id) return { success: false, errMsg: '缺少技能 ID' };
    let old = null;
    try { const r = await col.doc(id).get(); old = r && r.data; } catch (e) { old = null; }
    if (!old) return { success: false, errMsg: '技能不存在或已删除' };
    if (action === 'remove') { await col.doc(id).remove(); return { success: true }; }
    const enabled = ev.enabled == null ? (old.enabled === false) : !!ev.enabled;
    await col.doc(id).update({ data: { enabled: enabled, updatedAt: Date.now() } });
    return { success: true, enabled: enabled };
  }

  return { success: false, errMsg: '未知技能库操作' };
}

// ── 入口 ──────────────────────────────────────────────────────
// ── v1.8.48：成长中心（反馈归因 / 失败案例 / 评测回归 / 冲突复审 / 记忆治理）──
async function _ensureSet(col, id, doc) {
  try { await db.collection(col).doc(id).set({ data: doc }); return true; }
  catch (e) {
    const msg = String((e && e.message) || '');
    if (/collection not exists|-502005/i.test(msg) || (e && e.errCode === -502005)) {
      await ensureCollection(col);
      await db.collection(col).doc(id).set({ data: doc });
      return true;
    }
    return false;
  }
}
async function _listCol(col, where, orderField, limit) {
  try {
    let q = db.collection(col);
    if (where) q = q.where(where);
    if (orderField) q = q.orderBy(orderField, 'desc');
    const r = await q.limit(limit || 60).get();
    return (r && r.data) || [];
  } catch (e) { return []; }
}
async function handleGrowth(ev, OPENID) {
  const action = String(ev.action || '');
  const isSuper = await isSuperAdmin(OPENID);
  const now = Date.now();

  // ── 反馈归因案例 ────────────────────────────────────────────
  if (action === 'feedbackCases') {
    const where = isSuper ? (ev.status ? { status: String(ev.status) } : {}) : { openid: String(OPENID || '') };
    const rows = await _listCol('aiFeedbackCase', where, 'createdAt', isSuper ? 80 : 40);
    let up = 0, down = 0, pending = 0;
    rows.forEach(function (r) { if (r.value === 'regen') return; if (r.value === 'down') { down++; if (r.status === 'pending') pending++; } else up++; });
    return { success: true, items: rows, up: up, down: down, pending: pending, canReview: isSuper };
  }
  if (action === 'feedbackCaseDecide') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可处理归因' };
    const id = String(ev.id || '').trim();
    const decision = String(ev.decision || '');
    if (!id) return { success: false, errMsg: '缺少案例 ID' };
    let doc = null;
    try { const g = await db.collection('aiFeedbackCase').doc(id).get(); doc = g && g.data ? (Array.isArray(g.data) ? g.data[0] : g.data) : null; } catch (e) {}
    if (!doc) return { success: false, errMsg: '案例不存在' };
    if (decision === 'toPending') {
      // v1.8.155：知识沉淀审阅入口已停用 → 「转待审」不再写 aiKbPending（无人审核只会产生垃圾记录）
      return { success: true, skipped: true, reason: '知识沉淀审阅已停用，无需转待审' };
      const atts = Array.isArray(doc.attribution) ? doc.attribution : [];
      const idx = Number(ev.idx) || 0;
      const a = atts[idx] || atts[0];
      if (!a) return { success: false, errMsg: '该案例没有可采用的归因' };
      const title = ('【反馈归因·' + a.type + '】' + String(a.target || '').slice(0, 36)).slice(0, 80);
      const pendingDoc = {
        status: 'pending', scope: 'global', companyId: '', scopeName: '平台知识库', targetRole: 'super',
        title: title, intentKey: ('fbattr:' + GROWTH.simpleHash(a.type + '|' + a.target)).slice(0, 34),
        content: '【问题】' + String(doc.comment || doc.question || '').slice(0, 300) +
          '\n【归因对象】' + String(a.type || '') + '：' + String(a.target || '') +
          '\n【原因】' + String(a.why || '') + '\n【建议】' + String(a.suggest || '') +
          '\n说明：来自用户负反馈的自动归因，经管理员确认后才调整对应知识/规则/技能。',
        tags: ['训练沉淀', '反馈归因'], source: 'feedbackAttribution', memoryKind: 'training',
        originBy: String(doc.openid || ''), createdBy: OPENID, question: String(doc.question || '').slice(0, 300),
        attributionType: String(a.type || ''), attributionTarget: String(a.target || ''),
        createdAt: now, updatedAt: now
      };
      const res = await addWithEnsure('aiKbPending', pendingDoc);
      await db.collection('aiFeedbackCase').doc(id).update({ data: { status: 'converted', pendingId: res && res._id, updatedAt: now } }).catch(function () {});
      return { success: true, pendingId: res && res._id };
    }
    const st = decision === 'ignore' ? 'ignored' : 'resolved';
    await db.collection('aiFeedbackCase').doc(id).update({ data: { status: st, reviewedBy: OPENID, updatedAt: now } }).catch(function () {});
    return { success: true, status: st };
  }

  // ── 失败案例复盘 ────────────────────────────────────────────
  if (action === 'failureCases' || action === 'failureStats') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可查看失败案例' };
    const rows = await _listCol('aiFailureCase', null, 'createdAt', 80);
    if (action === 'failureCases') return { success: true, items: rows };
    const byType = {};
    rows.forEach(function (r) { const k = String(r.errType || 'error'); byType[k] = (Number(byType[k]) || 0) + 1; });
    return { success: true, total: rows.length, byType: byType };
  }

  // ── 评测集 CRUD ────────────────────────────────────────────
  if (action === 'evalCaseList') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可查看评测集' };
    const rows = await _listCol('aiEvalCases', null, 'updatedAt', 100);
    return { success: true, items: rows };
  }
  if (action === 'evalCaseAdd' || action === 'evalCaseUpdate') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可编辑评测集' };
    const id = action === 'evalCaseUpdate' ? String(ev.id || '').trim() : ('ec_' + GROWTH.simpleHash(String(ev.question || '') + '|' + now));
    if (!String(ev.question || '').trim()) return { success: false, errMsg: '缺少测试问题' };
    const doc = {
      title: String(ev.title || '').slice(0, 60) || String(ev.question || '').slice(0, 40),
      question: String(ev.question || '').trim().slice(0, 1000),
      expected: ev.expected && typeof ev.expected === 'object' ? ev.expected : {},
      tags: Array.isArray(ev.tags) ? ev.tags.slice(0, 8) : [],
      enabled: ev.enabled !== false, updatedAt: now, createdAt: Number(ev.createdAt) || now
    };
    await _ensureSet('aiEvalCases', id, doc);
    return { success: true, id: id };
  }
  if (action === 'evalCaseRemove') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可删除评测用例' };
    try { await db.collection('aiEvalCases').doc(String(ev.id || '')).remove(); return { success: true }; }
    catch (e) { return { success: false, errMsg: '删除失败' }; }
  }

  // ── 评测执行：offline（对历史结果确定性校验）/ replay（起 aiChat 任务回放）────
  if (action === 'evalRun' || action === 'evalCollect') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可执行评测' };
    const mode = ev.mode === 'replay' ? 'replay' : 'offline';
    const version = String(ev.version || '').slice(0, 40);
    const runId = String(ev.runId || '').slice(0, 40) || ('run_' + now);
    let cases = await _listCol('aiEvalCases', { enabled: true }, 'updatedAt', 100);
    const only = Array.isArray(ev.caseIds) ? ev.caseIds : [];
    if (only.length) cases = cases.filter(function (c) { return only.indexOf(c._id) >= 0; });
    cases = cases.slice(0, 10);
    if (!cases.length) return { success: false, errMsg: '评测集为空或没有启用的用例' };
    const results = [];
    if (action === 'evalRun' && mode === 'replay') {
      // 云函数自调用无 OPENID，无法提交对话任务；回放由客户端逐条 submitTask 后调 evalBind 登记 taskId，
      // 全部完成后调 evalCollect 收卷评分（单次云函数也不受 3s/300s 限制）。
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i];
        results.push({ caseId: c._id, title: c.title, question: c.question, expected: c.expected || {} });
      }
      return { success: true, mode: mode, runId: runId, version: version, needClient: true, items: results };
    }
    if (action === 'evalBind') {
      if (!isSuper) return { success: false, errMsg: '仅超级管理员可登记回放任务' };
      const runId2 = String(ev.runId || '').slice(0, 40);
      const caseId2 = String(ev.caseId || '').trim();
      const taskId2 = String(ev.taskId || '').trim();
      if (!runId2 || !caseId2 || !taskId2) return { success: false, errMsg: '缺少 runId / caseId / taskId' };
      let cs = await _listCol('aiEvalCases', { enabled: true }, 'updatedAt', 100);
      const c2 = cs.find(function (x) { return x._id === caseId2; });
      await _ensureSet('aiEvalRuns', 'er_' + GROWTH.simpleHash(runId2 + '|' + caseId2), {
        runId: runId2, version: String(ev.version || '').slice(0, 40), caseId: caseId2,
        title: c2 ? c2.title : '', question: c2 ? c2.question : '', expected: (c2 && c2.expected) || {},
        taskId: taskId2, status: 'running', createdAt: now, updatedAt: now
      });
      return { success: true };
    }
    // offline / evalCollect：从 aiTasks 取结果并跑确定性校验
    let tasks = await _listCol('aiTasks', null, 'finishedAt', 300);
    tasks = tasks.filter(function (t) { return t && t.status === 'done' && t.result; });
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      let hit = null;
      if (action === 'evalCollect') {
        const runs = await _listCol('aiEvalRuns', { runId: runId }, 'createdAt', 50);
        const run = runs.find(function (x) { return x && x.caseId === c._id; });
        if (run && run.taskId) hit = tasks.find(function (t) { return t._id === run.taskId; });
      } else {
        hit = tasks.find(function (t) {
          const m = String((t.payload && t.payload.message) || '').trim();
          return m && (m === String(c.question || '').trim() || m.indexOf(String(c.question || '').trim()) >= 0 || String(c.question || '').trim().indexOf(m) >= 0);
        });
      }
      const chk = hit ? GROWTH.evalCheck(hit.result, c.expected || {}, { caseId: c._id })
        : { pass: false, score: 0, passed: 0, total: 0, checks: [], reason: '无对应历史结果' };
      const runDocId = 'er_' + GROWTH.simpleHash(runId + '|' + c._id);
      await _ensureSet('aiEvalRuns', runDocId, {
        runId: runId, version: version, caseId: c._id, title: c.title, question: c.question,
        expected: c.expected || {}, taskId: hit ? hit._id : '', status: hit ? 'done' : 'missing',
        pass: chk.pass, score: chk.score, passed: chk.passed, total: chk.total, checks: chk.checks,
        createdAt: now, updatedAt: now
      });
      results.push({ caseId: c._id, title: c.title, pass: chk.pass, score: chk.score, checks: chk.checks });
    }
    const passed = results.filter(function (x) { return x.pass; }).length;
    return { success: true, mode: action === 'evalCollect' ? 'collect' : 'offline', runId: runId, version: version,
      total: results.length, passed: passed, passRate: results.length ? Math.round((passed / results.length) * 100) : 0, items: results };
  }
  if (action === 'evalStats') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可查看评测统计' };
    const rows = await _listCol('aiEvalRuns', null, 'updatedAt', 300);
    const byRun = {};
    const failItems = {};
    rows.forEach(function (r) {
      const k = String(r.runId || '');
      if (!byRun[k]) byRun[k] = { runId: k, version: String(r.version || ''), total: 0, passed: 0, scoreSum: 0, at: Number(r.createdAt) || 0 };
      byRun[k].total++;
      if (r.pass) byRun[k].passed++;
      byRun[k].scoreSum += Number(r.score) || 0;
      byRun[k].at = Math.max(byRun[k].at, Number(r.createdAt) || 0);
      (Array.isArray(r.checks) ? r.checks : []).forEach(function (c) {
        if (c && !c.pass) { const ck = String(c.name || ''); failItems[ck] = (Number(failItems[ck]) || 0) + 1; }
      });
    });
    const runs = Object.keys(byRun).map(function (k) {
      const x = byRun[k];
      return { runId: x.runId, version: x.version, total: x.total, passed: x.passed,
        passRate: x.total ? Math.round((x.passed / x.total) * 100) : 0,
        avgScore: x.total ? Math.round(x.scoreSum / x.total) : 0, at: x.at };
    }).sort(function (a, b) { return b.at - a.at; }).slice(0, 20);
    const topFails = Object.keys(failItems).map(function (k) { return { name: k, count: failItems[k] }; })
      .sort(function (a, b) { return b.count - a.count; }).slice(0, 10);
    return { success: true, runs: runs, topFails: topFails };
  }

  // ── 知识 / 规则冲突与过期复审 ────────────────────────────────
  if (action === 'conflictReview') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可查看冲突复审' };
    const rules = await _listCol('aiRules', { enabled: true }, 'priority', 40);
    const kb = await _listCol('aiKnowledge', null, 'updatedAt', 200);
    // v1.8.56：每条冲突带出「双方」可选项（a/b：id + 标题 + 当前状态），让超管能选「停用哪条 / 保留哪条」
    //   原来只有「停用其一」且只停第一条 → 用户分了清哪条该留、没法自选
    // v1.8.62：a/b 带出 conflictOp（keep=已保留 / disable=已停用 / touch=已复审）—— 复审后卡片上显示标签
    const OP_TEXT = { keep: '已保留', disable: '已停用', touch: '已复审' };
    const opOf = function (x) {
      if (!x) return '';
      const op = String(x.conflictOp || '');
      return OP_TEXT[op] ? op : '';
    };
    const conflictRow = function (kind, left, right, c) {
      const L = { id: String(left._id || ''), title: String(left.title || ''), content: String(left.content || '').slice(0, 120), op: opOf(left), opText: OP_TEXT[opOf(left)] || '' };
      const R = { id: String(right._id || right.id || ''), title: String(right.title || c.title || ''), content: String(right.content || '').slice(0, 120), op: opOf(right), opText: OP_TEXT[opOf(right)] || '' };
      return { kind: kind, id: L.id, title: L.title, otherId: R.id, otherTitle: R.title, type: c.type, detail: c.detail, a: L, b: R, key: String(L.id) + '__' + String(R.id) + '__' + kind };
    };
    const conflicts = [];
    for (let i = 0; i < rules.length; i++) {
      const cs = GROWTH.detectConflicts(rules[i], rules.slice(i + 1), 'rule');
      cs.forEach(function (c) {
        const other = rules.find(function (x) { return x && String(x._id) === String(c.id); }) || { _id: c.id, title: c.title };
        conflicts.push(conflictRow('rule', rules[i], other, c));
      });
    }
    const kbScan = kb.slice(0, 120);
    for (let i = 0; i < kbScan.length; i++) {
      const cs = GROWTH.detectConflicts(kbScan[i], kbScan.slice(i + 1), 'kb');
      cs.forEach(function (c) {
        const other = kbScan.find(function (x) { return x && String(x._id) === String(c.id); }) || { _id: c.id, title: c.title };
        conflicts.push(conflictRow('kb', kbScan[i], other, c));
      });
    }
    // v1.8.62：复审记录 —— 最近处理过的条目（停用/保留/复审）即使已不在冲突列表，也列出来带标签
    //   数据源：条目文档上的 conflictOp / conflictAt（conflictResolve 写入），按时间倒序取 40 条
    const recentAll = []
      .concat(rules.map(function (x) { return { kind: 'rule', x: x }; }))
      .concat(kb.map(function (x) { return { kind: 'kb', x: x }; }))
      .filter(function (o) { return opOf(o.x) && Number(o.x.conflictAt || 0) > 0; });
    const recent = recentAll.sort(function (p, q) { return (Number(q.x.conflictAt) || 0) - (Number(p.x.conflictAt) || 0); }).slice(0, 40)
      .map(function (o) {
        const op = opOf(o.x);
        return { kind: o.kind, id: String(o.x._id || ''), title: String(o.x.title || ''), op: op, opText: OP_TEXT[op] || '', at: Number(o.x.conflictAt || 0), by: String(o.x.conflictBy || '') };
      });
    const staleDays = Math.max(30, Number(ev.staleDays) || 90);
    const cutoff = now - staleDays * 86400000;
    const stale = kb.filter(function (x) { return x && Number(x.updatedAt || x.createdAt) < cutoff; }).slice(0, 40)
      .map(function (x) { return { id: x._id, title: x.title, updatedAt: x.updatedAt || x.createdAt, days: Math.round((now - Number(x.updatedAt || x.createdAt)) / 86400000) }; });
    return { success: true, conflicts: conflicts.slice(0, 40), stale: stale, staleDays: staleDays, recent: recent };
  }
  if (action === 'conflictResolve') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可处理复审' };
    const kind = ev.kind === 'rule' ? 'rule' : 'kb';
    const id = String(ev.id || '');
    const op = String(ev.op || '');
    const col = kind === 'rule' ? 'aiRules' : 'aiKnowledge';
    if (!id) return { success: false, errMsg: '缺少条目 ID' };
    // v1.8.56：支持「按选择处理」——停用指定条目 / 保留指定条目；一次可传多条 ids
    const ids = (Array.isArray(ev.ids) ? ev.ids : [id]).map(function (x) { return String(x || '').trim(); }).filter(Boolean).slice(0, 20);
    // v1.8.61：返回每条被处理条目的标题 + 生效后状态，前端据此明确提示「哪条生效了」
    const touched = [];
    const readTitle = async function (xid) {
      try { const r = await db.collection(col).doc(xid).get(); return (r && r.data && String(r.data.title || '')) || ''; } catch (e) { return ''; }
    };
    // v1.8.62：把复审结论写进条目本身（conflictOp / conflictAt / conflictBy）→ 卡片上能显示「已保留 / 已停用」标签
    const stamp = function (xid) {
      return { conflictOp: op, conflictAt: now, conflictBy: String(OPENID || ''), reviewedAt: now, updatedAt: now };
    };
    if (op === 'disable') {
      for (let i = 0; i < ids.length; i++) {
        const t = await readTitle(ids[i]);
        const d1 = stamp(ids[i]);
        if (kind === 'rule') d1.enabled = false; else d1.stale = true;
        await db.collection(col).doc(ids[i]).update({ data: d1 }).catch(function () {});
        touched.push({ id: ids[i], title: t, state: 'disabled' });
      }
    } else if (op === 'keep') {
      // 保留 = 确认「以它为准」：规则重新启用；知识库清掉 stale 标记并记 reviewedAt
      for (let i = 0; i < ids.length; i++) {
        const t = await readTitle(ids[i]);
        const d2 = stamp(ids[i]);
        if (kind === 'rule') d2.enabled = true; else d2.stale = false;
        await db.collection(col).doc(ids[i]).update({ data: d2 }).catch(function () {});
        touched.push({ id: ids[i], title: t, state: 'kept' });
      }
    } else if (op === 'touch') {
      const t = await readTitle(id);
      await db.collection(col).doc(id).update({ data: stamp(id) }).catch(function () {});
      touched.push({ id: id, title: t, state: 'touched' });
    } else if (op === 'delete' && kind === 'kb') {
      const t = await readTitle(id);
      await db.collection(col).doc(id).remove().catch(function () {});
      touched.push({ id: id, title: t, state: 'deleted' });
    } else return { success: false, errMsg: '未知操作' };
    // 记一笔复审留痕（哪条被停用/保留），便于回溯
    try {
      await addWithEnsure('aiConflictLog', { kind: kind, op: op, ids: ids, titles: touched.map(function (x) { return x.title; }), by: OPENID, createdAt: now });
    } catch (eLog) {}
    // v1.8.60：知识库被停用/保留后必须 bump 缓存版本 —— 否则 aiChat 的 aiKbCache 聚合缓存/内存缓存
    //   仍是旧内容（含已停用条目），停用不立刻生效。
    try { if (kind === 'kb' && (op === 'disable' || op === 'keep')) await bumpKbVersion(); } catch (eBV3) {}
    return { success: true, handled: ids.length, kind: kind, touched: touched };
  }

  // ── 工具策略（动态启停既有白名单工具，无需改代码）────────────────
  const TOOL_WHITELIST = ['search_products', 'get_product_detail', 'match_product', 'list_categories', 'check_duplicate', 'verify_quote'];
  if (action === 'toolPolicyGet') {
    let d = null;
    try { const r = await db.collection('config').doc('aiToolPolicy').get(); d = r && r.data ? r.data : null; } catch (e) {}
    const enabled = (d && Array.isArray(d.enabled) ? d.enabled : TOOL_WHITELIST).filter(function (x) { return TOOL_WHITELIST.indexOf(x) >= 0; });
    // v1.8.56：工具中文名/说明（用户看不懂英文专业名）—— 前端按 name 映射中文标签 + 一句白话解释
    const TOOL_LABELS = {
      search_products: { name: '搜索商品库', desc: '按品类 / 关键词 / 品牌查库里有哪些型号，是选型的第一手依据' },
      get_product_detail: { name: '查看商品详情', desc: '按型号取完整参数与参考价（精确查某一款）' },
      match_product: { name: '型号匹配库内标准型号', desc: '把候选型号对齐到库里的标准型号，判断是否真的有这款' },
      list_categories: { name: '列出商品品类', desc: '看库里有哪些品类（类别名），便于按品类检索' },
      check_duplicate: { name: '清单查重', desc: '检查某个型号是否已经在当前清单里，避免重复配' },
      verify_quote: { name: '核对配单清单', desc: '逐行回查商品库真实性（名称/类别/品牌/安装方式/参考价），自查清单是否选对' }
    };
    const labels = {};
    TOOL_WHITELIST.forEach(function (n) { labels[n] = TOOL_LABELS[n] || { name: n, desc: '' }; });
    return { success: true, enabled: enabled.length ? enabled : TOOL_WHITELIST.slice(), all: TOOL_WHITELIST.slice(), labels: labels, canEdit: isSuper };
  }
  if (action === 'toolPolicySet') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可调整工具策略' };
    const want = Array.isArray(ev.enabled) ? ev.enabled.filter(function (x) { return TOOL_WHITELIST.indexOf(x) >= 0; }) : [];
    if (!want.length) return { success: false, errMsg: '至少保留一个工具' };
    await db.collection('config').doc('aiToolPolicy').set({ data: { enabled: want, updatedBy: OPENID, updatedAt: now } }).catch(function () {});
    return { success: true, enabled: want };
  }

  // ── 技能执行指标与从成功轨迹提炼的技能候选 ────────────────────────
  if (action === 'skillMetrics') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可查看技能表现' };
    const rows = await _listCol('aiSkillMetrics', null, 'createdAt', 80);
    const bySkill = {};
    rows.forEach(function (r) {
      const k = String(r.skillName || r.skillId || '未命名');
      if (!bySkill[k]) bySkill[k] = { name: k, total: 0, withTable: 0, noQuote: 0, atGate: 0, stageOk: 0 };
      const x = bySkill[k];
      x.total++;
      if (r.hasTable) x.withTable++;
      if (r.noQuoteJson) x.noQuote++;
      if (r.atGate) x.atGate++;
      if (r.stageMatched) x.stageOk++;
    });
    return { success: true, items: rows, bySkill: Object.keys(bySkill).map(function (k) { return bySkill[k]; }) };
  }
  if (action === 'skillCandidates') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可查看技能候选' };
    const rows = await _listCol('aiSkillCandidates', null, 'createdAt', 50);
    return { success: true, items: rows };
  }
  if (action === 'skillCandidateAdopt') {
    if (!isSuper) return { success: false, errMsg: '仅超级管理员可采用技能候选' };
    const id = String(ev.id || '').trim();
    const doc = (await _listCol('aiSkillCandidates', null, 'createdAt', 50)).find(function (x) { return x._id === id; });
    if (!doc) return { success: false, errMsg: '候选不存在' };
    const res = await addWithEnsure('aiSkills', {
      name: String(doc.name || '').slice(0, 60), desc: String(doc.desc || '').slice(0, 200),
      content: String(doc.content || '').slice(0, 8000), tags: ['轨迹提炼'],
      visibleRoles: ['visitor', 'wholesaler', 'dealer'], callableRoles: ['visitor', 'wholesaler', 'dealer'],
      enabled: true, isDefault: false, createdBy: OPENID, createdAt: now, updatedAt: now
    });
    await db.collection('aiSkillCandidates').doc(id).update({ data: { status: 'adopted', skillId: res && res._id, updatedAt: now } }).catch(function () {});
    return { success: true, id: res && res._id };
  }

  return { success: false, errMsg: '未知成长操作: ' + action };
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const ev = event || {};
  try {
    if (!OPENID) return { success: false, errMsg: '未登录' };
    const scope = ev.scopeGroup || ev.group || '';
    if (scope === 'model') return await handleModel(ev, OPENID);
    if (scope === 'kb') return await handleKb(ev, OPENID);
    if (scope === 'quota') return await handleQuota(ev, OPENID);
    if (scope === 'rules') return await handleRules(ev, OPENID);
    if (scope === 'relations') return await handleRelations(ev, OPENID);
    if (scope === 'skills') return await handleSkills(ev, OPENID);
    if (scope === 'growth') return await handleGrowth(ev, OPENID);
    // 兼容：按 action 自动分流
    if (/^(getMy|saveMine|deleteMine|savePlatform|togglePlatformOpen|saveCompany|deleteCompanyModel|test|balance)$/.test(ev.action || '')) return await handleModel(ev, OPENID);
    if (/^(list|add|addMany|update|remove|count|getEmbed|saveEmbed|testEmbed|synList|synAdd|synRemove|learnLog|autoLearnSwitch|memLongList|memLongDecide|cleanBaseStatus|cleanBaseSet|cleanBaseWipe|cleanBaseImport|livePriceStatus|livePriceSet|livePriceRefresh|livePriceSyncProducts|livePriceImport)$/.test(ev.action || '')) return await handleKb(ev, OPENID);
    if (/^(check|consume|feedback|feedbackStats|stat|stats)$/.test(ev.action || '')) return await handleQuota(ev, OPENID);
    if (/^(rulesList|rulesAdd|rulesUpdate|rulesRemove|rulesToggle|rulesSeed|rulesBatch|rulesPatch|rulesAudit|rulesDelete|rulesPatchAiChat)$/.test(ev.action || '')) {
      return await handleRules(Object.assign({}, ev, { action: ev.action.replace(/^rules/, '').toLowerCase() }), OPENID);
    }
    if (/^(relationsList|relationsAdd|relationsUpdate|relationsRemove|relationsToggle)$/.test(ev.action || '')) {
      return await handleRelations(Object.assign({}, ev, { action: ev.action.replace(/^relations/, '').toLowerCase() }), OPENID);
    }
    if (/^(feedbackCases|feedbackCaseDecide|failureCases|failureStats|evalCaseList|evalCaseAdd|evalCaseUpdate|evalCaseRemove|evalRun|evalBind|evalCollect|evalStats|conflictReview|conflictResolve)$/.test(ev.action || '')) {
      return await handleGrowth(ev, OPENID);
    }
    return { success: false, errMsg: '未知操作' };
  } catch (e) {
    return { success: false, errMsg: '服务异常：' + ((e && e.message) || String(e)) };
  }
};

exports._test = { normalizeOpenRoles: normalizeOpenRoles, isPlatformOpenFor: isPlatformOpenFor, canReviewPending: canReviewPending, resolveLearnScope: resolveLearnScope, isGeneralizablePrinciple: isGeneralizablePrinciple };
