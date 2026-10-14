// probe_cust_harness.js —— 验证「客户档案列名诊断」（probeCust，2026-10-14）
//
// 背景：经手人同步两轮读不到 —— 默认 6 列（units [4,1,2,12,13,17]）与 v1.3.15 宽列
//   （units 1..17）都**不含**经手人列，50 个已绑客户实测全判「没设经手人」；
//   而用户在管家婆网页里亲眼看到「基本信息 → 单位信息」列表**有「默认经手人」列**
//   （值就是职员：编号 01~11、0000000000 + 姓名 兰越/郑印/曹骞…）。
//   ⇒ 不是 ERP 没有，是问列的姿势不对（unit 编号在 17 之外，或不由 units 决定）。
//
// 本 harness 用 HTTP shim 跑 erpApi **真实代码**（不联网、不碰生产 ERP）。假 ERP 按请求的
// selectormode.units 返回不同列集，模拟三种问列姿势的真实差异：
//   · 默认 6 列        → 没有经手人列（线上实测）
//   · 宽列 1..40       → 带上经手人列（unit 编号在 17 之外）
//   · 空 units         → ERP 按 modeName 默认列集给（也带经手人列）
//
// 验证：
//   A 宽列查询拿到经手人列（*etype*id 兜底认得）→ dump 摊出列名+值，pickHandler 读到
//   B 经手人列名很怪（候选/兜底都不认）→ dump 仍摊出来，且**不自动写库**（诊断只摊不写）
//   C 请求真的发了两种问列姿势（宽列含 >17 的 unit + 空 units）
//   D 全程只读：一个写请求都不发
//   E 多行结果里优先摊 wantBtypeid 那一行（别摊错人家）
//   F guessHandlerColumns 把「02」这种短码职员编号列为疑似（诊断提示）
//   G pages/bundle 阶段抓到前端 JS 并 grep 到「默认经手人 / vchbtype」配置
//   H handlerSync 的 noHandler 日志带「整行值」（列名+值，不只报列名）
//
// 🚨 全程 shim 拦截 HTTP，绝不联网、绝不碰生产 ERP。
const Module = require('module');
const path = require('path');

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const realPath = path.join(ROOT, 'cloudfunctions/erpApi/index.js');

// 每种「问列姿势」假 ERP 返回的行。经手人列名故意做成两种：
//   defetypeid —— 命中 pickHandler 的 *etype*id 兜底（若真实列名长这样，同步直接就能用）
//   bhandler   —— 候选表和兜底都不认（值还是职员**姓名**不是编号）—— 考验 dump 的兜底价值
const ERP = {
  narrowRows: [
    { btypeid: '0000100006', busercode: 'YGW001', bfullname: '易光网络', bholder: '张三', bphone: '13900000000' }
  ],
  wideRows: [
    { btypeid: '0000100099', busercode: 'OTHER01', bfullname: '别家客户', bholder: '李四' },
    { btypeid: '0000100006', busercode: 'YGW001', bfullname: '易光网络', bholder: '张三', bphone: '13900000000',
      defetypeid: '02', defetypename: '郑印', bhandler: '郑印', bstatus: 1 }
  ],
  exoticRows: [
    { btypeid: '0000100006', busercode: 'YGW001', bfullname: '易光网络', bholder: '张三',
      bhandler: '郑印', bduty: '02', bstatus: 1 }
  ],
  defaultRows: [
    { btypeid: '0000100006', busercode: 'YGW001', bfullname: '易光网络',
      etypeid: '03', etypename: '曹骞', bstatus: 1 }
  ]
};
const CAP = { posts: [], pagerBodies: [] };   // posts: 所有 POST 的 {path, body}

// ERP 页面 HTML（带 JS 包地址 + pageRandomGuid + 页面路径）与前端 JS 包内容
// （JS 包里带「默认经手人」的网格列配置 —— grep 的靶子）
const PAGE_HTML = '<html><head>'
  + '<a href="/yunerp362557/Tc/TcBasePage">单位信息</a>'
  + '<script src="/yunerp362557/Scripts/tcBasePage.js"></script>'
  + '<script src="/yunerp362557/Scripts/vendor.js"></script>'
  + '<script>var pageRandomGuid = "0123456789abcdef0123456789abcdef";</script>'
  + '</head><body>base info</body></html>';
const JS_BUNDLE = 'var grid = { modeName: "vchbtype", columns: ['
  + ' { dataField: "busercode", caption: "单位编号" },'
  + ' { dataField: "bfullname", caption: "单位全名" },'
  + ' { dataField: "defetypeid", caption: "默认经手人" } ] };'
  + ' function pickStaff(){ return call("baseWeb/GetEtypeList", {}); }';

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
    else if (/VanGoServiceProxies/i.test(p)) kind = 'proxies';
    else if (/Page/i.test(p)) kind = 'page';            // TcBasePage / 站点根目录
    else if (/\.js(\?|$)/.test(p)) kind = 'js';         // 前端 JS 包
    let captured = (typeof opts === 'object' && opts.body != null) ? String(opts.body) : '';
    const ee = new EventEmitter();
    ee.setTimeout = () => ee; ee.setHeader = () => ee; ee.setNoDelay = () => ee; ee.destroy = () => {};
    ee.write = function (c) { if (c != null) captured += String(c); return ee; };
    ee.end = function () {
      let payload = null; try { payload = JSON.parse(captured); } catch (e) {}
      // 只统计**真正的 POST**（erpApi 的 request 默认 POST，显式 method:'GET' 的是页面/JS 包/重定向）
      const method = (typeof opts === 'object' && opts && opts.method) ? String(opts.method).toUpperCase() : 'POST';
      if (method === 'POST' && kind !== 'login') CAP.posts.push({ path: p, body: payload });
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = kind === 'login' ? { 'set-cookie': ['.AspNet.ApplicationCookie=t; path=/'] } : {};
      let body;
      if (kind === 'login') body = { ResultCode: '0', ResultMsg: 'ok', RedirecteUrl: 'http://erp.local/yunerp362557/' };
      else if (kind === 'page') body = PAGE_HTML;
      else if (kind === 'js') body = JS_BUNDLE;
      else if (kind === 'pager') {
        // 按 selectormode.units 给不同列集：空 = ERP 默认列集；问的列数 > 6（默认窄列数）
        // = 宽列（queryCustomerRich 的 1..17 与 probeCust 的 1..40 都算）；否则默认 6 列。
        let units = null;
        try {
          const sel = JSON.parse((payload && payload.pagerQuery && payload.pagerQuery.queryParams
            && payload.pagerQuery.queryParams.selectormode) || '{}');
          units = sel.units;
        } catch (e) { units = null; }
        if (payload) CAP.pagerBodies.push(payload);
        let rows = ERP.narrowRows;
        if (Array.isArray(units) && units.length === 0) rows = ERP.defaultRows;
        else if (Array.isArray(units) && units.length > 6) rows = ERP.wideRows;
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

const erpApi = require(realPath);

function seed(rows) {
  CAP.posts = []; CAP.pagerBodies = [];
  ERP.wideRows = rows || ERP.wideRows;
  dbData.config = [{
    _id: 'erpApi', company: '测试公司', user: 'boss', dbName: 'ZTYUN420243', password: 'x',
    enabled: true, autoPush: true, billPrefix: '', ktypeid: '00001', etypeid: ''
  }];
  dbData.users = [{ _id: 'u1', _openid: 'o_admin', role: 'admin', company: '' }];
  dbData.erpGoods = [];
  // 一家「已绑 ERP 但没记经手人」的客户 —— probeCust 的靶子 + handlerSync 的待补条目
  dbData.customers = [{
    _id: 'c1', company: '易光网络', linkedOpenid: '',
    erpBtypeid: '0000100006', erpName: '易光网络', erpEtypeid: '', erpEtypeName: ''
  }];
  dbData.erpCustomers = [];
  dbData.orders = [];
  dbData.erpJobs = [];
}

let pass = 0, fail = 0;
function ck(c, n) { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ✖ ' + n); } }

// 跑诊断任务：走真实 jobStart / jobStepProbeCust
async function runProbeCust(payload) {
  await erpApi.main(Object.assign({ action: 'jobStart', type: 'probeCust' }, payload || {}));
  let steps = 0, last = null;
  while (steps++ < 16) {
    last = await erpApi.main({ action: 'jobStep', jobId: 'probeCust' });
    if (last && (last.state === 'done' || last.state === 'failed')) break;
  }
  return last;
}

// 跑经手人回填任务：走真实 jobStepHandlerSync
async function runHandlerSync() {
  await erpApi.main({ action: 'jobStart', type: 'handlerSync', limit: 5 });
  let steps = 0, last = null;
  while (steps++ < 12) {
    last = await erpApi.main({ action: 'jobStep', jobId: 'handlerSync' });
    if (last && (last.state === 'done' || last.state === 'failed')) break;
  }
  return last;
}

const WRITE_RE = /SaveBillData|CheckVchDataNew|PassVch|Delete|DelBill/i;
const selOf = function (b) {
  try { return JSON.parse(b.pagerQuery.queryParams.selectormode); } catch (e) { return {}; }
};

(async () => {
  console.log('【A】宽列（units 1..40）带回经手人列 → dump 摊出列名+值，pickHandler 直接读到');
  seed();
  let r = await runProbeCust();
  ck(r && r.state === 'done', '诊断任务跑完（login → unitsA → unitsB → pages → bundle×2 → summary）');
  let log = (r && r.log || []).join('\n');
  ck(/【诊断版本 v1\.3\.21】/.test(log), '日志带诊断版本标记（用户回传即可证跑的是哪版云函数）');
  ck(/【诊断版本 v1\.3\.21】把上面完整日志发给开发/.test(log), '版本标记在日志末行也有（开头被裁掉也认得出）');
  ck(/宽列查询（units 1\.\.40） → 列名 \d+ 个/.test(log), 'unitsA 阶段摊出列名清单');
  ck(/defetypeid=02/.test(log) && /defetypename=郑印/.test(log), '整行值里能看到经手人列的值（编号 02 + 姓名 郑印）');
  ck(/pickHandler 读到：etypeid=02/.test(log), '这一列命中 *etype*id 兜底，pickHandler 直接读到（若真实列名长这样，同步立刻可用）');
  ck(/bfullname=易光网络/.test(log) && !/别家客户/.test(log.split('整行值')[1] || ''),
    '多行结果里优先摊 wantBtypeid（易光网络）那一行，没摊错成别家客户');

  console.log('\n【B】🚨 经手人列名候选/兜底都不认（bhandler，值是姓名）→ dump 仍摊出，且不自动写库');
  seed(ERP.exoticRows);
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/bhandler=郑印/.test(log) && /bduty=02/.test(log), '认不出的列也整行摊开（诊断的价值就在这：让 ERP 自己说列名）');
  ck(/pickHandler 读到：etypeid=（空）/.test(log), 'pickHandler 保持严格，没有把 bhandler/bduty 误当经手人（认错了 = 业绩算错人）');
  ck(!/写库|已更新|update/.test(log), '诊断只摊不写，日志里没有任何写库动作');

  console.log('\n【C】请求真的发了两种问列姿势（宽列含 >17 的 unit + 空 units）');
  seed();
  await runProbeCust();
  const wideReq = CAP.pagerBodies.filter(function (b) { const u = selOf(b).units; return Array.isArray(u) && u.length === 40; });
  const emptyReq = CAP.pagerBodies.filter(function (b) { const u = selOf(b).units; return Array.isArray(u) && u.length === 0; });
  ck(wideReq.length >= 1 && selOf(wideReq[0]).units.some(function (u) { return u > 17; }),
    '发了 units 1..40 的宽列查询（含 17 以外的 unit —— 1..17 实测不含经手人列）');
  ck(emptyReq.length >= 1, '发了 units 为空的查询（让 ERP 按 modeName 默认列集给）');
  ck(/默认列集查询（units 不指定，由 ERP 自己决定） → 列名 \d+ 个/.test((await (async function () {
    seed(); const rr = await runProbeCust(); return (rr.log || []).join('\n');
  })()) || ''), '空 units 那一次的列集也摊开了（etypeid=03 应该在日志里）');

  console.log('\n【D】🚨 全程只读：一个写请求都不发');
  seed();
  CAP.posts = [];
  r = await runProbeCust();
  const writes = CAP.posts.filter(function (x) { return WRITE_RE.test(x.path); });
  ck(!writes.length, '诊断过程只发了 GetPagerData 查询 + GET 页面/JS 包，零写请求');
  ck(CAP.posts.every(function (x) { return /GetPagerData/i.test(x.path); }), '所有 POST 都是档案查询（GetPagerData）');

  console.log('\n【E】pages/bundle 阶段抓到前端 JS 并 grep 到「默认经手人 / vchbtype」配置');
  seed();
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/Tc\/TcBasePage → HTTP 200/.test(log) && /JS 包 \d+ 个/.test(log), 'pages 阶段抓到页面并抽出 JS 包清单');
  ck(/tcBasePage\.js/.test(log), 'bundle 阶段真的读了 JS 包');
  ck(/默认经手人/.test(log) && /dataField/.test(log), 'grep 到网格列配置：caption「默认经手人」旁边就是 dataField 真名');
  ck(/vchbtype/.test(log), '同时定位到客户档案的 modeName（vchbtype）上下文');
  ck(/怎么读这份日志/.test(log) && /职员表长这样/.test(log), '汇总阶段告诉人怎么读日志（职员编号/姓名长什么样）');

  console.log('\n【F】guessHandlerColumns 把「02」这种短码职员编号列为疑似');
  seed(ERP.exoticRows);
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/疑似经手人列：/.test(log) && /bduty=02/.test(log), '短码职员编号被列为疑似列（编号 01~11 是职员表真实形态，老正则 4~6 位会漏）');

  console.log('\n【G】handlerSync 的 noHandler 日志带「整行值」（列名+值，不只报列名）');
  seed(ERP.exoticRows);
  r = await runHandlerSync();
  log = (r && r.log || []).join('\n');
  ck(r && r.state === 'done', '回填任务跑完');
  ck(/没读到经手人/.test(log), '认不出经手人列 → 计入 noHandler（不当失败报）');
  ck(/整行值/.test(log) && /bhandler=郑印/.test(log), 'noHandler 日志带整行 key=value（只报列名认不出哪个是经手人）');
  ck(/ERP 客户档案实际返回/.test(log), '日志标明这是 ERP 实际返回（宽列查询已摊开）');

  console.log('\n【H】空 units 查询返回标准列名（etypeid）→ pickHandler 直接命中');
  seed();
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/etypeid=03/.test(log) && /etypename=曹骞/.test(log), 'ERP 默认列集里若直接给 etypeid/etypename，dump 里看得到');

  console.log('\nharness：通过 ' + pass + '，失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
