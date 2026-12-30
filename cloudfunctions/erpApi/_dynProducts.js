// cloudfunctions/aiConfig/_dynProducts.js —— v1.8.135
// 把动态价库里的「网线（胜为箱线）」与「蓄电池（力锐斯 MF 系列）」同步成小程序商品库商品，
// 并按当日 1#铜价档 / 1#铅价档写入三档价（成本价=工程商价、经销商价=经销商价、零售价=工程商价）。
// 由三处复用（内容逐字一致）：aiConfig（后台按钮/上传价表后）、erpApi（每日定时自动更新）、adminApi（一次性初始化）。
'use strict';
const DPRICE = require('./_dynamicPrice');

const BRAND_NET = '胜为';
const BRAND_BAT = '力锐斯';
const CAT_NET_NAME = '网线';
const CAT_BAT_NAME = '电池';
const CAT_NET_ID = 'cat_胜为_网线';

function money2(v) {
  if (v === null || v === undefined || v === '' || !isFinite(Number(v))) return null;
  return Math.round(Number(v) * 100) / 100;
}
function clean(s) { return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim(); }

// 判断铜缆价库里哪些 sheet 属于「网线（箱线）」：表名/标题含 箱线 或 网线；都没有则退回第一张表
function netSheetNames(copper) {
  const sheets = (copper && copper.sheets) || [];
  const hit = sheets.filter(function (s) {
    const t = String(s.title || '') + ' ' + String(s.name || '');
    return /箱线|网线/.test(t) && !/音箱/.test(t);   // 「音箱线」里也有「箱线」两字，排除掉
  }).map(function (s) { return s.name; });
  if (hit.length) return hit;
  return sheets.length ? [sheets[0].name] : [];
}

function copperProductOf(m, ref) {
  const row = m.prices && m.prices[String(ref)];
  if (!row) return null;
  const eng = money2(row.engineer);
  const dl = money2(row.dealer);
  if (eng === null && dl === null) return null;
  const whole = eng !== null ? eng : dl;
  const dealer = dl !== null ? dl : eng;
  const unit = m.price_unit === 'meter' ? '米' : (/箱/.test(String(m.length || '')) ? '箱' : '卷');
  const summary = clean(BRAND_NET + ' ' + (m.spec ? m.spec + ' ' : '') + (m.params || m.length || '')).slice(0, 140);
  const params = [];
  if (m.spec) params.push({ label: '规格', value: clean(m.spec) });
  if (m.length) params.push({ label: '长度/包装', value: clean(m.length) });
  params.push({ label: '计价单位', value: unit + (m.price_unit === 'meter' ? '（按米计价）' : '（整' + unit + '计价）') });
  if (m.params) params.push({ label: '产品参数', value: clean(m.params).slice(0, 500) });
  return {
    id: m.model,
    model: m.model,
    brand: BRAND_NET,
    categoryId: CAT_NET_ID,
    categoryName: CAT_NET_NAME,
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
    updatedAt: new Date(),
  };
}

function batteryProductOf(m, band, catId) {
  const row = band === null || band === undefined ? null : (m.prices && m.prices[String(band)]);
  if (!row) return null;
  const eng = money2(row.engineer);
  const dl = money2(row.dealer);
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
  const netSheets = netSheetNames(data.copper);
  const netProducts = [];
  (data.copper.models || []).forEach(function (m) {
    if (netSheets.indexOf(m.sheet) < 0) return;
    const p = copperProductOf(m, ref);
    if (p) netProducts.push(p);
  });
  const batProducts = [];
  (data.battery.models || []).forEach(function (m) {
    const p = batteryProductOf(m, band, cats.batId);
    if (p) batProducts.push(p);
  });
  // 保证网线商品用真实网线类目 id（cats.netId）
  netProducts.forEach(function (p) { p.categoryId = cats.netId; });
  return {
    products: netProducts.concat(batProducts),
    netCount: netProducts.length,
    batCount: batProducts.length,
    netTotal: (data.copper.models || []).filter(function (m) { return netSheets.indexOf(m.sheet) >= 0; }).length,
    batTotal: (data.battery.models || []).length,
  };
}

// 确保「胜为 · 网线」「力锐斯 · 电池」两个类目存在（只增不改其它类目）
async function ensureCats(db) {
  let doc = null;
  try { const r = await db.collection('config').doc('categories').get(); doc = (r && r.data) || null; } catch (e) { doc = null; }
  const base = {};
  Object.keys(doc || {}).forEach(function (k) { if (k !== '_id') base[k] = doc[k]; });
  const items = Array.isArray(base.items) ? base.items.slice() : [];
  let maxOrd = 0;
  items.forEach(function (c) { const o = Number(c && c.ord) || 0; if (o > maxOrd) maxOrd = o; });
  let changed = false;
  let net = items.filter(function (c) { return c && c.name === CAT_NET_NAME && c.brand === BRAND_NET; })[0];
  if (!net) {
    net = { id: CAT_NET_ID, name: CAT_NET_NAME, icon: '📦', brand: BRAND_NET, ord: maxOrd + 1 };
    items.push(net); maxOrd = net.ord; changed = true;
  }
  let bat = items.filter(function (c) { return c && c.name === CAT_BAT_NAME && c.brand === BRAND_BAT; })[0];
  if (!bat) {
    bat = { id: 'cat_力锐斯_电池', name: CAT_BAT_NAME, icon: '📦', brand: BRAND_BAT, ord: maxOrd + 1 };
    items.push(bat); changed = true;
  }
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
  return { netId: net.id || CAT_NET_ID, batId: bat.id || 'cat_力锐斯_电池', changed: changed };
}

// 按当前价库 + 当日金属价，写入/更新商品库（幂等；价格没变不写）
async function apply(db, opts) {
  opts = opts || {};
  try { if (opts.downloadFile) await DPRICE.hydrate(db, opts.downloadFile, false); } catch (e) {}
  const live = opts.live || await DPRICE.getLivePrice(Object.assign({ db: db, downloadFile: opts.downloadFile }, opts.forceFetch ? { forceFetch: true } : {}));
  const data = DPRICE.loadPriceData();
  if (!live || (live.copperRef === null && live.leadBand === null)) {
    return { ok: false, errMsg: '尚未取得当日铜/铅价，无法计算网线与电池价格', live: live || null, created: 0, updated: 0, unchanged: 0, failed: 0 };
  }
  const cats = await ensureCats(db);
  const batch = buildAll(data, live, cats);
  if (!batch.products.length) {
    return { ok: false, errMsg: '价格表在当日铜/铅价档下没有可用价格（可能超出价档范围）', ref: live.copperRef, band: live.leadBand, created: 0, updated: 0, unchanged: 0, failed: 0 };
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
  let created = 0, updated = 0, unchanged = 0, failed = 0, failMsg = '';
  for (let i = 0; i < batch.products.length; i++) {
    const p = batch.products[i];
    const ex = existing[p.model];
    try {
      if (ex) {
        const same = !ex.deletedAt && ex.dynKind === p.dynKind && ex.categoryId === p.categoryId
          && Number(ex.retailPrice) === Number(p.retailPrice)
          && Number(ex.wholesalePrice) === Number(p.wholesalePrice)
          && Number(ex.dealerPrice) === Number(p.dealerPrice);
        if (same) { unchanged++; continue; }
        await db.collection('products').doc(ex._id).update({ data: Object.assign({}, p, { deletedAt: _.remove() }) });
        updated++;
      } else {
        await db.collection('products').add({ data: p });
        created++;
      }
    } catch (e) { failed++; if (!failMsg) failMsg = String((e && e.message) || e); }
  }
  return {
    ok: failed === 0,
    errMsg: failMsg,
    created: created, updated: updated, unchanged: unchanged, failed: failed,
    total: batch.products.length, netCount: batch.netCount, batCount: batch.batCount,
    netTotal: batch.netTotal, batTotal: batch.batTotal,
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
  if (hourCN < 9) return { ok: true, skipped: true, reason: '未到 9 点，等待当日行情' };
  if (doc && doc.date === day && doc.autoCronDay === day) return { ok: true, skipped: true, reason: '今日已自动更新' };
  const live = await DPRICE.getLivePrice({ db: db, downloadFile: downloadFile, forceFetch: true });
  if (live && live.stale) {
    return { ok: false, skipped: true, errMsg: '在线抓价失败，保留昨日价，下一小时重试', live: { copper: live.copper, lead: live.lead, stale: true } };
  }
  const res = await apply(db, { live: live, downloadFile: downloadFile });
  try { await db.collection('config').doc('metalPriceDaily').update({ data: { autoCronDay: day, productsAt: Date.now() } }); } catch (e) {}
  return Object.assign({ ok: !!(res && res.ok), auto: true }, res);
}

module.exports = {
  apply: apply,
  cronDaily: cronDaily,
  buildAll: buildAll,
  ensureCats: ensureCats,
  netSheetNames: netSheetNames,
  _test: { copperProductOf: copperProductOf, batteryProductOf: batteryProductOf, money2: money2 },
};
