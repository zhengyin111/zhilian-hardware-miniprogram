const { themed } = require('../../utils/theme');
const tabHost = require('../../utils/tab-host');
// pages/quote/preview.js
const { copySimple, copyOnPage, retryOnPage } = require('../../utils/clipboard');
// 报价单预览：按 id 从云端（quotation get）拉快照渲染——生成报价单后购物车已清空，
// 早期「从购物车渲染」的做法会让预览/分享落地页全部空白（拉不到型号），已废弃。
//  · 本人/管理员：完整快照，成本价/经销商价按权限显示，可导出 Excel、转发
//  · 被分享的人（非本人）：云端只下发对外摘要（仅零售价口径），绝不带成本/经销商价
const { isDealerAuthorized, isCostAuthorized, getDealerBrands, isAdmin } = require('../../utils/auth');
const { callFunction } = require('../../utils/cloud');
const { getCart, replaceCartWithQuoteItems, setQuoteEdit } = require('../../utils/cart');
const { confirm } = require('../../utils/modal');
// 🚨 不能用 xlsx.full.min.js 导出：SheetJS 社区版写文件时**不支持单元格样式**，
//    cell.s 会被静默丢弃（cellStyles 是 Pro 版选项），导出来一律黑字。
//    xlsx-lite 是自己产出的最小 xlsx（带 styles.xml），只做「一个表 + 文本/数字 + 列宽 + 少量字体样式」。
const XL = require('./vendor/xlsx-lite.js');

// 导出/预览的列顺序（与页面表格、Excel 表头完全同口径）：
// 品牌 → 产品类别 → 型号 → 参数 → 单位 → 数量 → 经销商价 → 成本价 → 零售价（各档带小计）。
// 🚨 「参数」是一句话参数（商品 summary）；详细参数表（params）按需求不进报价单与导出。
function buildCols(isCost, isDealer) {
  const cols = [
    { key: 'brand', label: '品牌', wch: 12 },
    { key: 'category', label: '产品类别', wch: 12 },
    { key: 'model', label: '型号', wch: 14 },
    { key: 'params', label: '参数', wch: 34 },
    { key: 'unit', label: '单位', wch: 8 },
    { key: 'qty', label: '数量', wch: 8 }
  ];
  // 价格档固定「经销商 → 成本 → 零售」的先后，缺哪档就整档不出现
  if (isDealer) {
    cols.push({ key: 'dealer', label: '经销商价', wch: 12 });
    cols.push({ key: 'dealerSub', label: '经销商价小计', wch: 14 });
  }
  if (isCost) {
    cols.push({ key: 'cost', label: '成本价', wch: 12 });
    cols.push({ key: 'costSub', label: '成本价小计', wch: 14 });
  }
  cols.push({ key: 'retail', label: '零售价', wch: 12 });
  cols.push({ key: 'retailSub', label: '零售价小计', wch: 14 });
  return cols;
}

Page(themed({
  data: {
    quoteId: '',
    note: '',          // 项目名称（生成报价单时必填）
    items: [],
    costTotal: 0,
    dealerTotal: 0,
    retailTotal: 0,
    hasCost: false,    // 是否存在可见的成本价行（控制成本列显隐）
    hasDealer: false,  // 是否存在可见的经销商价行（控制经销商列显隐）
    loading: true,
    error: '',         // 读取失败原因（不存在/无权/网络）
    canEdit: false,    // 本人且未转订单：可编辑/退回/提交
    quoteStatus: '',   // 'draft' | 'ordered'
    priceWarn: '',     // 缺价/商品已删的提示（本人可见；分享视图不显示）
    submitting: false, // 提交订单按钮 loading
    // 导出设置弹层：成本价/经销商价是敏感价档，默认**不带**，必须手动开启。
    // 经销商权限 → 两个开关；工程商（成本价）权限 → 只有成本价开关；无权/分享视图 → 不弹层直接导。
    exportSheet: false,
    expDealer: false,
    expCost: false,
    canExportDealer: false, // 本单里存在「可见且有值」的经销商价，才给这个开关
    canExportCost: false
  },

  onLoad(options) {
    // 兼容旧链接的 quoteId 参数；分享路径已统一为 id
    this.setData({ quoteId: options.id || options.quoteId || '' });
  },

  onShow() {
    this.loadQuote();
  },

  async loadQuote() {
    const id = this.data.quoteId;
    if (!id) {
      this.setData({ loading: false, error: '缺少报价单编号' });
      return;
    }
    this.setData({ loading: true, error: '' });
    try {
      // 始终带 share:true：本人/管理员拿到完整快照；非本人由云端降级为对外摘要
      const res = await callFunction('quotation', { action: 'get', id: id, share: true });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '读取失败');
      this._isShare = !!res.share;          // 非本人的对外视图：只看零售价
      this._editable = !!res.editable;       // 本人且未转订单才可编辑/提交
      this._status = (res.quote && res.quote.status) || '';
      this._quote = res.quote || {};
      this.render();
      this.setData({ canEdit: this._editable, quoteStatus: this._status });
    } catch (e) {
      this.setData({ loading: false, error: String((e && e.message) || e), items: [], note: '' });
    }
  },

  render() {
    const q = this._quote || {};
    const isShare = this._isShare;
    const canCost = !isShare && isCostAuthorized();
    const isDealerAuth = isDealerAuthorized();
    const dealerBrands = getDealerBrands();
    const adminUser = isAdmin();
    let costTotal = 0;
    let dealerTotal = 0;
    let retailTotal = 0;
    let hasCost = false;
    let hasDealer = false;
    const items = (q.items || []).map(function (it, idx) {
      // 🚨 赠品行（买赠活动）：对外单价恒 0（云端落库即 0），不按零售价展示
      const isGift = !!it.gift;
      const retail = isGift ? 0 : (it.retailPrice != null ? it.retailPrice : (Number(it.unitPrice) || 0));
      const cost = (canCost && it.wholesalePrice != null) ? it.wholesalePrice : null;
      const showDealer = !isShare && (adminUser ||
        (isDealerAuth && it.brand && dealerBrands.indexOf(it.brand) >= 0));
      const dealer = (showDealer && it.dealerPrice != null) ? it.dealerPrice : null;
      if (cost != null) { costTotal += cost * it.quantity; hasCost = true; }
      if (dealer != null) { dealerTotal += dealer * it.quantity; hasDealer = true; }
      retailTotal += retail * it.quantity;
      return {
        _k: idx,
        productId: it.productId,
        brand: it.brand || '',
        categoryName: it.categoryName || '',
        model: it.model || '',
        // 「参数」列 = 一句话参数（原「简介」）；详细参数（params 表）不再进报价单/导出表
        paramsText: it.summary || '',
        unit: it.unit || '',
        quantity: it.quantity,
        costPrice: cost,
        dealerPrice: dealer,
        retailPrice: retail,
        gift: isGift,
        priceMissing: !!it.priceMissing,   // 云端标记：这一行没有权威零售价（或商品已删）
        qsub: retail * it.quantity
      };
    });
    this.setData({
      note: q.note || '',
      items: items,
      costTotal: Math.round(costTotal * 100) / 100,
      dealerTotal: Math.round(dealerTotal * 100) / 100,
      retailTotal: Math.round(retailTotal * 100) / 100,
      hasCost: hasCost,
      hasDealer: hasDealer,
      // 导出开关的可选性：有权限且本单真有价 → 给开关；否则整行不出现（绝不显示一个点了没用的开关）
      canExportDealer: hasDealer,
      canExportCost: hasCost,
      // 缺价提示只给本人看：转发出去的单据不该带着「这单还没定价」的内部备注
      priceWarn: isShare ? '' : (q.priceWarn || ''),
      loading: false
    });
  },

  /* ============ 导出：先弹设置，再生成 Excel ============ */
  // 为什么不在页面上直接放开关：导出是低频动作，把两个开关长期挂在底部会让人误以为
  // 页面表格也受它控制。改成「点导出 → 弹层确认」——每一次导出都是显式选择。
  onExport() {
    const items = this.data.items;
    if (!items.length) {
      wx.showToast({ title: '没有可导出的商品', icon: 'none' });
      return;
    }
    // 没有任何可选价档（对外分享视图 / 无成本与经销商权限）：直接导零售口径，不弹空面板
    if (!this.data.canExportDealer && !this.data.canExportCost) {
      this.doExport(false, false);
      return;
    }
    // 每次打开都复位为「关闭」：宁可多点一下，也不让上一次的选择被顺手带出去
    this.setData({ exportSheet: true, expDealer: false, expCost: false });
  },

  closeExportSheet() { this.setData({ exportSheet: false }); },
  noop() {},

  toggleExpDealer(e) { this.setData({ expDealer: !!e.detail.value }); },
  toggleExpCost(e) { this.setData({ expCost: !!e.detail.value }); },

  confirmExport() {
    const wantDealer = !!this.data.expDealer && this.data.canExportDealer;
    const wantCost = !!this.data.expCost && this.data.canExportCost;
    this.setData({ exportSheet: false });
    this.doExport(wantCost, wantDealer);
  },

  // isCost / isDealer 只决定「这次导出带不带这一档」，与页面表格显隐相互独立。
  doExport(isCost, isDealer) {
    const items = this.data.items;
    // 列按实际可见价档动态生成（对外分享视图只有零售列）
    const cols = buildCols(isCost, isDealer);

    const header = cols.map(function (c) { return c.label; });
    const colIndex = {};
    cols.forEach(function (c, i) { colIndex[c.key] = i; });

    const aoa = [header];
    items.forEach(function (it) {
      const row = new Array(cols.length).fill('');
      row[colIndex.brand] = it.brand || '';
      row[colIndex.category] = it.categoryName || '';
      // 🚨 赠品行：型号后缀「（赠品）」——导出表里 0 元行不标注会让客户以为是漏填
      row[colIndex.model] = (it.model || '') + (it.gift ? '（赠品）' : '');
      row[colIndex.params] = it.paramsText || '';
      row[colIndex.qty] = it.quantity;
      row[colIndex.unit] = it.unit || '';
      if (isCost) {
        row[colIndex.cost] = it.costPrice != null ? it.costPrice : '';
        row[colIndex.costSub] = it.costPrice != null ? it.costPrice * it.quantity : '';
      }
      if (isDealer) {
        row[colIndex.dealer] = it.dealerPrice != null ? it.dealerPrice : '';
        row[colIndex.dealerSub] = it.dealerPrice != null ? it.dealerPrice * it.quantity : '';
      }
      // 缺价行在导出里留空，不写 0 —— 客户拿到一张「¥0」的列会以为免费
      // 🚨 赠品行例外：0 是真实价格（买赠），必须写 0，不能留空
      row[colIndex.retail] = (!it.priceMissing || it.gift) ? it.retailPrice : '';
      row[colIndex.retailSub] = (!it.priceMissing || it.gift) ? it.qsub : '';
      aoa.push(row);
    });

    // 底部合计：各小计列求和，首列标注「合计」
    const totalRow = new Array(cols.length).fill('');
    totalRow[0] = '合计';
    if (isCost) totalRow[colIndex.costSub] = this.data.costTotal;
    if (isDealer) totalRow[colIndex.dealerSub] = this.data.dealerTotal || '';
    totalRow[colIndex.retailSub] = this.data.retailTotal;
    aoa.push(totalRow);

    // 样式矩阵：与 aoa 同形状，存「语义样式名」（head / cost / dealer / bold …），
    // 交给 xlsx-lite 统一映射到 styles.xml 的 cellXfs 索引。
    const st = aoa.map(function (row) { return row.map(function () { return ''; }); });

    // 表头：成本列 = 黄字（含小计列），经销商列 = 红字，其余深灰粗体 + 浅灰底
    cols.forEach(function (c, i) {
      st[0][i] = (c.key === 'cost' || c.key === 'costSub') ? 'headCost'
        : (c.key === 'dealer' || c.key === 'dealerSub') ? 'headDealer'
          : 'head';
    });

    // 明细：只有「真有值」的格子才上色。
    // 🚨 缺价留空的格子不能染色 —— 一片黄色空格会被误读成「这里是 0 元」。
    for (let r = 1; r <= aoa.length - 2; r++) {
      if (isCost) {
        if (aoa[r][colIndex.cost] !== '' && aoa[r][colIndex.cost] != null) st[r][colIndex.cost] = 'cost';
        if (aoa[r][colIndex.costSub] !== '' && aoa[r][colIndex.costSub] != null) st[r][colIndex.costSub] = 'cost';
      }
      if (isDealer) {
        if (aoa[r][colIndex.dealer] !== '' && aoa[r][colIndex.dealer] != null) st[r][colIndex.dealer] = 'dealer';
        if (aoa[r][colIndex.dealerSub] !== '' && aoa[r][colIndex.dealerSub] != null) st[r][colIndex.dealerSub] = 'dealer';
      }
    }

    // 合计行：整行加粗；成本/经销商小计保持自己的颜色（颜色与粗体共存，不能被粗体刷回黑色）
    const totalRowIdx = aoa.length - 1;
    aoa[totalRowIdx].forEach(function (v, i) { if (v !== '' && v != null) st[totalRowIdx][i] = 'bold'; });
    if (isCost && aoa[totalRowIdx][colIndex.costSub] !== '') st[totalRowIdx][colIndex.costSub] = 'costBold';
    if (isDealer && aoa[totalRowIdx][colIndex.dealerSub] !== '') st[totalRowIdx][colIndex.dealerSub] = 'dealer';

    let b64;
    try {
      b64 = XL.build({
        sheetName: '报价单',
        cols: cols.map(function (c) { return { wch: c.wch }; }),
        heights: { 0: 26 },   // 表头加高：换行后不至于挤成一条
        rows: aoa.map(function (row, r) {
          return row.map(function (v, c) { return { v: v, s: st[r][c] }; });
        })
      });
    } catch (e) {
      console.error('xlsx build fail', e);
      wx.showToast({ title: '生成失败', icon: 'none' });
      return;
    }

    const fs = wx.getFileSystemManager();
    const filePath = wx.env.USER_DATA_PATH + '/报价单_' + (this.data.note || this.data.quoteId) + '.xlsx';
    wx.showLoading({ title: '生成中…' });
    fs.writeFile({
      filePath: filePath,
      data: b64,
      encoding: 'base64',
      success: function () {
        wx.hideLoading();
        wx.openDocument({
          filePath: filePath,
          showMenu: true, // 右上角菜单：转发给好友 / 保存到手机
          fail: function (err) {
            console.error('openDocument fail', err);
            wx.showToast({ title: '打开失败，请重试', icon: 'none' });
          }
        });
      },
      fail: function (err) {
        wx.hideLoading();
        console.error('writeFile fail', err);
        wx.showToast({ title: '写入失败', icon: 'none' });
      }
    });
  },

  /* ================= 编辑 / 退回购物车 / 提交订单 ================= */
  // 修改报价单：商品整体替换进购物车并绑定本单（购物车里「保存报价单」回写此单）。
  goEdit() { this.backToCart(true); },
  // 退回到购物车：商品替换进购物车但不绑定本单（原报价单保留，可另存新单）。
  goBackCart() { this.backToCart(false); },

  async backToCart(editMode) {
    const q = this._quote || {};
    const id = this.data.quoteId;
    const items = (q.items || []).filter(function (i) { return i && i.productId && (Number(i.quantity) || 0) > 0; });
    if (!items.length) { wx.showToast({ title: '这张报价单没有商品', icon: 'none' }); return; }
    const cur = getCart();
    if (cur.length) {
      const cr = await confirm({
        title: '放入购物车',
        content: '购物车现有 ' + cur.length + ' 项商品，放入「' + (q.note || '') + '」会先替换掉，继续？',
        confirmText: '替换'
      });
      if (!cr.ok) return;
    }
    replaceCartWithQuoteItems(items);
    setQuoteEdit(editMode ? { id: id, note: q.note || '未命名项目', ordered: q.status === 'ordered' } : null);
    wx.showToast({ title: '已放入购物车', icon: 'success', duration: 600 });
    setTimeout(function () { tabHost.goTab('cart'); }, 350);
  },

  // 直接提交订单：取默认地址 → 二次确认 → 调 toOrder → 跳成功页（复用列表页逻辑）。
  async submitOrder() {
    if (this.data.submitting) return;
    const id = this.data.quoteId;
    const q = this._quote || {};
    const note = this.data.note;
    const total = (q.total != null) ? q.total : this.data.retailTotal;
    let shipTo = null;
    try {
      const r = await callFunction('addresses', { action: 'list' });
      const list = (r && r.list) || [];
      const a = list.find(function (x) { return x.isDefault; }) || list[0];
      if (a) shipTo = { name: a.name, phone: a.phone, address: a.address };
    } catch (err) { /* 地址读不到不阻塞，服务端兼容 shipTo 为空 */ }
    const cr = await confirm({
      title: '提交订单',
      content: '「' + note + '」\n合计 ¥' + total + '\n' +
        '收货地址：' + (shipTo
          ? (shipTo.name + (shipTo.phone ? ' ' + shipTo.phone : '') + '\n' + shipTo.address)
          : '未填 · 本单不带地址，发货前需再确认一次') +
        '\n\n地址不对请先到「我的公司 → 地址管理」联系公司管理员改默认地址，再回来提交。',
      confirmText: '提交'
    });
    if (!cr.ok) return;
    this.setData({ submitting: true });
    try {
      const res = await callFunction('quotation', { action: 'toOrder', id: id, shipTo: shipTo });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '提交失败');
      // 用过的地址自动进地址管理（去重 + 计次），下次下单排在常用位
      if (shipTo && shipTo.address) {
        callFunction('addresses', { action: 'remember', name: shipTo.name || '', phone: shipTo.phone || '', address: shipTo.address })
          .catch(function () {});
      }
      wx.redirectTo({ url: '/pages/order/success?orderId=' + res.orderId + '&orderNo=' + res.orderNo });
    } catch (err2) {
      // 提交失败弹窗必须可复制（与列表页同口径）：错误原文自动进剪贴板 + 「复制」按钮。
      const msg = String((err2 && err2.message) || err2 || '提交失败');
      wx.showModal({
        title: '提交失败',
        content: msg + '\n\n（点「复制」可把错误发给开发排查）',
        confirmText: '复制',
        cancelText: '关闭',
        success: function (r) { if (r.confirm) copySimple(msg, '错误已复制'); }
      });
    } finally {
      this.setData({ submitting: false });
    }
  },

  onShare() {
    wx.navigateTo({ url: '/pages/quote/share?id=' + this.data.quoteId });
  },

  // 右上角「…→ 发送给朋友」也可能从本页发起转发。不兜住的话，微信分享卡片的默认配图
  // 是当前页截图 —— 本页有成本价/经销商价，等于把发送者的价档连同卡片一起发出去。
  // 这里固定用代码包内的中性封面图 images/share-cover.png（5:4，不含任何价格）。
  onShareAppMessage() {
    return {
      title: '数通&布线订单报价 · 产品报价单',
      path: '/pages/quote/preview?id=' + this.data.quoteId,
      imageUrl: '/images/share-cover.png'
    };
  }
}));
