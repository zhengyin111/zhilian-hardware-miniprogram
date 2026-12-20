// pages/cart/cart.js —— v1.5.136 单页面三栏后，本页面仅作为旧链接 / 外部分享直达的兜底壳：
// 写入目标栏位后立即切回唯一的 tab 宿主页（/pages/index/index），由宿主 onShow 内部切到对应视图。
// 真正的界面与逻辑在 components/tab-cart/（同页 dock 切换直接内部切栏，不再经过这里）。
const { themed } = require('../../utils/theme');
const tabHost = require('../../utils/tab-host');
Page(themed({
  onLoad() { tabHost.setPending('cart'); },
  onShow() { wx.switchTab({ url: tabHost.HOST_URL, fail() {} }); }
}));
