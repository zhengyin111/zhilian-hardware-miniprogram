// cloudfunctions/updatePrices/index.js
// 管理员批量维护商品价格：按「型号」匹配商品，只改传入的档位（空 = 保持原价不变）。
//
// 🚨 价格是本项目最敏感的数据（零售/成本/经销三档，成本价泄露=直接让利给同行）。
//    四道闸全部实现在 ./priceCore.js（**唯一真源**，updatePrices 唯一入口）：
//      ① 仅 role==='admin' 可调用（本文件负责）；
//      ② 白名单字段，只有三档价能被写（不开放 stock / category 等任何其它字段）；
//      ③ 数值/区间校验，任一行任一档不合法 → 整行拒绝（绝不出现「零售改了成本没改」的半截写入）；
//      ④ 写完回读校验，库里的值 ≠ 提交值直接返 success:false。
//
// 匹配策略：型号精确匹配优先，匹配不到绝不猜（前端已做归一化匹配并上报库里型号）。
//
// 2026-10-19：本文件一度内联了全部逻辑。v1.3.52 起改为薄壳委托给 priceCore，
// 目的是把价格写入逻辑收敛为一份，杜绝「多个实现漏掉一条安全规则」。
// 守门：Claw/prices_cloud_harness.js。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const core = require('./priceCore.js');


// v1.8.64：双主键并集取用户档案（_openid ∪ openid）——老档案可能只有业务字段 openid
async function findUserDocs(openid) {
  if (!openid) return [];
  try {
    const [r1, r2] = await Promise.all([
      db.collection('users').where({ _openid: openid }).get(),
      db.collection('users').where({ openid: openid }).get()
    ]);
    const seen = {}; const out = [];
    (r1.data || []).concat(r2.data || []).forEach(function (d) {
      if (!d) return;
      const k = d._id || ((d._openid || d.openid || '') + '|' + (d.role || ''));
      if (k && seen[k]) return;
      if (k) seen[k] = 1;
      out.push(d);
    });
    return out;
  } catch (e) { return []; }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const docs = await findUserDocs(OPENID);
  if (!docs.some(function (u) { return u && u.role === 'admin'; })) return { success: false, errMsg: '无权限：仅管理员可批量改价' };

  return core.applyPricePatch(db, db.command, event.items, {
    by: OPENID,
    source: 'miniprogram'
  });
};
