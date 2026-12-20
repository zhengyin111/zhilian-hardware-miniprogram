// cloudfunctions/getOrder/index.js
// 取单个订单详情。管理员可取任意订单；普通用户只能取自己的订单（按 _openid 隔离）。
// 关键：发货单照片由「服务端」生成临时链接。云存储默认 ACL 为创建者私有，
// 若让顾客端自行 getTempFileURL 会被拒；服务端以管理员身份生成签名临时链接，
// 顾客与管理员均可在前端直接展示该链接，无需改动存储权限。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 客户档案匹配键：公司 + 姓名归一化（去空格、转小写）。
// 代客单里的 forCustomer 是**下单那一刻的快照**，管理员之后改了档案名也必须能对上，
// 所以按「公司+姓名」匹配而不是按 id（快照里没有档案 id）。与 getOrders 同口径。
function custKey(company, name) {
  const one = function (s) {
    return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, '');
  };
  return one(company) + '|' + one(name);
}

// 注册用户身份名：工程商认证名（company · realName）→ 注册名（微信昵称）
// 与 getOrders 的 identityOf 完全同口径（v1.0.71），改一处两边都要改。
function identityOf(u) {
  if (!u) return '';
  const cert = (u.company || '') + (u.realName ? ((u.company ? ' · ' : '') + u.realName) : '');
  return cert || ((u.userInfo && u.userInfo.nickName) || '');
}

// 按订单解析客户档案 → { customerText, customerErp, customerLinked, customerAddress, customerPhone, customerContact }
// 后三个（v1.0.108）：订单本身没存 shipTo（老单 / 下单时留空）时，管理员点「去发货」仍要能看到
// 客户档案里的地址并一键复制 —— 否则发货页一片空白，只能翻回客户管理页手抄。
// customerLinked（v1.0.72，与 getOrders 同口径）：命中客户档案或代客单选过客户 = 已关联；
// 只有下单人资料/微信昵称兜底的 = 未关联。前端据此决定客户名显示绿色还是黄色。
// 客户名口径**分角色**（v1.3.22 老板定）：
//   管理员：档案备注名 → 档案「公司·姓名」→ 代客快照 → 下单人资料（要核对开单对象，档案优先）
//   顾客端：本人注册身份（公司·姓名 → 微信昵称）→ 代客快照/档案名兜底（不抓管理侧匹配名）
// customerErp 是档案里绑定的管家婆客户名，管理员开单前据此核对落到哪家客户；**仅管理员可见**。
// ⚠️ 仅管理员需要，且读不到档案时必须静默退回快照，绝不能影响详情本身。
async function resolveCustomer(order, isAdmin, viewerOpenid) {
  const fc = order.forCustomer || null;
  // 代客快照身份：ERP 名 / 横幅显示名优先，其次「公司 · 姓名/昵称」，最后手机号。
  // 绝不能拿下单人（管理员）的资料顶上——那是代客单显示成管理员自己的老事故。
  const fcText = fc ? (fc.title || fc.erpName ||
    ((fc.company || '') + (fc.name || fc.nick ? ' · ' + (fc.name || fc.nick) : '')) || fc.phone || '') : '';
  const archiveTextOf = function (doc) {
    return doc ? (doc.alias || ((doc.company || '') + (doc.name ? ' · ' + doc.name : ''))) : '';
  };
  // ── 非管理员：只解析「本人」──
  // 🚨 曾经这里直接 return { customerText: fcText } → 顾客看自己下的普通单，
  //    客户名/身份名全是空的，详情页显示「未获取身份…」（2026-10-14 河南易光事故：
  //    已合并建档，本应显示档案名）。代客单仍只给快照（fcText 本就来自订单自身）；
  //    普通单且下单人就是本人时，补「关联档案名 → 我的身份名」。
  // 🚨 v1.3.22 顾客端客户名口径（老板定，与 getOrders 一致）：显示「本人注册身份」
  //    （工程商认证名 → 微信昵称），**不抓取管理侧匹配的档案名/ERP名**；本人没填资料时
  //    才回落到订单自身数据。ERP 客户名与经手人（业绩归属）是管理侧核对字段，一律不给顾客端。
  //    隐私红线：只按本人 openid 定向查，绝不扫全表、不带出别人数据。
  if (!isAdmin) {
    let ownerText = '';
    try {
      const u = (await db.collection('users').where({ _openid: viewerOpenid }).get()).data[0];
      ownerText = identityOf(u);
    } catch (e) { ownerText = ''; }
    if (!fc && order._openid && order._openid === viewerOpenid) {
      let doc = null;
      try {
        const r = await db.collection('customers').where({ linkedOpenid: order._openid }).limit(1).get();
        doc = (r.data || [])[0] || null;
      } catch (e) { doc = null; }
      return {
        // 本人注册身份优先；没填资料才回落到关联档案名
        customerText: ownerText || archiveTextOf(doc),
        customerErp: '',   // ERP 客户名仅管理员核对用，不给顾客端
        customerLinked: !!doc,
        customerAddress: (doc && doc.address) || '',
        customerPhone: (doc && doc.phone) || '',
        customerContact: (doc && doc.name) || '',
        // 经手人（业绩归属）仅管理员可见
        customerEtypeid: '', customerEtypeName: ''
      };
    }
    return {
      // 代客单：快照公司·姓名是订单自身冻结数据；同样本人注册身份优先
      customerText: ownerText || fcText,
      customerErp: '',   // ERP 客户名仅管理员核对用，不给顾客端
      customerLinked: !!fc,
      customerAddress: (fc && fc.address) || '',
      customerPhone: (fc && fc.phone) || '',
      customerContact: (fc && fc.name) || '',
      // 经手人（业绩归属）仅管理员可见
      customerEtypeid: '', customerEtypeName: ''
    };
  }
  // ── 管理员：定向查档案 ──
  // 🚨 曾经是 customers.limit(100) 全表扫：档案超过 100 条时排在后面的档案静默消失，
  //    普通单解析不到 linkedOpenid 对应的档案 → 显示成下单人微信名、ERP 名拉不到
  //    （2026-10-14 河南易光/易光网络事故：推送链路定向查早就命中，显示与现实两头打架）。
  //    现在按订单形态定向查：
  //      普通单 → linkedOpenid = 下单人（与开单 pushOrder #239 同源，最强线索）
  //      代客单 → 快照 customerId 直取；老单没有 customerId 时按公司名 + 归一化键匹配
  //    ⚠️ 代客单绝不回落 linkedOpenid = order._openid（#240：那是开单管理员的档案，
  //       命中会把代客单客户显示成管理员）。
  let doc = null;
  try {
    if (fc) {
      if (fc.customerId) {
        try {
          const c = await db.collection('customers').doc(String(fc.customerId)).get();
          doc = c && c.data;
        } catch (e) { doc = null; }
      }
      if (!doc && fc.company) {
        const r = await db.collection('customers').where({ company: fc.company }).limit(20).get();
        (r.data || []).forEach(function (c) {
          if (!doc && custKey(c.company, c.name) === custKey(fc.company, fc.name)) doc = c;
        });
      }
    } else if (order._openid) {
      const r = await db.collection('customers').where({ linkedOpenid: order._openid }).limit(1).get();
      doc = (r.data || [])[0] || null;
    }
  } catch (e) {
    doc = null;  // 档案集合未建 / 读不到：退回快照显示
  }
  // 注册用户自身的 ERP 客户映射（erpCustomers 按 openid 索引），与开单 pushOrder 同源：
  // 若绑定走「ERP 对接」按 openid 那条路（档案本身没写 erpName），这里兜住「拉不到 ERP 公司名」的展示。
  let erpCust = null;
  if (order._openid) {
    try {
      const em = await db.collection('erpCustomers').where({ _openid: order._openid }).get();
      erpCust = (em.data && em.data[0]) || null;
    } catch (err) { erpCust = null; }
  }
  if (doc) {
    const at = archiveTextOf(doc);
    return {
      customerText: at || fcText,
      // 代客单优先用档案/快照里的客户 ERP 名；erpCust 是管理员自己的映射，代客单绝不借用。
      // erpBtypeid 兜底（erpBoundOf 口径）：只编了号没写名时用档案名顶上去，别误判成未绑定。
      customerErp: doc.erpName || (doc.erpBtypeid ? at : '') || (fc && fc.erpName) || (!fc && erpCust && erpCust.erpName) || '',
      customerLinked: true,
      // 客户档案自带收货信息：订单没存 shipTo 时，发货页靠这三个字段也能显示并复制
      customerAddress: doc.address || (fc && fc.address) || '',
      customerPhone: doc.phone || (fc && fc.phone) || '',
      customerContact: doc.name || (fc && fc.name) || '',
      // 业绩归属（经手人）：档案优先 → 订单快照 → （仅普通单）下单人自己的映射。
      // 代客单绝不借用 erpCust —— 那是管理员自己的映射，会把业绩算到管理员头上。
      customerEtypeid: doc.erpEtypeid || (fc && fc.erpEtypeid) || (!fc && erpCust && erpCust.erpEtypeid) || '',
      customerEtypeName: doc.erpEtypeName || (fc && fc.erpEtypeName) || (!fc && erpCust && erpCust.erpEtypeName) || ''
    };
  }
  // 兜底：查不到档案时回退「下单人自己的资料」，与 getOrders 列表的 ownerMap 完全同口径 ——
  // 否则会出现「列表看得到客户名、详情却是空的」这种两处不一致（v1.0.69 就漏了这一层）。
  // 顺序：代客单快照 → 下单人公司·姓名 → 微信昵称。
  let ownerText = '';
  try {
    const u = (await db.collection('users').where({ _openid: order._openid }).get()).data[0];
    ownerText = identityOf(u);
  } catch (e) {
    ownerText = '';  // users 读不到就留空，绝不因为拿不到客户名就让详情打不开
  }
  return {
    // 代客单即使快照没填公司/姓名，也只显示「客户（资料未填）」，绝不回落管理员资料。
    customerText: fc ? (fcText || fc.phone || '客户（资料未填）') : ownerText,
    // 代客单优先用快照 ERP 名；erpCust 是管理员自己的映射，代客单绝不借用（防显示成管理员）。
    customerErp: (fc && fc.erpName) || (!fc && erpCust && erpCust.erpName) || '',
    customerLinked: !!fc,
    customerAddress: (fc && fc.address) || '',
    customerPhone: (fc && fc.phone) || '',
    customerContact: (fc && fc.name) || '',
    customerEtypeid: (fc && fc.erpEtypeid) || (!fc && erpCust && erpCust.erpEtypeid) || '',
    customerEtypeName: (fc && fc.erpEtypeName) || (!fc && erpCust && erpCust.erpEtypeName) || ''
  };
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

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const orderId = String((event && event.orderId) || '').trim();
  // 🚨 v1.5.78：支持按「订单号」查单。
  //    微信「订单管理-订单信息录入」要求登记商品详情页 Path，Path 里必须带
  //    `${商品订单号}` 占位符 —— 微信跳回小程序时只会带**商户订单号**，
  //    不会带我们库里的 _id。原来只认 orderId（= 库主键），微信跳回来必然
  //    「订单不存在」→ 闭环断掉，Path 登记了也白登记。
  //    所以这里按 orderId → orderNo 的顺序依次尝试。
  const orderNo = String((event && event.orderNo) || '').trim();
  if (!OPENID || (!orderId && !orderNo)) return { success: false, order: null, errMsg: '缺参数' };

  // v1.5.125：管理员切「经销商视角」时按顾客口径返回（与 getOrders 列表同口径，只降权）
  const isAdmin = (await resolveIsAdmin(OPENID)) && String((event && event.viewAs) || '') !== 'dealer';

  let order;
  if (orderId) {
    try {
      const res = await db.collection('orders').doc(orderId).get();
      order = res.data;
    } catch (e) {
      order = null;
    }
  }
  // orderId 没命中（或压根没给）→ 按订单号查一次。
  // ⚠️ 订单号是精确匹配 + limit(1)，走索引；不扫全表。
  if (!order && orderNo) {
    try {
      const res = await db.collection('orders').where({ orderNo }).limit(1).get();
      order = (res && res.data && res.data[0]) || null;
    } catch (e) {
      order = null;
    }
  }
  if (!order) return { success: false, order: null, errMsg: '订单不存在' };

  // 归属校验：非管理员只能看自己的订单（含「管理员代我开的单」）。
  // 🚨 代客单的 _openid 是开单的管理员（见 createOrder 第 192 行），只比 _openid 会让
  //   客户点不开自己的单（列表能列出、一点就「无权查看」）。这里按 forCustomer 认领：
  //     ① 快照里的 linkedOpenid = 我（新单已写入）
  //     ② 快照 customerId 指向的客户档案 linkedOpenid = 我（老单兜底）
  if (!isAdmin && order._openid !== OPENID) {
    let mine = false;
    const fc = order.forCustomer || null;
    if (fc) {
      if (fc.linkedOpenid && fc.linkedOpenid === OPENID) mine = true;
      else if (fc.customerId) {
        try {
          const c = await db.collection('customers').doc(String(fc.customerId)).get();
          const cd = c && c.data;
          // 🚨 多成员公司：本人是该公司成员（主账号或 members 包含）也算「我的单」
          mine = !!(cd && (cd.linkedOpenid === OPENID || (cd.members || []).indexOf(OPENID) >= 0));
        } catch (e) { mine = false; }
      }
    }
    if (!mine) return { success: false, order: null, errMsg: '无权查看' };
  }

  // 服务端生成发货单临时链接（绕开存储 ACL，顾客也可查看）
  let shipImageUrl = '';
  if (order.shipImage) {
    try {
      const tmp = await cloud.getTempFileURL({ fileList: [order.shipImage] });
      shipImageUrl = (tmp.fileList && tmp.fileList[0] && tmp.fileList[0].tempFileURL) || '';
    } catch (e) {
      shipImageUrl = '';
    }
  }

  // 客户价目授权快照：新订单创建时已存 ownerAuth；老订单没有则按订单归属用户实时取，
  // 供「增加型号时显示相应客户权限的订单价格」与 updateOrderItems 重算单价使用。
  let ownerAuth = order.ownerAuth;
  let ownerRole = order.ownerRole;
  if (!ownerAuth || !ownerRole) {
    try {
      const ou = await db.collection('users').where({ _openid: order._openid }).get();
      const ouDoc = ou.data[0];
      if (!ownerAuth) ownerAuth = (ouDoc && ouDoc.pricesAuthorized) || { wholesale: false, dealer: false };
      if (!ownerRole) ownerRole = (ouDoc && ouDoc.role) || 'visitor';
    } catch (e) {
      if (!ownerAuth) ownerAuth = { wholesale: false, dealer: false };
      if (!ownerRole) ownerRole = 'visitor';
    }
  }

  // 把数据库主键 _id 映射为 orderId（与 getOrders 保持一致），前端 detail/ship 回传该 id 时可直接 .doc(orderId) 命中
  //
  // 补齐订单管理页需要的派生字段（前端不重复算，避免两端口径不一致）：
  //   erpStatus/erpBillNo  开单状态与 ERP 单号（列表双状态 + 详情「已开单」标识）
  //   subtotal/billDiscount 未折扣小计与整单折扣（0.95 = 95折），total 已是折后应付
  const billDiscount = order.billDiscount != null ? order.billDiscount : 1;
  const subtotal = order.subtotal != null ? order.subtotal : order.total;

  // 客户名（档案备注名优先）与对应 ERP 客户名：与 getOrders 列表完全同口径，
  // 避免「列表显示备注名、详情却显示快照原名」这种两处不一致。
  const cust = await resolveCustomer(order, isAdmin, OPENID);

  // ERP 直连配置（config 集合 erpApi 文档）里的「默认经手人」。
  // 口径（2026-10-13 老板定的）：客户档案上的经手人读不到时（宽列也读不到），
  // 开单一律走这个编号。详情页必须如实显示「留空将用谁」—— 否则老板面对一个空输入框，
  // 不知道不手填的话业绩会归谁，那是静默算错人。读不到配置就留空（按「没有默认」显示），
  // 绝不影响详情本身。
  let defaultEtypeid = '', defaultEtypeName = '';
  try {
    const cfgDoc = (await db.collection('config').doc('erpApi').get()).data || {};
    defaultEtypeid = String(cfgDoc.etypeid || '').trim();
    defaultEtypeName = String(cfgDoc.etypeName || '').trim();
  } catch (e) { /* 配置读不到：前端按「没有默认经手人」显示 */ }

  return {
    success: true,
    order: {
      ...order,
      orderId: order._id,
      // 🚨 管理员身份由服务端判定后下发，前端不得用 URL 的 admin=1 当真
      //    （URL 可篡改，伪造 &admin=1 就能看到「开单到ERP」按钮）。
      //    详情页所有 admin 相关展示（开单按钮 / 编辑入口 / ERP 客户名）都以这个值为准。
      isAdmin: isAdmin === true,
      // 内部推送凭据不外发（同 getOrders 口径）
      erpPushToken: '',
      shipImageUrl,
      ownerAuth,
      ownerRole,
      customerText: cust.customerText || '',
      customerErp: cust.customerErp || '',
      customerLinked: cust.customerLinked === true,
      // 订单没存地址时的回填来源（客户档案）：发货页据此显示「客户地址」并支持一键复制
      customerAddress: cust.customerAddress || '',
      customerPhone: cust.customerPhone || '',
      customerContact: cust.customerContact || '',
      // 客户档案上的经手人（业绩算谁的）：管理员开单时自动带出，不用手填。
      // 与 erpEtypeid（这张单上次实际用的）区分开 —— 前者是「应该算谁」，后者是「上次用了谁」。
      customerEtypeid: cust.customerEtypeid || '',
      customerEtypeName: cust.customerEtypeName || '',
      // 默认经手人（ERP 设置里配的）：客户档案读不到经手人时，开单留空就会统一用它。
      // 与 customerEtypeid（这个客户的）区分 —— 一个是「这位客户的」，一个是「全局兜底的」。
      defaultEtypeid: defaultEtypeid,
      defaultEtypeName: defaultEtypeName,
      erpStatus: order.erpStatus || '',
      erpBillNo: order.erpBillNo || '',
      // 恢复标记的时间戳：非空 = 这次「开单」其实是**恢复**了 ERP 里已存在的同号单据，
      // 没有开新单（典型来路：误点「仅清理标记」后重开）。前端据此说人话，别让人以为开了新单。
      erpRestoredAt: order.erpRestoredAt || 0,
      // 上一轮开单用的经手人（职员编号）：空 = 不指定。详情页据此回填输入框，
      // 并对账时能看出这张单的业绩归属口径（ERP 侧也存了一份 erpEtypeid）。
      erpEtypeid: order.erpEtypeid || '',
      erpError: order.erpError || '',
      // 开单分段耗时（erpApi 每完成一步就写一次，被 60 秒强杀也留得下）。
      // 只给管理员看：它是内部排查信息，客户不需要知道「卡在哪一步」。
      erpTrace: isAdmin ? (Array.isArray(order.erpTrace) ? order.erpTrace.slice(-16) : []) : [],
      erpTraceMs: isAdmin ? (Number(order.erpTraceMs) || 0) : 0,
      subtotal: subtotal,
      billDiscount: billDiscount,
      // 已开单后禁止改价：前端据此把编辑/折扣输入置灰并给出原因
      erpLocked: order.erpStatus === 'synced'
    }
  };
};
