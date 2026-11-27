// etype_harness.js —— 验证「经手人 = 只能从 ERP 职员表（etypeid/efullname）选 + 双点校验」。
// 2026-10-15 用户实测：手填错编号也能保存，直到开单 ERP 才报「对不上职员」⇒ 业绩算错人。
//
// 修复面（本 harness 全部用真代码验证，shim 拦截、不联网、不碰生产库）：
//   erpApi：fetchEtypeList（分页拉职员表 + 去重 + 写 erpEtypes 快照）/ etypeList / etypeRefresh /
//           pickEtypeRow（etypeid/efullname/isstop + '0'=空口径）/ createOrder 开单前 checkEtypeValid 拦截
//   customers：save / saveHandler / batchSave 三处落库前 etypeCheckLocal 校验
//
// 场景：
//   E1 etypeRefresh 连 ERP 拉职员表（分页 200/页）→ 3 名职员入库 + 快照落库
//   E2 etypeList 读快照回同样 3 条
//   K1 saveHandler 传职员表里没有的编号 → 拒绝，errMsg 说人话
//   K2 saveHandler 传 '0' → 拒绝（0 = ERP 未设置口径）
//   K3 saveHandler 传停用职员 → 拒绝并点名
//   K4 saveHandler 传有效职员 → 通过且写库
//   K5 save（编辑表单）传无效编号 → 拒绝、ERP 绑定字段不动
//   K6 batchSave 坏行进 fails 报行号、好行正常写入
//   K7 batchSave 老模板（无经手人列）→ 不触发校验、不抹已有值
//   K8 快照空（erpEtypes 无文档）→ unverified 放行（开单侧还有一道严拦）
//   C1 createOrder 开单报文前：无效经手人 → 拒单（源码形态断言 + checkEtypeValid 单测）
//
// 🚨 全程 shim 拦截 HTTP 与 wx-server-sdk。
const Module = require('module');
const path = require('path');
const http = require('http');
const https = require('https');
const { EventEmitter } = require('events');

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const erpPath = path.join(ROOT, 'cloudfunctions/erpApi/index.js');
const custPath = path.join(ROOT, 'cloudfunctions/customers/index.js');

// ---------------- 假 ERP：职员表 3 人（1 个停用） ----------------
const STAFF_ROWS = [
  { etypeid: '00001', efullname: '张三', isstop: 0 },
  { etypeid: '00042', efullname: '王经理', isstop: 0 },
  { etypeid: '00007', efullname: '老李', isstop: 1 }
];

function hijack() {
  return function (opts, cb) {
    const p = typeof opts === 'string' ? opts : String((opts && opts.path) || '');
    let kind = 'other';
    if (/UserLogin/i.test(p)) kind = 'login';
    else if (/TcBasePage/i.test(p)) kind = 'page';
    else if (/GetPagerData/i.test(p)) kind = 'pager';
    let captured = (typeof opts === 'object' && opts.body != null) ? String(opts.body) : '';
    const ee = new EventEmitter();
    ee.setTimeout = () => ee; ee.setHeader = () => ee; ee.setNoDelay = () => ee; ee.destroy = () => ee;
    ee.write = function (c) { if (c != null) captured += String(c); return ee; };
    ee.end = function () {
      let payload = null; try { payload = JSON.parse(captured); } catch (e) {}
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = kind === 'login' ? { 'set-cookie': ['.AspNet.ApplicationCookie=t; path=/'] } : {};
      let body;
      if (kind === 'login') body = { ResultCode: '0', ResultMsg: 'ok', RedirecteUrl: 'http://erp.local/yunerp362557/' };
      else if (kind === 'page') body = '<html><script>var pageRandomGuid="aabbccdd00112233445566778899eeff";</script></html>';
      else if (kind === 'pager') {
        // 按 queryParams.basetype 分流：e=职员；其它（b/p）返回空
        const qp = (payload && payload.pagerQuery && payload.pagerQuery.queryParams) || {};
        const bt = String(qp.basetype || '');
        const rows = bt === 'e' ? STAFF_ROWS : [];
        body = { Success: true, Result: { itemList: rows, itemCount: rows.length } };
      }
      else body = { Success: true, Result: { itemList: [] } };
      res.__buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const fin = () => { res.emit('data', res.__buf); res.emit('end'); };
      if (cb) { cb(res); fin(); } else { Promise.resolve().then(fin); }
      return ee;
    };
    return ee;
  };
}
http.request = hijack(); https.request = hijack();

// ---------------- db shim（erpApi + customers 共用） ----------------
const dbData = { config: [], users: [], erpEtypes: [], erpCustomers: [], customers: [], orders: [] };
let nextId = 1;
const nid = () => 'doc_' + (nextId++);
function matchDocs(coll, q) {
  return (dbData[coll] || []).filter(d => d && Object.keys(q || {}).every(k => d[k] === q[k]));
}
function mkColl(name) {
  const docs = {};
  docs.field = () => docs; docs.orderBy = () => docs; docs.skip = () => docs; docs.limit = () => docs;
  docs.get = async () => ({ data: matchDocs(name, {}).map(d => JSON.parse(JSON.stringify(d))) });
  docs.count = async () => ({ total: matchDocs(name, {}).length });
  docs.where = (q) => ({
    field() { return this; }, limit() { return this; }, skip() { return this; }, orderBy() { return this; },
    async get() { return { data: matchDocs(name, q).map(d => JSON.parse(JSON.stringify(d))) }; },
    async count() { return { total: matchDocs(name, q).length }; },
    async update({ data }) {
      const hits = matchDocs(name, q);
      hits.forEach(h => Object.assign(h, JSON.parse(JSON.stringify(data))));
      return { stats: { updated: hits.length } };
    },
    async remove() { return { stats: { removed: 0 } }; }
  });
  docs.doc = (docId) => ({
    async get() {
      const d = (dbData[name] || []).find(x => x._id === docId);
      if (!d) throw new Error('document.get:fail document does not exist');
      return { data: JSON.parse(JSON.stringify(d)) };
    },
    async set({ data }) {
      const c = JSON.parse(JSON.stringify(data)); c._id = docId;
      const i = (dbData[name] || []).findIndex(x => x._id === docId);
      if (i >= 0) dbData[name][i] = c; else (dbData[name] = dbData[name] || []).push(c);
      return { stats: { written: 1 } };
    },
    async update({ data }) {
      const i = (dbData[name] || []).findIndex(x => x._id === docId);
      if (i < 0) return { stats: { updated: 0 } };
      Object.assign(dbData[name][i], JSON.parse(JSON.stringify(data)));
      return { stats: { updated: 1 } };
    },
    async remove() { dbData[name] = (dbData[name] || []).filter(x => x._id !== docId); return { stats: { removed: 1 } }; }
  });
  docs.add = async ({ data }) => {
    const c = JSON.parse(JSON.stringify(data)); c._id = nid();
    (dbData[name] = dbData[name] || []).push(c);
    return { _id: c._id };
  };
  return docs;
}
const cloud = {
  DYNAMIC_CURRENT_ENV: 'env',
  init() {},
  getWXContext: () => ({ OPENID: 'o_admin' }),
  database() {
    return {
      command: { neq: (v) => ({ __neq: v }) },
      RegExp: (o) => ({ __re: o }),
      serverDate: () => 1700000000000,
      createCollection: async () => ({}),
      collection: mkColl
    };
  },
  openapi: new Proxy({}, { get: () => async () => ({}) }),
  callFunction: async () => ({})
};
const origLoad = Module.prototype.require;
Module.prototype.require = function (fid) { if (fid === 'wx-server-sdk') return cloud; return origLoad.apply(this, arguments); };

const erpApi = require(erpPath);
// customers 在同进程里二次 require wx-server-sdk —— shim 仍生效
const customers = require(custPath);

let pass = 0, fail = 0;
function ck(c, n) { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ✖ ' + n); } }
function seed() {
  dbData.config = [{ _id: 'erpApi', company: '测试公司', user: 'u', password: 'p', dbName: 'db', ktypeid: '00001', etypeid: '', etypeName: '' }];
  dbData.users = [{ _id: 'u1', _openid: 'o_admin', role: 'admin' }];
  dbData.erpEtypes = [];
  dbData.erpCustomers = [];
  dbData.customers = [];
  dbData.orders = [];
}
function addArchive(o) {
  const c = Object.assign({ _id: nid(), company: '客户甲', name: '张三', linkedOpenid: '', createdAt: 1 }, o || {});
  dbData.customers.push(c);
  return c;
}

(async () => {
  console.log('【E1】etypeRefresh 连 ERP 拉职员表（分页 + 去重 + 快照落库）');
  seed();
  let r = await erpApi.main({ __internal: true, action: 'etypeRefresh' });
  ck(r && r.success === true && r.total === 3, '拉到 3 名职员（编号/姓名/isstop 全解析）');
  ck(dbData.erpEtypes.length === 1 && dbData.erpEtypes[0]._id === 'all' && dbData.erpEtypes[0].list.length === 3,
    'erpEtypes 快照已落库（单 doc id=all）');
  const snapList = dbData.erpEtypes[0].list;
  ck(snapList.some(e => e.etypeid === '00042' && e.etypeName === '王经理' && !e.stop), '王经理 00042 在职正确解析');
  ck(snapList.some(e => e.etypeid === '00007' && e.stop === 1), '老李 00007 停用标记正确（isstop=1）');

  console.log('\n【E2】etypeList 读快照回同样名单');
  r = await erpApi.main({ __internal: true, action: 'etypeList' });
  ck(r && r.success === true && (r.list || []).length === 3, '快照返回 3 条' + (r && r.from ? '（from=' + r.from + '）' : ''));


  console.log('\n【K8】快照空（erpEtypes 无文档）→ unverified 放行，不让 ERP 故障卡死客户管理');
  seed();
  const a8 = addArchive({ company: '离线客户' });
  r = await customers.main({ action: 'saveHandler', openid: '', id: a8._id, erpEtypeName: '某人', erpEtypeid: '99999' });
  ck(r && r.success === true && a8.erpEtypeid === '99999', '快照空时放行（开单侧 checkEtypeValid 会再严拦）');

  console.log('\n【K1】saveHandler 传职员表里没有的编号 → 拒绝');
  seed();
  dbData.erpEtypes = [{ _id: 'all', list: JSON.parse(JSON.stringify(STAFF_ROWS)).map(e => ({ etypeid: e.etypeid, etypeName: e.efullname, stop: e.isstop })) }];
  const a1 = addArchive({ company: '河南易光', linkedOpenid: 'o_reg1', erpBtypeid: 'BT001', erpName: '河南易光' });
  r = await customers.main({ action: 'saveHandler', openid: 'o_reg1', erpEtypeName: '乱填的', erpEtypeid: '99999' });
  ck(r && r.success === false && /职员表.*不存在/.test(r.errMsg), '拒绝保存并说人话（「职员表里不存在」）');
  ck(!a1.erpEtypeid, '数据库**没有**被写入坏编号');

  console.log('\n【K2】saveHandler 传 0 → 拒绝（0 = ERP「未设置」口径，2026-10-14 脏数据教训）');
  r = await customers.main({ action: 'saveHandler', openid: 'o_reg1', erpEtypeName: '零', erpEtypeid: '0' });
  ck(r && r.success === false && /0 无效/.test(r.errMsg), '编号 0 被拒');

  console.log('\n【K3】saveHandler 传停用职员 → 拒绝并点名');
  r = await customers.main({ action: 'saveHandler', openid: 'o_reg1', erpEtypeName: '老李', erpEtypeid: '00007' });
  ck(r && r.success === false && /停用/.test(r.errMsg), '停用职员被拒且提示换人');

  console.log('\n【K4】saveHandler 传有效职员 → 通过且写库');
  r = await customers.main({ action: 'saveHandler', openid: 'o_reg1', erpEtypeName: '王经理', erpEtypeid: '00042' });
  ck(r && r.success === true && a1.erpEtypeid === '00042' && a1.erpEtypeName === '王经理', '有效职员通过并落库');

  console.log('\n【K5】save（编辑表单）传无效编号 → 拒绝、ERP 绑定字段不动');
  seed();
  dbData.erpEtypes = [{ _id: 'all', list: JSON.parse(JSON.stringify(STAFF_ROWS)).map(e => ({ etypeid: e.etypeid, etypeName: e.efullname, stop: e.isstop })) }];
  const a2 = addArchive({ company: '客户乙', erpBtypeid: 'BT009', erpName: '客户乙', erpCode: 'C009' });
  r = await customers.main({ action: 'save', id: a2._id, company: '客户乙', name: '张三', erpEtypeid: '77777', erpEtypeName: '不存在的人' });
  ck(r && r.success === false && /不存在/.test(r.errMsg), '保存被拒');
  ck(a2.erpBtypeid === 'BT009' && a2.erpName === '客户乙', '既有 ERP 绑定原样未动');

  console.log('\n【K6】batchSave：坏行报行号进 fails，好行正常写入');
  seed();
  dbData.erpEtypes = [{ _id: 'all', list: JSON.parse(JSON.stringify(STAFF_ROWS)).map(e => ({ etypeid: e.etypeid, etypeName: e.efullname, stop: e.isstop })) }];
  r = await customers.main({ action: 'batchSave', mode: 'append', items: [
    { company: '好客户', name: '张三', erpEtypeName: '王经理', erpEtypeid: '00042' },
    { company: '坏客户', name: '李四', erpEtypeName: '不存在的人', erpEtypeid: '88888' }
  ] });
  ck(r && r.success === true, '整体返回 success（行级结果在 fails 里）');
  ck((r && r.fails || []).length === 1 && /第 3 行/.test(r.fails[0]), '坏行进 fails 且带行号（第 3 行 = 标题+表头偏移）');
  ck(/不存在/.test((r && r.fails || [])[0] || ''), 'fails 文案说人话');
  ck(dbData.customers.some(c => c.company === '好客户' && c.erpEtypeid === '00042'), '好行正常写入');

  console.log('\n【K7】batchSave 老模板（无经手人列）→ 不校验、不抹已有值');
  seed();
  dbData.erpEtypes = [{ _id: 'all', list: JSON.parse(JSON.stringify(STAFF_ROWS)).map(e => ({ etypeid: e.etypeid, etypeName: e.efullname, stop: e.isstop })) }];
  addArchive({ company: '老客户', name: '王五', erpEtypeid: '00042', erpEtypeName: '王经理' });
  r = await customers.main({ action: 'batchSave', mode: 'overwrite', items: [
    { company: '老客户', name: '王五', phone: '13800000000' }
  ] });
  ck(r && r.success === true, '导入成功');
  const a7 = dbData.customers.find(c => c.company === '老客户');
  ck(a7.erpEtypeid === '00042' && a7.erpEtypeName === '王经理', '已有经手人**原样保留**（221 家保命断言）');


  console.log('\n【C1】erpApi pickEtypeRow 解析 + checkEtypeValid 三态（真代码直调）');
  // 从源码抽 pickEtypeRow / checkEtypeValid 独立求值（fetchEtypeList 依赖 db shim 已就位）
  const fs = require('fs');
  const src = fs.readFileSync(erpPath, 'utf8');
  const seg = src.slice(src.indexOf('const ETYPE_ID_KEYS'), src.indexOf('async function resolveCustomerEtypeid'));
  // checkEtypeValid 内部调 fetchEtypeList（已由 E1 真实验证）；这里 stub 数据源专验三态判定
  const staffStub = JSON.parse(JSON.stringify(STAFF_ROWS)).map(function (e) { return { etypeid: e.etypeid, etypeName: e.efullname, stop: e.isstop }; });
  const sandbox = { db: cloud.database() };
  eval('(function(){' + seg + '; fetchEtypeList = async function () { return { list: ' + JSON.stringify(staffStub) + ", from: 'stub' }; };"
    + ' this.pickEtypeRow = pickEtypeRow; this.checkEtypeValid = checkEtypeValid; }).call(sandbox)');
  const p1 = sandbox.pickEtypeRow({ etypeid: '00042', efullname: '王经理', isstop: 0 });
  ck(p1.etypeid === '00042' && p1.etypeName === '王经理' && !p1.stop, 'pickEtypeRow 解析正确');
  const p2 = sandbox.pickEtypeRow({ etypeid: '0', efullname: '0' });
  ck(p2.etypeid === '' && p2.etypeName === '', "'0' 按 ERP 空值口径判空（G1z 同款）");
  const v1 = await sandbox.checkEtypeValid('99999', dbData.config[0]);
  ck(v1.ok === false && /没有编号/.test(v1.reason), 'checkEtypeValid：查无此人 → 拒');
  const v2 = await sandbox.checkEtypeValid('00007', dbData.config[0]);
  ck(v2.ok === false && /停用/.test(v2.reason), 'checkEtypeValid：停用 → 拒');
  const v3 = await sandbox.checkEtypeValid('00042', dbData.config[0]);
  ck(v3.ok === true && v3.name === '王经理', 'checkEtypeValid：在职 → 过');
  const v4 = await sandbox.checkEtypeValid('', dbData.config[0]);
  ck(v4.ok === true, 'checkEtypeValid：空 = 合法（不设经手人）');

  // createOrder 拦截形态（守门细节在 check-erp-payload，这里锁「真调了 checkEtypeValid」）
  ck(/const etypeChk = await checkEtypeValid\(etypeid, cfg\);/.test(src)
    && /经手人（.*）无效/.test(src), 'createOrder 报文前真调 checkEtypeValid，无效即拒单');

  console.log('\n───────────────────────');
  console.log((pass + fail) + ' 断言：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS CRASH:', e); process.exit(2); });
