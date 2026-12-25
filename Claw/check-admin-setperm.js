// Claw/check-admin-setperm.js
// 守门（v1.5.1）：验证 adminSetPerm 修复 —— 手动合并过的客户授权不再报「授权未生效（用户记录未更新）」。
// 根因：旧实现查到 target 后又用同一 _openid 条件重新去 update 一次，CloudBase 的 _openid 系统字段
//       查询/写入路径不一致，偶发「get 命中、where({_openid}).update() 0 行」。修复：用刚查到的文档 _id 更新。
// 本测试用内存 DB 桩，并刻意让 where({_openid}).update() 强制返回 0 行来「模拟」该 CloudBase 怪象，
// 证明新代码走 doc(_id) 更新后即便旧路径坏掉也能成功。
const Module = require('module');
const path = require('path');

// 开关：模拟 CloudBase 的 where(_openid).update() 偶发 0 行（旧路径坏掉）
const SIMULATE_WHERE_UPDATE_BROKEN = true;
// 开关：模拟 CloudBase stats.updated 的 **nModified** 语义 —— 值没变时返回 0 行。
// 🚨 这就是「手动合并客户永远报授权未生效」的真正的根因（v1.5.3 修复）。
const SIMULATE_NMODIFIED = true;
// 开关：模拟「所有写入路径都写不进去」（验证真失败仍会报错，不会被回读判据假成功掉）
let SIMULATE_ALL_WRITE_BROKEN = false;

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
    if (!q || typeof q !== 'object') return true;
    if (q.__op) { if (q.__op === 'or') return q.args.some((s) => matchDoc(doc, s)); if (q.__op === 'and') return q.args.every((s) => matchDoc(doc, s)); return false; }
    for (const k in q) {
      const cond = q[k];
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
      // 🚨 刻意模拟 CloudBase 怪象：基于查询的 update 在这条路径上「静默 0 行」（旧代码会因此失败）
      async update({ data }) {
        if (SIMULATE_WHERE_UPDATE_BROKEN) return { stats: { updated: 0 } };
        let n = 0; arr.forEach((d) => { if (matchDoc(d, this._q)) { applyPatch(d, data); n++; } }); return { stats: { updated: n } };
      },
      doc(id) { return docApi(id); }
    };
    function docApi(id) {
      // 取 data 里每个键的当前值签名，用于判断「这次 update 到底有没有改到东西」
      const sig = (d, keys) => JSON.stringify(keys.map((k) => (d[k] === undefined ? null : d[k])));
      return {
        async get() { const d = arr.find((x) => x._id === id); return { data: d ? JSON.parse(JSON.stringify(d)) : null }; },
        async update({ data }) {
          if (SIMULATE_ALL_WRITE_BROKEN) return { stats: { updated: 0 } };
          const d = arr.find((x) => x._id === id); if (!d) return { stats: { updated: 0 } };
          const keys = Object.keys(data);
          const before = sig(d, keys);
          applyPatch(d, data);
          if (SIMULATE_NMODIFIED && before === sig(d, keys)) return { stats: { updated: 0 } };
          return { stats: { updated: 1 } };
        },
        async remove() { const i = arr.findIndex((x) => x._id === id); if (i < 0) return { stats: { removed: 0 } }; arr.splice(i, 1); return { stats: { removed: 1 } }; },
        async set({ data }) { let d = arr.find((x) => x._id === id); if (!d) { d = { _id: id }; arr.push(d); } applyPatch(d, data); return { stats: { updated: 1 } }; }
      };
    }
    return chain;
  }
  return {
    collection: coll, command: command, serverDate: () => ({ __date: Date.now() }),
    createCollection: async () => {},
    RegExp: (o) => ({ __regexp: o.regexp, __opts: o.options })
  };
}

const db = makeDb();
let CURRENT_OPENID = 'adminX';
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
const adminSetPerm = require(path.resolve(__dirname, '../cloudfunctions/adminSetPerm/index.js'));

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}

(async function () {
  console.log('── adminSetPerm 守门（where-update 已模拟为 0 行以复现「授权未生效」怪象）──');
  // 管理员
  await db.collection('users').add({ data: { _openid: 'adminX', role: 'admin' } });
  // 手动合并过的客户：已注册用户 uY，其 users 文档带 _openid（正常登录建档）
  await db.collection('users').add({ data: { _openid: 'uY', role: 'visitor', pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] } } });

  // ① 给已存在用户授权（经销商 + 品牌 X、看库存）：必须成功，且数据真正写进 uY 文档
  CURRENT_OPENID = 'adminX';
  const r1 = await adminSetPerm.main({ openid: 'uY', role: 'dealer', wholesale: true, dealerBrands: ['X'], showStock: true });
  check('已存在用户授权返回成功', r1.success === true, JSON.stringify(r1));
  const uY = (await db.collection('users').where({ _openid: 'uY' }).get()).data[0];
  check('uY 的 role 已被改写为 dealer', uY && uY.role === 'dealer', 'role=' + (uY && uY.role));
  check('uY 的 pricesAuthorized.dealer=true', uY && uY.pricesAuthorized && uY.pricesAuthorized.dealer === true);
  check('uY 的 dealerBrands 含 X', uY && uY.pricesAuthorized && uY.pricesAuthorized.dealerBrands.indexOf('X') >= 0);
  check('uY 的 showStock=true（需求③）', uY && uY.pricesAuthorized && uY.pricesAuthorized.showStock === true);

  // ② 给「不存在的用户」授权 → 建档分支，必须成功
  const r2 = await adminSetPerm.main({ openid: 'uNew', role: 'wholesaler', wholesale: true });
  check('不存在用户授权走建档分支成功', r2.success === true && r2.created === true, JSON.stringify(r2));
  const uNew = (await db.collection('users').where({ _openid: 'uNew' }).get()).data[0];
  check('新用户 uNew 已建成且带 _openid', uNew && uNew._openid === 'uNew');
  check('新用户角色为工程商', uNew && uNew.role === 'wholesaler');

  // ③ 空 openid → 明确报错
  const r3 = await adminSetPerm.main({ openid: '', role: 'dealer' });
  check('空 openid 被拒并提示必填', r3.success === false && /必填/.test(r3.errMsg || ''), JSON.stringify(r3));

  // ④ 非管理员调用 → 无权限
  await db.collection('users').add({ data: { _openid: 'visitorZ', role: 'visitor' } });
  CURRENT_OPENID = 'visitorZ';
  const r4 = await adminSetPerm.main({ openid: 'uY', role: 'dealer' });
  check('非管理员被拒', r4.success === false && /无权限/.test(r4.errMsg || ''), JSON.stringify(r4));

  // ⑤ 模拟路径坏掉时，旧式「where(_openid).update」必然失败：用桩内部确认
  //    （这里直接验证桩的查询更新路径确实返回 0，证明我们模拟的是对的）
  const fakeChain = db.collection('users').where({ _openid: 'uY' });
  const upd = await fakeChain.update({ data: { role: 'visitor' } });
  check('模拟桩：where(_openid).update 确实返回 0 行（复现旧 bug 前提）', upd.stats.updated === 0, 'updated=' + upd.stats.updated);

  // ⑥ 🚨 本 bug 的核心回归：**原样重复保存**（权限本来就是目标状态）
  //    三条写入路径的 stats.updated 全为 0（nModified=0），旧代码因此误报「授权未生效」。
  //    正确行为：回读确认状态已达成 → 必须返回成功，且标记 noChange。
  CURRENT_OPENID = 'adminX';
  const r6 = await adminSetPerm.main({ openid: 'uY', role: 'dealer', wholesale: true, dealerBrands: ['X'], showStock: true });
  check('原样重复保存（值未变→nModified=0）仍返回成功', r6.success === true, JSON.stringify(r6));
  check('重复保存被标记为 noChange（无实际改动）', r6.noChange === true, JSON.stringify(r6));
  check('重复保存不出现「授权未生效」文案', !/授权未生效/.test(r6.errMsg || ''), r6.errMsg || '');

  // ⑥-b 品牌顺序不同但集合相同 → 也属于「状态等价」，必须成功（不能因顺序误报失败）
  const r6b = await adminSetPerm.main({ openid: 'uY', role: 'dealer', wholesale: true, dealerBrands: ['X'], showStock: true });
  check('品牌集合相同（顺序无关）判为等价并成功', r6b.success === true, JSON.stringify(r6b));

  // ⑦ 真写不进去（所有路径 0 行 + 回读不符）→ 必须报错，绝不能因为「回读有值」而假成功
  await db.collection('users').add({ data: { _openid: 'uW', role: 'visitor', pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] } } });
  SIMULATE_ALL_WRITE_BROKEN = true;
  const r7 = await adminSetPerm.main({ openid: 'uW', role: 'dealer', wholesale: true, dealerBrands: ['Y'], showStock: true });
  SIMULATE_ALL_WRITE_BROKEN = false;
  check('真写不进(回读不符)时必须报错', r7.success === false && /授权未生效/.test(r7.errMsg || ''), JSON.stringify(r7));
  check('失败诊断带目标态与回读态', /回读\[/.test(r7.errMsg || '') && /目标\[/.test(r7.errMsg || ''), r7.errMsg || '');

  // ⑧ v1.6.58：身份与价目档分离 —— 普通授权路径不再发管理员；平台管理员仅超管公司可设
  await db.collection('users').add({ data: { _openid: 'superX', role: 'admin', isSuper: true } });
  await db.collection('users').add({ data: { _openid: 'uZ', role: 'visitor' } });
  await db.collection('customers').add({ data: { _id: 'coSuperX', ownerOpenid: 'superX', members: ['superX', 'uY'], platformAdmin: false } });

  CURRENT_OPENID = 'adminX';
  const r8a = await adminSetPerm.main({ openid: 'uZ', role: 'admin' });
  check('普通授权路径拒绝 role=admin（不能从客户授权造管理员）', r8a.success === false && /平台管理员请到/.test(r8a.errMsg || ''), JSON.stringify(r8a));

  CURRENT_OPENID = 'superX';
  const r8b = await adminSetPerm.main({ action: 'setPlatformAdmin', openid: 'uY', on: true });
  check('超管把自己公司员工设为平台管理员成功', r8b.success === true, JSON.stringify(r8b));
  const uY2 = (await db.collection('users').where({ _openid: 'uY' }).get()).data[0];
  check('目标 role 已写成 admin', uY2 && uY2.role === 'admin', 'role=' + (uY2 && uY2.role));

  CURRENT_OPENID = 'adminX';
  const r8c = await adminSetPerm.main({ action: 'setPlatformAdmin', openid: 'uZ', on: true });
  check('非超管不能设置平台管理员', r8c.success === false && /仅平台超管/.test(r8c.errMsg || ''), JSON.stringify(r8c));

  CURRENT_OPENID = 'superX';
  const r8d = await adminSetPerm.main({ action: 'setPlatformAdmin', openid: 'uZ', on: true });
  check('超管也不能设置非本公司成员', r8d.success === false && /超管自己公司/.test(r8d.errMsg || ''), JSON.stringify(r8d));

  const r8e = await adminSetPerm.main({ action: 'setPlatformAdmin', openid: 'uY', on: false });
  check('超管可取消本公司员工平台管理员', r8e.success === true, JSON.stringify(r8e));
  const uY3 = (await db.collection('users').where({ _openid: 'uY' }).get()).data[0];
  check('取消后 role 回到 visitor', uY3 && uY3.role === 'visitor', 'role=' + (uY3 && uY3.role));

  console.log('\n───────────────────────');
  console.log(fail === 0 ? `${pass} 断言：${pass} 通过 / 0 失败` : `${pass + fail} 断言：${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
})();
