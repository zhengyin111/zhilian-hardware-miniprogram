// Claw/check-role-matrix.js —— 全人群权限矩阵守门（v1.6.59）
//
// 人群权限一旦错乱就会直接泄露手机号 / 地址 / 订单 / 客户档案，因此所有口径集中在此钉死：
//   ① 超管（isSuper / 登记在册）：唯一，全站权限 + 通知设置 + 全局账套 + 平台管理员任免
//   ② 平台管理员（超管公司员工 / 公司 platformAdmin=true 全员共享）：管理后台 + 全站订单；
//      ✗ 通知设置；✗ 全局账套；公司地址簿仅在其同时是公司管理员时可编辑
//   ③ 普通公司管理员（owner / admins）：本公司成员管理 + 本公司共享地址簿编辑 + 员工形态 ERP；
//      ✗ 全站订单；✗ 通知设置
//   ④ 普通公司员工（members）：只读选用公司共享地址簿、只读公司信息；✗ 任何编辑；✗ 全站订单
//   ⑤ 普通注册用户（无公司）：仅本人订单 + 个人地址簿
//   ⑥ 访客：仅零售价浏览
//
// 动态测试：内存 DB 桩跑真实 cloudfunctions/addresses/index.js，验证公司共享地址簿读写矩阵。
// 静态测试：钉死前端入口显隐、提醒文案、客户管理默认分栏、ERP 账套布局与通知设置门禁。
const Module = require('module');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// ── 内存 DB 桩（与 check-admin-setperm 同型，支持 where 数组字段 / count / update / remove） ──
function makeDb() {
  const stores = {};
  let idc = 1;
  const command = {
    or: (...a) => ({ __op: 'or', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    and: (...a) => ({ __op: 'and', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    in: (arr) => ({ __op: 'in', arr: arr })
  };
  function matchDoc(doc, q) {
    if (!q || typeof q !== 'object') return true;
    if (q.__op) {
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
        continue;
      }
      if (Array.isArray(doc[k])) { if (doc[k].indexOf(cond) < 0) return false; }
      else if (doc[k] !== cond) return false;
    }
    return true;
  }
  function applyPatch(doc, data) {
    for (const k in data) doc[k] = data[k];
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
      async remove() { const before = arr.length; for (let i = arr.length - 1; i >= 0; i--) if (matchDoc(arr[i], this._q)) arr.splice(i, 1); return { stats: { removed: before - arr.length } }; },
      doc(id) {
        return {
          async get() { const d = arr.find((x) => x._id === id); return { data: d ? JSON.parse(JSON.stringify(d)) : null }; },
          async update({ data }) { const d = arr.find((x) => x._id === id); if (!d) return { stats: { updated: 0 } }; applyPatch(d, data); return { stats: { updated: 1 } }; },
          async remove() { const i = arr.findIndex((x) => x._id === id); if (i < 0) return { stats: { removed: 0 } }; arr.splice(i, 1); return { stats: { removed: 1 } }; },
          async set({ data }) { let d = arr.find((x) => x._id === id); if (!d) { d = { _id: id }; arr.push(d); } applyPatch(d, data); return { stats: { updated: 1 } }; }
        };
      }
    };
    return chain;
  }
  return {
    collection: coll, command, serverDate: () => ({ __date: Date.now() }),
    createCollection: async () => {}, RegExp: (o) => ({ __regexp: o.regexp, __opts: o.options })
  };
}

const db = makeDb();
let CURRENT_OPENID = 'owner1';
const cloud = {
  DYNAMIC_CURRENT_ENV: 'dynamic', init() {}, database() { return db; },
  getWXContext() { return { OPENID: CURRENT_OPENID }; },
  callFunction() { return Promise.resolve({ result: {} }); }
};
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'wx-server-sdk') return cloud;
  return origLoad.apply(this, arguments);
};
const addresses = require(path.resolve(ROOT, 'cloudfunctions/addresses/index.js'));

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? '  ' + extra : '')); }
}
function t(name, fn) {
  try { fn(); check(name, true); }
  catch (e) { check(name, false, '\n    ' + (e && e.message)); }
}

(async function () {
  console.log('── ① 公司地址簿动态权限矩阵（cloudfunctions/addresses）──');
  await db.collection('customers').add({ data: {
    _id: 'co1', company: '普通公司', ownerOpenid: 'owner1', admins: ['admin1'], members: ['staff1', 'superStaff1'], platformAdmin: false
  } });
  await db.collection('customers').add({ data: {
    _id: 'co2', company: '平台管理员公司', ownerOpenid: 'owner2', admins: [], members: ['staff2'], platformAdmin: true
  } });
  await db.collection('users').add({ data: { _openid: 'superMe', isSuper: true, role: 'admin' } });

  // 公司管理员新增共享地址
  CURRENT_OPENID = 'owner1';
  const add1 = await addresses.main({ action: 'add', name: '公司仓库', phone: '13800000000', address: '郑州市金水区 1 号' });
  check('公司管理员可新增公司共享地址', add1.success === true, JSON.stringify(add1));
  const l1 = await addresses.main({ action: 'list' });
  check('公司管理员 list 返回 canEdit=true / isCompany=true', l1.success && l1.canEdit === true && l1.isCompany === true && (l1.list || []).length === 1);
  check('共享地址挂 companyId=co1', (l1.list || [])[0] && l1.list[0].companyId === 'co1');

  // 普通公司员工：只读选用，所有写操作被拒
  CURRENT_OPENID = 'staff1';
  const ls = await addresses.main({ action: 'list' });
  check('普通员工可读取公司共享地址（调用）', ls.success && ls.canEdit === false && (ls.list || []).length === 1);
  const aS = await addresses.main({ action: 'add', name: '私加', address: '越权地址' });
  check('普通员工 add 被拒', aS.success === false && /不能编辑/.test(aS.errMsg || ''), JSON.stringify(aS));
  const uS = await addresses.main({ action: 'update', id: add1.id, address: '篡改地址' });
  check('普通员工 update 被拒', uS.success === false && /不能编辑/.test(uS.errMsg || ''));
  const rS = await addresses.main({ action: 'remove', id: add1.id });
  check('普通员工 remove 被拒', rS.success === false && /不能编辑/.test(rS.errMsg || ''));
  const dS = await addresses.main({ action: 'setDefault', id: add1.id });
  check('普通员工 setDefault 被拒', dS.success === false && /不能编辑/.test(dS.errMsg || ''));
  const remS = await addresses.main({ action: 'remember', name: '自动留存', address: '越权自动写入地址' });
  check('普通员工 remember 静默跳过（不能绕过编辑门禁）', remS.success === true && remS.skipped === true);
  const ls2 = await addresses.main({ action: 'list' });
  check('普通员工跳过/拒绝后公司池未变', (ls2.list || []).length === 1 && ls2.list[0].address === '郑州市金水区 1 号');

  // 公司管理员 admin1 可编辑同一本共享池
  CURRENT_OPENID = 'admin1';
  const uA = await addresses.main({ action: 'update', id: add1.id, address: '郑州市金水区 2 号' });
  check('admins 名单里的公司管理员可改共享地址', uA.success === true);

  // 未加入公司的个人用户：仅自己的个人地址簿，看不到公司池
  CURRENT_OPENID = 'outsider';
  const lo = await addresses.main({ action: 'list' });
  check('公司外个人用户 list 为个人簿且 canEdit=true', lo.success && lo.canEdit === true && lo.isCompany === false && (lo.list || []).length === 0);
  const ao = await addresses.main({ action: 'add', name: '个人', address: '个人地址' });
  check('公司外个人用户可维护个人地址', ao.success === true);
  CURRENT_OPENID = 'staff1';
  check('公司员工看不到公司外用户个人地址', (await addresses.main({ action: 'list' })).list.length === 1);

  // 代客读客户地址簿：普通员工仍无权读他人地址
  CURRENT_OPENID = 'staff1';
  const lf = await addresses.main({ action: 'listFor', openid: 'outsider' });
  check('普通员工 listFor 他人地址被拒（防手机号泄露）', lf.success === false && /无权/.test(lf.errMsg || ''));

  console.log('\n── ② 前端入口与文案守门 ──');
  const custJs = read('miniprogram/pages/admin/customers.js');
  const custWxml = read('miniprogram/pages/admin/customers.wxml');
  const tabMineWxml = read('miniprogram/components/tab-mine/tab-mine.wxml');
  const tabMineJs = read('miniprogram/components/tab-mine/tab-mine.js');
  const companyWxml = read('miniprogram/pages/company/company.wxml');
  const companyJs = read('miniprogram/pages/company/company.js');
  const addrWxml = read('miniprogram/pages/mine/addresses.wxml');
  const addrJs = read('miniprogram/pages/mine/addresses.js');
  const confirmWxml = read('miniprogram/pages/order/confirm.wxml');
  const confirmJs = read('miniprogram/pages/order/confirm.js');
  const erpWxml = read('miniprogram/pages/admin/erp.wxml');
  const erpWxss = read('miniprogram/pages/admin/erp.wxss');
  const notifyJs = read('miniprogram/pages/admin/notify.js');
  const notifyWxml = read('miniprogram/pages/admin/notify.wxml');
  const notifyCf = read('cloudfunctions/notifyAdmin/index.js');
  const goJs = read('cloudfunctions/getOrders/index.js');
  const gdJs = read('cloudfunctions/getOrder/index.js');
  const apCf = read('cloudfunctions/adminSetPerm/index.js');

  t('R1 客户管理默认分栏 = 全部（tab: all）', () => {
    assert.ok(/tab:\s*'all'/.test(custJs.slice(custJs.indexOf('data: {'), custJs.indexOf('data: {') + 300)));
    assert.ok(/tab === 'all'/.test(custWxml));
  });
  t('R2 地址管理入口从「我的」移除，收归「我的公司」', () => {
    assert.ok(!/bindtap="goAddresses"/.test(tabMineWxml), 'tab-mine 仍有地址管理入口');
    assert.ok(/bindtap="goAddresses"/.test(companyWxml), 'company 页没有地址管理入口');
    assert.ok(/地址管理（公司共享）/.test(companyWxml));
    assert.ok(/goAddresses\(\)\s*\{\s*wx\.navigateTo\(\{ url: '\/pages\/mine\/addresses' \}\)/.test(companyJs));
  });
  t('R3 地址编辑写明提醒：直发客户的地址写到订单备注', () => {
    assert.ok(/直发客户的地址写到订单备注，不要在此填写/.test(addrWxml));
    assert.ok(/直发客户的地址写到订单备注，不要在此填写/.test(confirmWxml));
  });
  t('R4 普通员工只读：前端隐藏编辑入口 + 云端硬门禁', () => {
    assert.ok(/canEdit/.test(addrJs) && /guardEdit\(\)/.test(addrJs));
    assert.ok(/wx:if="\{\{canEdit\}\}"/.test(addrWxml), '地址页未用 canEdit 控制编辑按钮');
    assert.ok(/addrCanEdit/.test(confirmJs) && /addrCanEdit/.test(confirmWxml));
    const cf = read('cloudfunctions/addresses/index.js');
    assert.ok(/async function myCompanyCtx/.test(cf) && /async function myScope/.test(cf));
    assert.ok(/if \(!sc\.canEdit\) return \{ success: false, errMsg: NO_EDIT \}/.test(cf), '云端写操作未兜底');
    assert.ok(/if \(!target && sc\.isCompany && !sc\.canEdit\) return \{ success: true, skipped: true \}/.test(cf), 'remember 未拦普通员工');
  });
  t('R5 ERP 对接账套拆两行独立展示（不再挤在中列折行）', () => {
    assert.ok(/class="field field-stack"/.test(erpWxml) && /class="ro-box"/.test(erpWxml));
    assert.ok(/公司名称/.test(erpWxml) && /账套编号/.test(erpWxml));
    assert.ok(!/\{\{company \|\| '未配置'\}\} \/ \{\{dbName/.test(erpWxml), '仍把公司名与账套号挤在一行');
    assert.ok(/\.field-stack/.test(erpWxss) && /\.ro-line/.test(erpWxss));
  });
  t('R6 通知设置入口仅超管：isStrictSuper && !dealerView + 跳转二次拦截', () => {
    assert.ok(/wx:if="\{\{isStrictSuper && !dealerView\}\}"[^>]*bindtap="goAdminNotify"/.test(tabMineWxml));
    assert.ok(/isStrictSuper:\s*isSuper\(\)/.test(tabMineJs));
    assert.ok(/goAdminNotify\(\)[\s\S]{0,180}if \(!isSuper\(\) \|\| isDealerView\(\)\)/.test(tabMineJs));
    assert.ok(/const \{ isAdmin, isSuper \}/.test(notifyJs) && /const ok = isSuper\(\)/.test(notifyJs));
    assert.ok(/仅超级管理员可访问通知设置/.test(notifyWxml));
  });
  t('R7 通知设置云端仅超管（isVerifiedSuperOwner，不放通公司管理员 / 普通 admin）', () => {
    assert.ok(/async function isVerifiedSuperOwner/.test(notifyCf));
    assert.ok(/if \(!\(await isVerifiedSuperOwner\(OPENID\)\)\) throw new Error\('无权限：仅超级管理员可操作通知设置'\)/.test(notifyCf));
    assert.ok(!/isCompanyAdminOpenid/.test(notifyCf), '通知云函数仍用公司管理员放通');
  });
  t('R8 全站订单权限只给超管 / 个人平台管理员（users.role=admin），不给普通建公司的人', () => {
    // v1.6.60：平台管理员是个人身份（users.role==='admin'，超管在成员管理逐个授予/取消）；
    // 公司级 platformAdmin / 超管公司员工天然共享已下线。
    assert.ok(/async function isPlatformAdminUser/.test(goJs) && /async function isPlatformAdminUser/.test(gdJs));
    assert.ok(/if \(await isPlatformAdminUser\(openid\)\) return true;/.test(goJs.slice(goJs.indexOf('async function resolveIsAdminSuper'))));
    assert.ok(/if \(await isPlatformAdminUser\(openid\)\) return true;/.test(gdJs.slice(gdJs.indexOf('async function resolveIsAdminSuper'))));
    assert.ok(!/isInPlatformAdminCompany/.test(goJs) && !/isInPlatformAdminCompany/.test(gdJs), '公司级平台管理员判定应已删除');
    assert.ok(!/if \(await isCompanyAdminOpenid\(openid\)\) return true;/.test(goJs.slice(goJs.indexOf('async function resolveIsAdminSuper'))));
    assert.ok(!/if \(await isCompanyAdminOpenid\(openid\)\) return true;/.test(gdJs.slice(gdJs.indexOf('async function resolveIsAdminSuper'))));
  });
  t('R9 授权页不造管理员；平台管理员仅超管在自己公司授予', () => {
    assert.ok(!/value: 'admin'/.test(read('miniprogram/pages/admin/customers.js')));
    assert.ok(/event\.action === 'setPlatformAdmin'/.test(apCf) && /if \(!\(await isSuper\(OPENID\)\)\)/.test(apCf));
  });

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  if (fail) process.exitCode = 1;
})();
