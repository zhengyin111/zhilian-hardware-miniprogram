const { themed, applyNativeChrome } = require('../../utils/theme');
// pages/product/detail.js
const { getProductDetail } = require('../../services/product');
const { priceForRole, waitReady, isAdmin } = require('../../utils/auth');
const { addToCart, buildCartItem } = require('../../utils/cart');
const { copyOnPage, retryOnPage } = require('../../utils/clipboard');

const { shareCard, timelineCard } = require('../../utils/share');

// 🚨 把商品图片收敛成「非空字符串数组」再进页面数据。
//    三条来源都可能给出脏值：内存缓存、云端回源、旧版本磁盘缓存（那时没有 images 字段）。
//    脏值进来会连锁出两个症状：
//      ① <image-viewer> 的 properties 类型校验失败 → 组件内部退化成空数组；
//      ② wxml 里 {{product.images.length}} 取不到 → 主图区被判成「无图」。
//    用户看到的就是「点图看大图毫无反应」，且一句提示都没有。
function normalizeImages(p) {
  if (!p) return p;
  const raw = Array.isArray(p.images) ? p.images : [];
  const list = raw
    .map(function (x) { return String(x == null ? '' : x).trim(); })
    .filter(function (x) { return !!x; });
  return Object.assign({}, p, { images: list });
}
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/product/detail?id=' + (this.data.shareId || '') });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  },

  data: {
    product: null,
    pr: null,
    shareId: '',   // 分享卡落地页要带的商品 id（WXML 用不到，仅 onShareAppMessage 拼接）
    showSku: false,
    quantity: 1,
    // 管理员身份：决定是否显示「编辑」入口（编辑本身跳转到商品管理那套完整编辑器）
    isAdmin: false,
    copyText: '',      // 最近一次要复制的「型号+参数」文本（兜底浮层用）
    copyLen: 0,        // 文本长度：WXML 不能调 .length，全选范围得在 JS 里算好
    copyFocus: false,  // 浮层打开时聚焦文本区，配合 selection 实现自动全选
    copyFix: '',       // 「怎么办」：如后台未声明剪贴板时给管理员的修复路径
    copyErr: '',       // 复制失败的真实原因（errMsg），排查「为什么复制不了」全靠它
    showCopy: false,   // 剪贴板接口失败时的自动全选浮层
    // 看大图：viewerShow 控制浮层显隐，viewerIndex 是打开时停在第几张
    // （翻页后的下标由组件自己管，不回传页面 —— 避免每翻一页整页重渲染）
    viewerShow: false,
    viewerIndex: 0,
    // 主图画廊当前下标：多图时随 swiper 滑动更新，用于「N/总数」角标与「查看大图」打开位置
    galleryIndex: 0
  },

  async onLoad(options) {
    // 先确保登录态就绪，价档才能按当前身份正确下发（成本价 / 经销商价）
    await waitReady();
    const p = await getProductDetail(options.id);
    if (!p) {
      wx.showToast({ title: '商品不存在', icon: 'none' });
      return;
    }
    const p2 = normalizeImages(p);
    const pr = priceForRole(p2);
    this.setData({
      product: p2,
      pr,
      shareId: options.id || (p && p.id) || '',
      isAdmin: isAdmin()
    });
  },

  // 从完整编辑器返回后刷新：编辑器保存时会 invalidateProducts()（清缓存），
  // 这里重拉即拿到最新值（getProductDetail 缓存已失效 → 回源）。
  // 仅当确实进过编辑器（_needRefresh）才刷新，不影响普通浏览（首次 onShow 不触发）。
  async onShow() {
    if (!this._needRefresh) return;
    this._needRefresh = false;
    const id = this.data.shareId || (this.data.product && (this.data.product.id || this.data.product._id));
    if (!id) return;
    try {
      const p = await getProductDetail(id);
      if (p) this.setData({ product: normalizeImages(p), pr: priceForRole(p), galleryIndex: 0 });
    } catch (e) { /* 刷新失败保留旧数据，不打断浏览 */ }
  },

  openSku() { this.setData({ showSku: true }); },
  closeSku() { this.setData({ showSku: false }); },
  noop() {},

  /* ===== 看大图 =====
     为什么不用 wx.previewImage：原生大图是一整块无法干预的界面，放不了「下载」标识 ——
     而「大图右下角要能一眼看到下载」正是需求本身，所以自己画浮层（见 components/image-viewer）。 */
  openViewer(e) {
    const cur = this.data.product;
    const imgs = (cur && Array.isArray(cur.images)) ? cur.images : [];
    // 🚨 绝不静默 return：用户点了图什么都没发生，只会被当成「小程序坏了」，
    //    也不会有人来报「到底哪张图打不开」。
    if (!imgs.length) {
      wx.showToast({ title: '该商品暂无图片', icon: 'none' });
      return;
    }
    const raw = e && e.currentTarget && e.currentTarget.dataset ? e.currentTarget.dataset.i : 0;
    let i = Number(raw) || 0;
    if (i < 0 || i >= imgs.length) i = 0;
    // 大图铺满整屏，顺手把导航栏也刷黑：否则会出现「白色标题栏 + 纯黑大图」的割裂感。
    // frontColor 只接受 #ffffff / #000000 两个值；调用失败（老基础库）也不影响功能，静默即可。
    try {
      wx.setNavigationBarColor({ frontColor: '#ffffff', backgroundColor: '#000000' });
    } catch (err) { /* 保持默认配色 */ }
    this.setData({ viewerShow: true, viewerIndex: i });
  },

  // 主图画廊滑动：仅更新下标（「N/总数」角标 + 查看大图起始位置），不触发整页重渲染
  onGalleryChange(e) {
    const i = Number(e && e.detail && e.detail.current) || 0;
    if (i !== this.data.galleryIndex) this.setData({ galleryIndex: i });
  },

  closeViewer() {
    this.restoreNavColor();
    this.setData({ viewerShow: false });
  },

  // 关掉大图必须把导航栏刷回白底黑字。抽成方法是因为 onUnload 也要兜一次：
  // 用户在大图里直接退出小程序/返回上一页时，若只剩这里没还原，会留下一个黑导航栏。
  restoreNavColor() {
    // v1.5.127：恢复成「当前主题」的导航栏配色（夜间是深底白字），不再写死白底黑字 ——
    // 夜间看大图关掉后，白导航栏会跟着闪一下。
    try {
      applyNativeChrome();
    } catch (err) { /* 同上，静默 */ }
  },

  onUnload() {
    this.restoreNavColor();
  },

  // 一键复制「型号 + 参数」：报价 / 微信沟通里经常要把这两行原样发出去，
  // 手动长按选字很容易漏掉品牌前缀或参数。复制内容保持纯文本（不含价格）。
  //
  // 🚨 真机复制失败的兜底：`wx.setClipboardData` 在真机上会无理由 fail，三类根因：
  //   ① 隐私协议未授权（最常见：mp 后台《用户隐私保护指引》没勾「剪贴板」，开发者工具正常、真机 fail）；
  //   ② 瞬时失败（页面重绘 / 刚切回前台 / 键盘动画中）；
  //   ③ 复制前刚 setData 触发重绘，把原生写入打断了。
  //   前两类由 utils/clipboard 自动重试 + 弹隐私授权解决；三类都不通才落到这里，
  //   弹出可长按选中的文本浮层（<text user-select>）并把 errMsg 显示出来便于定位。
  //
  // ⚠️ 顺序铁律：**先复制、再 setData**。绝不能为了「把文本存起来」先 setData 一次，
  //    那次重绘正是打断原生写入的元凶之一。文本的留存交给 copyOnPage 在失败时才写。
  copyInfo() {
    const p = this.data.product || {};
    const head = [p.brand, p.model].filter(function (x) { return !!x; }).join(' ');
    const lines = [];
    if (head) lines.push(head);
    const summary = String(p.summary || '').trim();
    if (summary) lines.push(summary);
    const text = lines.join('\n').trim();
    if (!text) {
      wx.showToast({ title: '该商品没有型号和参数', icon: 'none' });
      return;
    }
    copyOnPage(this, text, '已复制型号+参数');
  },
  // 兜底浮层里的「再试一次」：重新走一轮（含重试与隐私授权），成功即关掉浮层
  retryCopy() { retryOnPage(this); },
  closeCopy() { this.setData({ showCopy: false, copyFocus: false }); },
  // 浮层里用的是可编辑 textarea（只有它支持自动全选）。用户误改动后，
  // 失焦时把 value 拉回原始文本，保证「再试一次」复制的还是正确内容。
  restoreCopy() { this.setData({ copyText: this.data.copyText, copyFocus: false }); },

  // 数量步进器（− / ＋），下限保 1
  changeQty(e) {
    let q = this.data.quantity + Number(e.currentTarget.dataset.delta);
    if (q < 1) q = 1;
    this.setData({ quantity: q });
  },

  // 中间数字直接编辑数量（最小 1，避免误删）
  onQtyInput(e) {
    let n = parseInt(e.detail.value, 10);
    if (isNaN(n) || n < 1) n = 1;
    this.setData({ quantity: n });
  },

  addToCart() {
    const { product, quantity } = this.data;
    addToCart(product, product.unit || '', quantity);
    wx.showToast({ title: '已加入购物车' });
    this.setData({ showSku: false });
  },

  buyNow() {
    const { product, quantity } = this.data;
    const item = buildCartItem(product, product.unit || '', quantity);
    wx.setStorageSync('buyNow', item);
    wx.navigateTo({ url: '/pages/order/confirm?mode=buynow' });
  },

  /* ===== 管理员编辑：跳转到「商品管理」那套完整编辑器 =====
     🚨 不再在本页内联编辑。此前内联编辑走 updateProduct，用 doc(id).update() 更新，
        而收到的 id 其实是 model（商品文档主键 _id 是自动生成的，id 字段=model），
        doc(model).update() 静默 0 行却不报错 → 前端显示「已保存」但库里没变。
        改为进 pages/admin/products/edit：它走 saveProduct，会先 _.or([{_id},{id}])
        解析真实主键再落库，且能一并维护价格 / 图片 / 类别 / ERP 映射——单一入口，不再维护两套编辑逻辑。 */
  goEditProduct() {
    const p = this.data.product || {};
    const id = p.id || p._id;
    if (!id) {
      wx.showToast({ title: '缺少商品标识', icon: 'none' });
      return;
    }
    // 标记：从编辑器返回时触发 onShow 重拉，立刻看到改动
    this._needRefresh = true;
    wx.navigateTo({ url: '/pages/admin/products/edit?id=' + id });
  }
}));
