// cloudfunctions/dbClean/index.js —— 数据库清理（仅管理员页面调用）。四个动作：
//
//  · action='diagnose'   只读统计「类别错乱」的脏数据（不写库）。
//  · action='clean'      清理类别错乱的脏数据：按 _id 精确删除 categoryId 不在规范集合里的文档，
//                        正常类别的商品完全不动。（背景：早期失败导入把 4 个锐捷新类的
//                        categoryId 存成了原始类别名字符串，导致这些商品任何类别筛选都选不到。）
//  · action='purgeSeed'  清理「演示 / 测试种子商品」：早期 initData / seedData 两套种子共 80 个
//                        型号（如 RG-EG2100S、SW-CABLE-01）。这些是写死在云函数里的演示货，
//                        曾被 initData 在「products 为空」时反复插回，表现为「删了又出现」。
//                        🚨 源头已切断（initData 不再写任何种子），本动作负责把存量清干净。
//                        安全性：按 id/model **精确**匹配，绝不模糊；已与实采 532 款真实目录
//                        逐型号比对，0 重名（RG-NBS3100-24GT4SFP 在真实目录里只有 ...V2 变体，
//                        不匹配），因此不会误删真实商品。传 dryRun=true 可只预览不删除。
//  · action='purgeRemovedCats'（v1.1.6）彻底清除「已删除类别」及其商品：21 个内置类别已从
//                        代码常量移除（用户：彻底删除、不再找回），本动作删除挂在已删类别下
//                        的商品并清空 deleted 排除列表。传 dryRun=true 可只预览不删除。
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

// ── 种子商品型号清单（initData 17 款 + seedData 30 款，去重）──
// 来源：cloudfunctions/initData/index.js 与 cloudfunctions/seedData/index.js（二者均已移除种子写入）。
const SEED_ID_SET = new Set([
  // 锐捷 · 网关 / 交换机 / 无线 / 路由 / 防火墙 / 行为管理
  'RG-EG2100S', 'RG-EG3220', 'RG-EG105G',
  'RG-NBS3100-24GT4SFP', 'RG-S2928G-24P', 'RG-S5750-24GT4XS',
  'RG-EAP212G', 'RG-AP820-A', 'RG-MA2820',
  'RG-WALL1600', 'RG-FW500', 'RG-ACG1000',
  // 胜为 · 跳线 / 工具 / 网络 / HDMI / 转接
  'SW-SC-SC-3M', 'SW-LC-LC-5M', 'SW-FC-SC-10M',
  'SW-CUTTER', 'SW-REDPEN', 'SW-FUSION',
  'SW-C5-1M', 'SW-C6-3M', 'SW-C6-5M',
  'SW-CRIMPER', 'SW-TESTER', 'SW-RACK',
  'SW-HDMI20-2M', 'SW-HDMI21-5M', 'SW-HDMI-FIBER-15M',
  'SW-TC-HDMI', 'SW-DP-HDMI', 'SW-VGA-HDMI'
]);

// seedData 程序化生成的测试型号（每类 10 个）：RG-NIC-01 … SW-CABLE-10。
// 真实锐捷目录里不存在这种「前缀+两位序号」的型号，故用正则兜住即可。
const SEED_ID_RE = /^(RG-NIC|RG-SFP|RG-CAB|SW-RJ45|SW-CABLE)-\d{2}$/;
// 云端 _id 只接受 24 位 hex：前端传来的候选 id 必须先过这一关再进 _.in，
// 否则脏值会让整条 where 直接报错（记忆铁律：_.in 先滤非 24 位 hex）。
const RE_24 = /^[a-f0-9]{24}$/i;

function isSeedProduct(d) {
  const id = String((d && d.id) == null ? '' : d.id).trim();
  const model = String((d && d.model) == null ? '' : d.model).trim();
  if (SEED_ID_SET.has(id) || SEED_ID_SET.has(model)) return true;
  return SEED_ID_RE.test(id) || SEED_ID_RE.test(model);
}

// 🚨 v1.4.4：原 fetchAll 全表扫描已删除——diagnose/clean 改走定向查询（见下方默认分支），
//    purgeRemovedCats 早就是按 categoryId 定向查。全表扫在 3 秒预算内必超，不再是合法路径。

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

  // ── 动作四：彻底清除「已删除类别」及其商品（v1.1.6） ───────────
  // 背景：21 个内置类别已从代码常量移除（用户：「彻底删除，不再找回」）。本动作把云端
  // config/categories.deleted 里仍挂着的 id 连商品一起清掉：
  //   ① 删除 categoryId ∈ deleted 的商品（用户明确要求「和商品彻底删除」）；
  //   ② 清空 deleted 排除列表（items 不动，正常类别不受影响）；
  //   ③ 回读校验：确认 deleted 已空（save 返回成功 ≠ 落库的铁律）。
  // 安全性：dryRun=true 只预览不删除；删除范围严格限定在 deleted 列表内的 id。
  //
  // 🚨 v1.3.56：原来这里先 fetchAll(products) 拉全量 1894 款再本地过滤 ——
  //    19 次串行分页，在 3 秒预算里必超，用户点「彻底清除已删类别」直接报运行异常。
  //    改成按 categoryId 定向查（fetchByCats）：命中数就是待删数，毫秒级返回。
  if (action === 'purgeRemovedCats') {
    let doc = null;
    try { doc = (await db.collection('config').doc('categories').get()).data || null; } catch (e) { /* 文档不存在 = 没有已删类别 */ }
    const deleted = ((doc && doc.deleted) || []).filter(Boolean);
    let hits = [];
    try { hits = await fetchByCats(deleted); }
    catch (e) { return { success: false, errMsg: '查询已删类别下的商品失败：' + ((e && e.message) || e) }; }
    const byCat = {};
    hits.forEach(function (d) { byCat[d.categoryId] = (byCat[d.categoryId] || 0) + 1; });
    if (event && event.dryRun) {
      return {
        success: true, dryRun: true,
        deletedIds: deleted, deletedCount: deleted.length,
        productCount: hits.length, byCat: byCat
      };
    }
    const out = await removeByIds(col, hits.map(function (d) { return d._id; }));
    // 清空 deleted（items 不动）。update 是合并更新；文档不存在时静默 0 行，由回读校验抓住。
    if (doc) {
      try {
        await db.collection('config').doc('categories').update({ data: { deleted: [], updatedAt: Date.now() } });
      } catch (e) { /* 落入下面的回读校验，不假报成功 */ }
    }
    // 回读校验（铁律：返回成功 ≠ 落库）
    let afterDeleted = [];
    try {
      const after = (await db.collection('config').doc('categories').get()).data || null;
      afterDeleted = ((after && after.deleted) || []).filter(Boolean);
    } catch (e) { /* 文档不存在 = 已是空 */ }
    const remain = (await col.count()).total;
    return {
      success: out.errors.length === 0 && afterDeleted.length === 0,
      deletedCount: deleted.length,
      productCount: hits.length,
      removed: out.removed,
      remaining: remain,
      deletedAfter: afterDeleted.length,
      byCat: byCat,
      errors: out.errors.slice(0, 5)
    };
  }

  // ── 动作三：清理测试 / 演示种子商品 ───────────────────────────────
  // 🚨 3 秒预算：全表扫 19 次分页必超。改成「写死清单定向查」——
  //    SEED_ID_SET 里 27 个精确型号直接 where({model|id: _.in(...)});
  //    正则兜底那批（RG-NIC-01…、SW-CABLE-10…）让前端把候选 id 传上来（event.candidates），
  //    云端再用 isSeedProduct 复核一遍才删 —— 云端不自己扫全表找候选，
  //    但**绝不盲信前端**：候选必须同时命中 SEED_ID_SET 或 SEED_ID_RE 才算种子。
  if (action === 'purgeSeed') {
    const col2 = db.collection('products');
    const hitMap = {};
    const seeds = Array.from(SEED_ID_SET);
    for (let i = 0; i < seeds.length; i += 20) {
      const part = seeds.slice(i, i + 20);
      const rs = await Promise.all([
        col2.where({ model: _.in(part) }).limit(100).get().catch(function () { return { data: [] }; }),
        col2.where({ id: _.in(part) }).limit(100).get().catch(function () { return { data: [] }; })
      ]);
      rs.forEach(function (r) { (r && r.data || []).forEach(function (d) { if (d && d._id) hitMap[d._id] = d; }); });
    }
    // 前端送来的正则候选：逐条按 _id 精确取回，再本地复核
    const cands = (Array.isArray(event && event.candidates) ? event.candidates : [])
      .map(function (x) { return String((x == null ? '' : x)).trim(); })
      .filter(function (x) { return RE_24.test(x); }).slice(0, 100);
    for (let i = 0; i < cands.length; i += 20) {
      const part = cands.slice(i, i + 20);
      let r = { data: [] };
      try { r = await col2.where({ _id: _.in(part) }).limit(100).get(); } catch (e) { /* 查不到就当没有 */ }
      (r && r.data || []).forEach(function (d) {
        if (d && d._id && isSeedProduct(d)) hitMap[d._id] = d;
      });
    }
    const hits = Object.keys(hitMap).map(function (k) { return hitMap[k]; });
    const matched = hits.map(function (d) { return String(d.model || d.id || d._id); });
    if (event && event.dryRun) {
      return { success: true, dryRun: true, seedCount: hits.length, matched: matched };
    }
    const out = await removeByIds(col2, hits.map(function (d) { return d._id; }));
    const remain = (await col2.count()).total;
    return {
      success: out.errors.length === 0,
      seedCount: hits.length,
      removed: out.removed,
      remaining: remain,
      matched: matched,
      errors: out.errors.slice(0, 5)
    };
  }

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
