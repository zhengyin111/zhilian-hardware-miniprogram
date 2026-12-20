const { themed } = require('../../utils/theme');
// pages/quote/generate.js
// 转发报价单：购物车 → 填项目名称（必填，购物车里已有的自动带入）→ 落库 quotations（转存到「我的 → 报价单」列表）
// → 跳转预览页（预览按 id 从云端拉快照，不再依赖购物车——车里的货此时已清空）。
// 对外口径：单价=零售价；成本列按权限显隐，经销商价仅授权品牌可见；快照带完整字段
// （品牌/类别/参数/图片/三档价），预览、导出 Excel、放回购物车都吃这一份数据。
const { decorateCartItem, saveCart, clearQuoteEdit } = require('../../utils/cart');
const { isCostAuthorized } = require('../../utils/auth');
const { callFunction } = require('../../utils/cloud');

const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 报价单', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 报价单' });
  },

  data: {
    note: '',          // 项目名称（必填，随报价单落库，预览/列表/分享都显示）
    items: [],
    costTotal: 0,
    quoteTotal: 0,
    showCost: false,   // 是否可见成本价（管理员/工程商/经销商）；访客默认不可见
    submitting: false
  },

  onLoad(options) {
    // 购物车里已有的项目名称自动带入（编辑态=报价单原名；普通态=顶部输入框已填的）
    if (options && options.note) {
      this.setData({ note: decodeURIComponent(options.note) });
    }
  },

  onShow() {
    this.build();
  },

  onNote(e) { this.setData({ note: e.detail.value }); },

  build() {
    const cart = wx.getStorageSync('cart') || [];
    const showCost = isCostAuthorized();
    let costTotal = 0;
    let quoteTotal = 0;
    // 对外口径：单价=零售价，成本=成本价（按权限显隐）；经销商价只标是否可见，不进合计
    const items = cart.map(raw => {
      const it = decorateCartItem(raw);
      const cost = showCost && it.cost != null ? it.cost : null;
      // 🚨 赠品行（买赠活动）：单价恒 0，绝不按零售价算（否则赠品变正价）
      const unit = it.gift ? 0 : (it.retail != null ? it.retail : it.unitPrice);
      const qsub = unit * it.quantity;
      const sub = cost != null ? cost * it.quantity : 0;
      costTotal += sub;
      quoteTotal += qsub;
      return Object.assign({}, it, { costPrice: cost, unitPrice: unit, sub: sub, qsub: qsub });
    });
    this.setData({ items, costTotal, quoteTotal, showCost });
  },

  // 购物车 → 报价单快照负载（字段与 quotation save 的 snapItem 对齐）
  _quotePayload() {
    const showCost = this.data.showCost;
    return this.data.items.map(i => ({
      productId: i.productId,
      model: i.model || '',
      brand: i.brand || '',
      categoryId: i.categoryId || '',
      categoryName: i.categoryName || '',
      summary: i.summary || '',
      unit: i.unit || '',
      quantity: i.quantity,
      unitPrice: i.gift ? 0 : i.unitPrice,                 // 赠品行恒 0；其余零售价（对外口径）
      retailPrice: i.retailPrice != null ? i.retailPrice : null,
      wholesalePrice: showCost && i.wholesalePrice != null ? i.wholesalePrice : null,
      dealerPrice: i.showDealer && i.dealerPrice != null ? i.dealerPrice : null,
      params: i.params || [],
      image: i.image || '',
      gift: i.gift || undefined
    }));
  },

  async onGenerate() {
    if (this.data.submitting) return;
    // 项目名称必填：没有名称的报价单在列表里认不出来，也分享不出去
    const note = (this.data.note || '').trim();
    if (!note) { wx.showToast({ title: '请先填写项目名称', icon: 'none' }); return; }
    this.setData({ submitting: true });
    try {
      const res = await callFunction('quotation', { action: 'save', note: note, items: this._quotePayload() });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      // 报价单已落库到报价单列表（「我的 → 报价单」可查看/放回购物车/直接提交订单），
      // 购物车清空回到选货状态；编辑态一并退出，避免下次「保存报价单」误覆盖原单。
      saveCart([]);
      clearQuoteEdit();
      this.build();
      const go = () => wx.navigateTo({ url: '/pages/quote/preview?id=' + res.id });
      // 缺价 / 商品已删的行仍会照常保存（0 元行不拦），云端把型号清单带回来，这里提示一次。
      // ⚠️ 必须等提示关掉再跳转：navigateTo 会把 modal 压在下面，用户看不到就被跳走了。
      if (res.warn) {
        wx.showModal({
          title: '价格提醒',
          content: res.warn + '\n\n报价单已保存，可补价后再发给客户。',
          showCancel: false, confirmText: '知道了',
          success: go, fail: go
        });
      } else {
        go();
      }
    } catch (e) {
      wx.showModal({ title: '生成失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ submitting: false });
    }
  }
}));
