const { themed } = require('../../utils/theme');
const tabHost = require('../../utils/tab-host');
// pages/quote/list.js
// 报价单列表：查看已保存的报价单。点卡片 = 把这张单放回购物车继续编辑
// （购物车即编辑器：顶部挂项目名称，改完「保存报价单」回写或直接「提交订单」）。
const { callFunction } = require('../../utils/cloud');
const { copySimple } = require('../../utils/clipboard');
const { getCart, replaceCartWithQuoteItems, setQuoteEdit } = require('../../utils/cart');

const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 报价单', path: '/pages/quote/list' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 报价单' });
  },

  data: {
    list: [],             // 过滤后用于渲染
    loading: true,
    isAdmin: false,
    showAll: false,       // 管理员：查看所有人的报价单
    submittingId: '',     // 正在提交订单的报价单 id（按钮 loading）
    keyword: '',          // 搜索：项目名称或型号
    searching: false,     // 是否处于搜索过滤态（空态文案随之切换）
    emptyText: '还没有报价单'
  },

  onShow() {
    const { isAdmin } = require('../../utils/auth');
    this.setData({ isAdmin: isAdmin() });
    this.refresh();
  },

  toggleAll() {
    this.setData({ showAll: !this.data.showAll });
    this.refresh();
  },

  /* ===== 搜索（本地过滤，不打接口） ===== */
  onKeyword(e) {
    this.setData({ keyword: e.detail.value });
    this.applyFilter();
  },
  clearKeyword() {
    this.setData({ keyword: '' });
    this.applyFilter();
  },
  // 匹配口径：项目名称包含关键字，或任一商品型号包含关键字（均不区分大小写）。
  // 全量数据缓存在 this._all，输入时只做内存过滤，不重新请求。
  applyFilter() {
    const kw = (this.data.keyword || '').trim().toLowerCase();
    const all = this._all || [];
    if (!kw) {
      this.setData({ list: all, searching: false, emptyText: '还没有报价单' });
      return;
    }
    const shown = all.filter(function (q) {
      if ((q.note || '').toLowerCase().indexOf(kw) >= 0) return true;
      return (q.models || []).some(function (m) { return String(m).toLowerCase().indexOf(kw) >= 0; });
    });
    this.setData({
      list: shown, searching: true,
      emptyText: '没有匹配「' + (this.data.keyword || '').trim() + '」的报价单'
    });
  },

  refresh() {
    const that = this;
    this.setData({ loading: true });
    callFunction('quotation', { action: 'list', all: this.data.showAll }).then(function (res) {
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '读取失败');
      const list = (res.list || []).map(function (q) {
        const c = q.createdAt;
        const t = c && c.$date ? new Date(c.$date) : (c && c.seconds ? new Date(c.seconds * 1000) : (c ? new Date(c) : null));
        const items = q.items || [];
        // 型号摘要（JS 里算好再绑定，WXML 不做拼接/方法调用）：
        // 按型号聚合数量，展示前 3 个「型号×数量」，其余折叠为「等 N 款」
        const qtyByModel = {};
        items.forEach(function (i) {
          const m = String(i.model || '未知型号');
          qtyByModel[m] = (qtyByModel[m] || 0) + (Number(i.quantity) || 0);
        });
        const keys = Object.keys(qtyByModel);
        const summaryText = keys.slice(0, 3).map(function (m) { return m + '×' + qtyByModel[m]; }).join('、')
          + (keys.length > 3 ? ' 等' + keys.length + '款' : '');
        return {
          _id: q._id, note: q.note, total: q.total, status: q.status,
          orderNo: q.orderNo || '', ownerText: q.ownerText || '',
          models: items.map(function (i) { return String(i.model || ''); }),
          summaryText: summaryText,
          count: items.reduce(function (s, i) { return s + (Number(i.quantity) || 0); }, 0),
          timeText: t ? (t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0')) : ''
        };
      });
      that._raw = res.list || [];   // 原始数据（含完整 items），放回购物车时从这里取
      that._all = list;
      that.applyFilter();
      that.setData({ loading: false });
    }).catch(function (e) {
      that.setData({ loading: false });
      wx.showToast({ title: String((e && e.message) || e || '读取失败'), icon: 'none' });
    });
  },

  // 报价单 → 订单：用默认收货地址（可在确认弹窗里看到）；没有地址也能提交，之后补
  async submitOrder(e) {
    const id = e.currentTarget.dataset.id;
    const q = this.data.list.find(x => x._id === id);
    if (!q || this.data.submittingId) return;
    const { confirm } = require('../../utils/modal');
    let shipTo = null;
    try {
      const r = await callFunction('addresses', { action: 'list' });
      const list = (r && r.list) || [];
      const a = list.find(x => x.isDefault) || list[0];
      if (a) shipTo = { name: a.name, phone: a.phone, address: a.address };
    } catch (err) { /* 地址读不到不阻塞，服务端兼容 shipTo 为空 */ }
    const cr = await confirm({
      title: '提交订单',
      content: '「' + q.note + '」\n合计 ¥' + q.total + '\n' +
        '收货地址：' + (shipTo
          ? (shipTo.name + (shipTo.phone ? ' ' + shipTo.phone : '') + '\n' + shipTo.address)
          : '未填 · 本单不带地址，发货前需再确认一次') +
        '\n\n地址不对请先到「我的公司 → 地址管理」联系公司管理员改默认地址，再回来提交。',
      confirmText: '提交'
    });
    if (!cr.ok) return;
    this.setData({ submittingId: id });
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
      // 提交失败弹窗必须可复制：错误原文自动进剪贴板，并给「复制」按钮（≤4 字）供手动复制给开发排查。
      const msg = String((err2 && err2.message) || err2 || '提交失败');
      wx.showModal({
        title: '提交失败',
        content: msg + '\n\n（点「复制」可把错误发给开发排查）',
        confirmText: '复制',
        cancelText: '关闭',
        success: function (r) { if (r.confirm) copySimple(msg, '错误已复制'); }
      });
    } finally {
      this.setData({ submittingId: '' });
    }
  },

  async remove(e) {
    const id = e.currentTarget.dataset.id;
    const q = this.data.list.find(x => x._id === id);
    if (!q) return;
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({ title: '删除报价单', content: '删除「' + q.note + '」？', confirmText: '删除' });
    if (!cr.ok) return;
    try {
      const res = await callFunction('quotation', { action: 'remove', id: id });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '删除失败');
      wx.showToast({ title: '已删除', icon: 'success' });
      this.refresh();
    } catch (err) {
      wx.showToast({ title: String((err && err.message) || err), icon: 'none' });
    }
  },

  // 点卡片 = 进报价单详情页（详情里再放 修改/退回购物车/提交订单 按钮）
  goDetail(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: '/pages/quote/preview?id=' + id });
  },

  goCart() { tabHost.goTab('cart'); }
}));
