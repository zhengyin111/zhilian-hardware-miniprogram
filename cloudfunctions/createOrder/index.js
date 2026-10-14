// cloudfunctions/createOrder/index.js
// 下单：服务端按账号授权重算单价（防前端篡改），写入 orders 集合。
// items 结构：[{ productId, unit, quantity, model, ... }]，其中 unit 为产品单位（台/个/条…）
const cloud = require('wx-server-sdk');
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

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  // 报价单提交 / 管理员代客开单等场景经 cloud.callFunction 调用，内层 getWXContext().OPENID 为空，
  // 调用方须透传 _callerOpenid。兜底链：透传值 → 直接 OPENID → 非空占位串
  // （避免 where({_openid: undefined}) 抛 QueryParamValueError「查询参数对象值不能均为 undefined」）。
  const callerOpenid = (event && event._callerOpenid) || OPENID || '　';
  const { items, shipTo, remark } = event;
  if (!items || !items.length) return { success: false, errMsg: '空订单' };

  const usersCol = db.collection('users');
  const me = (await usersCol.where({ _openid: callerOpenid }).get()).data[0] || {};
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
  if (event.forCustomer && event.forCustomer.customerId) {
    if (!me || me.role !== 'admin') return { success: false, errMsg: '仅管理员可代客开单' };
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
      company: cust.company || '', name: cust.name || '',
      phone: cust.phone || '', address: cust.address || '',
      erpBtypeid: erpBtypeid || '',
      erpName: erpName || '',
      // 这张单的业绩算谁的（客户档案上的经手人）。开单时可被管理员临时改写。
      erpEtypeid: erpEtypeid || '',
      erpEtypeName: erpEtypeName || '',
      // 🚨 把客户档案关联的注册用户 openid 快照进订单。
      //   代客单的 _openid 记的是开单管理员，客户要能在「我的订单」看到自己的单，
      //   getOrders/getOrder 靠这个字段认领（否则只能反查客户档案，多一次查询且怕档案被改）。
      linkedOpenid: cust.linkedOpenid || ''
    };
    // 代客单授权只认客户关联的注册用户；查不到/未关联 → authSource 置空 = 零售价（绝不借管理员授权价）
    authSource = lu || null;
  }
  const auth = (authSource && authSource.pricesAuthorized) || { wholesale: false, dealer: false, dealerBrands: [] };
  const dealerBrands = auth.dealerBrands || [];
  // 客户价目授权快照：下单时即按客户可见最低价算单价，并把授权快照存进订单，
  // 后续管理员编辑 / 重新发货时新增型号，也按「同一客户权限」取价，保证整单口径一致。
  const ownerAuth = { wholesale: !!auth.wholesale, dealer: !!auth.dealer, dealerBrands: dealerBrands };

  const productsCol = db.collection('products');
  const calcItems = [];
  for (const it of items) {
    // 兼容两种数据形态：产品带显式 id（seed / 导入写入），或只有文档 _id（老数据）
    const p = (await productsCol.where(_.or([{ id: it.productId }, { _id: it.productId }])).get()).data[0];
    if (!p) continue;
    // 服务端强制价目 = 当前账号可见的最低价：零售价 / 成本价 / 经销商价（按品牌放通）
    let price = p.retailPrice;
    if (auth.wholesale) price = Math.min(price, p.wholesalePrice);
    if (auth.dealer && p.brand && dealerBrands.indexOf(p.brand) >= 0) {
      price = Math.min(price, p.dealerPrice);
    }
    calcItems.push({ ...it, unitPrice: price, retailPrice: p.retailPrice, wholesalePrice: p.wholesalePrice, dealerPrice: p.dealerPrice });
  }
  // 一个都没匹配上时报错，并把查不到的型号带回前端，便于定位是「数据没入库」还是「型号对不上」
  if (!calcItems.length) {
    const missing = items.map(function (i) { return i.productId || i.model || '空'; }).join('、');
    return { success: false, errMsg: '商品不存在：云端 products 集合中查不到 ' + missing };
  }
  const total = calcItems.reduce((s, i) => s + i.unitPrice * i.quantity, 0);

  // 订单编号：BJ + 年月日 + 当日 4 位流水号，如 BJ202610130001。
  // 🚨 原来的 `count(当日单数) + 1` 会造成重号（删单后复用 / 并发竞态），详见 claimOrderNo 注释。
  const now = new Date();
  const dateStr = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}`;
  const prefix = 'BJ' + dateStr;
  let orderNo = await claimOrderNo(prefix);

  const res = await db.collection('orders').add({
    data: {
      _openid: callerOpenid,
      orderNo,
      items: calcItems,
      total,
      status: 'pending',
      ownerAuth: ownerAuth,
      ownerRole: (authSource && authSource.role) || 'visitor',
      // 收货地址快照：下单时选定（默认地址或手动更换），后续发货/ERP 开单都以这份为准
      shipTo: shipTo ? {
        name: String(shipTo.name || '').slice(0, 30),
        phone: String(shipTo.phone || '').slice(0, 20),
        address: String(shipTo.address || '').slice(0, 200)
      } : null,
      // 管理员代客开单：客户档案快照（公司/姓名/电话/地址 + ERP 客户编号），
      // 订单列表、详情、发货单、ERP 单据都以这份快照显示客户
      forCustomer: forCustomer,
      createdByAdmin: !!forCustomer,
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
      data: { __internal: true, action: 'pushOrder', orderId: res._id }
    }).catch(function (e) {
      console.error('[createOrder] ERP 自动开单（异步）异常（不影响下单结果）：', e);
    });
  } catch (e) {
    console.error('[createOrder] ERP 自动开单发起失败（不影响下单结果）：', e);
  }

  // ⚠️ 管理员通知（企微 + 微信订阅消息）已移到 erpApi 的 actionPushOrder 成功分支里推送，
  // 即「订单真正开进 ERP 之后」才通知，而不是在「提交订单」这一步通知——避免没开进 ERP 也收到消息。
  // 「提交订单」只负责落库 + 异步发起 ERP 开单（见上）；推送见 erpApi/index.js actionPushOrder 末尾。

  return { success: true, orderId: res._id, orderNo };
};
