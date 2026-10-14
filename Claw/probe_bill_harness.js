// probe_bill_harness.js —— 验证「按单号反查 vchcode」多形态 + 「诊断单据查询」只读任务
// + 「存在性查询兜底」（2026-10-14 第二版）。
//
// 🚨 2026-10-14 线上卡死实例：BJ202610130001 误点「仅清除标记」后重开 →
//   撞同号 → 自动恢复「已开单」（按预期）→ 再点「撤销开单」却报
//   「没有 vchcode、按单号也反查不到」→ 删不掉。用户确认管家婆里单据还在、单号一致
//   ⇒ 查询形态不对，不是单据不在。
// 第一版诊断（probeBill v1）跑完只剩「服务标识 0 个」+「返回 0 行」两句无信息量的话，
//   根因：extractMethodNames 只走 JSON 解析（端点返回 JS/HTML 时必 0）、
//   网格只试了带过滤一种形态（分不清 modeName 错还是过滤姿势错）。
//
// 本 harness 用 HTTP shim 跑 erpApi **真实代码**（不联网、不碰生产 ERP），验证：
//   A 网格返回匹配行 → 反查到 vchcode（且行内单号必须全等）
//   B 网格返回**别的单号** → 绝不返回那个 vchcode（删错单 = 生产事故）
//   C 行内单号在备选字段名（vchnumber）里 → 也认（列名因版本而异）
//   D vchcode 不是纯数字 → 不认（防止把诡异值当主键去删单）
//   E 诊断任务全程只读，且新阶段链（exist/pages/bundle/pager）日志带齐定位信息
//   F 诊断汇总的「疑似方法」过滤删除语义（不诱导人点删除）
//   G 存在性响应带内部ID（Result=true）→ 撤销直接拿到 vchcode 并删除
//   H 存在性响应只有 vchtype=8 / vchcode='0' → 门禁挡下（拿 8 去删 = 删错生产单据）
//   I 存在性响应 Result=false → 就算带 vchcode 字段也不拿（单号不在 = 不是我们的单）
//
// 🚨 全程 shim 拦截 HTTP，绝不联网、绝不碰生产 ERP。
const Module = require('module');
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const realPath = path.join(ROOT, 'cloudfunctions/erpApi/index.js');

// 每个场景可调的 ERP 行为
const ERP = {
  pagerRows: [],        // GetPagerData 返回的行（数组）
  billWebMethods: [],   // 服务清单：billWeb
  passVchMethods: [],   // 服务清单：passVchBill
  existResp: { Success: true, Result: false }   // IsExistVchNumber 响应（可配）
};
const CAP = { posts: [], pagerBodies: [] };   // posts: 所有 POST 的 {path, body}

// ERP 页面 HTML（带 JS 包地址 + pageRandomGuid + 单据页链接）与前端 JS 包内容
const PAGE_HTML = '<html><head>'
  + '<a href="/yunerp362557/Tc/TcBillPage">销售订单</a>'
  + '<script src="/yunerp362557/Scripts/billPage.js"></script>'
  + '<script>var pageRandomGuid = "0123456789abcdef0123456789abcdef";</script>'
  + '</head><body>bill list</body></html>';
const JS_BUNDLE = 'var svc = "hHGrasp/areas/scheme/bill/billWeb";'
  + ' function loadBillByNo(no){ return call(svc + "/GetVchDataNew", { billnumber: no }); }'
  + ' function removeBill(){ return call("billWeb/DeleteVchBill", {}); }'
  + ' var route = "Tc/TcBillPage";';

const dbData = { config: [], users: [], erpGoods: [], erpCustomers: [], customers: [], orders: [], erpJobs: [] };
function matchDocs(coll, q) {
  const src = dbData[coll];
  const arr = Array.isArray(src) ? src : Object.keys(src || {}).map(k => src[k]);
  return arr.filter(d => d && Object.keys(q || {}).every(k => d[k] === q[k]));
}
function mkColl(name) {
  const docs = {};
  docs.limit = () => docs; docs.skip = () => docs; docs.orderBy = () => docs; docs.field = () => docs;
  docs.where = (q) => ({
    limit() { return this; }, skip() { return this; }, orderBy() { return this; }, field() { return this; },
    async get() { return { data: matchDocs(name, q) }; }
  });
  docs.doc = (id) => ({
    async get() {
      const d = matchDocs(name, { _id: id })[0];
      if (!d) throw new Error('document.get:fail document does not exist');
      return { data: JSON.parse(JSON.stringify(d)) };
    },
    async set({ data }) { const c = JSON.parse(JSON.stringify(data)); c._id = id;
      const i = (dbData[name] || []).findIndex(x => x._id === id); if (i >= 0) dbData[name][i] = c; else (dbData[name] = dbData[name] || []).push(c);
      return { stats: { written: 1 } }; },
    async update({ data }) {
      const i = (dbData[name] || []).findIndex(x => x._id === id);
      if (i < 0) return { stats: { updated: 0 } };
      Object.assign(dbData[name][i], JSON.parse(JSON.stringify(data)));
      return { stats: { updated: 1 } };
    },
    async remove() { dbData[name] = (dbData[name] || []).filter(x => x._id !== id); return { stats: { removed: 1 } }; }
  });
  docs.get = () => ({ data: matchDocs(name, {}) });
  docs.add = async ({ data }) => { const c = JSON.parse(JSON.stringify(data)); c._id = name + '_' + Math.random().toString(36).slice(2, 8); (dbData[name] = dbData[name] || []).push(c); return { _id: c._id }; };
  return docs;
}
const db = { collection: mkColl, serverDate: () => ({ __serverDate: true }), createCollection: async () => ({}) };
const cloud = {
  DYNAMIC_CURRENT_ENV: 'env', init() {},
  getWXContext: () => ({ OPENID: 'o_admin', APPID: 'wxtest' }),
  database: () => db,
  openapi: new Proxy({}, { get: () => async () => ({}) }),
  callFunction: async () => ({})
};
const origLoad = Module.prototype.require;
Module.prototype.require = function (id) { if (id === 'wx-server-sdk') return cloud; return origLoad.apply(this, arguments); };

const http = origLoad.call(module, 'http');
const https = origLoad.call(module, 'https');
const EventEmitter = origLoad.call(module, 'events').EventEmitter;
function hijack() {
  return function (opts, cb) {
    const p = typeof opts === 'string' ? opts : String((opts && opts.path) || '');
    let kind = 'other';
    if (/UserLogin/i.test(p)) kind = 'login';
    else if (/GetPagerData/i.test(p)) kind = 'pager';
    else if (/IsExistVchNumber/i.test(p)) kind = 'exist';
    else if (/VanGoServiceProxies/i.test(p)) kind = 'proxies';
    else if (/Page/i.test(p)) kind = 'page';            // TcBasePage / TcBillPage
    else if (/\.js(\?|$)/.test(p)) kind = 'js';         // 前端 JS 包
    let captured = (typeof opts === 'object' && opts.body != null) ? String(opts.body) : '';
    const ee = new EventEmitter();
    ee.setTimeout = () => ee; ee.setHeader = () => ee; ee.setNoDelay = () => ee; ee.destroy = () => {};
    ee.write = function (c) { if (c != null) captured += String(c); return ee; };
    ee.end = function () {
      let payload = null; try { payload = JSON.parse(captured); } catch (e) {}
      if (kind !== 'login' && kind !== 'page' && kind !== 'proxies' && kind !== 'js') CAP.posts.push({ path: p, body: payload });
      if (kind === 'pager') CAP.pagerBodies.push(payload);
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = kind === 'login' ? { 'set-cookie': ['.AspNet.ApplicationCookie=t; path=/'] } : {};
      let body;
      if (kind === 'login') body = { ResultCode: '0', ResultMsg: 'ok', RedirecteUrl: 'http://erp.local/yunerp362557/' };
      else if (kind === 'page') body = PAGE_HTML;                       // 字符串原样返回
      else if (kind === 'js') body = JS_BUNDLE;
      else if (kind === 'proxies') {
        // 按 URL 上的 name 参数给不同服务返回不同方法清单
        const svc = decodeURIComponent((p.match(/name=([^&]*)/) || [, ''])[1]);
        const list = /passVchBill/.test(svc) ? ERP.passVchMethods : ERP.billWebMethods;
        body = { Success: true, Result: { methods: list.map(function (m) { return { name: m, url: '/api/services/' + svc + '/' + m }; }) } };
      }
      else if (kind === 'pager') body = { Success: true, Result: { itemList: ERP.pagerRows, itemCount: ERP.pagerRows.length } };
      else if (kind === 'exist') body = ERP.existResp;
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

const erpApi = require(realPath);

const BILL_NO = 'BJ202610130001';
function seed() {
  CAP.posts = []; CAP.pagerBodies = [];
  ERP.pagerRows = [];
  ERP.existResp = { Success: true, Result: false };
  ERP.billWebMethods = ['IsExistVchNumber', 'GetVchDataNew', 'GetBillPrintData', 'SaveBill'];
  ERP.passVchMethods = ['CheckVchDataNew', 'SaveBillData', 'PassVch', 'DeleteVchBill', 'DeleteBill'];
  dbData.config = [{
    _id: 'erpApi', company: '测试公司', user: 'boss', dbName: 'ZTYUN420243', password: 'x',
    enabled: true, autoPush: true, billPrefix: '', ktypeid: '00001', etypeid: ''
  }];
  dbData.users = [{ _id: 'u1', _openid: 'o_admin', role: 'admin', company: '' }];
  dbData.erpGoods = [{ _id: 'g1', model: 'RG-EG210G-P', ptypeid: '00001000170000100021' }];
  dbData.customers = [{
    _id: 'c1', company: '易光网络', linkedOpenid: '',
    erpBtypeid: '0000100006', erpName: '易光网络', erpEtypeid: '', erpEtypeName: ''
  }];
  dbData.erpCustomers = [];
  dbData.orders = [{
    _id: 'o1', orderNo: BILL_NO, _openid: 'o_admin', status: 'pending',
    erpStatus: 'synced', erpBillNo: BILL_NO, erpVchcode: '', remark: '',
    shipTo: { name: '易光网络', phone: '13900000000', address: '河南省郑州市金水区XX路XX号XX大厦1802室' },
    items: [{ productId: 'p1', model: 'RG-EG210G-P', unit: '台', quantity: 2, unitPrice: 123 }]
  }];
  dbData.erpJobs = [];
}

let pass = 0, fail = 0;
function ck(c, n) { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ✖ ' + n); } }

// 撤销任务：走真实 jobStepCancel（内部会调 queryVchcodeByBillNo 反查 + 存在性兜底）
async function runCancel() {
  await erpApi.main({ action: 'jobStart', type: 'cancel', orderId: 'o1' });
  let steps = 0, last = null;
  while (steps++ < 20) {
    last = await erpApi.main({ action: 'jobStep', jobId: 'cancel_o1' });
    if (last && (last.state === 'done' || last.state === 'failed')) break;
  }
  return last;
}

// 诊断任务：走真实 jobStepProbeBill
async function runProbeBill() {
  await erpApi.main({ action: 'jobStart', type: 'probeBill', orderId: 'o1' });
  let steps = 0, last = null;
  while (steps++ < 24) {
    last = await erpApi.main({ action: 'jobStep', jobId: 'probeBill' });
    if (last && (last.state === 'done' || last.state === 'failed')) break;
  }
  return last;
}

const WRITE_RE = /SaveBillData|CheckVchDataNew|PassVch|Delete|DelBill/i;

(async () => {
  console.log('【A】网格返回匹配行 → 反查到 vchcode（撤销链路真实跑通）');
  seed();
  ERP.pagerRows = [{ billnumber: BILL_NO, vchcode: '18929', bfullname: '易光网络' }];
  let r = await runCancel();
  ck(!!CAP.posts.find(x => /Delete/i.test(x.path)), '反查成功 → 继续发了删除请求（说明拿到了 vchcode）');
  ck(r && r.state === 'done', '撤销任务完成（ERP 返回 Success=true）');

  console.log('\n【B】🚨 网格返回**别的单号** → 绝不用它的 vchcode（删错单 = 生产事故）');
  seed();
  ERP.pagerRows = [{ billnumber: 'BJ202610130002', vchcode: '99999', bfullname: '别家客户' }];
  r = await runCancel();
  ck(!CAP.posts.find(x => /Delete/i.test(x.path)), '没有发任何删除请求（对不上号的 vchcode 一律不用）');
  ck(r && r.needManual === true && /反查不到/.test(String((r.result && r.result.errMsg) || '')),
    '如实报「反查不到」并引导人工，不清小程序标记');

  console.log('\n【C】单号在备选字段名（vchnumber）里 → 也认（列名因版本而异）');
  seed();
  ERP.pagerRows = [{ vchnumber: BILL_NO, VchCode: '27183', bfullname: '易光网络' }];
  r = await runCancel();
  ck(!!CAP.posts.find(x => /Delete/i.test(x.path)), '认得出备选字段名 → 反查成功并继续删除');

  console.log('\n【D】vchcode 不是纯数字 → 不认（防把诡异值当主键）');
  seed();
  ERP.pagerRows = [{ billnumber: BILL_NO, vchcode: 'abc-18929', bfullname: '易光网络' }];
  r = await runCancel();
  ck(!CAP.posts.find(x => /Delete/i.test(x.path)), '非纯数字 vchcode 被拒绝，没有删除请求');

  console.log('\n【E】诊断任务全程只读，且新阶段链日志带齐定位信息');
  seed();
  CAP.posts = [];
  r = await runProbeBill();
  const writes = CAP.posts.filter(x => WRITE_RE.test(x.path));
  ck(!writes.length, '诊断过程**一个写请求都没发**（只读：服务清单 + 存在性 + 页面/JS包 + 网格查询）');
  ck(r && r.state === 'done', '诊断任务跑完（login → methods×2 → exist → pages → bundle → pager → done）');
  const log = (r && r.log || []).join('\n');
  ck(/服务 billWeb → HTTP 200/.test(log) && /字节/.test(log), '服务清单日志带响应体实况（HTTP/类型/长度）');
  ck(/IsExistVchNumber/.test(log) && /SaveBillData/.test(log), '日志带出两个服务的真实方法名');
  ck(/按单号查存在性 IsExistVchNumber\(BJ202610130001\)/.test(log), 'exist 阶段原样摊开按单号存在性查询');
  ck(/JS 包 1 个/.test(log) && /页面路径 1 个/.test(log), 'pages 阶段找到 JS 包与单据页路径');
  ck(/服务\/方法引用 \d+ 个/.test(log) && /billPage\.js/.test(log), 'bundle 阶段从前端 JS 包抽出真实「服务/方法」引用');
  ck(/单据页 Tc\/TcBillPage → HTTP 200，拿到页面 guid/.test(log), 'pager 阶段拿到单据页的 pageRandomGuid');
  ck(/不带过滤（验证形态能否列出单据）/.test(log) && /返回 \d+ 行/.test(log), 'pager 阶段不过滤列了一次网格（区分 modeName 错 vs 过滤姿势错）');
  ck(CAP.pagerBodies.some(b => b && b.pagerQuery && b.pagerQuery.queryAction === 'QueryNone'),
    '不过滤查询真的发了（queryAction=QueryNone，不是只在日志里说说）');
  ck(CAP.pagerBodies.some(b => b && b.pagerQuery && b.pagerQuery.queryAction === 'QueryParams'),
    '带单号过滤的查询也发了（诊断复现反查真实请求）');
  ck(/【诊断版本 v1\.3\.21】/.test(log), '日志带诊断版本标记（用户回传即可证跑的是哪版云函数，不必再对上传时间线）');
  ck(/【诊断版本 v1\.3\.21】把上面完整日志发给开发/.test(log), '版本标记在日志末行也有（开头被裁掉也认得出）');

  console.log('\n【F】诊断汇总过滤删除语义（不诱导人去点删除）');
  seed();
  r = await runProbeBill();
  const suspects = (r && r.result && r.result.suspects) || [];
  ck(suspects.indexOf('DeleteVchBill') < 0 && suspects.indexOf('DeleteBill') < 0,
    '疑似方法里不含 DeleteVchBill / DeleteBill（诊断是只读目的，列删除方法会诱导误点）');
  ck(suspects.indexOf('GetVchDataNew') >= 0, '但保留了 GetVchDataNew 这类只读取数候选');

  console.log('\n【G】存在性响应带内部ID（Result=true）→ 撤销直接拿到 vchcode 并删除');
  seed();
  ERP.existResp = { Success: true, Result: true, VchCode: '18929' };
  ERP.pagerRows = [];
  r = await runCancel();
  ck(!!CAP.posts.find(x => /Delete/i.test(x.path)), '网格查不到时存在性兜底拿到 vchcode → 继续删除');
  ck(/已按单号查存在性拿到 ERP 内部单据ID（vchcode=18929）/.test((r.log || []).join('\n')),
    '日志写明 vchcode 来自存在性查询（排查时知道走的哪条路）');

  console.log('\n【H】🚨 存在性响应只有 vchtype=8 / vchcode=0 → 门禁挡下（删错单 = 生产事故）');
  seed();
  ERP.existResp = { Success: true, Result: true, vchtype: 8, vchcode: '0' };
  ERP.pagerRows = [];
  r = await runCancel();
  ck(!CAP.posts.find(x => /Delete/i.test(x.path)), 'vchtype=8 与 vchcode=0 都被门禁挡下（拿 8 去删 = 删错生产单据）');
  ck(r && r.needManual === true, '拿不到可靠 vchcode → 如实退回人工分支');

  console.log('\n【I】存在性响应 Result=false → 就算带 vchcode 字段也不拿');
  seed();
  ERP.existResp = { Success: true, Result: false, vchcode: '18929' };
  ERP.pagerRows = [];
  r = await runCancel();
  ck(!CAP.posts.find(x => /Delete/i.test(x.path)), 'Result=false（单号不在）→ 不拿响应里的任何 vchcode');

  console.log('\nharness：通过 ' + pass + '，失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
