// components/tab-cart/tab-cart.js —— 购物车视图（v1.5.136 单页面三栏：原 pages/cart/cart.js 逻辑原样迁入，由 utils/tab-component 适配成组件）
const tabComponent = require('../../utils/tab-component');
const tabHost = require('../../utils/tab-host');
// pages/cart/cart.js
const { decorateCartItem, saveCart, syncCartBadge, getQuoteEdit, clearQuoteEdit, markGift } = require('../../utils/cart');
const { getAllProducts } = require('../../services/product');
const { waitReady, isCostAuthorized, isDealerAuthorized, isAdmin, canSeeDealerPrice } = require('../../utils/auth');

const { shareCard, timelineCard } = require('../../utils/share');
// 统一交互反馈（v1.5.14）
const fb = require('../../utils/feedback');
// 三栏左右切换的水滴过渡（custom-tab-bar 记方向，目标页 onShow 消费）
const tabTransition = require('../../utils/tab-transition');
const __pageCfg = ({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 购物车', path: '/pages/cart/cart' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 购物车' });
  },

  data: {
    items: [],
    total: 0,
    totalText: '0.00',
    isAdmin: false,
    // 管理员代客开单上下文（客户管理页发起时写入 storage）
    adminFor: null,
    // 报价单编辑态：报价单列表点开一张单后，购物车即该单的编辑器（顶部挂项目名称）
    quoteEdit: null,
    savingEdit: false,
    // 项目名称（顶部常驻输入框）：普通态填写后点「存为报价单」直接保存；
    // 编辑态预填报价单名称，改名与改商品随「保存报价单」一并回写原单。
    quoteNote: '',
    // 拖拽排序（v1.5.123：拖动项放大 1.1、其余卡缩小 0.9，按相邻槽位吸附、松手落位）
    dragging: false,
    dragKey: '',
    transforms: [],      // 每项的位移（px），按「新顺序占位布局」计算，拖动项吸附到目标槽位
    scales: [],          // 每项缩放：拖动项 1.05，其余卡 0.95
    scrollTop: 0,        // 受控滚动位置，拖动到边缘时自动滚动
    targetIndex: -1,
    tabEnter: ''         // 三栏切换进场动画类（tab-enter-left / tab-enter-right）
  },

  onLoad() {
    try {
      const w = (wx.getWindowInfo ? wx.getWindowInfo().windowWidth : wx.getSystemInfoSync().windowWidth);
      this._rpx = w / 750;
    } catch (e) { this._rpx = 0.5; }
    this._scrollTop = 0;
  },

  onShow() {
    // 液态玻璃底部 Tab Bar（custom-tab-bar）：同步当前选中项（1=购物车）+ 水滴滑动 + 角标
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      const tb = this.getTabBar();
      tb.selectTab(1);
      if (typeof tb.refreshBadge === 'function') tb.refreshBadge();
    }
    // 页面进场动画按当前开关决定是否播放（v1.5.87 起暂关，只保留链路）
    tabTransition.applyEnter(this);
    // 回到本页时清掉可能残留的拖拽态，避免列表被「锁」住无法滚动
    this._stopAuto && this._stopAuto();
    this.setData({ dragging: false, dragKey: '', transforms: [], scales: [], targetIndex: -1 });
    // 代客开单上下文：客户管理页「代客开单」时写入，提交订单后由 confirm 页清除
    this.setData({ adminFor: wx.getStorageSync('adminFor') || null });
    // 赠品切换按钮仅管理员可见（云函数侧同样校验，前端只管藏入口）
    this.setData({ isAdmin: isAdmin() });
    // 报价单编辑态：报价单列表点开时写入，保存/退出/下单成功后清除。
    // 名称输入框随之预填：编辑态改名字 = 保存时一并回写这张报价单。
    const qe = getQuoteEdit();
    this.setData({ quoteEdit: qe, quoteNote: qe ? (qe.note || '') : this.data.quoteNote });
    // 角标以 cart 为准重新同步一次：下单成功会在 confirm 页清空购物车，
    // 那条路径不走本页的 saveCart，角标不会自动更新，必须在这里兜底。
    syncCartBadge();
    this.refresh();
  },

  // 价格区点击拦截：仅阻止冒泡（避免误触价格跳详情），不做任何操作
  noop() {},

  // 取消代客开单：清掉上下文，回到管理员自己下单
  cancelAdminFor() {
    wx.removeStorageSync('adminFor');
    this.setData({ adminFor: null });
    fb.info('已取消代客开单');
  },

  /* ===== 报价单编辑态 ===== */
  // 退出编辑：只解除购物车与报价单的关联，车里的货保留（用户自己决定去留）
  exitQuoteEdit() {
    clearQuoteEdit();
    this.setData({ quoteEdit: null });
    fb.info('已退出编辑');
  },

  // 当前购物车内容 → 报价单快照负载（云端 snapItem 会按需保留字段）
  // 🚨 赠品行必须带 gift 标记：云端 repriceItems 对 gift 行单价恒 0、不按零售价重算
  _quoteEditPayload() {
    return this.data.items.map(function (i) {
      return {
        productId: i.productId, model: i.model, brand: i.brand,
        categoryId: i.categoryId, categoryName: i.categoryName, summary: i.summary,
        unit: i.unit, quantity: i.quantity, unitPrice: i.unitPrice,
        retailPrice: i.retailPrice, wholesalePrice: i.wholesalePrice, dealerPrice: i.dealerPrice,
        params: i.params, image: i.image,
        gift: i.gift || undefined
      };
    });
  },

  // 保存修改：把购物车当前内容回写进正在编辑的这张报价单（本人 + 未提交订单才可改）。
  // 项目名称取顶部输入框：改名与改商品一次保存，云端 update 只更新这一条，绝不新增。
  async saveQuoteEdits() {
    const ctx = this.data.quoteEdit;
    if (!ctx || ctx.ordered || this.data.savingEdit) return;
    if (!this.data.items.length) { fb.info('购物车是空的，无法保存'); return; }
    const note = (this.data.quoteNote || '').trim() || ctx.note || '未命名项目';
    this.setData({ savingEdit: true });
    try {
      const { callFunction } = require('../../utils/cloud');
      const res = await callFunction('quotation', { action: 'update', id: ctx.id, note: note, items: this._quoteEditPayload() });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      // 落定即清场（与「存为报价单」同口径）：内容已回写进报价单，购物车始终从下一单开始。
      // 编辑态一并退出——要再改就从报价单列表重新放回，避免「保存了却还挂着旧商品」的错觉。
      saveCart([]);
      clearQuoteEdit();
      this.setData({ quoteEdit: null, quoteNote: '' });
      await this.refresh();
      fb.success('已保存「' + note + '」');
      // 缺价 / 商品已删的行照常保存（不拦），云端带回型号清单，这里补一次提示
      if (res.warn) wx.showModal({ title: '价格提醒', content: res.warn, showCancel: false, confirmText: '知道了' });
    } catch (e) {
      const msg = String((e && e.message) || e);
      // 报价单已被删除/无权时，别挂着僵尸编辑态：退出关联，用户从列表重新进入
      if (/不存在|无权/.test(msg)) {
        clearQuoteEdit();
        this.setData({ quoteEdit: null });
      }
      wx.showModal({ title: '保存失败', content: msg, showCancel: false });
    } finally {
      this.setData({ savingEdit: false });
    }
  },

  /* ===== 存为报价单：项目名称取顶部输入框，保存后清空购物车 ===== */
  onQuoteNote(e) { this.setData({ quoteNote: e.detail.value }); },

  async saveAsQuote() {
    if (this.data.savingEdit || !this.data.items.length) return;
    const note = (this.data.quoteNote || '').trim();
    if (!note) { fb.info('请先在上方填写项目名称'); return; }
    this.setData({ savingEdit: true });
    try {
      const { callFunction } = require('../../utils/cloud');
      const res = await callFunction('quotation', { action: 'save', note: note, items: this._quoteEditPayload() });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      // 落定即清场：商品已存进报价单（「我的 → 报价单」可查看、放回购物车编辑、直接提交订单）
      saveCart([]);
      this.setData({ quoteNote: '' });
      await this.refresh();
      fb.success('已存为报价单「' + note + '」');
      if (res.warn) wx.showModal({ title: '价格提醒', content: res.warn, showCancel: false, confirmText: '知道了' });
    } catch (e) {
      wx.showModal({ title: '保存失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ savingEdit: false });
    }
  },

  /* ===== 一键清空：移除全部商品；正在编辑报价单时一并退出编辑态（报价单本身不受影响） ===== */
  async clearCart() {
    if (!this.data.items.length || this.data.savingEdit) return;
    const { confirm } = require('../../utils/modal');
    const qe = this.data.quoteEdit;
    const cr = await confirm({
      title: '清空购物车',
      content: '将移除购物车里的全部 ' + this.data.items.length + ' 项商品' +
        (qe && !qe.ordered ? '，并退出正在编辑的报价单「' + qe.note + '」（报价单本身不会被删除）' : '') + '。确定清空？',
      confirmText: '清空',
      confirmColor: '#EF4444'
    });
    if (!cr.ok) return;
    saveCart([]);
    if (qe) { clearQuoteEdit(); }
    this.setData({ quoteEdit: null, quoteNote: '' });
    await this.refresh();
    fb.info('已清空');
  },

  async refresh() {
    // 🚨 v1.5.125：先用本机 storage 立即渲染，再等登录态 / 回源补价做二次渲染。
    //    以前整页 await fillPrices（内部可能要回源全量商品）：切换视角 / 登录态未落地时
    //    只要回源稍慢或异常，setData 永远执行不到，购物车就显示成空 —— 原商品看不到。
    //    现在不管补价成功与否，购物车里的商品都先出来，补价只是增强。
    const seq = (this._refreshSeq = (this._refreshSeq || 0) + 1);
    const raw = wx.getStorageSync('cart') || [];
    this._renderCart(raw.map(decorateCartItem));
    try {
      // 等登录态落地：否则首帧按访客渲染，成本价 / 经销商价会缺档
      await waitReady();
      if (seq !== this._refreshSeq) return;
      const filled = await this.fillPrices(raw);
      if (seq !== this._refreshSeq) return;   // 期间又触发了新刷新（改数量/删除）：丢弃旧结果
      this._renderCart(filled.map(decorateCartItem));
    } catch (e) {
      // 补价失败保留已渲染的原始购物车，绝不清空
    }
  },

  _renderCart(items) {
    // 🚨 金额必须按「分」累加，杜绝浮点漂移：9.9×3 直接加会得到 29.700000000000003。
    // 每行先 round 到分再求和（与 ERP 行金额口径一致），最后 /100 还原成元，落库的 total 也是干净值。
    const totalCents = items.reduce(function (s, i) { return s + Math.round((i.quantity * i.unitPrice) * 100); }, 0);
    const total = totalCents / 100;
    this.setData({ items, total, totalText: total.toFixed(2) });
    this.syncTabBadge();
  },

  // 自定义玻璃 Tab Bar 的购物车角标：数量变更后重算（原生 wx.setTabBarBadge 在自定义 tabBar 下不生效）
  syncTabBadge() {
    const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
    if (tb && typeof tb.refreshBadge === 'function') tb.refreshBadge();
  },

  // 回源补齐：权限内的价档（成本价 / 经销商价）+ 产品类别（老数据可能缺 categoryId，
  // 缺了型号后面就显示不出类别提示）。加购当时若是访客或本地示例数据，这里补一次并落盘。
  async fillPrices(raw) {
    const needCost = isCostAuthorized();
    // 🚨 v1.3.55：原来写 `isDealerAuthorized() || isAdmin()`。代客时 isAdmin() 恒为 true，
    //    会去回填经销商价，但真正能不能看由 canSeeDealerPrice 说了算（代客按客户放通品牌）——
    //    拉一堆用不上的字段，购物车多等一次。改为只看「是否真有经销商口径」。
    const needDealer = isDealerAuthorized();
    const needCat = raw.some(function (i) { return !i.categoryId; });
    const needSummary = raw.some(function (i) { return i.summary == null; });
    if (!needCost && !needDealer && !needCat && !needSummary) return raw;
    const targets = raw.filter(function (i) {
      return (needCost && i.wholesalePrice == null) || (needDealer && i.dealerPrice == null) || !i.categoryId || i.summary == null;
    });
    if (!targets.length) return raw;
    // 一次取回当前身份可见的全量商品（命中首页缓存时零等待），本地建索引补齐；
    // 原来是一个商品一次云函数请求，购物车件数一多就要等好几秒。
    let index = null;
    try {
      const list = await getAllProducts();
      index = {};
      (list || []).forEach(function (p) { if (p && p.id) index[p.id] = p; });
    } catch (e) {
      index = null; // 云函数不可用时保持原样，不阻塞购物车展示
    }
    let changed = false;
    targets.forEach(function (it) {
      const p = index && index[it.productId];
      if (!p) return;
      if (it.wholesalePrice == null && p.wholesalePrice != null) { it.wholesalePrice = p.wholesalePrice; changed = true; }
      // 🚨 v1.3.55：去掉 `isAdmin() ||`。代客时管理员本人虽是真管理员，
      //    但代客视角下能否看经销商价取决于**客户**的放通品牌，由 canSeeDealerPrice 统一判。
      if (it.dealerPrice == null && p.dealerPrice != null && canSeeDealerPrice(p)) { it.dealerPrice = p.dealerPrice; changed = true; }
      if (p.brand && !it.brand) { it.brand = p.brand; changed = true; }
      if (p.categoryId && !it.categoryId) { it.categoryId = p.categoryId; changed = true; }
      if (p.summary != null && it.summary == null) { it.summary = p.summary; changed = true; }
      if (p.retailPrice != null && it.retailPrice == null) { it.retailPrice = p.retailPrice; changed = true; }
    });
    if (changed) saveCart(raw);
    return raw;
  },

  changeQty(e) {
    const key = e.currentTarget.dataset.key;
    const delta = Number(e.currentTarget.dataset.delta);
    const items = wx.getStorageSync('cart') || [];
    const it = items.find(i => i.key === key);
    if (!it) return;
    // 数量下限为 1：减到 1 后不再减，避免误触把商品直接清空；
    // 真正移除请走每项的「删除」按钮（removeItem）。
    it.quantity = Math.max(1, it.quantity + delta);
    saveCart(items);
    this.refresh();
  },

  // 中间数字点击/失焦直接编辑数量：输入即按填写值设定（最小 1，避免误删）
  setQty(e) {
    const key = e.currentTarget.dataset.key;
    let n = parseInt(e.detail.value, 10);
    if (isNaN(n) || n < 1) n = 1;
    const items = wx.getStorageSync('cart') || [];
    const it = items.find(i => i.key === key);
    if (!it) return;
    it.quantity = n;
    saveCart(items);
    this.refresh();
  },

  // 点击输入框时阻止冒泡（避免触发卡片其它手势）
  onQtyTap() {},

  // 赠品行切换（买赠活动，仅管理员）：data.on = true 设为赠品 / false 还原正常行。
  // markGift 返回的新 key（设赠/还原都会换 key），刷新后按新 key 渲染。
  toggleGift(e) {
    const key = e.currentTarget.dataset.key;
    const on = !!e.currentTarget.dataset.on;
    markGift(key, on);
    this.refresh();
  },

  removeItem(e) {
    const key = e.currentTarget.dataset.key;
    const items = (wx.getStorageSync('cart') || []).filter(i => i.key !== key);
    saveCart(items);
    this.refresh();
  },

  // 空态行动按钮：回首页挑产品（首页是 tabBar 页，必须 switchTab 而非 navigateTo）
  goBrowse() {
    tabHost.goTab('index');
  },

  goQuote() {
    if (!this.data.items.length) return;
    // 转发报价单：购物车里已有项目名称（编辑态=报价单原名；普通态=顶部输入框已填的）
    // 直接带到生成页自动带入，免得重复输入
    const ctx = this.data.quoteEdit;
    const note = ((this.data.quoteNote || '') || (ctx && ctx.note) || '').trim();
    wx.navigateTo({ url: '/pages/quote/generate' + (note ? '?note=' + encodeURIComponent(note) : '') });
  },

  // 点击商品卡（图片 + 型号/简介/参数区域）进入产品详情页
  goDetail(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/product/detail?id=' + id });
  },

  goOrder() {
    if (!this.data.items.length) return;
    wx.navigateTo({ url: '/pages/order/confirm?mode=cart' });
  },

  /* ===== 拖拽排序：长按 grip 进入拖拽 =====
     改进点：
     1) 拖动到列表上/下边缘时列表自动滚动，可拖到可视区外的商品；
     2) 拖动时自身跟随手指，周围卡片自动让出空位（行一/行二整体平移），
        松手即落在留出的空位，落位后写回 Storage（报价单 / 导表均按数组顺序）。 */
  // v1.5.124：按下排序按钮立即进入拖拽（不再等长按 350ms），点击即有缩放反馈，手指移动即跟手。
  onGripTouchStart(e) {
    const y = e.touches[0].clientY;
    this._startY = y;
    this._lastClientY = y;
    if (this.data.dragging) return;
    this._beginGripDrag(e.currentTarget.dataset.key);
  },

  _beginGripDrag(key) {
    const index = this.data.items.findIndex(i => i.key === key);
    if (index < 0) return;
    const that = this;
    this.createSelectorQuery()
      .select('.cart-list').boundingClientRect()
      .selectAll('.cart-item').boundingClientRect()
      .exec(function (res) {
        const listRect = res[0];
        const rects = res[1] || [];
        if (!listRect || !rects.length) return;
        that._listTop = listRect.top;
        that._listHeight = listRect.height;
        // 各卡片在「内容坐标系」下的顶部位置（含当前滚动偏移），滚动后依然有效
        that._scrollTop = that._scrollTop || 0;
        that._startScrollTop = that._scrollTop;
        that._heights = rects.map(function (r) { return r.height; });
        that._tops = rects.map(function (r) { return r.top - listRect.top + that._scrollTop; });
        // 相邻卡片间距（margin-bottom）：取首两项实测，单项时退回 16rpx
        that._gap = that._tops.length > 1
          ? Math.max(0, that._tops[1] - (that._tops[0] + that._heights[0]))
          : 16 * that._rpx;
        that._lastTarget = index;
        const last = that._tops.length - 1;
        const contentH = that._tops[last] + that._heights[last] + 20 * that._rpx;
        that._maxScroll = Math.max(0, contentH - that._listHeight);
        that.setData({
          dragging: true,
          dragKey: key,
          transforms: that.data.items.map(function () { return 0; }),
          scales: that.data.items.map(function (it, i) { return i === index ? 1.05 : 0.95; }),
          scrollTop: that._scrollTop,
          targetIndex: index
        });
        // 查询是异步的：若按下后已经滑动，立刻补算一次落点，避免起手丢帧
        if (that._lastClientY != null && Math.abs(that._lastClientY - (that._startY || that._lastClientY)) > 2) {
          that._updateDrag(that._lastClientY);
        }
      });
  },

  onGripTouchMove(e) {
    if (!this.data.dragging) return;
    const y = e.touches[0].clientY;
    this._lastClientY = y;
    this._updateDrag(y);
    // 贴近上/下边缘时触发列表自动滚动
    const distTop = y - (this._listTop || 0);
    const distBottom = (this._listHeight || 9999) - distTop;
    const EDGE = 64;
    if (distTop < EDGE) this._startAuto(-1);
    else if (distBottom < EDGE) this._startAuto(1);
    else this._stopAuto();
  },

  // 根据手指位置计算落点与各项位移（含自动滚动后的最新 scrollTop）
  // v1.5.123：不再让拖动项任意浮在手指间 —— 按拖动卡中心最近的「槽位中心」判定目标；
  // 目标确定后，把所有卡片按「新顺序的自然占位」算出位移，拖动项吸附到目标槽位，
  // 相邻卡同步让位并缩到 0.95；目标没变时不 setData，避免每帧跨桥导致卡顿。
  _updateDrag(y) {
    if (!this._tops || !this._heights) return;
    const items = this.data.items || [];
    const from = items.findIndex((i) => i.key === this.data.dragKey);
    if (from < 0 || from >= this._tops.length) return;
    const scrollTop = this._scrollTop || 0;
    const dy = (y - (this._startY || y)) + (scrollTop - (this._startScrollTop || 0));
    const n = this._tops.length;
    // 拖动卡若自由跟手，它的中心位置 = 原中心 + 手指位移
    const dragCenter = this._tops[from] + this._heights[from] / 2 + dy;
    // 目标 = 中心距拖动卡中心最近的槽位
    let target = 0;
    let best = Infinity;
    for (let i = 0; i < n; i++) {
      const mid = this._tops[i] + this._heights[i] / 2;
      const d = Math.abs(mid - dragCenter);
      if (d < best) { best = d; target = i; }
    }
    if (target < 0) target = 0;
    if (target > n - 1) target = n - 1;
    if (target === this._lastTarget && target === this.data.targetIndex) return;
    this._lastTarget = target;
    // 新顺序：原数组去掉拖动项，再插到 target 位置
    const order = [];
    for (let i = 0; i < n; i++) if (i !== from) order.push(i);
    order.splice(target, 0, from);
    // 按新顺序逐项铺开（原顶部位置 + 各自高度 + 间距），得到每张卡最终应处的位置
    const tr = new Array(n).fill(0);
    let cursor = this._tops[0] || 0;
    for (let k = 0; k < order.length; k++) {
      const idx = order[k];
      tr[idx] = cursor - this._tops[idx];
      cursor += this._heights[idx] + this._gap;
    }
    this.setData({ transforms: tr, targetIndex: target });
  },

  // 自动滚动：按住边缘时按方向持续滚动，并随滚动重新计算落点
  _startAuto(dir) {
    if (this._autoDir === dir) return;
    this._stopAuto();
    this._autoDir = dir;
    this._autoTick();
  },
  _stopAuto() {
    this._autoDir = 0;
    if (this._autoTimer) { clearTimeout(this._autoTimer); this._autoTimer = null; }
  },
  _autoTick() {
    if (!this.data.dragging || !this._autoDir) return;
    const step = 12;
    let st = (this._scrollTop || 0) + this._autoDir * step;
    st = Math.max(0, Math.min(this._maxScroll || 0, st));
    this._scrollTop = st;
    this.setData({ scrollTop: st });
    if (this._lastClientY != null) this._updateDrag(this._lastClientY);
    const self = this;
    this._autoTimer = setTimeout(function () { self._autoTick(); }, 16);
  },

  // 滚动事件：只同步内部记录，不再回写 scroll-top。
  // 受控 scroll-top 若每一帧都 setData，会打断原生惯性滚动，滑动变得「一顿一顿」不跟手；
  // 只有拖拽到列表边缘需要自动滚动时，才用 setData 主动驱动视图（见 _autoTick）。
  onScroll(e) {
    this._scrollTop = e.detail.scrollTop;
  },

  onGripTouchEnd() {
    if (!this.data.dragging) return;
    this._stopAuto();
    const { items, dragKey, targetIndex } = this.data;
    const from = items.findIndex(i => i.key === dragKey);
    const next = items.slice();
    if (from !== -1 && from !== targetIndex && targetIndex >= 0 && targetIndex < next.length) {
      const moved = next.splice(from, 1)[0];
      next.splice(targetIndex, 0, moved);
      saveCart(next);
    }
    this.setData({
      items: next,
      dragging: false,
      dragKey: '',
      transforms: [],
      scales: [],
      targetIndex: -1
    });
    this._lastTarget = -1;
  }
});

Component(tabComponent.makeTabComponent(__pageCfg));
