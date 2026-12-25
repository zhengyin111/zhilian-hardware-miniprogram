// cloudfunctions/getOrders/index.js
// 订单列表：普通用户只返回自己的订单；管理员返回全部订单（可按状态过滤）。
// 管理员判定：users.role === 'admin'（v1.5.105 adminWhitelist 白名单机制已退役）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 客户档案匹配键：公司 + 姓名归一化（去空格、转小写）。
// 代客单里的 forCustomer 是**下单那一刻的快照**，管理员之后改了档案名也必须能对上，
// 所以按「公司+姓名」匹配而不是按 id（快照里没有档案 id）。
function custKey(company, name) {
  const one = function (s) {
    return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, '');
  };
  return one(company) + '|' + one(name);
}

// 注册用户身份名（未关联客户档案的订单靠它认人）：
//   工程商认证名（users.company · users.realName）→ 注册名（微信昵称 userInfo.nickName）
// ⚠️ v1.0.71：以前只拼 company/realName，用户没填资料时整行留空 → 订单卡「客户」行直接消失，
//   管理员认不出这是谁的单。微信昵称是最后兜底，必须纳入（也因此要求「未获取微信名不允许下单」）。
// 与 getOrder 的 identityOf 完全同口径，改一处两边都要改。
function identityOf(u) {
  if (!u) return '';
  const cert = (u.company || '') + (u.realName ? ((u.company ? ' · ' : '') + u.realName) : '');
  return cert || ((u.userInfo && u.userInfo.nickName) || '');
}

// 分页扫全一个集合（云函数端单次 get 上限 100 条；skip 分页必须带 orderBy 才稳定）。
// 🚨 为什么需要它（2026-10-14 河南易光/易光网络事故）：客户档案解析原来是一把
//    `customers.limit(100)`，档案数超过 100 时排在后面的档案**静默消失**——
//    订单卡把普通单显示成「下单人微信名 + 未绑ERP · 不能开单」，而推送链路
//    （erpApi #239 定向查 linkedOpenid）早就找到了绑定，显示与实况两头打架。
//    cap 封顶防失控；扫不到的由调用方按「查不到」处理，绝不编造。
async function scanCollection(col, fieldObj, cap) {
  let out = [];
  const LIMIT = 100;
  for (let skip = 0; skip < cap; skip += LIMIT) {
    let q = col;
    if (fieldObj) q = q.field(fieldObj);
    const r = await q.orderBy('_id', 'asc').skip(skip).limit(LIMIT).get();
    const rows = r.data || [];
    out = out.concat(rows);
    if (rows.length < LIMIT) break;
  }
  return out;
}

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
  // ① 白名单：doc().get() 返回**对象**，老代码写 res.data[0] 恒 undefined —— 白名单从来没生效过。
  //    这里的 openids 是「掉档自救」的兜底：role 被任何路径写乱，白名单仍把他认成管理员。
  // ② users：_openid ∪ openid **双主键并集**。老档案只有业务字段 openid，
  //    只查 _openid 会把老管理员判成访客（本项目反复踩过的坑）。
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
      db.collection('users').where({ openid: openid }).field({ role: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.role === 'admin');
    return hit(a.data) || hit(b.data);
  } catch (e) { return false; }

}

// v1.6.60：平台管理员是**个人身份**（users.role==='admin'），由超管在成员管理逐个授予 / 取消。
// 🚨 不再按「公司 platformAdmin=true / 超管公司员工天然共享」判全站管理员：
//    取消某位员工的平台管理员后必须立刻失去全站订单 / 角标 / 后台入口；
//    普通公司创建者（仅 isCompanyAdminOpenid 命中）也绝不因此变成全站管理员。
async function isPlatformAdminUser(openid) {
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
// 全站订单口径 = 超管（isSuper / 登记在册）或平台管理员个人（users.role==='admin'）。
// 普通公司创建者/admins 只能看本人/本公司（与前端 showAdminEntries 完全同口径）。
async function resolveIsAdminSuper(openid) {
  if (!openid) return false;
  if (await isPlatformAdminUser(openid)) return true;
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    if (doc && Array.isArray(doc.openids) && doc.openids.indexOf(openid) >= 0) return true;
  } catch (e) {}
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ isSuper: true }).get(),
      db.collection('users').where({ openid: openid }).field({ isSuper: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.isSuper === true);
    if (hit(a.data) || hit(b.data)) return true;
  } catch (e) { /* 继续兜底 */ }
  // v1.6.11 补：系统里一个超管都没登记 → 老口径兜底：role==='admin' 视为超管
  try {
    try {
      const ps = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
      const pd = ps && ps.data; const pdoc = Array.isArray(pd) ? pd[0] : pd;
      if (pdoc && Array.isArray(pdoc.openids) && pdoc.openids.length > 0) return false;
    } catch (e2) {}
    const su = await db.collection('users').where({ isSuper: true }).limit(1).get().catch(function () { return null; });
    if (su && (su.data || []).length > 0) return false;
    const [a2, b2] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
      db.collection('users').where({ openid: openid }).field({ role: true }).get()
    ]);
    // v1.6.19：只有整个系统唯一 admin 才兜底成超管（多 admin 时员工不再全被当超管）
    const allA = await db.collection('users').where({ role: 'admin' }).field({ _openid: true, openid: true }).limit(50).get().catch(function () { return { data: [] }; });
    const ids = (allA.data || []).map(function (u) { return u && (u._openid || u.openid); }).filter(Boolean);
    if (ids.length === 1) return ids[0] === openid;
    // v1.6.60：公司级 platformAdmin 兜底已下线（平台管理员是个人身份，不再按公司认定超管）
    return false;
  } catch (e3) { return false; }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, isAdmin: false, list: [], errMsg: '未获取到 openid' };

  const ev = event || {};
  const status = ev.status || '';
  // ── 分页（2026-11-03，审计 P1-1）──
  // 🚨 原来是写死的 `.limit(100)`、没有 skip：第 101 单起**永远看不到**，
  //    而且没有任何提示 —— 管理员会以为老订单被删了。按日均十几单算，一个多月就会踩到。
  // 现在带 page（0 起）/ pageSize（默认 50、上限 100），返回 hasMore 供前端触底加载。
  // ⚠️ 不传 page 时行为与旧版一致（返回最近一页 50 条），老前端不会坏。
  const pageSize = Math.min(Math.max(Number(ev.pageSize) || 50, 1), 100);
  const page = Math.max(Number(ev.page) || 0, 0);
  // v1.5.125：真实管理员可主动切到「经销商视角」（前端 viewAsRole=dealer）。
  // 视角只降权（admin→顾客口径），不能提权：先按真实身份判管理员，再按视角降级。
  // 不降级的话「我的」角标按经销商口径算本人单（65），列表却仍返回全站管理单，两边对不上。
  const realAdmin = await resolveIsAdminSuper(OPENID);   // v1.6.11：仅超管 / 公司管理员
  const isAdmin = realAdmin && String(ev.viewAs || '') !== 'dealer';
  // ── 数据口径 = 身份，不再随入口收窄（2026-11-06 修正 v1.5.56 的过度收窄）──
  // 🚨 v1.5.56 曾按 scope=mine 把管理员的「我的订单」整个降成顾客口径（只回本人单、
  //    客户名解析成看单人自己、ERP 名置空）——但老板的真实需求只是**详情页不显示库存**。
  //    结果管理员在「我的订单」里看不到客户的单、客户名全变成自己的名字（v1.5.56 事故）。
  //    现在回正：列表数据一律按**身份**出（管理员=全站单+管理口径客户名/ERP 名），
  //    「我的订单 / 订单管理」的差异只保留在**详情页的库存显示**（前端入口参数控制）。
  //    ev.scope 兼容忽略：旧版前端传了也不收窄，行为与 v1.5.55 及之前一致。
  const adminView = isAdmin;

  // ── 查询条件 ──
  // 管理员：全部订单（可按 status 过滤）。
  // 普通用户：**自己的单 + 别人代自己开的单**。
  //   🚨 代客单的 _openid 记的是「开单的管理员」（见 createOrder 第 192 行），
  //   只按 `_openid = 我` 过滤会让客户永远看不到自己的单（列表空、详情打不开）。
  //   这里把代客单的两条线索一并纳入（仍严格限定在本人，前端传什么都越不过去）：
  //     ① forCustomer.linkedOpenid = 我   —— 新单建单时随快照写入，最直接
  //     ② forCustomer.customerId ∈ 我关联的客户档案 _id —— 老单没有 ①，靠档案反查兜底
  const ands = [];
  // 我关联的客户档案（合并建档那一份）：非管理员解析「本人」客户名用。
  // 复用可见性认领那一次定向查询（where linkedOpenid = 我），不多花 RTT。
  let myArchive = null;
  // v1.5.138：公司范围（档案 id + 全部成员 openid）—— 公司内每个人都能看到公司所有订单。
  let companyScope = { archiveIds: [], primaryIds: [], memberOpenids: [OPENID] };
  if (!adminView) {
    let myCids = [];
    try {
      // 🚨 多成员公司：本人是某档案的主账号或成员，都算「我的公司」，其全部订单（含同事下的、管理员代开的）都可见
      const my = await db.collection('customers').where(db.command.or([
        { linkedOpenid: OPENID }, { ownerOpenid: OPENID }, { members: OPENID }
      ])).limit(100).get();
      const crows = my.data || [];
      myCids = crows.map(function (c) { return c._id; }).filter(Boolean);
      myArchive = crows[0] || null;
      const oids = [OPENID];
      const primaryIds = [];
      crows.forEach(function (c) {
        if (!c) return;
        if (c._id && (c.linkedOpenid === OPENID || c.ownerOpenid === OPENID)) primaryIds.push(c._id);
        [c.linkedOpenid, c.ownerOpenid].concat(Array.isArray(c.members) ? c.members : []).forEach(function (o) {
          if (o && oids.indexOf(o) < 0) oids.push(o);
        });
      });
      companyScope = { archiveIds: myCids.slice(), primaryIds: primaryIds, memberOpenids: oids };
    } catch (e) { myCids = []; }
    const own = [{ _openid: OPENID }, { 'forCustomer.linkedOpenid': OPENID }];
    // v1.5.138：公司内同事的普通单（_openid = 同事）/ 同事的代客单也属于「公司订单」
    if (companyScope.memberOpenids.length) {
      own.push({ _openid: db.command.in(companyScope.memberOpenids) });
      own.push({ 'forCustomer.linkedOpenid': db.command.in(companyScope.memberOpenids) });
    }
    if (myCids.length) own.push({ 'forCustomer.customerId': db.command.in(myCids) });
    ands.push(db.command.or(own));
    // v1.5.137：真实管理员切到「经销商/工程商视角」的「我的订单」——
    // 排除管理员代客开的单（createdByAdmin=true，_openid 记的是开单管理员）。
    // 代客单属于客户（客户通过 forCustomer 认领），不该算成管理员本人的订单，
    // 否则切到工程商视角后「我的订单」仍是 65 张客户单（与 pendingCounts.myOrdersSelf 同口径）。
    // ⚠️ 只在该场景生效：普通顾客/工程商照样能看到管理员代自己开的单（createdByAdmin=true）。
    if (realAdmin) ands.push({ createdByAdmin: db.command.neq(true) });
  }
  if (status) ands.push({ status: status });
  const where = !ands.length ? {} : (ands.length === 1 ? ands[0] : db.command.and(ands));

  try {
    // 🚨 次级排序必须带 _id：同一天/同一批写入的订单 createdAt 可能完全相等
    //    （serverDate 精度 + 批量导入），只按 createdAt 排时并列行的先后不确定，
    //    翻页会在边界上重复或漏单 —— 表现就是「第 2 页少了几单」。
    const res = await db
      .collection('orders')
      .where(where)
      .orderBy('createdAt', 'desc')
      .orderBy('_id', 'desc')
      .skip(page * pageSize)
      .limit(pageSize)
      .get();
    const rows = res.data || [];
    // 总数与待办角标只在第一页算一次（count 是全表统计，翻页时每次都算会白吃一次往返）
    let total = -1;
    let counts = null;
    if (page === 0) {
      try { total = (await db.collection('orders').where(where).count()).total || 0; } catch (e) { total = -1; }
      // 🚨 待办角标必须由云端算全量：分页之后前端只有前 50 条，
      //    本地统计会严重少算（「待开单 3」其实有 30 张），比没有角标更误导。
      //    `neq('synced')` 在 MongoDB 里也匹配「字段不存在」—— 正是历史单的状态。
      if (adminView) {
        try {
          const [cBill, cShip] = await Promise.all([
            db.collection('orders').where({ erpStatus: db.command.neq('synced') }).count(),
            db.collection('orders').where({ status: 'pending' }).count()
          ]);
          counts = { waitBill: cBill.total || 0, waitShip: cShip.total || 0 };
        } catch (e) { counts = null; }
      }
    }
    // 关键：数据库文档主键是 _id，但前端列表/详情/发货全程用 orderId 字段取 id、传参、查详情。
    // 云端订单文档没有 orderId 字段，会导致列表卡片 data-id 为 undefined、点不进订单、发货落空。
    // 这里把 _id 显式映射为 orderId，云端与本地演示订单（本来就带 orderId）两条路都对齐。
    //
    // 开单状态（erpStatus）原样带回，订单列表要同时展示「开单状态 + 发货状态」两个维度：
    //   待开单 = 未开单（erpStatus !== 'synced'），已开单 = erpStatus === 'synced'
    // 顺手把 subtotal / billDiscount 一起给前端，列表能直接显示折后金额与折扣。
    // ── 下单人资料 ── 管理员看全部订单时需要知道「这是谁的单」。
    // 身份显示口径（v1.0.71，与 getOrder 一致）：
    //   客户档案备注名 → 档案「公司·姓名」→ 代客单快照 → 工程商认证名（公司·姓名）→ 注册名（微信昵称）
    // ⚠️ 未关联客户档案的订单**也必须显示**，不能因为用户没建档/没填公司就整行留空。
    const opens = [...new Set(rows.map(o => o._openid).filter(Boolean))];
    const ownerMap = {};
    // 非管理员（顾客）视角：只解析「本人」—— 自己下的普通单也要有客户名。
    // 🚨 曾经整个解析都包在 if (isAdmin) 里 → 顾客看自己的单 customerText 恒为空，
    //    列表卡片直接显示「未获取客户名」（2026-10-14 河南易光事故：已合并建档，
    //    本应显示档案名）。隐私红线：只按 OPENID 定向查「我」，绝不扫全表、不带出别人数据。
    // 🚨 v1.3.22 顾客端客户名口径（老板定）：显示「本人注册身份」（公司·姓名 → 微信昵称），
    //    **不抓取管理侧匹配的 ERP 名/档案名**。顾客可见的订单只有两种——本人下的普通单、
    //    管理员代本人开的代客单（可见性由 forCustomer 认领保证）——两种的「客户」都是本人，
    //    所以 myIdentity 对非管理员视角的**每一张单**都适用；本人没填资料才回落到订单自身数据。
    let myIdentity = '';
    if (!adminView) {
      try {
        const mu = await db.collection('users').where({ _openid: OPENID })
          .field({ company: true, realName: true, userInfo: true }).get();
        myIdentity = identityOf((mu.data || [])[0]);
      } catch (e) { myIdentity = ''; }
    }
    if (adminView && opens.length) {
      try {
        const us = await db.collection('users').where({ _openid: db.command.in(opens.slice(0, 100)) })
          .field({ _openid: true, company: true, realName: true, userInfo: true }).get();
        (us.data || []).forEach(u => {
          ownerMap[u._openid] = identityOf(u);
        });
      } catch (e) { /* users 读不到时留空，不影响列表 */ }
    } else if (!adminView && opens.length) {
      // v1.5.138：公司内看同事的订单时，解析「实际下单人」的注册身份（只查可见订单涉及的下单人）
      try {
        const others = opens.filter(function (o) { return o && o !== OPENID; });
        if (others.length) {
          const us = await db.collection('users').where({ _openid: db.command.in(others.slice(0, 100)) })
            .field({ _openid: true, company: true, realName: true, userInfo: true }).get();
          (us.data || []).forEach(u => {
            ownerMap[u._openid] = identityOf(u);
          });
        }
      } catch (e) { /* 同上 */ }
    }
    // ── 客户档案（管理员维护的 CRM）──
    // 客户名以**档案**为准：管理员可能改过名（备注名 alias 优先），注册用户自己填的资料只作兜底。
    // 顺带带出档案绑定的 ERP 客户名，管理员开单前能一眼核对「这张单对应 ERP 里哪家客户」。
    let custByLinked = {};   // linkedOpenid → 档案（客户已注册小程序并被关联）
    let custByKey = {};      // 公司|姓名 → 档案（代客单快照匹配）
    let erpCustByOpenid = {}; // openid → erpCustomers 映射（与开单 pushOrder 同源，兜底 ERP 公司名）
    if (adminView) {
      // 🚨 分页扫全（2026-10-14 修）：原来是 customers.limit(100) 一把梭 ——
      //    档案数超过 100 时排在后面的档案静默消失，普通单解析不到下单人关联的档案，
      //    订单卡显示成「下单人微信名 + 未绑ERP · 不能开单」；而推送链路（erpApi #239）
      //    定向查询早就找到了绑定 ⇒ 显示与实况两头打架（河南易光/易光网络事故）。
      //    orderBy('_id','asc') 保证 skip 分页稳定；field 只取必要字段，控制 3 秒预算。
      try {
        const cs = await scanCollection(db.collection('customers'), {
          linkedOpenid: true, company: true, name: true, alias: true, erpName: true, erpBtypeid: true
        }, 1000);
        cs.forEach(c => {
          if (c.linkedOpenid) custByLinked[c.linkedOpenid] = c;
          custByKey[custKey(c.company, c.name)] = c;
        });
      } catch (e) {
        // 档案集合未建 / 读不到：退回原有显示方式，绝不影响订单列表本身
      }
      try {
        const em = await scanCollection(db.collection('erpCustomers'), { _openid: true, erpName: true }, 1000);
        em.forEach(m => { if (m._openid) erpCustByOpenid[m._openid] = m; });
      } catch (e) {
        // erpCustomers 未建：ERP 公司名按档案兜底，不影响列表
      }
    }

    return {
      success: true,
      isAdmin: isAdmin,
      // 分页元信息：前端据此决定「还有没有下一页」。
      // hasMore 用「本页满员」判断而不是 total，是因为 total 只在第 0 页算过一次。
      page: page,
      pageSize: pageSize,
      hasMore: rows.length >= pageSize,
      total: total,          // -1 = 本页没算（翻页时不再重复统计全表）
      counts: counts,        // { waitBill, waitShip }，仅管理员且仅第一页
      list: rows.map(o => {
        const fc = o.forCustomer || null;
        // 本人自己下的单（仅顾客视角有意义）：顾客看自己的普通单也要显示客户名
        const mine = !adminView && !fc && o._openid === OPENID;
        // 代客单：严格只按快照里的公司+姓名找档案（管理员改过名也能对上）；
        //   ⚠️ 绝不回落 custByLinked[o._openid] —— 那张表是以「订单归属人 = 管理员」的 openid 查的，
        //   会命中管理员自己关联的档案，把代客单的客户显示成管理员（即「提交后客户变了」的根因 #240）。
        // 普通单（管理员）：下单人关联的档案；普通单（本人）：我关联的档案（合并建档那一份）。
        const doc = fc ? (custByKey[custKey(fc.company, fc.name)] || null)
          : (adminView ? (custByLinked[o._openid] || null) : (mine ? myArchive : null));
        // 显示优先级分角色（v1.3.22 老板定）：
        //   管理员：档案备注名 → 档案「公司 · 姓名」→ 代客单快照 → 下单人资料（要核对开单对象）
        //   顾客端：本人注册身份（公司·姓名 → 微信昵称）→ 代客单快照 → 档案名兜底
        //   （顾客端的「客户」就是本人，展示本人注册身份；管理侧匹配来的档案名/ERP名不往上摆）
        const archiveText = doc
          ? (doc.alias || ((doc.company || '') + (doc.name ? ' · ' + doc.name : '')))
          : '';
        // 代客快照身份：ERP 名 / 横幅名优先，其次「公司 · 姓名/昵称」，最后手机号。
        // 早期只拼 company + name，注册客户没填姓名时快照为空 → 管理列表显示成开单管理员。
        const fcText = fc ? (fc.title || fc.erpName ||
          ((fc.company || '') + (fc.name || fc.nick ? ' · ' + (fc.name || fc.nick) : '')) || fc.phone || '') : '';
        // v1.5.138：公司内同事下的单，显示实际下单人（同事）的注册身份，不冒用看单人自己的名字
        const isColleagueOrder = !adminView && !!(o._openid && o._openid !== OPENID
          && companyScope.memberOpenids.indexOf(o._openid) >= 0);
        // 本人下单 / 管理员代本人（或本人为主账号的档案）开的单 → 显示本人注册身份；
        // 公司成员看管理员代公司开的单（自己不是主账号）→ 回落订单快照，不冒看单人名字。
        const fcOwn = !!(fc && (fc.linkedOpenid === OPENID
          || (fc.customerId && companyScope.primaryIds.indexOf(String(fc.customerId)) >= 0)));
        const asSelfOrder = !adminView && (o._openid === OPENID || fcOwn);
        const ownerText = adminView
          ? (ownerMap[o._openid] || '')
          : (isColleagueOrder ? (ownerMap[o._openid] || '') : (asSelfOrder ? myIdentity : ''));
        const mapErp = (!fc && adminView && erpCustByOpenid[o._openid]) ? erpCustByOpenid[o._openid] : null;
        // 顾客端客户名：本人注册身份优先；本人没填资料时才回落到订单自身数据（快照/档案名）
        const custText = adminView
          ? (archiveText || fcText || (fc ? '客户（资料未填）' : ownerText))
          : (ownerText || fcText || archiveText);
        return {
          ...o,
          orderId: o._id,
          // 内部推送凭据不外发（erpApi 靠它认定内部调用；虽然只对本人这一单有效，
          // 但没有任何前端逻辑需要它，留在返回体里只是白送一个可用凭据）
          erpPushToken: '',
          erpStatus: o.erpStatus || '',
          erpBillNo: o.erpBillNo || '',
          erpError: o.erpError || '',
          subtotal: o.subtotal != null ? o.subtotal : o.total,
          billDiscount: o.billDiscount != null ? o.billDiscount : 1,
          customerText: custText,
          // 代客单优先用快照/档案里的客户 ERP 名；绝对不用 erpCustByOpenid[o._openid]（那是管理员的映射）。
          // erpBtypeid 兜底（erpBoundOf 口径：编号/名称/代码任一有值即算已绑定）：
          // 档案只编了号没写 ERP 名时，用档案名顶上去，别把「已绑定」误判成「未绑ERP」。
          // 🚨 v1.3.22：ERP 客户名是管理侧核对字段，**仅管理员可见**——顾客端一律置空，
          //    绝不把管理侧匹配到的 ERP 名透给顾客（老板原话：用户端应显示本人注册名，不抓ERP名）。
          customerErp: adminView
            ? ((doc && (doc.erpName || (doc.erpBtypeid ? archiveText : '')))
              || (fc && fc.erpName) || (mapErp && mapErp.erpName) || '')
            : '',
          // 是否已关联客户（v1.0.72）：命中客户档案，或代客开单选过客户 → 已关联（订单卡显示绿色）；
          // 只靠「下单人自己填的资料/微信昵称」认人的 → 未关联（黄色），提醒管理员去建档关联。
          // ⚠️ 这个标记必须由云端给出：前端只看 customerText 有没有值，会把「微信昵称兜底」误判成已关联。
          customerLinked: !!(doc || fc)
        };
      })
    };
  } catch (e) {
    // orders 集合尚未创建（未跑 initData）时返回空列表，避免页面直接报错
    return { success: true, isAdmin: isAdmin, list: [], errMsg: e.message || '查询失败' };
  }
};
