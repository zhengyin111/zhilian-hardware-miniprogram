// cloudfunctions/aiChat/_dynamicPrice.js —— WorkBuddy 三张动态价库 + get_live_price 实时金属价
// 数据源（只读内置，零数据库读额度）：
//   data/shengwei_copper.json  胜为铜缆 289 款 × 1#铜价档（按千四舍五入）
//   data/shengwei_fiber.json   胜为光缆 200 款固定牌价（不打铜价档）
//   data/lirusi_battery.json   力锐斯蓄电池 11 型号 × 36 容量 × 12 个 1#铅价档（500 元/档）
//   data/copper_today.json / data/lead_today.json   offline 兜底当日价
// 口径与 WorkBuddy elv-quote-toolkit 的 copper_price.py / fiber_price.py / battery_price.py 逐条对齐。
'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'data');
const PRICE_DOC = 'metalPriceDaily';
const WORLD_METAL = 'https://www.worldmetalres.com/zh/';
const FETCH_TIMEOUT_MS = 12000;

let _cache = null;
// v1.8.135：后台「上传价表」解析结果存云端存储，这里按 meta 下载并覆盖内置价库（内存缓存 30s）
let _override = { copper: null, battery: null, copperFile: '', batteryFile: '', at: 0 };
let _ovLoadedAt = 0;
function resetOverrideCache() { _ovLoadedAt = 0; }
async function hydrate(db, downloadFile, force) {
  if (!db || typeof downloadFile !== 'function') return false;
  if (!force && Date.now() - _ovLoadedAt < 30000) return false;
  _ovLoadedAt = Date.now();
  let changed = false;
  try {
    const r = await Promise.resolve().then(function () {
      return db.collection('config').doc('dynPriceMeta').get();
    }).catch(function () { return null; });
    const m = (r && r.data) || {};
    const jobs = [];
    ['copper', 'battery'].forEach(function (k) {
      const t = m[k];
      if (t && t.fileID && _override[k + 'File'] !== t.fileID) jobs.push([k, t.fileID]);
    });
    for (let i = 0; i < jobs.length; i++) {
      const k = jobs[i][0], fid = jobs[i][1];
      try {
        const dv = await Promise.resolve().then(function () {
          return downloadFile({ fileID: fid });
        }).catch(function () { return null; });
        if (!dv || !dv.fileContent) continue;
        const obj = JSON.parse(Buffer.from(dv.fileContent).toString('utf8'));
        if (!obj || !Array.isArray(obj.models) || !obj.models.length) continue;
        if (k === 'copper' && (!Array.isArray(obj.sheets) || !obj.sheets.length)) continue;
        if (k === 'battery' && (!Array.isArray(obj.bands) || !obj.bands.length)) continue;
        _override[k] = obj; _override[k + 'File'] = fid; changed = true;
        loadPriceData()[k] = obj;   // 覆盖内置（loadPriceData 返回的 _cache 对象）
      } catch (e) {}
    }
  } catch (e) {}
  return changed;
}
function loadPriceData() {
  if (_cache) return _cache;
  const read = function (name) {
    return JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
  };
  _cache = {
    copper: read('shengwei_copper.json'),
    fiber: read('shengwei_fiber.json'),
    battery: read('lirusi_battery.json'),
    copperToday: read('copper_today.json'),
    leadToday: read('lead_today.json'),
  };
  return _cache;
}

function money(v, nd) {
  if (v === null || v === undefined || !isFinite(Number(v))) return null;
  const p = Math.pow(10, nd === undefined ? 2 : nd);
  return Math.round((Number(v) + Number.EPSILON) * p) / p;
}
function roundK(v) {
  return Math.floor(Number(v) / 1000 + 0.5) * 1000;
}
function bandOfLead(lead, db) {
  const num = Number(lead);
  if (!isFinite(num)) return null;
  const bands = db.battery.bands || [];
  const lo = bands.length ? bands[0].low : 14000;
  const hi = bands.length ? bands[bands.length - 1].high : 19999;
  if (num < lo || num > hi) return null;
  const low = Math.floor(num / 500) * 500;
  return bands.some(function (b) { return b.low === low; }) ? low : null;
}
function bandLabel(low, db) {
  const b = (db.battery.bands || []).filter(function (x) { return x.low === low; })[0];
  return b ? b.label : null;
}
function dayKeyCN(ts) {
  return new Date((ts || Date.now()) + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function canon(s) {
  return String(s === null || s === undefined ? '' : s)
    .trim().toUpperCase().replace(/\s+/g, '')
    .replace(/－|—/g, '-').replace(/_/g, '-')
    .replace(/（/g, '(').replace(/）/g, ')')
    .replace(/MM2|MM²|㎡/g, '');
}
function nodash(s) { return canon(s).replace(/-/g, ''); }

// 抓取 worldmetalres 的 KPI 卡片（1#铜 / 1#铅 · 长江现货）
function fetchMetal(metal, hostPath) {
  return new Promise(function (resolve) {
    let done = false;
    const finish = function (v) { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = https.get(hostPath, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
        timeout: FETCH_TIMEOUT_MS,
      }, function (res) {
        if (res.statusCode !== 200) { res.resume(); return finish(null); }
        let chunks = [], total = 0;
        res.setEncoding('utf8');
        res.on('data', function (c) {
          total += c.length;
          if (total <= 400000) chunks.push(c);
          else res.destroy();
        });
        res.on('end', function () {
          const html = chunks.join('');
          // v1.8.146：长江现货页改版——「1#铜 · 长江现货」从 div 块变成**表格行**：
          //   <div class="region-product">1#铜</div><div class="region-name">长江现货</div></td>
          //   <td class="price th-pc-col">98,500</td>（h5 视图 date 列还插在中间）
          //   旧正则要求 price 是紧跟的 <div class="price">，表格形态整条漏抓 → 「今日铜价没抓到」。
          //   新解析：先锚 product+region 两件套，再在后方 500 字符窗口里抓第一个 price
          //   （div 与 td 两种形态都兼容，class 用前缀匹配），并顺带抓报价日期。
          const anchor = /<div class="region-product"[^>]*>([^<]+)<\/div>\s*<div class="region-name"[^>]*>([^<]+)<\/div>/g;
          let m;
          let fallback = null;
          while ((m = anchor.exec(html)) !== null) {
            const name = String(m[1]).trim();
            const region = String(m[2]).trim();
            if (region !== '长江现货') continue;
            const win = html.slice(m.index + m[0].length, m.index + m[0].length + 500);
            const pm = win.match(/class="price[^"]*"[^>]*>([\d,]+)</);
            if (!pm) continue;
            const dm = win.match(/<td[^>]*>(\d{4}-\d{2}-\d{2})<\/td>/);
            const val = Number(String(pm[1]).replace(/,/g, ''));
            if (!isFinite(val) || val <= 0) continue;
            const item = {
              price: val,
              change: '',
              date: dm ? dm[1] : '',
              // 休市日页面显示的是上一交易日价，来源里带上日期，面板如实展示（不假装今日实时价）
              source: WORLD_METAL + (metal === '1#铜' ? 'copper' : 'lead') + (dm ? '（' + dm[1] + '）' : '')
            };
            // 铜：页面「1#铜 · 长江现货」已改名为「无氧铜丝(硬) · 长江现货」（长江现货铜价），先认精确名，再认这个兜底
            if (name === metal) return finish(item);
            if (metal === '1#铜' && name === '无氧铜丝(硬)') fallback = item;
          }
          finish(fallback);
        });
        res.on('error', function () { finish(null); });
      });
      req.on('timeout', function () { try { req.destroy(); } catch (e) {} finish(null); });
      req.on('error', function () { finish(null); });
    } catch (e) { finish(null); }
  });
}

// 当日金属价：管理员手工设定 > 当日数据库缓存 > 在线抓取（成功才写缓存）> 内置离线兜底
async function getLivePrice(opts) {
  opts = opts || {};
  const db = opts.db || null;
  if (db) { try { await hydrate(db, opts.downloadFile, false); } catch (e) {} }
  const data = loadPriceData();
  const day = dayKeyCN(opts.now);
  let manual = null;
  if (db) {
    try {
      const r = await db.collection('config').doc(PRICE_DOC).get();
      const d = r && r.data;
      if (d && d.date === day && (isFinite(Number(d.copper)) || isFinite(Number(d.lead)))) manual = d;
    } catch (e) { manual = null; }
  }
  const validNum = function (v) { return v !== null && v !== undefined && v !== '' && isFinite(Number(v)); };
  const fromManual = {
    copper: !!(manual && manual.mode === 'manual' && validNum(manual.copper)),
    lead: !!(manual && manual.mode === 'manual' && validNum(manual.lead)),
  };
  let copper = fromManual.copper ? Number(manual.copper) : null;
  let lead = fromManual.lead ? Number(manual.lead) : null;
  let srcCopper = fromManual.copper ? '管理员当日设定' : '';
  let srcLead = fromManual.lead ? '管理员当日设定' : '';
  let stale = false;

  // 非手工项：复用当日成功缓存（forceFetch=true 时跳过缓存强制在线刷新）
  if (!opts.forceFetch && manual) {
    if (!fromManual.copper && validNum(manual.copper)) { copper = Number(manual.copper); srcCopper = manual.sourceCopper || (day + ' 当日缓存'); }
    if (!fromManual.lead && validNum(manual.lead)) { lead = Number(manual.lead); srcLead = manual.sourceLead || (day + ' 当日缓存'); }
  }

  // 仍缺项在线抓取（只把成功抓到的结果落持久化文档，失败不落盘）
  if (!opts.noFetch && (copper === null || lead === null)) {
    // v1.8.135：抓取偶发超时 → 每个金属失败后重试一次；仍失败则优先沿用当日已抓到的缓存（不用旧离线价盖掉）
    const fetchOne = async function (metal, url) {
      let r = await fetchMetal(metal, url);
      if (!r || !r.price) { await new Promise(function (rs) { setTimeout(rs, 500); }); r = await fetchMetal(metal, url); }
      return r;
    };
    const tasks = [];
    tasks.push(copper !== null ? Promise.resolve(null) : fetchOne('1#铜', WORLD_METAL + 'copper'));
    tasks.push(lead !== null ? Promise.resolve(null) : fetchOne('1#铅', WORLD_METAL + 'lead'));
    const res = await Promise.all(tasks);
    const gotCopper = res[0], gotLead = res[1];
    if (gotCopper && gotCopper.price) { copper = gotCopper.price; srcCopper = gotCopper.source; }
    if (gotLead && gotLead.price) { lead = gotLead.price; srcLead = gotLead.source; }
    // 其中一项失败：若当日缓存里已有该项（当天真实抓到过的），沿用缓存而不是离线旧价
    if (copper === null && manual && validNum(manual.copper)) { copper = Number(manual.copper); srcCopper = manual.sourceCopper || (day + ' 当日缓存'); }
    if (lead === null && manual && validNum(manual.lead)) { lead = Number(manual.lead); srcLead = manual.sourceLead || (day + ' 当日缓存'); }
    if (gotCopper || gotLead) {
      if (db) {
        try {
          const rec = {
            date: day,
            copper: copper,
            copperRef: validNum(copper) ? roundK(copper) : null,
            lead: lead,
            leadBand: validNum(lead) ? bandOfLead(lead, data) : null,
            sourceCopper: srcCopper,
            sourceLead: srcLead,
            mode: 'auto',
            updatedAt: Date.now(),
          };
          // 保留当日自动维护标记（避免自动抓价写回时把 10:00 定时任务的痕迹清掉）
          ['autoCronDay', 'autoCronAt', 'productsAt', 'autoTryDay', 'autoTryAt', 'autoErr'].forEach(function (k) {
            if (manual && manual[k] !== undefined) rec[k] = manual[k];
          });
          await db.collection('config').doc(PRICE_DOC).set({ data: rec });
        } catch (e) {}
      }
    }
  }
  // 仍取不到 → 内置离线缓存兜底（标 stale，不假装今日实时价）
  if (copper === null && data.copperToday && validNum(data.copperToday.copper)) {
    copper = Number(data.copperToday.copper);
    srcCopper = (data.copperToday.date || '') + ' 离线缓存（未能在线刷新）';
    stale = true;
  }
  if (lead === null && data.leadToday && validNum(data.leadToday.lead)) {
    lead = Number(data.leadToday.lead);
    srcLead = (data.leadToday.date || '') + ' 离线缓存（未能在线刷新）';
    stale = true;
  }
  const copperRef = validNum(copper) ? roundK(copper) : null;
  const leadBand = validNum(lead) ? bandOfLead(lead, data) : null;
  const copperSheet = data.copper.sheets || [];
  const allTicks = [];
  copperSheet.forEach(function (s) { (s.ticks || []).forEach(function (t) { allTicks.push(t); }); });
  const cMin = allTicks.length ? Math.min.apply(null, allTicks) : 68000;
  const cMax = allTicks.length ? Math.max.apply(null, allTicks) : 120000;
  const bBands = data.battery.bands || [];
  return {
    ok: validNum(copper) || validNum(lead),
    date: day,
    copper: isFinite(Number(copper)) ? money(copper) : null,
    copperRef: copperRef,
    copperRange: cMin + '~' + cMax + '（按千四舍五入）',
    copperSource: srcCopper || '未取得',
    lead: isFinite(Number(lead)) ? money(lead) : null,
    leadBand: leadBand,
    leadBandLabel: bandLabel(leadBand, data),
    leadRange: (bBands.length ? bBands[0].low + '~' + bBands[bBands.length - 1].high : '14000~19999') + '（500 元/档）',
    leadSource: srcLead || '未取得',
    stale: stale,
    note: '铜缆按当日 1#铜价档联动；光缆固定牌价不打铜价档；蓄电池按当日 1#铅价档联动。对外报价只会返回工程商价。',
  };
}

// ── 铜缆 ────────────────────────────────────────────────────────────────────
function copperUnitPrice(m, ref, unit) {
  const key = String(ref);
  const row = m.prices && m.prices[key];
  const raw = row && row.engineer;
  if (raw === null || raw === undefined) return { price: null, note: '档位超范围' };
  const pu = m.price_unit || 'box';
  const meters = Number(m.meters) || 0;
  if (pu === 'meter') {
    if (unit === 'meter') return { price: money(raw), note: '原表每米价（' + (m.length || '按米') + '）' };
    if (meters) return { price: money(raw * meters), note: '整箱 ' + meters + '米（' + money(raw) + '×' + meters + '）' };
    return { price: null, note: '整箱待确认（原表每米价，卷长未标）' };
  }
  if (unit === 'box') return { price: money(raw), note: '整箱/卷（' + (m.length || '见参数') + '）' };
  if (meters) return { price: money(raw / meters), note: '每米（' + money(raw) + '÷' + meters + '米）' };
  return { price: null, note: '每米待确认（未标箱内米数）' };
}
function queryCopper(kw, live, unit) {
  const list = loadPriceData().copper.models || [];
  const q = canon(kw);
  const specHead = function (m) { return canon(String(m.spec || '').split(/\s+/)[0]); };
  let hits = [];
  if (q) {
    // ① 胜为型号精确 ② 规格精确（如 RVV2*1.0 → CRVV2100）③ 去符号归一精确
    hits = list.filter(function (m) { return canon(m.model) === q || specHead(m) === q; });
    if (!hits.length) {
      const qn = q.replace(/[*×xX]/g, '');
      if (qn.length >= 4) hits = list.filter(function (m) { return nodash(m.model) === qn || specHead(m).replace(/[*×xX]/g, '') === qn; });
    }
    // ④ 规格/参数整词包含（避免短型号子串误命中，如 RVV2*1.0 命中 CRVV2050）
    if (!hits.length && q.length >= 4) {
      const wantZr = q.indexOf('ZR') === 0;
      const low = String(kw || '').toLowerCase();
      hits = list.filter(function (m) {
        const cm = canon(m.model);
        const sh = specHead(m);
        const hit = (sh && (q.indexOf(sh) >= 0 || sh.indexOf(q) >= 0))
          || (cm.length >= 4 && q.indexOf(cm) >= 0)
          || (low.indexOf(String(m.spec || '').toLowerCase()) >= 0)
          || (low.indexOf(String(m.params || '').toLowerCase()) >= 0);
        return hit && (wantZr === (cm.indexOf('ZR') === 0));
      });
    }
  }
  const ref = live.copperRef;
  const items = hits.slice(0, 8).map(function (m) {
    const ts = Object.keys(m.prices || {}).map(Number).sort(function (a, b) { return a - b; });
    const up = copperUnitPrice(m, ref, unit);
    return {
      kind: '铜缆', model: m.model, spec: m.spec || '', length: m.length || '',
      price: up.price, priceUnit: unit === 'meter' ? '元/米' : (m.price_unit === 'meter' && unit !== 'box' ? '元/米' : '元/箱/卷'),
      note: up.note === '档位超范围'
        ? '铜价档 ' + ref + ' 超出该表范围 ' + (ts[0] || '') + '~' + (ts[ts.length - 1] || '') + ' → 待确认，不外推'
        : up.note,
      copperRef: ref,
      params: String(m.params || '').slice(0, 160),
    };
  });
  return { found: hits.length, items: items, copper: live.copper, copperRef: ref, copperRange: live.copperRange };
}

// ── 光缆（固定牌价） ────────────────────────────────────────────────────────
function fiberPerMeter(m, tier) {
  const key = tier === 'engineer' ? 'engineer_meter' : 'dealer_meter';
  if (m.price_unit === 'meter') return { price: m.engineer, note: '原表每米价' };
  if (m[key] !== null && m[key] !== undefined) return { price: m[key], note: '原表单米价' };
  const raw = m.engineer, meters = Number(m.meters) || 0;
  if (raw === null || raw === undefined || !meters) return { price: null, note: '每卷米数未标' };
  return { price: money(raw / meters), note: raw + '÷' + meters + '米' };
}
function fiberResolve(kw, list) {
  const k = canon(kw), kn = nodash(kw);
  let hits = list.filter(function (m) {
    const mn = nodash(m.model);
    return mn === kn || mn === 'B' + kn || 'B' + mn === kn;
  });
  if (hits.length) return hits;
  const ku = k.charAt(0) === 'B' ? k.slice(1) : k;
  const series = [];
  list.forEach(function (m) { if (m.category === '室外' && m.series && series.indexOf(String(m.series).replace(/^B/, '')) < 0) series.push(String(m.series).replace(/^B/, '')); });
  series.sort(function (a, b) { return b.length - a.length; });
  for (let i = 0; i < series.length; i++) {
    const s = series[i];
    if (ku.indexOf(s) === 0) {
      const rest = ku.slice(s.length);
      const mo = /^-?(\d+)(?:芯|C)?/.exec(rest);
      if (mo) {
        const cores = Number(mo[1]);
        const km = /(\d)KM/.exec(rest);
        hits = list.filter(function (m) {
          return m.category === '室外' && String(m.series || '').replace(/^B/, '') === s
            && Number(m.cores) === cores && (!km || String(m.model).toUpperCase().indexOf('-' + km[1] + 'KM') >= 0);
        });
        if (hits.length) return hits;
      }
    }
  }
  const words = String(kw || '').trim().split(/\s+/).filter(Boolean);
  return list.filter(function (m) {
    const blob = [m.model, m.name, m.params, m.series, m.standard, m.flame, m.category, m.mode, m.bill_spec].join(' ').toUpperCase();
    return words.every(function (w) { return blob.indexOf(String(w).toUpperCase()) >= 0; });
  }).slice(0, 8);
}
function queryFiber(kw, unit) {
  const list = loadPriceData().fiber.models || [];
  const hits = fiberResolve(kw || '', list);
  const items = hits.slice(0, 8).map(function (m) {
    let price, priceUnit, note;
    if (m.price_unit === 'box' && unit === 'meter') {
      const pm = fiberPerMeter(m, 'engineer');
      price = pm.price; priceUnit = '元/米'; note = pm.note;
    } else if (m.price_unit === 'box') {
      price = m.engineer; priceUnit = '元/轴';
      note = (m.meters ? m.meters + '米/轴；' : '') + (function () { const pm = fiberPerMeter(m, 'engineer'); return pm.price != null ? '折 ' + pm.price + ' 元/米（' + pm.note + '）' : ''; })();
    } else {
      price = m.engineer; priceUnit = '元/米'; note = '原表每米价';
      if (unit === 'box' && m.meters) { price = money(m.engineer * m.meters); priceUnit = '元/轴'; note = '按 ' + m.meters + ' 米/轴折算'; }
    }
    return {
      kind: '光缆', model: m.model, name: String(m.name || '').slice(0, 90),
      sheet: m.sheet || '', category: m.category || '', flame: m.flame || '',
      price: price, priceUnit: priceUnit, note: note,
      params: String(m.params || '').slice(0, 160),
    };
  });
  return { found: hits.length, items: items, note: '光缆固定牌价，不随铜价档浮动' };
}

// ── 力锐斯蓄电池（1#铅价档） ────────────────────────────────────────────────
function parseBatteryQuery(kw) {
  const s = String(kw || '').trim().toUpperCase();
  const cap = /(\d+(?:\.\d+)?)\s*AH/.exec(s);
  const model = /MF[\w\-]*\d+[A-Z]?(?:-\d+)?/.exec(s);
  return { model: model ? model[0] : '', capacity: cap ? Number(cap[1]) : null, text: s };
}
function queryBattery(kw, live) {
  const db = loadPriceData();
  const list = db.battery.models || [];
  const pq = parseBatteryQuery(kw);
  const band = live.leadBand;
  let hits = list.filter(function (m) {
    if (pq.model && String(m.model).toUpperCase() !== pq.model) return false;
    if (pq.capacity !== null && Number(m.capacity) !== pq.capacity) return false;
    if (!pq.model && pq.capacity === null && pq.text && pq.text.indexOf(String(m.model).toUpperCase()) < 0 && pq.text.indexOf(String(m.capacity) + 'AH') < 0) return false;
    return true;
  });
  if (!hits.length && pq.text) {
    hits = list.filter(function (m) { return pq.text.indexOf(String(m.model).toUpperCase()) >= 0; });
  }
  const items = hits.slice(0, 8).map(function (m) {
    const pv = band === null ? null : (m.prices && m.prices[String(band)] ? m.prices[String(band)].engineer : null);
    return {
      kind: '蓄电池', model: m.model, capacity: m.capacity + 'Ah', code: m.code || '',
      case: m.case || '', size: m.size || '', warranty: m.warranty || '', weight: m.weight,
      // v1.8.137：电池价格取整数（四舍五入，不留小数点）
      price: pv === null || pv === undefined ? null : Math.round(Number(pv)),
      priceUnit: '元/只',
      note: band === null
        ? '铅价 ' + live.lead + ' 超出表范围 ' + live.leadRange + ' → 待确认，不外推'
        : (pv === null || pv === undefined ? '该档无价' : '1#铅价档 ' + band + '（' + live.leadBandLabel + '）'),
      leadBand: band,
    };
  });
  return { found: hits.length, items: items, lead: live.lead, leadBand: band, leadBandLabel: live.leadBandLabel };
}

function detectKind(kw, explicit) {
  const k = canon(explicit || '');
  if (k === 'COPPER' || k === '铜缆' || k === '网线') return 'copper';
  if (k === 'FIBER' || k === '光缆') return 'fiber';
  if (k === 'BATTERY' || k === '蓄电池' || k === '电池') return 'battery';
  const s = String(kw || '').toUpperCase();
  if (/MF\d+.*(?:AH|12)|蓄电池|铅酸/.test(s)) return 'battery';
  if (/GY|GJ|BGY|BGJ|皮线|光缆|OS2|OM[1-4]/.test(s)) return 'fiber';
  if (/RVV|AVVR|UTP|CAT5|CAT6|CSC\d|ZR-RVV|RVS|RVVSP|网线|铜缆|\d*\*\d/.test(s)) return 'copper';
  return '';
}

// 统一查价入口（对外一律只返回工程商价，不泄露经销商内部核算价）
async function queryDynamicPrice(args, opts) {
  args = args || {};
  opts = opts || {};
  // 已带 live（同请求先调过 getLivePrice）时无需再读 meta；实时价入口已负责加载上传价表覆盖
  if (opts.db && !opts.live) { try { await hydrate(opts.db, opts.downloadFile, false); } catch (e) {} }
  const data = loadPriceData();
  const kw = String(args.keyword || args.model || '').trim().slice(0, 80);
  const kind = detectKind(kw, args.kind);
  if (!kind) return { ok: false, error: '未能识别价库类别，请给出型号或指定 kind=copper/fiber/battery' };
  const unit = args.unit === 'meter' ? 'meter' : 'box';
  const live = args.live || opts.live || await getLivePrice(opts);
  let r;
  if (kind === 'copper') r = queryCopper(kw, live, unit);
  else if (kind === 'fiber') r = queryFiber(kw, unit);
  else r = queryBattery(kw, live);
  return Object.assign({ ok: true, kind: kind, keyword: kw, unit: unit, tier: '工程商价', priceDataVersion: '2026-12-30' }, r);
}

function stats() {
  const d = loadPriceData();
  return {
    copperModels: (d.copper.models || []).length,
    fiberModels: (d.fiber.models || []).length,
    batteryModels: (d.battery.models || []).length,
    batterySeries: (d.battery.series || []).length,
    copperBands: (d.copper.sheets || []).length,
    leadBands: (d.battery.bands || []).length,
    copperToday: d.copperToday,
    leadToday: d.leadToday,
  };
}

module.exports = {
  createDynamicPrice: function (db, downloadFile) {
    return {
      getLivePrice: function (o) { return getLivePrice(Object.assign({ db: db, downloadFile: downloadFile }, o || {})); },
      queryDynamicPrice: function (a, o) { return queryDynamicPrice(a, Object.assign({ db: db, downloadFile: downloadFile }, o || {})); },
      stats: stats,
      hydrate: function (o) { return hydrate(db, downloadFile, !!(o && o.force)); },
      resetOverrideCache: resetOverrideCache,
      // v1.8.143-fix：★ 补齐调用方用到但此前缺失的纯函数 —— aiConfig livePriceStatus 调 dayKeyCN、
      //   livePriceSet 调 loadPriceData/roundK/bandOfLead，之前不在返回对象里 → TypeError →
      //   「系统维护」面板的动态价状态接口必挂（刷新成功也显示「今日尚未取价」）。注意 bandOfLead /
      //   roundK 是无状态纯函数，挂到工厂对象上不影响 db/downloadFile 闭包。
      dayKeyCN: dayKeyCN,
      loadPriceData: loadPriceData,
      roundK: roundK,
      bandOfLead: bandOfLead,
      money: money,
    };
  },
  hydrate: hydrate,
  resetOverrideCache: resetOverrideCache,
  getLivePrice: getLivePrice,
  queryDynamicPrice: queryDynamicPrice,
  loadPriceData: loadPriceData,
  stats: stats,
  roundK: roundK,
  bandOfLead: bandOfLead,
  dayKeyCN: dayKeyCN,
  _test: { queryCopper: queryCopper, queryFiber: queryFiber, queryBattery: queryBattery, fiberResolve: fiberResolve, parseBatteryQuery: parseBatteryQuery, detectKind: detectKind, copperUnitPrice: copperUnitPrice, money: money },
};
