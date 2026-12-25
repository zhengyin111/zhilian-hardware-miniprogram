// Claw/ai_settings_harness.js —— v1.6.30 通用设置「AI 设置」后端行为验证
//
// 覆盖用户反馈的 4 个问题：
//   1. 「公司模型」显示我还没有加入公司（实际有自己创建的公司）→ getMy.company 只要在公司在就要有（哪怕没配模型）；
//   2. 选「公用模型」退出再进变「个人模型」→ getMy.effectiveMode 以实际可用来源为准（按用户偏好校验）；
//   3. 模型余额 → action=balance（DeepSeek /user/balance 解析；无公开接口的返回友好提示；key 不回显）；
//   4. myCompany 兜底（ownerOpenid / linkedOpenid / members / admins / users.companyId）。
// 运行：node Claw/ai_settings_harness.js
const Module = require('module');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const _crypto = require(path.join(ROOT, 'cloudfunctions', 'aiConfig', '_crypto.js'));

const store = { users: [], customers: [], config: [], aiUserKeys: [], aiCompanyKeys: [], aiKnowledge: [] };
let nextId = 1;
let curOpenid = 'u-owner';

function match(doc, where) {
  if (!where) return true;
  if (where.$or) return where.$or.some(function (w) { return match(doc, w); });
  return Object.keys(where).every(function (k) {
    const v = where[k];
    if (v && typeof v === 'object' && v.$in) return Array.isArray(doc[k]) ? doc[k].some(function (x) { return v.$in.indexOf(x) >= 0; }) : v.$in.indexOf(doc[k]) >= 0;
    // 云数据库语义：字段是数组时等值匹配 = 数组包含该值（where({ members: openid }) / where({ admins: openid })）
    if (Array.isArray(doc[k])) return doc[k].indexOf(v) >= 0;
    return doc[k] === v;
  });
}
const _ = { or: (a) => ({ $or: a }), in: (a) => ({ $in: a }), exists: () => ({ $exists: true }), inc: (n) => ({ $inc: n }), neq: (n) => ({ $ne: n }) };
function collection(name) {
  if (!store[name]) store[name] = [];
  const self = { _where: null, _skip: 0, _limit: 100 };
  self.where = function (w) { self._where = w; return self; };
  self.orderBy = function () { return self; };
  self.skip = function (n) { self._skip = n; return self; };
  self.limit = function (n) { self._limit = n; return self; };
  self.field = function () { return self; };
  self.doc = function (id) {
    return {
      get: function () {
        const d = store[name].find(function (x) { return x._id === id; });
        if (!d) return Promise.reject(new Error('document not exists'));
        return Promise.resolve({ data: JSON.parse(JSON.stringify(d)) });
      },
      update: function (o) { const d = store[name].find(function (x) { return x._id === id; }); if (d) Object.assign(d, o.data); return Promise.resolve({ stats: { updated: d ? 1 : 0 } }); },
      set: function (o) { const d = store[name].find(function (x) { return x._id === id; }); if (d) Object.assign(d, o.data); else store[name].push(Object.assign({ _id: id }, o.data)); return Promise.resolve({}); }
    };
  };
  self.get = function () {
    const rows = store[name].filter(function (x) { return match(x, self._where); }).slice(self._skip, self._skip + self._limit);
    return Promise.resolve({ data: JSON.parse(JSON.stringify(rows)) });
  };
  self.add = function (o) { const id = name + '_' + (nextId++); store[name].push(Object.assign({ _id: id }, JSON.parse(JSON.stringify(o.data)))); return Promise.resolve({ _id: id }); };
  return self;
}
const db = { command: _, collection: collection, createCollection: () => Promise.resolve() };
const cloud = { init() {}, database() { return db; }, DYNAMIC_CURRENT_ENV: 'x', getWXContext() { return { OPENID: curOpenid }; } };

const origLoad = Module._load;
Module._load = function (req) { if (req === 'wx-server-sdk') return cloud; return origLoad.apply(this, arguments); };

// 假 https：按 URL 返回不同余额
let httpsMode = 'deepseek-cny';
const https = require('https');
https.request = function (opts, cb) {
  const req = { on: () => req, setTimeout: () => req, destroy: () => req, write: () => req, end: () => {
    let status = 200, body = {};
    if (/\/user\/balance/.test(opts.path || '')) {
      if (httpsMode === 'deepseek-cny') body = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' }] };
      else if (httpsMode === 'deepseek-err') { status = 401; body = { error: { message: 'Authentication Fails' } }; }
      else if (httpsMode === 'deepseek-empty') body = { is_available: false, balance_infos: [] };
    } else if (/credit_grants/.test(opts.path || '')) { status = 404; body = { error: { message: 'not found' } }; }
    else if (/subscription/.test(opts.path || '')) { status = 404; body = { error: { message: 'not found' } }; }
    else { status = 404; body = {}; }
    const buf = Buffer.from(JSON.stringify(body), 'utf8');
    setTimeout(function () { const res = { statusCode: status, headers: {}, on: function (ev, fn) { if (ev === 'data') fn(buf); if (ev === 'end') fn(); return res; } }; cb(res); }, 0);
  } };
  return req;
};

const fn = require(path.join(ROOT, 'cloudfunctions', 'aiConfig', 'index.js'));
const ai = async function (ev) { return await fn.main(Object.assign({ scopeGroup: 'model' }, ev)); };

let pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + label); }
  else { fail++; console.log('  ✖ ' + label + (extra ? ('  ' + extra) : '')); }
}

(async () => {
  // 造数：owner 创建了公司（ownerOpenid + linkedOpenid + members），超管
  store.users.push({ _id: 'u1', _openid: 'u-owner', role: 'admin', isSuper: true });
  const encKey = _crypto.encrypt('sk-fake-key-1234567890');
  store.customers.push({ _id: 'co1', company: '我的公司', ownerOpenid: 'u-owner', linkedOpenid: 'u-owner', members: ['u-owner'], admins: ['u-owner'], platformAdmin: true });

  console.log('— 1. 有公司但在公司模型页显示「你还没有加入公司」（v1.6.30 前 getMy.company 为 null）');
  curOpenid = 'u-owner';
  const g1 = await ai({ action: 'getMy', useMode: 'admin' });
  ok('getMy.company 非空且 companyName=我的公司', !!(g1.company && g1.company.companyName === '我的公司'), JSON.stringify(g1.company));
  ok('未配置公司模型时 hasModel=false 但公司信息仍在', g1.company && g1.company.hasModel === false && g1.company.hasKey === false, JSON.stringify(g1.company));
  ok('canEdit=true（本人是创建者）', g1.company && g1.company.canEdit === true);

  console.log('— 2. 选「公用模型」退出再进变「个人模型」→ effectiveMode 对账');
  // 只有个人模型 + 公用模型开放（无公司模型）
  store.aiUserKeys.push({ _id: 'k1', _openid: 'u-owner', provider: 'deepseek', model: 'deepseek-chat', apiKey: encKey });
  store.config.push({ _id: 'aiModel', enabled: true, openToAll: true, provider: 'deepseek', model: 'deepseek-chat', apiKey: encKey });
  const g2a = await ai({ action: 'getMy', useMode: 'admin' });
  ok('偏好 admin（公用）→ effectiveMode=admin（不回退成 my）', g2a.effectiveMode === 'admin', JSON.stringify(g2a.effectiveMode));
  const g2b = await ai({ action: 'getMy', useMode: 'my' });
  ok('偏好 my → effectiveMode=my', g2b.effectiveMode === 'my');
  // 公用关闭 + 偏好 admin → 回落 my
  store.config[0].openToAll = false;
  const g2c = await ai({ action: 'getMy', useMode: 'admin' });
  ok('公用关闭且偏好 admin → 回落 my', g2c.effectiveMode === 'my', JSON.stringify(g2c.effectiveMode));
  ok('platform.available=false', g2c.platform && g2c.platform.available === false);
  // 恢复公用开放
  store.config[0].openToAll = true;

  console.log('— 3. 余额查询（DeepSeek /user/balance）');
  httpsMode = 'deepseek-cny';
  const b1 = await ai({ action: 'balance', target: 'my', provider: 'deepseek' });
  ok('DeepSeek 余额解析成功 text 含 ¥12.34', b1 && b1.ok && /¥12\.34/.test(b1.balance.text || ''), JSON.stringify(b1));
  ok('余额含赠送/充值拆分', !!(b1.balance && /赠送/.test(b1.balance.text || '') && /充值/.test(b1.balance.text || '')), b1.balance && b1.balance.text);
  ok('余额 text 不含 API Key 明文', !/sk-fake-key/.test(JSON.stringify(b1)));
  httpsMode = 'deepseek-err';
  const b2 = await ai({ action: 'balance', target: 'admin', provider: 'deepseek' });
  ok('Key 无效 → ok:false + 人话 errMsg（不崩）', b2 && b2.ok === false && /Authentication Fails/.test(b2.errMsg || ''), JSON.stringify(b2));
  httpsMode = 'deepseek-empty';
  const b3 = await ai({ action: 'balance', target: 'my', provider: 'deepseek' });
  ok('接口未返回余额 → ok:false 友好提示', b3 && b3.ok === false && /未返回余额/.test(b3.errMsg || ''), JSON.stringify(b3));
  httpsMode = 'deepseek-cny';
  const b4 = await ai({ action: 'balance', target: 'my', provider: 'qwen' });
  ok('通义千问无公开余额接口 → ok:false 提示去官网', b4 && b4.ok === false && /未提供余额查询/.test(b4.errMsg || ''), JSON.stringify(b4));
  const b5 = await ai({ action: 'balance', target: 'my', provider: 'doubao' });
  ok('豆包无公开余额接口 → ok:false', b5 && b5.ok === false);

  console.log('— 4. myCompany 各路径兜底');
  // 4a 仅 members 成员（员工）
  store.customers.push({ _id: 'co2', company: '二号公司', ownerOpenid: 'u-boss', members: ['u-staff'], admins: [] });
  curOpenid = 'u-staff';
  const g4a = await ai({ action: 'getMy', useMode: 'admin' });
  ok('members 员工也识别到公司', g4a.company && g4a.company.companyName === '二号公司' && g4a.company.canEdit === false, JSON.stringify(g4a.company));
  // 4b 仅 admins 名单
  store.customers.push({ _id: 'co3', company: '三号公司', ownerOpenid: 'u-x', members: [], admins: ['u-mgr'] });
  curOpenid = 'u-mgr';
  const g4b = await ai({ action: 'getMy', useMode: 'admin' });
  ok('admins 名单管理员识别到公司且 canEdit=true', g4b.company && g4b.company.companyName === '三号公司' && g4b.company.canEdit === true, JSON.stringify(g4b.company));
  // 4c users.companyId 兜底
  store.users.push({ _id: 'u2', _openid: 'u-old', role: 'wholesaler', companyId: 'co3' });
  curOpenid = 'u-old';
  const g4c = await ai({ action: 'getMy', useMode: 'admin' });
  ok('users.companyId 兜底识别公司', g4c.company && g4c.company.companyName === '三号公司', JSON.stringify(g4c.company));
  // 4d 真的没公司
  curOpenid = 'u-nobody';
  const g4d = await ai({ action: 'getMy', useMode: 'admin' });
  ok('真没公司 → company=null', g4d.company === null);

  console.log('— 5. saveCompany / saveMine 后用 getMy 拿到的字段（含 hasKey / canEdit）');
  curOpenid = 'u-owner';
  const s1 = await ai({ action: 'saveCompany', provider: 'deepseek', model: 'deepseek-chat', apiKey: 'sk-co-key-000000' });
  ok('saveCompany 成功', s1 && s1.success, JSON.stringify(s1));
  const g5 = await ai({ action: 'getMy', useMode: 'admin' });
  ok('公司模型生效：company.hasModel=true, hasKey=true', g5.company.hasModel === true && g5.company.hasKey === true, JSON.stringify(g5.company));
  ok('getMy 不返回 apiKey 明文', !/sk-co-key-000000/.test(JSON.stringify(g5)));
  curOpenid = 'u-staff';
  const g5b = await ai({ action: 'getMy', useMode: 'company' });
  ok('员工（二号公司）看不到一号公司模型；偏好 company 但无公司模型 → 回落可用来源', g5b.effectiveMode !== 'company', JSON.stringify({ eff: g5b.effectiveMode, co: g5b.company && g5b.company.companyName }));

  console.log('\n通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
