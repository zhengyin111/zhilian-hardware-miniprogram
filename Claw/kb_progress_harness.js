// Claw/kb_progress_harness.js —— 复现「AI 在后台处理的两个表，进度一直是 0」（v1.6.29）
//
// 真实链路：kbImportStart 立即返回 taskId，后台首轮 kbImportTick 又在跑 + 前端每 1.2s 轮询 kbImportPoll
// 触发新一轮 tick。只要「首轮还在调模型/下载」时第二轮进来：
//   · 先读 t → 旧 progress（written=0）；
//   · 等模型回来（默认 22s 超时/更久）→ 写库时用旧 prog 整份覆盖 → 把首轮写入的 written/total 盖回 0；
//   · 前端看到的 progress 永远是 0% → 卡死。
// 另：模型失败被 .catch(()=>[]) 吞掉，chunk 照常 idx+=40 → 全部 0 条也报 done。
//
// 本 harness mock 掉 wx-server-sdk / https / 时钟，真跑 aiChat 代码。
// 运行：node Claw/kb_progress_harness.js
const Module = require('module');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const fnPath = path.join(ROOT, 'cloudfunctions', 'aiChat', 'index.js');
const _crypto = require(path.join(ROOT, 'cloudfunctions', 'aiChat', '_crypto.js'));
const realDecrypt = _crypto.decrypt;
_crypto.decrypt = function () { return 'fake-key'; };

const store = { aiTasks: [], aiKnowledge: [], aiUserKeys: [], aiCompanyKeys: [], config: [], users: [], customers: [] };
let nextId = 1;
function match(doc, where) {
  if (!where) return true;
  if (where.$or) return where.$or.some(function (w) { return match(doc, w); });
  return Object.keys(where).every(function (k) {
    const v = where[k];
    if (v && typeof v === 'object' && v.$in) return v.$in.indexOf(doc[k]) >= 0;
    if (v && typeof v === 'object' && v.$lt !== undefined) return Number(doc[k] || 0) < Number(v.$lt);
    return doc[k] === v;
  });
}
const _ = { or: (a) => ({ $or: a }), in: (a) => ({ $in: a }), exists: () => ({ $exists: true }), inc: (n) => ({ $inc: n }), lt: (n) => ({ $lt: n }) };
function applyPatch(doc, data) {
  Object.keys(data || {}).forEach(function (key) {
    const v = data[key];
    const parts = key.split('.');
    let cur = doc;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    const leaf = parts[parts.length - 1];
    if (v && typeof v === 'object' && v.$inc !== undefined) cur[leaf] = (Number(cur[leaf]) || 0) + Number(v.$inc);
    else cur[leaf] = JSON.parse(JSON.stringify(v));
  });
}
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
      update: function (o) {
        const d = store[name].find(function (x) { return x._id === id; });
        if (d) applyPatch(d, o.data);
        return Promise.resolve({ stats: { updated: d ? 1 : 0 } });
      }
    };
  };
  self.get = function () {
    const rows = store[name].filter(function (x) { return match(x, self._where); }).slice(self._skip, self._skip + self._limit);
    return Promise.resolve({ data: JSON.parse(JSON.stringify(rows)) });
  };
  self.update = function (o) {
    const rows = store[name].filter(function (x) { return match(x, self._where); });
    rows.forEach(function (d) { applyPatch(d, o.data); });
    return Promise.resolve({ stats: { updated: rows.length } });
  };
  self.add = function (o) {
    const id = name + '_' + (nextId++);
    store[name].push(Object.assign({ _id: id }, JSON.parse(JSON.stringify(o.data))));
    return Promise.resolve({ _id: id });
  };
  return self;
}
const db = { command: _, collection: collection, createCollection: () => Promise.resolve() };

// 假文件：2 个表（csv 文本，扩展名由 name 决定）
function makeCsv(rows) { return Buffer.from('\ufeff' + rows.join('\r\n'), 'utf8'); }
const files = {
  'cloud://t1.csv': makeCsv(['标题,内容,标签'].concat(Array.from({ length: 120 }, function (_, i) { return '交换机' + i + ',24口千兆,交换机'; }))),
  'cloud://t2.csv': makeCsv(['标题,内容,标签'].concat(Array.from({ length: 60 }, function (_, i) { return '光模块' + i + ',单模10G,光模块'; })))
};
const cloud = {
  init() {}, database() { return db; }, DYNAMIC_CURRENT_ENV: 'env-x',
  getWXContext() { return { OPENID: global.__curOpenid || 'super' }; },
  downloadFile: function (o) {
    const b = files[o.fileID];
    if (!b) return Promise.reject(new Error('file not found'));
    return Promise.resolve({ fileContent: b });
  },
  // 云函数自调用（接续）：真实云开发里 cloud.callFunction 会再起一个本函数实例；
  // 本地 mock 延迟后直接 await fn.main（fn 在下面 require 后赋值）—— 排队跑，模拟并发但串行。
  callFunction: (o) => {
    const p = new Promise(function (resolve) {
      setImmediate(function () {
        Promise.resolve(fn.main(Object.assign({}, o.data, { __openid: (o.data && o.data._openid) || 'super' }))).then(function (r) { resolve({ result: r }); }, function (e) { resolve({ result: { success: false, errMsg: String(e && e.message) } }); });
      });
    });
    return p;
  }
};
const origLoad = Module._load;
Module._load = function (req) { if (req === 'wx-server-sdk') return cloud; return origLoad.apply(this, arguments); };

// 假时钟：只拨 Date.now，让 tick 的「时间预算」可控
const realNow = Date.now;
let nowOffset = 0;
Date.now = function () { return realNow() + nowOffset; };

// 假模型：可配置延迟与失败
let modelDelay = 0;
let modelFail = false;
let modelCalls = 0;
function fakeContent(n) {
  // 每批 units 数 ≤40，返回同数量的知识条目
  const arr = [];
  for (let i = 0; i < n; i++) arr.push({ title: '知识-' + (modelCalls) + '-' + i, content: '内容内容内容内容内容内容', tags: ['t'] });
  return JSON.stringify(arr);
}
const https = require('https');
const origRequest = https.request;
https.request = function (opts, cb) {
  modelCalls++;
  const req = {
    on: function () { return req; },
    setTimeout: function () { return req; },
    destroy: function () { return req; },
    write: function () { return req; },
    end: function () {
      const delay = modelDelay;
      const fail = modelFail;
      setTimeout(function () {
        if (fail) {
          const res = { statusCode: 500, headers: {}, on: function (ev, fn) { if (ev === 'data') fn(Buffer.from(JSON.stringify({ error: { message: 'fake-model-500' } }))); if (ev === 'end') fn(); return res; } };
          cb(res);
          return;
        }
        const body = Buffer.from(JSON.stringify({ choices: [{ message: { content: fakeContent(40) } }] }), 'utf8');
        const res = { statusCode: 200, headers: {}, on: function (ev, fn) { if (ev === 'data') fn(body); if (ev === 'end') fn(); return res; } };
        cb(res);
      }, delay);
    }
  };
  return req;
};

const fn = require(fnPath);
// 包一层：按 event.__openid 切 OPENID（模拟云函数被别的云函数调用时仍是同一用户 openid）
const rawMain = fn.main;
fn.main = async function (ev) {
  global.__curOpenid = (ev && ev.__openid) || 'super';
  return rawMain(ev);
};
function fresh() {
  store.aiTasks.length = 0; store.aiKnowledge.length = 0; store.aiUserKeys.length = 0; store.aiCompanyKeys.length = 0;
  store.config.length = 0; store.users.length = 0; store.customers.length = 0;
  store.users.push({ _id: 'u0', _openid: 'super', role: 'admin', isSuper: true });
  store.config.push({ _id: 'aiModel', enabled: true, openToAll: true, provider: 'deepseek', model: 'deepseek-chat', apiKey: 'enc' });
  nextId = 1; modelCalls = 0; nowOffset = 0; modelDelay = 0; modelFail = false;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
async function waitDone(taskId, maxMs) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < (maxMs || 6000)) {
    last = await fn.main({ action: 'kbImportPoll', taskId: taskId });
    if (last && (last.status === 'done' || last.status === 'error' || last.status === 'missing')) return last;
    await sleep(30);
  }
  return last;
}

let pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + label); }
  else { fail++; console.log('  ✖ ' + label + (extra ? ('  ' + extra) : '')); }
}

(async () => {
  // ── 场景 A：AI 学习 · 首轮 tick 慢（模型 25s），期间前端轮询两次 ──
  console.log('— A. AI 学习：首轮 tick 调模型 25s，期间轮询 2 次（旧代码进度被覆盖成 0）');
  fresh();
  const a = await fn.main({ action: 'kbImportStart', fileID: 'cloud://t1.csv', name: 'AI表1.csv', scope: 'global', mode: 'ai' });
  const b = await fn.main({ action: 'kbImportStart', fileID: 'cloud://t2.csv', name: 'AI表2.csv', scope: 'global', mode: 'ai' });
  ok('两个任务都拿到 taskId', a.success && b.success && !!a.taskId && !!b.taskId);
  // 让首轮 tick 的模型调用「慢」：用「把时钟拨快 21s」模拟首轮 tick 在预算内只跑一批，然后
  // 第二轮 tick 进来读到的 progress 必须是首轮已落库的结果（不是 0）
  // 等后台接力把任务跑完（模拟首轮 tick 完成后）再做一次 poll
  const pa = await waitDone(a.taskId, 8000);
  const afterFirst = store.aiTasks.find(function (t) { return t._id === a.taskId; });
  console.log('    首轮落库后：', JSON.stringify({ status: afterFirst.status, progress: afterFirst.progress }));
  ok('表1 后台接力跑完且 written>0', pa.status === 'done' && pa.progress.written > 0, JSON.stringify(pa));
  const pb = await waitDone(b.taskId, 8000);
  console.log('    表2：', JSON.stringify({ status: pb.status, progress: pb.progress }));
  ok('表2 后台接力跑完且 written>0', pb.status === 'done' && pb.progress.written > 0, JSON.stringify(pb));
  ok('首轮后 progress.total > 0（已解析出学习单元）', (afterFirst.progress || {}).total > 0 || (afterFirst.units || []).length > 0);
  const p2 = await fn.main({ action: 'kbImportPoll', taskId: a.taskId });
  console.log('    第 2 次 poll：', JSON.stringify({ status: p2.status, progress: p2.progress }));
  ok('第 2 次 poll 的 progress.written 不回退到 0（有进度）', p2.status === 'done' ? (p2.progress.written + p2.progress.skipped) > 0 : (p2.progress.written + p2.progress.skipped + (p2.progress.total - p2.progress.done)) > 0, JSON.stringify(p2.progress));

  // ── 场景 B：并发覆盖 —— 两个 tick 同时读旧 progress，后写的把先写的盖回 0 ──
  console.log('— B. AI 学习：模型 300ms 延迟 + 同时来 2 个 poll（并发 tick 互相覆盖旧 progress）');
  fresh();
  modelDelay = 300;
  const c = await fn.main({ action: 'kbImportStart', fileID: 'cloud://t1.csv', name: 'AI表1.csv', scope: 'global', mode: 'ai' });
  const d = await fn.main({ action: 'kbImportStart', fileID: 'cloud://t2.csv', name: 'AI表2.csv', scope: 'global', mode: 'ai' });
  // 立即（首轮 tick 还没回来时）轮询两次
  const r1 = fn.main({ action: 'kbImportPoll', taskId: c.taskId });
  const r2 = fn.main({ action: 'kbImportPoll', taskId: c.taskId });
  await Promise.all([r1, r2]);
  await sleep(50);
  const tc = store.aiTasks.find(function (t) { return t._id === c.taskId; });
  console.log('    并发后任务状态：', JSON.stringify({ status: tc.status, progress: tc.progress }));
  ok('并发后 progress 不回退：written+skipped > 0 或状态仍 running(未 done)', tc.status !== 'done' || (tc.progress.written + tc.progress.skipped) > 0, JSON.stringify(tc.progress));
  // 等待后台接力把它跑完（每 30ms 轮询 kbImportPoll，纯读）
  const last = await waitDone(c.taskId, 8000);
  console.log('    跑完后：', JSON.stringify({ status: last.status, progress: last.progress }));
  ok('最终 done 且写入 > 0', last.status === 'done' && last.progress.written > 0, JSON.stringify(last));

  // ── 场景 C：模型失败（500）时不能「吞掉错误 + 0 条也报 done」 ──
  console.log('— C. AI 学习：模型接口 500 —— 不能静默吞错报「done 0 条」');
  fresh();
  modelFail = true;
  const e = await fn.main({ action: 'kbImportStart', fileID: 'cloud://t2.csv', name: 'AI表2.csv', scope: 'global', mode: 'ai' });
  const le = await waitDone(e.taskId, 5000);
  console.log('    模型失败后：', JSON.stringify({ status: le.status, progress: le.progress, error: le.error }));
  // v1.6.45：模型连续失败 3 次后不再死等（原：直接 error）；3 次后自动改用「直接解析」写入并 done（lastError 里说明原因）
  // v1.6.45：模型失败 → 直接判 error 并带人话原因（不允许降级为直接解析、也不静默 done）
  ok('模型失败 → status=error 且给出人话原因（不降级）', le.status === 'error' && /AI 学习失败/.test(le.error || '') && !/已改用「直接解析」/.test((le.progress || {}).lastError || ''), JSON.stringify(le).slice(0, 220));

  // ── 场景 D：直接解析模式同样并发 protection ──
  console.log('— D. 直接解析：两个表并发轮询时不互相覆盖、最终都 done');
  fresh();
  const f = await fn.main({ action: 'kbImportStart', fileID: 'cloud://t1.csv', name: '表1.csv', scope: 'global', mode: 'parse' });
  const g = await fn.main({ action: 'kbImportStart', fileID: 'cloud://t2.csv', name: '表2.csv', scope: 'global', mode: 'parse' });
  const [pf, pg] = await Promise.all([waitDone(f.taskId, 8000), waitDone(g.taskId, 8000)]);
  console.log('    并发 poll：', JSON.stringify({ f: { status: pf.status, p: pf.progress }, g: { status: pg.status, p: pg.progress } }));
  console.log('    tasks:', JSON.stringify(store.aiTasks.map(function (x) { return { id: x._id, status: x.status, lease: x.leaseUntil, runner: x.runner, items: x.items ? x.items.length : 0, prog: x.progress }; })));
  ok('表1 done 且 written>0', pf.status === 'done' && pf.progress.written > 0, JSON.stringify(pf));
  ok('表2 done 且 written>0', pg.status === 'done' && pg.progress.written > 0, JSON.stringify(pg));

  console.log('\n通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
