// cloudfunctions/initData/index.js
// 环境初始化（由 app.js 的 bootstrap → initDataOnce 自动调用，24h 节流一次）：
//   1) 显式建集合 —— 微信云开发的 add/set 不会自动建集合，集合不存在时写入直接报
//      -502005 database collection not exists；
//   2) 建完立刻 count() 探活，把「以为建好了其实没有」（如环境权限不足）的真实原因暴露出来；
//   3) 确保 config.adminWhitelist 存在（管理员 openid 白名单，增删即时生效）。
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

const WHITELIST_DESC = '管理员微信号 openid 白名单：把用户 openid 加入 openids 数组，其首次登录自动成为管理员，增删即时生效。';

// 确保 config.adminWhitelist 存在，**但绝不覆盖已有内容**（openids / claimCode 都是线上配置）
async function ensureWhitelistDoc() {
  const ref = db.collection('config').doc('adminWhitelist');
  let doc = null;
  try {
    const r = await ref.get();
    const d = r && r.data;
    doc = Array.isArray(d) ? d[0] : d;
  } catch (e) {
    doc = null;   // 文档不存在 / 集合异常 → 走创建分支
  }
  if (doc) {
    const patch = {};
    if (!Array.isArray(doc.openids)) patch.openids = [];
    if (!doc.desc) patch.desc = WHITELIST_DESC;
    if (!Object.keys(patch).length) return 'kept';
    try {
      await ref.update({ data: patch });
      return 'patched';
    } catch (e) {
      return 'patch_failed';
    }
  }
  try {
    await ref.set({ data: { openids: [], desc: WHITELIST_DESC } });
    return 'created';
  } catch (e) {
    return 'create_failed';
  }
}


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

  // ── 3. 环境级配置：管理员 openid 白名单（幂等，**只补不覆盖**）─────────
  // 🚨 2026-11-03 修：以前这里无条件 set({data:{openids:[], desc}})，等于每次跑
  //    （app 启动后 24h 节流到期就会跑一次）把管理员白名单**清空**、连自定义 claimCode
  //    一起抹掉 —— 管理员某天突然掉成访客，这就是主要推手。现在改成：文档已存在就只补缺失字段。
  const whiteReport = await ensureWhitelistDoc();
  report.whitelist = whiteReport;

  // ── 4. 明确不再写种子数据 ────────────────────────────────────────────
  return {
    success: true,
    msg: '环境检查完成：集合与 adminWhitelist 已就绪（不再写入任何种子商品 / 类别）',
    seeded: false,
    report: report
  };
};
