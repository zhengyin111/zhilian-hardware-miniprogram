// pages/order/services/order.js
// 订单相关服务封装。仅被 pages/order 分包内页面使用，故随分包下沉，
// 避免「主包内存在主包未使用的 JS 文件」导致代码质量校验不通过。
const { callFunction } = require('../../../utils/cloud');
const { getViewAs } = require('../../../utils/auth');
// v1.5.125：把「管理员切经销商视角」带给订单云函数 —— 云端按同一视角降级为顾客口径，
// 列表/详情与「我的」角标（todos 本地按 isAdmin() 换算）保持一致。只可能是 '' | 'dealer'。
function viewAsFlag() {
  try { return getViewAs() === 'dealer' ? 'dealer' : ''; } catch (e) { return ''; }
}
// 「常用」热度：开单即常用。归并到 rank 服务统一上报，与购物车加购口径一致，
// 不阻塞主流程、失败仅记日志。顾客自助下单与管理员代客开单都走这里，一处改全覆盖。
const rank = require('../../../services/rank');

// items: [{ productId, model, unit, quantity, unitPrice }]
// payload 可扩展：shipTo（收货地址快照）、forCustomer（管理员代客开单的客户档案快照）
async function createOrder(payload) {
  if (Array.isArray(payload)) payload = { items: payload }; // 兼容旧调用（只传 items 数组）
  const res = await callFunction('createOrder', payload);
  // 下单成功才记「常用」：失败（含被 ERP / 库存拦截）不记，避免刷单污染榜单。
  if (res && res.success !== false && Array.isArray(payload.items)) {
    const ids = payload.items.map(function (it) { return it && it.productId; }).filter(Boolean);
    if (ids.length) { rank.mark(ids, 'used'); rank.flushNow(); }
  }
  return res;
}

// 订单列表（分页）。返回**整个结果对象** { list, hasMore, total, counts }，
// 不再只吐数组 —— 调用方需要 hasMore 才能触底加载（2026-11-03 修复「第 101 单看不到」）。
// 老调用方如需纯数组：const list = (await getOrders()).list || []。
// scope='mine'：即使身份是管理员也按顾客口径返回（本人单、无管理侧字段）——
// 「我的订单」入口专用；「订单管理」入口不传，保持管理视角全量。
async function getOrders(status, page, scope) {
  try {
    const res = await callFunction('getOrders', {
      status: status || '',
      page: Number(page) || 0,
      pageSize: 50,
      scope: scope === 'mine' ? 'mine' : '',
      viewAs: viewAsFlag()
    });
    return {
      list: (res && res.list) || [],
      hasMore: !!(res && res.hasMore),
      total: (res && res.total) >= 0 ? res.total : -1,
      counts: (res && res.counts) || null,
      isAdmin: !!(res && res.isAdmin),
      errMsg: (res && res.errMsg) || ''
    };
  } catch (e) {
    return { list: [], hasMore: false, total: -1, counts: null, isAdmin: false, errMsg: String((e && e.message) || e) };
  }
}

// 取单个订单详情（含服务端生成的发货单临时链接 shipImageUrl）。
// 🚨 v1.5.78：orderNo 是「商户订单号」，orderId 是库主键。
//    微信订单中心跳回小程序时只带订单号（Path 里的 `${商品订单号}` 占位符），
//    所以两个都传：服务端按 orderId → orderNo 依次查。
// 🚨 v1.5.164：订单只来自云端。云函数没通 / 订单不存在一律返回 null（不再回退本地演示订单）。
async function getOrder(orderId, orderNo) {
  try {
    const res = await callFunction('getOrder', { orderId: orderId || '', orderNo: orderNo || '', viewAs: viewAsFlag() });
    if (res && res.success && res.order) return res.order;
  } catch (e) {
    // 云函数调用失败：交给页面显示「订单读取失败」，不造本地假单
  }
  return null;
}

// 管理员发货：上传发货单图片到云存储，回传 fileID
async function uploadShipImage(tempFilePath) {
  const ext = (tempFilePath.split('.').pop() || 'png').split('?')[0];
  const cloudPath = `ship/${Date.now()}-${Math.floor(Math.random() * 1e6)}.${ext}`;
  const res = await wx.cloud.uploadFile({ cloudPath, filePath: tempFilePath });
  return res.fileID;
}

async function shipOrder({ orderId, imageFileID, shippingNo }) {
  return callFunction('shipOrder', { orderId, imageFileID, shippingNo: shippingNo || '' });
}

// 管理员取消发货：把订单从 shipped 回退到 pending，清空发货单照片与物流单号。
// 本地状态回退，不碰 ERP。失败时后端返回 { success:false }，**不会**抛异常，必须显式判断。
async function cancelShipOrder({ orderId }) {
  const res = await callFunction('cancelShipOrder', { orderId });
  if (!res || res.success === false) {
    const err = new Error((res && res.errMsg) || '取消发货失败');
    err.reason = (res && res.reason) || '';
    throw err;
  }
  return res;
}

// 删除订单（用户删自己的、管理员删任意人的）。
// 🚨 云端强校验：已开单 / 已发货（含已收货）一律拒绝，返回 { success:false, errMsg, reason }。
// ⚠️ 云函数失败返回的是 { success:false }，**不会抛异常**，调用方必须显式判断，
//    否则会出现「提示已删除、实际还在」的静默误报。
async function deleteOrder({ orderId }) {
  const res = await callFunction('deleteOrder', { orderId });
  if (!res || res.success === false) {
    const err = new Error((res && res.errMsg) || '删除失败');
    err.reason = (res && res.reason) || '';
    throw err;
  }
  return res;
}

// 管理员发货前编辑订单：提交 productId+unit+quantity 列表，由服务端按授权重算单价与合计。
// 管理员可额外传 unitPrice（手动改价）与 billDiscount（整单折扣，0.95 = 95折）；
// 顾客本人只能改数量，传了价格/折扣服务端会拒绝。
async function updateOrderItems({ orderId, items, billDiscount, remark }) {
  const payload = { orderId, items };
  if (billDiscount != null && billDiscount !== '') payload.billDiscount = billDiscount;
  // 透传备注：与云函数口径一致 —— 仅当显式传字符串时才覆盖，
  // 否则会让 saveEdit 在没动备注框时把已有备注清空。
  if (typeof remark === 'string') payload.remark = remark.slice(0, 200);
  return callFunction('updateOrderItems', payload);
}

// 开单到 ERP（管家婆云辉煌）：管理员在订单详情点「开单到ERP」时调用。
// billDiscount 传本次开单用的整单折扣；不传则用订单上存的。
// etypeid 传本次开单的**经手人（职员编号）**：
//   不传 / 传空 → ERP 单据不指定经手人，业绩**不会**算到开单人头上
//   ——「帮同事代开单」就靠这个，否则 ERP 默认按开单人归属，同事的客户会算到自己名下。
// 失败时后端返回 { success:false, errMsg }，**不会**抛异常，调用方必须显式判断。
async function pushOrderToErp({ orderId, billDiscount, etypeid }) {
  const payload = { action: 'pushOrder', orderId: orderId };
  if (billDiscount != null && billDiscount !== '') payload.billDiscount = billDiscount;
  if (etypeid != null && String(etypeid).trim() !== '') payload.etypeid = String(etypeid).trim();
  return callFunction('erpApi', payload);
}

// 读ERP 直连配置：订单详情要据此判断「开单到ERP」按钮是否可用（未启用则给出引导）
// v1.8.155：改走 services/erp 的带缓存读取（10 分钟），避免每次进订单详情都打一次 getConfig
const erpSvc = require('../../../services/erp');
async function getErpApiConfig() {
  return erpSvc.erpApiGetConfig();
}

// 撤销已开单：删除 ERP 单据 + 清除小程序侧开单标记，订单回到「待开单」。
//   dryRun: true → 只探测不真删（用于确认删除接口是否可用）
//   clearOnly: true → ERP 单据已由人工在管家婆删掉，这里只清标记
// 返回体带 log（逐个候选接口的尝试结果），前端必须展示，否则等于没诊断。
async function cancelErpOrder({ orderId, dryRun, clearOnly }) {
  const payload = { action: 'cancelOrder', orderId: orderId };
  if (dryRun) payload.dryRun = true;
  if (clearOnly) payload.clearOnly = true;
  return callFunction('erpApi', payload);
}

// 查 ERP 实时库存：入参型号数组，返回 { model: 数量 }。
// 失败时抛错由调用方兜底 —— 开单不能因为查不到库存就卡死。
async function getErpStock(models) {
  if (!models || !models.length) return { success: true, map: {}, log: [] };
  return callFunction('erpApi', { action: 'stock', models: models });
}

// 缺货告警推送到企业微信群（管理员在开单前主动触发）。不带金额——告警只关心货。
async function pushShortage({ orderId, orderNo, customer, shortages }) {
  return callFunction('notifyAdmin', {
    action: 'pushShortage',
    orderId: orderId,
    orderNo: orderNo,
    customer: customer,
    shortages: shortages
  });
}

module.exports = {
  createOrder, getOrders, getOrder, uploadShipImage, shipOrder, cancelShipOrder, deleteOrder,
  updateOrderItems, pushOrderToErp, getErpApiConfig, cancelErpOrder,
  getErpStock, pushShortage
};
