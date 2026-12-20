const { themed } = require('../../utils/theme');
// pages/notify/wechat.js
const { shareCard, timelineCard } = require('../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 通知', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 通知' });
  },

  data: { orderId: '' },
  onLoad(options) {
    this.setData({ orderId: options.orderId || 'QT' + Date.now() });
  }
}));
