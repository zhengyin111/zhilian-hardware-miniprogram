// utils/cart.js
// 购物车读写 + 价格口径统一。详情页与列表卡片共用，避免重复逻辑与数据错位。
// 存储结构（Storage key: cart）：
//   { key, productId, model, brand, categoryId, unit, quantity, unitPrice, retailPrice, wholesalePrice, dealerPrice, params, image }
// 其中 key = productId + '_' + unit，作为同款同单位的合并键（一个产品一个型号，unit 即产品单位如 台/个/条）；
// unitPrice 取当前账号下单价（服务端最终重算）。
const { priceForRole, isCostAuthorized, canSeeDealerPrice } = require('./auth');
// 「常用」热度：加购即常用（v1.3.53）。埋点收口在 saveCart ——
// addToCart / changeCartQty / setCartQty / 报价单回填全都走它，一处埋点覆盖所有入口，
// 漏掉某条路径只会让统计偏少，不会重复计数。
const rank = require('../services/rank');

// 分类 id → 名称（购物车里跟在型号后面的「产品类别」提示用）
// 查找顺序：本地缓存 catNameMap（页面加载类别时写入）→ 原始值（早期失败导入把类别名当 id 存的情况）。
function categoryName(id) {
  if (!id) return '';
  try {
    const map = wx.getStorageSync('catNameMap') || {};
    if (map[id]) return map[id];
  } catch (e) { /* 存储不可用：继续走原始值兜底 */ }
  return /^cat_/.test(id) ? '' : id;
}

// 🚨 v1.5.138：购物车按账号（openid）隔离存储 —— 公司内每个人只能看到自己的购物车。
// 以前所有账号共用本机同一个 'cart' key：同一台设备换人登录（或共用一个微信账号）时，
// 后一个人会看到前一个人的购物车。现在有效 key = 'cart:<openid>'，取不到 openid 时才用访客 key。
// 升级兼容：首次拿到 openid 时，把旧版共享 'cart' 迁移到当前用户名下并立刻删除旧 key，
// 避免之后换账号又把旧车里的人看到。
const CART_LEGACY_KEY = 'cart';
const CART_KEY_PREFIX = 'cart:';
function cartOwnerOpenid() {
  try {
    const app = getApp();
    const g = (app && app.globalData) || {};
    const o = g.openid || wx.getStorageSync('openid') || '';
    return String(o || '');
  } catch (e) { return ''; }
}
function cartStorageKey() {
  const oid = cartOwnerOpenid();
  return oid ? (CART_KEY_PREFIX + oid) : CART_LEGACY_KEY;
}
function getCart() {
  const key = cartStorageKey();
  let arr = wx.getStorageSync(key);
  if (!Array.isArray(arr)) arr = [];
  if (!arr.length && key !== CART_LEGACY_KEY) {
    try {
      const legacy = wx.getStorageSync(CART_LEGACY_KEY);
      if (Array.isArray(legacy) && legacy.length) {
        arr = legacy;
        wx.setStorageSync(key, arr);
        wx.removeStorageSync(CART_LEGACY_KEY);
      }
    } catch (e) { /* 迁移失败按空车处理 */ }
  }
  return arr;
}

function clearCart() {
  try { wx.removeStorageSync(cartStorageKey()); } catch (e) {}
  // 旧共享 key 也清掉，避免遗留数据被下一次迁移/访客读到
  try { wx.removeStorageSync(CART_LEGACY_KEY); } catch (e) {}
  syncCartBadge();
}

function saveCart(cart) {
  wx.setStorageSync(cartStorageKey(), cart);
  // 购物车任何一次写入都必须同步底部角标，否则「角标还在但购物车空了」这种不一致
  // 会让人以为东西没删掉，反复进来检查。角标是 cart 的派生状态，收敛到写入点最可靠。
  syncCartBadge();
  // 「常用」热度：取本次车内全部 productId 上报。
  // 🚨 减购（delta=-1）也会走到这里，若不区分会把「删掉」也算成常用 ——
  //    数量真的变大了才算一次使用。比较写入前后的总件数即可，不必改每个调用点。
  const total = cartCount();
  if (total > (lastCartTotal || 0)) {
    const ids = cart.map(function (i) { return i && i.productId; }).filter(Boolean);
    if (ids.length) { rank.mark(ids, 'used'); rank.bumpLocal(ids, 'used'); }
  }
  lastCartTotal = total;
}

// 底部购物车 tab 的角标：显示车内商品总件数（不是行数——
// 客户加 20 件同一个型号，角标就该是 20，否则会低估待发货量）。
// 超过 99 显示 99+，微信 tabBar 角标文字过长会被截断成乱码。
//
// v1.5.87：自定义玻璃 Tab Bar 自己画角标，原生 wx.setTabBarBadge 不生效。
// 这里加一个「角标变化」订阅：任何入口（首页加购 / 详情加购 / 购物车改数量 /
// 下单清空 / 报价单回填）写购物车都会走 saveCart → syncCartBadge，订阅方实时拿到最新件数，
// 不用等切页或页面 onShow 才刷新。
const badgeListeners = [];

function badgeTextOf(n) {
  n = Number(n) || 0;
  return n <= 0 ? '' : (n > 99 ? '99+' : String(n));
}

// 订阅角标变化：fn(n, text)，返回取消订阅函数
function onCartBadgeChange(fn) {
  if (typeof fn !== 'function') return function () {};
  badgeListeners.push(fn);
  return function () {
    const i = badgeListeners.indexOf(fn);
    if (i >= 0) badgeListeners.splice(i, 1);
  };
}

function syncCartBadge() {
  const CART_TAB_INDEX = 1; // app.json tabBar.list：[0]=产品 [1]=购物车 [2]=我的
  let n = 0;
  try {
    n = cartCount();
    if (n <= 0) {
      wx.removeTabBarBadge({ index: CART_TAB_INDEX, fail: function () {} });
    } else {
      wx.setTabBarBadge({ index: CART_TAB_INDEX, text: badgeTextOf(n), fail: function () {} });
    }
  } catch (e) {
    // 非 tabBar 页面下 setTabBarBadge 会失败；但自定义角标仍要继续推送，不能在这里 return
  }
  const text = badgeTextOf(n);
  for (let i = 0; i < badgeListeners.length; i++) {
    try { badgeListeners[i](n, text); } catch (e) { /* 单个订阅方异常不影响其它 */ }
  }
  return n;
}

function cartCount() {
  let n = 0;
  getCart().forEach(function (i) {
    const q = Number(i && i.quantity);
    if (isFinite(q) && q > 0) n += Math.floor(q);
  });
  return n;
}

// 上一次写入后的车内总件数（用于判断本次写入是「加」还是「减」）。
// 首次进页面时按已有购物车初始化一次，避免把老数据当成"这次新加的"重复计数。
let lastCartTotal = 0;
try { lastCartTotal = cartCount(); } catch (e) { lastCartTotal = 0; }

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

// v1.6.74：按 key 列表移除购物车条目（AI 配单结果页「重新生成 / 删行 / 改数量」后把上一份清单加过的条目顶掉）。
// 只移除传入的 key，不碰用户手动加购的其他商品；返回被移除的条目数。
function removeByKeys(keys) {
  const want = {};
  (keys || []).forEach(function (k) { if (k != null && k !== '') want[String(k)] = 1; });
  if (!Object.keys(want).length) return 0;
  const cart = getCart();
  const rest = cart.filter(function (i) { return !want[String(i.key)]; });
  const removed = cart.length - rest.length;
  if (removed > 0) saveCart(rest);
  return removed;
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
  // 🚨 赠品行（买赠活动，v1.5.51）：单价恒 0，不参与价档取低——
  //    正常取价逻辑会把赠品行按零售价算回去，赠品就变正价了。
  if (i && i.gift) {
    const paramText0 = (i.params || []).slice(0, 5).map(function (x) {
      return (x.label || '') + '：' + (x.value != null ? x.value : '');
    }).join(' · ');
    return Object.assign({}, i, {
      showDealer: false, retail: i.retailPrice != null ? i.retailPrice : 0, cost: null, dealer: null,
      orderPrice: 0, orderLabel: '赠品', unitPrice: 0,
      summary: i.summary || '',
      paramText: paramText0,
      categoryName: i.categoryName || categoryName(i.categoryId || '')
    });
  }
  const isCost = isCostAuthorized();
  // 🚨 v1.3.55：这一行原来写的是 `isAdmin() || (...)`，代客期间 isAdmin() 仍为 true，
  //    于是管理员代客时**每个品牌都直通经销商价** —— 与 canSeeDealerPrice 的新口径
  //    （代客按客户放通品牌）直接矛盾，会出现「商品卡显示零售价、购物车变经销商价」。
  //    统一走 canSeeDealerPrice：它内部已处理管理员直通 + 代客视角，两处口径永不打架。
  const showDealer = canSeeDealerPrice({ brand: i.brand });
  // 报价单退回购物车的商品可能缺价目字段（老快照），缺失时用 unitPrice 兜底，
  // 否则 Math.min 对 undefined 的结果是 NaN，页面会显示「¥NaN」。
  const retail = i.retailPrice != null ? i.retailPrice : i.unitPrice;
  const cost = isCost ? (i.wholesalePrice != null ? i.wholesalePrice : i.unitPrice) : null;   // 成本价（黄色）
  const dealer = showDealer ? (i.dealerPrice != null ? i.dealerPrice : i.unitPrice) : null;   // 经销商价（按品牌放通）
  // 🚨 Math.min 遇到 NaN 会整段变 NaN（显示成 ¥NaN），所以先滤掉非法值再取最小。
  const nums = [retail, cost, dealer].map(Number).filter(function (n) { return isFinite(n); });
  const orderPrice = nums.length ? Math.min.apply(null, nums) : 0;
  // orderLabel 用「谁等于 orderPrice」判定；同价时优先报更低的档（经销商 > 成本 > 零售），
  // 因为同价时管理员实际拿的就是那一档，标错会让对账以为算错了。
  const orderLabel = (dealer != null && orderPrice === dealer)
    ? '经销商价'
    : ((cost != null && orderPrice === cost) ? '成本价' : '零售价');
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

// ── 赠品行（买赠活动，v1.5.51）──
// 把某一行标记为赠品（0 元）或还原为正常行。仅管理员可调（云函数侧同样校验）。
// 🚨 key 必须带 _gift 后缀：同一型号可能同时有「正常 10 件」与「赠品 1 件」两行，
//    合并键撞车会让加购把赠品行累加成正常行（或反之），数量和价格全乱。
function markGift(key, on) {
  const cart = getCart();
  const idx = cart.findIndex(function (i) { return i.key === key; });
  if (idx < 0) return key;
  const it = cart[idx];
  if (on && !it.gift) {
    const giftKey = it.key + '_gift';
    const dup = cart.findIndex(function (x) { return x.key === giftKey && x !== it; });
    if (dup >= 0) {
      // 防御：同名赠品行已存在（理论不可能）→ 数量并入，删当前行
      cart[dup].quantity += it.quantity;
      cart.splice(idx, 1);
      saveCart(cart);
      return giftKey;
    }
    it.gift = true;
    it.unitPrice = 0;
    it.key = giftKey;
  } else if (!on && it.gift) {
    const baseKey = String(it.key).replace(/_gift$/, '');
    const normal = cart.findIndex(function (x) { return x.key === baseKey && x !== it; });
    if (normal >= 0) {
      // 已有同型号正常行：数量并回去，赠品行移除
      cart[normal].quantity += it.quantity;
      cart.splice(idx, 1);
      saveCart(cart);
      return baseKey;
    }
    it.gift = false;
    it.key = baseKey;
    // 清掉单价，交给 decorateCartItem 按价档回源重算（页面刷新即恢复正确价）
    it.unitPrice = null;
  }
  saveCart(cart);
  return it.key;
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
      // 🚨 赠品行 key 带 _gift 后缀（与 markGift 同口径）；单价保持 0，绝不按零售价重算
      const gift = !!it.gift;
      const row = {
        key: it.productId + '_' + unit + (gift ? '_gift' : ''),
        productId: it.productId,
        model: it.model || '',
        brand: it.brand || '',
        categoryId: it.categoryId || '',
        categoryName: it.categoryName || '',
        summary: it.summary || '',
        unit: unit,
        quantity: Number(it.quantity) || 0,
        unitPrice: gift ? 0 : it.unitPrice,
        retailPrice: it.retailPrice != null ? it.retailPrice : null,
        wholesalePrice: it.wholesalePrice != null ? it.wholesalePrice : null,
        dealerPrice: it.dealerPrice != null ? it.dealerPrice : null,
        params: it.params || [],
        image: it.image || ''
      };
      if (gift) row.gift = true;
      return row;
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
  markGift,
  getCart,
  clearCart,
  saveCart,
  cartCount,
  syncCartBadge,
  badgeTextOf,
  onCartBadgeChange,
  getQuoteEdit,
  setQuoteEdit,
  clearQuoteEdit,
  replaceCartWithQuoteItems,
  removeByKeys
};
