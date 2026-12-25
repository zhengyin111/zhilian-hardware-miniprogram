// utils/constants.js
// 价格体系常量（角色 / 价格档位标签）+ 类别名缓存。
// 🚨 这里不再有任何品牌 / 类别 / 示例商品数据：
//   · 品牌名单与展示信息（配色 / 简介 / LOGO）唯一来源 = 云端 config/brands（云函数 brandMeta）；
//   · 类别唯一来源 = 云端 config/categories（云函数 categoryMeta）；
//   · v1.5.164：删掉 BRAND_STYLE（锐捷 / 胜为的预设配色与简介）—— 代码里不再有品牌预设。
const ROLE = {
  VISITOR: 'visitor',
  WHOLESALER: 'wholesaler',
  DEALER: 'dealer',
  ADMIN: 'admin'
};

// 价格档位标签（对外展示三档：零售价 / 成本价 / 经销商价；经销商价仅本人在购物车/订单可见）
const PRICE_LABEL = {
  retail: '零售价',
  wholesale: '成本价',
  dealer: '经销商价'
};

// 类别 id → 名称 的本地缓存：页面加载类别时写入（writeCatNameMap），
// 供购物车 / 搜索这类没有页面上下文的地方查类别名用。
function writeCatNameMap(cats) {
  try {
    const map = {};
    (cats || []).forEach(function (c) {
      if (c && c.id && c.id !== '__uncat__' && c.name) map[c.id] = c.name;
    });
    wx.setStorageSync('catNameMap', map);
  } catch (e) { /* 存储不可用时静默：类别名显示降级为空，不阻断主流程 */ }
}

module.exports = { ROLE, PRICE_LABEL, writeCatNameMap };
