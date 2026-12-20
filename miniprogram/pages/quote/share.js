const { themed } = require('../../utils/theme');
// pages/quote/share.js
// 报价单转发：落地页是预览页（preview?id=）。被分享人打开时云端只下发
// 对外摘要（仅零售价口径），看不到成本价/经销商价。
// ⚠️ 本页是唯一的中性转发入口（preview 页的「分享」按钮指到这里）：
//    页面本身不含任何价格，分享卡片又显式指定了固定封面图，
//    这样低权限的人在微信聊天窗口里（不点进去）也看不到发送者的价档。
Page(themed({
  data: { quoteId: '' },
  onLoad(options) {
    this.setData({ quoteId: options.id || options.quoteId || '' });
  },
  onShareAppMessage() {
    return {
      title: '数通&布线订单报价 · 产品报价单',
      path: '/pages/quote/preview?id=' + this.data.quoteId,
      imageUrl: '/images/share-cover.png'
    };
  }
}));
