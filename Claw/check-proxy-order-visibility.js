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
//   T8~T13 客户解析守门（2026-10-14 河南易光事故：显示链路三分支缺陷）
//   T14 顾客端客户名口径（2026-10-14 v1.3.22 老板定）：顾客端只显示「本人注册身份」，
//       绝不抓取管理侧匹配的档案名/ERP名；ERP 客户名与经手人仅管理员可见；管理端口径不变。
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
    const val = getPath(row, k);
    // 云数据库数组字段（admins/members）按「包含」匹配，mock 必须同步这个语义
    if (Array.isArray(val)) return val.some(function (x) { return String(x) === String(v); });
    return String(val) === String(v);
  });
}

const ADMIN = 'openid-admin';
const CUST = 'openid-cust';
const OTHER = 'openid-other';

const store = {
  // 客户档案：c1 关联 CUST（注册客户）；c2 关联别人
  // ⚠️ v1.3.22：CUST 的**注册公司名**（河南易光）与关联**档案名**（易光网络）故意做成不一样 ——
  //    复刻真实事故（河南易光合并进易光网络档案）。顾客端必须显示本人注册名，不是档案/ERP名。
  customers: [
    { _id: 'c1', company: '易光网络', name: '张三', linkedOpenid: CUST, erpBtypeid: 'BT001', erpName: '易光网络' },
    { _id: 'c2', company: '别的公司', name: '李四', linkedOpenid: OTHER }
  ],
  users: [
    { _openid: ADMIN, role: 'admin', isSuper: true },   // v1.6.11：管理口径只给超管（测试的「管理员」补 isSuper）
    { _openid: CUST, company: '河南易光', realName: '张三' },
    { _openid: OTHER, company: '别的公司', realName: '李四' }
  ],
  erpCustomers: [],
  config: [],
  orders: [
    // ① 代客单（新）：快照带 linkedOpenid。erpEtypeid/erpName 故意带上 ——
    //    v1.3.22 要验证「快照里的 ERP 名/经手人不透给顾客端」，没带字段断言就是哑的。
    { _id: 'o1', orderNo: 'BJ001', _openid: ADMIN, status: 'pending', total: 100,
      forCustomer: { customerId: 'c1', company: '易光网络', name: '张三', linkedOpenid: CUST, erpBtypeid: 'BT001', erpName: '易光网络', erpEtypeid: 'ET009', erpEtypeName: '王秋改' } },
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

// v1.3.22 顾客端口径的两条兜底路径：
//   ① 本人注册了但什么都没填 → 回落到订单自身数据（档案名），不能留空「未获取客户名」
//   ② 本人只填了微信昵称 → 显示昵称（identityOf 最后一档）
store.customers.push({ _id: 'cNp', company: '没填资料的公司', name: '赵六', linkedOpenid: 'openid-noprofile', erpName: '没填资料ERP名' });
store.users.push({ _openid: 'openid-noprofile' });
store.orders.push({ _id: 'o7', orderNo: 'BJ007', _openid: 'openid-noprofile', status: 'pending', total: 700 });
store.users.push({ _openid: 'openid-nick', userInfo: { nickName: '微信昵称用户' } });
store.orders.push({ _id: 'o8', orderNo: 'BJ008', _openid: 'openid-nick', status: 'pending', total: 800 });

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

  // T8 顾客看自己的普通单：显示**本人注册身份**，不是档案名/ERP名（v1.3.22 老板定口径）
  currentOpenid = CUST;
  const r8 = await getOrdersFn.main({ status: '' });
  const o4c = (r8.list || []).filter(function (x) { return x._id === 'o4'; })[0];
  ok(!!o4c && o4c.customerText === '河南易光 · 张三', 'T8 顾客看自己的普通单显示本人注册名（非档案名「易光网络 · 张三」）');
  ok(!!o4c && o4c.customerErp === '', 'T8 顾客端列表绝不出现 ERP 客户名（customerErp 置空）');
  ok(!!o4c && o4c.customerLinked === true, 'T8 顾客视角 customerLinked 命中档案为 true（绿色）');

  // T9 管理员：第 100 条之后的档案也要能解析（分页扫全，修 limit(100) 盲区）
  currentOpenid = ADMIN;
  const r9 = await getOrdersFn.main({ status: '' });
  const o4a = (r9.list || []).filter(function (x) { return x._id === 'o4'; })[0];
  const o5a = (r9.list || []).filter(function (x) { return x._id === 'o5'; })[0];
  ok(!!o4a && o4a.customerText === '易光网络 · 张三' && o4a.customerErp === '易光网络', 'T9a 管理员：普通单解析到下单人关联档案（前 100 条内）');
  ok(!!o5a && o5a.customerText === '易光网络 · 王五' && o5a.customerErp === '易光网络ERP名', 'T9b 管理员：第 100 条之后的档案也能解析（分页扫全）');

  // T10 顾客看自己的普通单详情：显示本人注册身份 + ERP 名/经手人置空
  currentOpenid = CUST;
  const d10 = await getOrderFn.main({ orderId: 'o4' });
  ok(d10.success === true && d10.order && d10.order.customerText === '河南易光 · 张三', 'T10 顾客看自己的普通单详情显示本人注册名');
  ok(d10.success === true && d10.order && d10.order.customerErp === '', 'T10 顾客端详情 ERP 客户名置空');
  ok(d10.success === true && d10.order && d10.order.customerEtypeid === '' && d10.order.customerEtypeName === '', 'T10 顾客端详情经手人（业绩归属）置空');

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

  // ── T14 顾客端客户名口径（2026-10-14 v1.3.22 老板定）──
  // 老板原话：「用户端的订单客户名应该显示他自己注册的微信名或填写的公司名，
  // 不应该抓取我这边匹配的ERP名」。测试数据里 CUST 注册「河南易光」、
  // 关联档案与 ERP 名都是「易光网络」—— 两处必须能分辨：
  // 顾客端处处「河南易光」，管理端处处「易光网络」。

  // T14a 顾客看代客单（列表）：本人注册名优先于快照档案名，ERP 名置空
  const o1c = (r8.list || []).filter(function (x) { return x._id === 'o1'; })[0];
  const o2c = (r8.list || []).filter(function (x) { return x._id === 'o2'; })[0];
  ok(!!o1c && o1c.customerText === '河南易光 · 张三', 'T14a 顾客端代客单列表显示本人注册名（非快照「易光网络 · 张三」）');
  ok(!!o1c && o1c.customerErp === '', 'T14a 顾客端代客单列表 ERP 名置空');
  ok(!!o2c && o2c.customerText === '河南易光 · 张三' && o2c.customerErp === '', 'T14a 老代客单（无 linkedOpenid）同样口径');

  // T14b 顾客看代客单（详情）：本人注册名 + ERP 名/经手人置空
  currentOpenid = CUST;
  const d14 = await getOrderFn.main({ orderId: 'o1' });
  ok(d14.success === true && d14.order && d14.order.customerText === '河南易光 · 张三', 'T14b 顾客端代客单详情显示本人注册名');
  ok(d14.success === true && d14.order && d14.order.customerErp === '', 'T14b 顾客端代客单详情 ERP 名置空（快照 erpName 不透出）');
  ok(d14.success === true && d14.order && d14.order.customerEtypeid === '' && d14.order.customerEtypeName === '', 'T14b 顾客端代客单详情经手人置空（快照 erpEtypeid 不透出）');

  // T14c 兜底路径：本人没填资料 → 回落档案名；只填了微信昵称 → 显示昵称。都不留空
  currentOpenid = 'openid-noprofile';
  const r14c = await getOrdersFn.main({ status: '' });
  const o7c = (r14c.list || []).filter(function (x) { return x._id === 'o7'; })[0];
  ok(!!o7c && o7c.customerText === '没填资料的公司 · 赵六', 'T14c 本人没填资料：回落到档案名（不留空）');
  ok(!!o7c && o7c.customerErp === '', 'T14c 本人没填资料：ERP 名同样置空');
  const d14c = await getOrderFn.main({ orderId: 'o7' });
  ok(d14c.success === true && d14c.order && d14c.order.customerText === '没填资料的公司 · 赵六', 'T14c 详情同口径：没填资料回落档案名');
  currentOpenid = 'openid-nick';
  const r14n = await getOrdersFn.main({ status: '' });
  const o8c = (r14n.list || []).filter(function (x) { return x._id === 'o8'; })[0];
  ok(!!o8c && o8c.customerText === '微信昵称用户', 'T14c 只填了微信昵称：显示昵称');
  ok(!!o8c && o8c.customerErp === '', 'T14c 只填了微信昵称：ERP 名同样置空');

  // T14d 管理端口径不变（防「一刀切」改坏管理端）：档案名 + ERP 名照旧
  const o1a = (r9.list || []).filter(function (x) { return x._id === 'o1'; })[0];
  ok(!!o1a && o1a.customerText === '易光网络 · 张三' && o1a.customerErp === '易光网络', 'T14d 管理端代客单仍显示档案名 + ERP 名（口径不变）');
  ok(!!o4a && o4a.customerText === '易光网络 · 张三' && o4a.customerErp === '易光网络', 'T14d 管理端普通单仍显示档案名 + ERP 名（口径不变）');

  // T14e~T14h 源码断言：口径写进代码，防回归
  const goNorm = go.replace(/\s+/g, ' ');
  const gdNorm = gd.replace(/\s+/g, ' ');
  ok(/customerErp: adminView \?/.test(goNorm), 'T14e getOrders customerErp 仅管理视角（adminView 三元把守；adminView=身份&&入口，v1.5.56 视角分流）');
  ok(/ownerText \|\| fcText \|\| archiveText/.test(goNorm), 'T14e getOrders 顾客端客户名=本人身份优先（ownerText || fcText || archiveText）');
  ok((gdNorm.match(/customerErp: ''/g) || []).length >= 2, 'T14f getOrder 非管理员两个分支都把 ERP 名置空');
  ok((gdNorm.match(/customerEtypeid: '', customerEtypeName: ''/g) || []).length >= 2, 'T14f getOrder 非管理员两个分支经手人都置空');
  // 前端：ERP 名相关字段仅管理员；顾客端 custMain 不碰 ERP 名（云端之外的第二道闸）
  const lj = fs.readFileSync(path.join(projectRoot, 'miniprogram/pages/order/list.js'), 'utf8').replace(/\s+/g, ' ');
  ok(/customerErp: admin \? \(o\.customerErp/.test(lj), 'T14g list.js customerErp 仅管理员（本地回落也按角色分流）');
  ok(/custMapped: admin && !!o\.customerErp/.test(lj), 'T14g list.js custMapped 仅管理员');
  ok(/decorateOrders\(orders, adminView\)/.test(lj), 'T14g list.js 首屏 decorateOrders 传 adminView（=服务端身份）');
  ok(/decorateOrders\(res\.list \|\| \[\], this\.data\.admin\)/.test(lj), 'T14g list.js 翻页 decorateOrders 传 data.admin（与首屏同口径）');
  // v1.5.57 修正：数据口径一律随身份，不再按入口收窄（scope=mine 已废弃）
  ok(/const adminView = isAdmin;/.test(lj), 'T14g list.js 数据口径随身份（入口不再收窄列表数据）');
  ok(/custMain: admin \? \(o\.customerErp \|\| o\.customerText/.test(lj) && /: \(o\.customerText \|\| \(o\.forCustomer/.test(lj), 'T14g list.js custMain 分角色：管理端 ERP 优先、顾客端只显示客户名');
  const dj = fs.readFileSync(path.join(projectRoot, 'miniprogram/pages/order/detail.js'), 'utf8').replace(/\s+/g, ' ');
  // v1.5.57 修正 v1.5.56 的过度收窄：**数据口径一律随身份**（管理员在「我的订单」也能看到
  // 客户的单和 ERP 客户名），唯一随入口走的是**库存显示**（showStock = 管理员 && 订单管理入口）。
  ok(/customerErp: isAdmin \? \(order\.customerErp/.test(dj), 'T14h detail.js customerErp 随身份（isAdmin 三元把守）');
  ok(/const showStock = isAdmin && this\._adminEntry === true/.test(dj), 'T14i detail.js 库存显示=身份&&入口（「我的订单」不显示库存）');
  ok(/if \(this\.data\.admin\) \{\s*this\.loadErpFlag\(\);\s*if \(this\.data\.showStock\) this\.loadStock\(\);/.test(dj), 'T14i detail.js 库存查询挂在 showStock 下（ERP 直连标志仍随身份）');
  // v1.5.58 修复（11-06 事故）：list.js goDetail 跳详情必须用**入口标志** _adminEntry 拼 &admin=1，
  // 绝不能用 data.admin（v1.5.57 起那是身份口径、管理员恒 true）——否则「我的订单」进详情
  // 被当成订单管理入口，库存列全部回显。入口跟入口走，身份跟身份走，两者绝不混用。
  ok(/\(this\._adminEntry \? '&admin=1' : ''\)/.test(lj), 'T14i list.js goDetail 传入口标志 _adminEntry（不得用身份 data.admin 拼 admin=1）');
  ok(!/\(this\.data\.admin \? '&admin=1'/.test(lj), 'T14i list.js goDetail 不得再用 data.admin 拼入口参数（11-06 库存回显事故）');

  // ── T15 v1.6.60：全站订单可见范围矩阵（平台管理员 = 个人身份 users.role==='admin'）──
  // 超管在成员管理逐个授予 / 取消平台管理员；取消后必须立刻失去全站订单视角（回到本公司口径），
  // 公司级 platformAdmin / 超管公司员工天然共享的旧口径已下线。
  const SUPER = 'openid-super';
  const SUPER_STAFF = 'openid-super-staff';
  const PLAT_STAFF = 'openid-plat-staff';
  const NORMAL = 'openid-normal';
  const NORMAL_STAFF = 'openid-normal-staff';
  store.users.push({ _openid: SUPER, role: 'admin', isSuper: true });
  store.users.push({ _openid: SUPER_STAFF, company: '超管公司' });
  store.users.push({ _openid: PLAT_STAFF, company: '授权公司' });
  store.users.push({ _openid: NORMAL, company: '普通公司' });
  store.users.push({ _openid: NORMAL_STAFF, company: '普通公司' });
  store.customers.push({ _id: 'co-super', company: '超管公司', ownerOpenid: SUPER, members: [SUPER, SUPER_STAFF], platformAdmin: false });
  store.customers.push({ _id: 'co-plat', company: '授权公司', ownerOpenid: 'openid-plat-owner', members: ['openid-plat-owner', PLAT_STAFF], platformAdmin: true });
  store.customers.push({ _id: 'co-normal', company: '普通公司', ownerOpenid: NORMAL, members: [NORMAL, NORMAL_STAFF], platformAdmin: false });
  store.orders.push({ _id: 'o-super', orderNo: 'SUPER01', _openid: SUPER, status: 'pending', total: 900 });

  // T15a 超管本人：全站视角
  currentOpenid = SUPER;
  const r15super = await getOrdersFn.main({ status: '' });
  ok(r15super.isAdmin === true, 'T15a 超管本人在订单管理中拿到全站视角');

  // T15b 超管公司普通员工：不再天然共享全站视角（v1.6.60 个人身份口径）
  currentOpenid = SUPER_STAFF;
  const r15b = await getOrdersFn.main({ status: '' });
  ok(r15b.isAdmin === false, 'T15b 超管公司普通员工不是全站管理员（不再靠公司身份共享）');
  ok(!(r15b.list || []).some(function (o) { return o._id === 'o4'; }), 'T15b 超管公司普通员工看不到别人的单');

  // T15c 被授予平台管理员个人身份的员工：全站视角
  store.users.find(function (u) { return u._openid === PLAT_STAFF; }).role = 'admin';
  currentOpenid = PLAT_STAFF;
  const r15c = await getOrdersFn.main({ status: '' });
  ok(r15c.isAdmin === true, 'T15c 个人身份为平台管理员的员工拿到全站视角');
  ok((r15c.list || []).some(function (o) { return o._id === 'o4'; }), 'T15c 平台管理员能看到别人的单');
  const d15c = await getOrderFn.main({ orderId: 'o4' });
  ok(d15c.success === true && !!d15c.order, 'T15c 平台管理员可打开别人订单详情');

  // T15d 取消平台管理员（role 回到 visitor）后：立刻失去全站视角（即使公司仍标着 platformAdmin）
  store.users.find(function (u) { return u._openid === PLAT_STAFF; }).role = 'visitor';
  const r15d = await getOrdersFn.main({ status: '' });
  ok(r15d.isAdmin === false, 'T15d 取消平台管理员后立刻失去全站视角（公司级 platformAdmin 不再兜底）');
  ok(!(r15d.list || []).some(function (o) { return o._id === 'o4'; }), 'T15d 取消后看不到别人的单');
  const d15d = await getOrderFn.main({ orderId: 'o4' });
  ok(d15d.success === false, 'T15d 取消后打不开别人的订单详情');

  // T15e 普通公司创建者 / 普通员工：仍不是全站管理员（v1.6.56 越权不回潮）
  currentOpenid = NORMAL;
  const r15e = await getOrdersFn.main({ status: '' });
  ok(r15e.isAdmin === false, 'T15e 普通公司创建者仍不是全站管理员（v1.6.56 越权不回潮）');
  ok(!(r15e.list || []).some(function (o) { return o._id === 'o4'; }), 'T15e 普通公司创建者看不到别人的单');
  const d15e = await getOrderFn.main({ orderId: 'o4' });
  ok(d15e.success === false, 'T15e 普通公司创建者打不开别人的订单详情');

  currentOpenid = NORMAL_STAFF;
  const r15f = await getOrdersFn.main({ status: '' });
  ok(r15f.isAdmin === false, 'T15f 普通公司员工仍不是全站管理员');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
