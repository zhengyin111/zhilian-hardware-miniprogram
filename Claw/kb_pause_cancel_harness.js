// Claw/kb_pause_cancel_harness.js —— v1.6.31：AI 学习任务 暂停 / 继续 / 取消 验证
//
// 用户反馈：「正在处理的 AI 学习无法暂停也无法取消，进度还是 0」。
// 本 harness 跑真实的 aiChat 代码（mock wx-server-sdk / 假模型），验证：
//   A 暂停：running → paused 后接力链不再跑（模型调用次数不再增长）
//   B 继续：paused → running 后从 nextIndex 续跑并最终 done（已学的不会重学）
//   C 取消：running → cancelled 后链停，已写入知识保留，不再变 done
//   D 进行中的 tick 被暂停后，不再覆盖成 running（会停在 paused）
//   E 进度：学习过程中 progress.done 递增（不是一直 0）；pending 首跳后清掉
// 运行：node Claw/kb_pause_cancel_harness.js
const Module = require('module');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const _crypto = require(path.join(ROOT, 'cloudfunctions/aiChat/_crypto.js'));
_crypto.decrypt = function () { return 'fake-key'; };

const store = { aiTasks: [], aiKnowledge: [], aiUserKeys: [], aiCompanyKeys: [], config: [], users: [], customers: [] };
let nextId = 1;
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
function match(doc, where) {
  if (!where) return true;
  if (where.$or) return where.$or.some(function (w) { return match(doc, w); });
  return Object.keys(where).every(function (k) {
    const v = where[k];
    if (v && typeof v === 'object' && v.$in) return Array.isArray(doc[k]) ? doc[k].some(function (x) { return v.$in.indexOf(x) >= 0; }) : v.$in.indexOf(doc[k]) >= 0;
    if (v && typeof v === 'object' && v.$lt !== undefined) return Number(doc[k] || 0) < Number(v.$lt);
    if (Array.isArray(doc[k])) return doc[k].indexOf(v) >= 0;
    return doc[k] === v;
  });
}
const _ = { or: (a) => ({ $or: a }), in: (a) => ({ $in: a }), exists: () => ({ $exists: true }), inc: (n) => ({ $inc: n }), lt: (n) => ({ $lt: n }) };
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
      get: function () { const d = store[name].find(function (x) { return x._id === id; }); if (!d) return Promise.reject(new Error('document not exists')); return Promise.resolve({ data: JSON.parse(JSON.stringify(d)) }); },
      update: function (o) { const d = store[name].find(function (x) { return x._id === id; }); if (d) applyPatch(d, o.data); return Promise.resolve({ stats: { updated: d ? 1 : 0 } }); }
    };
  };
  self.update = function (o) { const rows = store[name].filter(function (x) { return match(x, self._where); }); rows.forEach(function (d) { applyPatch(d, o.data); }); return Promise.resolve({ stats: { updated: rows.length } }); };
  self.get = function () { return Promise.resolve({ data: JSON.parse(JSON.stringify(store[name].filter(function (x) { return match(x, self._where); }))).slice(self._skip, self._skip + self._limit) }); };
  self.add = function (o) { const id = name + '_' + (nextId++); store[name].push(Object.assign({ _id: id }, JSON.parse(JSON.stringify(o.data)))); return Promise.resolve({ _id: id }); };
  return self;
}
const db = { command: _, collection: collection, createCollection: () => Promise.resolve() };

function makeCsv(rows) { return Buffer.from('\ufeff' + rows.join('\r\n'), 'utf8'); }
const files = { 'cloud://big.csv': makeCsv(['标题,内容,标签'].concat(Array.from({ length: 200 }, function (_, i) { return '交换机' + i + ',24口千兆,交换机'; }))) };
const cloud = {
  init() {}, database() { return db; }, DYNAMIC_CURRENT_ENV: 'x',
  getWXContext() { return { OPENID: global.__curOpenid || 'super' }; },
  downloadFile: function (o) { return Promise.resolve({ fileContent: files[o.fileID] }); },
  callFunction: function (o) {
    // 自调用排队执行（下一拍），保证运行时序像云端
    // v1.6.35：真实云函数自调用时 getWXContext().OPENID 为空（不能把 __openid 当正式设计依赖，
    //   它只是本地 harness 模拟用户上下文用的）；这里默认去掉 __openid 让 OPENID 为空，
    //   以验证「自调用拿不到调用者 openid」场景仍能跑（用 __keepOpenid 才模拟带 openid 的调用）。
    return new Promise(function (resolve) {
      setTimeout(function () {
        const ev = Object.assign({}, o.data);
        if (!o.data || !o.data.__keepOpenid) delete ev.__openid;
        Promise.resolve(fn.main(ev)).then(function (r) { resolve({ result: r }); }, function (e) { resolve({ result: { success: false, errMsg: String(e && e.message) } }); });
      }, 5);
    });
  }
};
const origLoad = Module._load;
Module._load = function (req) { if (req === 'wx-server-sdk') return cloud; return origLoad.apply(this, arguments); };

// 假模型：每批 40 条（返回 40 个知识条目），可控延迟
let modelDelay = 60;
let modelCalls = 0;
const https = require('https');
https.request = function (opts, cb) {
  modelCalls++;
  const req = {
    on: function () { return req; },
    setTimeout: function () { return req; },
    destroy: function () { return req; },
    write: function () { return req; },
    end: function () {
      setTimeout(function () {
        const n = 40;
        const arr = [];
        for (let i = 0; i < n; i++) arr.push({ title: '知识-' + modelCalls + '-' + i, content: '内容内容内容', tags: ['t'] });
        const body = Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(arr) } }] }), 'utf8');
        const res = { statusCode: 200, headers: {}, on: function (ev, fn) { if (ev === 'data') fn(body); if (ev === 'end') fn(); return res; } };
        cb(res);
      }, modelDelay);
    }
  };
  return req;
};

const fn = require(path.join(ROOT, 'cloudfunctions', 'aiChat', 'index.js'));
const rawMain = fn.main;
fn.main = async function (ev) { global.__curOpenid = (ev && ev.__openid) || 'super'; return rawMain(ev); };

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
async function waitFor(taskId, pred, maxMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < (maxMs || 6000)) {
    const t = store.aiTasks.find(function (x) { return x._id === taskId; });
    if (t && pred(t)) return t;
    await sleep(20);
  }
  return store.aiTasks.find(function (x) { return x._id === taskId; });
}
let pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + label); }
  else { fail++; console.log('  ✖ ' + label + (extra ? ('  ' + extra) : '')); }
}
function fresh() {
  store.aiTasks.length = 0; store.aiKnowledge.length = 0; store.aiUserKeys.length = 0; store.aiCompanyKeys.length = 0; store.config.length = 0; store.users.length = 0; store.customers.length = 0;
  store.users.push({ _id: 'u0', _openid: 'super', role: 'admin', isSuper: true });
  store.config.push({ _id: 'aiModel', enabled: true, openToAll: true, provider: 'deepseek', model: 'deepseek-chat', apiKey: 'enc' });
  nextId = 1; modelCalls = 0; modelDelay = 60;
}

(async () => {
  console.log('— A. 暂停：running → paused 后不再调模型（链停）');
  fresh();
  const a = await fn.main({ action: 'kbImportStart', fileID: 'cloud://big.csv', name: 'AI大表.csv', scope: 'global', mode: 'ai' });
  // 等它开始学（done > 0 即第一批学完）
  await waitFor(a.taskId, function (t) { return (t.progress && t.progress.done > 0) || t.status === 'paused'; }, 6000);
  const pa = await fn.main({ action: 'kbImportPause', taskId: a.taskId });
  ok('暂停返回 paused', pa && pa.success && pa.status === 'paused', JSON.stringify(pa));
  const tasksA = store.aiTasks.find(function (x) { return x._id === a.taskId; });
  const callsAfterPause = modelCalls;
  const doneAtPause = (tasksA.progress && tasksA.progress.done) || 0;
  await sleep(500);
  ok('暂停后状态仍为 paused（不会被接力链覆盖回 running）', tasksA.status === 'paused', tasksA.status);
  ok('暂停后模型调用次数不再增长', modelCalls === callsAfterPause, 'calls ' + callsAfterPause + ' → ' + modelCalls);
  ok('暂停时已学进度 > 0（done=' + doneAtPause + '）', doneAtPause > 0, 'done=' + doneAtPause);

  console.log('— B. 继续：paused → running → 续跑完成（不重学已学单元）');
  const rb = await fn.main({ action: 'kbImportResume', taskId: a.taskId });
  ok('继续返回 running', rb && rb.success && rb.status === 'running', JSON.stringify(rb));
  const doneB = await waitFor(a.taskId, function (t) { return t.status === 'done' || t.status === 'error'; }, 12000);
  console.log('   续跑完成：', JSON.stringify({ status: doneB.status, done: doneB.progress.done, total: doneB.progress.total, written: doneB.progress.written }));
  ok('续跑最终 done', doneB.status === 'done', doneB.status + ' ' + (doneB.error || ''));
  ok('done 数 = total（含表头共 201 单元）且无重学', doneB.progress.total === 201 && doneB.progress.done === 201, JSON.stringify(doneB.progress));

  console.log('— C. 取消：running → cancelled，已写知识保留、不再变 done');
  fresh();
  const c = await fn.main({ action: 'kbImportStart', fileID: 'cloud://big.csv', name: 'AI大表2.csv', scope: 'global', mode: 'ai' });
  await waitFor(c.taskId, function (t) { return (t.progress && t.progress.done > 0); }, 6000);
  const cc = await fn.main({ action: 'kbImportCancel', taskId: c.taskId });
  ok('取消返回 cancelled', cc && cc.success && cc.status === 'cancelled', JSON.stringify(cc));
  const writtenAtCancel = store.aiKnowledge.length;
  const callsAtCancel = modelCalls;
  await sleep(600);
  const tc = store.aiTasks.find(function (x) { return x._id === c.taskId; });
  ok('取消后状态仍为 cancelled（不再接力）', tc.status === 'cancelled', tc.status);
  ok('取消后不再调模型', modelCalls === callsAtCancel, 'calls ' + callsAtCancel + ' → ' + modelCalls);
  ok('取消时已写入的知识保留（>0 条）', writtenAtCancel > 0 && store.aiKnowledge.length >= writtenAtCancel, store.aiKnowledge.length + ' 条');
  const pc = await fn.main({ action: 'kbImportPoll', taskId: c.taskId });
  ok('poll 返回 cancelled 且不再补发接力', pc.status === 'cancelled' && !pc.runner, JSON.stringify(pc).slice(0, 160));

  console.log('— D. 进行中 tick 被暂停：不会把 paused 覆盖回 running / done');
  fresh();
  modelDelay = 120;
  const d = await fn.main({ action: 'kbImportStart', fileID: 'cloud://big.csv', name: 'AI大表3.csv', scope: 'global', mode: 'ai' });
  // 在模型还在跑第一-二批时就暂停
  await sleep(150);
  await fn.main({ action: 'kbImportPause', taskId: d.taskId });
  await sleep(400);
  const td = store.aiTasks.find(function (x) { return x._id === d.taskId; });
  ok('进行中暂停 → 最终停在 paused（不被覆盖）', td.status === 'paused', td.status);

  console.log('— E. pending：首跳后清掉；进度 done 递增');
  fresh();
  const e = await fn.main({ action: 'kbImportStart', fileID: 'cloud://big.csv', name: 'AI大表4.csv', scope: 'global', mode: 'ai' });
  const te0 = store.aiTasks.find(function (x) { return x._id === e.taskId; });
  ok('建任务时 pending=true（前端显示云端排队中）', te0.pending === true, String(te0.pending));
  await waitFor(e.taskId, function (t) { return (t.progress && t.progress.done >= 40) || t.status === 'done'; }, 7000);
  const te1 = store.aiTasks.find(function (x) { return x._id === e.taskId; });
  ok('首跳后 pending=false', te1.pending === false, String(te1.pending));
  ok('过程中 done 递增且 total>0', te1.progress.total > 0 && te1.progress.done > 0, JSON.stringify(te1.progress));
  await fn.main({ action: 'kbImportCancel', taskId: e.taskId });

  console.log('\n通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
