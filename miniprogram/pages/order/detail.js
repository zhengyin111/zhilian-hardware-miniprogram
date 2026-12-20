const { themed } = require('../../utils/theme');
const tabHost = require('../../utils/tab-host');
// pages/order/detail.js
// 订单详情：所有角色均可查看，含型号 / 类别 / 数量 / 单价 / 金额。
// 管理员在此完成订单全流程：编辑订单（含手动改单价 + 整单折扣）→ 开单到 ERP → 去发货。
//
// 金额三层口径，别混：
//   items[].unitPrice  单价（管理员可改；默认按客户权限价）
//   subtotal           Σ 单价 × 数量（未折扣）
//   total              折后应付 = subtotal × billDiscount，列表与 ERP 开单都用它
const { getOrder, updateOrderItems, shipOrder, cancelShipOrder, pushOrderToErp, getErpApiConfig, cancelErpOrder, getErpStock, pushShortage } = require('./services/order');
const { driveJob } = require('../../services/erp');
const { getCart, saveCart } = require('../../utils/cart');
const { confirm: modalConfirm } = require('../../utils/modal');
const { copyOnPage, retryOnPage } = require('../../utils/clipboard');

const STATUS_TEXT = {
  pending: '待发货',
  shipped: '已发货',
  received: '已收货'
};

function r2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// 云数据库的 serverDate 回读到端上可能是 Date / ISO 字符串 / {$date:...} 三种形态，
// 判断「开单跑了多少秒」要能统一取到毫秒，取不到就返回 0（调用方走兜底）。
function toMs(v) {
  if (!v) return 0;
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'string') { const t = new Date(v).getTime(); return isFinite(t) ? t : 0; }
  if (v.$date) return Number(v.$date) || 0;
  return 0;
}

// 整单折扣归一化（与云函数 updateOrderItems / erpApi 完全同口径：0.95 = 95折）
// 1~10 的小数视为笔误 → 不打折：绝不能把 1.5 当成 1.5%，那是98.5 折几乎白送
function normDiscount(v) {
  let d = Number(v);
  if (!isFinite(d) || d <= 0) return 1;
  if (d > 1) {
    if (d >= 10 && d <= 100) d = d / 100;
    else return 1;
  }
  if (d <= 0 || d >= 1) return 1;
  return Math.round(d * 10000) / 10000;
}

// 把订单原始项规整为展示用结构：补单价、类别名、金额（单价×数量）
// stock 由 loadStock()异步回填（ERP 实时库存），回填前stockText 为「查库存…」
function normalize(items) {
  return (items || []).map(function (i) {
    const qty = i.quantity || 0;
    const unit = i.unitPrice != null ? i.unitPrice : (i.retailPrice || 0);
    return Object.assign({}, i, {
      categoryName: i.categoryName || '',
      unitPrice: unit,
      // 人工改过价的行标记出来，编辑时可提示「权限价 ¥X」
      priceEdited: !!i.priceEdited,
      defaultUnitPrice: i.defaultUnitPrice != null ? i.defaultUnitPrice : unit,
      amount: r2(unit * qty),
      // 库存展示用的预置字段（避免 WXML 里调 JS 方法 —— 小程序模板不支持）
      stock: null,
      stockText: '',
      short: false
    });
  });
}

// 库存回填后的展示态计算：写进 data 的字段必须是纯数据，
// 「是否缺货」在这里算好给 WXML 直接绑定。
function applyStock(items, map) {
  return (items || []).map(function (i) {
    // 先按原始 model 命中；取不到再按归一化型号兜底（需求④：避免型号空格/大小写差异
    // 导致库存明明有却显示「未知」，进而开单无法推送缺货）。
    let n = map ? map[i.model] : null;
    if ((n === null || n === undefined) && map) n = map[normModel(i.model)];
    if (n === null || n === undefined) {
      return Object.assign({}, i, { stock: null, stockText: '未知', short: false });
    }
    const short = Number(i.quantity || 0) > Number(n);
    return Object.assign({}, i, { stock: Number(n), stockText: String(n), short: short });
  });
}

// 与 erpApi.normModelKey 同口径的轻量归一化（前端侧兜底匹配用）：
// 去首尾空格、转小写、空格/下划线 → 连字符、合并多余连字符。
function normModel(m) {
  return String(m == null ? '' : m).trim().toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

// 汇总缺货明细，供开单前告警与企微推送使用
function collectShortages(items) {
  return (items || []).filter(function (i) { return i.short; })
    .map(function (i) {
      return { model: i.model, need: i.quantity || 0, stock: i.stock, missing: Math.max(0, (i.quantity || 0) - (i.stock || 0)) };
    });
}

function sumAmount(items) {
  return r2((items || []).reduce(function (s, i) { return s + (i.amount || 0); }, 0));
}

// 按订单所属客户的价目授权，本地即时解析某商品的下单价（与 pick 页、服务端 updateOrderItems 口径一致）
function resolveOwnerPrice(p, auth) {
  const a = auth || { wholesale: false, dealer: false, dealerBrands: [] };
  let price = p.retailPrice != null ? p.retailPrice : 0;
  if (a.wholesale && p.wholesalePrice != null) price = Math.min(price, p.wholesalePrice);
  if (a.dealer && p.brand && (a.dealerBrands || []).indexOf(p.brand) >= 0 && p.dealerPrice != null) price = Math.min(price, p.dealerPrice);
  return price;
}

// 折扣中文文案：0.95 → 「95折」
// ⚠️ 不能写成 d*100/10，否则 0.95 会显示成「9.5折」；中文「N折」按百分数说，
// 9.5折 会被读成只付 9.5%，比实际便宜 10 倍。
function discountLabel(d) {
  if (!(d < 1)) return '';
  return (Math.round(d * 10000) / 100) + '折';
}

const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 订单', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 订单' });
  },

  data: {
    orderId: '',
    orderNo: '',
    admin: false,
    status: 'pending',
    statusText: '待发货',
    items: [],
    subtotal: 0,          // 未折扣小计
    total: 0,             // 折后应付
    billDiscount: 1,      // 整单折扣（比率，0.95 = 95折）
    discountInput: '1',   // 输入框里的折扣值（便于显示 0.95 而不是 0.9500000001）
    discountText: '',     // 「95折」文案
    hasDiscount: false,
    editMode: false,
    editItems: [],
    editSubtotal: 0,
    editTotal: 0,
    shipImage: '',
    shippingNo: '',
    shipFileID: '',
    ownerAuth: null,
    owner: false,          // 查看者即订单本人（非管理员）—— 待发货时可自行修改
    canEdit: false,        // 是否展示「修改 / 编辑订单」入口
    editLinkLabel: '修改订单',
    // 客户与收货信息（代客单显示客户快照；shipTo 是下单时确认的地址）
    // customerText 由云端解析：档案备注名 → 档案「公司 · 姓名」→ 代客快照 → 下单人资料
    customerText: '',
    // 对应的 ERP 客户名（客户档案里绑定的管家婆客户），管理员开单前核对用
    customerErp: '',
    // 是否已关联客户档案（云端给）：未关联时客户名显示黄色，与列表两态配色一致
    customerLinked: false,
    forCustomerFlag: false,
    shipTo: null,
    // 订单备注（需求①：详情展示 + 一键复制；编辑态与开单前都可改，共用 editRemark）
    remark: '',
    editRemark: '',
    remarkSaving: false,
    // 复制兜底：剪贴板接口在真机上会 fail，彻底失败时把内容摊开并自动全选
    copyText: '',
    copyLen: 0,        // 文本长度：WXML 不能调 .length，全选范围得在 JS 里算好
    copyFocus: false,
    copyFix: '',       // 「怎么办」：如后台未声明剪贴板时给管理员的修复路径
    copyErr: '',
    showCopy: false,
    // 退回购物车：搬运中标记，防重复点击（会重复累加数量）
    backingToCart: false,
    // ERP 开单
    erpSynced: false,
    erpBillNo: '',
    erpStatusText: '待开单',
    erpError: '',
    erpTrace: [],
    erpTraceMs: 0,
    erpLocked: false,      // 已开单 → 锁定改价与折扣
    erpEnabled: false,     // ERP 直连是否已启用
    // 本次开单的经手人（职员编号）。**默认自动带出客户档案上的经手人**，不用手填。
    // 🚨 这是「帮同事开单」的关键：ERP 界面默认把经手人当成开单人，代开单会把同事的业绩
    //    算到自己名下。所以口径是「跟着客户走」：客户归谁，这笔业绩就算谁。
    etypeInput: '',
    // 自动带出来的那位（客户档案上的经手人，用于界面提示「已带出谁」）
    etypeFromCustomer: '',
    // 客户档案上的经手人**原始编号**（供「按客户档案带出」一键恢复）
    customerEtypeRaw: '',
    // ERP 设置里的「默认经手人」：客户档案读不到经手人时，开单留空就会用它
    // （2026-10-13 口径：一律走默认编号）。详情页要显示出来，不能让人猜。
    defaultEtypeid: '',
    defaultEtypeName: '',
    pushingErp: false,
    erpPushSec: 0,         // 开单已进行的秒数（按钮上实时显示，避免「一直转圈」像是卡死）
    cancellingErp: false,// 撤销开单进行中（防重复点击，删除不可逆，必须挡住）
    cancellingShip: false, // 取消发货进行中（防重复点击，回退动作只挡一次）
    clearingMark: false,   // 仅清标记进行中（与撤销互斥，两个按钮各自转圈）
    probing: false,        // 删除接口探测进行中（只读任务，不会删任何东西）
    probingBill: false,    // 单据反查诊断进行中（只读：只问方法清单 + 查一次网格）
    // 操作结果常驻显示：撤销 / 撤销探测的结果与逐条诊断日志直接落在页面上，
    // 不再只靠一闪而过的 showModal —— 否则失败原因永远看不到
    opLevel: 'info',
    opMsg: '',
    opLog: [],
    // 库存（ERP 实时）：开单前必须看到够不够
    stockLoading: false,
    stockReady: false,      // 库存是否已回填（false 时不报警，避免误报）
    stockMap: {},           // { model: 数量 }原始映射，改数量后据此重算缺货
    shortages: [],          // 缺货明细：[{ model, need, stock, missing }]
    hasShortage: false,
    warningText: '',        // 库存查询失败时的说明（不阻断开单，只提示）
    loading: true
  },

  onLoad(options) {
    const admin = options.admin === '1';
    // 入口模式（2026-11-05 老板需求）：admin=1 = 从「订单管理」进入（显示库存数量）；
    // 不带 = 从「我的订单」进入（不显示库存）。URL 参数只决定**库存这一个显示项**，
    // 其余管理功能（ERP 卡/改价/编辑）仍以服务端身份为准 —— 伪造 &admin=1 的非管理员
    // 依然看不到管理侧任何东西。
    this._adminEntry = admin;
    this.setData({
      orderId: options.orderId || '',
      orderNo: options.orderNo || options.orderId || '',
      admin: admin,
      // 库存显示项：入口决定初值，load() 里再按「身份 && 入口」校正
      showStock: admin,
      // 非管理员即订单本人（普通用户列表仅返回本人订单），待发货可自行修改
      owner: !admin
    });
  },

  onShow() {
    // 从「添加型号」选择器返回时，合并待添加项；否则正常加载
    if (this.data.editMode) {
      this.mergePendingAdds();
    } else {
      this.load();
    }
  },

  async load() {
    this.setData({ loading: true });
    // 🚨 v1.5.78：微信订单中心跳回只带订单号（Path 里 ${商品订单号} 占位符），
    //    没有 orderId。两个都传，服务端按 orderId → orderNo 依次查。
    const order = await getOrder(this.data.orderId, this.data.orderNo);
    if (!order) {
      this.setData({ loading: false });
      return;
    }
    // 🚨 管理员身份以服务端下发的 isAdmin 为准，覆盖 onLoad 里 URL 的 admin=1（URL 可伪造）。
    //    非管理员即便在链接里加 &admin=1 也看不到「开单到ERP」按钮、改价入口等。
    // 🚨 身份与「库存显示项」分离（2026-11-06 修正 v1.5.56 事故）：
    //    管理功能（ERP 卡/改价/编辑/ERP 客户名）一律随**身份**（isAdmin）——
    //    管理员在「我的订单」里也能核对客户 ERP 信息；唯一随**入口**走的是库存显示
    //    （showStock = 管理员 && 从「订单管理」进入），「我的订单」不显示也不查库存。
    const isAdmin = order.isAdmin === true;
    const showStock = isAdmin && this._adminEntry === true;
    const items = normalize(order.items);
    const subtotal = order.subtotal != null ? order.subtotal : sumAmount(items);
    const discount = normDiscount(order.billDiscount);
    const total = order.total != null ? order.total : r2(subtotal * discount);
    const erpSynced = order.erpStatus === 'synced';
    this.setData({
      // 🚨 v1.5.78：回填真实主键。微信订单中心跳回只带订单号，URL 里没有 orderId；
      //    若不回填，后面 10 处写操作（发货/改价/开单/取消…）都会传空 orderId → 全部写坏。
      orderId: order.orderId || order._id || this.data.orderId,
      orderNo: order.orderNo || this.data.orderNo,
      status: order.status || 'pending',
      statusText: STATUS_TEXT[order.status] || order.status || '待发货',
      items: items,
      subtotal: r2(subtotal),
      total: r2(total),
      billDiscount: discount,
      discountInput: String(discount),
      discountText: discountLabel(discount),
      hasDiscount: discount < 1,
      // 🚨 管理功能随身份（服务端权威），库存显示随入口（showStock）
      admin: isAdmin,
      owner: !isAdmin,
      showStock: showStock,
      // 优先用服务端生成的临时链接，确保顾客端可查看（绕开存储 ACL）
      shipImage: order.shipImageUrl || order.shipImage || '',
      shippingNo: order.shippingNo || '',
      shipFileID: order.shipImage || '',
      ownerAuth: order.ownerAuth || { wholesale: false, dealer: false, dealerBrands: [] },
      editMode: false,
      editItems: [],
      // ERP 开单状态
      erpSynced: erpSynced,
      erpBillNo: order.erpBillNo || '',
      // 经手人：① 上次实际用过的（含失败前手填的）→ ② 客户档案上的经手人自动带出 → ③ 空。
      // 不手填也能对：老板在 ERP 网页端开单不用填，就是因为 ERP 前端替他带出了客户的经手人；
      // 我们走接口没有那个前端，所以自己带 —— 值在「绑定 ERP 客户」时已从 ERP 读回并存下。
      etypeInput: order.erpEtypeid || order.customerEtypeid || '',
      etypeFromCustomer: order.customerEtypeid
        ? (order.customerEtypeName || order.customerEtypeid) : '',
      customerEtypeRaw: order.customerEtypeid || '',
      // 默认经手人（ERP 设置）：读不到客户经手人时，开单留空会统一归它
      defaultEtypeid: order.defaultEtypeid || '',
      defaultEtypeName: order.defaultEtypeName || '',
      erpStatusText: erpSynced ? '已开单' : '待开单',
      erpError: order.erpError || '',
      // 开单分段耗时（云端每完成一步写一次）：排查「开单慢/超时」的唯一现场证据
      erpTrace: Array.isArray(order.erpTrace) ? order.erpTrace : [],
      erpTraceMs: Number(order.erpTraceMs) || 0,
      // 客户与收货信息：优先用云端解析结果（档案备注名 → 档案「公司·姓名」→ 代客快照），
      // 云函数未升级时回退到快照本地拼；收货地址是下单时确认的 shipTo
      customerText: order.customerText || (order.forCustomer
        ? ((order.forCustomer.company || '') + (order.forCustomer.name ? ' · ' + order.forCustomer.name : ''))
        : ''),
      // ERP 客户名（档案绑定）：**仅管理员**核对开单对象用，顾客端一律空
      //（云端已对非管理员置空；这里挡本地回落——raw 订单里带着 forCustomer.erpName）
      customerErp: isAdmin
        ? (order.customerErp || (order.forCustomer && order.forCustomer.erpName) || '')
        : '',
      customerErpBtypeid: (order.forCustomer && order.forCustomer.erpBtypeid) || '',
      customerLinked: order.customerLinked != null
        ? !!order.customerLinked
        : !!(order.customerText || order.forCustomer),
      forCustomerFlag: !!order.forCustomer,
      // 订单备注：详情展示、编辑态、开单前输入共用同一份值
      remark: order.remark || '',
      editRemark: order.remark || '',
      // 收货地址：优先下单时确认的 shipTo；老单没存则回落到客户档案地址（云端已解析好）
      shipTo: order.shipTo || (order.customerAddress ? {
        name: order.customerContact || '',
        phone: order.customerPhone || '',
        address: order.customerAddress,
        from: '客户档案'
      } : null),
      // 已开单后禁止改价改折扣：单据已在 ERP 入账，两边金额必须一致
      erpLocked: erpSynced,
      // 编辑入口：管理员可在「待发货 / 已发货」编辑；订单本人仅「待发货」可自行修改
      canEdit: (isAdmin && (order.status === 'pending' || order.status === 'shipped')) || (this.data.owner && order.status === 'pending'),
      editLinkLabel: (isAdmin && order.status === 'shipped') ? '编辑订单 / 重发' : (this.data.owner ? '修改订单' : '编辑订单'),
      // 库存是异步的，先清空上一轮的结论，避免旧库存配新数量算出错误的缺货
      stockReady: false,
      stockMap: {},
      shortages: [],
      hasShortage: false,
      warningText: '',
      loading: false
    });
    // 管理员才需要知道 ERP 直连是否可用（决定「开单到ERP」按钮点下去的表现）；
    // 库存查询只在「订单管理」入口发起（showStock）——「我的订单」不查、也不显示。
    if (this.data.admin) {
      this.loadErpFlag();
      if (this.data.showStock) this.loadStock();
    }
  },

  // 拉 ERP 实时库存并标注缺货。
  // ⚠️ 查库存失败**不阻断页面**：库存是辅助信息，不能因为 ERP 查询慢/失败就白屏或开不了单，
  //但必须把「查不到」明确说出来 —— 否则管理员会误以为库存充足。
  async loadStock() {
    const items = this.data.items || [];
    const models = items.map((i) => i.model).filter((m) => m);
    if (!models.length) return;
    this.setData({ stockLoading: true });
    try {
      const res = await getErpStock(models);
      if (!res || res.success === false) {
        this.setData({
          stockLoading: false, stockReady: false, hasShortage: false, shortages: [],
          warningText: (res && res.errMsg) || '库存查询失败'
        });
        return;
      }
      // 🚩 快照里没有的型号 = 「未知」，不是「缺货」。
      //   只有**确实取到数量**的型号才参与缺货判定；否则会出现
      //   「库存快照不全 → 一堆型号被误报缺货 → 白白不敢接单」。
      //   res.stockKnown=false 表示快照整个是空的，此时一律不报警。
      const stockMap = res.map || {};
      const knownModels = models.filter((m) => stockMap[m] != null);
      const withStock = applyStock(items, stockMap);
      const shortages = knownModels.length ? collectShortages(withStock) : [];
      const unknown = models.filter((m) => stockMap[m] == null);
      const logs = (res && res.log) || [];
      this.setData({
        items: withStock,
        stockLoading: false,
        // stockReady 只表示「拿到了足够的库存数据可据此报警」
        stockReady: knownModels.length > 0,
        stockMap: stockMap,
        shortages: shortages,
        hasShortage: shortages.length > 0,
        warningText: !knownModels.length
          ? '库存快照里没有这些型号（ERP 编码对不上或快照未刷新），暂不做缺货判断。可在产品列表点「刷新库存」更新；开单时 ERP 会逐行精确核对，型号没对应会被拦下。'
          : (unknown.length ? (unknown.length + ' 个型号库存未知（不在快照里），未参与缺货判断；开单时 ERP 会逐行精确核对') : '')
      });
      // 日志只在有异常时打印，避免每次进详情页都刷屏
      if (logs.length) console.warn('[订单详情] 库存快照：', logs);
    } catch (e) {
      this.setData({
        stockLoading: false, stockReady: false, hasShortage: false, shortages: [],
        warningText: String((e && e.message) || e || '库存查询失败')
      });
    }
  },

  // 只取「是否启用」这一个标记，读失败不打断页面
  async loadErpFlag() {
    try {
      const res = await getErpApiConfig();
      this.setData({ erpEnabled: !!(res && res.success && res.config && res.config.enabled) });
    } catch (e) {
      this.setData({ erpEnabled: false });
    }
  },

  // ===== 管理员编辑订单 =====
  // 待发货：编辑后「保存修改」；已发货：编辑后「保存并重新发货」（沿用原发货单照片覆盖更新）
  enterEdit() {
    if (this.data.status !== 'pending' && this.data.status !== 'shipped') return;
    // 已开 ERP 单据的订单：金额已经在 ERP 入账，再改会造成两边对不上。
    // 与其让他改完开单失败，不如在这里就说清楚。
    if (this.data.erpLocked) {
      wx.showModal({
        title: '已开单，不能改价',
        content: '该订单已在 ERP 生成单据（' + (this.data.erpBillNo || '-') + '）。\n\n' +
          '如需调整金额，请先在管家婆里撤销或修改该单据，再回来操作。',
        showCancel: false
      });
      return;
    }
    this.setData({
      editMode: true,
      editItems: this.data.items.map(function (i) { return Object.assign({}, i); }),
      // 备注随订单进编辑态，保存时一并落库（需求①：用户/管理员改单都可改备注）
      editRemark: this.data.remark || ''
    });
    this.recomputeEditTotal();
  },

  cancelEdit() {
    this.setData({ editMode: false, editItems: [] });
  },

  removeItem(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const editItems = this.data.editItems.slice();
    if (idx < 0 || idx >= editItems.length) return;
    editItems.splice(idx, 1);
    this.setData({ editItems: editItems });
    this.recomputeEditTotal();
  },

  addItem() {
    wx.navigateTo({ url: '/pages/order/pick?orderId=' + this.data.orderId });
  },

  // 把这张单的商品放回购物车（顾客想改数量 / 再下一单时的入口）。
  // 为什么放在详情页而不是订单列表卡片上：列表里点卡片是「看看这张单」，
  //   旧版直接退回购物车会让管理员开单动线被打断，也让顾客莫名其妙多了一车货。
  // 口径：同款同单位（key = productId_unit）只累加数量，不清空现有购物车 ——
  //   避免把用户正在凑的另一单冲掉。原订单本身不受影响（提交后是新单）。
  async backToCart() {
    if (this.data.backingToCart) return;
    const items = (this.data.items || []).filter(function (i) {
      return i && i.productId && (Number(i.quantity) || 0) > 0;
    });
    if (!items.length) { wx.showToast({ title: '这张单没有商品明细', icon: 'none' }); return; }

    this.setData({ backingToCart: true });
    const r = await modalConfirm({
      title: '退回购物车',
      content: '把这张单的 ' + items.length + ' 个型号放回购物车，可改数量后重新提交。\n' +
        '已在车里的同款会累加数量，原订单不受影响。',
      confirmText: '放回',
      cancelText: '取消'
    });
    if (!r || !r.ok) {
      this.setData({ backingToCart: false });
      // 交互铁律：点了必须有痕迹。取消也要告诉用户「什么都没做」，静默取消＝"没反应"。
      // ⚠️ 不用 setOpMsg —— 那块结果区只渲染在管理员的撤销卡片里，顾客看不见。
      wx.showToast({
        title: (r && r.err && r.err !== 'cancel') ? '确认框未弹出，请重试' : '已取消，购物车没动',
        icon: 'none'
      });
      return;
    }

    const cart = getCart();
    items.forEach(function (it) {
      const unit = it.unit || '';
      const key = it.productId + '_' + unit;
      const exist = cart.find(function (c) { return c.key === key; });
      if (exist) {
        exist.quantity += Number(it.quantity) || 0;
        return;
      }
      // 订单 items 是下单时购物车项的完整快照。老数据缺价目字段时用 unitPrice 兜底，
      // 否则购物车 decorateCartItem 按角色重算价目会算出 NaN（Math.min 对 undefined）。
      const fallback = it.unitPrice;
      cart.push({
        key: key,
        productId: it.productId,
        model: it.model || '',
        brand: it.brand || '',
        categoryId: it.categoryId || '',
        categoryName: it.categoryName || '',
        summary: it.summary || '',
        unit: unit,
        quantity: Number(it.quantity) || 0,
        unitPrice: fallback,
        retailPrice: it.retailPrice != null ? it.retailPrice : fallback,
        wholesalePrice: it.wholesalePrice != null ? it.wholesalePrice : fallback,
        dealerPrice: it.dealerPrice != null ? it.dealerPrice : fallback,
        params: it.params || [],
        image: it.image || ''
      });
    });
    saveCart(cart);
    wx.showToast({ title: '已退回购物车', icon: 'success', duration: 600 });
    const that = this;
    setTimeout(function () {
      tabHost.goTab('cart', {
        complete: function () { that.setData({ backingToCart: false }); }
      });
    }, 400);
  },

  // 从选择器带回的待添加项（按 productId+unit 合并数量）
  mergePendingAdds() {
    const key = 'pendingOrderAdds_' + this.data.orderId;
    const adds = wx.getStorageSync(key) || [];
    if (!adds.length) return;
    const auth = this.data.ownerAuth || { wholesale: false, dealer: false, dealerBrands: [] };
    const editItems = this.data.editItems.slice();
    adds.forEach(function (a) {
      const exist = editItems.find(function (i) { return i.productId === a.productId && (i.unit || '') === (a.unit || ''); });
      if (exist) {
        exist.quantity += a.quantity;
      } else {
        // 本地按「客户权限」即时解析单价并写入，选中后编辑列表立即显示对应权限价格（无需等保存）
        const unitPrice = resolveOwnerPrice(a, auth);
        editItems.push(Object.assign({}, a, { unitPrice: unitPrice }));
      }
    });
    wx.removeStorageSync(key);
    this.setData({ editItems: editItems });
    this.recomputeEditTotal();
  },

  // 重算编辑态每项的金额与合计（单价×数量）；新增项单价由 pick 回传或本地按授权兜底
  // 数量一变，缺货结论也要跟着变 —— 改数量后不能还显示旧的「库存充足」
  recomputeEditTotal() {
    const ready = this.data.stockReady;
    const map = this.data.stockMap || {};
    let editItems = this.data.editItems.map(function (i) {
      const qty = i.quantity || 0;
      const unit = i.unitPrice != null ? i.unitPrice : (i.retailPrice || 0);
      return Object.assign({}, i, {
        unitPrice: unit,
        amount: r2(unit * qty)
      });
    });
    if (ready) editItems = applyStock(editItems, map);
    const subtotal = sumAmount(editItems);
    // 折扣即时预览，让老板在保存前就能看到折后应收是多少
    const d = normDiscount(this.data.discountInput);
    const total = r2(subtotal * d);
    const shortages = ready ? collectShortages(editItems) : [];
    this.setData({
      editItems: editItems,
      editSubtotal: subtotal,
      editTotal: total,
      billDiscount: d,
      discountText: discountLabel(d),
      hasDiscount: d < 1,
      shortages: shortages,
      hasShortage: shortages.length > 0
    });
  },

  // 整单折扣输入：0.95 = 95折；也容忍填 95（自动换算）；留空视为不打折
  onDiscountInput(e) {
    this.setData({ discountInput: e.detail.value });
    this.recomputeEditTotal();
  },

  // 点「恢复原价」清空折扣
  resetDiscount() {
    this.setData({ discountInput: '1' });
    this.recomputeEditTotal();
  },

  // 本次开单的经手人（职员编号）：**通常不用动** —— 已按客户自动带出。
  // 留空 = 不指定，业绩不归属任何人；改了只影响这一单（不改客户档案）。
  // 只做去空格，不校验编号是否存在 —— 编号对不对由 ERP 在开单时报错，我们不猜。
  onEtypeInput(e) {
    this.setData({ etypeInput: String(e.detail.value || '').trim() });
  },

  // 一键恢复「客户档案上那位经手人」（改错了/清空了再点回来）
  useCustomerEtype() {
    const v = this.data.customerEtypeRaw || '';
    if (!v) {
      wx.showToast({ title: '没读到该客户的经手人', icon: 'none' });
      return;
    }
    this.setData({ etypeInput: v });
    wx.showToast({ title: '已按客户档案带出', icon: 'none' });
  },

  // 管理员手动改单价：失焦时取值，非数字回退为该行权限价
  onPriceEdit(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const editItems = this.data.editItems.slice();
    if (idx < 0 || idx >= editItems.length) return;
    const raw = String(e.detail.value || '').trim();
    const n = Number(raw);
    const def = editItems[idx].defaultUnitPrice != null ? editItems[idx].defaultUnitPrice : editItems[idx].unitPrice;
    if (raw === '' || !isFinite(n) || n < 0) {
      // 传空 = 恢复成客户权限价
      editItems[idx].unitPrice = def;
      editItems[idx].priceEdited = false;
    } else {
      editItems[idx].unitPrice = r2(n);
      editItems[idx].priceEdited = r2(n) !== r2(def);
    }
    this.setData({ editItems: editItems });
    this.recomputeEditTotal();
  },

  // 编辑态直接调整数量（步进器）：− / +，下限保 1 件
  stepQty(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const delta = Number(e.currentTarget.dataset.delta);
    const editItems = this.data.editItems.slice();
    if (idx < 0 || idx >= editItems.length) return;
    let q = (editItems[idx].quantity || 0) + delta;
    if (q < 1) q = 1;
    editItems[idx].quantity = q;
    this.setData({ editItems: editItems });
    this.recomputeEditTotal();
  },

  // 编辑态中间数字直接编辑数量（最小 1，避免误删）
  onQtyEdit(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const editItems = this.data.editItems.slice();
    if (idx < 0 || idx >= editItems.length) return;
    let n = parseInt(e.detail.value, 10);
    if (isNaN(n) || n < 1) n = 1;
    editItems[idx].quantity = n;
    this.setData({ editItems: editItems });
    this.recomputeEditTotal();
  },

  // 备注输入：编辑态与「开单到ERP」上方的输入框共用这一份状态
  onRemarkEdit(e) {
    this.setData({ editRemark: e.detail.value || '' });
  },

  // 仅保存备注（不改动商品/金额），走与编辑订单同一个落库入口。
  // 云端 updateOrderItems 收到空 items + 字符串 remark 时只更新备注，避免重算金额。
  async saveRemarkOnly(showToast) {
    const remark = String(this.data.editRemark || '').slice(0, 200);
    if (remark === String(this.data.remark || '')) return true;
    if (this.data.remarkSaving) return false;
    this.setData({ remarkSaving: true });
    try {
      const res = await updateOrderItems({ orderId: this.data.orderId, items: [], remark });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '备注保存失败');
      this.setData({ remark, remarkSaving: false });
      if (showToast !== false) wx.showToast({ title: '备注已保存', icon: 'success' });
      return true;
    } catch (e) {
      this.setData({ remarkSaving: false });
      wx.showModal({ title: '备注保存失败', content: String((e && e.message) || e || '未知错误'), showCancel: false });
      return false;
    }
  },

  async saveEdit() {
    if (!this.data.editItems.length) {
      wx.showToast({ title: '订单不能空', icon: 'none' });
      return;
    }
    // 提交单价与整单折扣；服务端只对**管理员**接受这两项，顾客自己改会被拒。
    // 未被人工改过的行不传 unitPrice，服务端会按客户权限价重算，
    // 这样客户权限变更后不会因为前端存了旧价而对不上。
    const items = this.data.editItems.map(function (i) {
      const row = { productId: i.productId, unit: i.unit || '', quantity: i.quantity };
      if (i.priceEdited) row.unitPrice = i.unitPrice;
      return row;
    });
    const isReship = this.data.status === 'shipped';
    wx.showLoading({ title: '保存中…', mask: true });
    try {
      const patch = { orderId: this.data.orderId, items: items };
      if (this.data.admin) patch.billDiscount = this.data.discountInput;
      // 备注随编辑一并落库（需求①：管理员改单可改备注；普通用户改单也会带上当前备注）
      patch.remark = String(this.data.editRemark || '').slice(0, 200);
      const res = await updateOrderItems(patch);
      // 云函数返回 {success:false} 时不会抛错，必须显式判断，否则会提示"已保存"但其实没改
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      // 已发货订单编辑后，沿用原发货单照片覆盖重新发货
      if (isReship) {
        if (!this.data.shipFileID) {
          wx.hideLoading();
          wx.showToast({ title: '请先「仅修改发货照片」上传发货单', icon: 'none' });
          return;
        }
        const rs = await shipOrder({ orderId: this.data.orderId, imageFileID: this.data.shipFileID, shippingNo: this.data.shippingNo });
        // 同上：云函数失败时不抛错，必须自己判，否则「保存成功」是假的
        if (!rs || rs.success === false) throw new Error((rs && rs.errMsg) || '重新发货失败');
      }
      wx.hideLoading();
      wx.showToast({ title: isReship ? '已重新发货' : '订单已更新', icon: 'success' });
      this.setData({ editMode: false, editItems: [] });
      this.load();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '保存失败', content: String((e && e.message) || e || '未知错误'), showCancel: false });
    }
  },

  // ===== 缺货告警 =====
  // 库存不足时的三选一：仍然开单 / 推送缺货到企微再开 / 取消。
  // ⚠️ 缺货**不阻断开单**：货可能正在途、可能被客户接受分批，先问人再决定。
  async confirmShortage() {
    if (!this.data.hasShortage) return true;
    if (this.data.stockLoading) {
      await new Promise(function (r) { setTimeout(r, 1500); });
    }
    if (!this.data.hasShortage) return true;
    const list = this.data.shortages.map(function (s) {
      return '· ' + s.model + '：需 ' + s.need + '，库存 ' + (s.stock === null ? '未知' : s.stock) + '，缺 ' + s.missing;
    }).join('\n');
    const res = await new Promise(function (resolve) {
      wx.showActionSheet({
        itemList: ['仍然开单（我知道了）', '推送缺货信息到企业微信后开单', '暂不开单'],
        success: function (r) { resolve(Number(r.tapIndex)); },
        fail: function () { resolve(2); }
      });
    });
    if (res === 0) return true;
    if (res === 1) {
      await this.pushShortageToWecom();
      return true;
    }
    return false;
  },

  // 推送缺货明细到企微群。推送失败要让管理员知道 —— 缺货没通知出去比开单慢更严重。
  async pushShortageToWecom() {
    wx.showLoading({ title: '推送中…', mask: true });
    try {
      const res = await pushShortage({
        orderId: this.data.orderId,
        orderNo: this.data.orderNo,
        // 客户名：ERP 客户名优先（customerErp = order.customerErp || forCustomer.erpName），
        // 其次页面展示名 customerText。历史 bug：这里错传成 orderNo（需求②）。
        customer: this.data.customerErp || this.data.customerText || '',
        shortages: this.data.shortages
      });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '推送失败');
      wx.showToast({ title: '缺货信息已推送', icon: 'success' });
      this._shortagePushed = true;
    } catch (e) {
      wx.hideLoading();
      wx.showModal({
        title: '缺货推送失败',
        content: String((e && e.message) || e || '未知错误') + '\n\n请到「我的 → 管理员区 → 通知设置」确认「缺货告警」对应的企业微信 Webhook 已保存。',
        showCancel: false
      });
    }
  },

  // ===== 开单到 ERP =====
  async pushToErp() {
    // 缺货推送去重标记：本次开单链路里只推一次（确认框里选「推送后开单」会先推，开单成功就不再重复推）
    this._shortagePushed = false;
    if (this.data.erpSynced) {
      wx.showModal({
        title: '已开单',
        content: '该订单已在 ERP 生成单据：' + (this.data.erpBillNo || '-') + '\n不会重复开单。',
        showCancel: false
      });
      return;
    }
    if (!this.data.erpEnabled) {
      wx.showModal({
        title: 'ERP 直连未启用',
        content: '请先到「我的 → 管理员区 → ERP 对接 → 直连设置」填好 ERP 账号并打开启用开关。',
        showCancel: false
      });
      return;
    }
    // 库存不足先问：这是唯一会让ERP 单据开出但货发不出的风险点
    if (!(await this.confirmShortage())) return;

    // 开单前提醒折扣与经手人：这是真正会影响单据的两个输入，值得确认一次。
    // 经手人尤其要说清——它是「业绩算谁头上」的开关，代客开单最容易在这里搞错。
    const d = this.data.billDiscount;
    const dText = d < 1 ? ('整单折扣 ' + discountLabel(d) + '，应收 ¥' + this.data.total) : ('应收 ¥' + this.data.total);
    const eType = this.data.etypeInput;
    const eText = eType
      ? ('经手人：' + eType
        + (eType === this.data.customerEtypeRaw
          ? '（客户档案指定的经手人 → 业绩归他，不算在你头上）'
          : '（业绩记在这位职员名下）'))
      : (this.data.defaultEtypeid
        ? ('经手人：不填 → 用默认经手人 ' + (this.data.defaultEtypeName || this.data.defaultEtypeid)
          + '（业绩归他）')
        : '经手人：不指定（业绩不归属任何人）');
    this.setOpMsg('info', '正在打开确认框…', []);
    const cr = await modalConfirm({
      title: '确认开单',
      content: '将按当前订单金额在 ERP 生成销售订单：\n' + dText + '\n' + eText + '\n\n确认开单？',
      confirmText: '确认开单'
    });
    if (cr.err && cr.err !== 'cancel') {
      this.setOpMsg('err', '确认框没能打开：' + cr.err, []);
      return;
    }
    if (!cr.ok) {
      this.setOpMsg('info', '已取消开单。', []);
      return;
    }

    // 开单前先把页面上的备注落库；ERP 推送读的正是订单 remark。
    // 失败就停在开单前，避免「ERP 摘要里没备注、页面上却写得很清楚」两边不一致。
    if (!(await this.saveRemarkOnly(false))) {
      this.setOpMsg('err', '备注未保存，已停止开单。', []);
      return;
    }

    // 代客单未绑定 ERP 客户：前端先拦（与服务端 pushOrder 守卫同口径），
    // 避免走一趟云端才被告知失败。开单只认已精确绑定的 ERP 客户，不做模糊搜索。
    // 普通单的绑定状态前端无从判断（存在 erpCustomers 映射里），由云端统一拦截。
    if (this.data.forCustomerFlag && !this.data.customerErpBtypeid) {
      wx.showModal({
        title: '不能开单到 ERP',
        content: '该客户还没绑定 ERP 客户，已阻止开单。\n\n开单只认已确认绑定的 ERP 客户，不会临时去 ERP 模糊搜索（避免开到名字相近的其他客户头上）。\n请到「客户与授权管理」为该客户绑定 ERP 客户后，再回来开单。',
        showCancel: false
      });
      return;
    }

    this.setData({ pushingErp: true, erpPushSec: 0 });
    wx.showLoading({ title: '提交开单…', mask: true });
    this._erpEarlyError = '';
    try {
      // 🚨 不再同步 await erpApi 的返回：ERP 登录 + 校验 + 存单首调常 5~20 秒，
      // 同步直调必撞 wx.cloud.callFunction 的 3 秒客户端硬上限（-504003 → "请稍后重试"），
      // 表现成"开单失败"，但服务端其实还在跑、跑完才回写 erpStatus/erpError。
      // 改走 fire-and-forget：下发即返回，由 erpApi 在自己实例里独立跑完并回写订单
      // （与 createOrder 自动开单同口径）；这里轮询订单 erpStatus，真正拿到结果再提示。
      // 客户端 3 秒超时是预期的、可忽略的，用 .catch 吞掉未处理拒绝。
      // 🚨 立即返回的失败必须抓住（2026-11-03「一直转圈」事故）：
      //    服务端在鉴权/开关/参数阶段就拒绝时**不会写订单状态**，轮询会空转到超时，
      //    用户只看到按钮一直转 —— 真因被 .catch(()=>{}) 吞掉了。
      //    这里把「有返回且 success===false」记下来，轮询下一轮立刻报出去。
      //    （正常慢请求会撞客户端 3 秒上限走 catch，这是预期的，不在这里处理。）
      pushOrderToErp({ orderId: this.data.orderId, billDiscount: this.data.billDiscount, etypeid: this.data.etypeInput })
        .then((r) => { if (r && r.success === false) this._erpEarlyError = String(r.errMsg || '开单请求被服务端拒绝'); })
        .catch(function () {});
      wx.hideLoading();
      wx.showToast({ title: '开单已提交，正在推送 ERP', icon: 'none' });
      const r = await this.pollErpPush();
      if (r.ok) {
        // 成功且仍有缺货：自动推企微（同原逻辑，仅确有缺货且库存已确认才推）
        if (this.data.hasShortage && !this._shortagePushed) {
          await this.pushShortageToWecom();
        }
        wx.showModal({
          // 「恢复」≠「开新单」：ERP 里已有同号单据时，服务端只把标记恢复回去，
          // ERP 里仍然只有那一张。标题与正文都要说清，否则没人敢再用这个功能。
          title: r.restored ? '已恢复到原单据（未开新单）' : '开单成功',
          content: (r.restored
            ? ('ERP 里已存在同号单据 ' + (r.billNo || '-') + '，已自动恢复「已开单」标记。\n'
              + '**没有开新单** —— ERP 里仍然只有这一张，小程序单号与 ERP 单号一致。\n'
              + '若这张单内容不对，请点「撤销开单」删掉它后重开。\n\n')
            : ('ERP 单号：' + (r.billNo || '-') + '\n金额：¥' + this.data.total + '\n'))
            + (this.data.erpError ? ('\n⚠️ ' + this.data.erpError) : ''),
          showCancel: false
        });
      } else if (r.timeout) {
        // 还在跑：服务端会继续回写，刷新即可见，不报"失败"误导人
        wx.showModal({ title: '仍在处理中', content: r.errMsg, showCancel: false });
      } else {
        wx.showModal({ title: '开单失败', content: r.errMsg, showCancel: false });
      }
    } catch (e) {
      wx.hideLoading();
      // 失败原因一定要完整显示：ERP 侧失败原因（查不到客户/商品/校验不过）都在 erpError 里，
      // 由 pollErpPush 从订单读回；这里兜底网络/代码异常
      wx.showModal({ title: '开单失败', content: String((e && e.message) || e || '未知错误'), showCancel: false });
    } finally {
      this.setData({ pushingErp: false });
      // 末次拉全量，保证按钮状态 / 缺货 / 库存都对齐最新结果
      this.load();
    }
  },

  // 轮询订单 erpStatus：开单走 fire-and-forget，结果由 erpApi 服务端回写到订单，
  // 这里每隔几秒读一次 getOrder，拿到 synced / failed 才给出终态提示。
  async pollErpPush(maxMs = 100000, gap = 2500) {
    const deadline = Date.now() + maxMs;
    const t0 = Date.now();
    while (Date.now() < deadline) {
      if (this._erpHalted) return { ok: false, errMsg: '已离开页面，开单结果请稍后刷新订单查看' };
      await new Promise(function (res) { setTimeout(res, gap); });
      // 服务端在鉴权/开关阶段就拒绝时不会写任何订单状态 —— 必须在这里立刻报出去，
      // 否则按钮会一直转到超时，真因（无权限/未启用/凭据失效）永远看不到。
      if (this._erpEarlyError) return { ok: false, errMsg: this._erpEarlyError };
      this.setData({ erpPushSec: Math.round((Date.now() - t0) / 1000) });
      let order = null;
      try { order = await getOrder(this.data.orderId, this.data.orderNo); } catch (e) { order = null; }
      if (order) {
        const pushing = order.erpStatus === 'pushing';
        this.setData({
          erpSynced: order.erpStatus === 'synced',
          erpBillNo: order.erpBillNo || '',
          erpStatusText: order.erpStatus === 'synced' ? '已开单' : (pushing ? '开单处理中' : '待开单'),
          erpError: order.erpError || '',
          erpTrace: Array.isArray(order.erpTrace) ? order.erpTrace : [],
          erpTraceMs: Number(order.erpTraceMs) || 0,
          erpLocked: order.erpStatus === 'synced'
        });
        if (order.erpStatus === 'synced') {
          // restored：ERP 里已有同号单据 → 服务端只恢复了标记、**没有开新单**。
          // 必须与「真开了新单」区分开，否则管理员会以为又开出去一张。
          return { ok: true, billNo: order.erpBillNo, restored: !!order.erpRestoredAt };
        }
        if (order.erpStatus === 'failed') {
          return { ok: false, errMsg: order.erpError || 'ERP 未返回具体原因，请到管家婆核对或重试' };
        }
        // 服务端已开始跑（erpStatus='pushing'）却迟迟不回来：云函数 60 秒上限，
        // 超过就一定是被超时掐断了 —— 这时必须明说，而不是让按钮永远转下去。
        if (pushing) {
          const started = toMs(order.erpStartedAt);
          // 只用本次开单写入的时间戳（上一次尝试留下的 pushing 不算，否则一进页面就报「跑了 3 分钟」）
          const base = (started && started > t0 - 5000) ? started : t0;
          const sec = Math.round((Date.now() - base) / 1000);
          if (sec > 75) {
            return {
              ok: false,
              errMsg: '服务端已处理 ' + sec + ' 秒仍未返回结果（云函数上限 60 秒），本次开单大概率已中断。\n\n'
                + '请先到管家婆核对：\n'
                + '· 已生成单据 → 说明单在 ERP 里，点「撤销开单」删掉后重开（或直接去发货）；\n'
                + '· 没有单据 → 稍等片刻再点一次「开单到ERP」。'
            };
          }
        }
      }
    }
    return { ok: false, timeout: true, errMsg: '开单已等待 ' + Math.round(maxMs / 1000) + ' 秒仍未拿到结果。\n订单状态会继续由服务端回写，请稍后刷新订单页查看；若一直未开单，再到管家婆核对。' };
  },

  onUnload() {
    // 离开页面即停止轮询，避免页面销毁后还读数据
    this._erpHalted = true;
  },

  // 撤销已开单：删除 ERP 单据 + 清标记，订单回到「待开单」。
  //这是不可逆操作（ERP 里单据真被删了），所以必须二次确认，且明确说清后果。
  //
  //⚠️ 排查铁律：**任何失败分支都必须把 log 显示在页面上**。
  // 之前这里只有一个 showModal，云函数一慢就看着像「点了没反应」，
  // 而失败原因（删除接口没命中/ 没记vchcode / 会话过期）全在 log 里，一闪而过等于没诊断。
  async cancelErp() {
    if (!this.data.erpSynced) {
      this.setOpMsg('warn', '这张单还没有开单记录，无需撤销。');
      return;
    }
    if (this.data.cancellingErp) return;
    const billNo = this.data.erpBillNo || '-';
    const shipped = this.data.status === 'shipped' || this.data.status === 'received';

    // 🚩 立刻给回执，再去弹确认框。
    //   之前这个按钮"点了没反应"有两个独立原因叠加：
    //     ① confirmText 写了 8 个字，超过 showModal 的 4 字上限 → showModal 直接 fail；
    //        而 fail 回调被写成 resolve('cancel') 静默返回，页面上什么都不显示；
    //     ② 即使弹窗出来了，用户点「取消」也是 return，什么痕迹都不留。
    //   现在无论走到哪一步，页面上都会留下一行字，不再是"点了没反应"。
    this.setOpMsg('info', '正在打开确认框…', []);

    const r = await modalConfirm({
      title: '撤销开单',
      content: '将删除 ERP 中的销售订单 ' + billNo + '，订单回到「待开单」。\n' +
        (shipped ? '\n⚠️ 这张单已发货，删掉 ERP 单据后业务单据会与物流脱节。\n' : '') +
        '\n删除不可撤销，确定继续？',
      confirmText: '删除单据',   // ⚠️ 上限 4 字，不要再写长
      confirmColor: '#EF4444',
      cancelText: '取消'
    });
    if (r.err && r.err !== 'cancel') {
      this.setOpMsg('err', '确认框没能打开：' + r.err + '（请把这条发给管理员）', []);
      return;
    }
    if (!r.ok) {
      this.setOpMsg('info', '已取消，什么都没做。', []);
      return;
    }

    await this.runCancel({ orderId: this.data.orderId, busyKey: 'cancellingErp', busyText: '撤销中…' });
  },

  // ERP 单据已被人工在管家婆删掉时，只清小程序侧标记。
  // 与「撤销」分成两个并列按钮：删除是不可逆的，宁可让人分两步走，也不要一个按钮里猜。
  async clearErpMarkOnly() {
    if (this.data.clearingMark) return;
    this.setOpMsg('info', '正在打开确认框…', []);

    const r = await modalConfirm({
      title: '仅清理标记',
      content: '用于「ERP 里的单据我已经手动删掉了」的情况。\n' +
        '只会把小程序这边的「已开单」标记去掉，不会碰 ERP。\n\n' +
        '⚠️ 如果 ERP 里那张单其实还在，之后点「开单」时程序会先查同号单据：\n' +
        '查到就自动恢复「已开单」标记，不会开出第二张单。\n\n继续？',
      confirmText: '仅清标记',   // ⚠️ 上限 4 字
      cancelText: '取消'
    });
    if (r.err && r.err !== 'cancel') {
      this.setOpMsg('err', '确认框没能打开：' + r.err + '（请把这条发给管理员）', []);
      return;
    }
    if (!r.ok) {
      this.setOpMsg('info', '已取消，什么都没做。', []);
      return;
    }
    await this.runCancel({ orderId: this.data.orderId, clearOnly: true, busyKey: 'clearingMark', busyText: '清理中…' });
  },

// 撤销 / 清标记的公共执行体：统一忙碌态、统一成功失败提示、统一把 log 落到页面。
//
// 🚩 这里不再接受 dryRun：cancel 任务每一步都会真的调用 ERP 删除接口，
//    dryRun 只影响「最后清不清标记」，点一下就是真删。只读探测请看 probeErpDelete（走 probe 任务）。
//
// 🚩 这里刻意**不用 wx.showLoading({mask:true})**：
//   ① 遮罩会把页面上的诊断日志整块盖住，云函数一失败，用户只看到"遮罩消失了、什么也没发生"
//      —— 这正是之前"点了没反应"的直接观感；
//   ② 云函数被 3 秒上限掐断时 reject，走 catch 后遮罩要等 hideLoading 才消失，期间页面是死的。
//   改成只用按钮自身的 loading/disabled（视觉上就在按钮上），页面始终可读、可再次点击。
async runCancel({ orderId, clearOnly, dryRun, busyKey, busyText }) {
    // busyKey 是动态字段名（cancellingErp / clearingMark），必须整体构造后一次 setData，
    // 直接写 { busyKey: false } 会新建一个叫 busyKey 的无用字段，按钮转圈就再也停不下来了。
    if (this.data[busyKey]) return;
    const busy = {}; busy[busyKey] = true;
    const self = this;
    this.setData(Object.assign({}, busy, {
      opLevel: 'info',
      opMsg: (busyText || '处理中') + '…',
      opLog: []
    }));

    // ===== 快路径：仅清标记 =====
    // 只写数据库、不连 ERP，毫秒级返回，天然不受 3 秒上限影响。
    // 这条路径以前"点了没反应"，是因为它排在 ERP 账号校验之后 + 被全屏遮罩盖住。
    if (clearOnly) {
      try {
        const res = await cancelErpOrder({ orderId: orderId, clearOnly: true });
        const off = {}; off[busyKey] = false;
        this.setData(off);
        if (!res || res.success === false) {
          this.setOpMsg('err', (res && res.errMsg) || '清理失败', (res && res.log) || []);
          return;
        }
        this.setOpMsg('ok', '已清理小程序侧开单标记（未操作 ERP）。', (res && res.log) || []);
        this.load();
      } catch (e) {
        const off = {}; off[busyKey] = false;
        this.setData(off);
        this.setOpMsg('err', '清理失败：' + String((e && e.message) || e), []);
      }
      return;
    }

    // ===== 真撤销 / 探测：走后台任务接力 =====
    //🚩 为什么不能一次调用做完：删除要「建 ERP 会话 + 试删除接口」，实测远超
    //   客户端 3 秒硬上限，一次性调用必然 -504003 —— 表现就是"点了没反应"。
    //   改成「启动任务 → 每步只推进一点点 → 查结果」，每步都远小于 3 秒。
    let out = null;
    try {
      out = await driveJob({
        type: 'cancel',
        payload: { orderId: orderId, dryRun: !!dryRun },
        maxSteps: dryRun ? 12 : 16,
        stepDelay: 250,
        onProgress: function (p) {
          self.setData({
            opLevel: 'info',
            opMsg: (dryRun ? '探测中…' : '撤销中…') + (p.progress || ''),
            opLog: p.log || []
          });
        }
      });
    } catch (e) {
      out = { ok: false, errMsg: String((e && e.message) || e || '未知错误'), log: [] };
    }
    const off = {}; off[busyKey] = false;
    this.setData(off);

    const log = (out && out.log) || [];
    if (out && out.ok) {
      const r = out.result || {};
      if (dryRun) {
        this.setOpMsg('ok', '探测完成（未真删任何数据）。', log);
        return;
      }
      if (r.noErpBill) {
        this.setOpMsg('ok', '该订单本来就没有开单记录，已清理小程序侧标记。', log);
      } else {
        this.setOpMsg('ok', 'ERP 单据 ' + (r.billNo || '') + ' 已删除，订单已回到「待开单」。', log);
      }
      this.load();
      return;
    }
    // 失败一律把 log 摆在页面上，且永远不清小程序侧标记 —— 宁可两边不一致也不要单边错乱
    const msg = (out && out.errMsg) || '操作失败';
    this.setOpMsg(out && out.needManual ? 'warn' : 'err', msg, log);
  },

  // 探测 ERP 的真实删除接口：只**读取**服务方法清单，一次删除请求都不发。
  //
  // 🚩 为什么不再复用 runCancel({ dryRun: true })：
  //   dryRun 走的是 cancel 任务，而 cancel 任务本身就会真的去调删除接口
  //   （dryRun 只影响最后清不清标记）——所谓「不动数据」名不副实，
  //   在已开单的订单上点一下就等于真删。真正的只读做法是去问 ERP「你有哪些方法」，
  //   拿到名字后再决定用哪个，这才是能放心在生产账号上跑的动作。
  async probeErpDelete() {
    if (this.data.probing) return;
    const self = this;
    this.setData({
      probing: true,
      opLevel: 'info',
      opMsg: '正在探测 ERP 删除接口（只读，不会删除任何单据）…',
      opLog: []
    });
    let out = null;
    try {
      out = await driveJob({
        type: 'probe',
        maxSteps: 12,
        stepDelay: 250,
        onProgress: function (p) {
          self.setData({ opLevel: 'info', opMsg: '探测中…' + (p.progress || ''), opLog: p.log || [] });
        }
      });
    } catch (e) {
      out = { ok: false, errMsg: String((e && e.message) || e || '未知错误'), log: [] };
    }
    this.setData({ probing: false });
    const log = (out && out.log) || [];
    const r = (out && out.result) || {};
    if (out && out.ok) {
      const methods = r.methods || [];
      this.setOpMsg(methods.length ? 'ok' : 'warn',
        methods.length
          ? ('找到 ' + methods.length + ' 个候选删除接口，已写入配置。\n现在再点「撤销开单」，程序会优先试它们。\n\n' +
             methods.join('\n'))
          : '这些服务里没找到删除类方法。请点「复制」把日志发给开发继续排查。',
        log);
      return;
    }
    this.setOpMsg('err', (out && out.errMsg) || '探测失败', log);
  },

  // 诊断「按单号反查 vchcode」为什么失败（**全程只读**，一次写操作都不发）。
  //
  // 场景：点「撤销开单」报「没有 vchcode、按单号也反查不到」，但人在管家婆里明明看到
  //   单据还在、单号也一致 —— 说明查询形态不对，不是单据不在（2026-10-14 线上实例：
  //   BJ202610130001）。这时候继续盲猜查询参数没有意义：让 ERP 自己把 billWeb /
  //   passVchBill 的方法清单交出来，再把按单号查询的原始响应原样摊开。
  //   一次点击，日志里直接有答案，人复制回来就能按真实方法名接上反查。
  async probeBillQuery() {
    if (this.data.probingBill) return;
    const self = this;
    this.setData({
      probingBill: true,
      opLevel: 'info',
      opMsg: '正在诊断单据查询（只读，不会删除任何单据）…',
      opLog: []
    });
    let out = null;
    try {
      out = await driveJob({
        type: 'probeBill',
        payload: { orderId: this.data.orderId },
        // 阶段链：login → methods×2 → exist → pages → bundle×3 → pager → pager2 共 10 步。
        // 单步被 3 秒上限掐断时驱动循环会多耗几步重试，10 步不够走完。
        maxSteps: 16,
        stepDelay: 250,
        onProgress: function (p) {
          self.setData({ opLevel: 'info', opMsg: '诊断中…' + (p.progress || ''), opLog: p.log || [] });
        }
      });
    } catch (e) {
      out = { ok: false, errMsg: String((e && e.message) || e || '未知错误'), log: [] };
    }
    this.setData({ probingBill: false });
    const log = (out && out.log) || [];
    const r = (out && out.result) || {};
    if (out && out.ok) {
      const suspects = r.suspects || [];
      this.setOpMsg(suspects.length ? 'ok' : 'warn',
        suspects.length
          ? ('诊断完成（未改动任何数据）。\n疑似可「按单号取单据」的方法：\n' + suspects.join('\n')
            + '\n\n请点「复制」把完整日志发给开发，按真实方法名接上反查。')
          : '诊断完成，但没找到明显的「按单号取单据」方法。请点「复制」把日志发给开发继续查。',
        log);
      return;
    }
    this.setOpMsg('err', (out && out.errMsg) || '诊断失败', log);
  },

  // 操作结果写进页面（不只靠弹窗）：level = info | ok | warn | err
  setOpMsg(level, msg, log) {
    this.setData({ opLevel: level, opMsg: msg, opLog: log || [] });
  },

  // 一键复制诊断日志。
  //🚩 为什么必须有这个按钮：页面上的 <text> 在小程序里**默认不可选中**（没有 user-select），
  //   长按也不会出现复制菜单 —— 用户反馈过"点选不了日志、也无法复制"，
  //   结果拿不到诊断信息，只能反复描述"没反应"。诊断日志的价值全在能被读走。
  copyOpLog() {
    const log = this.data.opLog || [];
    const lines = [];
    lines.push('【订单】' + (this.data.orderNo || '-'));
    lines.push('【结果】' + (this.data.opMsg || '-'));
    if (this.data.erpBillNo) lines.push('【ERP单号】' + this.data.erpBillNo);
    if (log.length) {
      lines.push('【日志】');
      log.forEach(function (l, i) { lines.push((i + 1) + '. ' + l); });
    }
    lines.push('【时间】' + new Date().toLocaleString('zh-CN'));
    // 走统一剪贴板入口：真机上裸调用 setClipboardData 会无理由失败，
    // 这里会自动重试 + 必要时弹隐私授权，都失败才摊开成可长按的文本。
    copyOnPage(this, lines.join('\n'), '已复制日志');
  },

  // ===== 客户地址一键复制 =====
  // 复制出来是「联系人 手机号 ⏎ 详细地址」两行 —— 直接粘到物流下单页 / 聊天框就能用。
  // 走 utils/clipboard：失败自动重试 + 必要时弹隐私授权，都不通才落到可长按的浮层。
  async copyShipTo() {
    const s = this.data.shipTo || {};
    const lines = [];
    const l1 = [s.name, s.phone].filter(function (x) { return !!x; }).join(' ');
    if (l1) lines.push(l1);
    if (s.address) lines.push(String(s.address).trim());
    if (!lines.length) {
      wx.showToast({ title: '这张单没有收货地址', icon: 'none' });
      return;
    }
    await copyOnPage(this, lines.join('\n'), '已复制地址');
  },

  // ===== 订单备注一键复制（需求①）=====
  async copyRemark() {
    const r = String(this.data.remark || '').trim();
    if (!r) {
      wx.showToast({ title: '这张单没有备注', icon: 'none' });
      return;
    }
    await copyOnPage(this, r, '已复制备注');
  },
  // ===== ERP 提示一键复制 =====
  // 🚩 ERP 开单失败的真实原因（HTTP 状态 + Error.Code/Message + 原始响应片段）就在这张卡片里，
  //   但小程序 <text> 默认不可选中，长按不弹复制菜单 —— 不给按钮就拿不走，
  //   管理员只能靠截图叙述，排查效率极低。这里给一个显式复制入口，原文可直接发给开发。
  async copyErpError() {
    const t = String(this.data.erpError || '').trim();
    if (!t) {
      wx.showToast({ title: '没有 ERP 提示内容', icon: 'none' });
      return;
    }
    const lines = [];
    lines.push('【订单】' + (this.data.orderNo || '-'));
    if (this.data.erpBillNo) lines.push('【ERP单号】' + this.data.erpBillNo);
    lines.push('【ERP提示】');
    lines.push(t);
    await copyOnPage(this, lines.join('\n'), '已复制 ERP 提示');
  },

  retryCopy() { retryOnPage(this); },
  closeCopy() { this.setData({ showCopy: false, copyFocus: false }); },
  // 浮层用可编辑 textarea（只有它支持自动全选）。失焦时把 value 拉回原始文本，
  // 保证「再试一次」复制的还是正确内容，不受用户误改动影响。
  restoreCopy() { this.setData({ copyText: this.data.copyText, copyFocus: false }); },
  noop() {},   // 兜底浮层内部：吃掉点击，避免点到内容就把浮层关了

  previewImage() {
    if (this.data.shipImage) {
      wx.previewImage({ urls: [this.data.shipImage], current: this.data.shipImage });
    }
  },

  goShip() {
    wx.navigateTo({
      url: '/pages/order/ship?orderId=' + this.data.orderId + '&orderNo=' + this.data.orderNo + '&admin=1'
    });
  },

  reShip() {
    wx.navigateTo({
      url: '/pages/order/ship?orderId=' + this.data.orderId + '&orderNo=' + this.data.orderNo + '&admin=1&mode=edit'
    });
  },

  // 管理员取消发货：shipped → pending，清空发货单照片与物流单号。
  // ⚠️ 这是一次「撤销刚做的动作」，必须二次确认防误触 —— 否则管理员顺手一点，
  //    刚发出去的货在系统里就消失了，顾客端「已发货」也会变回「待发货」。
  // 用 utils/modal 封装：confirmText/cancelText 自动截到 4 字，弹窗一定出得来（项目踩过超限静默的坑）。
  async cancelShip() {
    if (this.data.status !== 'shipped') return;
    if (this.data.cancellingShip) return;
    const r = await modalConfirm({
      title: '取消发货？',
      content: '订单将回到「待发货」，发货单照片与物流单号会被清空。\n之后仍可重新发货。',
      confirmText: '确认取消', // 4 字，刚好在 showModal 上限内
      cancelText: '再想想'     // 3 字
    });
    if (!r.ok) return; // 用户主动取消或弹窗未出：都不执行
    this.setData({ cancellingShip: true });
    wx.showLoading({ title: '取消中…', mask: true });
    try {
      const res = await cancelShipOrder({ orderId: this.data.orderId });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '取消发货失败');
      wx.hideLoading();
      wx.showToast({ title: '已取消发货', icon: 'success' });
      this.setData({ cancellingShip: false });
      this.load(); // 重新拉取：状态变回 pending，按钮区切回「去发货」
    } catch (e) {
      wx.hideLoading();
      this.setData({ cancellingShip: false });
      wx.showModal({ title: '取消失败', content: String((e && e.message) || e || '未知错误'), showCancel: false });
    }
  }
}));
