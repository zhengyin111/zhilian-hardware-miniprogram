// 客户批量上传守门：锁定「不限条数 + 单批保护」两个不变量。
//   T1 云函数 batchSave：单批 ≤500 通过（500 全量新增成功）
//   T2 云函数 batchSave：单批 >500 仍被拦截（保留单云函数 30s 超时保护，只是总条数改由前端分片）
//   T3 云函数 batchSave：200 条一批也能通过（对应前端 CHUNK=200）
//   T4 前端 startCustImport：已无 300 条硬拦截（>300 不再弹「拆文件」）
//   T5 前端 startCustImport：已改成分片循环（CHUNK=200 + 逐批进度 Math.min）
const Module = require('module');
const fs = require('fs');
const path = require('path');

const projectRoot = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const cloudFnDir = path.join(projectRoot, 'cloudfunctions/customers');
const customersJs = path.join(projectRoot, 'miniprogram/pages/admin/customers.js');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } }

// ---- 桩 wx-server-sdk，内存集合模拟 customers / users ----
const store = { customers: [], users: [{ _openid: 'admin-openid', role: 'admin' }] };
function makeCol(name) {
  const data = store[name] || (store[name] = []);
  const api = {
    get: async () => ({ data: data.slice() }),
    count: async () => ({ total: data.length }),
    add: async (o) => { const rec = Object.assign({ _id: 'id' + (data.length + 1) }, o.data || o); data.push(rec); return { _id: rec._id }; },
    update: async () => ({ stats: { updated: 1 } }),
    remove: async () => ({ stats: { removed: 1 } }),
    doc: () => ({ get: async () => ({ data: {} }), update: async () => ({ stats: { updated: 1 } }), remove: async () => ({ stats: { removed: 1 } }) }),
    where: () => api, orderBy: () => api, field: () => api, skip: () => api, limit: () => api
  };
  return api;
}
const fakeCloud = {
  DYNAMIC_CURRENT_ENV: 'test', init: () => {},
  database: () => ({ collection: makeCol, createCollection: async () => {}, command: {}, RegExp: function () {}, serverDate: () => ({ $date: Date.now() }) }),
  getWXContext: () => ({ OPENID: 'admin-openid' })
};
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) { if (id === 'wx-server-sdk') return fakeCloud; return origRequire.apply(this, arguments); };
const customersFn = require(path.join(cloudFnDir, 'index.js'));

function mkRows(n) { const a = []; for (let i = 1; i <= n; i++) a.push({ company: '公司' + i, name: '人' + (i % 50) }); return a; }

(async function () {
  console.log('客户批量上传守门');

  // T1：单批 500 全量新增
  store.customers = [];
  const r1 = await customersFn.main({ action: 'batchSave', mode: 'add', items: mkRows(500) });
  ok(r1 && r1.success === true, 'T1 云函数 batchSave 500 条成功');
  ok(r1 && (r1.added || 0) === 500, 'T1 新增 500 个（实际 ' + (r1 && r1.added) + '）');

  // T2：单批 501 被拦截（单云函数 30s 超时保护仍在）
  const r2 = await customersFn.main({ action: 'batchSave', mode: 'add', items: mkRows(501) });
  ok(r2 && r2.success === false, 'T2 云函数 batchSave 501 条被拦截');
  ok(r2 && /500/.test(r2.errMsg || ''), 'T2 提示文案含单批上限 500（实际 "' + (r2 && r2.errMsg) + '"）');

  // T3：单批 200（对应前端 CHUNK）通过
  store.customers = [];
  const r3 = await customersFn.main({ action: 'batchSave', mode: 'add', items: mkRows(200) });
  ok(r3 && r3.success === true && (r3.added || 0) === 200, 'T3 云函数 batchSave 200 条成功');

  // T4 + T5：前端已去掉 300 拦截并分片
  const src = fs.readFileSync(customersJs, 'utf8');
  ok(!/rows\.length\s*>\s*300/.test(src), 'T4 前端 startCustImport 已无 300 条硬拦截');
  ok(/const CHUNK = 200/.test(src), 'T5 前端已按 CHUNK=200 分片');
  ok(/Math\.min\(i \+ CHUNK, total\)/.test(src), 'T5 前端有逐批进度（Math.min 拼接）');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
