// cloudfunctions/dbClean/index.js —— 数据库清理（仅管理员页面调用）。两个动作：
//
//  · action='diagnose'   只读统计「类别错乱」的脏数据（不写库）。
//  · action='clean'      清理类别错乱的脏数据：按 _id 精确删除 categoryId 不在规范集合里的文档，
//                        正常类别的商品完全不动。（背景：早期失败导入把 4 个锐捷新类的
//                        categoryId 存成了原始类别名字符串，导致这些商品任何类别筛选都选不到。）
//  历史清理动作已于 v1.5.161 移除：种子源早已切断、存量也已清完。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
// 管理员判定：唯一口径见同目录 _guard.js（白名单 ∪ users 双主键取最高）
const isAdminOpenid = require('./_guard')(db);

// 🚨 v1.1.6：原写死的 21 个内置类别白名单（VALID_CAT_IDS）已随 constants.js 清空而移除。
//    用户要求「把之前删掉的 21 个内置类别和商品彻底删除，不再找回」——内置类别从代码里
//    消失后，任何写死的 id 字典都是复活入口，一律不保留。有效类别以云端为准（见下）。

// 未分类桶 id：非规范 categoryId 的商品在前端都归到这个桶，它是合法归属、不是脏数据。
const UNCAT_ID = '__uncat__';

// ── 有效类别 id 集合（脏数据判定用）─────────────────────────────
// 🚨 判定口径 = 云端 categoryMeta.items ∪ 未分类桶，**绝不看 deleted**。
//    内置常量清空后云端是类别体系的唯一来源：管理员新增的自定义类别在 items 里 → 合法；
//    挂在「已删除但规范」类别上的商品只是暂时隐藏，绝不是脏数据；
//    真正脏的只有早期失败导入留下的「类别名原文当 id」（如 "交换机"）。
async function loadValidCatIds() {
  const ids = new Set([UNCAT_ID]);
  try {
    const r = await db.collection('config').doc('categories').get();
    const items = (r.data && r.data.items) || [];
    items.forEach(function (m) { if (m && m.id) ids.add(m.id); });
  } catch (e) { /* 云端类别配置读不到时至少桶仍有效 */ }
  return ids;
}

// 🚨 v1.4.4：原 fetchAll 全表扫描已删除——diagnose/clean 改走定向查询（见下方默认分支）；
//    全表扫在 3 秒预算内必超，不再是合法路径。

// 只拉「挂在指定类别下」的商品，不扫全表。
// deleted 里通常只有几条到几十条，命中数个位数 —— 这是 3 秒预算内唯一可行的查法。
// 🚨 categoryId 走 _.in，且 deleted 必须先剔空串：空值进 _.in 会让云端直接报错。
async function fetchByCats(catIds) {
  const ids = (catIds || []).filter(function (x) { return typeof x === 'string' && x.trim(); });
  if (!ids.length) return [];
  const col = db.collection('products');
  const hits = [];
  for (let i = 0; i < ids.length; i += 20) {
    const r = await col.where({ categoryId: _.in(ids.slice(i, i + 20)) }).limit(100).get();
    const data = (r && r.data) || [];
    for (const d of data) hits.push(d);
  }
  return hits;
}

// 按 _id 逐条精确删除（安全、幂等，不会误伤）
async function removeByIds(col, ids) {
  let removed = 0;
  const errors = [];
  for (const id of ids) {
    try {
      const r = await col.doc(id).remove();
      removed += ((r && r.stats && r.stats.removed) || 0);
    } catch (e) {
      errors.push(String((e && (e.errMsg || e.message)) || e));
    }
  }
  return { removed: removed, errors: errors };
}

exports.main = async (event) => {
  // 🚨 2026-11-03 安全修复（审计第 1 条）：本函数原来**完全不校验调用者**。
  //    它会「按类别批量删除商品」—— 任何登录用户直接 callFunction 就能把商品库清空，
  //    而且 dryRun 之外的每个动作都是真删。现在入口先判管理员，判不过绝不进任何分支。
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  if (!(await isAdminOpenid(OPENID))) return { success: false, errMsg: '无权限（仅管理员）' };

  const action = (event && event.action) || 'clean';
  const col = db.collection('products');

  // ── 动作一 / 二：类别错乱脏数据 ─────────────────────────────────
  // 🚨 3 秒预算根治（v1.4.4）：原 fetchAll 全表扫 ~20 页串行必超，管理员点「诊断/清理」直接报运行异常。
  //    脏数据 = categoryId 不在有效集合内 + 空串 + 字段缺失，三类命中都是少数早期脏数据，
  //    用定向查询毫秒级返回；全量只做一次 count() 拿总数字段（diagnose 要显示 total）。
  const validCatIds = await loadValidCatIds();
  const validArr = Array.from(validCatIds);
  const dirtyHits = [];
  // 脏数据预期很少，60 页（6000）兜底足矣；真要更多说明异常，绝不无限扫。
  const gather = async (q) => {
    let skip = 0;
    for (let guard = 0; guard < 60; guard++) {
      const r = await q.skip(skip).limit(100).get().catch(function () { return { data: [] }; });
      const data = (r && r.data) || [];
      for (let k = 0; k < data.length; k++) dirtyHits.push(data[k]);
      if (data.length < 100) break;
      skip += 100;
    }
  };
  await gather(col.where({ categoryId: _.nin(validArr) }));
  await gather(col.where({ categoryId: '' }));              // 空串（早期脏数据常见）
  await gather(col.where({ categoryId: _.exists(false) })); // 字段缺失（同样判脏）
  const dirtyCats = {};
  for (let i = 0; i < dirtyHits.length; i++) {
    const cid = dirtyHits[i].categoryId || '(空)';
    dirtyCats[cid] = (dirtyCats[cid] || 0) + 1;
  }
  const dirtyIds = dirtyHits.map(function (d) { return d._id; });
  const total = (await col.count().catch(function () { return { total: 0 }; })).total || 0;

  if (action === 'diagnose') {
    return { success: true, total: total, dirtyCount: dirtyIds.length, dirtyCats: dirtyCats };
  }

  // clean：按 _id 逐条精确删除（安全、幂等，不会误伤正常商品）
  const out = await removeByIds(col, dirtyIds);
  const remain = (await col.count().catch(function () { return { total: 0 }; })).total || 0;
  return {
    success: out.errors.length === 0,
    dirtyCount: dirtyIds.length,
    removed: out.removed,
    remaining: remain,
    dirtyCats: dirtyCats,
    errors: out.errors.slice(0, 5)
  };
};
