// cloudfunctions/pendingCounts/index.js
// 「我的」页待处理角标（v1.5.87）：只做 count，不返回任何明细，供两处共用：
//   · 底部 Tab Bar「我的」角标 —— 有待处理时实时显示总件数
//   · 「我的」页每个细分卡片（我的订单 / 我的报价单 / 订单管理 / 客户与授权）各自的数量角标
//
// 为什么单独开一个云函数：如果为了角标去调 getOrders / customers，会连带扫全量订单 / 用户 / 客户档案
// （读额度故事参见 stockSnapshot 之前的读放大事故）。这里一次调用最多 4 次 count 查询，成本固定且很小。
//
// 返回：
//   { success, isAdmin,
//     myOrders,      // 本人未完成订单（待发货 + 已发货）数 —— 顾客视角「我的订单」角标
//     quoteDraft,    // 本人待提交报价单（草稿）数 —— 所有人「我的报价单」角标
//     adminOrders,   // 全站待办订单（待开单 ∪ 待发货，去重）数 —— 管理员「订单管理」角标
//     adminCert }    // 待审核工程商认证申请数 —— 管理员「客户与授权」角标
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// v1.6.60：全站待办角标（管理员「订单管理 / 客户与授权」）只给全站身份：
//   超管（登记在册 / users.isSuper）或平台管理员个人（users.role==='admin'，超管在成员管理逐个授予/取消）。
// 🚨 不能用 isCompanyAdminOpenid（公司创建者/admins）—— 普通公司管理员不享全站订单，
//    更不能让被取消平台管理员的员工继续挂着 99+ 全站角标（点进去却没有对应数据）。
async function isSuperOpenid(openid) {
  if (!openid) return false;
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    if (doc && Array.isArray(doc.openids) && doc.openids.indexOf(openid) >= 0) return true;
  } catch (e) { /* 名单未配 */ }
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ isSuper: true }).get(),
      db.collection('users').where({ openid: openid }).field({ isSuper: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.isSuper === true);
    return hit(a.data) || hit(b.data);
  } catch (e) { return false; }
}
async function isPlatformAdminOpenid(openid) {
  if (!openid) return false;
  if (await isSuperOpenid(openid)) return true;
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
      db.collection('users').where({ openid: openid }).field({ role: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.role === 'admin');
    return hit(a.data) || hit(b.data);
  } catch (e) { return false; }
}
// 超管本人公司的成员（内部员工，不参与客户端「工程商认证」待审核计数）
async function superCompanyMemberSet() {
  const supers = {};
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    (doc && Array.isArray(doc.openids) ? doc.openids : []).forEach(function (o) { if (o) supers[o] = 1; });
  } catch (e) {}
  try {
    const su = await db.collection('users').where({ isSuper: true }).field({ _openid: true, openid: true }).limit(50).get();
    (su.data || []).forEach(function (u) { if (u && (u._openid || u.openid)) supers[u._openid || u.openid] = 1; });
  } catch (e) {}
  const set = {};
  // v1.6.60：曾为平台管理员者（everPlatformAdmin）的历史 pending 认证也不计入 adminCert，
  // 与 customers.list 的「待认证」展示口径保持一致（角标数 = 列表里看得到的待认证数）。
  try {
    const ever = await db.collection('users').where({ everPlatformAdmin: true }).field({ _openid: true, openid: true }).limit(200).get();
    (ever.data || []).forEach(function (u) { const o = u && (u._openid || u.openid); if (o) set[o] = 1; });
  } catch (e) {}
  try {
    const co = await db.collection('customers').where({ createdBy: 'user' })
      .field({ ownerOpenid: true, linkedOpenid: true, admins: true, members: true }).limit(100).get();
    (co.data || []).forEach(function (c) {
      if (!c || !supers[c.ownerOpenid]) return;
      [c.ownerOpenid, c.linkedOpenid].concat(Array.isArray(c.admins) ? c.admins : [], Array.isArray(c.members) ? c.members : [])
        .forEach(function (o) { if (o) set[o] = 1; });
    });
  } catch (e) {}
  return set;
}
async function resolveIsAdmin(openid) {
  return await isPlatformAdminOpenid(openid);
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未获取到 openid' };
  const isAdmin = await resolveIsAdmin(OPENID);
  // myOrdersSelf（v1.5.137）：真实管理员切到「经销商/工程商视角」时「我的订单」口径 ——
  // 必须排除管理员代客开的单（createdByAdmin=true，订单 _openid 记的是开单管理员），
  // 否则 65 张代客单会以「我的订单」+ 底部「我的」Tab 角标挂到管理员头上。
  // 随 pendingCounts 一次返回，切视角时 todos.recompute() 本地换算即可，不用重新打接口。
  const out = { success: true, isAdmin: isAdmin, myOrders: 0, myOrdersSelf: 0, quoteDraft: 0, adminOrders: 0, adminCert: 0, companyInvites: 0 };

  // ① 本人未完成订单：待发货(pending) + 已发货(shipped) 还没收货的都算「待处理」
  //   口径与 getOrders 非管理员分支完全一致（v1.5.125 补齐）：
  //   自己下的单 ∪ 管理员代自己开的单（forCustomer.linkedOpenid）∪ 本人/本人为成员的公司档案下的单
  //   （forCustomer.customerId ∈ 我的档案）—— 少最后一项时角标会比列表少/多，点进去对不上。
  try {
    let myCids = [];
    // v1.5.138：公司内「我的订单」角标 = 公司全部未完成订单（本人 + 同事 + 公司档案名下），
    // 与 getOrders 的公司可见口径一致，避免角标数字与列表数量对不上。
    let mineOids = [OPENID];
    try {
      const my = await db.collection('customers').where(_.or([
        { linkedOpenid: OPENID }, { ownerOpenid: OPENID }, { members: OPENID }
      ])).field({ _id: true, linkedOpenid: true, ownerOpenid: true, members: true }).limit(100).get();
      const crows = my.data || [];
      myCids = crows.map((c) => c && c._id).filter(Boolean);
      crows.forEach((c) => {
        if (!c) return;
        [c.linkedOpenid, c.ownerOpenid].concat(Array.isArray(c.members) ? c.members : []).forEach((o) => {
          if (o && mineOids.indexOf(o) < 0) mineOids.push(o);
        });
      });
    } catch (e) { myCids = []; }
    const own = [{ _openid: OPENID }, { 'forCustomer.linkedOpenid': OPENID }];
    if (mineOids.length) {
      own.push({ _openid: _.in(mineOids) });
      own.push({ 'forCustomer.linkedOpenid': _.in(mineOids) });
    }
    if (myCids.length) own.push({ 'forCustomer.customerId': _.in(myCids) });
    const r = await db.collection('orders').where(_.and([
      _.or(own),
      { status: _.in(['pending', 'shipped']) }
    ])).count();
    out.myOrders = (r && r.total) || 0;
    // 管理员视角专属：真实管理员切到「经销商/工程商视角」时用的本人订单数 ——
    // 排除管理员代客开的单（createdByAdmin=true），否则代客单会被算成管理员本人的「我的订单」角标。
    if (isAdmin) {
      const rs = await db.collection('orders').where(_.and([
        _.or(own),
        { status: _.in(['pending', 'shipped']) },
        { createdByAdmin: _.neq(true) }
      ])).count();
      out.myOrdersSelf = (rs && rs.total) || 0;
    }
  } catch (e) { /* 单个统计失败不阻断其它角标 */ }

  // ② 本人待提交报价单（草稿）：quotation.status === 'draft'
  try {
    const r = await db.collection('quotation').where({ _openid: OPENID, status: 'draft' }).count();
    out.quoteDraft = (r && r.total) || 0;
  } catch (e) {}

  // ②b v1.6.147：待接受的「公司邀请」数（发给本人的 pending 邀请）——
  //   「我的」页「我的公司」入口 + 内部入口 / 底部「我的」Tab 角标都用它。
  try {
    const r = await db.collection('companyInvites').where({ toOpenid: OPENID, status: 'pending' }).count();
    out.companyInvites = (r && r.total) || 0;
  } catch (e) { out.companyInvites = 0; }

  if (isAdmin) {
    // ③ 全站待办订单：待开单（erpStatus !== 'synced'，含字段缺失的历史单）∪ 待发货（status === 'pending'）
    //   用 OR 一次 count：同一张单既待开单又待发货只算 1 张，不会重复计数
    //   v1.5.105：保留历史老单计数（不做时间窗）——角标总数必须能在「我的」页各入口角标中定位：
    //   「我的」Tab 角标 = 订单管理 + 客户与授权 + 报价单草稿 各入口角标之和，进每个入口都有对应数字。
    try {
      const r = await db.collection('orders').where(_.or([
        { erpStatus: _.neq('synced') },
        { status: 'pending' }
      ])).count();
      out.adminOrders = (r && r.total) || 0;
    } catch (e) {}
    // ④ 待审核的工程商认证申请（users.certApply.status === 'pending'）
    //    🚨 只统计非管理员账号：管理员账号（操作员）不算客户，客户管理「待认证」分栏也不展示管理员，
    //    否则会出现「角标 4 条待处理，点进客户与授权一条都看不到」的假角标（v1.5.88 修复）。
    try {
      const r = await db.collection('users').where({ 'certApply.status': 'pending' })
        .field({ role: true, _openid: true, openid: true, isSuper: true, everPlatformAdmin: true }).limit(100).get();
      const internal = await superCompanyMemberSet();
      out.adminCert = (r.data || []).filter(function (u) {
        if (!u || u.role === 'admin') return false;
        if (u.everPlatformAdmin === true) return false;
        const o = u._openid || u.openid;
        return !internal[o];
      }).length;
    } catch (e) {}
  }
  return out;
};
