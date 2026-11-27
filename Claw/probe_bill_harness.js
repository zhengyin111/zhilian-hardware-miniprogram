// probe_bill_harness.js —— 验证「撤销开单」分步链路（反查 → 门禁 → 删除）
// + 「诊断单据查询」只读任务（2026-10-14 第三版，适配 jobStepCancel 分步 phase 流程）。
//
// 🚨 2026-10-14 实证：删单真实链路（取自 ERP 前端源码，非猜测）：
//   反查 = billWeb/GetNextOrLastVchCode（vchcode:99999999 起始）→ LoadBill 单号全等核对；
//   门禁 = buyAndSaleOrderDlyQuery 的 GetAuditState / CanChangeOrder / CanModiOrderBill；
//   删除 = DeleteDlyOrderForm?vchcode=&vchtype=（query 传参 + 空 body，返回 0 = 成功）。
//   ⛔ CreateRed（红冲）被最高级禁令封死（Claw/check-erp-red-ban.js 守门）。
//
// 本 harness 用 HTTP shim 跑 erpApi **真实代码**（不联网、不碰生产 ERP），验证：
//   A 反查命中（GetNextOrLastVchCode + LoadBill 单号全等）→ 三道门禁按序通过 → 删除成功 → 清标记
//   B LoadBill 回读**别的单号** → 绝不删（删错单 = 生产事故）→ 反查未命中走存在性兜底 → 仍拿不到 → 人工
//   B2 LoadBill 单号对但 vchcode 非纯数字 → 不认（诡值不当主键）→ 人工
//   C 门禁① GetAuditState=1（审核中）→ 拦截，标记保持
//   C2 门禁① GetAuditState=2（审核完成）→ 拦截
//   D 门禁② CanChangeOrder=-1（已执行）→ 拦截
//   D2 门禁③ CanModiOrderBill 读不出数值（NaN）→ 拦截（读不懂的状态绝不放行）
//   E 诊断任务全程只读；reverse 阶段跑同款反查并自证（①②③ 日志 + reverseHit）
//   F 诊断汇总的「疑似方法」过滤删除语义（不诱导人点删除）
//   G 反查未命中 → 存在性兜底（IsExistVchNumber Result=true 且带 vchcode）→ 拿到 → 门禁 → 删除
//   H 存在性响应只有 vchtype=8 / vchcode='0' → 门禁挡下（拿 8 去删 = 删错生产单据）
//   I 存在性响应 Result=false → 就算带 vchcode 字段也不拿（单号不在 = 不是我们的单）
//   J 删除请求被 ERP 拒（返回非 0）→ 如实报人工、标记保持（绝不清标记装成功）
//
// 🚨 全程 shim 拦截 HTTP，绝不联网、绝不碰生产 ERP。
const Module = require('module');
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const realPath = path.join(ROOT, 'cloudfunctions/erpApi/index.js');

// 每个场景可调的 ERP 行为（值 = shim 回包的 JSON 原样体）
const ERP = {
  nextVch: 0,           // GetNextOrLastVchCode → {Success:true, Result:<number>}；0 = 单号不存在
  loadBill: null,       // LoadBill → {Success:true, Result:{number,vchcode,...}}；null = 无单据
  auditResp: 0,         // GetAuditState → 裸数值（1=审核中 2=审核完成，其它放行）
  changeResp: 0,        // CanChangeOrder → 裸数值（-1/-2/-3 拦，其它放行）
  modiResp: 1,          // CanModiOrderBill → 裸数值（>=0 放行；NaN 拦）
  delResp: 0,           // DeleteDlyOrderForm → 裸 0 = 成功
  pagerRows: [],        // GetPagerData 返回的行（诊断网格对照用）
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
    // 🚨 分流顺序：具体方法名在前，泛匹配（Page/.js）兜底在后
    let kind = 'other';
    if (/UserLogin/i.test(p)) kind = 'login';
    else if (/GetNextOrLastVchCode/i.test(p)) kind = 'nextVch';
    else if (/LoadBill/i.test(p)) kind = 'loadBill';
    else if (/IsExistVchNumber/i.test(p)) kind = 'exist';
    else if (/GetAuditState/i.test(p)) kind = 'audit';
    else if (/CanChangeOrder/i.test(p)) kind = 'change';
    else if (/CanModiOrderBill/i.test(p)) kind = 'modi';
    else if (/DeleteDlyOrderForm/i.test(p)) kind = 'del';
    else if (/GetPagerData/i.test(p)) kind = 'pager';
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
      else if (kind === 'nextVch') body = { Success: true, Result: ERP.nextVch };
      else if (kind === 'loadBill') body = ERP.loadBill || { Success: true, Result: null };
      else if (kind === 'audit') body = ERP.auditResp;                  // 裸数值原样回
      else if (kind === 'change') body = ERP.changeResp;
      else if (kind === 'modi') body = ERP.modiResp;
      else if (kind === 'del') body = ERP.delResp;                      // 裸 0 = 成功
      else if (kind === 'exist') body = ERP.existResp;
      else if (kind === 'proxies') {
        // 按 URL 上的 name 参数给不同服务返回不同方法清单
        const svc = decodeURIComponent((p.match(/name=([^&]*)/) || [, ''])[1]);
        const list = /passVchBill/.test(svc) ? ERP.passVchMethods : ERP.billWebMethods;
        body = { Success: true, Result: { methods: list.map(function (m) { return { name: m, url: '/api/services/' + svc + '/' + m }; }) } };
      }
      else if (kind === 'pager') body = { Success: true, Result: { itemList: ERP.pagerRows, itemCount: ERP.pagerRows.length } };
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
const LOADBILL_HIT = function (vc, num) {
  return { Success: true, Result: {
    number: num || BILL_NO, vchcode: vc || 18929, date: '2026-10-13',
    bfullname: '易光网络', total: 246, auditstate: 0, details: []
  } };
};
function seed() {
  CAP.posts = []; CAP.pagerBodies = [];
  ERP.nextVch = 0; ERP.loadBill = null;
  ERP.auditResp = 0; ERP.changeResp = 0; ERP.modiResp = 1; ERP.delResp = 0;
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

const DEL_POST = () => CAP.posts.find(x => /DeleteDlyOrderForm/.test(x.path));

// 撤销任务：走真实 jobStepCancel（lookup → lookup2 → gates×3 → delete，每步一个 jobStep）
async function runCancel() {
  await erpApi.main({ action: 'jobStart', type: 'cancel', orderId: 'o1' });
  let steps = 0, last = null;
  while (steps++ < 24) {
    last = await erpApi.main({ action: 'jobStep', jobId: 'cancel_o1' });
    if (last && (last.state === 'done' || last.state === 'failed')) break;
  }
  return last;
}

// 诊断任务：走真实 jobStepProbeBill
async function runProbeBill() {
  await erpApi.main({ action: 'jobStart', type: 'probeBill', orderId: 'o1' });
  let steps = 0, last = null;
  while (steps++ < 30) {
    last = await erpApi.main({ action: 'jobStep', jobId: 'probeBill' });
    if (last && (last.state === 'done' || last.state === 'failed')) break;
  }
  return last;
}

const WRITE_RE = /SaveBillData|CheckVchDataNew|PassVch|Delete|DelBill/i;

(async () => {
  console.log('【A】反查命中（GetNextOrLastVchCode + LoadBill 单号全等）→ 三道门禁按序 → 删除成功');
  seed();
  ERP.nextVch = 18929;
  ERP.loadBill = LOADBILL_HIT(18929);
  let r = await runCancel();
  const delPost = DEL_POST();
  ck(!!delPost, '反查成功 → 发了 DeleteDlyOrderForm 删除请求');
  ck(delPost && /vchcode=18929/.test(delPost.path) && /vchtype=8/.test(delPost.path),
    '删除请求参数带上反查到的 vchcode=18929 + vchtype=8（query 传参，实证形态）');
  const idxOf = (re) => { for (let i = 0; i < CAP.posts.length; i++) if (re.test(CAP.posts[i].path)) return i; return -1; };
  const iA = idxOf(/GetAuditState/), iB = idxOf(/CanChangeOrder/), iC = idxOf(/CanModiOrderBill/), iD = idxOf(/DeleteDlyOrderForm/);
  ck(iA >= 0 && iA < iB && iB < iC && iC < iD,
    '三道门禁按序调用（GetAuditState → CanChangeOrder → CanModiOrderBill）之后才删除');
  ck(r && r.state === 'done' && r.result && r.result.deleted === true, '撤销任务完成，result.deleted=true');
  ck(dbData.orders[0].erpStatus === '' && dbData.orders[0].erpBillNo === '',
    '删除成功后小程序侧标记已清（回到「待开单」），单据留痕 erpCancelHistory');
  ck(Array.isArray(dbData.orders[0].erpCancelHistory) && dbData.orders[0].erpCancelHistory.length === 1,
    '撤销留档：erpCancelHistory 记下这张单「开过又删了」（对账可查）');
  const loadPost = CAP.posts.find(x => /LoadBill/.test(x.path));
  ck(!!loadPost && loadPost.body && loadPost.body.pageParams && loadPost.body.pageParams.number === BILL_NO
    && loadPost.body.pageParams.newvchcode === 18929,
    'LoadBill 按实证报文发出（pageParams.number=单号 + newvchcode=解析值）');

  console.log('\n【B】🚨 LoadBill 回读**别的单号** → 绝不删（删错单 = 生产事故）');
  seed();
  ERP.nextVch = 18929;
  ERP.loadBill = LOADBILL_HIT(18929, 'BJ202610139999');
  r = await runCancel();
  ck(!DEL_POST(), '单号核对不通过 → 没有发任何删除请求');
  ck(!!CAP.posts.find(x => /LoadBill/.test(x.path)), 'LoadBill 核对确实做了（不是跳过反查）');
  ck(r && r.needManual === true, '反查未命中 → 落到存在性兜底也拿不到 → 如实退回人工分支');

  console.log('\n【B2】LoadBill 单号对但 vchcode 非纯数字 → 不认（诡值不当主键）');
  seed();
  ERP.nextVch = 18929;
  ERP.loadBill = { Success: true, Result: { number: BILL_NO, vchcode: 'abc-18929' } };
  r = await runCancel();
  ck(!DEL_POST(), '非纯数字 vchcode 被拒绝，没有删除请求');
  ck(r && r.needManual === true, '拿不到可靠 vchcode → 人工分支');

  console.log('\n【C】门禁① GetAuditState=1（审核中）→ 拦截，标记保持');
  seed();
  ERP.nextVch = 18929; ERP.loadBill = LOADBILL_HIT(18929); ERP.auditResp = 1;
  r = await runCancel();
  ck(!DEL_POST(), '审核中 → 未发删除请求');
  ck(r && r.state === 'failed' && r.result && r.result.blocked === true, '如实报门禁拦截（blocked=true）');
  ck(/审核/.test(String((r.result && r.result.errMsg) || '')), '拦截文案说清原因（审核中/需先弃审）');
  ck(dbData.orders[0].erpStatus === 'synced' && dbData.orders[0].erpBillNo === BILL_NO,
    '标记保持不变（单据还在 ERP 里，绝不清标记装成功）');

  console.log('\n【C2】门禁① GetAuditState=2（审核完成）→ 拦截');
  seed();
  ERP.nextVch = 18929; ERP.loadBill = LOADBILL_HIT(18929); ERP.auditResp = 2;
  r = await runCancel();
  ck(!DEL_POST() && r.result.blocked === true, '审核完成 → 拦截');
  ck(/审核完成/.test(String((r.result && r.result.errMsg) || '')), '文案区分「审核完成」');

  console.log('\n【D】门禁② CanChangeOrder=-1（已执行）→ 拦截');
  seed();
  ERP.nextVch = 18929; ERP.loadBill = LOADBILL_HIT(18929); ERP.changeResp = -1;
  r = await runCancel();
  ck(!DEL_POST(), '已执行 → 未发删除请求');
  ck(r.result.blocked === true && /执行/.test(String(r.result.errMsg || '')), '拦截并说明「已被执行」');

  console.log('\n【D2】门禁③ CanModiOrderBill 读不出数值（NaN）→ 拦截（读不懂的状态绝不放行）');
  seed();
  ERP.nextVch = 18929; ERP.loadBill = LOADBILL_HIT(18929);
  ERP.modiResp = { foo: 'bar' };   // 没有数值 → unwrapErpValue = NaN
  r = await runCancel();
  ck(!DEL_POST(), '读不出数值 → 未发删除请求');
  ck(r.result.blocked === true && /不允许删除|无有效返回值/.test(String(r.result.errMsg || '')),
    '拦截文案带上门禁原始值（CanModiOrderBill=无有效返回值）');

  console.log('\n【E】诊断任务全程只读；reverse 阶段跑同款反查并自证');
  seed();
  ERP.nextVch = 18929; ERP.loadBill = LOADBILL_HIT(18929);
  r = await runProbeBill();
  let log = (r && r.log || []).join('\n');
  const writes = CAP.posts.filter(x => WRITE_RE.test(x.path));
  ck(!writes.length, '诊断过程**一个写请求都没发**（只读：服务清单 + 存在性 + 反查 + 页面/JS包 + 网格对照）');
  ck(r && r.state === 'done', '诊断任务跑完（login → methods×2 → exist → reverse → pages → bundle → pager → pager2 → done）');
  ck(/① GetNextOrLastVchCode\(BJ202610130001\) → vchcode=18929/.test(log),
    'reverse 阶段①：解析步原始结果摊开（单号 + vchcode）');
  ck(/② LoadBill → 单号=/.test(log) && /审核状态=/.test(log),
    'reverse 阶段②：LoadBill 回读单号/客户/金额/审核状态全摊开');
  ck(/✅ 单号全等核对通过：vchcode 18929 确是 BJ202610130001/.test(log),
    'reverse 阶段②：单号全等核对结论明确');
  ck(/③ 撤销链路封装版反查 → vchcode=18929/.test(log),
    'reverse 阶段③：封装版（撤销真正用的函数）也命中，两路一致');
  ck(r && r.result && r.result.reverseHit === '18929', 'result.reverseHit 带出（汇总自证用）');
  ck(/反查链路已按真实方法名接通并自证通过/.test(log), '末行结论：自证通过（用户重跑诊断即可确认修复）');
  // —— 旧阶段链信息量断言（保留）——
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
  // 🚨 版本号动态读源码（不写死：升DIAG_BUILD 后这里漏改会假红，误导人去乱改代码）
  const ERP_SRC = fs.readFileSync(realPath, 'utf8');
  const DIAG_V = (ERP_SRC.match(/const DIAG_BUILD\s*=\s*'([^']+)'/) || [])[1] || '';
  const MARK = DIAG_V ? ('【诊断版本 ' + DIAG_V + '】') : '';
  // 只验「带标记」不看具体值（值由下面两条一致性/下限断言兜住）——
  // 原来写成 /【诊断版本 v1\.3\.2\d】/，升到 v1.3.46 就假红，等于把版本号又写死了一遍。
  ck(!!MARK && log.indexOf(MARK) >= 0, '日志带诊断版本标记（用户回传即可证跑的是哪版云函数）');
  ck(!!MARK && (log.indexOf(MARK + '把上面完整日志发给开发') >= 0 || log.indexOf(MARK + '诊断完成') >= 0),
    '版本标记在日志末行也有（开头被裁掉也认得出）');
  ck(DIAG_V && log.indexOf('【诊断版本 ' + DIAG_V + '】') >= 0,
    '日志里的版本号与源码 DIAG_BUILD 一致（当前 ' + (DIAG_V || '未读到') + '）—— 不会拿旧版日志当新版证据');
  // 🚨 只校验「一致」不够：源码和日志可以一起停在旧版（本次踩过）。加一条**不得低于**的下限。
  ck(DIAG_V >= 'v1.3.26',
    'DIAG_BUILD 不低于 v1.3.25（不得倒退；v1.3.25 = 反查接实证方法名 + reverse 自证已在位）；当前 ' + (DIAG_V || '未读到'));

  console.log('\n【F】诊断汇总过滤删除语义（不诱导人去点删除）');
  seed();
  r = await runProbeBill();
  const suspects = (r && r.result && r.result.suspects) || [];
  ck(suspects.indexOf('DeleteVchBill') < 0 && suspects.indexOf('DeleteBill') < 0,
    '疑似方法里不含 DeleteVchBill / DeleteBill（诊断是只读目的，列删除方法会诱导误点）');
  ck(suspects.indexOf('GetVchDataNew') >= 0, '但保留了 GetVchDataNew 这类只读取数候选');

  console.log('\n【G】反查未命中 → 存在性兜底拿到 vchcode → 门禁 → 删除');
  seed();
  ERP.nextVch = 0;                                  // 反查步：单号解析不到
  ERP.existResp = { Success: true, Result: true, vchcode: '18929' };
  r = await runCancel();
  const gDel = DEL_POST();
  ck(!!gDel && /vchcode=18929/.test(gDel.path), '存在性兜底拿到 vchcode → 继续走门禁并删除');
  ck(/已按单号查存在性拿到 ERP 内部单据ID（vchcode=18929）/.test((r.log || []).join('\n')),
    '日志写明 vchcode 来自存在性查询（排查时知道走的哪条路）');
  ck(r && r.state === 'done' && r.result.deleted === true, '兜底路径同样删成功并清标记');

  console.log('\n【H】🚨 存在性响应只有 vchtype=8 / vchcode=0 → 门禁挡下（删错单 = 生产事故）');
  seed();
  ERP.nextVch = 0;
  ERP.existResp = { Success: true, Result: true, vchtype: 8, vchcode: '0' };
  r = await runCancel();
  ck(!DEL_POST(), 'vchtype=8 与 vchcode=0 都被门禁挡下（拿 8 去删 = 删错生产单据）');
  ck(r && r.needManual === true, '拿不到可靠 vchcode → 如实退回人工分支');

  console.log('\n【I】存在性响应 Result=false → 就算带 vchcode 字段也不拿');
  seed();
  ERP.nextVch = 0;
  ERP.existResp = { Success: true, Result: false, vchcode: '18929' };
  r = await runCancel();
  ck(!DEL_POST(), 'Result=false（单号不在）→ 不拿响应里的任何 vchcode');
  ck(r && r.needManual === true, '人工分支');

  console.log('\n【J】删除请求被 ERP 拒（返回非 0）→ 如实报人工、标记保持');
  seed();
  ERP.nextVch = 18929; ERP.loadBill = LOADBILL_HIT(18929); ERP.delResp = 5;
  r = await runCancel();
  ck(!!DEL_POST(), '删除请求确实发出了（前置全部通过）');
  ck(r && r.state === 'failed' && r.result && r.result.needManual === true, 'ERP 未接受 → 如实报 needManual');
  ck(/删除请求未被 ERP 接受/.test(String((r.result && r.result.errMsg) || '')), '文案说清「未被接受」并指引去管家婆核对');
  ck(dbData.orders[0].erpStatus === 'synced' && dbData.orders[0].erpBillNo === BILL_NO,
    '标记保持不变（单据可能还在，绝不清标记装成功）');

  console.log('\nharness：通过 ' + pass + '，失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
