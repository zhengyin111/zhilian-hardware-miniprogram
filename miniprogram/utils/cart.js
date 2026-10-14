// utils/cart.js
// 购物车读写 + 价格口径统一。详情页与列表卡片共用，避免重复逻辑与数据错位。
// 存储结构（Storage key: cart）：
//   { key, productId, model, brand, categoryId, unit, quantity, unitPrice, retailPrice, wholesalePrice, dealerPrice, params, image }
// 其中 key = productId + '_' + unit，作为同款同单位的合并键（一个产品一个型号，unit 即产品单位如 台/个/条）；
// unitPrice 取当前账号下单价（服务端最终重算）。
const { priceForRole, isDealerAuthorized, isCostAuthorized, getDealerBrands, isAdmin } = require('./auth');
const { CATEGORIES } = require('./constants');

// 分类 id → 名称（购物车里跟在型号后面的「产品类别」提示用）
// v1.1.6 起内置类别常量已清空，类别名查找顺序：常量 → 本地缓存 catNameMap（页面加载类别时写入）
//   → 原始值（早期失败导入把类别名当 id 存的情况，直接展示即可）。
function categoryName(id) {
  if (!id) return '';
  const c = CATEGORIES.find(function (x) { return x.id === id; });
  if (c) return c.name;
  try {
    const map = wx.getStorageSync('catNameMap') || {};
    if (map[id]) return map[id];
  } catch (e) { /* 存储不可用：继续走原始值兜底 */ }
  return /^cat_/.test(id) ? '' : id;
}

function getCart() {
  return wx.getStorageSync('cart') || [];
}

function saveCart(cart) {
  wx.setStorageSync('cart', cart);
  // 购物车任何一次写入都必须同步底部角标，否则「角标还在但购物车空了」这种不一致
  // 会让人以为东西没删掉，反复进来检查。角标是 cart 的派生状态，收敛到写入点最可靠。
  syncCartBadge();
}

// 底部购物车 tab 的角标：显示车内商品总件数（不是行数——
// 客户加 20 件同一个型号，角标就该是 20，否则会低估待发货量）。
// 超过 99 显示 99+，微信 tabBar 角标文字过长会被截断成乱码。
function syncCartBadge() {
  const CART_TAB_INDEX = 1; // app.json tabBar.list：[0]=产品 [1]=购物车 [2]=我的
  try {
    let n = 0;
    getCart().forEach(function (i) {
      const q = Number(i && i.quantity);
      if (isFinite(q) && q > 0) n += Math.floor(q);
    });
    if (n <= 0) {
      wx.removeTabBarBadge({ index: CART_TAB_INDEX, fail: function () {} });
      return n;
    }
    wx.setTabBarBadge({ index: CART_TAB_INDEX, text: n > 99 ? '99+' : String(n), fail: function () {} });
    return n;
  } catch (e) {
    // 非 tabBar 页面下 setTabBarBadge 会失败；这里吞掉异常，
    // 等切回 tabBar 页面时由 onShow 再同步一次即可。
    return 0;
  }
}

function cartCount() {
  let n = 0;
  getCart().forEach(function (i) {
    const q = Number(i && i.quantity);
    if (isFinite(q) && q > 0) n += Math.floor(q);
  });
  return n;
}

// 取产品的单位（台 / 个 / 条 …）；缺省回退空串
function unitOf(product) {
  return (product && product.unit) || '';
}

function buildCartItem(product, unit, quantity) {
  const pr = priceForRole(product);
  const u = unit != null ? unit : unitOf(product);
  return {
    key: product.id + '_' + u,
    productId: product.id,
    model: product.model,
    brand: product.brand || '',
    categoryId: product.categoryId || '',
    // 优先用商品自带的类别名（导入的表格里可能有预设列表外的类别）
    categoryName: product.categoryName || categoryName(product.categoryId),
    summary: product.summary || '',
    unit: u,
    quantity: quantity,
    unitPrice: pr.orderPrice,
    retailPrice: product.retailPrice,
    wholesalePrice: product.wholesalePrice,
    dealerPrice: product.dealerPrice,
    params: product.params || [],
    image: (product.images && product.images[0]) || ''
  };
}

// 按 key 查询购物车中的数量
function getQty(key) {
  const it = getCart().find(function (i) { return i.key === key; });
  return it ? it.quantity : 0;
}

// 增量加购（详情页"加入购物车"用）：同 key 累加，否则新增
function addToCart(product, unit, quantity) {
  const item = buildCartItem(product, unit, quantity);
  const cart = getCart();
  const exist = cart.find(function (i) { return i.key === item.key; });
  if (exist) exist.quantity += item.quantity;
  else cart.push(item);
  saveCart(cart);
  return getQty(item.key);
}

// 列表步进器用：delta=+1 加购，delta=-1 减购；减到 0 自动移除
function changeCartQty(product, delta, unit) {
  const sp = (unit != null) ? unit : unitOf(product);
  const key = product.id + '_' + sp;
  const cart = getCart();
  let it = cart.find(function (i) { return i.key === key; });
  if (it) {
    it.quantity += delta;
  } else if (delta > 0) {
    const item = buildCartItem(product, sp, delta);
    cart.push(item);
    it = item;
  }
  if (it && it.quantity <= 0) {
    const idx = cart.findIndex(function (i) { return i.key === key; });
    if (idx >= 0) cart.splice(idx, 1);
  }
  saveCart(cart);
  return getQty(key);
}

// 列表卡片步进器「中间数字直接编辑」用：直接把数量设为指定值（最小 1，避免误删）；
// 设置时若该项尚未在购物车，则按当前账号下单价自动加购。
function setCartQty(product, qty, unit) {
  const sp = (unit != null) ? unit : unitOf(product);
  let n = parseInt(qty, 10);
  if (isNaN(n) || n < 1) n = 1;
  const key = product.id + '_' + sp;
  const cart = getCart();
  let it = cart.find(function (i) { return i.key === key; });
  if (it) {
    it.quantity = n;
  } else {
    const item = buildCartItem(product, sp, n);
    cart.push(item);
    it = item;
  }
  saveCart(cart);
  return getQty(key);
}

// 给购物车项补充「可见价档 + 下单价（最低价）」。经销商价按品牌放通。
// 返回新对象，不修改入参。购物车页与订单确认页共用，保证展示一致。
function decorateCartItem(i) {
  const isDealer = isDealerAuthorized();
  const isCost = isCostAuthorized();
  const dealerBrands = getDealerBrands();
  // 管理员直通全品牌经销商价；经销商须该商品品牌在放通列表内
  const showDealer = isAdmin() || (isDealer && i.brand && dealerBrands.indexOf(i.brand) >= 0);
  // 报价单退回购物车的商品可能缺价目字段（老快照），缺失时用 unitPrice 兜底，
  // 否则 Math.min 对 undefined 的结果是 NaN，页面会显示「¥NaN」。
  const retail = i.retailPrice != null ? i.retailPrice : i.unitPrice;
  const cost = isCost ? (i.wholesalePrice != null ? i.wholesalePrice : i.unitPrice) : null;   // 成本价（黄色）
  const dealer = showDealer ? (i.dealerPrice != null ? i.dealerPrice : i.unitPrice) : null;   // 经销商价（按品牌放通）
  const vals = [retail];
  if (cost != null) vals.push(cost);
  if (dealer != null) vals.push(dealer);
  const orderPrice = Math.min.apply(null, vals);       // 下单默认最低价
  const orderLabel = orderPrice === dealer ? '经销商价' : (orderPrice === cost ? '成本价' : '零售价');
  // 拼出前 5 个参数（端口：全千兆 · 组网：Mesh …），让购物车与产品列表展示一致
  const paramText = (i.params || []).slice(0, 5).map(function (x) {
    return (x.label || '') + '：' + (x.value != null ? x.value : '');
  }).join(' · ');
  return Object.assign({}, i, {
    showDealer, retail, cost, dealer, orderPrice, orderLabel, unitPrice: orderPrice,
    summary: i.summary || '',
    paramText: paramText,
    // 老数据可能没存 categoryName（或当时分类映射缺失），按 categoryId 回填
    categoryName: i.categoryName || categoryName(i.categoryId || '')
  });
}

/* ===== 报价单编辑态：购物车即编辑器 =====
   报价单列表点开一张单 → 商品整体替换进购物车 → 购物车顶部挂项目名称，
   改完「保存报价单」回写该单，或直接「提交订单」。
   编辑上下文存 storage（quoteEdit），跨页面传递；下单成功由 confirm 页消费并清除。 */
const QUOTE_EDIT_KEY = 'quoteEdit';
function getQuoteEdit() { return wx.getStorageSync(QUOTE_EDIT_KEY) || null; }
function setQuoteEdit(ctx) { wx.setStorageSync(QUOTE_EDIT_KEY, ctx || null); }
function clearQuoteEdit() { wx.removeStorageSync(QUOTE_EDIT_KEY); }

// 报价单 items（服务端快照）整体替换购物车。
// ⚠️ 是「替换」不是「累加」：报价单=购物车的编辑态，混装后「保存报价单」会把
// 别的货写进这张单。老快照缺价目字段时存 null，购物车页 fillPrices 回源补齐。
function replaceCartWithQuoteItems(items) {
  const cart = (items || [])
    .filter(function (it) { return it && it.productId && (Number(it.quantity) || 0) > 0; })
    .map(function (it) {
      const unit = it.unit || '';
      return {
        key: it.productId + '_' + unit,
        productId: it.productId,
        model: it.model || '',
        brand: it.brand || '',
        categoryId: it.categoryId || '',
        categoryName: it.categoryName || '',
        summary: it.summary || '',
        unit: unit,
        quantity: Number(it.quantity) || 0,
        unitPrice: it.unitPrice,
        retailPrice: it.retailPrice != null ? it.retailPrice : null,
        wholesalePrice: it.wholesalePrice != null ? it.wholesalePrice : null,
        dealerPrice: it.dealerPrice != null ? it.dealerPrice : null,
        params: it.params || [],
        image: it.image || ''
      };
    });
  saveCart(cart);
  return cart.length;
}

module.exports = {
  categoryName,
  buildCartItem,
  getQty,
  addToCart,
  changeCartQty,
  setCartQty,
  decorateCartItem,
  getCart,
  saveCart,
  cartCount,
  syncCartBadge,
  getQuoteEdit,
  setQuoteEdit,
  clearQuoteEdit,
  replaceCartWithQuoteItems
};
