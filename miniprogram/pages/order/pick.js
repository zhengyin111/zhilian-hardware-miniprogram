const { themed } = require('../../utils/theme');
// pages/order/pick.js
// 管理员「添加型号」选择器：列出全量商品（按类别分组），点击后写入待添加列表并返回订单编辑页。
// 搜索：型号 / 品牌 / 类别 / 参数 / 单位 任意片段模糊匹配（「路由器」「家用路由器」均可命中）。
// 价格：展示「相应客户权限」的订单价（按订单所属客户的价目授权计算），而非一律零售价。
const { getAllProducts } = require('../../services/product');
const { categoryName } = require('../../utils/cart');
const { getOrder } = require('./services/order');
const { buildSearchText, fuzzyMatch } = require('../../utils/search');

// 按订单所属客户的价目授权，解析某商品应显示的下单价与档位标签
function resolveOwner(p, auth) {
  const a = auth || { wholesale: false, dealer: false, dealerBrands: [] };
  let price = p.retailPrice;
  let tier = '零售价';
  if (a.wholesale && p.wholesalePrice != null) {
    price = Math.min(price, p.wholesalePrice);
    tier = '成本价';
  }
  if (a.dealer && p.brand && (a.dealerBrands || []).indexOf(p.brand) >= 0 && p.dealerPrice != null) {
    price = Math.min(price, p.dealerPrice);
    tier = '经销商价';
  }
  return { price: price, tier: tier };
}

const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 选品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 选品' });
  },

  data: {
    orderId: '',
    keyword: '',
    ownerAuth: null,     // 订单所属客户的价目授权快照
    groups: []           // [{ cid, name, products: [...] }]
  },

  onLoad(options) {
    this.setData({ orderId: options.orderId || '' });
    // 先取订单的客户价目授权，再加载商品（确保展示价对应客户权限）
    this.initOwnerAuth().then(() => this.load());
  },

  // 取订单所属客户的价目授权（用于「增加型号时显示相应客户权限的订单价格」）
  async initOwnerAuth() {
    const orderId = this.data.orderId;
    const fallback = { wholesale: false, dealer: false, dealerBrands: [] };
    if (!orderId) { this.setData({ ownerAuth: fallback }); return; }
    try {
      const order = await getOrder(orderId);
      this.setData({ ownerAuth: (order && order.ownerAuth) || fallback });
    } catch (e) {
      this.setData({ ownerAuth: fallback });
    }
  },

  async load() {
    const list = await getAllProducts();
    this.renderGroups(list || [], this.data.keyword);
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value });
    this.load();
  },

  renderGroups(list, keyword) {
    const kw = (keyword || '').trim();
    const auth = this.data.ownerAuth || { wholesale: false, dealer: false, dealerBrands: [] };
    const map = {};
    list.forEach(function (p) {
      // 模糊匹配：型号 / 品牌 / 类别 / 参数 / 单位 任意片段
      if (kw && !fuzzyMatch(buildSearchText(p), kw)) return;
      const r = resolveOwner(p, auth);
      const item = Object.assign({}, p, { ownerPrice: r.price, ownerTier: r.tier });
      const cid = p.categoryId || 'other';
      (map[cid] = map[cid] || []).push(item);
    });
    const groups = Object.keys(map).map(function (cid) {
      return { cid: cid, name: cid === 'other' ? '其他' : (categoryName(cid) || cid), products: map[cid] };
    });
    this.setData({ groups: groups });
  },

  pick(e) {
    const pid = e.currentTarget.dataset.id;
    const all = [];
    this.data.groups.forEach(function (g) { g.products.forEach(function (p) { all.push(p); }); });
    const p = all.find(function (x) { return x.id === pid; });
    if (!p) return;
    const add = {
      productId: p.id,
      model: p.model,
      unit: p.unit || '',
      quantity: 1,
      // 单价按「客户权限」取（与订单既有项口径一致），服务端保存时会按授权重算兜底
      unitPrice: p.ownerPrice != null ? p.ownerPrice : (p.retailPrice || 0),
      retailPrice: p.retailPrice,
      wholesalePrice: p.wholesalePrice,
      dealerPrice: p.dealerPrice,
      categoryId: p.categoryId || '',
      categoryName: p.categoryName || categoryName(p.categoryId),
      brand: p.brand || '',
      image: (p.images && p.images[0]) || ''
    };
    const key = 'pendingOrderAdds_' + this.data.orderId;
    const cur = wx.getStorageSync(key) || [];
    cur.push(add);
    wx.setStorageSync(key, cur);
    wx.navigateBack();
  }
}));
