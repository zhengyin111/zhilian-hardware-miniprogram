// customer_handler_harness.js —— 验证「经手人在客户管理里可查看/修改/导入」云端链路。
// 2026-10-14 需求：客户管理中编辑客户 / 新增 / 批量上传客户时可填经手人。
//
// 背景口径（2026-10-14「同步经手人」8 批回填实测）：成功 179 / 没读到 221 / 查不到 0。
// 「没读到」属于正确读取（该客户在 ERP 里没有默认经手人列值），不是程序故障 ——
// 这 221 家正需要本功能兜底：管理员手工补、批量导入补。
//
// 本 harness 用 wx-server-sdk shim 跑 customers 云函数**真实代码**（不碰真库），验证：
//   A saveHandler（按 openid，注册客户卡片入口）→ 档案 + erpCustomers 映射**两处**都更新，
//     且绝不碰 btypeid/erpName/linkedOpenid（改业绩归属不能顺手动客户映射）
//   B saveHandler（按档案 id，无关联用户）→ 只改档案，映射不存在不报错
//   C saveHandler（无档案无映射）→ 如实报错（无处保存）
//   D saveHandler 清空（传空串）→ 两处都清（留空=开单不带经手人，合法口径）
//   E save 只传经手人（不动 ERP 绑定）→ 经手人落库、ERP 字段原样保留；已绑档案同步映射
//   F save 不传经手人键（老调用方）→ 已有经手人**原样保留**（不被误清）
//   G batchSave 行带经手人 → 写入；行不带（老模板）→ 覆盖模式也**绝不抹掉**已有经手人
//     🚨 这是「同步经手人回填的 221 家不被一次导入清光」的保命断言
//
// 🚨 全程 shim 拦截，绝不联网、绝不碰生产数据库。
const Module = require('module');
const path = require('path');

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const realPath = path.join(ROOT, 'cloudfunctions/customers/index.js');

const dbData = { users: [], customers: [], erpCustomers: [] };
let nextId = 1;
function id() { return 'doc_' + (nextId++); }

function matchDocs(coll, q) {
  return (dbData[coll] || []).filter(d => d && Object.keys(q || {}).every(k => {
    if (k === '_openid') return d._openid === q[k];
    return d[k] === q[k];
  }));
}
function mkColl(name) {
  const docs = {};
  docs.field = () => docs;
  docs.orderBy = () => docs;
  docs.skip = () => docs;
  docs.limit = () => docs;
  docs.get = async () => ({ data: matchDocs(name, {}).map(d => JSON.parse(JSON.stringify(d))) });
  docs.count = async () => ({ total: matchDocs(name, {}).length });
  docs.where = (q) => ({
    field() { return this; }, limit() { return this; }, skip() { return this; }, orderBy() { return this; },
    async get() { return { data: matchDocs(name, q).map(d => JSON.parse(JSON.stringify(d))) }; },
    async count() { return { total: matchDocs(name, q).length }; },
    async update({ data }) {
      const hits = matchDocs(name, q);
      hits.forEach(h => Object.assign(h, JSON.parse(JSON.stringify(data))));
      return { stats: { updated: hits.length } };
    },
    async remove() {
      const hits = matchDocs(name, q);
      dbData[name] = dbData[name].filter(d => hits.indexOf(d) < 0);
      return { stats: { removed: hits.length } };
    }
  });
  docs.doc = (docId) => ({
    async get() {
      const d = (dbData[name] || []).find(x => x._id === docId);
      if (!d) throw new Error('document.get:fail document does not exist');
      return { data: JSON.parse(JSON.stringify(d)) };
    },
    async set({ data }) {
      const c = JSON.parse(JSON.stringify(data)); c._id = docId;
      const i = (dbData[name] || []).findIndex(x => x._id === docId);
      if (i >= 0) dbData[name][i] = c; else (dbData[name] = dbData[name] || []).push(c);
      return { stats: { written: 1 } };
    },
    async update({ data }) {
      const i = (dbData[name] || []).findIndex(x => x._id === docId);
      if (i < 0) return { stats: { updated: 0 } };
      Object.assign(dbData[name][i], JSON.parse(JSON.stringify(data)));
      return { stats: { updated: 1 } };
    },
    async remove() {
      dbData[name] = (dbData[name] || []).filter(x => x._id !== docId);
      return { stats: { removed: 1 } };
    }
  });
  docs.add = async ({ data }) => {
    const c = JSON.parse(JSON.stringify(data)); c._id = id();
    (dbData[name] = dbData[name] || []).push(c);
    return { _id: c._id };
  };
  return docs;
}

const cloud = {
  DYNAMIC_CURRENT_ENV: 'env',
  init() {},
  getWXContext: () => ({ OPENID: 'o_admin' }),
  database() {
    return {
      command: { neq: (v) => ({ __neq: v }) },
      RegExp: (o) => ({ __re: o }),
      serverDate: () => ({ __serverDate: true }),
      createCollection: async () => ({}),
      collection: mkColl
    };
  },
  openapi: new Proxy({}, { get: () => async () => ({}) }),
  callFunction: async () => ({})
};
const origLoad = Module.prototype.require;
Module.prototype.require = function (fid) { if (fid === 'wx-server-sdk') return cloud; return origLoad.apply(this, arguments); };

const customers = require(realPath);

let pass = 0, fail = 0;
function ck(c, n) { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ✖ ' + n); } }

function seed() {
  dbData.users = [{ _id: 'u1', _openid: 'o_admin', role: 'admin' }];
  dbData.customers = [];
  dbData.erpCustomers = [];
}
function addArchive(o) {
  const c = Object.assign({ _id: id(), company: '客户甲', name: '张三', linkedOpenid: '', createdAt: 1 }, o || {});
  dbData.customers.push(c);
  return c;
}
function addMap(o) {
  const m = Object.assign({ _id: id(), _openid: '', btypeid: '', erpName: '', erpCode: '', erpEtypeid: '', erpEtypeName: '' }, o || {});
  dbData.erpCustomers.push(m);
  return m;
}

(async () => {
  console.log('【A】saveHandler 按 openid → 档案 + 映射两处更新，客户映射本体不动');
  seed();
  const a1 = addArchive({ company: '河南易光', linkedOpenid: 'o_reg1', erpBtypeid: 'BT001', erpName: '河南易光', erpEtypeid: '', erpEtypeName: '' });
  addMap({ _openid: 'o_reg1', btypeid: 'BT001', erpName: '河南易光', erpEtypeid: '', erpEtypeName: '' });
  let r = await customers.main({ action: 'saveHandler', openid: 'o_reg1', erpEtypeName: '王经理', erpEtypeid: '00042' });
  ck(r && r.success === true && r.updatedArchive === 1 && r.updatedMap === 1, '返回 success，档案与映射各更新 1 处');
  ck(a1.erpEtypeName === '王经理' && a1.erpEtypeid === '00042', '客户档案经手人已更新');
  ck(a1.erpBtypeid === 'BT001' && a1.erpName === '河南易光' && a1.linkedOpenid === 'o_reg1', '档案的 ERP 绑定与关联关系原样未动');
  const m1 = dbData.erpCustomers.find(x => x._openid === 'o_reg1');
  ck(m1.erpEtypeid === '00042' && m1.erpEtypeName === '王经理' && m1.btypeid === 'BT001', '映射经手人已更新且 btypeid 未动');

  console.log('\n【B】saveHandler 按档案 id（未关联用户）→ 只改档案，无映射不报错');
  seed();
  const a2 = addArchive({ company: '手动客户乙' });
  r = await customers.main({ action: 'saveHandler', id: a2._id, erpEtypeName: '李业务', erpEtypeid: '' });
  ck(r && r.success === true && r.updatedArchive === 1, '档案更新成功');
  ck(a2.erpEtypeName === '李业务' && r.updatedMap === 0, '无关联用户 → 映射跳过（updatedMap=0）');

  console.log('\n【C】saveHandler 无档案无映射 → 如实报错');
  seed();
  addArchive({ company: '别的客户', linkedOpenid: 'o_other' });
  r = await customers.main({ action: 'saveHandler', openid: 'o_nobody', erpEtypeName: '张三' });
  ck(r && r.success === false && /没有档案也没有 ERP 映射/.test(r.errMsg), '无处保存 → 明确报错并指引先建档/绑定');

  console.log('\n【D】saveHandler 传空串 → 两处都清空（留空=开单不带经手人，合法）');
  seed();
  addArchive({ company: '河南易光', linkedOpenid: 'o_reg2', erpBtypeid: 'BT002', erpEtypeid: '00042', erpEtypeName: '王经理' });
  addMap({ _openid: 'o_reg2', btypeid: 'BT002', erpEtypeid: '00042', erpEtypeName: '王经理' });
  r = await customers.main({ action: 'saveHandler', openid: 'o_reg2', erpEtypeName: '', erpEtypeid: '' });
  const a4 = dbData.customers[0], m4 = dbData.erpCustomers.find(x => x._openid === 'o_reg2');
  ck(r && r.success === true && a4.erpEtypeName === '' && m4.erpEtypeName === '', '档案与映射的经手人都已清空');

  console.log('\n【E】save 只传经手人（不动 ERP 字段）→ 经手人落库 + 已绑档案同步映射');
  seed();
  const a5 = addArchive({ company: '河南易光', linkedOpenid: 'o_reg3', erpBtypeid: 'BT003', erpName: '河南易光', erpCode: 'C003', erpEtypeid: '', erpEtypeName: '' });
  addMap({ _openid: 'o_reg3', btypeid: 'BT003', erpName: '河南易光' });
  r = await customers.main({ action: 'save', id: a5._id, company: '河南易光', name: '张三', erpEtypeName: '王经理', erpEtypeid: '00042' });
  ck(r && r.success === true, '保存成功');
  ck(a5.erpEtypeName === '王经理' && a5.erpEtypeid === '00042', '经手人已写入档案');
  ck(a5.erpBtypeid === 'BT003' && a5.erpName === '河南易光' && a5.erpCode === 'C003', 'ERP 绑定字段原样保留（没被误清）');
  const m5 = dbData.erpCustomers.find(x => x._openid === 'o_reg3');
  ck(m5 && m5.erpEtypeid === '00042' && m5.btypeid === 'BT003', '映射同步了新经手人（注册客户自己下单也生效）');

  console.log('\n【F】save 不传经手人键（老调用方，如授权编辑）→ 已有经手人原样保留');
  seed();
  const a6 = addArchive({ company: '老客户', erpEtypeid: '00042', erpEtypeName: '王经理' });
  r = await customers.main({ action: 'save', id: a6._id, company: '老客户', name: '张三', phone: '138' });
  ck(r && r.success === true && a6.erpEtypeid === '00042' && a6.erpEtypeName === '王经理', '没传经手人键 → 不动库里的值');

  console.log('\n【G】batchSave：行带经手人写入；行不带（老模板）→ 覆盖模式也绝不抹掉');
  seed();
  const a7 = addArchive({ company: '已同步客户', name: '张三', erpEtypeid: '00042', erpEtypeName: '王经理' });
  // ① 新模板：行带经手人 → 写入
  r = await customers.main({ action: 'batchSave', mode: 'overwrite', items: [
    { company: '新客户', name: '赵六', erpEtypeName: '李业务', erpEtypeid: '00043' }
  ] });
  const added = dbData.customers.find(x => x.company === '新客户');
  ck(r && r.success === true && added && added.erpEtypeName === '李业务' && added.erpEtypeid === '00043', '导入行带经手人 → 写入新档案');
  // ② 老模板：行不带经手人 + 覆盖模式 → 已同步的经手人**绝不被抹掉**
  r = await customers.main({ action: 'batchSave', mode: 'overwrite', items: [
    { company: '已同步客户', name: '张三', phone: '13900000000' }
  ] });
  ck(r && r.success === true && a7.erpEtypeid === '00042' && a7.erpEtypeName === '王经理',
    '🚨 老模板覆盖导入 → 已同步的经手人原样保留（保命断言）');
  ck(a7.phone === '13900000000', '其余字段照常更新（覆盖模式本职工作没被破坏）');
  // ③ 新模板覆盖导入但经手人列为空 → 显式清空（管理员意图明确，执行）
  r = await customers.main({ action: 'batchSave', mode: 'overwrite', items: [
    { company: '已同步客户', name: '张三', erpEtypeName: '', erpEtypeid: '' }
  ] });
  ck(r && r.success === true && a7.erpEtypeName === '', '新模板显式传空 → 按意图清空');

  console.log('\nharness：通过 ' + pass + '，失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();
