// 客户 save 守门：锁定「授权编辑不动 ERP 映射」不变量（修复「已映射客户点授权变未映射」）。
//   T1 云函数 save 不传 ERP 字段（授权编辑场景）→ patch 不含 erpBtypeid/erpName/erpCode（ERP 映射被保留）
//   T2 云函数 save 显式传空 ERP 字段（编辑表单解绑）→ patch 清空（解绑仍生效）
//   T3 云函数 save 传新 ERP 字段（编辑表单改绑）→ patch 写入新映射
const Module = require('module');
const path = require('path');

const projectRoot = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const cloudFnDir = path.join(projectRoot, 'cloudfunctions/customers');
const customersJs = path.join(projectRoot, 'miniprogram/pages/admin/customers.js');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } }

// ---- 桩 wx-server-sdk，内存集合模拟 customers / users / erpCustomers ----
const store = { customers: [], users: [{ _openid: 'admin-openid', role: 'admin' }] };
const seeded = { _id: 'c1', company: 'X公司', erpBtypeid: 'BT123', erpName: '管家婆X', erpCode: 'X01', perm: { role: 'visitor' } };
let lastPatch = null;
function makeCol(name) {
  if (name === 'customers') {
    const api = {
      get: async () => ({ data: store.customers.slice() }),
      count: async () => ({ total: store.customers.length }),
      add: async (o) => { const rec = Object.assign({ _id: 'id' + (store.customers.length + 1) }, o.data || o); store.customers.push(rec); return { _id: rec._id }; },
      update: async () => ({ stats: { updated: 1 } }),
      remove: async () => ({ stats: { removed: 1 } }),
      where: () => api, orderBy: () => api, field: () => api, skip: () => api, limit: () => api
    };
    api.doc = () => ({
      get: async () => ({ data: seeded }),
      update: async (o) => { lastPatch = (o && o.data) || null; return { stats: { updated: 1 } }; },
      remove: async () => ({ stats: { removed: 1 } })
    });
    return api;
  }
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

(async function () {
  console.log('客户 save ERP 映射守门');

  // T1：授权编辑只传权限字段（与前端 startPerm→saveEdit 一致），ERP 字段必须保留
  store.customers = [seeded];
  lastPatch = null;
  const r1 = await customersFn.main({ action: 'save', id: 'c1', company: 'X公司', permRole: 'dealer', permDealerBrands: ['锐捷'] });
  ok(r1 && r1.success === true, 'T1 授权保存成功');
  ok(lastPatch && lastPatch.erpBtypeid === undefined && lastPatch.erpName === undefined && lastPatch.erpCode === undefined,
    'T1 不传 ERP 字段时 patch 不含 ERP 字段（已绑定映射被保留，不再变未映射）');

  // T2：编辑表单显式传空 ERP 字段 → 应清空（解绑 ERP 仍生效）
  store.customers = [seeded];
  lastPatch = null;
  const r2 = await customersFn.main({ action: 'save', id: 'c1', company: 'X公司', erpBtypeid: '', erpName: '', erpCode: '' });
  ok(r2 && r2.success === true, 'T2 解绑保存成功');
  ok(lastPatch && lastPatch.erpBtypeid === '' && lastPatch.erpName === '' && lastPatch.erpCode === '',
    'T2 显式传空 ERP 字段时 patch 清空映射（解绑仍生效）');

  // T3：编辑表单传新 ERP 字段 → 应写入
  store.customers = [seeded];
  lastPatch = null;
  const r3 = await customersFn.main({ action: 'save', id: 'c1', company: 'X公司', erpBtypeid: 'BT999', erpName: '新名', erpCode: 'C9' });
  ok(r3 && r3.success === true, 'T3 改绑保存成功');
  ok(lastPatch && lastPatch.erpBtypeid === 'BT999' && lastPatch.erpName === '新名' && lastPatch.erpCode === 'C9',
    'T3 传新 ERP 字段时 patch 写入新映射');

  // T4：前端 saveEdit（授权内联编辑）确实未传 ERP 字段
  const src = require('fs').readFileSync(customersJs, 'utf8');
  ok(/action:\s*'save'/.test(src) &&
     /permRole:\s*editRole/.test(src) &&
     !/erpBtypeid:\s*arch\.erpBtypeid|erpBtypeid:\s*c\.erpBtypeid/.test(src.split('startPerm')[1].split('saveEdit')[0]),
    'T4 前端 saveEdit（archive 分支）只传权限、不传 ERP 字段');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
