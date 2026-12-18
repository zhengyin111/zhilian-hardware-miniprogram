// cloudfunctions/updatePrices/index.js
// 管理员批量维护商品价格：按「型号」匹配商品，只改传入的档位（空 = 保持原价不变）。
//
// 🚨 价格是本项目最敏感的数据（零售/成本/经销三档，成本价泄露=直接让利给同行）。
//    四道闸全部实现在 ./priceCore.js（**唯一真源**，网页后台 adminApi 也 require 同一份）：
//      ① 仅 role==='admin' 可调用（本文件负责）；网页端由 adminApi 的会话白名单负责；
//      ② 白名单字段，只有三档价能被写（不开放 stock / category 等任何其它字段）；
//      ③ 数值/区间校验，任一行任一档不合法 → 整行拒绝（绝不出现「零售改了成本没改」的半截写入）；
//      ④ 写完回读校验，库里的值 ≠ 提交值直接返 success:false。
//
// 匹配策略：型号精确匹配优先，匹配不到绝不猜（前端已做归一化匹配并上报库里型号）。
//
// 2026-10-19：本文件一度内联了全部逻辑。v1.3.52 起改为薄壳委托给 priceCore，
// 目的是让网页后台与小程序**共用同一份价格写入逻辑**，杜绝「两个实现漏掉一条安全规则」。
// 守门：Claw/check-price-core-sync.js（两份物理文件字节级比对）+ Claw/prices_cloud_harness.js。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const core = require('./priceCore.js');

// 公司管理员（v1.5.99）：本人是某公司创建者，或被创建者列入该公司 admins 名单。
// 只放通管理后台（订单/商品/客户/ERP 对接），不改定价档位；dbClean 等系统级功能不放通。
async function isCompanyAdminOpenid(openid) {
  if (!openid) return false;
  try {
    const a = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
    if ((a.data || []).length > 0) return true;
    const b = await db.collection('customers').where({ admins: openid }).limit(1).get();
    return (b.data || []).length > 0;
  } catch (e) { return false; }
}
exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const me = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
  if (!me || (me.role !== 'admin' && !(await isCompanyAdminOpenid(OPENID)))) return { success: false, errMsg: '无权限：仅管理员可批量改价' };

  return core.applyPricePatch(db, db.command, event.items, {
    by: OPENID,
    source: 'miniprogram'
  });
};
