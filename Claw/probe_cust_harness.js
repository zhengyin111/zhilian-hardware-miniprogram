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
const fs = require('fs');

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
  ],
  // 🚨 以下两行是**两份真实诊断日志的原样搬运**（用户回传，2026-10-14）。
  //   别把数字改「好看」——它们是回归的全部依据：bstatusname / personcode 是为测
  //   排除表才补的同根配对列（真实档案没有），补上才测得到「排除表删了就变红」。
  // 郑小印（ERP 编号 0000300288）：认证列有值 ⇒ pickHandler 应直接命中 00002/郑印。
  zhengxiaoyinRows: [
    { btypeid: '0000300288', busercode: '02028', bfullname: '郑小印', busername: '郑小印',
      btypeid_definput: '00002', btypeid_definputname: '郑印',
      btypeid_person: '郑小印', btypeid_personcode: '02028', bstatus: 1, bstatusname: '启用' }
  ],
  // 长沙引航（ERP 编号 0000300029）：38 列里认证列在、但值是空 ⇒ ERP 里真没设默认经手人。
  changhangRows: [
    { btypeid: '0000300029', brec: 297, definput: '', sonnum: 0, bfullname: '长沙引航',
      busercode: '02029', parid: '00003', artotal: 0, aptotal: 0, yrtotal: 0, yptotal: 0,
      btypeid_busercode: '02029', btypeid_bfullname: '长沙引航', btypeid_bname: '长沙引航',
      btypeid_bnamepy: 'csyh', btypeid_person: '申国雄', btypeid_personcode: '02029',
      btypeid_landlineno: '13421847572',
      btypeid_detaileaddr: '广东省深圳市龙华区民治街道 民兴南路皇嘉商务中心A509',
      btypeid_definputname: '', btypeid_definput: '', btypeid_skqx: 0,
      bstatus: 1, bstatusname: '启用' }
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
        if (Array.isArray(units) && units.length === 0) {
          // 🚨 真实 ERP 在「空 units（默认列集）」下返回的是**和宽列同一批 38 列**
          //   （两份真实日志：宽列 1..40 与默认列集列名清单完全一致，都含 btypeid_definput）。
          //   所以这里把 defaultRows 与 wideRows **按 key 并集**（defaultRows 的值优先）——
          //   只给 defaultRows 会在认证列那两格里凭空少列，诊断误判 nocoll 那是**假故障**；
          //   只给 wideRows 又会丢掉 defaultRows 独有的 etypeid（【H】场景要验它）。
          const w = ERP.wideRows || [];
          const d = ERP.defaultRows || [];
          rows = w.map(function (rw, i) {
            const dr = d[i] || d[0] || {};
            const out = {};
            Object.keys(rw).forEach(function (k) { out[k] = rw[k]; });
            Object.keys(dr).forEach(function (k) {
              if (k === 'btypeid' || k === 'busercode' || k === 'bfullname') return; // 靶子身份以 wideRows 为准
              out[k] = dr[k];
            });
            return out;
          });
          if (!rows.length) rows = d;
        }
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

function seed(rows, cust) {
  CAP.posts = []; CAP.pagerBodies = [];
  ERP.wideRows = rows || ERP.wideRows;
  dbData.config = [{
    _id: 'erpApi', company: '测试公司', user: 'boss', dbName: 'ZTYUN420243', password: 'x',
    enabled: true, autoPush: true, billPrefix: '', ktypeid: '00001', etypeid: ''
  }];
  dbData.users = [{ _id: 'u1', _openid: 'o_admin', role: 'admin', company: '' }];
  dbData.erpGoods = [];
  // 一家「已绑 ERP 但没记经手人」的客户 —— probeCust 的靶子 + handlerSync 的待补条目
  dbData.customers = [Object.assign({
    _id: 'c1', company: '易光网络', linkedOpenid: '',
    erpBtypeid: '0000100006', erpName: '易光网络', erpEtypeid: '', erpEtypeName: ''
  }, cust || {})];
  dbData.erpCustomers = [];
  dbData.orders = [];
  dbData.erpJobs = [];
}

let pass = 0, fail = 0;
// 🚨 版本号从 erpApi 源码里动态抠出来，**不许硬编码**：
//   硬编码过一次（写死 v1.3.21），云函数一升版就每次假红 —— 假红比假绿更坑，
//   人会以为代码坏了去乱改。加「下限断言」才拦得住源码与日志一起停在旧版。
const DIAG_V = ((fs.readFileSync(realPath, 'utf8').match(/const DIAG_BUILD\s*=\s*'(v[0-9.]+)'/) || [])[1] || '');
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
  ck(DIAG_V && log.indexOf('【诊断版本 ' + DIAG_V + '】') >= 0,
    '日志里的版本号与源码 DIAG_BUILD 一致（当前 ' + (DIAG_V || '未读到') + '）—— 不会拿旧版日志当新版证据');
  ck(DIAG_V >= 'v1.3.26',
    '🚨 DIAG_BUILD 不低于 v1.3.25（源码与日志**一起**停旧版时，只有这条下限能拦住；v1.3.25 = 反查接实证方法名 + reverse 自证）');
  ck(log.indexOf('【诊断版本 ' + DIAG_V + '】') !== log.lastIndexOf('【诊断版本 ' + DIAG_V + '】'),
    '版本标记在日志末行也有（用户裁掉开头仍认得出跑的是哪版云函数）');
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
  ck(/对照职员表：编号 01~11/.test(log) && /———— 诊断结论 ————/.test(log),
    '汇总阶段直接给结论 + 附职员表对照（不必再让人自己找哪列是职员编号/姓名）');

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

  /* 【I】🚨 实证列名全链路：从 pickHandler 读到 → handlerSync 落库
   * 这是「点一次同步经手人就能闭环」的终极断言：跑完 handlerSync 后，
   * 客户档案（customers.c1）里必须真的记下 00002/郑印。 */
  console.log('\n【I】🚨 实证列名全链路（读得到 → 落库）');
  // ⚠️ 靶子必须与档案行一致：handlerSync 是拿 customers.erpBtypeid 去 ERP 查那一行的，
  //   档案编号和行里 btypeid 对不上就只会得到「没读到」—— 那是测试数据自相矛盾，不是产品缺陷。
  seed(ERP.zhengxiaoyinRows, { company: '郑小印', erpBtypeid: '0000300288', erpName: '郑小印' });
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/btypeid_definput=00002/.test(log) && /btypeid_definputname=郑印/.test(log),
    '认证列原样摊出（btypeid_definput=00002 / btypeid_definputname=郑印）');
  ck(/已读到经手人：btypeid_definput=00002/.test(log) && /etypeName=郑印/.test(log),
    '诊断结论判为 has 并把编号姓名打出来（有值的客户不该被说成「没设」）');
  const syncR = await runHandlerSync();
  ck(syncR && syncR.state === 'done', 'handlerSync 跑完（无失败）');
  ck(dbData.customers && dbData.customers[0] && dbData.customers[0].erpEtypeid === '00002'
    && dbData.customers[0].erpEtypeName === '郑印',
    '🚨 落库校验：客户档案真的记下 00002/郑印 —— 点一次「同步经手人」即闭环');

  /* 【J】🚨 裸列名 definput 绝不加进候选表
   * btypeid_definput 与 definput 在真实 ERP 里同值（都是 00002），但后者语义是
   * 「默认录入（人）」——认错了业绩就算到录单员头上。 */
  console.log('\n【J】🚨 裸 definput（默认录入人）不误当经手人');
  seed([{ btypeid: '0000100006', busercode: 'YGW001', bfullname: '易光网络',
    definput: '00002', bfullname2: '', bstatus: 1 }]);
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/pickHandler 读到：etypeid=（空），etypeName=（空）/.test(log),
    '行里只有裸 definput（值还是 00002）时 pickHandler 保持严格（默认录入人 ≠ 经手人）');

  /* 【K】🚨 长沙引航真实档案：btypeid 不许被当成疑似经手人列，且真·没设要如实读空
   * ① 2026-10-14 真实日志里报过「疑似经手人列：btypeid=0000300029（长沙引航）」——
   *    那是**客户自己的编号和客户名**，报出来纯误导（把视线引向死胡同）。
   * ② **真·没设**：btypeid_definput / btypeid_definputname 都是空 ⇒ 这家 ERP 里确实没设，
   *    pickHandler 读空是**正确**结论，必须原样保留。 */
  console.log('\n【K】🚨 长沙引航真实档案：btypeid 不许被当成疑似经手人列，且真·没设要如实读空');
  seed(ERP.changhangRows);
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/btypeid=0000300029/.test(log) && /bfullname=长沙引航/.test(log),
    '整行值照样摊出客户编号与客户名（排除只影响「疑似」提示，不影响信息完整性）');
  ck(!/疑似经手人列：btypeid=/.test(log),
    '🚨 不再把 btypeid（客户自己的编号）报成疑似经手人列（2026-10-14 真实日志误报回归）');
  ck(!/疑似经手人列：busercode=/.test(log) && !/疑似经手人列：parid=/.test(log),
    '客户编号体系（busercode/parid）同样不进疑似列表');
  ck(!/疑似经手人列：btypeid_person=/.test(log)
    && !/疑似经手人列：btypeid_personcode=/.test(log),
    '联系人列 btypeid_person(+personcode) 不当经手人（它是联系人，不是业绩归属人）');
  ck(!/疑似经手人列：bstatus=/.test(log),
    '标志位 bstatus(+bstatusname 同根配对) 也不进疑似列表');
  ck(/pickHandler 读到：etypeid=（空），etypeName=（空）/.test(log),
    '实证列存在但值为空 ⇒ 如实读空（这家 ERP 里真没设默认经手人，不许硬凑）');

  /* 【L】🚨 认证列二次确认（第二份日志同样坐实 btypeid_definput/btypeid_definputname）
   * 两份独立日志、不同客户（郑小印 / 长沙引航）都指向同两列 ⇒ 列名彻底可信。 */
  console.log('\n【L】🚨 第二份日志二次认证实证列（郑小印真实档案）');
  seed(ERP.zhengxiaoyinRows);
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/btypeid=0000300288/.test(log), '摊的是靶子客户那一行（0000300288，不是别的行）');
  ck(/pickHandler 读到：etypeid=00002，etypeName=郑印/.test(log),
    '实证列直接命中 00002/郑印（不靠兜底、不被 btypeid 同根配对干扰）');
  ck(!/疑似经手人列：btypeid=0000300288/.test(log),
    '即使这行有值，也不能把 btypeid 报成疑似经手人（认证列优先于启发式）');

  /* 【M】🚨 诊断末行必须给「结论 + 下一步」，不能永远让人把日志发回来
   * 认证列已被两份日志坐实，可末行还写着「找到后把列名=值发给开发」——
   * 用户白转一圈，第三次回传的仍是同样的话。诊断的价值在于**回答问题**。 */
  console.log('\n【M】🚨 末行按三档给结论（长沙引航=empty / 郑小印=has）');
  seed(ERP.changhangRows);
  r = await runProbeCust();
  log = (r && r.log || []).join('\n');
  ck(/———— 诊断结论 ————/.test(log), '末行给出明确的「诊断结论」分段');
  ck(/ℹ️ 这家客户在 ERP 里\*\*确实没有设默认经手人\*\*/.test(log),
    '🚨 长沙引航判为 empty（认证列在但值空）——这是正确读取，不是程序故障');
ck(/属于正确读取，不是程序故障/.test(log),
    'empty 档说清「属于正确读取，不是程序故障」（否则用户会以为程序坏了要去折腾配置）');
  ck(/基本信息 → 单位信息 → 默认经手人/.test(log),
    'empty 档直接告诉用户去哪设置（管家婆 基本信息→单位信息→默认经手人），不再含糊说「没读到」');
  ck(log.indexOf('怎么读这份日志') < 0
    && log.indexOf('把上面完整日志发给开发：按真实列名补进') < 0,
    '旧的「找列名发给开发」引导已下线（列名早已坐实，别再让用户做这步）');
  ck(/诊断结束：ERP 里这家没设默认经手人/.test(log),
    '末行按结论分支（empty 时告诉用户去 ERP 设置，而不是又让回传日志）');
  // 🚨 判定必须发生在还拿得到行对象的阶段：日志每步只留 30 行，
  //    等 summary 回头解析文本时「整行值」早被裁掉 ⇒ 长沙引航会被一律误判成 nocoll。
  seed(ERP.changhangRows);
  r = await runProbeCust();
  ck(!/认证列 btypeid_definput \/ btypeid_definputname 压根没返回/.test((r && r.log || []).join('\n')),
    '🚨 认证列在（只是值为空）时不得误判成 nocoll —— 日志截断导致的经典误报');

  console.log('\nharness：通过 ' + pass + '，失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
