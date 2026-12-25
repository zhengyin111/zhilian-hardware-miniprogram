// cloudfunctions/updateOrderItems/index.js
// 管理员编辑订单：提交 [{ productId, unit, quantity, unitPrice? }] + billDiscount?，
// 服务端按「订单所属客户」的价目授权算出**默认单价**，再叠加管理员的手动改价与整单折扣。
//
// 金额口径（三个字段各司其职，别混用）：
//   items[].unitPrice  单价（未税）
//   subtotal           Σ 单价 × 数量，不含整单折扣
//   total              折后应付 = subtotal × billDiscount，列表与开单都用它
//
// billDiscount 是**比率**口径：0.95 = 95%（95 折），1 / 0 = 不打折。
// 管家婆销售订单的「整单折扣」字段是 defdiscount，也是比率口径，两边一致。
//
// 权限：仅管理员可改价与设折扣（顾客自己只能改数量，不能改钱）。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 金额统一保留 2 位，避免浮点累加出 0.30000000000000004 这种尾数
function r2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// 归一化整单折扣：比率口径，0.95 = 95折（95 折），1 = 不打折。
//
// ⚠️ 这里必须防手滑输入，一个笔误就是几十万的金额差错：
//   · 留空 / 0 / 非法 → 1（不打折），绝不能当 0 处理（0 折 = 白送）
//   · 填 95（按百分数写）→ 0.95，这个可以自动纠正
//   · 填 1.5 这种小数 → **不能**当成 1.5%（=0.015，等于 98.5 折白送），
//     判定为笔误，直接按"不打折"处理；折扣只接受 0 < d < 1 或10~100 两种形态
//   · 折扣率保留 4 位，避免 0.123 被四舍五入成 0.12 把钱抹掉
function normDiscount(v) {
  let d = Number(v);
  if (!isFinite(d) || d <= 0) return 1;
  if (d > 1) {
    // 只在「像百分数」时才换算：10~100。1~10 之间视为笔误
    if (d >= 10 && d <= 100) d = d / 100;
    else return 1;
  }
  if (d <= 0 || d >= 1) return 1;
  return Math.round(d * 10000) / 10000;
}


// v1.8.64：双主键并集取用户档案（_openid ∪ openid）——老档案可能只有业务字段 openid
async function findUserDocs(openid) {
  if (!openid) return [];
  try {
    const [r1, r2] = await Promise.all([
      db.collection('users').where({ _openid: openid }).get(),
      db.collection('users').where({ openid: openid }).get()
    ]);
    const seen = {}; const out = [];
    (r1.data || []).concat(r2.data || []).forEach(function (d) {
      if (!d) return;
      const k = d._id || ((d._openid || d.openid || '') + '|' + (d.role || ''));
      if (k && seen[k]) return;
      if (k) seen[k] = 1;
      out.push(d);
    });
    return out;
  } catch (e) { return []; }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const { orderId, items, billDiscount, remark } = event;
  if (!orderId || !Array.isArray(items)) {
    return { success: false, errMsg: '参数缺失' };
  }

  const _docs = await findUserDocs(OPENID);
  const isAdmin = _docs.some(function (x) { return x && (x.isAdmin === true || x.role === 'admin'); });   // v1.8.64：改价/折扣/备注只给平台管理员，公司管理员不再放通

  const order = (await db.collection('orders').doc(orderId).get()).data;
  if (!order) return { success: false, errMsg: '订单不存在' };
  if (order.status !== 'pending' && order.status !== 'shipped') {
    return { success: false, errMsg: '仅待发货/已发货订单可编辑' };
  }

  // 改价与整单折扣是管理员专属：顾客本人只能改数量。
  // （原来这里是 `!isAdmin && order._openid !== OPENID` 就放行，会让顾客通过传 unitPrice 改价，必须堵掉）
  const wantsPriceChange = items.some((it) => it.unitPrice != null && it.unitPrice !== '');
  if (billDiscount != null && billDiscount !== '' && !isAdmin) {
    return { success: false, errMsg: '仅管理员可设置整单折扣' };
  }
  if (wantsPriceChange && !isAdmin) {
    return { success: false, errMsg: '仅管理员可修改单价' };
  }
  if (!isAdmin && order._openid !== OPENID) return { success: false, errMsg: '无权限' };

  // 已开过 ERP 单据的订单不允许再改价改折扣：
  // 单据已经在 ERP 入账，再改小程序这边会造成两边金额不一致，只能先在 ERP 撤销。
  if (order.erpStatus === 'synced') {
    return {
      success: false,
      errMsg: '该订单已在 ERP 开单（单号 ' + (order.erpBillNo || '-') + '）。\n' +
        '改价会导致两边金额对不上，请先在管家婆里撤销或修改该单据，再回来调整。'
    };
  }

  // 仅改备注（v1.5.113）：订单详情「开单到ERP」上方与「编辑订单」共用同一个备注入口。
  // 空 items + 字符串 remark = 只落备注，绝不重算金额，也不允许非管理员调用。
  if (Array.isArray(items) && items.length === 0 && typeof remark === 'string') {
    if (!isAdmin) return { success: false, errMsg: '仅管理员可修改订单备注' };
    const note = remark.slice(0, 200);
    await db.collection('orders').doc(orderId).update({ data: { remark: note } });
    return { success: true, remarkOnly: true, remark: note };
  }

  // 客户价目授权：优先用订单创建时快照；老订单按归属用户实时取。
  // 关键：按「客户权限」而非「操作人员(管理员)权限」算价，新增型号才会落到客户该看到的档位。
  let ownerAuth = order.ownerAuth;
  if (!ownerAuth) {
    try {
      const ou = await db.collection('users').where({ _openid: order._openid }).get();
      ownerAuth = (ou.data[0] && ou.data[0].pricesAuthorized) || { wholesale: false, dealer: false };
    } catch (e) {
      ownerAuth = { wholesale: false, dealer: false };
    }
  }
  const dealerBrands = (ownerAuth && ownerAuth.dealerBrands) || [];

  const productsCol = db.collection('products');
  const calc = [];
  const missing = [];
  for (const it of items) {
    // 兼容两种数据形态：产品带显式 id（seed / 导入写入），或只有文档 _id（老数据）
    const p = (await productsCol.where(_.or([{ id: it.productId }, { _id: it.productId }])).get()).data[0];
    if (!p) { missing.push(it.productId || '未知商品'); continue; }

    // 默认单价 = 该客户可见最低价：零售价 → 成本价（工程商）→ 经销商价（按品牌放通）
    let price = p.retailPrice;
    if (ownerAuth.wholesale) price = Math.min(price, p.wholesalePrice);
    if (ownerAuth.dealer && p.brand && dealerBrands.indexOf(p.brand) >= 0) {
      price = Math.min(price, p.dealerPrice);
    }
    price = r2(price);
    // 保留「按客户权限算出的默认价」，前端可显示「原价 X → 改价 Y」，
    // 也让后续对账能分辨这行是权限价还是人工特价。
    const defaultPrice = price;

    // 管理员手动改价：只在显式传了数字时生效；传空/非数字一律回落默认价。
    // 不做「不得低于成本价」的限制——老板有时就是要给大客户走特价，
    // 拦死在云函数里反而会让他在小程序里改不动、只能去 ERP 改，两边更乱。
    const manual = Number(it.unitPrice);
    const priceEdited = it.unitPrice != null && it.unitPrice !== '' && isFinite(manual);
    if (priceEdited) price = r2(manual);

    const qty = Number(it.quantity);
    if (!isFinite(qty) || qty <= 0) continue;

    calc.push({
      productId: p.id || p._id,
      model: p.model,
      unit: it.unit || '',
      quantity: qty,
      unitPrice: price,
      priceEdited: priceEdited,   // 标记哪些行是人工改过的，便于前端显示与对账
      defaultUnitPrice: defaultPrice,
      retailPrice: p.retailPrice,
      wholesalePrice: p.wholesalePrice,
      dealerPrice: p.dealerPrice,
      categoryId: p.categoryId || '',
      categoryName: p.categoryName || '',
      brand: p.brand || '',
      image: (p.images && p.images[0]) || ''
    });
  }
  if (!calc.length) {
    return { success: false, errMsg: '商品不存在' + (missing.length ? '：' + missing.join('、') : '') };
  }

  const discount = normDiscount(billDiscount != null && billDiscount !== '' ? billDiscount : order.billDiscount);
  const subtotal = r2(calc.reduce((s, i) => s + i.unitPrice * i.quantity, 0));
  const total = r2(subtotal * discount);

  // 备注仅在显式传字符串时才覆盖：顾客只改数量时不会把已有备注清空
  const patch = {
    items: calc,
    subtotal: subtotal,
    billDiscount: discount,
    total: total
  };
  if (typeof remark === 'string') patch.remark = remark.slice(0, 200);

  await db.collection('orders').doc(orderId).update({ data: patch });
  return { success: true, subtotal: subtotal, total: total, billDiscount: discount };
};
