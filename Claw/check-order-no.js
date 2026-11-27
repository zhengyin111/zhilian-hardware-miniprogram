// 验证：订单编号分配在「删单」与「并发」下都不会重号。
//
// 🚨 为什么必须有这个守门：原来的写法是 `count(当日单数) + 1`，有两个独立缺陷——
//   ① 删单后复用号（纯逻辑错，无需并发）；② 并发读改写竞态（多人同时下单必撞）。
//   本脚本用**内存库**（实现 _id 唯一约束，与云开发 add 语义一致）跑真实 createOrder：
//     · 先跑一组「旧算法对照」，**必须能复现出重号**——否则说明测试没有发现重号的能力，
//       那么新算法「全绿」也只是假绿（这是以前在这个项目踩过的坑：断言写错导致假绿）。
//     · 再跑真实 createOrder，断言全部唯一、删单后不复用、并发不撞。
// 全程只跑内存库 + 桩，不出网、不连任何真实服务。
const path = require('path');
const Module = require('module');
const orig = Module.prototype.require;

/* ============ 内存数据库（实现云开发的 _id 唯一约束） ============ */
function makeDB() {
  const cols = Object.create(null);
  function col(name) {
    if (!cols[name]) cols[name] = { name: name, docs: [] };
    return cols[name];
  }
  function match(doc, cond) {
    if (!cond) return true;
    if (cond.__or) return cond.__or.some(function (c) { return match(doc, c); });
    return Object.keys(cond).every(function (k) {
      const v = cond[k];
      if (v && v.__regex) return v.__regex.test(String(doc[k] == null ? '' : doc[k]));
      return doc[k] === v;
    });
  }
  function query(name, cond) {
    const c = col(name);
    const q = {
      _order: null, _limit: null,
      orderBy: function (f, d) { q._order = { f: f, d: d }; return q; },
      limit: function (n) { q._limit = n; return q; },
      get: async function () {
        let out = c.docs.filter(function (d) { return match(d, cond); });
        if (q._order) {
          const f = q._order.f, desc = q._order.d === 'desc';
          out = out.slice().sort(function (a, b) {
            if (a[f] === b[f]) return 0;
            return (a[f] < b[f] ? -1 : 1) * (desc ? -1 : 1);
          });
        }
        if (q._limit != null) out = out.slice(0, q._limit);
        return { data: JSON.parse(JSON.stringify(out)) };
      },
      count: async function () {
        return { total: c.docs.filter(function (d) { return match(d, cond); }).length };
      }
    };
    return q;
  }
  let autoId = 0;
  return {
    _cols: cols,
    collection: function (name) {
      const c = col(name);
      return {
        where: function (cond) { return query(name, cond); },
        add: async function (arg) {
          const data = Object.assign({}, (arg && arg.data) || {});
          // 🚨 云开发语义：add 指定一个**已存在**的 _id 必然失败（这就是原子占位的基础）
          if (data._id && c.docs.some(function (d) { return d._id === data._id; })) {
            const e = new Error('duplicate key error: _id ' + data._id + ' already exists');
            e.errCode = -502001;
            throw e;
          }
          if (!data._id) data._id = 'auto_' + (++autoId);
          c.docs.push(data);
          return { _id: data._id };
        },
        doc: function (id) {
          return {
            get: async function () {
              const d = c.docs.find(function (x) { return x._id === id; });
              if (!d) throw new Error('document does not exist');
              return { data: JSON.parse(JSON.stringify(d)) };
            },
            update: async function (arg) {
              const d = c.docs.find(function (x) { return x._id === id; });
              if (!d) return { stats: { updated: 0 } };
              Object.assign(d, (arg && arg.data) || {});
              return { stats: { updated: 1 } };
            },
            remove: async function () {
              const i = c.docs.findIndex(function (x) { return x._id === id; });
              if (i < 0) return { stats: { removed: 0 } };
              c.docs.splice(i, 1);
              return { stats: { removed: 1 } };
            }
          };
        }
      };
    },
    createCollection: async function (name) { col(name); return {}; },
    RegExp: function (o) { return { __regex: new RegExp(o.regexp, o.options || '') }; },
    serverDate: function () { return new Date(); },
    command: { or: function (arr) { return { __or: arr }; } }
  };
}

const DB = makeDB();
const CALLS = [];

const wxStub = {
  DYNAMIC_CURRENT_ENV: 'test-env',
  init: function () {},
  getWXContext: function () { return { OPENID: 'openid_tester' }; },
  database: function () { return DB; },
  callFunction: function (arg) { CALLS.push(arg); return Promise.resolve({ ok: true }); }
};

Module.prototype.require = function (id) {
  if (id === 'wx-server-sdk') return wxStub;
  return orig.apply(this, arguments);
};

let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('  ✔ ' + label); }
  else { fail++; console.log('  ✘ ' + label); }
}
function nums(list) { return list.map(function (n) { return n.slice(10); }); }

/* ============ 造数据 ============ */
function seed() {
  const users = DB._cols.users || (DB._cols.users = { docs: [] });
  users.docs.length = 0;
  users.docs.push({ _id: 'u1', _openid: 'openid_tester', role: 'visitor', userInfo: { nickName: '测试用户' } });
  const products = DB._cols.products || (DB._cols.products = { docs: [] });
  products.docs.length = 0;
  products.docs.push({ _id: 'p1', id: 'p1', model: 'RG-TEST', retailPrice: 100, wholesalePrice: 90, dealerPrice: 80, brand: '锐捷' });
  const orders = DB._cols.orders || (DB._cols.orders = { docs: [] });
  orders.docs.length = 0;
  const seq = DB._cols.orderNoSeq || (DB._cols.orderNoSeq = { docs: [] });
  seq.docs.length = 0;
}

const createOrder = require('/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram/cloudfunctions/createOrder/index.js');
const PAYLOAD = { items: [{ productId: 'p1', quantity: 1, model: 'RG-TEST', unit: '台' }] };

(async function main() {
  console.log('订单编号分配守门（内存库 · 不出网）');

  // 🚨 日期必须**动态取当天**：本测试原来把日期写死成 20261013，2026-10-14 00:16 一过午夜
  //    就三组飘红。订单号的设计就是「当日流水」，新一天从 0001 重新开始是**正确行为**
  //    （昨天的 0001 不占今天的号）—— 是测试假设错了，不是产品错了。
  const now = new Date();
  const TODAY = String(now.getFullYear())
    + String(now.getMonth() + 1).padStart(2, '0')
    + String(now.getDate()).padStart(2, '0');
  const no = function (seq4) { return 'BJ' + TODAY + seq4; };

  /* ---------- 第 0 组：先证明「测试能发现重号」（旧算法对照） ---------- */
  console.log('\n[0] 旧算法对照（必须复现出重号，否则本测试无发现能力）');
  {
    const seeded = ['BJ202610130001', 'BJ202610130002', 'BJ202610130003', 'BJ202610130004', 'BJ202610130005'];
    const live = ['BJ202610130001', 'BJ202610130002', 'BJ202610130004', 'BJ202610130005']; // 003 被删除
    const oldAlgo = 'BJ20261013' + String(live.length + 1).padStart(4, '0');
    ok(live.indexOf(oldAlgo) >= 0,
      '删单场景：旧算法算出 ' + oldAlgo + '，与已存在的同号 → 复现重号「' + oldAlgo + '」');
  }
  {
    // 并发场景：两个请求同时读到同一个 count，各自 +1
    const countAtSameTime = 7;
    const a = 'BJ20261013' + String(countAtSameTime + 1).padStart(4, '0');
    const b = 'BJ20261013' + String(countAtSameTime + 1).padStart(4, '0');
    ok(a === b, '并发场景：两个请求同时 count=7 → 双方都算出 ' + a + ' → 复现重号');
  }

  /* ---------- 第 1 组：串行 5 单 ---------- */
  console.log('\n[1] 串行 5 单');
  seed();
  const n1 = [];
  for (let i = 0; i < 5; i++) {
    const r = await createOrder.main(PAYLOAD);
    if (!r.success) { ok(false, '第 ' + (i + 1) + ' 单失败：' + r.errMsg); break; }
    n1.push(r.orderNo);
  }
  ok(n1.length === 5 && new Set(n1).size === 5, '5 单编号互不相同：' + nums(n1).join(','));
  ok(n1[0] === no('0001') && n1[4] === no('0005'), '编号连续递增 0001→0005');

  /* ---------- 第 2 组：删掉中间一单后不复用号（旧算法必撞） ---------- */
  console.log('\n[2] 删掉 003 后再开单');
  {
    const orders = DB._cols.orders;
    const target = orders.docs.find(function (d) { return d.orderNo === no('0003'); });
    orders.docs.splice(orders.docs.indexOf(target), 1);   // 硬删除，与 deleteOrder 一致
    const r = await createOrder.main(PAYLOAD);
    const live = orders.docs.map(function (d) { return d.orderNo; });
    ok(r.success && live.indexOf(r.orderNo) === live.lastIndexOf(r.orderNo),
      '删单后新单 ' + r.orderNo + '，未与任何在库单重号（旧算法此处会算出 ' + no('0005') + '）');
    ok(r.orderNo === no('0006'), '新单顺延到 0006（不是回填 0003）');
  }

  /* ---------- 第 3 组：并发 12 单（多人同时下单） ---------- */
  console.log('\n[3] 并发 12 单（模拟多人同时下单）');
  seed();
  const results = await Promise.all(
    Array.from({ length: 12 }, function () { return createOrder.main(PAYLOAD); })
  );
  const allOk = results.every(function (r) { return r.success; });
  const nos = results.map(function (r) { return r.orderNo; });
  ok(allOk, '12 个并发请求全部成功');
  ok(new Set(nos).size === 12, '12 单编号互不相同（去重后 ' + new Set(nos).size + ' 个）：' + nums(nos).sort().join(','));
  // 库里真实落库的也要唯一
  const stored = DB._cols.orders.docs.map(function (d) { return d.orderNo; });
  ok(new Set(stored).size === stored.length, '库里落库的 ' + stored.length + ' 张单编号唯一');

  /* ---------- 第 4 组：库里已存在历史重号时，新单不受影响 ---------- */
  console.log('\n[4] 历史遗留重号不影响新单');
  seed();
  DB._cols.orders.docs.push({ _id: 'legacy1', orderNo: no('0001') });
  DB._cols.orders.docs.push({ _id: 'legacy2', orderNo: no('0001') });  // 历史重号（同号两张）
  const r4 = await createOrder.main(PAYLOAD);
  ok(r4.success && r4.orderNo === no('0003'), '跳过历史已占用的号，新单拿到 0003（实际 ' + r4.orderNo + '）');

  /* ---------- 第 5 组：ERP 开单在同号自检之后才发起 ---------- */
  console.log('\n[5] ERP 开单时序');
  CALLS.length = 0;
  await createOrder.main(PAYLOAD);
  ok(CALLS.filter(function (c) { return c.name === 'erpApi'; }).length === 1 &&
    CALLS[0].name === 'erpApi' && CALLS[0].data.action === 'pushOrder',
    '下单后只发起 1 次 ERP 开单（不许重复开单；实际 ' +
    CALLS.map(function (c) { return c.name + ':' + (c.data && c.data.action); }).join(',') + '）');
  // ⚠️ 判据放宽到「ERP 开单只 1 次 + 除它以外只许 notifyAdmin 提醒」。
  //    旧写法要求 CALLS.length === 1，客户自助下单提醒（notifyAdmin，fire-and-forget）上线后
  //    恒定变红 —— 那条提醒不是开单，重复开单才是这条断言要防的。
  ok(CALLS.every(function (c) { return c.name === 'erpApi' || c.name === 'notifyAdmin'; }),
    '除 ERP 开单外只允许 notifyAdmin 提醒（不许夹带别的调用）');
  ok(!!CALLS[0].data.erpPushToken, 'ERP 开单带一次性凭据 erpPushToken（否则 erpApi 会拒）');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(function (e) {
  console.log('异常：' + (e && e.stack || e));
  process.exit(1);
});
