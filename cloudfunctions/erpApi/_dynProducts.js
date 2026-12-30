// cloudfunctions/aiConfig/_dynProducts.js —— v1.8.136
// 把动态价库里的商品同步成小程序商品库商品，并按当日 1#铜价档 / 1#铅价档写入三档价：
//   · 铜缆（胜为 289 款，按表分 8 个类目：网线 / RVV电源线 / RVVP屏蔽线 / 电话线·音箱线 / RVS·RVB / RVVSP / ZR-RVV / 其他铜缆）
//   · 光缆（胜为 200 款固定牌价，入既有「光缆」类目；同型号 LSZH / B1 两款用 (B1) 后缀区分）
//   · 蓄电池（力锐斯 MF 36 个容量规格，入既有「电池」类目）
// 三档价口径：成本价=工程商价、经销商价=经销商价、零售价=工程商价（原报价表无零售价）。
// 由三处复用（内容逐字一致）：aiConfig（后台按钮/上传价表后）、erpApi（每日定时自动更新）、adminApi（一次性初始化）。
'use strict';
const DPRICE = require('./_dynamicPrice');

const BRAND_NET = '胜为';
const BRAND_BAT = '力锐斯';
const CAT_BAT_NAME = '电池';
const CAT_FIBER_NAME = '光缆';
const CAT_NET_ID = 'cat_胜为_网线';

// 胜为品牌下的铜缆类目（与原有「电源线」类目分开，避免和电源适配器线混在一起）
const COPPER_CATS = [
  { key: 'net', id: 'cat_胜为_网线', name: '网线' },
  { key: 'rvv', id: 'cat_胜为_RVV电源线', name: 'RVV电源线' },
  { key: 'rvvp', id: 'cat_胜为_RVVP屏蔽线', name: 'RVVP屏蔽线' },
  { key: 'phone', id: 'cat_胜为_电话线音箱线', name: '电话线/音箱线' },
  { key: 'rvs', id: 'cat_胜为_RVS_RVB', name: 'RVS/RVVB' },
  { key: 'rvvsp', id: 'cat_胜为_RVVSP', name: 'RVVSP屏蔽双绞线' },
  { key: 'zrrvv', id: 'cat_胜为_ZR-RVV', name: 'ZR-RVV阻燃软线' },
  { key: 'other', id: 'cat_胜为_其他铜缆', name: '其他铜缆' },
];
const COPPER_CAT_BY_KEY = {};
COPPER_CATS.forEach(function (c) { COPPER_CAT_BY_KEY[c.key] = c; });

function money2(v) {
  if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return null;
  return Math.round(Number(v) * 100) / 100;
}
function clean(s) { return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim(); }

// 铜缆 sheet → 类目 key（顺序重要：RVVP 在 RVV 前，RVVSP 在 RVV 前，ZR-RVV 在 RVV 前）
function copperCatKey(sheet, title) {
  const s = String(sheet || '') + ' ' + String(title || '');
  if (/电话线|音箱/.test(s)) return 'phone';
  if (/箱线/.test(s)) return 'net';
  if (/RVVP/i.test(s)) return 'rvvp';
  if (/RVVSP/i.test(s)) return 'rvvsp';
  if (/ZR-?RVV/i.test(s)) return 'zrrvv';
  if (/RVS|RVVS|RVVB/i.test(s)) return 'rvs';
  if (/RVV/i.test(s)) return 'rvv';
  return 'other';
}
function netSheetNames(copper) {
  const sheets = (copper && copper.sheets) || [];
  const hit = sheets.filter(function (s) {
    const t = String(s.title || '') + ' ' + String(s.name || '');
    return /箱线|网线/.test(t) && !/音箱/.test(t);   // 「音箱线」里也有「箱线」两字，排除掉
  }).map(function (s) { return s.name; });
  if (hit.length) return hit;
  return sheets.length ? [sheets[0].name] : [];
}
function sheetTitleOf(copper, sheetName) {
  const sh = ((copper && copper.sheets) || []).filter(function (s) { return s.name === sheetName; })[0];
  return sh ? String(sh.title || '') : '';
}

// ── 铜缆商品 ──
function copperProductOf(m, ref, cat) {
  const row = m.prices && m.prices[String(ref)];
  if (!row) return null;
  const eng = money2(row.engineer);
  const dl = money2(row.dealer);
  if (eng === null && dl === null) return null;
  const whole = eng !== null ? eng : dl;
  const dealer = dl !== null ? dl : eng;
  const unit = m.price_unit === 'meter' ? '米' : (/箱/.test(String(m.length || '')) ? '箱' : '卷');
  const head = clean(m.spec || m.model || '');
  const body = clean(m.params || m.length || '');
  const summary = clean((BRAND_NET + ' ' + head + ' ' + body).replace(/\s+/g, ' ')).slice(0, 140);
  const params = [];
  if (m.spec) params.push({ label: '规格', value: clean(m.spec) });
  if (m.length) params.push({ label: '长度/包装', value: clean(m.length) });
  params.push({ label: '计价单位', value: unit + (m.price_unit === 'meter' ? '（按米计价）' : '（整' + unit + '计价）') });
  if (m.sheet) params.push({ label: '价格表', value: clean(m.sheet) });
  if (m.params) params.push({ label: '产品参数', value: clean(m.params).slice(0, 500) });
  return {
    id: m.model,
    model: m.model,
    brand: BRAND_NET,
    categoryId: cat.id,
    categoryName: cat.name,
    summary: summary,
    params: params,
    unit: unit,
    stock: 0,
    retailPrice: whole,
    wholesalePrice: whole,
    dealerPrice: dealer,
    images: [],
    thumb: '',
    dynKind: 'copper',
    dynModel: m.model,
    dynRef: ref,
    dynSheet: m.sheet || '',
    updatedAt: new Date(),
  };
}

// ── 光缆商品（固定牌价，不随铜价档浮动）──
function fiberModelName(m) {
  const base = String(m.model || '');
  // 同型号有「普通低烟无卤(LSZH)」与「高阻燃低烟无卤(B1)」两个价 → B1 款加 (B1) 后缀，型号唯一
  if (m.is_b1 && !/\(B1\)$/i.test(base)) return base + '(B1)';
  return base;
}
function fiberProductOf(m, catId) {
  const eng = money2(m.engineer);
  const dl = money2(m.dealer);
  if (eng === null && dl === null) return null;
  const whole = eng !== null ? eng : dl;
  const dealer = dl !== null ? dl : eng;
  const isMeter = m.price_unit === 'meter';
  const unit = isMeter ? '米' : (clean(m.unit) || '轴');
  const modelName = fiberModelName(m);
  let nm = clean(m.name || m.model || '');
  if (nm.indexOf('胜为') !== 0) nm = '胜为 ' + nm;
  if (!isMeter && m.meters) nm = nm + ' ' + m.meters + '米/' + unit;
  if (m.is_b1) nm = nm + ' B1高阻燃';
  const summary = clean(nm).slice(0, 140);
  const params = [];
  if (m.series) params.push({ label: '系列', value: clean(m.series) });
  if (m.category) params.push({ label: '类别', value: clean(m.category) });
  if (m.mode) params.push({ label: '光纤类型', value: clean(m.mode) });
  if (m.cores) params.push({ label: '芯数', value: m.cores + '芯' });
  else if (m.bill_spec) params.push({ label: '规格', value: clean(m.bill_spec) });
  if (m.flame) params.push({ label: '阻燃等级', value: clean(m.flame) });
  params.push({ label: '计价单位', value: isMeter ? '米（按米计价）' : (unit + (m.meters ? '（' + m.meters + '米/' + unit + '）' : '')) });
  if (m.standard) params.push({ label: '执行标准', value: clean(m.standard) });
  if (m.diameter) params.push({ label: '外径', value: clean(m.diameter) });
  if (m.params) params.push({ label: '产品参数', value: clean(m.params).slice(0, 500) });
  return {
    id: modelName,
    model: modelName,
    brand: BRAND_NET,
    categoryId: catId,
    categoryName: CAT_FIBER_NAME,
    summary: summary,
    params: params,
    unit: unit,
    stock: 0,
    retailPrice: whole,
    wholesalePrice: whole,
    dealerPrice: dealer,
    images: [],
    thumb: '',
    dynKind: 'fiber',
    dynModel: m.model,
    dynFlame: m.is_b1 ? 'B1' : (m.flame || ''),
    dynUnit: m.price_unit || 'box',
    updatedAt: new Date(),
  };
}

// ── 蓄电池商品 ──
function intOf(v) {
  if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return null;
  return Math.round(Number(v));   // v1.8.137：电池取整数（四舍五入），不留小数点
}
function batteryProductOf(m, band, catId) {
  const row = band === null || band === undefined ? null : (m.prices && m.prices[String(band)]);
  if (!row) return null;
  const eng = intOf(row.engineer);
  const dl = intOf(row.dealer);
  if (eng === null && dl === null) return null;
  const whole = eng !== null ? eng : dl;
  const dealer = dl !== null ? dl : eng;
  const modelName = m.model + ' ' + m.capacity + 'Ah';
  const summary = clean('力锐斯蓄电池 ' + m.model + ' ' + m.capacity + 'Ah ' + (m.case || '') + ' ' + (m.code ? '规格' + m.code + ' ' : '') + (m.size || '') + ' ' + (m.warranty || '')).slice(0, 140);
  const params = [
    { label: '型号', value: m.model },
    { label: '容量', value: m.capacity + 'Ah' },
    { label: '规格编号', value: m.code || '' },
    { label: '外壳款式', value: m.case || '' },
    { label: '尺寸(mm)', value: m.size || '' },
    { label: '质保期', value: m.warranty || '' },
    { label: '单只重量(kg)', value: m.weight !== null && m.weight !== undefined ? String(m.weight) : '' },
  ].filter(function (x) { return x.value; });
  return {
    id: modelName,
    model: modelName,
    brand: BRAND_BAT,
    categoryId: catId,
    categoryName: CAT_BAT_NAME,
    summary: summary,
    params: params,
    unit: '只',
    stock: 0,
    retailPrice: whole,
    wholesalePrice: whole,
    dealerPrice: dealer,
    images: [],
    thumb: '',
    dynKind: 'battery',
    dynModel: m.model,
    dynCapacity: m.capacity,
    dynBand: band,
    updatedAt: new Date(),
  };
}

function buildAll(data, live, cats) {
  const ref = live ? live.copperRef : null;
  const band = live ? live.leadBand : null;
  const copperCatIds = (cats && cats.copperCats) || {};
  const copperAll = [];
  const copperByKey = {};
  (data.copper.models || []).forEach(function (m) {
    const key = copperCatKey(m.sheet, sheetTitleOf(data.copper, m.sheet));
    const def = COPPER_CAT_BY_KEY[key] || COPPER_CAT_BY_KEY.other;
    const cat = { id: copperCatIds[key] || def.id, name: def.name };
    const p = copperProductOf(m, ref, cat);
    if (!p) return;
    copperAll.push(p);
    copperByKey[key] = (copperByKey[key] || 0) + 1;
  });
  const fiberCatId = (cats && cats.fiberId) || 'cat_胜为_光缆';
  const fiberProducts = [];
  ((data.fiber && data.fiber.models) || []).forEach(function (m) {
    const p = fiberProductOf(m, fiberCatId);
    if (p) fiberProducts.push(p);
  });
  const batProducts = [];
  (data.battery.models || []).forEach(function (m) {
    const p = batteryProductOf(m, band, cats.batId);
    if (p) batProducts.push(p);
  });
  // 唯一性校验：同一批里 model 不能重复（光缆 B1 已加后缀；万一仍有重复，保留第一个）
  const seen = {};
  const products = [];
  copperAll.concat(fiberProducts, batProducts).forEach(function (p) {
    if (seen[p.model]) return;
    seen[p.model] = 1;
    products.push(p);
  });
  return {
    products: products,
    copperCount: copperAll.length,
    fiberCount: fiberProducts.length,
    batCount: batProducts.length,
    netCount: copperByKey.net || 0,
    copperByKey: copperByKey,
    netTotal: (data.copper.models || []).length,
    fiberTotal: ((data.fiber && data.fiber.models) || []).length,
    batTotal: (data.battery.models || []).length,
  };
}

// 确保所有类目存在（只增不改其它类目；按 ord 依次排在末尾）
async function ensureCats(db) {
  let doc = null;
  try { const r = await db.collection('config').doc('categories').get(); doc = (r && r.data) || null; } catch (e) { doc = null; }
  const base = {};
  Object.keys(doc || {}).forEach(function (k) { if (k !== '_id') base[k] = doc[k]; });
  const items = Array.isArray(base.items) ? base.items.slice() : [];
  let maxOrd = 0;
  items.forEach(function (c) { const o = Number(c && c.ord) || 0; if (o > maxOrd) maxOrd = o; });
  let changed = false;
  function findOrAdd(brand, name, fixedId) {
    let c = items.filter(function (x) { return x && x.brand === brand && x.name === name; })[0];
    if (c) return c;
    c = { id: fixedId, name: name, icon: '📦', brand: brand, ord: maxOrd + 1 };
    items.push(c); maxOrd = c.ord; changed = true;
    return c;
  }
  const copperCats = {};
  COPPER_CATS.forEach(function (def) {
    const c = findOrAdd(BRAND_NET, def.name, def.id);
    copperCats[def.key] = c.id || def.id;
  });
  const fiberCat = findOrAdd(BRAND_NET, CAT_FIBER_NAME, 'cat_胜为_光缆');
  const batCat = findOrAdd(BRAND_BAT, CAT_BAT_NAME, 'cat_力锐斯_电池');
  if (changed) {
    base.items = items;
    base.updatedAt = Date.now();
    try {
      await db.collection('config').doc('categories').set({ data: base });
    } catch (e) {
      try { await db.createCollection('config'); } catch (e0) {}
      await db.collection('config').doc('categories').set({ data: base });
    }
  }
  return { netId: copperCats.net || CAT_NET_ID, copperCats: copperCats, fiberId: fiberCat.id || 'cat_胜为_光缆', batId: batCat.id || 'cat_力锐斯_电池', changed: changed };
}

// 并发池：批量写商品时 8 并发，避免 400+ 条串行把云函数拖超时
async function runPool(list, worker, limit) {
  const n = Math.max(1, Math.min(limit || 8, list.length || 1));
  let idx = 0;
  const runners = [];
  for (let i = 0; i < n; i++) {
    runners.push((async function () {
      while (true) {
        const j = idx++;
        if (j >= list.length) break;
        await worker(list[j], j);
      }
    })());
  }
  await Promise.all(runners);
}

// 按当前价库 + 当日金属价，写入/更新商品库（幂等；价格没变不写；手动维护的非动态商品不覆盖）
async function apply(db, opts) {
  opts = opts || {};
  try { if (opts.downloadFile) await DPRICE.hydrate(db, opts.downloadFile, false); } catch (e) {}
  const live = opts.live || await DPRICE.getLivePrice(Object.assign({ db: db, downloadFile: opts.downloadFile }, opts.forceFetch ? { forceFetch: true } : {}));
  const data = DPRICE.loadPriceData();
  if (!live || (live.copperRef === null && live.leadBand === null)) {
    return { ok: false, errMsg: '尚未取得当日铜/铅价，无法计算网线与电池价格', live: live || null, created: 0, updated: 0, unchanged: 0, failed: 0, kept: 0 };
  }
  const cats = await ensureCats(db);
  const batch = buildAll(data, live, cats);
  if (!batch.products.length) {
    return { ok: false, errMsg: '价格表在当日铜/铅价档下没有可用价格（可能超出价档范围）', ref: live.copperRef, band: live.leadBand, created: 0, updated: 0, unchanged: 0, failed: 0, kept: 0 };
  }
  const _ = db.command;
  const models = batch.products.map(function (p) { return p.model; });
  const existing = {};
  for (let i = 0; i < models.length; i += 20) {
    const chunk = models.slice(i, i + 20);
    try {
      const r = await db.collection('products').where({ model: _.in(chunk) })
        .field({ _id: 1, model: 1, categoryId: 1, retailPrice: 1, wholesalePrice: 1, dealerPrice: 1, dynKind: 1, deletedAt: 1 })
        .limit(100).get();
      (r.data || []).forEach(function (d) { existing[d.model] = d; });
    } catch (e) {}
  }
  let created = 0, updated = 0, unchanged = 0, failed = 0, kept = 0, failMsg = '';
  const toCreate = [];
  const toUpdate = [];
  batch.products.forEach(function (p) {
    const ex = existing[p.model];
    if (!ex) { toCreate.push(p); return; }
    // 商品库里原本就有、但不是动态价库同步来的商品（人工维护）→ 保留原样，不覆盖
    if (!ex.dynKind) { kept++; return; }
    const same = !ex.deletedAt && ex.dynKind === p.dynKind && ex.categoryId === p.categoryId
      && Number(ex.retailPrice) === Number(p.retailPrice)
      && Number(ex.wholesalePrice) === Number(p.wholesalePrice)
      && Number(ex.dealerPrice) === Number(p.dealerPrice);
    if (same) { unchanged++; return; }
    toUpdate.push({ id: ex._id, p: p });
  });
  await runPool(toCreate, async function (p) {
    try {
      await db.collection('products').add({ data: p });
      created++;
    } catch (e) { failed++; if (!failMsg) failMsg = String((e && e.message) || e); }
  }, 8);
  await runPool(toUpdate, async function (it) {
    try {
      await db.collection('products').doc(it.id).update({ data: Object.assign({}, it.p, { deletedAt: _.remove() }) });
      updated++;
    } catch (e) { failed++; if (!failMsg) failMsg = String((e && e.message) || e); }
  }, 6);
  return {
    ok: failed === 0,
    errMsg: failMsg,
    created: created, updated: updated, unchanged: unchanged, failed: failed, kept: kept,
    total: batch.products.length,
    copperCount: batch.copperCount, fiberCount: batch.fiberCount, batCount: batch.batCount, netCount: batch.netCount,
    copperByKey: batch.copperByKey,
    netTotal: batch.netTotal, fiberTotal: batch.fiberTotal, batTotal: batch.batTotal,
    ref: live.copperRef, band: live.leadBand,
    live: { copper: live.copper, copperRef: live.copperRef, lead: live.lead, leadBand: live.leadBand, stale: !!live.stale },
  };
}

// 每日自动更新（由 erpApi 的小时级定时触发器调用；函数内自行判断「今天是否已更新」）
async function cronDaily(db, downloadFile, now) {
  const ts = now || Date.now();
  const day = DPRICE.dayKeyCN(ts);
  const hourCN = Number(new Date(ts + 8 * 3600 * 1000).toISOString().slice(11, 13));
  let doc = null;
  try { const r = await db.collection('config').doc('metalPriceDaily').get(); doc = (r && r.data) || null; } catch (e) { doc = null; }
  // 管理员当日手工设定过：不抓取、不覆盖，按手工价把商品同步一次即可
  if (doc && doc.date === day && doc.mode === 'manual') {
    if (doc.productsAt) return { ok: true, skipped: true, reason: '当日手工价已同步商品' };
    const r = await apply(db, { downloadFile: downloadFile });
    try { await db.collection('config').doc('metalPriceDaily').update({ data: { productsAt: Date.now() } }); } catch (e) {}
    return r;
  }
  if (hourCN < 10) return { ok: true, skipped: true, reason: '未到 10 点，等待每天 10:00 自动取价' };
  if (doc && doc.date === day && doc.autoCronDay === day) return { ok: true, skipped: true, reason: '今日已自动更新' };
  const live = await DPRICE.getLivePrice({ db: db, downloadFile: downloadFile, forceFetch: true });
  if (live && live.stale) {
    // v1.8.138：记录本次自动取价失败，供后台「系统维护」如实显示自动维护状态（下一小时继续重试）
    const msg = '在线抓价失败，保留昨日价，下一小时重试';
    try { await db.collection('config').doc('metalPriceDaily').update({ data: { autoTryDay: day, autoTryAt: Date.now(), autoErr: msg } }); } catch (e) {}
    return { ok: false, skipped: true, errMsg: msg, live: { copper: live.copper, lead: live.lead, stale: true } };
  }
  const res = await apply(db, { live: live, downloadFile: downloadFile });
  try { await db.collection('config').doc('metalPriceDaily').update({ data: { autoCronDay: day, autoCronAt: Date.now(), autoErr: '', productsAt: Date.now() } }); } catch (e) {}
  return Object.assign({ ok: !!(res && res.ok), auto: true }, res);
}

module.exports = {
  apply: apply,
  cronDaily: cronDaily,
  buildAll: buildAll,
  ensureCats: ensureCats,
  netSheetNames: netSheetNames,
  copperCatKey: copperCatKey,
  fiberModelName: fiberModelName,
  COPPER_CATS: COPPER_CATS,
  _test: { copperProductOf: copperProductOf, batteryProductOf: batteryProductOf, fiberProductOf: fiberProductOf, money2: money2 },
};
