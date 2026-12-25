// check-company-perm-sync.js —— 公司内权限统一守门（2026-11-26）
//
// 需求原话：「公司认证后，拉入的员工权限跟公司管理员不一致」。
// 旧实现根因：
//   ① 成员授权只读「客户档案预设的 perm」，没预设就默认给工程商（成本价）——
//      公司管理员是经销商（成本+按品牌经销价）时，员工少一档；
//   ② 该函数第一句「已授权就 return」——员工自己认证过工程商，加入公司后永远停在工程商。
//
// 现口径（老板 11-26 拍板）：成员权限**完全对齐公司管理员（主账号）**，含降级；
//   成员被移出 / 自行退出 → 收回为访客价。
//
// 钉死的行为：
//   T1 新员工加入 → 立刻拿到主账号的档位与品牌（旧逻辑：只给成本价）
//   T2 员工原本是工程商 → 加入后升到经销商档（旧逻辑：已授权直接跳过）
//   T3 员工原本比管理员高 → 收敛到管理员档（含降级）
//   T4 成员本人是 admin → 永不降级
//   T5 主账号是 admin → 不抄它（否则等于全员全品牌经销价）
//   T6 主账号未授权（纯访客）→ 不授予也不剥夺
//   T7 主账号 dealer=true 但品牌为空 → 只能给工程商（否则 login 会补成全品牌）
//   T8 成员只有业务字段 openid（无 _openid）→ 同样对齐（双主键并集）
//   T9 被移出 → 收回访客价（含库存开关）
//   T10 自行退出 → 收回；主账号退出（转让）→ 不动其个人权限
//   T11 主账号事后改权限 → 打开公司页时全员自动对齐（历史数据自愈）
//   T12 已一致时不重复写（幂等，只留 1 次 permSyncAt 戳）
//
// ⚠️ 每个场景用**独立账号**：findMyCompany 按「一人仅一家公司」取首条，
//    同一 owner 名下建两家公司会让审批打到错的公司（测试自身会误判）。
//
// 跑法：node Claw/check-company-perm-sync.js
const Module = require('module');
const path = require('path');

let CURRENT_OPENID = 'seed';
const STATS = { updates: 0 };

function makeDb() {
  const stores = {};
  let idc = 1;
  const command = {
    or: (...a) => ({ __op: 'or', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    and: (...a) => ({ __op: 'and', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    in: (arr) => ({ __op: 'in', arr: arr }),
    neq: (v) => ({ __op: 'neq', v: v })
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
  function coll(name) {
    if (!stores[name]) stores[name] = [];
    const arr = stores[name];
    const chain = {
      _q: null, _skip: 0, _limit: 1000,
      where(q) { this._q = q; return this; },
      orderBy() { return this; }, skip(n) { this._skip = n; return this; },
      limit(n) { this._limit = n; return this; }, field() { return this; },
      async get() {
        const r = arr.filter((d) => matchDoc(d, this._q)).slice(this._skip, this._skip + this._limit);
        return { data: r.map((d) => JSON.parse(JSON.stringify(d))) };
      },
      async count() { return { total: arr.filter((d) => matchDoc(d, this._q)).length }; },
      async add({ data }) { const doc = Object.assign({ _id: 'id' + (idc++) }, data); arr.push(doc); return { _id: doc._id }; },
      async update({ data }) {
        let n = 0;
        arr.forEach((d) => { if (matchDoc(d, this._q)) { Object.assign(d, data); n++; } });
        STATS.updates += n;
        return { stats: { updated: n } };
      },
      doc(id) { return docApi(id); }
    };
    function docApi(id) {
      return {
        async get() { const d = arr.find((x) => x._id === id); return { data: d ? JSON.parse(JSON.stringify(d)) : null }; },
        async update({ data }) {
          const d = arr.find((x) => x._id === id);
          if (!d) return { stats: { updated: 0 } };
          Object.assign(d, data); STATS.updates++;
          return { stats: { updated: 1 } };
        },
        async remove() { const i = arr.findIndex((x) => x._id === id); if (i < 0) return { stats: { removed: 0 } }; arr.splice(i, 1); return { stats: { removed: 1 } }; },
        async set({ data }) { let d = arr.find((x) => x._id === id); if (!d) { d = { _id: id }; arr.push(d); } Object.assign(d, data); return { stats: { updated: 1 } }; }
      };
    }
    return chain;
  }
  return { collection: coll, command: command, serverDate: () => Date.now(), createCollection: async () => {} };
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
Module._load = function (req) {
  if (req === 'wx-server-sdk') return cloud;
  return orig.apply(this, arguments);
};
const customers = require(path.resolve(__dirname, '../cloudfunctions/customers/index.js'));

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  ' + extra : '')); }
}
async function call(action, data) { return customers.main(Object.assign({ action: action }, data || {})); }
async function addUser(u) { await db.collection('users').add({ data: u }); }
async function userDoc(openid) {
  const r = await db.collection('users').where({ _openid: openid }).get();
  return (r.data || [])[0] || null;
}
async function makeCompany(owner) {
  const r = await db.collection('customers').add({
    data: { company: 'Co-' + owner, name: 'x', ownerOpenid: owner, linkedOpenid: owner, members: [owner] }
  });
  return (await db.collection('customers').doc(r._id).get()).data;
}
// 走真实审批链路：管理员批准某人加入
async function join(comp, owner, openid) {
  CURRENT_OPENID = owner;
  const inv = await db.collection('companyInvites').add({
    data: { companyId: comp._id, companyName: comp.company, toOpenid: openid, type: 'code', status: 'pending' } // v1.5.165：批准只适用于邀请码加入申请
  });
  return call('approveJoin', { id: inv._id });
}
const PA = (wholesale, dealer, brands, showStock) => ({
  wholesale: !!wholesale, dealer: !!dealer, dealerBrands: brands || [], showStock: !!showStock
});
const V = PA(false, false, []);

(async function () {
  // ── 账号池（每个场景独立 owner / 成员）──
  await addUser({ _openid: 'ownA', role: 'dealer', pricesAuthorized: PA(true, true, ['X', 'Y', 'Z'], true) });
  await addUser({ _openid: 'e1', role: 'visitor', pricesAuthorized: V });
  await addUser({ _openid: 'ownB', role: 'dealer', pricesAuthorized: PA(true, true, ['X', 'Y', 'Z']) });
  await addUser({ _openid: 'e2', role: 'wholesaler', pricesAuthorized: PA(true, false, []) });
  await addUser({ _openid: 'wh2', role: 'wholesaler', pricesAuthorized: PA(true, false, []) });
  await addUser({ _openid: 'e4', role: 'dealer', pricesAuthorized: PA(true, true, ['X', 'Y', 'Z', 'W']) });
  await addUser({ _openid: 'wh3', role: 'wholesaler', pricesAuthorized: PA(true, false, []) });
  await addUser({ _openid: 'e3', role: 'admin', pricesAuthorized: PA(true, true, ['X']) });
  await addUser({ _openid: 'adm', role: 'admin', isSuper: true, pricesAuthorized: PA(true, true, ['X', 'Y']) });   // v1.6.11：主账号是超管才不抄
  await addUser({ _openid: 'e5', role: 'visitor', pricesAuthorized: V });
  await addUser({ _openid: 'vo', role: 'visitor', pricesAuthorized: V });
  await addUser({ _openid: 'e6', role: 'visitor', pricesAuthorized: V });
  await addUser({ _openid: 'odd', role: 'dealer', pricesAuthorized: PA(true, true, []) });
  await addUser({ _openid: 'e7', role: 'visitor', pricesAuthorized: V });
  await addUser({ _openid: 'ownC', role: 'dealer', pricesAuthorized: PA(true, true, ['X']) });
  await addUser({ openid: 'e5b', role: 'visitor', pricesAuthorized: V });   // 只有业务字段 openid
  await addUser({ _openid: 'ownD', role: 'dealer', pricesAuthorized: PA(true, true, ['X']) });
  await addUser({ _openid: 'm1', role: 'visitor', pricesAuthorized: V });
  await addUser({ _openid: 'ownE', role: 'dealer', pricesAuthorized: PA(true, true, ['X']) });
  await addUser({ _openid: 'm2', role: 'visitor', pricesAuthorized: V });
  await addUser({ _openid: 'ownF', role: 'dealer', pricesAuthorized: PA(true, true, ['X', 'Y']) });
  await addUser({ _openid: 'm4', role: 'visitor', pricesAuthorized: V });
  await addUser({ _openid: 'm5', role: 'visitor', pricesAuthorized: V });

  console.log('\nT1 新员工加入 = 管理员档（旧逻辑只给成本价）');
  {
    const comp = await makeCompany('ownA');
    const r = await join(comp, 'ownA', 'e1');
    ok(r.success === true, '批准加入成功', JSON.stringify(r));
    const u = await userDoc('e1');
    ok(u.role === 'dealer', '角色升到经销商（实为 ' + u.role + '）');
    ok(!!u.pricesAuthorized.wholesale && u.pricesAuthorized.dealer === true, '成本价 + 经销商价都开');
    ok((u.pricesAuthorized.dealerBrands || []).join(',') === 'X,Y,Z', '品牌与管理员一致（X,Y,Z）');
    ok(u.pricesAuthorized.showStock === true, '库存查看跟随管理员');
    ok(u.permSyncedFrom === 'company', '留下同步来源标记（排障用）');
  }

  console.log('\nT2 员工原本是工程商 → 升到经销商档（旧逻辑已授权就跳过）');
  {
    const comp = await makeCompany('ownB');
    const r = await join(comp, 'ownB', 'e2');
    ok(r.success === true, '批准加入成功');
    const u = await userDoc('e2');
    ok(u.role === 'dealer', '从 wholesaler 升到 dealer（实为 ' + u.role + '）');
    ok(u.pricesAuthorized.dealer === true, '经销商价已开');
  }

  console.log('\nT3 员工原本比管理员高 → 收敛到管理员档（含降级）');
  {
    const comp = await makeCompany('wh2');
    await join(comp, 'wh2', 'e4');
    const u = await userDoc('e4');
    ok(u.role === 'wholesaler', '从 dealer 降为 wholesaler（实为 ' + u.role + '）');
    ok(u.pricesAuthorized.dealer === false, '经销商价关闭');
    ok((u.pricesAuthorized.dealerBrands || []).length === 0, '品牌清空');
  }

  // v1.6.11 口径：平台管理员档（admin）不再等于超管 —— 成员是 admin 也照样归公司管（价目对齐），
  // admin 只保留 role（后台身份）；超管（isSuper）才永不降级。
  console.log('\nT4 成员是平台管理员档（非超管）→ 照样对齐公司档（价目可能被降级，role 保持 admin）');
  {
    const comp = await makeCompany('wh3');
    await join(comp, 'wh3', 'e3');
    const u = await userDoc('e3');
    ok(u.role === 'admin', 'role 仍是 admin（后台身份未被改）');
    ok(u.pricesAuthorized.dealer === false && u.pricesAuthorized.wholesale === true, '价目对齐为工程商档（成本价开、经销价关）');
  }

  console.log('\nT5 超管主账号（isSuper）→ 不抄（否则全员全品牌经销价）；其成员仍按其他口径');
  {
    const comp = await makeCompany('adm');
    await join(comp, 'adm', 'e5');
    const u = await userDoc('e5');
    ok(u.role === 'visitor' && !u.pricesAuthorized.wholesale, '成员保持访客，没被抄成全品牌经销价');
    ok(!u.permSyncedFrom, '没写入同步标记');
  }

  console.log('\nT6 主账号未授权（纯访客）→ 不授予也不剥夺');
  {
    const comp = await makeCompany('vo');
    await join(comp, 'vo', 'e6');
    const u = await userDoc('e6');
    ok(u.role === 'visitor' && !u.pricesAuthorized.wholesale, '仍是访客（没白送成本价）');
    ok(!u.permSyncedFrom, '没写入同步标记');
  }

  console.log('\nT7 管理员 dealer=true 但品牌为空 → 只能给工程商');
  {
    const comp = await makeCompany('odd');
    await join(comp, 'odd', 'e7');
    const u = await userDoc('e7');
    ok(u.role === 'wholesaler', '降为工程商（实为 ' + u.role + '）');
    ok(u.pricesAuthorized.dealer === false, '没写成 dealer（否则 login 会补成全品牌）');
  }

  console.log('\nT8 成员只有业务字段 openid（无 _openid）→ 同样对齐');
  {
    const comp = await makeCompany('ownC');
    await join(comp, 'ownC', 'e5b');
    const r = await db.collection('users').where({ openid: 'e5b' }).get();
    const u = (r.data || [])[0];
    ok(u && u.role === 'dealer', '老档案（openid 主键）也被对齐（实为 ' + (u && u.role) + '）');
    ok(u && u.pricesAuthorized.dealer === true, '经销商价已开');
  }

  console.log('\nT9 被移出公司 → 收回访客价（含库存）');
  {
    CURRENT_OPENID = 'ownA';
    const r = await call('removeMember', { openid: 'e1' });
    ok(r.success === true, '移除成功', JSON.stringify(r));
    const u = await userDoc('e1');
    ok(u.role === 'visitor', '角色回到访客');
    ok(!u.pricesAuthorized.wholesale && !u.pricesAuthorized.dealer, '成本/经销价关闭');
    ok(u.pricesAuthorized.showStock === false, '库存查看关闭');
    ok(u.permSyncedFrom === 'company-left', '标记为「因离开公司而收回」');
  }

  console.log('\nT10 自行退出 → 收回；主账号退出（转让）→ 不动其权限');
  {
    const comp = await makeCompany('ownD');
    const rj = await join(comp, 'ownD', 'm1');
    ok(rj.success === true, 'm1 加入成功');
    const m1a = await userDoc('m1');
    ok(m1a.role === 'dealer', '加入后先拿到经销商档（实为 ' + m1a.role + '）');

    CURRENT_OPENID = 'm1';
    const lv = await call('leaveCompany');
    ok(lv.success === true, '退出成功');
    const m1b = await userDoc('m1');
    ok(m1b.role === 'visitor' && !m1b.pricesAuthorized.dealer, '退出后收回为访客');

    const comp2 = await makeCompany('ownE');
    CURRENT_OPENID = 'ownE';
    await call('approveJoin', { id: (await db.collection('companyInvites').add({
      data: { companyId: comp2._id, companyName: comp2.company, toOpenid: 'm2', type: 'code', status: 'pending' }
    }))._id });
    CURRENT_OPENID = 'ownE';
    const lv2 = await call('leaveCompany');
    ok(lv2.transferred === true, '主账号退出触发转让（实为 ' + JSON.stringify(lv2) + '）');
    const o2 = await userDoc('ownE');
    ok(o2.role === 'dealer' && o2.pricesAuthorized.dealer === true, '主账号个人权限不被清空');
    const m2u = await userDoc('m2');
    ok(m2u.role === 'dealer', '接手的新主账号权限不被误动');
  }

  console.log('\nT11 主账号事后改权限 → 打开公司页时全员自动对齐（历史数据自愈）');
  {
    const comp = await makeCompany('ownF');
    await join(comp, 'ownF', 'm4');
    await join(comp, 'ownF', 'm5');
    const pre = await userDoc('m4');
    ok(pre.role === 'dealer', '先决条件：m4 已是经销商');

    // 管理员被降为工程商（模拟后台改档）
    await db.collection('users').where({ _openid: 'ownF' }).update({
      data: { role: 'wholesaler', pricesAuthorized: PA(true, false, []) }
    });
    CURRENT_OPENID = 'ownF';
    const r = await call('myCompany');
    ok(r.success === true, '公司页正常返回');
    const m4 = await userDoc('m4');
    const m5 = await userDoc('m5');
    ok(m4.role === 'wholesaler' && m4.pricesAuthorized.dealer === false, 'm4 跟着降为工程商');
    ok(m5.role === 'wholesaler' && m5.pricesAuthorized.dealer === false, 'm5 也跟着降');

    console.log('\nT12 已一致时不重复写（幂等）');
    await db.collection('customers').doc(comp._id).update({ data: { permSyncAt: 0 } });   // 绕过 60 秒节流
    const before = STATS.updates;
    await call('myCompany');
    const delta = STATS.updates - before;
    ok(delta <= 1, '只写 1 次 permSyncAt 戳，成员无重复写（实际 ' + delta + ' 次）');
  }

  console.log('\nT13 主账号还没认证、但客户管理给公司预设了 perm → 按 perm 授权，且主账号一起对齐');
  {
    await addUser({ _openid: 'ownG', role: 'visitor', pricesAuthorized: V });
    await addUser({ _openid: 'm6', role: 'visitor', pricesAuthorized: V });
    const r0 = await db.collection('customers').add({
      data: {
        company: 'Co-ownG', name: 'x', ownerOpenid: 'ownG', linkedOpenid: 'ownG', members: ['ownG'],
        perm: { role: 'dealer', wholesale: true, dealer: true, dealerBrands: ['P', 'Q'], showStock: true }
      }
    });
    const comp = (await db.collection('customers').doc(r0._id).get()).data;
    await join(comp, 'ownG', 'm6');
    const m6 = await userDoc('m6');
    const og = await userDoc('ownG');
    ok(m6.role === 'dealer' && (m6.pricesAuthorized.dealerBrands || []).join(',') === 'P,Q',
      '成员按档案 perm 拿到经销商档（实为 ' + m6.role + '）');
    ok(og.role === 'dealer' && (og.pricesAuthorized.dealerBrands || []).join(',') === 'P,Q',
      '主账号也被拉成同一档（否则后台设了 perm、主账号还是访客）');
    ok(og.permSyncedFrom === 'archive', '主账号标记来源为 archive');
  }

  console.log('\nT14 公司管理员给成员手动设档（经销商/工程商）→ 不被「全员对齐主账号档」覆盖');
  {
    await addUser({ _openid: 'ownH', role: 'dealer', pricesAuthorized: PA(true, true, ['X', 'Y', 'Z']) });
    await addUser({ _openid: 'm7', role: 'visitor', pricesAuthorized: V });
    const comp = await makeCompany('ownH');
    await join(comp, 'ownH', 'm7');
    // 加入后成员先被对齐成 dealer（主账号档）
    let m7 = await userDoc('m7');
    ok(m7.role === 'dealer', '加入后先对齐成主账号的 dealer 档');
    // 公司管理员给 m7 单独设成工程商（手动档）
    CURRENT_OPENID = 'ownH';
    const r = await call('setMemberPerm', { openid: 'm7', tier: 'wholesaler' });
    ok(r && r.success, 'setMemberPerm 成功');
    m7 = await userDoc('m7');
    ok(m7.role === 'wholesaler' && m7.pricesAuthorized.wholesale === true && m7.pricesAuthorized.dealer === false, '手动档生效：工程商（成本价开、经销价关）');
    ok(m7.permManualTier === 'wholesaler', '记录了手动档标记 permManualTier');
    // 主账号再打开公司页触发全员对齐 → 不应把手动档覆盖回去
    CURRENT_OPENID = 'ownH';
    await call('myCompany');
    // 等 60 秒节流外：直接打开第二次（permSyncAt 上一次可能已写；这里绕过：直接再调 myCompany 前清 permSyncAt）
    await db.collection('customers').doc(comp._id).update({ data: { permSyncAt: 0 } }).catch(function () {});
    await call('myCompany');
    m7 = await userDoc('m7');
    ok(m7.role === 'wholesaler' && m7.pricesAuthorized.dealer === false, '全员对齐后手动档仍在（未被覆盖回 dealer）');
  }

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
