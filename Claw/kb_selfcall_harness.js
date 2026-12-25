// Claw/kb_selfcall_harness.js —— v1.6.35/36：AI 学习「一直云端排队中」修复验证
//
// 复现场景（线上真机）：cloud.callFunction 自调用拿不到调用者 OPENID（getWXContext().OPENID 为空）
//   → kbImportRun 入口按「OPENID !== 任务归属」判定「无权操作该任务」→ 接力链一步没跑；
//   kbImportStart 返回后 pending 永远 true，前端一直显示「⏳ 云端排队中…」。
// 本 harness 真跑 aiChat 代码，验证：
//   A 自调用 OPENID 为空（模拟 cloud.callFunction）：start 后任务能推进、pending 最终 false、done 且有知识写入
//   B 自调用彻底不可用（callFunction reject）：poll 时本实例同步干一小步照样能把任务跑完
//   C 自调用慢（1.5s 才返回）：poll 只等 500ms 就自己动手，不会一直阻塞
// 运行：node Claw/kb_selfcall_harness.js
const Module = require('module');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const _crypto = require(path.join(ROOT, 'cloudfunctions/aiChat/_crypto.js'));
_crypto.decrypt = function () { return 'fake-key'; };

const store = { aiTasks: [], aiKnowledge: [], aiUserKeys: [], aiCompanyKeys: [], config: [], users: [], customers: [] };
let nextId = 1;
function applyPatch(doc, data) {
  Object.keys(data || {}).forEach(function (key) {
    const v = data[key]; const parts = key.split('.'); let cur = doc;
    for (let i = 0; i < parts.length - 1; i++) { if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {}; cur = cur[parts[i]]; }
    const leaf = parts[parts.length - 1];
    if (v && typeof v === 'object' && v.$inc !== undefined) cur[leaf] = (Number(cur[leaf]) || 0) + Number(v.$inc);
    else cur[leaf] = JSON.parse(JSON.stringify(v));
  });
}
function match(doc, where) {
  if (!where) return true;
  return Object.keys(where).every(function (k) {
    const v = where[k];
    if (v && typeof v === 'object' && v.$lt !== undefined) return Number(doc[k] || 0) < Number(v.$lt);
    if (Array.isArray(doc[k])) return doc[k].indexOf(v) >= 0;
    return doc[k] === v;
  });
}
const _ = { inc: n => ({ $inc: n }), lt: n => ({ $lt: n }), or: a => ({ $or: a }), in: a => ({ $in: a }), exists: () => ({ $exists: true }) };
function collection(name) {
  if (!store[name]) store[name] = [];
  const self = {}; let w = null, skip = 0, limit = 100;
  self.where = x => { w = x; return self; }; self.orderBy = () => self; self.skip = n => { skip = n; return self; }; self.limit = n => { limit = n; return self; }; self.field = () => self;
  self.doc = id => ({ get: () => { const d = store[name].find(x => x._id === id); return d ? Promise.resolve({ data: JSON.parse(JSON.stringify(d)) }) : Promise.reject(new Error('document not exists')); },
    update: o => { const d = store[name].find(x => x._id === id); if (d) applyPatch(d, o.data); return Promise.resolve({ stats: { updated: d ? 1 : 0 } }); } });
  self.update = o => { const rows = store[name].filter(x => match(x, w)); rows.forEach(d => applyPatch(d, o.data)); return Promise.resolve({ stats: { updated: rows.length } }); };
  self.get = () => Promise.resolve({ data: JSON.parse(JSON.stringify(store[name].filter(x => match(x, w)))).slice(skip, skip + limit) });
  self.add = o => { const id = name + '_' + (nextId++); store[name].push(Object.assign({ _id: id }, JSON.parse(JSON.stringify(o.data)))); return Promise.resolve({ _id: id }); };
  return self;
}
const db = { command: _, collection, createCollection: () => Promise.resolve() };

function makeCsv(rows) { return Buffer.from('\ufeff' + rows.join('\r\n'), 'utf8'); }
const files = { 'cloud://big.csv': makeCsv(['标题,内容,标签'].concat(Array.from({ length: 120 }, function (_, i) { return '交换机' + i + ',24口千兆,交换机'; }))) };

// 自调用模式：normal(OPENID 为空) | down(直接 reject) | slow(1.5s 后才返回，结果被丢弃)
let selfMode = 'normal';
let selfCalls = 0;
const cloud = {
  init() {}, database() { return db; }, DYNAMIC_CURRENT_ENV: 'x',
  // v1.6.35：真实云函数自调用 getWXContext().OPENID 为空 → 自调用时统一传 undefined
  getWXContext() { return { OPENID: global.__curOpenid || '' }; },
  downloadFile: function (o) { return Promise.resolve({ fileContent: files[o.fileID] }); },
  callFunction: function (o) {
    selfCalls++;
    if (selfMode === 'down') return Promise.reject(new Error('FunctionName parameter could not be found'));
    return new Promise(function (resolve) {
      setTimeout(function () {
        // 自调用：OPENID 为空（模拟真实 wx-server-sdk 行为）
        Promise.resolve(fn.main(Object.assign({}, o.data))).then(function (r) { resolve({ result: r }); }, function (e) { resolve({ result: { success: false, errMsg: String(e && e.message) } }); });
      }, selfMode === 'slow' ? 1500 : 5);
    });
  }
};
const origLoad = Module._load;
Module._load = function (req) { if (req === 'wx-server-sdk') return cloud; return origLoad.apply(this, arguments); };

// 假模型：每批 40 条
let modelCalls = 0;
const https = require('https');
https.request = function (opts, cb) {
  modelCalls++;
  const req = { on: () => req, setTimeout: () => req, destroy: () => req, write: () => req,
    end: () => { setTimeout(function () {
      const arr = []; for (let i = 0; i < 40; i++) arr.push({ title: '知识-' + modelCalls + '-' + i, content: '内容' + i, tags: ['t'] });
      const body = Buffer.from(JSON.stringify({ choices: [{ message: { content: JSON.stringify(arr) } }] }), 'utf8');
      const res = { statusCode: 200, headers: {}, on: (ev, fn) => { if (ev === 'data') fn(body); if (ev === 'end') fn(); return res; } };
      cb(res);
    }, 30); } };
  return req;
};

const fn = require(path.join(ROOT, 'cloudfunctions', 'aiChat', 'index.js'));
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
let pass = 0, fail = 0;
function ok(label, cond, extra) { if (cond) { pass++; console.log('  ✔ ' + label); } else { fail++; console.log('  ✖ ' + label + (extra ? '  ' + extra : '')); } }
function fresh() {
  store.aiTasks.length = 0; store.aiKnowledge.length = 0; store.aiUserKeys.length = 0; store.aiCompanyKeys.length = 0; store.config.length = 0; store.users.length = 0; store.customers.length = 0;
  store.users.push({ _id: 'u0', _openid: 'super', role: 'admin', isSuper: true });
  store.config.push({ _id: 'aiModel', enabled: true, openToAll: true, provider: 'deepseek', model: 'deepseek-flash', apiKey: 'enc' });
  nextId = 1; modelCalls = 0; selfCalls = 0;
}
async function pollUntilDone(taskId, maxMs) {
  const t0 = Date.now(); let last = null;
  while (Date.now() - t0 < (maxMs || 12000)) {
    last = await fn.main({ action: 'kbImportPoll', taskId: taskId });
    if (last && (last.status === 'done' || last.status === 'error')) return last;
    await sleep(120);
  }
  return last;
}

(async () => {
  console.log('— A. 自调用 OPENID 为空（线上真实情况）：任务不能卡在「云端排队中」');
  fresh(); global.__curOpenid = 'super'; selfMode = 'normal';
  const a = await fn.main({ action: 'kbImportStart', fileID: 'cloud://big.csv', name: 'AI表.csv', scope: 'global', mode: 'ai' });
  ok('start 返回 success + taskId', a && a.success && !!a.taskId, JSON.stringify(a));
  const pa = await pollUntilDone(a.taskId, 12000);
  console.log('   最终：', JSON.stringify({ status: pa && pa.status, pending: pa && pa.pending, progress: pa && pa.progress }));
  ok('任务最终 done（不是一直 pending / 0）', pa && pa.status === 'done', JSON.stringify(pa).slice(0, 200));
  ok('pending 已清（false）', pa && pa.pending === false, String(pa && pa.pending));
  ok('已写入知识 > 0', store.aiKnowledge.length > 0, store.aiKnowledge.length + ' 条');

  console.log('— B. 自调用彻底不可用（reject）：poll 兜底同步小步也要能推进');
  fresh(); global.__curOpenid = 'super'; selfMode = 'down';
  const b = await fn.main({ action: 'kbImportStart', fileID: 'cloud://big.csv', name: 'AI表2.csv', scope: 'global', mode: 'ai' });
  const pb = await pollUntilDone(b.taskId, 12000);
  console.log('   最终：', JSON.stringify({ status: pb && pb.status, pending: pb && pb.pending, progress: pb && pb.progress }));
  ok('自调用不可用时仍能 done（poll 同步兜底）', pb && pb.status === 'done', JSON.stringify(pb).slice(0, 200));
  ok('已写入知识 > 0', store.aiKnowledge.length > 0, store.aiKnowledge.length + ' 条');

  console.log('— C. 自调用很慢（1.5s 才返回）：poll 等 500ms 就自己动手，不阻塞');
  fresh(); global.__curOpenid = 'super'; selfMode = 'slow';
  const c = await fn.main({ action: 'kbImportStart', fileID: 'cloud://big.csv', name: 'AI表3.csv', scope: 'global', mode: 'ai' });
  const t0 = Date.now();
  const p1 = await fn.main({ action: 'kbImportPoll', taskId: c.taskId });
  const cost = Date.now() - t0;
  console.log('   首次 poll 用时 ' + cost + 'ms，状态：', JSON.stringify({ status: p1 && p1.status, pending: p1 && p1.pending, progress: p1 && p1.progress }));
  ok('首次 poll 未被自调用拖住（< 3s 客户端上限）', cost < 2600, cost + 'ms');
  const pc = await pollUntilDone(c.taskId, 12000);
  ok('最终 done', pc && pc.status === 'done', JSON.stringify(pc).slice(0, 200));

  console.log('— D. 直接解析（parse）自调用 OPENID 为空同样没问题');
  fresh(); global.__curOpenid = 'super'; selfMode = 'normal';
  const d = await fn.main({ action: 'kbImportStart', fileID: 'cloud://big.csv', name: '表.csv', scope: 'global', mode: 'parse' });
  const pd = await pollUntilDone(d.taskId, 8000);
  ok('parse 模式 done 且写入 > 0', pd && pd.status === 'done' && store.aiKnowledge.length > 0, JSON.stringify(pd).slice(0, 160));

  console.log('\n通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
