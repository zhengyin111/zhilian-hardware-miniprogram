// 代客单可见性守门：锁定「管理员代客户开的单，客户本人能看到」不变量。
//
// 背景（根因）：代客单的 `orders._openid` 记的是**开单管理员**（createOrder 第 192 行），
//   而 getOrders/getOrder 原先只按 `_openid = 我` 过滤/鉴权 → 客户列表里看不到自己的单、
//   详情一点就「无权查看」。修复后按 forCustomer 认领：
//     ① forCustomer.linkedOpenid = 我（新单随快照写入）
//     ② forCustomer.customerId → 客户档案 linkedOpenid = 我（老单兜底）
//
//   T1 getOrders（客户身份）能列出代客单（linkedOpenid 命中）
//   T2 getOrders（客户身份）能列出代客单（仅 customerId 命中，模拟老单）
//   T3 getOrders 不把别人家的代客单串给客户
//   T4 getOrder（客户身份）可打开代客单
//   T5 getOrder（无关用户）仍被拒（红线不放松）
//   T6 createOrder 快照写入 forCustomer.linkedOpenid（新单走 ①，不依赖反查）
//   T7 云函数查询确实用了 forCustomer 两条线索（防回归：被改回只按 _openid）
//
// 运行：node Claw/check-proxy-order-visibility.js
const Module = require('module');
const fs = require('fs');
const path = require('path');

const projectRoot = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const CF = path.join(projectRoot, 'cloudfunctions');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } }

/* ---- 极简查询引擎：支持 _.or / _.and / _.in / 点路径 / 等值 ---- */
function getPath(row, key) {
  return String(key).split('.').reduce(function (o, k) { return (o == null ? undefined : o[k]); }, row);
}
function matchCond(row, cond) {
  if (!cond || typeof cond !== 'object') return true;
  if (cond.__op === 'or') return cond.list.some(function (c) { return matchCond(row, c); });
  if (cond.__op === 'and') return cond.list.every(function (c) { return matchCond(row, c); });
  return Object.keys(cond).every(function (k) {
    const v = cond[k];
    if (v && v.__op === 'in') {
      const val = getPath(row, k);
      return v.list.some(function (x) { return String(x) === String(val); });
    }
    return String(getPath(row, k)) === String(v);
  });
}

const ADMIN = 'openid-admin';
const CUST = 'openid-cust';
const OTHER = 'openid-other';

const store = {
  // 客户档案：c1 关联 CUST（注册客户）；c2 关联别人
  customers: [
    { _id: 'c1', company: '易光网络', name: '张三', linkedOpenid: CUST, erpBtypeid: 'BT001', erpName: '易光网络' },
    { _id: 'c2', company: '别的公司', name: '李四', linkedOpenid: OTHER }
  ],
  users: [
    { _openid: ADMIN, role: 'admin' },
    { _openid: CUST, company: '易光网络', realName: '张三' },
    { _openid: OTHER, company: '别的公司', realName: '李四' }
  ],
  erpCustomers: [],
  config: [],
  orders: [
    // ① 代客单（新）：快照带 linkedOpenid
    { _id: 'o1', orderNo: 'BJ001', _openid: ADMIN, status: 'pending', total: 100,
      forCustomer: { customerId: 'c1', company: '易光网络', name: '张三', linkedOpenid: CUST, erpBtypeid: 'BT001', erpName: '易光网络' } },
    // ② 代客单（老）：快照没有 linkedOpenid，只能靠 customerId 反查档案
    { _id: 'o2', orderNo: 'BJ002', _openid: ADMIN, status: 'pending', total: 200,
      forCustomer: { customerId: 'c1', company: '易光网络', name: '张三', erpBtypeid: 'BT001' } },
    // ③ 别人家的代客单（不能被 CUST 看到）
    { _id: 'o3', orderNo: 'BJ003', _openid: ADMIN, status: 'pending', total: 300,
      forCustomer: { customerId: 'c2', company: '别的公司', name: '李四', linkedOpenid: OTHER } },
    // ④ 客户自己下的普通单
    { _id: 'o4', orderNo: 'BJ004', _openid: CUST, status: 'pending', total: 400 }
  ]
};

// ── 复现「档案超过 100 条」盲区（2026-10-14 河南易光/易光网络事故）──
// 背景：注册用户已合并进手动档案，推送链路定向查 linkedOpenid 找到了绑定（单开成功），
//   但显示链路 customers.limit(100) 扫不到第 100 条之后的档案 → 订单卡显示成
//   「下单人微信名 + 未绑ERP · 不能开单」，顾客端更是「未获取客户名」。
// 120 条填充档案把 cLate 挤到第 100 条之后；openid-late 只关联 cLate 这一份档案。
for (let i = 0; i < 120; i++) {
  store.customers.push({ _id: 'filler' + i, company: '填充公司' + i, name: '张某' + i });
}
store.customers.push({ _id: 'cLate', company: '易光网络', name: '王五', linkedOpenid: 'openid-late', erpBtypeid: 'BT999', erpName: '易光网络ERP名' });
store.users.push({ _openid: 'openid-late', company: '晚来公司', realName: '王五' });
store.orders.push({ _id: 'o5', orderNo: 'BJ005', _openid: 'openid-late', status: 'pending', total: 500 });
// 只编了 ERP 编号、没写 ERP 名的档案：erpBoundOf 口径算「已绑定」，
// 显示必须用档案名顶上去，不能误判成「未绑ERP · 不能开单」。
store.customers.push({ _id: 'cBt', company: '只编了号', name: '客户甲', linkedOpenid: 'openid-bt', erpBtypeid: 'BT777' });
store.users.push({ _openid: 'openid-bt', company: '只编了号', realName: '客户甲' });
store.orders.push({ _id: 'o6', orderNo: 'BJ006', _openid: 'openid-bt', status: 'pending', total: 600 });

let currentOpenid = CUST;
// 查询链：每个派生节点都持有自己的行集，链式方法一律返回「保留行集」的新节点
function makeCol(name) {
  const all = function () { return store[name] || (store[name] = []); };
  function q(rows) {
    return {
      __rows: rows,
      where: function (cond) { return q(rows.filter(function (r) { return matchCond(r, cond); })); },
      orderBy: function () { return this; },
      field: function () { return this; },
      skip: function (n) { return q(rows.slice(n)); },
      limit: function (n) { return q(rows.slice(0, n)); },
      get: async function () { return { data: rows.slice() }; },
      count: async function () { return { total: rows.length }; },
      doc: function (id) {
        return {
          get: async function () {
            const hit = all().filter(function (r) { return String(r._id) === String(id); })[0];
            if (!hit) throw new Error('document not exists');
            return { data: hit };
          },
          update: async function () { return { stats: { updated: 1 } }; }
        };
      }
    };
  }
  return q(all());
}
const fakeCloud = {
  DYNAMIC_CURRENT_ENV: 'test', init: function () {},
  database: function () {
    return {
      collection: makeCol,
      command: {
        or: function (l) { return { __op: 'or', list: l }; },
        and: function (l) { return { __op: 'and', list: l }; },
        in: function (l) { return { __op: 'in', list: l }; }
      },
      serverDate: function () { return { $date: Date.now() }; }
    };
  },
  getWXContext: function () { return { OPENID: currentOpenid }; }
};
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'wx-server-sdk') return fakeCloud;
  return origRequire.apply(this, arguments);
};
const getOrdersFn = require(path.join(CF, 'getOrders/index.js'));
const getOrderFn = require(path.join(CF, 'getOrder/index.js'));

(async function () {
  console.log('代客单可见性守门');

  // T1 客户身份：能看到自己的代客单（① 快照 linkedOpenid 命中）
  currentOpenid = CUST;
  const r1 = await getOrdersFn.main({ status: '' });
  const ids1 = (r1.list || []).map(function (o) { return o._id; }).sort();
  ok(r1.success === true && r1.isAdmin === false, 'T1 客户查询成功且非管理员');
  ok((r1.list || []).length === 3, 'T1 看到 3 张单（自己开的 + 两张代自己开的）');
  ok(ids1.join(',') === 'o1,o2,o4', 'T1 含代客单 o1/o2 与自己的单 o4，不含别人家的 o3');

  // T3 归属不串
  ok(ids1.indexOf('o3') < 0, 'T3 别人家的代客单不会串给客户');

  // T4 getOrder 客户可打开代客单
  currentOpenid = CUST;
  const d1 = await getOrderFn.main({ orderId: 'o1' });
  ok(d1.success === true && d1.order && d1.order._id === 'o1', 'T4 客户可打开代客单详情（快照 linkedOpenid 命中）');
  const d2 = await getOrderFn.main({ orderId: 'o2' });
  ok(d2.success === true, 'T4 客户可打开老代客单详情（customerId 反查档案命中）');

  // T5 无关用户仍被拒
  currentOpenid = 'openid-stranger';
  const d3 = await getOrderFn.main({ orderId: 'o1' });
  ok(d3.success === false && d3.errMsg === '无权查看', 'T5 无关用户看代客单仍被拒（红线不放松）');
  const r5 = await getOrdersFn.main({ status: '' });
  ok((r5.list || []).length === 0, 'T5 无关用户列表为空');

  // T6 createOrder 快照写入 linkedOpenid
  const co = fs.readFileSync(path.join(CF, 'createOrder/index.js'), 'utf8');
  ok(/linkedOpenid:\s*cust\.linkedOpenid/.test(co), 'T6 createOrder 把客户 linkedOpenid 快照进 forCustomer');

  // T7 查询确实使用代客单两条线索
  const go = fs.readFileSync(path.join(CF, 'getOrders/index.js'), 'utf8');
  const gd = fs.readFileSync(path.join(CF, 'getOrder/index.js'), 'utf8');
  ok(/'forCustomer\.linkedOpenid':\s*OPENID/.test(go), 'T7 getOrders 按 forCustomer.linkedOpenid 认领');
  ok(/'forCustomer\.customerId':\s*db\.command\.in\(myCids\)/.test(go), 'T7 getOrders 按客户档案 customerId 兜底认领');
  ok(/fc\.linkedOpenid\s*&&\s*fc\.linkedOpenid\s*===\s*OPENID/.test(gd), 'T7 getOrder 按 forCustomer.linkedOpenid 鉴权');

  // ── T8~T12 客户解析守门（2026-10-14 河南易光/易光网络事故）──
  // 根因是**显示链路**三个缺陷（推送链路一直是好的，所以单能开成功）：
  //   ① getOrders 的客户解析整个包在 if (isAdmin) 里 → 顾客看自己的普通单永远没有客户名；
  //   ② getOrders/getOrder 用 customers.limit(100) 一把梭 → 第 100 条之后的档案静默消失；
  //   ③ customerErp 只认 erpName，与 erpBoundOf（编号/名称/代码任一）口径不一致。

  // T8 顾客看自己的普通单：有客户名（档案名），不再「未获取客户名」
  currentOpenid = CUST;
  const r8 = await getOrdersFn.main({ status: '' });
  const o4c = (r8.list || []).filter(function (x) { return x._id === 'o4'; })[0];
  ok(!!o4c && o4c.customerText === '易光网络 · 张三', 'T8 顾客看自己的普通单有客户名（档案名，修「未获取客户名」）');
  ok(!!o4c && o4c.customerLinked === true, 'T8 顾客视角 customerLinked 命中档案为 true（绿色）');

  // T9 管理员：第 100 条之后的档案也要能解析（分页扫全，修 limit(100) 盲区）
  currentOpenid = ADMIN;
  const r9 = await getOrdersFn.main({ status: '' });
  const o4a = (r9.list || []).filter(function (x) { return x._id === 'o4'; })[0];
  const o5a = (r9.list || []).filter(function (x) { return x._id === 'o5'; })[0];
  ok(!!o4a && o4a.customerText === '易光网络 · 张三' && o4a.customerErp === '易光网络', 'T9a 管理员：普通单解析到下单人关联档案（前 100 条内）');
  ok(!!o5a && o5a.customerText === '易光网络 · 王五' && o5a.customerErp === '易光网络ERP名', 'T9b 管理员：第 100 条之后的档案也能解析（分页扫全）');

  // T10 顾客看自己的普通单详情：有客户名
  currentOpenid = CUST;
  const d10 = await getOrderFn.main({ orderId: 'o4' });
  ok(d10.success === true && d10.order && d10.order.customerText === '易光网络 · 张三', 'T10 顾客看自己的普通单详情有客户名');

  // T11 管理员详情：第 100 条后的档案定向查询命中
  currentOpenid = ADMIN;
  const d11 = await getOrderFn.main({ orderId: 'o5' });
  ok(d11.success === true && d11.order && d11.order.customerText === '易光网络 · 王五' && d11.order.customerErp === '易光网络ERP名', 'T11 管理员详情：第 100 条后的档案定向查询命中');

  // T13 erpBtypeid 口径（erpBoundOf：编号/名称/代码任一有值即算已绑定）：
  // 只编了编号没写 ERP 名的档案，customerErp 用档案名顶上去，不能误判成「未绑ERP」
  const o6a = (r9.list || []).filter(function (x) { return x._id === 'o6'; })[0];
  ok(!!o6a && o6a.customerErp === '只编了号 · 客户甲', 'T13a 列表：只有 erpBtypeid 的档案也算已绑定（档案名顶上去）');
  const d13 = await getOrderFn.main({ orderId: 'o6' });
  ok(d13.success === true && d13.order && d13.order.customerErp === '只编了号 · 客户甲' && d13.order.customerLinked === true, 'T13b 详情：只有 erpBtypeid 的档案也算已绑定');

  // T12 源码断言：盲区不回归
  ok(!/collection\('customers'\)\s*\.\s*limit\(100\)/.test(go), 'T12 getOrders 不再裸扫 customers.limit(100)');
  ok(/orderBy\('_id',\s*'asc'\)/.test(go) && /skip\(/.test(go), 'T12 getOrders 分页扫全（orderBy + skip）');
  ok(/myIdentity/.test(go) && /myArchive/.test(go), 'T12 getOrders 非管理员解析本人（myIdentity/myArchive）');
  ok(!/collection\('customers'\)\s*\.\s*limit\(100\)/.test(gd), 'T12 getOrder 不再裸扫 customers.limit(100)');
  ok(/where\(\{\s*linkedOpenid:\s*order\._openid\s*\}\)/.test(gd), 'T12 getOrder 普通单按 linkedOpenid 定向查档案');
  ok(/viewerOpenid/.test(gd), 'T12 getOrder 非管理员分支解析本人身份');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
