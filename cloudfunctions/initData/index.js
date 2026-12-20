// cloudfunctions/initData/index.js
// 环境初始化（由 app.js 的 bootstrap → initDataOnce 自动调用，24h 节流一次）：
//   1) 显式建集合 —— 微信云开发的 add/set 不会自动建集合，集合不存在时写入直接报
//      -502005 database collection not exists；
//   2) 建完立刻 count() 探活，把「以为建好了其实没有」（如环境权限不足）的真实原因暴露出来；
//   3) 管理员白名单初始化已删除（v1.5.105）：adminWhitelist 机制退役，管理员只认 users.role。
//
// 🚨 2026-10-12 起，本函数**不再写入任何种子商品 / 类别**。
//    此前这里内置了 17 款演示商品 + 17 个类别，且只在「products 集合为空」时才写 ——
//    于是管理员在商品管理页把演示货删光后，库一空、下次启动（换设备 / 清缓存 / 24h 节流到期）
//    它们就被原样插回来，表现为「这 17 款产品怎么删都删不掉、删完又出现」。
//    真实商品一律来自「商品管理 → 上传商品」导入（产品上传模版.xlsx）。
//    现在本函数是纯「建表 + 配置」，幂等、可反复执行，绝不会再往库里塞商品。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 需要预先存在的集合。历史原因保留 categories（旧版 seed 写类别用，现无任何读写路径），
// 建空集合无副作用，留着可避免老代码路径报 -502005。
const COLLECTIONS = ['products', 'categories', 'users', 'orders', 'quotes', 'config', 'priceAuth', 'erpCustomers', 'erpGoods'];


exports.main = async () => {
  const report = { created: [], existed: [], failed: [], seeded: false };

  // ── 1. 显式建集合（已存在时会抛「已存在」，属正常，忽略）────────────────
  for (const name of COLLECTIONS) {
    try {
      await db.createCollection(name);
      report.created.push(name);
    } catch (e) {
      const m = String((e && (e.errMsg || e.message)) || '');
      if (/already exist|已存在/i.test(m)) report.existed.push(name);
      else report.failed.push(name + ' :: ' + m);
    }
  }

  // ── 2. 探活：创建后立刻 count() 验证，避免「以为建好了其实没有」─────────
  const missing = [];
  for (const name of COLLECTIONS) {
    try {
      await db.collection(name).count();
    } catch (e) {
      missing.push(name);
    }
  }
  if (missing.length) {
    return {
      success: false,
      msg:
        '集合未能自动创建（' + missing.join('、') + '）。请到云开发控制台 → 数据库 → 新建集合，把这几个建好后重试。',
      missing: missing,
      report: report
    };
  }

  // ── 3.（v1.5.105 已删：adminWhitelist 初始化随机制一起退役）─────────

  // ── 4. 明确不再写种子数据 ────────────────────────────────────────────
  return {
    success: true,
    msg: '环境检查完成：集合已就绪（不再写入任何种子商品 / 类别）',
    seeded: false,
    report: report
  };
};
