// cloudfunctions/createOrder/index.js
// 下单：服务端按账号授权重算单价（防前端篡改），写入 orders 集合。
// items 结构：[{ productId, unit, quantity, model, ... }]，其中 unit 为产品单位（台/个/条…）
const cloud = require('wx-server-sdk');
const crypto = require('crypto');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

function pad2(n) { return String(n).padStart(2, '0'); }

/* ---------------- 订单编号分配 ---------------- */
// 格式：BJ + YYYYMMDD + 当日 4 位流水号（如 BJ202610130001）。全项目**只有这里**生成订单号。
//
// 🚨 为什么必须重写（原来是 `count(当日单数) + 1`）——两个独立缺陷，都会造成重号：
//   ① **删单后复用号**（无需并发，纯逻辑错）：当日 001~005 共 5 单，删掉 003 后条数变 4，
//      下一单算出 005 —— 与已存在的 005 直接撞号。deleteOrder 走的是硬删除
//      `doc(orderId).remove()`，所以这个坑一直存在。**用户实测到的「开单时编号相同」多半是它。**
//   ② **并发竞态**：两个请求同时 count 到同一个 N，双方都算 N+1 → 同号。竞态窗口是
//      「count 返回到 add 完成」之间（几十~几百 ms）。多人同时下单会明显放大；单人连点两下
//      提交、或「报价单转订单」与手动下单并行，同样会命中。
//   ⚠️ 用户问的「多人同时下单会不会更严重」——会，而且窗口比想象的大：count 是聚合查询，
//      在 ERP/云库忙的时候单次要几十毫秒以上，多人抢同一秒提交时几乎必然撞。
//
// 修法：用「_id 唯一」做**原子占位**。云开发里 `add` 指定一个已存在的 _id 必然失败，
//   这是不需要事务就能拿到的原子互斥原语：先从「当日已用序号的最大值 + 1」起找空号，
//   再以 _id = 该单号 去 orderNoSeq 里抢位，**抢到才把号交出去**。并发的另一方抢同一个
//   _id 必然抛错 → 顺延下一个号，天然不重号。
const ORDER_NO_SEQ_COLL = 'orderNoSeq';
const MAX_DAILY_SEQ = 9999;

async function ensureSeqColl() {
  try { await db.createCollection(ORDER_NO_SEQ_COLL); } catch (e) { /* 已存在 */ }
}

// 当日已用到的最大序号。
// 🚩 必须回 orders 里捞**最大值**而不是条数：历史单（本次改动之前开的）没有 orderNoSeq
//    记录，只看条数/只看占位表会让上线后的第一单从 0001 重来，撞上今天已经开出去的单。
async function maxSeqOfDay(prefix) {
  const col = db.collection('orders');
  let max = 0;
  try {
    const top = await col
      .where({ orderNo: db.RegExp({ regexp: '^' + prefix, options: 'i' }) })
      .orderBy('orderNo', 'desc').limit(1).get();
    const cur = (top.data[0] && top.data[0].orderNo) || '';
    const m = String(cur).slice(prefix.length).match(/^(\d+)$/);
    if (m) max = parseInt(m[1], 10) || 0;
  } catch (e) { /* 查不到就当 0 */ }
  // 兜底：至少不小于当日单数（防 orderBy 结果异常时倒退）
  try {
    const c = await col.where({ orderNo: db.RegExp({ regexp: '^' + prefix, options: 'i' }) }).count();
    if ((c.total || 0) > max) max = c.total || 0;
  } catch (e) { /* 忽略 */ }
  return max;
}

// 原子领号：返回一个确定没被别人用掉的单号。失败（当日 4 位号用尽）抛业务错。
async function claimOrderNo(prefix) {
  await ensureSeqColl();
  const start = (await maxSeqOfDay(prefix)) + 1;
  for (let n = start; n <= MAX_DAILY_SEQ; n++) {
    const no = prefix + String(n).padStart(4, '0');
    // 历史单不在 orderNoSeq 里，得回 orders 查一次（本次改动之前的单全靠这一步避开）
    let taken = false;
    try {
      taken = ((await db.collection('orders').where({ orderNo: no }).count()).total || 0) > 0;
    } catch (e) { taken = false; }
    if (taken) continue;
    // 原子抢位：并发的另一方 add 同一个 _id 必然失败 → 它顺延，我拿到这个号
    try {
      await db.collection(ORDER_NO_SEQ_COLL).add({ data: { _id: no, seq: n, at: Date.now() } });
      return no;
    } catch (e) { continue; }
  }
  throw new Error('当日订单号已用尽（超过 ' + MAX_DAILY_SEQ + ' 单），请联系管理员');
}

// 插入后自检 + 自愈：确认这个号在 orders 里只有我这一张单。
// 理论上前面的原子占位已经保证唯一，这里是最后一道保险——兜住「占位原语在环境里行为不同」
// 以及「库里本来就存在的历史重号」。撞号时**只改自己**（不动对方那张单），绝不留下两张同号单。
// ⚠️ 必须在下发 ERP 开单/推送之前跑完：否则推送出去的单号会和最终落库的不一致。
async function ensureUniqueOrderNo(orderId, orderNo, prefix) {
  for (let i = 0; i < 3; i++) {
    let cnt = 0;
    try { cnt = (await db.collection('orders').where({ orderNo: orderNo }).count()).total || 0; }
    catch (e) { return orderNo; }
    if (cnt <= 1) return orderNo;
    try {
      const fresh = await claimOrderNo(prefix);
      await db.collection('orders').doc(orderId).update({ data: { orderNo: fresh } });
      orderNo = fresh;
    } catch (e) { return orderNo; }
  }
  return orderNo;
}

/* ---------------- 同公司多成员授权聚合（v1.5.1） ---------------- */
// 代客开单时，公司档案（customers）可由多位微信用户共用：ownerOpenid=主账号，
// members=成员 openid 数组（含主账号）。取「同公司最高权限」：members 每位注册用户的
// pricesAuthorized 取并集（wholesale/dealer 任一为 true 即 true；dealerBrands 取并集），
// role 取最高者；档案预设 perm（管理员在客户管理直接给公司开的价）作为基础权限一并并入。
// 任何来源都拿不到授权 → 返回 null（零售价，绝不借用管理员授权价）。
const COMPANY_AUTH_ROLE_RANK = { admin: 4, dealer: 3, wholesaler: 2, registered: 1, visitor: 0 };
async function aggregateCompanyAuth(cust) {
  const openids = Array.isArray(cust.members) ? cust.members.slice() : [];
  if (cust.linkedOpenid && openids.indexOf(cust.linkedOpenid) < 0) openids.push(cust.linkedOpenid);
  const agg = { wholesale: false, dealer: false, dealerBrands: [], any: false, roleRank: 0 };
  const bump = function (pa, role) {
    if (!pa || typeof pa !== 'object') return;
    if (pa.wholesale) agg.wholesale = true;
    if (pa.dealer) agg.dealer = true;
    if (Array.isArray(pa.dealerBrands)) agg.dealerBrands = agg.dealerBrands.concat(pa.dealerBrands);
    const r = role || 'visitor';
    const rank = COMPANY_AUTH_ROLE_RANK[r] || 0;
    if (rank > agg.roleRank) agg.roleRank = rank;
    agg.any = true;
  };
  // 成员用户权限（上限保护：一次最多聚合 50 位，同公司极少超额；超限只取前 50 位）
  if (openids.length) {
    const capped = openids.slice(0, 50);
    try {
      const us = (await db.collection('users').where(_.or(capped.map(function (o) { return { _openid: o }; }))).get()).data || [];
      for (const uu of us) bump(uu.pricesAuthorized, uu.role);
    } catch (e) { /* 查不到成员不阻断，继续看档案 perm */ }
  }
  // 档案预设 perm（管理员直接给公司开的价）—— 与成员权限取并集
  const pr = cust.perm || {};
  if (pr.role || pr.wholesale || (pr.dealerBrands || []).length) {
    bump({
      wholesale: !!pr.wholesale || pr.role === 'dealer' || pr.role === 'wholesaler',
      dealer: pr.role === 'dealer',
      dealerBrands: pr.dealerBrands || []
    }, pr.role);
  }
  if (!agg.any) return null;   // 任何来源都没有 → 零售价
  agg.dealerBrands = Array.from(new Set(agg.dealerBrands));
  const roleName = Object.keys(COMPANY_AUTH_ROLE_RANK).find(function (k) { return COMPANY_AUTH_ROLE_RANK[k] === agg.roleRank; }) || 'visitor';
  return { role: roleName, pricesAuthorized: { wholesale: agg.wholesale, dealer: agg.dealer, dealerBrands: agg.dealerBrands } };
}

/* ---------------- 下单人身份（双主键并集，取最高） ---------------- */
// 🚨 两条铁律，改之前先看这里：
//   ① users 在本项目有**两套主键**：云函数写的档案带 _openid，早期手工/脚本写的只有业务字段 openid。
//      只查一个必然漏人（漏了 → 判成访客 → 少算折扣，顾客被多收钱）。
//   ② 同一人可能同时存在多条档案（一条 admin、一条 visitor）。必须取**最高角色**，
//      绝不能 data[0] —— 取到 admin 那条会让 `me.role !== 'admin'` 失守（普通用户拿到代客开单），
//      取到 visitor 那条会让折扣/授权整段消失。
//   授权（pricesAuthorized）取**并集**而不是跟随最高角色那条：两条档案里可能只有一条挂了价目授权，
//   按最高角色取会把它丢掉 —— 顾客少折扣的另一种成因。
const ROLE_RANK = { admin: 4, dealer: 3, wholesaler: 2, registered: 1, visitor: 0 };
async function loadBuyer(usersCol, openid) {
  if (!openid) return {};
  let docs = [];
  try {
    const [a, b] = await Promise.all([
      usersCol.where({ _openid: openid }).get(),
      usersCol.where({ openid: openid }).get()
    ]);
    const seen = {};
    (a.data || []).concat(b.data || []).forEach(function (u) {
      if (u && u._id && !seen[u._id]) { seen[u._id] = 1; docs.push(u); }
    });
  } catch (e) {
    return {};   // 读不到 = 访客态（零售价），绝不放宽授权
  }
  if (!docs.length) return {};

  const sorted = docs.slice().sort(function (x, y) {
    return (ROLE_RANK[y.role] || 0) - (ROLE_RANK[x.role] || 0);
  });
  const best = sorted[0];

  const merged = { wholesale: false, dealer: false, dealerBrands: [] };
  docs.forEach(function (u) {
    const pa = u.pricesAuthorized || {};
    if (pa.wholesale) merged.wholesale = true;
    if (pa.dealer) merged.dealer = true;
    if (Array.isArray(pa.dealerBrands)) merged.dealerBrands = merged.dealerBrands.concat(pa.dealerBrands);
    if (pa.showStock) merged.showStock = true;
  });
  merged.dealerBrands = Array.from(new Set(merged.dealerBrands));

  // 昵称：最高角色那条可能没填资料，取任一条有昵称的（门禁只问「有没有名字」）
  let userInfo = (best.userInfo && best.userInfo.nickName) ? best.userInfo : null;
  if (!userInfo) {
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].userInfo && sorted[i].userInfo.nickName) { userInfo = sorted[i].userInfo; break; }
    }
  }
  return Object.assign({}, best, {
    role: best.role || 'visitor',
    pricesAuthorized: merged,
    userInfo: userInfo
  });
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

// v1.6.11：超管（平台所有者）= users.isSuper===true 或 config.platformSuper.openids 含本人。
// 只有超管享受 role='admin' 的全品牌直通价；普通 admin 档按 pricesAuthorized 计价。
async function isSuperOpenid(openid) {
  if (!openid) return false;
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
  // v1.6.11 补：系统里一个超管都没登记 → 老口径兜底（role==='admin' 视为超管）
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
    const allA = await db.collection('users').where({ role: 'admin' }).field({ _openid: true }).limit(50).get().catch(function () { return { data: [] }; });
    const ids = (allA.data || []).map(function (u) { return u && u._openid; }).filter(Boolean);
    if (ids.length === 1) return ids[0] === openid;
    if (ids.indexOf(openid) < 0) return false;
    // v1.6.60：公司级 platformAdmin 兜底已下线（平台管理员是个人身份，不再按公司认定超管）
    return false;
  } catch (e3) { return false; }
}
exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  // 🚨 2026-11-03 安全修复（审计第 2 条）：原来写成
  //      `const callerOpenid = (event && event._callerOpenid) || OPENID || '　'`
  //    —— event 由客户端完全控制，而且**排在真实的 OPENID 前面**。
  //    任何登录用户传一个别人的 openid，就能：
  //      ① 以别人的身份下单（订单归属、可查性全错）；
  //      ② 按别人的价目档取价（经销商价 / 成本价）；
  //      ③ 让「未获取微信名不允许下单」这道门禁查的是别人。
  //
  //    正确顺序：**真实 OPENID 永远优先**。客户端调用时 OPENID 必然非空，event 里写什么都不作数；
  //    只有云函数间调用（报价单转单等，此时 OPENID 为空）才允许透传 _callerOpenid。
  //    ⚠️ 不要反过来写「event 优先、为空再取 OPENID」——那就是本次要修的那个漏洞。
  const callerOpenid = OPENID || String((event && event._callerOpenid) || '').trim();
  if (!callerOpenid) return { success: false, errMsg: '未登录，无法下单' };
  const { items, shipTo, remark } = event;
  if (!items || !items.length) return { success: false, errMsg: '空订单' };

  // ── 幂等：同一个 requestId 只允许建一张单（2026-11-03，审计 P1-5）──
  // 🚨 场景很具体：云函数已经把单写进库了，但客户端 3 秒上限先到，
  //    页面走 catch 显示「下单失败」；用户点重试 → 又建一张。两张单、两次 ERP 开单、两次通知。
  //    前端在进入确认页时生成 requestId 并重复使用，这里按 (下单人 + requestId) 查一次。
  //    并发下的极小窗口（两个请求同时查不到）不再加锁：能覆盖的正是「超时后重试」这个主场景。
  const requestId = String((event && event.requestId) || '').slice(0, 64);
  if (requestId) {
    try {
      const dup = await db.collection('orders')
        .where({ _openid: callerOpenid, requestId: requestId })
        .limit(1).get();
      const hit = (dup.data || [])[0];
      if (hit) {
        // 直接返回已建好的那张单：前端拿到同样的 orderId，体验上与首次成功一致
        return { success: true, orderId: hit._id, orderNo: hit.orderNo || '', duplicate: true };
      }
    } catch (e) { /* 查重失败不阻断下单：宁可多建一张，也不能让用户下不了单 */ }
  }

  const usersCol = db.collection('users');
  // ── 下单人身份：双主键并集，取最高角色 + 授权并集 ──────────────────
  // 🚨 原来 `where({_openid}).get().data[0]` 两个坑一起踩：
  //    ① 只查 _openid：只有业务字段 openid 的老档案（历史上确实存在）永远查不到 → 判成访客；
  //    ② data[0] 无序：同一人两条档案（一条 admin、一条 visitor）谁在前面全看运气。
  //       命中 visitor 时顾客被少算折扣（多收钱）；命中 admin 时
  //       `me.role !== 'admin'` 拦不住 → **普通用户能拿到「代客开单」能力**。
  const me = await loadBuyer(usersCol, callerOpenid);
  // ── 身份门禁：未获取微信名不允许下单 ─────────────────────────────
  // 订单卡/详情上的客户身份链是「备注名 → 工程商认证名 → 注册名（微信昵称）」，
  // 微信昵称是最后兜底。昵称都拿不到 = 管理员在订单管理里认不出这张单属于谁、也没法对账，
  // 所以直接拦在写库之前（管理员代客开单同样要求：下单人身份不能是空的）。
  const myNick = (me && me.userInfo && me.userInfo.nickName) || '';
  if (!myNick) {
    return {
      success: false,
      needProfile: true,
      errMsg: '未获取到微信昵称，暂时无法下单。请到「我的 → 编辑资料」填写微信昵称后再试。'
    };
  }
  // ── 管理员代客开单 ─────────────────────────────────────────────
  // 仅管理员可带 forCustomer（客户档案快照）。价格口径取「客户档案关联的注册用户」的授权：
  //   · 已关联 → 按该用户的授权取价（与客户自己下单完全一致，对账口径统一）
  //   · 未关联 → 按零售价（客户没注册过，没有授权记录，**绝不能借用管理员的授权价**）
  // 订单 _openid 仍是管理员（订单归属与权限控制不动），客户信息以 forCustomer 快照展示。
  let forCustomer = null;
  let authSource = me; // 授权来源：默认下单人自己（普通单）
  // ── 普通用户所属公司快照（多成员公司）───────────────────────────
  // 若本人是某公司的主账号或成员，把公司档案快照进 forCustomer，使「同公司成员下的单 /
  // 管理员代开的单」彼此都能在「我的订单」看到（可见性按 members 认领）。
  // 管理员代客开单走下方 event.forCustomer 分支，本块对管理员跳过。
  if (!me || (me.role !== 'admin' && !(await isCompanyAdminOpenid(OPENID)))) {
    try {
      const comp = (await db.collection('customers').where(db.command.or([
        { linkedOpenid: callerOpenid }, { members: callerOpenid }
      ])).limit(1).get()).data[0];
      if (comp) {
        forCustomer = {
          customerId: comp._id,
          company: comp.company || '', name: comp.name || '',
          phone: comp.phone || '', address: comp.address || '',
          erpBtypeid: comp.erpBtypeid || '', erpName: comp.erpName || '',
          erpEtypeid: comp.erpEtypeid || '', erpEtypeName: comp.erpEtypeName || '',
          linkedOpenid: comp.linkedOpenid || ''
        };
      }
    } catch (e) { /* 查不到公司不影响下单 */ }
  }
  if (event.forCustomer && event.forCustomer.customerId) {
    if (!me || (me.role !== 'admin' && !(await isCompanyAdminOpenid(OPENID)))) return { success: false, errMsg: '仅管理员可代客开单' };
    const c = (await db.collection('customers').doc(event.forCustomer.customerId).get()
      .catch(() => null));
    const cust = c && c.data;
    if (!cust) return { success: false, errMsg: '所选客户档案不存在' };
    // ── ERP 绑定双源兜底（根因修复 #238）──
    // 客户 ERP 绑定可能落在两处：
    //   ① customers.erpBtypeid/erpName（「客户管理」直接绑，或 erpSync 反向写回）
    //   ② erpCustomers[linkedOpenid]（合并建档 syncMapFromProfile / 「ERP 对接」按 openid 写入）
    // 列表判定 erpBoundOf 两边认，但开单链路此前只读 ①，于是出现「明明显示已绑定、却开不了单」。
    // 这里以 ① 为主，缺失时回落 ②；并把 erpName 一并带进快照（订单展示/核对公司名用）。
    let erpBtypeid = cust.erpBtypeid || '';
    let erpName = cust.erpName || '';
    // 经手人（业绩归属）也一起快照：绑定 ERP 客户时从 ERP 档案读回来的那位业务员。
    // 🚨 必须在建单这一刻冻结 —— 之后管理员若改了客户绑定，老单的业绩归属不能跟着变，
    //    否则上月已开的单会在对账时莫名其妙换人。
    let erpEtypeid = cust.erpEtypeid || '';
    let erpEtypeName = cust.erpEtypeName || '';
    const lu = cust.linkedOpenid ? (await usersCol.where({ _openid: cust.linkedOpenid }).get()).data[0] : null;
    if ((!erpBtypeid || !erpEtypeid) && lu) {
      const em = (await db.collection('erpCustomers').where({ _openid: lu._openid }).get()).data[0];
      if (em) {
        erpBtypeid = erpBtypeid || em.btypeid || '';
        erpName = erpName || em.erpName || '';
        erpEtypeid = erpEtypeid || em.erpEtypeid || '';
        erpEtypeName = erpEtypeName || em.erpEtypeName || '';
      }
    }
    forCustomer = {
      customerId: event.forCustomer.customerId,
      // 客户身份必须冻结在订单上。注册客户可能只有微信昵称、档案里没有姓名，
      // 早期版本只取 cust.name → 快照为空 → getOrder 回落到下单人（管理员）资料，
      // 于是代客单显示成管理员自己。这里把发起页带来的 name/nick/title 一并冻进去。
      company: cust.company || event.forCustomer.company || '',
      name: cust.name || event.forCustomer.name || event.forCustomer.nick || '',
      nick: event.forCustomer.nick || cust.name || '',
      title: event.forCustomer.title || erpName || event.forCustomer.company || event.forCustomer.nick || '',
      phone: cust.phone || event.forCustomer.phone || '', address: cust.address || '',
      erpBtypeid: erpBtypeid || '',
      erpName: erpName || event.forCustomer.erpName || '',
      // 这张单的业绩算谁的（客户档案上的经手人）。开单时可被管理员临时改写。
      erpEtypeid: erpEtypeid || '',
      erpEtypeName: erpEtypeName || '',
      // 🚨 把客户档案关联的注册用户 openid 快照进订单。
      //   代客单的 _openid 记的是开单管理员，客户要能在「我的订单」看到自己的单，
      //   getOrders/getOrder 靠这个字段认领（否则只能反查客户档案，多一次查询且怕档案被改）。
      linkedOpenid: cust.linkedOpenid || ''
    };
    // 代客单授权口径（v1.5.1 升级为多成员聚合）：
    //   公司档案可由多位微信用户共用（members）。旧逻辑只认 linkedOpenid 那一位 →
    //   ① 主账号被别成员「抢走」、或主账号恰是低权限账号 → 整家公司代客单价掉档；
    //   ② linkedOpenid 指向的注册用户哪怕没授权，也因 `if (lu)` 短路而完全忽略档案 perm →
    //      管理员在客户管理开的价在代客单上「未生效」（与截图「授权未生效」同源）。
    //   现在按「同公司取最高权限」聚合：members 每位注册用户的 pricesAuthorized 并集 +
    //   档案预设 perm，得到这家公司代客单的统一可见最低价档。聚合不到任何授权来源才回落零售价。
    authSource = await aggregateCompanyAuth(cust);
  }
  const auth = Object.assign({ wholesale: false, dealer: false, dealerBrands: [] },
    (authSource && authSource.pricesAuthorized) || {});
  const myRole = (authSource && authSource.role) || 'visitor';
  // ── 角色兜底：与 login / getProducts **同一口径**（2026-11-03，审计 P0-13）──
  // 🚨 原来 createOrder 只读库里的 pricesAuthorized，没有任何角色兜底；而 login 与
  //    getProducts 都有。历史账号里「role 改成 dealer、pricesAuthorized 没同步」的确实存在：
  //      · 页面（getProducts）按兜底下发经销价 → 客户看到的是经销价；
  //      · 下单（本函数）读库里的 false → 按零售价结算 → **客户被多收钱**。
  //    这里补上同一套「纯加法」兜底。绝不回收已有权限，只补。
  // v1.6.11：普通 admin 档按自己的 pricesAuthorized 计价（adminSetPerm / 公司页设的档），
  // 不再凭 role='admin' 白拿全品牌经销价；只有「超管」才直通（超管见下方 myRole==='admin' 分支）。
  let callerIsSuper = false;
  if (myRole === 'admin') {
    try { callerIsSuper = (await isSuperOpenid(callerOpenid)); } catch (e) { callerIsSuper = false; }
  }
  if (callerIsSuper || myRole === 'dealer') {
    auth.wholesale = true;
    auth.dealer = true;
  } else if (myRole === 'admin') {
    if (!auth.wholesale && !auth.dealer) auth.wholesale = true;   // 历史未配授权的 admin 至少成本价
  } else if (myRole === 'wholesaler') {
    auth.wholesale = true;
  }
  const dealerBrands = auth.dealerBrands || [];
  // 🚨 dealerBrands 为空的口径必须与 getProducts 一致：**视为全品牌放通**。
  //    原来 getProducts 是 dealerAll=true，本函数是 indexOf() 恒 -1 —— 同一个经销商，
  //    页面上看得到经销价、下单却按零售价扣款。两边相反比两边都错更糟（客户无法理解）。
  //    取舍理由：多收钱会直接失信、要退款；多看到一档价则可以在授权页补品牌来纠正。
  const dealerAll = !!auth.dealer && !dealerBrands.length;
  // ── 赠品行（买赠活动，2026-11-04）──
  // 业务：卖货有「买 10 送 1」类活动——正常行按价，赠品行 0 元；赠品可以是别的商品（A 送 B）。
  // ERP 同一订单允许同一商品出现多行且价格不同，0 元明细行按 qty=1/price=0 正常推送。
  // 🚨 资损红线：0 元行的口子**只开给管理员**。普通客户传 gift 一律拒绝——
  //    绝不能静默剥掉 gift 再按正价开（客户以为送了货，单里却没有，比报错更糟）。
  //    整单也不能全是赠品（买赠必须有正价行，否则就是绕过 0 元闸门）。
  const hasGift = items.some(function (i) { return !!(i && i.gift); });
  if (hasGift && (!me || (me.role !== 'admin' && !(await isCompanyAdminOpenid(OPENID))))) {
    return { success: false, errMsg: '赠品行仅管理员可开单。如需买赠，请联系客服由管理员代客下单。' };
  }
  // 客户价目授权快照：下单时即按客户可见最低价算单价，并把授权快照存进订单，
  // 后续管理员编辑 / 重新发货时新增型号，也按「同一客户权限」取价，保证整单口径一致。
  const ownerAuth = { wholesale: !!auth.wholesale, dealer: !!auth.dealer, dealerBrands: dealerBrands };

  const productsCol = db.collection('products');
  const calcItems = [];
  for (const it of items) {
    // ── 数量校验（2026-11-03 审计第 6 条）──
    // 原来直接把前端给的 quantity 带进乘法：负数/0/字符串都能过，
    // 「数量 -3」能把整单金额拖成负数，「数量 0」能生成一张 0 元单去开 ERP。
    // 这里只接受 1~99999 的整数；小数也拒（ERP 明细是按件计的，0.5 台会被服务端四舍五入成 0 或 1）。
    const qty = Number(it && it.quantity);
    if (!isFinite(qty) || qty <= 0 || Math.floor(qty) !== qty) {
      return { success: false, errMsg: '商品「' + ((it && it.model) || (it && it.productId) || '') + '」的数量必须是大于 0 的整数' };
    }
    if (qty > 99999) {
      return { success: false, errMsg: '商品「' + ((it && it.model) || '') + '」数量超出上限（99999）' };
    }
    // 兼容两种数据形态：产品带显式 id（seed / 导入写入），或只有文档 _id（老数据）
    const p = (await productsCol.where(_.or([{ id: it.productId }, { _id: it.productId }])).get()).data[0];
    if (!p) {
      // 🚨 赠品行商品查不到：明确报错，绝不静默丢行——
      //    静默丢行的表现是「客户收到货没有赠品」，纠纷远比报错难收拾。
      if (it && it.gift) {
        return { success: false, errMsg: '赠品「' + ((it && it.model) || (it && it.productId) || '') + '」在商品库中不存在，不能开单。请先在商品管理里确认赠品已入库。' };
      }
      continue;
    }
    // ── 赠品行：单价 0、金额 0，不参与取价（上面 hasGift 已保证管理员 + 有正价行）──
    // 价档快照照存（对账时能看出这件赠品的原值是多少）。
    if (it.gift) {
      calcItems.push({ ...it, gift: true, unitPrice: 0, retailPrice: p.retailPrice, wholesalePrice: p.wholesalePrice, dealerPrice: p.dealerPrice });
      continue;
    }
    // 服务端强制价目 = 当前账号可见的最低价：零售价 / 成本价 / 经销商价（按品牌放通）
    // 🚨 v1.3.55：这里原来直接 `Math.min(price, p.wholesalePrice)`。
    //    只要该档价在商品文档里缺失（undefined / null / 非数字），Math.min 就返回 NaN，
    //    于是 unitPrice 变成 NaN —— 金额、合计、ERP 报文全是 NaN，是不可逆的脏单。
    //    现在只把**有限数字**放进候选，非法档位直接跳过；一个可用档都没有时报错，
    //    绝不拿 NaN 去开单。
    // 🚨 2026-11-03（审计第 6 条）：原来只判 isFinite —— **0 和负数会被当成合法价**。
    //    零售价被导入成 0 的商品（见 saveProduct/导入链路的同类缺陷）会让整单金额变 0，
    //    而且下面「没有任何可用价目」的提示语写的是「均缺失或为 0」，代码却根本没挡 0。
    //    现在只接受 > 0 的有限数；0 与负数一律视为「这一档没有价」。
    const cand = [];
    const pushNum = (v) => {
      if (v === null || v === undefined || v === '') return;   // 缺字段不当 0
      const n = Number(v);
      if (isFinite(n) && n > 0) cand.push(n);
    };
    pushNum(p.retailPrice);
    if (auth.wholesale) pushNum(p.wholesalePrice);
    // 经销价：品牌在放通列表内，或「没配品牌 = 全品牌放通」（与 getProducts 的 dealerAll 同口径）
    if (auth.dealer && p.brand && (dealerAll || dealerBrands.indexOf(p.brand) >= 0)) pushNum(p.dealerPrice);
    if (!cand.length) {
      return {
        success: false,
        errMsg: '商品「' + ((p && p.model) || it.productId) + '」没有任何可用价目（零售价/成本价/经销商价均缺失或为 0），不能下单。请先在商品管理里补全价格。'
      };
    }
    const price = Math.min.apply(null, cand);
    calcItems.push({ ...it, unitPrice: price, retailPrice: p.retailPrice, wholesalePrice: p.wholesalePrice, dealerPrice: p.dealerPrice });
  }
  // 一个都没匹配上时报错，并把查不到的型号带回前端，便于定位是「数据没入库」还是「型号对不上」
  if (!calcItems.length) {
    const missing = items.map(function (i) { return i.productId || i.model || '空'; }).join('、');
    return { success: false, errMsg: '商品不存在：云端 products 集合中查不到 ' + missing };
  }
  // 🚨 整单不能全是赠品：一张 0 元单既没有业务意义，也是绕过资损闸门的通道（买赠必须有正价行）。
  //    普通行因「商品查不到」被静默跳过只剩赠品行时，同样落进这里被拦。
  if (hasGift && !calcItems.some(function (i) { return !i.gift; })) {
    return { success: false, errMsg: '订单不能全部是赠品：买赠活动必须包含至少一行正价商品。' };
  }
  // 🚨 金额按「分」累加再除回元，避免 9.9×3 浮点漂移成 29.700000000000003 落库。
  // ERP 单据侧 erpApi 已逐行 round2，这里保证 orders 集合里的 total 也是干净两位小数。
  const total = calcItems.reduce((s, i) => s + Math.round(i.unitPrice * i.quantity * 100), 0) / 100;

  // 订单编号：BJ + 年月日 + 当日 4 位流水号，如 BJ202610130001。
  // 🚨 原来的 `count(当日单数) + 1` 会造成重号（删单后复用 / 并发竞态），详见 claimOrderNo 注释。
  const now = new Date();
  const dateStr = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const prefix = 'BJ' + dateStr;
  let orderNo = await claimOrderNo(prefix);

  // 是否管理员代客开单（含客户档案快照）→ 决定下方是否推送「客户自助下单」提醒
  const orderCreatedByAdmin = !!(event && event.forCustomer && event.forCustomer.customerId);

  // 一次性 ERP 推送凭据：erpApi 靠它认定「这次 pushOrder 是 createOrder 发起的」。
  // 32 位十六进制随机串，随单落库、用一次即被 erpApi 清空（见 erpApi actionPushOrder）。
  // 🚨 它是 `__internal` 的唯一有效替代：`__internal` 只是客户端也能传的字段，凭它是拦不住伪造的。
  const erpPushToken = crypto.randomBytes(16).toString('hex');

  const res = await db.collection('orders').add({
    data: {
      _openid: callerOpenid,
      orderNo,
      // 幂等键随单落库，重试时靠它认出「这一单已经建过了」
      requestId: requestId || '',
      items: calcItems,
      total,
      status: 'pending',
      ownerAuth: ownerAuth,
      ownerRole: (authSource && authSource.role) || 'visitor',
      erpPushToken: erpPushToken,
      // 收货地址快照：下单时选定（默认地址或手动更换），后续发货/ERP 开单都以这份为准
      shipTo: shipTo ? {
        name: String(shipTo.name || '').slice(0, 30),
        phone: String(shipTo.phone || '').slice(0, 20),
        address: String(shipTo.address || '').slice(0, 200)
      } : null,
      // 管理员代客开单：客户档案快照（公司/姓名/电话/地址 + ERP 客户编号），
      // 订单列表、详情、发货单、ERP 单据都以这份快照显示客户
      forCustomer: forCustomer,
      createdByAdmin: orderCreatedByAdmin,
      // 订单备注：用户/管理员开单时填写，后续注入 ERP 单据「摘要+附加说明」并随推送消息带出
      remark: String(event.remark || '').slice(0, 200),
      createdAt: db.serverDate()
    }
  });

  // 🚨 自检必须在「下发 ERP 开单」之前：ERP 推送与订单详情都读库里的 orderNo，
  //    若自愈改号发生在推送之后，推出去的单号会和最终落库的对不上。
  orderNo = await ensureUniqueOrderNo(res._id, orderNo, prefix);

  // 直连 ERP：下单成功后异步开销售订单。
  // ⚠️ 关键修复：此处只「发起」调用、绝不 await 结果。ERP 登录 + 存单据首调常超 3 秒，
  // 若在此 await 会拖垮整个下单接口，客户端 callFunction 3 秒硬上限触发 -504003，开单表现为失败。
  // erpApi 在自己的云函数实例里独立跑完，并自行回写订单 erpStatus / erpBillNo（见 erpApi actionPushOrder）。
  // 任何失败都只记在订单上，绝不影响下单结果。
  try {
    cloud.callFunction({
      name: 'erpApi',
      // erpPushToken 是这张单的一次性凭据：没有它，erpApi 会把这当成「客户端伪造的内部调用」拒掉。
      data: { __internal: true, erpPushToken: erpPushToken, action: 'pushOrder', orderId: res._id }
    }).catch(function (e) {
      console.error('[createOrder] ERP 自动开单（异步）异常（不影响下单结果）：', e);
    });
  } catch (e) {
    console.error('[createOrder] ERP 自动开单发起失败（不影响下单结果）：', e);
  }

  // ⚠️ 管理员通知（企微 + 微信订阅消息）已移到 erpApi 的 actionPushOrder 成功分支里推送，
  // 即「订单真正开进 ERP 之后」才通知，而不是在「提交订单」这一步通知——避免没开进 ERP 也收到消息。
  // 「提交订单」只负责落库 + 异步发起 ERP 开单（见上）；推送见 erpApi/index.js actionPushOrder 末尾。

  // 客户自助下单即时提醒：客户自己下的单（orderCreatedByAdmin=false）落库后，立即通知管理员
  // 「有客户下单了，请尽快开单到 ERP」+ 客户信息 + 型号数量逐行。区别于代客单（管理员在操作不催），
  // 也区别于 erpApi 开单成功后的「新订单待处理」（开完后的确认）。fire-and-forget，失败不影响下单。
  if (!orderCreatedByAdmin) {
    try {
      cloud.callFunction({
        name: 'notifyAdmin',
        data: { action: 'pushCustomerOrder', orderId: res._id }
      }).catch(function (e) {
        console.error('[createOrder] 客户下单提醒（异步）异常（不影响下单结果）：', e);
      });
    } catch (e) {
      console.error('[createOrder] 客户下单提醒发起失败（不影响下单结果）：', e);
    }
  }

  return { success: true, orderId: res._id, orderNo };
};
