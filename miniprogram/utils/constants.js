// utils/constants.js
// 价格体系常量 + 分类 + 示例商品（云函数未部署时前端兜底展示用）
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

// 品牌名单**不在代码里**（v1.5.35 清理，2026-11-03）。
// 🚨 唯一来源 = 云端 config/brands（云函数 brandMeta 读写，管理员在「商品管理 → 品牌」增删改）。
//    这里曾经有一份 `BRANDS = ['锐捷','胜为']` + `BRAND_META`，前端每次把它并进云端列表，
//    后果是：管理员删掉「锐捷」→ 常量又把它加回来（表现为「删了又出现」）→
//    为了压制它，项目被迫发明了一份 deleted 排除名单，四处 filter(deleted) 都是在替
//    「代码里有一份删不掉的数据」擦屁股。现在名单只认云端配置 + 商品实际用到的品牌，
//    代码再也无法把品牌加回来，那个闭环从根上断了。
//
// BRAND_STYLE 是**纯展示兜底**（配色 + 一句话简介），严格遵守两条：
//   ① 只对「已经出现在列表里的品牌」生效 —— 它没有任何名单能力，删掉的品牌不会被它带回来；
//   ② 云端 config/brands 填了 color/intro 就以云端为准，这里只在缺省时补一个不难看的默认。
// 等管理员把品牌配色都配好了，这张表可以直接删掉（届时不影响任何功能）。
const BRAND_STYLE = {
  '锐捷': { color: '#1D4ED8', intro: '网络设备 · 网关/交换机/无线/防火墙' },
  '胜为': { color: '#E8890C', intro: '综合布线 · 跳线/工具/水晶头/线材' }
};

// 左侧大类（产品类别）
// 🚨 v1.1.6：原 21 个内置类别（锐捷 13 / 胜为 8）已按用户要求**彻底移除**——
//    管理员早已在类别管理里全部删除，商品改挂云端自定义类别（管理页「＋新增」创建）。
//    用户原话：「把之前删掉的 21 个内置类别和商品彻底删除，不再找回」。
//    从此类别体系完全由云端 categoryMeta 驱动，代码里不再预置任何类别：
//    · 旧 built-in id（cat_ruijie_* / cat_shengwei_*）在任何合并逻辑里都不会再出现；
//    · 挂在这些 id 上的商品由管理页「彻底清除已删类别」入口连商品一起删除；
//    · 误删后的找回方式 = 「＋新增」重建（v1.1.4 起即无任何恢复入口）。
const CATEGORIES = [];

// 类别 id → 名称 的本地缓存：页面加载类别时写入（writeCatNameMap），
// 供购物车 / 搜索这类没有页面上下文的地方查类别名用。
// 内置常量清空后类别名不能再从 CATEGORIES 查，统一走这个缓存 + 商品自带 categoryName。
function writeCatNameMap(cats) {
  try {
    const map = {};
    (cats || []).forEach(function (c) {
      if (c && c.id && c.id !== '__uncat__' && c.name) map[c.id] = c.name;
    });
    wx.setStorageSync('catNameMap', map);
  } catch (e) { /* 存储不可用时静默：类别名显示降级为空，不阻断主流程 */ }
}

// 内置示例已废弃：首页/详情页不再兜底展示 17 款示例，真实商品以云函数 getProducts 下发为准（库空时前台显示空状态）。
const MOCK_PRODUCTS = [];

module.exports = { ROLE, PRICE_LABEL, BRAND_STYLE, CATEGORIES, MOCK_PRODUCTS, writeCatNameMap };
