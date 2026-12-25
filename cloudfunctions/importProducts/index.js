// cloudfunctions/importProducts/index.js
// 管理员批量导入产品（覆盖 / 增加两种模式）。
// 关键修复（v1.0.121 → v1.4.4）：
//  - v1.4.4：fetchModelIndex 改为「只查本批导入型号」的定向 _.in 查询（分批并发），
//    不再全表扫 ~2000 款（20 页串行必超 3 秒客户端硬上限）。导入上千款也稳在预算内。
//  - 批量落库：新增走 db.add 按 ≤30 并发批量插入；更新按 ≤20 并发批量 update。
//  - ⚠️ 线上云函数 timeout 由平台强制为 3s（config.json 的 60 不生效，CLI 部署忽略），
//    故所有路径必须按 3 秒预算设计，不能靠加 timeout 兜底。
//  - 去重键用 model（锐捷型号全局唯一，仅 1 个历史重复款无影响）：
//    这样「旧导入把类别名当 id 存成的脏数据」在 overwrite 模式下会被同 model 命中并校正，
//    无需先清空再导。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 有效类别 id（警告用，不拦截导入）：云端 categoryMeta.items ∪ 未分类桶。
// 🚨 v1.1.6 起前端不再内置类别常量（21 个内置类别已彻底移除，用户要求），类别体系完全
//    云端化。以前这里写死 21 个 id 的字典会把管理员新增的类别全判成「未知类别」刷警告，
//    现在以云端 config/categories.items 为准（读不到时只警告、不阻断）。
const UNCAT_ID = '__uncat__';
async function loadValidCatIds() {
  const ids = new Set([UNCAT_ID]);
  try {
    const r = await db.collection('config').doc('categories').get();
    const items = (r.data && r.data.items) || [];
    items.forEach(function (m) { if (m && m.id) ids.add(m.id); });
  } catch (e) { /* 云端类别配置读不到：退化为只认桶，警告偏多但不阻断导入 */ }
  return ids;
}

function toNum(v) {
  const n = Number(v);
  return isFinite(n) ? n : 0;
}

// 价格档专用：空 → null（= 这次不写这一档，覆盖模式下保持库里的原值）
// 🚨 2026-11-03（审计 P0-8）：原来 toNum 把空单元格当 0，覆盖模式按型号整条 update，
//    于是「只改零售价」的一次导入会把全库成本价、经销商价刷成 0 —— 不可逆，
//    再叠加下单取价就是 0 元订单。空单元格的口径必须与「价格管理」页一致：**不改**。
function numOrNull(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function buildDoc(p) {
  const doc = {
    id: String(p.model || ''),
    model: String(p.model || ''),
    categoryId: p.categoryId || '',
    categoryName: p.categoryName || '',
    brand: p.brand || '',
    summary: p.summary || '',
    images: Array.isArray(p.images) ? p.images : (p.images ? [p.images] : []),
    // 导入时缩略图留空：批量同步生成必撞 3s 超时，改由 genThumbs 云函数接力回填。
    thumb: '',
    params: Array.isArray(p.params) ? p.params : [],
    unit: p.unit || '',
    stock: toNum(p.stock),
    updatedAt: db.serverDate(),
    deletedAt: _.remove()   // 重新导入即「复活」：清掉软删除标记
  };
  // 三档价：只有表里真的填了才写进 doc（缺键 = update 不动原值）
  const rp = numOrNull(p.retailPrice);
  const wp = numOrNull(p.wholesalePrice);
  const dp = numOrNull(p.dealerPrice);
  if (rp !== null) doc.retailPrice = rp;
  if (wp !== null) doc.wholesalePrice = wp;
  if (dp !== null) doc.dealerPrice = dp;
  return doc;
}

// 🚨 定向建 model→_id 索引（v1.4.4）：只查本次导入里出现的型号，绝不扫全表。
//    全表扫 ~2000 款 = 20 次串行分页，在 3 秒预算内必超（config.json 的 60 不生效，线上仍 3 秒）。
//    改 where({model:_.in(导入型号)}) 分批 20 个、批内并发（命中少、内存小，毫秒级），
//    导入上千款也稳在预算内；model 唯一，重复款取最后一个即可。
async function fetchModelIndex(col, models) {
  const out = {};
  const seen = new Set();
  const clean = [];
  (models || []).forEach(function (m) {
    const s = String(m == null ? '' : m).trim();
    if (s && !seen.has(s)) { seen.add(s); clean.push(s); }
  });
  if (!clean.length) return out;
  const BATCH = 20;
  const CONC = 5;                 // 每轮并发批数
  for (let i = 0; i < clean.length; i += BATCH * CONC) {
    const tasks = [];
    for (let j = 0; j < CONC; j++) {
      const part = clean.slice(i + j * BATCH, i + j * BATCH + BATCH);
      if (part.length) tasks.push(col.where({ model: _.in(part) }).limit(BATCH).get());
    }
    const parts = await Promise.all(tasks.map(function (t) {
      return t.catch(function () { return { data: [] }; });
    }));
    parts.forEach(function (r) {
      (r && r.data || []).forEach(function (d) { if (d && d.model) out[d.model] = d._id; });
    });
  }
  return out;
}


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
  if (!docs.some(function (u) { return u && u.role === 'admin'; })) return { success: false, errMsg: '无权限' };

  const { mode, products: rawProducts } = event;
  if (!Array.isArray(rawProducts) || rawProducts.length === 0) return { success: false, errMsg: '无数据' };
  if (mode !== 'overwrite' && mode !== 'add') return { success: false, errMsg: 'mode 非法' };

  // 防御：同一型号在导入数据里重复出现时只保留最后一次，避免 toAdd 出现重复 model
  // （products 集合无唯一索引，重复会生成脏重复文档，破坏后续按 model 去重）。
  const seenModel = {};
  const products = [];
  for (let i = rawProducts.length - 1; i >= 0; i--) {
    const m = String(rawProducts[i].model || '');
    if (!m) { products.unshift(rawProducts[i]); continue; }
    if (seenModel[m]) continue;
    seenModel[m] = 1;
    products.unshift(rawProducts[i]);
  }

  const col = db.collection('products');
  const byModel = await fetchModelIndex(col, products.map(function (p) { return p.model; }));
  const validCatIds = await loadValidCatIds();

  let added = 0, updated = 0, skipped = 0;
  const warnings = [];
  const toAdd = [];
  const toUpdate = [];

  for (const p of products) {
    // 🚨 云端兜底（v1.5.51）：categoryId 为空但类别名有值 → 归「未分类」桶，绝不整行跳过。
    //    以前兜底只做在前端（v1.5.46），管理员手机上的体验版旧于该版时，类别没建就把
    //    categoryId 存成空串发上来，云端对空 categoryId 是**整行跳过**——完成页却仍弹
    //    「导入完成」（假成功，实测连丢两批：力锐斯 13 行、智慧光迅 6 行）。
    //    云端是唯一权威：无论哪个版本的客户端，只要带了类别名就不许丢行。
    //    连类别名都没有的行才真跳过（无法归类的垃圾行）。
    if (!p.categoryId && p.categoryName) {
      p.categoryId = UNCAT_ID;
      if (warnings.length < 200) {
        warnings.push('类别「' + p.categoryName + '」不在当前类别列表，已归入未分类：' + (p.model || '?'));
      }
    }
    if (!p.model || !p.categoryId) {
      warnings.push('跳过：缺型号或类别（' + (p.brand || '') + ' / ' + (p.model || '?') + '）');
      continue;
    }
    if (!validCatIds.has(p.categoryId)) {
      warnings.push('未知类别（' + p.categoryId + '），请先在商品管理里新增该类别：' + p.model);
    }
    // 新增商品没有零售价 → 没有任何可用价目，下单会被 createOrder 直接拦。
    // 覆盖模式不提示：老商品价在库里，空单元格表示「保持原值」，不是缺价。
    if (!byModel[String(p.model || '')] && numOrNull(p.retailPrice) === null && warnings.length < 200) {
      warnings.push('缺零售价（该商品暂时无法下单）：' + p.model);
    }
    const doc = buildDoc(p);
    const existId = byModel[doc.model];
    if (existId) {
      if (mode === 'add') {
        skipped++;            // 增加模式：已存在则跳过，保留原数据
      } else {
        toUpdate.push({ _id: existId, doc });  // 覆盖模式：校正（含历史脏 categoryId）
      }
    } else {
      toAdd.push(doc);
    }
  }

  // 批量新增：≤30 并发一批
  for (let i = 0; i < toAdd.length; i += 30) {
    const chunk = toAdd.slice(i, i + 30);
    await Promise.all(chunk.map((d) => col.add({ data: d })));
    added += chunk.length;
  }

  // 批量更新：≤20 并发一批（update 较重，保守些）
  for (let i = 0; i < toUpdate.length; i += 20) {
    const chunk = toUpdate.slice(i, i + 20);
    await Promise.all(chunk.map((u) => col.doc(u._id).update({ data: u.doc })));
    updated += chunk.length;
  }

  return { success: true, added, updated, skipped, warnings };
};
