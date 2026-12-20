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

// 管理员判定：users.role === 'admin'（v1.5.105 adminWhitelist 白名单机制已退役）
// 公司管理员（v1.5.99）：本人是某公司创建者，或被创建者列入该公司 admins 名单。
// 只放通管理后台（订单/商品/客户/ERP 对接），不改定价档位；dbClean 等系统级功能不放通。
async function isCompanyAdminOpenid(openid) {
  if (!openid) return false;
  try {
    const a = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
    if ((a.data || []).length > 0) return true;
    const b = await db.collection('customers').where({ admins: openid }).limit(1).get();
    return (b.data || []).length > 0;
  } catch (e) { return false; }
}
async function resolveIsAdmin(openid) {
  if (await isCompanyAdminOpenid(openid)) return true; // v1.5.99 公司管理员放通管理后台
  if (!openid) return false;
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
      db.collection('users').where({ openid: openid }).field({ role: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.role === 'admin');
    return hit(a.data) || hit(b.data);
  } catch (e) { return false; }
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未获取到 openid' };
  const isAdmin = await resolveIsAdmin(OPENID);
  // myOrdersSelf（v1.5.137）：真实管理员切到「经销商/工程商视角」时「我的订单」口径 ——
  // 必须排除管理员代客开的单（createdByAdmin=true，订单 _openid 记的是开单管理员），
  // 否则 65 张代客单会以「我的订单」+ 底部「我的」Tab 角标挂到管理员头上。
  // 随 pendingCounts 一次返回，切视角时 todos.recompute() 本地换算即可，不用重新打接口。
  const out = { success: true, isAdmin: isAdmin, myOrders: 0, myOrdersSelf: 0, quoteDraft: 0, adminOrders: 0, adminCert: 0 };

  // ① 本人未完成订单：待发货(pending) + 已发货(shipped) 还没收货的都算「待处理」
  //   口径与 getOrders 非管理员分支完全一致（v1.5.125 补齐）：
  //   自己下的单 ∪ 管理员代自己开的单（forCustomer.linkedOpenid）∪ 本人/本人为成员的公司档案下的单
  //   （forCustomer.customerId ∈ 我的档案）—— 少最后一项时角标会比列表少/多，点进去对不上。
  try {
    let myCids = [];
    try {
      const my = await db.collection('customers').where(_.or([
        { linkedOpenid: OPENID }, { members: OPENID }
      ])).field({ _id: true }).limit(100).get();
      myCids = (my.data || []).map((c) => c && c._id).filter(Boolean);
    } catch (e) { myCids = []; }
    const own = [{ _openid: OPENID }, { 'forCustomer.linkedOpenid': OPENID }];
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
        .field({ role: true }).limit(100).get();
      out.adminCert = (r.data || []).filter((u) => u && u.role !== 'admin').length;
    } catch (e) {}
  }
  return out;
};
