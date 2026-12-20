const { themed } = require('../../utils/theme');
// pages/order/success.js
const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 下单', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 下单' });
  },

  data: { orderId: '', orderNo: '' },
  onLoad(options) {
    this.setData({ orderId: options.orderId || '', orderNo: options.orderNo || options.orderId || '' });
  },
  goOrders() { wx.redirectTo({ url: '/pages/order/list' }); },
  goHome() { wx.switchTab({ url: '/pages/index/index' }); }
}));
