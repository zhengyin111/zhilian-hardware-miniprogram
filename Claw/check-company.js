// Claw/check-company.js
// 公司管理功能守门：用内存数据库桩验证多成员模型核心链路（不触碰真实云环境）。
// 覆盖：建公司 → 一人仅一家 → 手机号邀请 → 接受 → 管理员绑 ERP 后给全员写 erpCustomers + 授权 → 移除 → 退出。
const Module = require('module');
const path = require('path');

let CURRENT_OPENID = 'seed';

// ---- 内存 DB 桩（最小实现，仅覆盖本功能用到的查询语义）----
function makeDb() {
  const stores = {};
  let idc = 1;
  const command = {
    // 兼容腾讯云写法：_.or([..]) 与 _.or(a,b,c) 都接受（单数组参数需展平，避免 args 双层嵌套）
    or: (...a) => ({ __op: 'or', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    and: (...a) => ({ __op: 'and', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    in: (arr) => ({ __op: 'in', arr: arr }),
    neq: (v) => ({ __op: 'neq', v: v }),
    push: (v) => ({ __op: 'push', v: v }),
    addToSet: (v) => ({ __op: 'addToSet', v: v })
  };
  function matchDoc(doc, q) {
    if (!q) return true;
    // 顶层操作符查询：{ __op: 'or'|'and', args: [...] }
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
  return { collection: coll, command: command, serverDate: () => ({ __date: Date.now() }), createCollection: async () => {} };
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

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}
async function call(action, data) { return customers.main(Object.assign({ action: action }, data || {})); }

(async function () {
  // 预置：管理员 admin1、注册用户 userB(手机号 13800000001)、userC
  await db.collection('users').add({ data: { _openid: 'admin1', role: 'admin' } });
  await db.collection('users').add({ data: { _openid: 'userB', role: 'visitor', phone: '13800000001' } });
  await db.collection('users').add({ data: { _openid: 'userC', role: 'visitor', phone: '13900000002' } });

  console.log('1) 建公司（userA）');
  CURRENT_OPENID = 'userA';
  const r1 = await call('createCompany', { company: '郑州测试科技', name: '张三' });
  check('createCompany 成功', r1.success === true, JSON.stringify(r1));
  const co = (await db.collection('customers').where({ ownerOpenid: 'userA' }).get()).data[0];
  check('公司 members=[userA] 且 ownerOpenid=userA', co && co.members.length === 1 && co.members[0] === 'userA' && co.ownerOpenid === 'userA');
  check('linkedOpenid=主账号（兼容旧链路）', co && co.linkedOpenid === 'userA');

  console.log('2) 一人仅一家：userA 再建公司应被拒');
  const r2 = await call('createCompany', { company: '第二家' });
  check('重复建公司被拒', r2.success === false && /一家/.test(r2.errMsg || ''), JSON.stringify(r2));

  console.log('3) 主账号手机号邀请 userB');
  const r3 = await call('inviteByPhone', { phone: '13800000001' });
  check('inviteByPhone 成功', r3.success === true, JSON.stringify(r3));
  const inv = (await db.collection('companyInvites').where({ phone: '13800000001' }).get()).data[0];
  check('邀请记录存在(toOpenid=userB)', inv && inv.toOpenid === 'userB' && inv.status === 'pending');

  console.log('4) userB 接受邀请 → 进入 members');
  CURRENT_OPENID = 'userB';
  const r4 = await call('acceptInvite', { id: inv._id });
  check('acceptInvite 成功', r4.success === true, JSON.stringify(r4));
  const co2 = (await db.collection('customers').doc(co._id).get()).data;
  check('userB 进入 members', co2.members.indexOf('userB') >= 0);
  check('userA 仍是主账号', co2.ownerOpenid === 'userA');

  console.log('5) 一人仅一家：userB 建公司被拒');
  const r5 = await call('createCompany', { company: 'userB 想建' });
  check('userB 建公司被拒', r5.success === false && /一家/.test(r5.errMsg || ''), JSON.stringify(r5));

  console.log('6) userB 的 myCompany 应能看到同公司');
  const r6 = await call('myCompany');
  check('userB myCompany 有公司', r6.success && r6.company && r6.company.members.length === 2);

  console.log('7) userC 接受/建公司不受限（独立）');
  CURRENT_OPENID = 'userC';
  const r7 = await call('createCompany', { company: 'userC 公司' });
  check('userC 可独立建公司', r7.success === true, JSON.stringify(r7));

  console.log('8) 管理员绑 ERP（给公司加 btypeid + 授权）→ 全员写 erpCustomers + 授权');
  CURRENT_OPENID = 'admin1';
  const r8 = await call('save', { id: co._id, company: '郑州测试科技', erpBtypeid: 'BT-100', erpName: 'ERP测试客户', erpCode: 'C100', permRole: 'wholesaler', permWholesale: true });
  check('save 绑 ERP 成功', r8.success === true, JSON.stringify(r8));
  const em = (await db.collection('erpCustomers').where({ _openid: 'userA' }).get()).data[0];
  const emB = (await db.collection('erpCustomers').where({ _openid: 'userB' }).get()).data[0];
  check('主账号 userA 有 erpCustomers 映射', em && em.btypeid === 'BT-100');
  check('成员 userB 也有 erpCustomers 映射（多成员同步）', emB && emB.btypeid === 'BT-100');
  const uB = (await db.collection('users').where({ _openid: 'userB' }).get()).data[0];
  check('成员 userB 被授权(wholesaler)', uB && (uB.role === 'wholesaler' || (uB.pricesAuthorized && uB.pricesAuthorized.wholesale)));

  console.log('9) 主账号移除 userB → 清其 ERP 映射');
  CURRENT_OPENID = 'userA';
  const r9 = await call('removeMember', { openid: 'userB' });
  check('removeMember 成功', r9.success === true, JSON.stringify(r9));
  const co3 = (await db.collection('customers').doc(co._id).get()).data;
  check('userB 已移出 members', co3.members.indexOf('userB') < 0);
  const emB2 = (await db.collection('erpCustomers').where({ _openid: 'userB' }).get()).data[0];
  check('userB 的 ERP 映射已清理', !emB2 || emB2.btypeid !== 'BT-100');

  console.log('10) 移除后邀请回归 + 主账号退出移交');
  // userB 已被移除、当前无公司 → 可被邀请码重新拉回
  CURRENT_OPENID = 'userA';
  const r10a = await call('genInviteCode');
  check('genInviteCode 成功', r10a.success === true && !!r10a.code, JSON.stringify(r10a));
  const code = r10a.code;
  CURRENT_OPENID = 'userB';
  const r10b = await call('joinByCode', { code: code });
  check('userB 用码申请加入成功', r10b.success === true && r10b.pending === true, JSON.stringify(r10b));
  CURRENT_OPENID = 'userA';
  const inv2 = (await db.collection('companyInvites').where({ code: code, status: 'pending' }).get()).data[0];
  const r10c = await call('approveJoin', { id: inv2._id });
  check('userA 审批通过回归', r10c.success === true, JSON.stringify(r10c));
  const co4 = (await db.collection('customers').doc(co._id).get()).data;
  check('userB 回到 members', co4.members.indexOf('userB') >= 0);
  const emB3 = (await db.collection('erpCustomers').where({ _openid: 'userB' }).get()).data[0];
  check('回归后 userB 的 ERP 映射重新写入（公司已绑 ERP）', emB3 && emB3.btypeid === 'BT-100');
  // userA 退出 → 移交给仍在公司的 userB
  const r10d = await call('leaveCompany');
  check('leaveCompany 成功并移交', r10d.success === true && r10d.transferred === true, JSON.stringify(r10d));
  const co5 = (await db.collection('customers').doc(co._id).get()).data;
  check('公司移交后主账号变为 userB', co5.ownerOpenid === 'userB' && co5.ownerOpenid !== 'userA');

  console.log('\n结果：PASS=' + pass + ' FAIL=' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
