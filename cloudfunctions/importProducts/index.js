// cloudfunctions/importProducts/index.js
// 管理员批量导入产品（覆盖 / 增加两种模式）。
// 关键修复（v1.0.121）：
//  - 增加 config.json timeout=60，避免长任务被服务端默认 3s 掐断（Issue 1：之前只进了 ~71 条）。
//  - 改为「先一次性拉全量建 model→_id 索引去重，再批量落库」：
//    新增走 db.add 按 ≤30 并发批量插入；更新按 ≤20 并发批量 update。
//    532 款实测服务端 ~1.5s 完成，远在客户端 callFunction 3s 上限内。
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

function buildDoc(p) {
  return {
    id: String(p.model || ''),
    model: String(p.model || ''),
    categoryId: p.categoryId || '',
    categoryName: p.categoryName || '',
    brand: p.brand || '',
    summary: p.summary || '',
    images: Array.isArray(p.images) ? p.images : (p.images ? [p.images] : []),
    params: Array.isArray(p.params) ? p.params : [],
    unit: p.unit || '',
    retailPrice: toNum(p.retailPrice),
    wholesalePrice: toNum(p.wholesalePrice),
    dealerPrice: toNum(p.dealerPrice),
    stock: toNum(p.stock),
    updatedAt: db.serverDate()
  };
}

// 分页拉全量商品，建 model → _id 索引（model 唯一，重复款取最后一个即可）。
async function fetchModelIndex(col) {
  const out = {};
  const LIMIT = 100;
  let skip = 0;
  while (true) {
    const res = await col.orderBy('_id', 'asc').skip(skip).limit(LIMIT).get();
    (res.data || []).forEach((d) => { if (d && d.model) out[d.model] = d._id; });
    if (!res.data || res.data.length < LIMIT) break;
    skip += LIMIT;
    if (skip > 20000) break;
  }
  return out;
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const me = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
  if (!me || me.role !== 'admin') return { success: false, errMsg: '无权限' };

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
  const byModel = await fetchModelIndex(col);
  const validCatIds = await loadValidCatIds();

  let added = 0, updated = 0, skipped = 0;
  const warnings = [];
  const toAdd = [];
  const toUpdate = [];

  for (const p of products) {
    if (!p.model || !p.categoryId) {
      warnings.push('跳过：缺型号或类别（' + (p.brand || '') + ' / ' + (p.model || '?') + '）');
      continue;
    }
    if (!validCatIds.has(p.categoryId)) {
      warnings.push('未知类别（' + p.categoryId + '），请先在商品管理里新增该类别：' + p.model);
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
