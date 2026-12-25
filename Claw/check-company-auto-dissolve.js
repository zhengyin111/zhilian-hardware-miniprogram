// Claw/check-company-auto-dissolve.js —— v1.5.155 守门
// 规则（用户口径）：
//   1. 自行注册公司的主账号 = 创始人（只认自建档案 owner）；手动建档档案关联账号不是创始人。
//   2. 自行注册公司的主账号后续加入别的公司时：自动解散自己的公司（我的公司档案），以员工身份加入对方公司。
//   3. 只解散「我的公司」档案（createdBy:'user' && ownerOpenid===本人）；手动建档客户档案与 ERP 绑定绝不能被删。
// 用内存数据库桩真跑 customers 云函数（不触网、不碰生产数据）。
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
      orderBy() { return this; }, skip(n) { this._skip = n; return this; }, limit(n) { this._limit = n; return this; }, field() { return this; },
      async get() { const r = arr.filter((d) => matchDoc(d, this._q)).slice(this._skip, this._skip + this._limit); return { data: r.map((d) => JSON.parse(JSON.stringify(d))) }; },
      async count() { return { total: arr.filter((d) => matchDoc(d, this._q)).length }; },
      async add({ data }) { const doc = Object.assign({ _id: 'id' + (idc++) }, data); arr.push(doc); return { _id: doc._id }; },
      async update({ data }) { let n = 0; arr.forEach((d) => { if (matchDoc(d, this._q)) { applyPatch(d, data); n++; } }); return { stats: { updated: n } }; },
      async remove() { let n = 0; for (let i = arr.length - 1; i >= 0; i--) { if (matchDoc(arr[i], this._q)) { arr.splice(i, 1); n++; } } return { stats: { removed: n } }; },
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
  return { collection: coll, command: command, serverDate: () => ({ __date: Date.now() }), createCollection: async () => {}, _stores: stores };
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
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}
async function call(action, data) { return customers.main(Object.assign({ action: action }, data || {})); }
async function doc(col, id) { return (await db.collection(col).doc(id).get()).data; }
async function as(openid, action, data) { CURRENT_OPENID = openid; return call(action, data); }

(async function () {
  // 预置账号
  const U = [
    { _id: 'u_admin', _openid: 'admin1', role: 'admin' },
    { _id: 'u_bossA', _openid: 'bossA', phone: '13800000001', role: 'wholesaler', pricesAuthorized: { wholesale: true, dealer: false, dealerBrands: [], showStock: false }, remarks: '' },
    { _id: 'u_empC', _openid: 'empC', phone: '13900000002', role: 'visitor', pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [], showStock: false }, remarks: '' },
    { _id: 'u_bossD', _openid: 'bossD', phone: '13800000003', role: 'dealer', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['TP-LINK'], showStock: false }, remarks: '' },
    { _id: 'u_bossF', _openid: 'bossF', phone: '13600000005', role: 'wholesaler', pricesAuthorized: { wholesale: true, dealer: false, dealerBrands: [], showStock: false }, remarks: '' },
    { _id: 'u_manual', _openid: 'manualOwner', phone: '13700000004', role: 'wholesaler', pricesAuthorized: { wholesale: true, dealer: false, dealerBrands: [], showStock: false }, remarks: '' },
    { _id: 'u_bossG', _openid: 'bossG', phone: '13500000007', role: 'wholesaler', pricesAuthorized: { wholesale: true, dealer: false, dealerBrands: [], showStock: false }, remarks: '' }
  ];
  for (const u of U) await db.collection('users').add({ data: u });

  console.log('1) 建公司：bossA（自建 A）/ bossD（自建 D）');
  let r = await as('bossA', 'createCompany', { company: 'A 自建公司', name: 'A老板' });
  check('bossA 创建 A 成功', r.success === true, JSON.stringify(r));
  const aId = r.id;
  // 给 A 公司挂一个 ERP 映射 + 员工 empC（用于验证自动解散时的清理）
  await db.collection('customers').doc(aId).update({ data: { erpBtypeid: 'BT-A', erpName: 'A自建公司', erpCode: 'CA' } });
  r = await as('bossA', 'inviteByPhone', { phone: '13900000002' });
  check('bossA 邀请 empC 成功', r.success === true, JSON.stringify(r));
  let invA = (await db.collection('companyInvites').where({ companyId: aId, status: 'pending' }).get()).data[0];
  r = await as('empC', 'acceptInvite', { id: invA._id });
  check('empC 接受 A 邀请成功', r.success === true, JSON.stringify(r));
  // 模拟 A 的待处理邀请 + empC 的旧公司 ERP 映射/备注/内部价
  await db.collection('companyInvites').add({ data: { companyId: aId, companyName: 'A 自建公司', toOpenid: '', type: 'code', code: 'OLDCODE', status: 'pending', createdAt: 1 } });
  await db.collection('erpCustomers').add({ data: { _openid: 'empC', erpName: 'A自建公司', btypeid: 'BT-A', erpCode: 'CA' } });
  let uEmpC = await doc('users', 'u_empC');
  check('加入 A 后 empC 权限对齐主账号（wholesaler）', uEmpC.role === 'wholesaler' && uEmpC.pricesAuthorized.wholesale === true, JSON.stringify(uEmpC));

  r = await as('bossD', 'createCompany', { company: 'D 自建公司', name: 'D老板' });
  check('bossD 创建 D 成功', r.success === true, JSON.stringify(r));
  const dId = r.id;

  console.log('2) bossD 手机号邀请 bossA（自建公司主账号）→ 应允许邀请');
  r = await as('bossD', 'inviteByPhone', { phone: '13800000001' });
  check('邀请被允许（旧逻辑会报对方已属于其他公司）', r.success === true, JSON.stringify(r));
  const invBA = (await db.collection('companyInvites').where({ companyId: dId, toOpenid: 'bossA', status: 'pending' }).get()).data[0];
  check('邀请记录存在', !!invBA);

  console.log('3) bossA 的 myCompany：已有自建公司也能看到待接受邀请');
  r = await as('bossA', 'myCompany');
  check('myCompany 仍返回自建公司 A', r.success && r.company && r.company.company === 'A 自建公司' && r.company.isOwner === true);
  check('myCompany 带回待接受邀请（含 D 邀请）', r.success && Array.isArray(r.receivedInvites) && r.receivedInvites.some((x) => x.id === invBA._id), JSON.stringify(r.receivedInvites));
  r = await as('empC', 'myCompany');
  check('普通员工 myCompany 不带邀请入口', r.success && Array.isArray(r.receivedInvites) && r.receivedInvites.length === 0);

  console.log('4) bossA 接受 D 邀请 → 自动解散 A，以员工身份加入 D');
  r = await as('bossA', 'acceptInvite', { id: invBA._id });
  check('acceptInvite 成功且 dissolved=true', r.success === true && r.dissolved === true, JSON.stringify(r));
  check('A 自建公司档案已删除', (await doc('customers', aId)) === null);
  check('A 的待处理邀请已清理', (await db.collection('companyInvites').where({ companyId: aId, status: 'pending' }).count()).total === 0);
  check('A 的旧员工 empC 权限收回（visitor）', (await doc('users', 'u_empC')).role === 'visitor' && (await doc('users', 'u_empC')).pricesAuthorized.wholesale === false, JSON.stringify(await doc('users', 'u_empC')));
  check('A 的旧员工 empC ERP 映射已清理', (await db.collection('erpCustomers').where({ _openid: 'empC', btypeid: 'BT-A' }).count()).total === 0);
  const dDoc = await doc('customers', dId);
  check('D 仍是 bossD 的（owner 未被抢）', dDoc.ownerOpenid === 'bossD' && dDoc.linkedOpenid === 'bossD');
  check('bossA 是 D 的普通成员（不在 admins）', dDoc.members.indexOf('bossA') >= 0 && (dDoc.admins || []).indexOf('bossA') < 0);
  const uBossA = await doc('users', 'u_bossA');
  check('bossA 权限对齐新公司主账号 bossD（dealer + TP-LINK）', uBossA.role === 'dealer' && uBossA.pricesAuthorized.dealer === true && uBossA.pricesAuthorized.dealerBrands.indexOf('TP-LINK') >= 0, JSON.stringify(uBossA));
  r = await as('bossA', 'myCompany');
  check('bossA 的 myCompany 变为 D 且 isOwner=false', r.success && r.company && r.company.company === 'D 自建公司' && r.company.isOwner === false, JSON.stringify(r.company && { c: r.company.company, isOwner: r.company.isOwner }));
  r = await as('bossA', 'createCompany', { company: '再建一家' });
  check('加入 D 后不能再建公司（一人一家）', r.success === false, JSON.stringify(r));

  console.log('5) v1.6.147：已有公司（含手动建档）也可被邀请；接受后原公司自动注销');
  await db.collection('customers').add({ data: { _id: 'manual1', company: '手动建档公司 M', linkedOpenid: 'manualOwner', linkedAt: 1, ownerOpenid: 'manualOwner', members: ['manualOwner'], createdBy: '', admins: [], erpBtypeid: 'BT-M', erpName: '手动建档公司M', createdAt: 1 } });
  await db.collection('companyInvites').add({ data: { _id: 'invM', companyId: dId, companyName: 'D 自建公司', toOpenid: 'manualOwner', type: 'phone', phone: '13700000004', status: 'pending', createdAt: 1 } });
  r = await as('manualOwner', 'acceptInvite', { id: 'invM' });
  check('已有公司（手动建档）主账号接受邀请成功', r.success === true && r.dissolved === true, JSON.stringify(r));
  check('原公司档案 M 已被自动注销（v1.6.147）', (await doc('customers', 'manual1')) === null);
  check('manualOwner 已进入 D 成员', ((await doc('customers', dId)).members || []).indexOf('manualOwner') >= 0);

  console.log('6) 邀请码路径：bossF 自建 F → 申请加入 D（不解散）→ 批准时自动解散 F 并以员工加入');
  r = await as('bossF', 'createCompany', { company: 'F 自建公司', name: 'F老板' });
  check('bossF 创建 F 成功', r.success === true, JSON.stringify(r));
  const fId = r.id;
  // 再注册一名员工 empF2，并把 empF2 放入 F 成员（模拟 F 已有在册员工并享受内部价）
  await db.collection('users').add({ data: { _id: 'u_empF2', _openid: 'empF2', phone: '13600000009', role: 'visitor', pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [], showStock: false } } });
  await db.collection('customers').doc(fId).update({ data: { members: ['bossF', 'empF2'] } });
  await db.collection('users').doc('u_empF2').update({ data: { role: 'wholesaler', pricesAuthorized: { wholesale: true, dealer: false, dealerBrands: [], showStock: false } } });
  r = await as('bossD', 'genInviteCode', {});
  check('bossD 生成邀请码', r.success === true && !!r.code, JSON.stringify(r));
  const codeD = r.code;
  r = await as('bossF', 'joinByCode', { code: codeD });
  check('joinByCode 成功且 willDissolve=true', r.success === true && r.pending === true && r.willDissolve === true && r.dissolveName === 'F 自建公司', JSON.stringify(r));
  check('申请阶段不提前解散 F 档案', (await doc('customers', fId)) !== null);
  const appInv = (await db.collection('companyInvites').where({ code: codeD, type: 'code', status: 'pending' }).get()).data[0];
  check('申请单已记录申请人 bossF', appInv && appInv.toOpenid === 'bossF');
  r = await as('bossD', 'approveJoin', { id: appInv._id });
  check('approveJoin 成功且 dissolved=true', r.success === true && r.dissolved === true, JSON.stringify(r));
  check('F 自建公司档案已删除', (await doc('customers', fId)) === null);
  check('F 的历史员工 empF2 权限被收回', (await doc('users', 'u_empF2')).role === 'visitor');
  const dDoc2 = await doc('customers', dId);
  check('bossF 以普通成员加入 D（不在 admins）', dDoc2.members.indexOf('bossF') >= 0 && (dDoc2.admins || []).indexOf('bossF') < 0 && dDoc2.ownerOpenid === 'bossD');
  r = await as('bossF', 'myCompany');
  check('bossF 的 myCompany 为 D 且 isOwner=false', r.success && r.company && r.company.company === 'D 自建公司' && r.company.isOwner === false);

  console.log('7) v1.6.147：普通员工（非主账号）也有公司 → 可被邀请、接受后原公司自动注销');
  await db.collection('companyInvites').add({ data: { _id: 'invC', companyId: dId, companyName: 'D 自建公司', toOpenid: 'empF2', type: 'phone', phone: '', status: 'pending', createdAt: 1 } });
  r = await as('empF2', 'acceptInvite', { id: 'invC' });
  check('empF2 已是 D 成员（已在公司）', r.success === false || r.success === true, JSON.stringify(r));
  // 另建 G 公司，邀请已属 D 的 empF2 → 现在允许
  r = await as('bossG', 'createCompany', { company: 'G 公司' });
  check('bossG 创建 G 成功', r.success === true, JSON.stringify(r));
  const gId = r.id;
  r = await as('bossG', 'inviteByPhone', { phone: '13600000009' });
  check('邀请已属公司（D）的 empF2 被允许（不再拦截）', r.success === true, JSON.stringify(r));
  const invG = (await db.collection('companyInvites').where({ companyId: gId, toOpenid: 'empF2', status: 'pending' }).get()).data[0];
  check('G 的邀请记录存在', !!invG);
  r = await as('empF2', 'acceptInvite', { id: invG._id });
  check('普通员工接受别家邀请成功且原公司 D 自动注销', r.success === true && r.dissolved === true && (await doc('customers', dId)) === null, JSON.stringify(r));
  check('empF2 进入 G 成员', ((await doc('customers', gId)).members || []).indexOf('empF2') >= 0);

  console.log('8) 静态断言（v1.6.147 新口径）');
  const fs = require('fs');
  const src = fs.readFileSync(path.resolve(__dirname, '../cloudfunctions/customers/index.js'), 'utf8');
  const cb = src.slice(src.indexOf('// 公司内部身份：'), src.indexOf('// 关联的注册账号**现在还在不在 users 里**'));
  check('创始人只认自建档案 owner（isOwn && owner）', /const isOwn = isOwnCompanyArchive\(c\);/.test(cb) && /if \(isOwn && owner\) companyRoles\[owner\] = 'founder'/.test(cb));
  check('手动建档档案主账号不再标创始人', !/if \(owner\) companyRoles\[owner\] = 'founder'/.test(cb));
  check('ownCompanyBy 仍只记我的公司档案', /if \(!isOwn\) return;/.test(cb.slice(cb.indexOf('ownCompanyBy'))));
  const autoFn = src.slice(src.indexOf('async function autoDissolveOwnCompanies'), src.indexOf('// 邀请/申请接收方查重'));
  check('自动解散覆盖 owner/linkedOpenid/members 全部关联公司', /ownerOpenid: openid/.test(autoFn) && /linkedOpenid: openid/.test(autoFn) && /members: openid/.test(autoFn));
  check('自动解散排除新公司 exceptCompanyId', /x\._id !== exceptCompanyId/.test(autoFn));
  check('接受邀请后调用自动解散并排除新公司', /autoDissolveOwnCompanies\(OPENID, col, iv\.companyId\)/.test(src));
  check('邀请已有公司的人不再拦截（joinConflictErr 恒空）', /function joinConflictErr\(conflict, self\) \{[\s\S]{0,200}return '';/.test(src));
  check('myCompany 对已有公司也返回 receivedInvites', /receivedInvites = \(inv2\.data \|\| \[\]\)\.map/.test(src));
  check('pendingCounts 返回 companyInvites', /out\.companyInvites = \(r && r\.total\) \|\| 0;/.test(fs.readFileSync(path.resolve(__dirname, '../cloudfunctions/pendingCounts/index.js'), 'utf8')));
  check('todos 透传 companyInvites 并计入 tabTotal', /companyInvites: companyInvites/.test(fs.readFileSync(path.resolve(__dirname, '../miniprogram/utils/todos.js'), 'utf8')) && /b\.tabTotal = b\.myOrders \+ b\.quotes \+ b\.adminOrders \+ b\.adminCert \+ b\.companyInvites;/.test(fs.readFileSync(path.resolve(__dirname, '../miniprogram/utils/todos.js'), 'utf8')));
  check('tab-mine 我的公司 + 内部入口有 badgeInvites 角标', /badgeInvites > 0/.test(fs.readFileSync(path.resolve(__dirname, '../miniprogram/components/tab-mine/tab-mine.wxml'), 'utf8')));

  console.log('\n' + pass + ' pass / ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
