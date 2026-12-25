// check-gift-order.js —— v1.5.51「买赠活动 · 赠品行」守门。
//
// 业务：卖货有「买 10 送 1」类活动——正常行按价，赠品行 0 元；赠品可跨商品（A 送 B）。
// ERP 同一订单允许同商品多行不同价，0 元明细按 qty/price=0 正常推送。
//
// 🚨 资损红线（本守门钉死的行为）：
//   A. createOrder（mock SDK 真跑 main）：
//      1. 管理员：正常行按价 + 赠品行 0 元落库，total 只算正价行
//      2. 非管理员带 gift 行 → 拒绝（绝不静默剥掉——剥掉后客户以为送了货）
//      3. 整单全是赠品 → 拒绝（买赠必须有正价行，否则是绕过 0 元闸门）
//      4. 赠品行商品查不到 → 明确报错（绝不静默丢行）
//      5. 非管理员正常单回归：仍按可见档最低价
//   B. quotation repriceItems（真跑 save action）：
//      6. 管理员保存带赠品行：单价恒 0、不按零售价重算、不进缺价提示
//      7. 非管理员带赠品行保存 → 拒绝
//      8. 赠品行商品已删：保留 0 价 + gift 标记
const Module = require('module');
const path = require('path');
const crypto = require('crypto');

// ── 可控云端场景 ──
let S = {
  openid: '',
  users: [],
  products: [],
  orders: [],
  quotations: [],
  seq: [],
  failAddSeq: false
};
let addedOrders = [];
let cloudCalls = [];

const _ = {
  or: (arr) => ({ $or: arr }),
  in: (arr) => ({ $in: arr }),
  gt: (v) => ({ $gt: v }),
  remove: () => ({ $remove: 1 })
};
function matchCond(cond, val) {
  if (cond && typeof cond === 'object') {
    if (Array.isArray(cond.$in)) return cond.$in.indexOf(val) >= 0;
    if (cond.$gt !== undefined) return val > cond.$gt;
  }
  return val === cond;
}
function matchWhere(where, doc) {
  if (where && where.$or) return where.$or.some((c) => Object.keys(c).every((k) => matchCond(c[k], doc[k])));
  return Object.keys(where || {}).every((k) => matchCond(where[k], doc[k]));
}

function collection(name) {
  const self = {
    _name: name, _where: null, _skip: 0, _limit: 0, _order: null,
    where(w) { self._where = w; return self; },
    orderBy(f, o) { self._order = { f, o }; return self; },
    skip(n) { self._skip = n; return self; },
    limit(n) { self._limit = n; return self; },
    field() { return self; },
    count() {
      let n = 0;
      if (name === 'orders') n = S.orders.filter((d) => matchWhere(self._where, d)).length;
      return Promise.resolve({ total: n });
    },
    get() {
      let list = [];
      if (name === 'users') list = S.users.filter((u) => matchWhere(self._where, u));
      else if (name === 'products') list = S.products.filter((d) => matchWhere(self._where, d));
      else if (name === 'orders') list = S.orders.filter((d) => matchWhere(self._where, d));
      if (self._order) {
        const f = self._order.f;
        list = list.slice().sort((a, b) => (a[f] > b[f] ? 1 : -1));
        if (self._order.o === 'desc') list.reverse();
      }
      const h = self._limit || list.length;
      return Promise.resolve({ data: list.slice(0, h).map((d) => Object.assign({}, d)) });
    },
    add(o) {
      if (name === 'orders') {
        const doc = Object.assign({ _id: 'ord_' + (addedOrders.length + 1) }, o.data);
        S.orders.push(doc);
        addedOrders.push(doc);
        return Promise.resolve({ _id: doc._id });
      }
      if (name === 'quotations') {
        const doc = Object.assign({ _id: 'q_' + (S.quotations.length + 1) }, o.data);
        S.quotations.push(doc);
        return Promise.resolve({ _id: doc._id });
      }
      if (name === 'orderNoSeq') {
        if (S.failAddSeq) return Promise.reject(new Error('dup'));
        S.seq.push(o.data);
        return Promise.resolve({ _id: o.data._id });
      }
      return Promise.resolve({ _id: 'x' });
    },
    doc(id) {
      return {
        get() {
          if (name === 'config') {
            if (id === 'adminWhitelist') {
              const hit = S.users.length && S.users.find((u) => u._openid === S.openid && u.role === 'admin');
              return Promise.resolve({ data: hit ? { openids: [S.openid] } : { openids: [] } });
            }
            return Promise.resolve({ data: {} });
          }
          const d = (name === 'orders' ? S.orders : []).find((x) => x._id === id);
          return d ? Promise.resolve({ data: Object.assign({}, d) }) : Promise.reject(new Error('document not exists'));
        },
        update(o) {
          const pool = name === 'orders' ? S.orders : [];
          const d = pool.find((x) => x._id === id);
          if (d) { Object.assign(d, o.data); return Promise.resolve({ stats: { updated: 1 } }); }
          return Promise.resolve({ stats: { updated: 0 } });
        }
      };
    }
  };
  return self;
}

const db = {
  command: _,
  collection,
  serverDate: () => ({ $date: 'server' }),
  RegExp: (o) => ({ $regex: o.regexp }),
  createCollection: () => Promise.resolve()
};
const cloud = {
  init() {}, database() { return db; },
  getWXContext() { return { OPENID: S.openid }; },
  DYNAMIC_CURRENT_ENV: 'env-x',
  callFunction(opts) { cloudCalls.push(opts); return Promise.resolve({ result: { success: true } }); }
};

const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'wx-server-sdk') return cloud;
  return origLoad.apply(this, arguments);
};

const createOrder = require(path.join(__dirname, '..', 'cloudfunctions', 'createOrder', 'index.js'));
const quotation = require(path.join(__dirname, '..', 'cloudfunctions', 'quotation', 'index.js'));

let pass = 0, fail = 0;
function ok(label, cond, extra) {
  if (cond) { pass++; console.log('  ✔ ' + label); }
  else { fail++; console.log('  ✖ ' + label + (extra ? ('  → ' + extra) : '')); }
}
function reset(over) {
  S = Object.assign({ openid: '', users: [], products: [], orders: [], quotations: [], seq: [], failAddSeq: false }, over || {});
  addedOrders = [];
  cloudCalls = [];
}
// v1.6.11：只有超管（isSuper）才享受 admin 的全品牌直通与赠品/代客/改价；测试的「管理员」造数补 isSuper
const ADMIN = [{ _id: 'u1', _openid: 'admin', role: 'admin', isSuper: true, userInfo: { nickName: '老板' } }];
const VISITOR = [{ _id: 'u2', _openid: 'c1', role: 'visitor', userInfo: { nickName: '客户' } }];
// 商品库：A=交换机（正价），B=跳线（赠品目标，A 送 B）
const PA = { id: 'pA', model: 'RG-S2910', brand: '锐捷', retailPrice: 100, wholesalePrice: 80, dealerPrice: 70 };
const PB = { id: 'pB', model: 'RG-PC-1M', brand: '锐捷', retailPrice: 20 };

function payload(items, over) {
  return Object.assign({ items: items, shipTo: null, remark: '' }, over || {});
}

(async () => {
  console.log('A. createOrder · 赠品行（mock SDK 真跑 main）');

  console.log('  A1 管理员：正常行按价 + 赠品行 0 元（买 10 送 1 / A 送 B）');
  reset({ openid: 'admin', users: ADMIN, products: [PA, PB] });
  const r1 = await createOrder.main(payload([
    { productId: 'pA', model: 'RG-S2910', quantity: 10, gift: false },
    { productId: 'pB', model: 'RG-PC-1M', quantity: 1, gift: true }
  ]));
  ok('下单成功', r1.success === true, JSON.stringify(r1));
  const ord1 = addedOrders[0] || {};
  const giftRow = (ord1.items || []).find(function (i) { return i.gift; });
  const normalRow = (ord1.items || []).find(function (i) { return !i.gift; });
  ok('赠品行单价 0 且带 gift 标记', !!giftRow && giftRow.unitPrice === 0, JSON.stringify(giftRow));
  ok('赠品行是跨商品的 B（A 送 B 成立）', !!giftRow && giftRow.productId === 'pB');
  ok('正常行按可见档最低价（管理员=经销价 70）', !!normalRow && normalRow.unitPrice === 70, JSON.stringify(normalRow && normalRow.unitPrice));
  ok('total 只算正价行（10×70=700）', ord1.total === 700, 'total=' + ord1.total);
  ok('ERP 开单已异步发起（凭据随单）', cloudCalls.some((c) => c.name === 'erpApi' && c.data.action === 'pushOrder') && !!ord1.erpPushToken);

  console.log('  A2 非管理员带 gift 行 → 拒绝，绝不静默剥掉');
  reset({ openid: 'c1', users: VISITOR, products: [PA, PB] });
  const r2 = await createOrder.main(payload([
    { productId: 'pA', model: 'RG-S2910', quantity: 10 },
    { productId: 'pB', model: 'RG-PC-1M', quantity: 1, gift: true }
  ]));
  ok('下单被拒', r2.success === false && /赠品行仅管理员/.test(r2.errMsg || ''), JSON.stringify(r2));
  ok('没有订单落库', addedOrders.length === 0);

  console.log('  A3 整单全是赠品 → 拒绝');
  reset({ openid: 'admin', users: ADMIN, products: [PB] });
  const r3 = await createOrder.main(payload([
    { productId: 'pB', model: 'RG-PC-1M', quantity: 1, gift: true }
  ]));
  ok('被拒且提示必须含正价行', r3.success === false && /全部是赠品/.test(r3.errMsg || ''), JSON.stringify(r3));

  console.log('  A4 赠品行商品查不到 → 明确报错（不静默丢行）');
  reset({ openid: 'admin', users: ADMIN, products: [PA] });
  const r4 = await createOrder.main(payload([
    { productId: 'pA', model: 'RG-S2910', quantity: 10 },
    { productId: 'pGHOST', model: 'GHOST-1', quantity: 1, gift: true }
  ]));
  ok('被拒且点名赠品型号', r4.success === false && /GHOST-1/.test(r4.errMsg || '') && /赠品/.test(r4.errMsg || ''), JSON.stringify(r4));

  console.log('  A5 非管理员正常单回归：仍按可见档最低价（访客=零售 100）');
  reset({ openid: 'c1', users: VISITOR, products: [PA] });
  const r5 = await createOrder.main(payload([{ productId: 'pA', model: 'RG-S2910', quantity: 2 }]));
  ok('下单成功', r5.success === true, JSON.stringify(r5));
  ok('单价=零售价 100', addedOrders[0].items[0].unitPrice === 100, 'unit=' + addedOrders[0].items[0].unitPrice);

  console.log('B. quotation · 赠品行（真跑 save action）');

  console.log('  B1 管理员保存带赠品行的报价单：单价恒 0、不按零售价重算、不进缺价提示');
  reset({ openid: 'admin', users: ADMIN, products: [PA, PB] });
  const q1 = await quotation.main({ action: 'save', note: '测试单', items: [
    { productId: 'pA', model: 'RG-S2910', quantity: 10, unitPrice: 100 },
    { productId: 'pB', model: 'RG-PC-1M', quantity: 1, unitPrice: 0, gift: true }
  ]});
  ok('保存成功', q1.success === true, JSON.stringify(q1));
  // save 返回体不带 items，回读落库的报价单（服务端重算后的最终形态）
  const saved = (S.quotations[0] && S.quotations[0].items) || [];
  const qGift = saved.find(function (i) { return i.gift; });
  const qNormal = saved.find(function (i) { return !i.gift; });
  ok('赠品行单价 0（没被零售价 20 覆盖）', !!qGift && qGift.unitPrice === 0, JSON.stringify(qGift));
  ok('赠品行不进缺价提示（0 是刻意的）', !(q1.warn || '').includes('RG-PC-1M'), 'warn=' + (q1.warn || ''));
  ok('正常行按零售价重算（100）', !!qNormal && qNormal.unitPrice === 100);
  ok('total = 1000（赠品不计价）', q1.total === 1000, 'total=' + q1.total);

  console.log('  B2 非管理员带赠品行保存 → 拒绝');
  reset({ openid: 'c1', users: VISITOR, products: [PA, PB] });
  const q2 = await quotation.main({ action: 'save', note: '客户单', items: [
    { productId: 'pA', model: 'RG-S2910', quantity: 10, unitPrice: 100 },
    { productId: 'pB', model: 'RG-PC-1M', quantity: 1, unitPrice: 0, gift: true }
  ]});
  ok('保存被拒', q2.success === false && /赠品行仅管理员/.test(q2.errMsg || ''), JSON.stringify(q2));

  console.log('  B3 赠品行商品已删：保留 0 价 + gift 标记（照常保存，不阻断）');
  reset({ openid: 'admin', users: ADMIN, products: [PA] });
  const q3 = await quotation.main({ action: 'save', note: '含已删赠品', items: [
    { productId: 'pA', model: 'RG-S2910', quantity: 10, unitPrice: 100 },
    { productId: 'pGHOST', model: 'GHOST-1', quantity: 1, unitPrice: 0, gift: true }
  ]});
  ok('保存成功', q3.success === true, JSON.stringify(q3));
  const g3 = ((S.quotations[0] && S.quotations[0].items) || []).find(function (i) { return i.gift; });
  ok('赠品行保留：0 价 + gift + priceMissing', !!g3 && g3.unitPrice === 0 && g3.priceMissing === true, JSON.stringify(g3));

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('harness 异常：', e); process.exit(1); });
