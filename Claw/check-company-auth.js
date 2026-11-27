// Claw/check-company-auth.js
// 公司多成员授权守门（v1.5.1）：用内存 DB 桩验证「同公司成员再次关联不再顶掉主账号权限」两处根因修复。
//   方案 A：customers.linkUser 仅在「档案未绑主账号 / 已绑主账号已注销」时才让新成员上位为主账号，
//           否则只把新成员并入 members，不再抢 linkedOpenid。
//   方案 B：createOrder 代客开单的 authSource 改为「同公司成员取最高权限 + 档案 perm 并集」聚合，
//           不再只看 linkedOpenid 那一位，也不因 linkedOpenid 指向未授权用户而忽略档案 perm。
// 不触碰真实云环境。
const Module = require('module');
const path = require('path');

let CURRENT_OPENID = 'seed';

function makeDb() {
  const stores = {};
  let idc = 1;
  const command = {
    or: (...a) => ({ __op: 'or', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    and: (...a) => ({ __op: 'and', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    in: (arr) => ({ __op: 'in', arr: arr }),
    neq: (v) => ({ __op: 'neq', v: v }),
    push: (v) => ({ __op: 'push', v: v }),
    addToSet: (v) => ({ __op: 'addToSet', v: v })
  };
  function matchDoc(doc, q) {
    if (!q) return true;
    if (q && typeof q === 'object' && q.__op) {
      if (q.__op === 'or') return q.args.some((s) => matchDoc(doc, s));
      if (q.__op === 'and') return q.args.every((s) => matchDoc(doc, s));
      return false;
    }
    for (const k in q) {
      const cond = q[k];
      if (cond && typeof cond === 'object' && cond.__regexp) {
        // db.RegExp 条件（下单领号用）：对字符串字段做正则匹配
        const re = new RegExp(cond.__regexp, cond.__opts || '');
        if (typeof doc[k] !== 'string' || !re.test(doc[k])) return false;
        continue;
      }
      if (cond && typeof cond === 'object' && cond.__op) {
        if (cond.__op === 'or') { if (!cond.args.some((s) => matchDoc(doc, s))) return false; }
        else if (cond.__op === 'and') { if (!cond.args.every((s) => matchDoc(doc, s))) return false; }
        else if (cond.__op === 'in') { if (cond.arr.indexOf(doc[k]) < 0) return false; }
        else if (cond.__op === 'neq') { if (doc[k] === cond.v) return false; }
        continue;
      }
      if (Array.isArray(doc[k])) { if (doc[k].indexOf(cond) < 0) return false; }
      else if (doc[k] !== cond) return false;
    }
    return true;
  }
  function applyPatch(doc, data) {
    for (const k in data) {
      const v = data[k];
      if (v && typeof v === 'object' && v.__op === 'push') { doc[k] = Array.isArray(doc[k]) ? doc[k] : []; doc[k].push(v.v); }
      else if (v && typeof v === 'object' && v.__op === 'addToSet') { doc[k] = Array.isArray(doc[k]) ? doc[k] : []; if (doc[k].indexOf(v.v) < 0) doc[k].push(v.v); }
      else doc[k] = v;
    }
  }
  function coll(name) {
    if (!stores[name]) stores[name] = [];
    const arr = stores[name];
    const chain = {
      _q: null, _skip: 0, _limit: 1000,
      where(q) { this._q = q; return this; },
      orderBy() { return this; }, skip(n) { this._skip = n; return this; },
      limit(n) { this._limit = n; return this; }, field() { return this; },
      async get() { const r = arr.filter((d) => matchDoc(d, this._q)).slice(this._skip, this._skip + this._limit); return { data: r.map((d) => JSON.parse(JSON.stringify(d))) }; },
      async count() { return { total: arr.filter((d) => matchDoc(d, this._q)).length }; },
      async add({ data }) { const doc = Object.assign({ _id: 'id' + (idc++) }, data); arr.push(doc); return { _id: doc._id }; },
      async update({ data }) { let n = 0; arr.forEach((d) => { if (matchDoc(d, this._q)) { applyPatch(d, data); n++; } }); return { stats: { updated: n } }; },
      doc(id) { return docApi(id); }
    };
    function docApi(id) {
      return {
        async get() { const d = arr.find((x) => x._id === id); return { data: d ? JSON.parse(JSON.stringify(d)) : null }; },
        async update({ data }) { const d = arr.find((x) => x._id === id); if (!d) return { stats: { updated: 0 } }; applyPatch(d, data); return { stats: { updated: 1 } }; },
        async remove() { const i = arr.findIndex((x) => x._id === id); if (i < 0) return { stats: { removed: 0 } }; arr.splice(i, 1); return { stats: { removed: 1 } }; },
        async set({ data }) { let d = arr.find((x) => x._id === id); if (!d) { d = { _id: id }; arr.push(d); } applyPatch(d, data); return { stats: { updated: 1 } }; }
      };
    }
    return chain;
  }
  return {
    collection: coll, command: command, serverDate: () => ({ __date: Date.now() }),
    createCollection: async () => {},
    RegExp: (o) => ({ __regexp: o.regexp, __opts: o.options }) // 下单领号用到
  };
}

const db = makeDb();
const cloud = {
  DYNAMIC_CURRENT_ENV: 'dynamic',
  init() {},
  database() { return db; },
  getWXContext() { return { OPENID: CURRENT_OPENID }; },
  callFunction() { return Promise.resolve({ result: {} }); }
};

const orig = Module._load;
Module._load = function (req, parent, isMain) {
  if (req === 'wx-server-sdk') return cloud;
  return orig.apply(this, arguments);
};
const customers = require(path.resolve(__dirname, '../cloudfunctions/customers/index.js'));
const createOrder = require(path.resolve(__dirname, '../cloudfunctions/createOrder/index.js'));

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}
async function call(action, data) { return customers.main(Object.assign({ action: action }, data || {})); }

(async function () {
  // ── 预置用户 ──
  // A：工程商（经销商），成本价+经销价，经销品牌 X/Y/Z
  await db.collection('users').add({ data: { _openid: 'A', role: 'dealer', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['X', 'Y', 'Z'] } } });
  // B：普通访客，无价目权限（同公司人，仅认证了手机号）
  await db.collection('users').add({ data: { _openid: 'B', role: 'visitor', pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] } } });
  // low：纯低权限用户（绝不关联进任何工程商档案，用于验证「无授权回落零售价」）
  await db.collection('users').add({ data: { _openid: 'low', role: 'visitor', pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] } } });
  // admin1：开单管理员（需有微信昵称，否则 createOrder 身份门禁拦截）
  await db.collection('users').add({ data: { _openid: 'admin1', role: 'admin', userInfo: { nickName: '管理员' } } });
  // 所有动作均为管理员操作（linkUser / unbindUser / 代客开单）
  CURRENT_OPENID = 'admin1';
  // 商品 P1（品牌 X）：零售 100 / 成本 80 / 经销 70
  await db.collection('products').add({ data: { _id: 'P1', id: 'P1', model: 'P1', brand: 'X', retailPrice: 100, wholesalePrice: 80, dealerPrice: 70 } });

  console.log('── 方案 A：linkUser 不再抢主账号 ──');
  // 档案 C1：主账号 A（工程商），members=[A]，档案 perm 设工程商
  const c1 = await db.collection('customers').add({
    data: { company: '同辉科技', name: '主', linkedOpenid: 'A', members: ['A'], ownerOpenid: 'A',
      perm: { role: 'dealer', wholesale: true, dealer: true, dealerBrands: ['X', 'Y', 'Z'] } }
  });
  // 同公司人 B 再次关联 → 旧逻辑会把 linkedOpenid 翻成 B（顶掉权限）；新逻辑应保持 A 为主账号
  const rA1 = await call('linkUser', { id: c1._id, openid: 'B' });
  check('linkUser(B) 成功', rA1.success === true, JSON.stringify(rA1));
  const c1b = (await db.collection('customers').doc(c1._id).get()).data;
  check('主账号仍是 A（linkedOpenid 未被 B 抢走）', c1b.linkedOpenid === 'A', 'linkedOpenid=' + c1b.linkedOpenid);
  check('B 进入 members', c1b.members.indexOf('B') >= 0);
  check('返回 tookPrimary=false（未抢主账号）', rA1.tookPrimary === false);
  check('ownerOpenid 仍是 A', c1b.ownerOpenid === 'A');

  // 反向：先解绑主账号，再关联 B → B 应正常上位为主账号（合法换绑路径）
  await call('unbindUser', { id: c1._id });
  const c1c = (await db.collection('customers').doc(c1._id).get()).data;
  check('unbindUser 后 linkedOpenid 清空', c1c.linkedOpenid === '');
  const rA2 = await call('linkUser', { id: c1._id, openid: 'B' });
  const c1d = (await db.collection('customers').doc(c1._id).get()).data;
  check('清空后关联 B → B 上位为主账号', c1d.linkedOpenid === 'B', 'linkedOpenid=' + c1d.linkedOpenid);
  check('返回 tookPrimary=true（合法换绑）', rA2.tookPrimary === true);

  // 首次关联：空档案关联第一个成员 → 该成员成为主账号
  const c2 = await db.collection('customers').add({ data: { company: '新公司', name: 'x', linkedOpenid: '', members: [], ownerOpenid: '' } });
  const rA3 = await call('linkUser', { id: c2._id, openid: 'A' });
  const c2b = (await db.collection('customers').doc(c2._id).get()).data;
  check('空档案首次关联 → A 成为主账号', c2b.linkedOpenid === 'A' && rA3.tookPrimary === true);

  // 已注销主账号：linkedOpenid 指向不存在用户 → 新成员接管
  const c3 = await db.collection('customers').add({ data: { company: '幽灵公司', name: 'x', linkedOpenid: 'ghost', members: ['ghost'], ownerOpenid: 'ghost' } });
  const rA4 = await call('linkUser', { id: c3._id, openid: 'A' });
  const c3b = (await db.collection('customers').doc(c3._id).get()).data;
  check('已注销主账号 → A 接管为主账号', c3b.linkedOpenid === 'A' && rA4.tookPrimary === true);

  console.log('── 方案 B：createOrder 代客单按同公司最高权限聚合 ──');
  // 档案 C4：linkedOpenid= low（低权限访客，模拟被「抢走」主账号的情形），members=[low,A]，perm 空
  // 旧逻辑只认 linkedOpenid=low → 零售价 100；新逻辑聚合 A 的经销价 → 经销价 70
  const c4 = await db.collection('customers').add({
    data: { company: '聚合科技', name: 'x', linkedOpenid: 'low', members: ['low', 'A'], ownerOpenid: 'low', perm: {} }
  });
  CURRENT_OPENID = 'admin1';
  const rB1 = await createOrder.main({ _callerOpenid: 'admin1', forCustomer: { customerId: c4._id }, items: [{ productId: 'P1', quantity: 1 }] });
  check('代客开单成功', rB1.success === true, JSON.stringify(rB1).slice(0, 200));
  const oB1 = (await db.collection('orders').where({ orderNo: rB1.orderNo }).get()).data[0];
  check('同公司取最高权限：经销价 70 生效（非 B 的零售 100）', oB1 && oB1.items[0] && oB1.items[0].unitPrice === 70, 'unitPrice=' + (oB1 && oB1.items[0] && oB1.items[0].unitPrice));
  check('ownerAuth.dealer=true（聚合到 A 的经销权限）', oB1 && oB1.ownerAuth && oB1.ownerAuth.dealer === true);
  check('ownerAuth.dealerBrands 含 X（A 的经销品牌并集）', oB1 && oB1.ownerAuth && oB1.ownerAuth.dealerBrands.indexOf('X') >= 0);

  // 档案 C5：linkedOpenid 指向已注销用户，members 空，但 perm 设工程商品牌 X
  // 旧逻辑：if(lu) 短路 → 忽略 perm → 零售价 100（即截图「授权未生效」）；新逻辑：聚合 perm → 经销价 70
  const c5 = await db.collection('customers').add({
    data: { company: '档案授权公司', name: 'x', linkedOpenid: 'ghost2', members: [], ownerOpenid: 'ghost2', perm: { role: 'dealer', wholesale: true, dealer: true, dealerBrands: ['X'] } }
  });
  const rB2 = await createOrder.main({ _callerOpenid: 'admin1', forCustomer: { customerId: c5._id }, items: [{ productId: 'P1', quantity: 1 }] });
  const oB2 = (await db.collection('orders').where({ orderNo: rB2.orderNo }).get()).data[0];
  check('档案 perm 现在生效：经销价 70（旧逻辑会忽略成 100）', oB2 && oB2.items[0] && oB2.items[0].unitPrice === 70, 'unitPrice=' + (oB2 && oB2.items[0] && oB2.items[0].unitPrice));

  // 档案 C6：完全无授权（members 指向纯低权限用户 low，perm 空）→ 必须回落零售价，绝不借用管理员价
  const c6 = await db.collection('customers').add({
    data: { company: '无授权公司', name: 'x', linkedOpenid: 'low', members: ['low'], ownerOpenid: 'low', perm: {} }
  });
  const rB3 = await createOrder.main({ _callerOpenid: 'admin1', forCustomer: { customerId: c6._id }, items: [{ productId: 'P1', quantity: 1 }] });
  const oB3 = (await db.collection('orders').where({ orderNo: rB3.orderNo }).get()).data[0];
  check('无任何授权 → 回落零售价 100（绝不借用管理员价）', oB3 && oB3.items[0] && oB3.items[0].unitPrice === 100, 'unitPrice=' + (oB3 && oB3.items[0] && oB3.items[0].unitPrice));
  check('回落时 ownerAuth.dealer=false', oB3 && oB3.ownerAuth && oB3.ownerAuth.dealer === false);

  console.log('\n结果：PASS=' + pass + '  FAIL=' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
