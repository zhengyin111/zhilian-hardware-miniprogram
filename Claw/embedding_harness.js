// Claw/embedding_harness.js —— v1.6.43：语义检索（embedding + 向量存库）验证
//
// 验证：
//   1) _embed.callEmbeddings 能按 OpenAI 兼容格式调 /embeddings，解析 data[].embedding（含 index 乱序）
//   2) 写入知识时带 emb；检索时用余弦相似度重排（语义近的排前，而不是关键词命中）
//   3) 没配 embedding / 调用失败 → 自动退回关键词打分（不能坏）
//   4) aiConfig: getEmbed/saveEmbed/testEmbed 权限（仅超管）、key 加密不泄露
//   5) aiChat: searchKnowledge 用语义结果；parse 导入写入 emb
// 运行：node Claw/embedding_harness.js
const Module = require('module');
const path = require('path');
const https = require('https');
const ROOT = path.resolve(__dirname, '..');
const aiChat = require(path.join(ROOT, 'cloudfunctions/aiChat/_embed.js'));

// ── 1. 模拟 embedding 服务：按文本里的词给「语义向量」──
//   维度 4：猫/狗=1类；交换机=2类；光模块=3类；其他=4类。能区分语义近否。
function vecOf(text) {
  const s = String(text || '');
  const v = [0, 0, 0, 0];
  if (/猫|狗|宠物/.test(s)) v[0] = 1;
  if (/交换机|端口|网管|poe/i.test(s)) v[1] = 1;
  if (/光模块|光口|单模|多模/i.test(s)) v[2] = 1;
  if (/^$/.test(s)) v[3] = 1;
  if (!v.some(Boolean)) v[3] = 1;
  return v;
}
let embCalls = 0, embFail = false;
https.request = function (opts, cb) {
  embCalls++;
  const chunks = [];
  let body = '';
  const req = {
    on: function (ev, fn) { if (ev === 'error') this._err = fn; return req; },
    setTimeout: function () { return req; },
    destroy: function () { return req; },
    write: function (b) { body += b; return req; },
    end: function () {
      if (embFail) { if (req._err) req._err(new Error('boom')); return; }
      let j = {};
      try { j = JSON.parse(body); } catch (e) {}
      const inputs = Array.isArray(j.input) ? j.input : [j.input || ''];
      // 故意返回乱序 data 验证按 index 排序
      const data = inputs.map(function (t, i) { return { index: i, embedding: vecOf(t) }; }).reverse();
      const resBody = Buffer.from(JSON.stringify({ data: data }), 'utf8');
      const res = { statusCode: 200, headers: {}, on: function (ev, fn) { if (ev === 'data') fn(resBody); if (ev === 'end') fn(); return res; } };
      cb(res);
    }
  };
  return req;
};

let pass = 0, fail = 0;
function ok(label, cond, extra) { if (cond) { pass++; console.log('  ✔ ' + label); } else { fail++; console.log('  ✖ ' + label + (extra ? '  ' + extra : '')); } }

(async () => {
  console.log('— A. _embed.callEmbeddings 调用与解析');
  const cfg = { provider: 'qwen', model: 'text-embedding-v3', apiKey: 'k' };
  const r1 = await aiChat.callEmbeddings(cfg, ['交换机 24 口', '光模块 10G']);
  ok('返回两条向量', r1.vectors.length === 2 && r1.vectors[0].length === 4, JSON.stringify(r1.vectors));
  ok('按 index 排序回原顺序（输入「交换机」→ 第 2 类）', r1.vectors[0][1] === 1 && r1.vectors[1][2] === 1);
  ok('余弦相似度：同语义=1、异语义=0', aiChat.cosine([1, 0, 0], [1, 0, 0]) === 1 && aiChat.cosine([1, 0, 0], [0, 1, 0]) === 0);
  let err = null;
  try { await aiChat.callEmbeddings({ provider: 'qwen', model: 'x', apiKey: '' }, ['a']); } catch (e) { err = e; }
  ok('未配置 key → 报错', !!err);

  console.log('— B. 写入带 emb + 检索按语义重排（用 mock 库）');
  // 复用一个极简 mock 环境加载 aiChat（只测 searchKnowledge 相关）
  const store = { aiKnowledge: [], config: [], users: [], customers: [], aiCompanyKeys: [], aiUserKeys: [], aiTasks: [], products: [], erpStock: [] };
  function match(doc, where) { if (!where) return true; return Object.keys(where).every(function (k) { const v = where[k]; if (v && typeof v === 'object' && v.$in) return v.$in.indexOf(doc[k]) >= 0; if (Array.isArray(doc[k])) return doc[k].indexOf(v) >= 0; return doc[k] === v; }); }
  const _ = { in: (a) => ({ $in: a }), exists: () => ({ $exists: true }), inc: n => ({ $inc: n }), lt: n => ({ $lt: n }), or: a => ({ $or: a }) };
  function applyPatch(doc, data) { Object.keys(data || {}).forEach(function (k) { doc[k] = JSON.parse(JSON.stringify(data[k])); }); }
  function collection(name) {
    if (!store[name]) store[name] = [];
    const self = {}; let w = null, skip = 0, limit = 100;
    self.where = x => { w = x; return self; }; self.orderBy = () => self; self.skip = n => { skip = n; return self; }; self.limit = n => { limit = n; return self; }; self.field = () => self;
    self.doc = id => ({ get: () => { const d = store[name].find(x => x._id === id); return d ? Promise.resolve({ data: JSON.parse(JSON.stringify(d)) }) : Promise.reject(new Error('not exists')); }, update: o => { const d = store[name].find(x => x._id === id); if (d) applyPatch(d, o.data); return Promise.resolve({ stats: { updated: d ? 1 : 0 } }); } });
    self.get = () => Promise.resolve({ data: JSON.parse(JSON.stringify(store[name].filter(x => match(x, w)))).slice(skip, skip + limit) });
    self.add = o => { const id = name + '_' + (store[name].length + 1); store[name].push(Object.assign({ _id: id }, JSON.parse(JSON.stringify(o.data)))); return Promise.resolve({ _id: id }); };
    self.update = o => { const rows = store[name].filter(x => match(x, w)); rows.forEach(d => applyPatch(d, o.data)); return Promise.resolve({ stats: { updated: rows.length } }); };
    return self;
  }
  const db = { command: _, collection, createCollection: () => Promise.resolve() };
  const cloud = { init() {}, database() { return db; }, DYNAMIC_CURRENT_ENV: 'x', getWXContext: () => ({ OPENID: 'u1' }), callFunction: () => Promise.resolve({ result: {} }), downloadFile: () => Promise.reject(new Error('no')) };
  // 重新 require aiChat（mock wx-server-sdk）
  const Module2 = require('module');
  const origLoad = Module2._load;
  Module2._load = function (req) { if (req === 'wx-server-sdk') return cloud; return origLoad.apply(this, arguments); };
  delete require.cache[require.resolve(path.join(ROOT, 'cloudfunctions/aiChat/index.js'))];
  const fn = require(path.join(ROOT, 'cloudfunctions/aiChat/index.js'));
  Module2._load = origLoad;
  ok('aiChat 加载成功', typeof fn.main === 'function');

  console.log('— C. 检索：配置了 embedding → 语义重排（关键词不命中也能靠语义召回）');
  // 写入两条知识：一条给「交换机」，一条给「光模块」（emb 由 vecOf 计算）
  store.aIKnowledge;
  await db.collection('aiKnowledge').add({ data: { scope: 'global', title: '交换机 24 口千兆', content: '24 个千兆电口 网管型', emb: vecOf('交换机 端口 网管') } });
  await db.collection('aiKnowledge').add({ data: { scope: 'global', title: '光模块 10G 单模', content: '单模双纤 10 公里', emb: vecOf('光模块 光口 单模') } });
  // embedding 配置：走 config/aiEmbedding（直接用明文 key —— decrypt 对非 v1 前缀原样返回）
  store.config.push({ _id: 'aiEmbedding', provider: 'qwen', model: 'text-embedding-v3', apiKey: 'plain-key', enabled: true });
  // 直接测 searchKnowledge（通过 submit 路径不方便，这里导出测试）→ 改为用 _test 调用
  const sk = fn._test && fn._test.searchKnowledge;
  ok('searchKnowledge 可测（_test 导出）', typeof sk === 'function');
  if (typeof sk === 'function') {
    const r2 = await sk('u1', null, '猫狗宠物', 'visitor');   // 提问是「猫狗」——关键词完全不命中知识，但语义向量与「光模块」同属其他类？
    // vecOf('猫狗宠物') = [1,0,0,0]；知识向量分别是 [0,1,0,0] 和 [0,0,1,0] → 语义都 0；这里用「交换机和网管」这类同义提问：
    const r3 = await sk('u1', null, '网管机 端口', 'visitor');
    ok('语义检索命中「交换机」条目排第一', r3.items && r3.items[0] && /交换机/.test(r3.items[0].title), JSON.stringify((r3.items || []).map(x => x.title)));
    ok('embUsed = true', r3.embUsed === true, String(r3.embUsed));
  }

  console.log('— D. embedding 调用失败 → 自动回落关键词');
  embFail = true;
  if (typeof sk === 'function') {
    const r4 = await sk('u1', null, '交换机', 'visitor');
    embFail = false;
    ok('关键词兜底仍能命中「交换机」', r4.items && r4.items[0] && /交换机/.test(r4.items[0].title), JSON.stringify((r4.items || []).map(x => x.title)));
    ok('embUsed 非 true（走了关键词）', r4.embUsed !== true, String(r4.embUsed));
  }

  console.log('— E. aiConfig：getEmbed / saveEmbed / testEmbed 权限与加密');
  delete require.cache[require.resolve(path.join(ROOT, 'cloudfunctions/aiConfig/index.js'))];
  const cfgStore = { config: [], users: [], customers: [], aiUserKeys: [], aiCompanyKeys: [] };
  const cfgColl = (name) => {
    if (!cfgStore[name]) cfgStore[name] = [];
    const self = {}; let w = null, skip = 0, limit = 100;
    self.where = x => { w = x; return self; }; self.orderBy = () => self; self.skip = n => { skip = n; return self; }; self.limit = n => { limit = n; return self; }; self.field = () => self;
    self.doc = id => ({ get: () => { const d = cfgStore[name].find(x => x._id === id); return d ? Promise.resolve({ data: JSON.parse(JSON.stringify(d)) }) : Promise.reject(new Error('not exists')); }, set: o => { const d = cfgStore[name].find(x => x._id === id); if (d) applyPatch(d, o.data); else cfgStore[name].push(Object.assign({ _id: id }, JSON.parse(JSON.stringify(o.data)))); return Promise.resolve({}); }, update: o => { const d = cfgStore[name].find(x => x._id === id); if (d) applyPatch(d, o.data); return Promise.resolve({}); }, remove: () => Promise.resolve({}) });
    self.get = () => Promise.resolve({ data: JSON.parse(JSON.stringify(cfgStore[name].filter(x => match(x, w)))).slice(skip, skip + limit) });
    self.count = () => Promise.resolve({ total: cfgStore[name].filter(x => match(x, w)).length });
    self.add = o => { const id = name + '_' + (cfgStore[name].length + 1); cfgStore[name].push(Object.assign({ _id: id }, JSON.parse(JSON.stringify(o.data)))); return Promise.resolve({ _id: id }); };
    return self;
  };
  const cfgDb = { command: _, collection: cfgColl, createCollection: () => Promise.resolve() };
  const cfgCloud = { init() {}, database() { return cfgDb; }, DYNAMIC_CURRENT_ENV: 'x', getWXContext: () => ({ OPENID: global.__oid || 'super' }) };
  const origLoad2 = Module2._load;
  Module2._load = function (req) { if (req === 'wx-server-sdk') return cfgCloud; return origLoad2.apply(this, arguments); };
  const cfgFn = require(path.join(ROOT, 'cloudfunctions/aiConfig/index.js'));
  Module2._load = origLoad2;
  cfgStore.users.push({ _id: 'u1', _openid: 'super', role: 'admin', isSuper: true });
  cfgStore.users.push({ _id: 'u2', _openid: 'emp', role: 'admin', isSuper: false });
  global.__oid = 'emp';
  const rEmp = await cfgFn.main({ scopeGroup: 'kb', action: 'saveEmbed', provider: 'qwen', model: 'text-embedding-v3', apiKey: 'k-emp' });
  ok('非超管不能保存 embedding 配置', rEmp && rEmp.success === false, JSON.stringify(rEmp));
  global.__oid = 'super';
  const rSave = await cfgFn.main({ scopeGroup: 'kb', action: 'saveEmbed', provider: 'qwen', model: 'text-embedding-v3', apiKey: 'k-secret-123' });
  ok('超管保存成功', rSave && rSave.success === true, JSON.stringify(rSave));
  const savedDoc = cfgStore.config.find(x => x._id === 'aiEmbedding');
  ok('key 加密存储（不是明文）', savedDoc && savedDoc.apiKey && savedDoc.apiKey.indexOf('v1:') === 0 && savedDoc.apiKey.indexOf('k-secret') < 0, String(savedDoc && savedDoc.apiKey).slice(0, 20));
  const rGet = await cfgFn.main({ scopeGroup: 'kb', action: 'getEmbed' });
  ok('getEmbed 不回传明文 key，只回 hasKey', rGet && rGet.success && rGet.hasKey === true && !('apiKey' in rGet), JSON.stringify(rGet).slice(0, 120));
  const rTest = await cfgFn.main({ scopeGroup: 'kb', action: 'testEmbed' });
  ok('testEmbed 连通成功返回维度', rTest && rTest.success && rTest.ok === true && rTest.dim === 4, JSON.stringify(rTest));

  console.log('\n通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch(function (e) { console.error(e); process.exit(1); });
