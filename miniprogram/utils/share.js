// utils/share.js
// 「分享卡」的单一口径：一律中性封面 + 中性标题，**绝不允许带出页面上的价格 / 客户 / 订单信息**。
//
// 为什么必须有这个模块：
//   微信分享卡片的默认配图是**当前页面截图**。这个小程序几乎每个页面都有价目
//   （零售 / 成本 / 经销商三档），商品页、购物车、订单页、报价单一截图发出去，
//   收到的人在聊天窗口里（根本不用点进来）就能看到发送者的价格体系、客户名、地址。
//   而且每写一个页面就容易漏一个，所以统一从这里取，不各写各的。
//
// 用法（页面里两行）：
//   const { shareCard, timelineCard } = require('<相对路径>/utils/share');
//   onShareAppMessage() { return shareCard({ title: '…', path: '/pages/index/index' }); },
//   onShareTimeline()   { return timelineCard({ title: '…' }); }
//
// ⚠️ 规则：
//   1. imageUrl 必须是代码包内的固定封面图（images/share-cover.png，5:4，不含任何价格）。
//   2. title 只写品牌 + 页面名，**不要拼客户名 / 型号 / 金额**。
//   3. 管理页（admin/*）一律把 path 指回首页：把管理页链接发给外人本身就不合适，
//      而且卡片截图会带上客户名单与价目。
const COVER = '/images/share-cover.png';
const BRAND = '数通&布线订单报价';

function shareCard(opts) {
  const o = opts || {};
  return {
    title: o.title || BRAND,
    path: o.path || '/pages/index/index',
    imageUrl: COVER
  };
}

// 朋友圈：用的是 query（不带前导 /），同样固定封面
function timelineCard(opts) {
  const o = opts || {};
  const q = o.query || '';
  const card = { title: o.title || BRAND, imageUrl: COVER };
  if (q) card.query = q;
  return card;
}

module.exports = { shareCard, timelineCard, SHARE_COVER: COVER, SHARE_BRAND: BRAND };
