// cloudfunctions/updatePrices/priceCore.js
// 🚨 唯一真源：**禁止**在别处复制或重写这份批量改价的逻辑。
//    小程序端（updatePrices/index.js）与网页后台端（adminApi/index.js）都 require 它，
//    且两份物理文件由 `Claw/check-price-core-sync.js` 做字节级比对，
//    一旦有人只改了一边，守门立刻红。
//
// 为什么值得抽出来：价格是本项目最敏感的数据（成本价泄露 = 直接让利给同行）。
//    「空单元格=不改这一档」「对不上的型号绝不猜」「写完必回读」这三条规则
//    一旦出现两个实现，迟早有一边漏掉一条，然后有人在毫不知情的情况下把成本价清零。
//
// 本模块只负责「算」，不负责鉴权、不认识 openid：
//    调用方先自己判权限（小程序看 users.role，网页看会话 + 白名单），再传 ctx 进来做审计。
const PRICE_KEYS = ['retailPrice', 'wholesalePrice', 'dealerPrice'];
// v1.5.153：价格维护页同时维护「参数」（卡片显示的一行参数 = product.summary）。
// 与三档价同口径：空 = 不改；只写白名单字段，不碰库存/类别/品牌/图片。
const TEXT_KEYS = ['summary'];
const MAX_PRICE = 10000000;  // 一千万：防手滑多按几个零把 1280 打成 12800000
const WRITE_CONC = 15;       // 写并发：过高会撞数据库连接数限制
const LOOKUP_BATCH = 50;     // where(model in [...]) 单批型号数
const MAX_ROWS = 120;        // 单次上限：**云函数实际 timeout 只有 3 秒**
                             // （config.json 的 60 不会自动应用，`cli cloud functions info` 实测过）

// 归一化型号：去所有空白（含全角）后大写。只用于「同一个型号在表里重复出现」的判重键，
// 绝不用它到库里猜型号（那必须精确命中，见下方 ②）。
function normModel(v) {
  return String(v == null ? '' : v).replace(/[\s　]+/g, '').toUpperCase();
}

/**
 * 批量写三档价 + 参数（summary）。
 * @param {object} db    cloud.database()
 * @param {object} _     db.command
 * @param {Array}  raw   [{ model, retailPrice?, wholesalePrice?, dealerPrice?, summary?, __row? }]
 *                       某一档传 '' / null / undefined = **这一档保持原价不变**
 * @param {object} ctx   { by: '操作人标识（审计用）', maxRows: 可选，覆盖上限 }
 * @returns {object} 与 v1.3.51 完全一致的返回结构
 */
async function applyPricePatch(db, _, raw, ctx) {
  ctx = ctx || {};
  const items = Array.isArray(raw) ? raw : [];
  if (!items.length) return { success: false, errMsg: '没有可更新的数据' };
  const cap = Number(ctx.maxRows) > 0 ? Number(ctx.maxRows) : MAX_ROWS;
  if (items.length > cap) {
    return { success: false, errMsg: '单次最多 ' + cap + ' 行，请分批提交（当前 ' + items.length + ' 行）' };
  }

  // ---------- ① 清洗 + 校验：任一行不合法 → 整行不进写入队列 ----------
  const invalid = [];
  const wanted = {};   // normModel -> { model, patch, row }
  const dupModels = [];

  items.forEach(function (it, i) {
    const rowNo = Number(it && it.__row) || (i + 2); // 表头占第 1 行，数据从第 2 行起
    const model = String((it && it.model) || '').trim();
    if (!model) { invalid.push({ row: rowNo, model: '', reason: '型号为空' }); return; }

    const patch = {};
    let bad = '';
    PRICE_KEYS.forEach(function (k) {
      if (bad) return;
      const v = it ? it[k] : undefined;
      if (v === undefined || v === null || v === '') return;   // 空 = 这一档不改
      // 网页端可能传 "¥1,280" 这种带符号的串，这里统一洗一次再判数字
      const cleaned = String(v).replace(/[,¥￥\s]/g, '');
      const n = Number(cleaned);
      if (!isFinite(n)) { bad = '价格不是数字（' + k + '=' + v + '）'; return; }
      if (n < 0) { bad = '价格为负数（' + k + '=' + v + '）'; return; }
      if (n > MAX_PRICE) { bad = '价格过大（' + k + '=' + v + '，上限 ' + MAX_PRICE + '）'; return; }
      patch[k] = Math.round(n * 100) / 100; // 保留两位小数，避免 0.1+0.2 之类的浮点尾巴
    });
    // 参数列（summary）：空 = 不改；非空按原文写入（内部空格保留，尊重用户排版）
    TEXT_KEYS.forEach(function (k) {
      const v = it ? it[k] : undefined;
      if (v === undefined || v === null) return;
      const sv = String(v).trim();
      if (sv) patch[k] = sv;
    });
    if (bad) { invalid.push({ row: rowNo, model: model, reason: bad }); return; }
    if (!Object.keys(patch).length) { invalid.push({ row: rowNo, model: model, reason: '三档价格与参数全为空（没有要改的内容）' }); return; }

    const key = normModel(model);
    // 同一个型号在表里出现两次：以最后一行为准（用户通常是把新价补在下面），但要告知
    if (wanted[key]) dupModels.push(model);
    wanted[key] = { model: model, patch: patch, row: rowNo };
  });

  const keys = Object.keys(wanted);
  if (!keys.length) {
    return { success: true, updated: 0, notFound: [], invalid: invalid, duplicates: dupModels, note: '没有合法的可更新行' };
  }

  // ---------- ② 按型号精确批量查库 ----------
  // 🚨 刻意**不拉全量商品索引**：本函数可用时间只有 3 秒，1900 款全量分页要 1~2 秒，
  //    剩下的时间不够写库。改为按型号精确批量查：调用方（两个前端）都已做过归一化匹配、
  //    上报的是**库里的型号**，所以这里精确命中即可；命中不了的一律进 notFound，绝不猜。
  const col = db.collection('products');
  const hitByModel = {};
  try {
    for (let i = 0; i < keys.length; i += LOOKUP_BATCH) {
      const slice = keys.slice(i, i + LOOKUP_BATCH).map(function (k) { return wanted[k].model; });
      const r = await col.where({ model: _.in(slice) })
        .field({ _id: true, model: true, retailPrice: true, wholesalePrice: true, dealerPrice: true, summary: true })
        .limit(100).get();
      (r.data || []).forEach(function (p) {
        const m = String(p.model || '');
        if (m && !hitByModel[m]) hitByModel[m] = p;
      });
    }
  } catch (e) {
    return { success: false, errMsg: '读取商品库失败，请重试（' + ((e && e.message) || e) + '）' };
  }

  const tasks = [];      // { doc, model, patch, row, hitType }
  const notFound = [];
  keys.forEach(function (k) {
    const w = wanted[k];
    const hit = hitByModel[w.model];
    // 命中的一律按精确型号算。若还去猜「差不多就是这个」，等于把「型号打错」也写成改价 —— 宁可报不存在。
    if (!hit) { notFound.push({ row: w.row, model: w.model }); return; }
    tasks.push({ doc: hit, model: w.model, patch: w.patch, row: w.row, hitType: 'exact' });
  });

  if (!tasks.length) {
    return {
      success: true, updated: 0, notFound: notFound, invalid: invalid, duplicates: dupModels,
      note: '提交的型号在商品库里一个都没找到'
    };
  }

  // ---------- ③ 并发写入 ----------
  const failed = [];
  let updated = 0;
  const byField = { retailPrice: 0, wholesalePrice: 0, dealerPrice: 0, summary: 0 };

  for (let i = 0; i < tasks.length; i += WRITE_CONC) {
    const slice = tasks.slice(i, i + WRITE_CONC);
    const results = await Promise.all(slice.map(function (t) {
      const data = { updatedAt: db.serverDate(), deletedAt: _.remove() };   // 改价即复活：清掉软删除标记
      PRICE_KEYS.forEach(function (k) { if (t.patch[k] !== undefined) data[k] = t.patch[k]; });
      TEXT_KEYS.forEach(function (k) { if (t.patch[k] !== undefined) data[k] = t.patch[k]; });
      return col.doc(t.doc._id).update({ data: data })
        .then(function (r) {
          // doc().update() 在 0 行命中时是「静默成功」的（本项目踩过这个坑），必须看 stats.updated
          const n = (r && r.stats && r.stats.updated) || 0;
          return { ok: n > 0, t: t, n: n };
        })
        .catch(function (e) { return { ok: false, t: t, err: (e && e.message) || String(e) }; });
    }));
    results.forEach(function (r) {
      if (!r.ok) { failed.push({ row: r.t.row, model: r.t.model, reason: r.err || '未写入（0 行命中）' }); return; }
      updated++;
      PRICE_KEYS.forEach(function (k) { if (r.t.patch[k] !== undefined) byField[k]++; });
      TEXT_KEYS.forEach(function (k) { if (r.t.patch[k] !== undefined) byField[k]++; });
    });
  }

  // ---------- ④ 回读校验：库里存的值必须等于提交值 ----------
  const failedSet = {};
  failed.forEach(function (f) { failedSet[f.model] = true; });
  const okTasks = tasks.filter(function (t) { return !failedSet[t.model]; });
  const mismatched = [];
  for (let i = 0; i < okTasks.length; i += 50) {
    const slice = okTasks.slice(i, i + 50);
    let rows = [];
    try {
      const r = await col.where({ _id: _.in(slice.map(function (t) { return t.doc._id; })) })
        .field({ _id: true, model: true, retailPrice: true, wholesalePrice: true, dealerPrice: true, summary: true })
        .limit(100).get();
      rows = (r && r.data) || [];
    } catch (e) {
      // 回读失败：不谎报成功，整片刻进 mismatched 让管理员知道「写了但没验上」
      slice.forEach(function (t) { mismatched.push({ row: t.row, model: t.model, reason: '回读失败' }); });
      continue;
    }
    const map = {};
    rows.forEach(function (row) { map[row._id] = row; });
    slice.forEach(function (t) {
      const back = map[t.doc._id];
      if (!back) { mismatched.push({ row: t.row, model: t.model, reason: '回读不到该商品' }); return; }
      PRICE_KEYS.forEach(function (k) {
        if (t.patch[k] === undefined) return;
        // 🚨 Number(undefined) = NaN，而 NaN 参与任何比较都是 false —— 直接写
        //    `Math.abs(back[k]-patch) > 0.001` 会把「字段根本不存在」误判成校验通过。
        //    必须先 isFinite 卡一道，否则这道校验等于没有。
        const bv = Number(back[k]);
        if (!isFinite(bv) || Math.abs(bv - t.patch[k]) > 0.001) {
          mismatched.push({ row: t.row, model: t.model, reason: k + ' 回读为 ' + back[k] + '，应为 ' + t.patch[k] });
        }
      });
      // 参数是文本：按原样比对，不用数值转换（空字段回读为 '' 也要如实报错）
      TEXT_KEYS.forEach(function (k) {
        if (t.patch[k] === undefined) return;
        const bv = String(back[k] == null ? '' : back[k]);
        if (bv !== t.patch[k]) {
          mismatched.push({ row: t.row, model: t.model, reason: k + ' 回读不符（' + bv + '）' });
        }
      });
    });
  }

  // ---------- ⑤ 审计留痕（失败不影响主流程） ----------
  const logData = {
    at: db.serverDate(),
    by: ctx.by || 'unknown',
    source: ctx.source || 'unknown',
    updated: updated,
    rows: tasks.length,
    notFoundCount: notFound.length,
    invalidCount: invalid.length,
    byField: byField,
    items: tasks.slice(0, 100).map(function (t) { return { model: t.model, patch: t.patch, hitType: t.hitType }; }),
    createdAt: Date.now()
  };
  try {
    await db.collection('priceLogs').add({ data: logData });
  } catch (e) {
    // 集合不存在（第一次跑）→ 建一次再写；仍然失败就放弃，绝不能让改价本身失败
    try {
      if (typeof db.createCollection === 'function') await db.createCollection('priceLogs');
      await db.collection('priceLogs').add({ data: logData });
    } catch (e2) { /* 审计不可用：静默降级 */ }
  }

  const ok = failed.length === 0 && mismatched.length === 0;
  return {
    success: ok,
    updated: updated,
    byField: byField,
    notFound: notFound,
    invalid: invalid,
    duplicates: dupModels,
    failed: failed,
    mismatched: mismatched,
    errMsg: ok ? '' : ('有 ' + (failed.length + mismatched.length) + ' 行未能确认写入，请按下方明细复查')
  };
}

module.exports = {
  applyPricePatch: applyPricePatch,
  normModel: normModel,
  PRICE_KEYS: PRICE_KEYS,
  TEXT_KEYS: TEXT_KEYS,
  MAX_ROWS: MAX_ROWS,
  MAX_PRICE: MAX_PRICE,
  WRITE_CONC: WRITE_CONC,
  LOOKUP_BATCH: LOOKUP_BATCH
};
