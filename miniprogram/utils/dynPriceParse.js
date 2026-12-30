// miniprogram/utils/dynPriceParse.js
// v1.8.135：后台「系统维护 → 上传价表」用 —— 把供应商原始《胜为铜缆报价表》《力锐斯蓄电池报价表》
// 解析成与云函数内置动态价库一致的结构（铜缆：models[].prices[tick]={dealer,engineer}；
// 蓄电池：models[].prices[leadBand]={engineer,dealer}）。
// 只做结构解析与校验，不猜价格：识别不到的表格/行一律跳过并计数，由页面提示。
function numOf(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const s = String(v).replace(/[,，¥￥\s]/g, '');
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return isFinite(n) ? n : null;
}
function strOf(v) { return String(v === null || v === undefined ? '' : v).trim(); }
function money2(v) { return v === null || v === undefined ? null : Math.round(Number(v) * 100) / 100; }

// ── 胜为铜缆报价表（多 sheet，每个 sheet 是一张「铜价档 → 经销商价/工程商价」表）──
function parseCopperWorkbook(wb, XLSX, fileName) {
  const sheets = [];
  const models = [];
  const used = {};
  let skipped = 0;
  (wb.SheetNames || []).forEach(function (sn) {
    const ws = wb.Sheets[sn];
    if (!ws) return;
    let aoa = [];
    try { aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }); } catch (e) { return; }
    if (!aoa || !aoa.length) return;
    // 表头行 = 同时含「>=3 个铜价档数值（30000~500000）」的那一行
    let hr = -1;
    let tickCols = null;
    for (let i = 0; i < Math.min(aoa.length, 8); i++) {
      const row = aoa[i] || [];
      const tc = {};
      row.forEach(function (v, c) {
        const n = numOf(v);
        if (n !== null && n >= 30000 && n <= 500000) tc[String(Math.round(n))] = c;
      });
      if (Object.keys(tc).length >= 3) { hr = i; tickCols = tc; break; }
    }
    if (hr < 0) { skipped++; return; }
    const hrow = aoa[hr] || [];
    const lrow = aoa[hr + 1] || [];
    let modelCol = -1, specCol = -1, lenCol = -1, paramCol = -1, nameCol = -1;
    hrow.forEach(function (v, c) {
      const s = strOf(v).replace(/\s+/g, '');
      if (!s) return;
      if (/单价调整|调整金额/.test(s)) return;
      if (modelCol < 0 && /型号/.test(s)) { modelCol = c; return; }
      if (specCol < 0 && /规格/.test(s) && !/型号/.test(s)) { specCol = c; return; }
      if (nameCol < 0 && /商品名称|^名称$/.test(s)) { nameCol = c; return; }
      if (lenCol < 0 && /长度/.test(s)) { lenCol = c; return; }
      if (paramCol < 0 && /参数/.test(s)) { paramCol = c; return; }
    });
    if (modelCol < 0) { skipped++; return; }
    // 每个价位列：左列「经销商价」右列「工程商价」
    const ticks = Object.keys(tickCols).map(Number).sort(function (a, b) { return a - b; });
    const tickDefs = [];
    const sheetTickCols = {};
    ticks.forEach(function (t) {
      const c = tickCols[String(t)];
      const a = strOf(lrow[c]);
      const b = strOf(lrow[c + 1]);
      if (/经销/.test(a) && /工程/.test(b)) {
        tickDefs.push({ tick: t, dealerCol: c, engCol: c + 1 });
        sheetTickCols[String(t)] = c;
      }
    });
    if (!tickDefs.length) { skipped++; return; }
    const title = strOf((aoa[0] && aoa[0][0]) || sn) || sn;
    sheets.push({ name: sn, title: title, ticks: tickDefs.map(function (x) { return x.tick; }), tick_cols: sheetTickCols, model_col: modelCol });
    for (let r = hr + 2; r < aoa.length; r++) {
      const row = aoa[r] || [];
      const model = strOf(row[modelCol]);
      if (!model) continue;
      if (/^(合计|小计|备注|说明|注[:：]?)/.test(model)) continue;
      if (/^(型号|型号规格|序号|产品型号|规格型号)$/.test(model)) continue;   // 中间重复的小表头行
      if (used[model]) { skipped++; continue; }   // 型号全局唯一（与商品库/价库口径一致）
      const prices = {};
      tickDefs.forEach(function (td) {
        const d = numOf(row[td.dealerCol]);
        const e = numOf(row[td.engCol]);
        if (d === null && e === null) return;
        prices[String(td.tick)] = { dealer: money2(d), engineer: money2(e) };
      });
      if (!Object.keys(prices).length) { skipped++; continue; }
      let length = strOf(lenCol >= 0 ? row[lenCol] : '');
      const spec = strOf((specCol >= 0 ? row[specCol] : '') || (nameCol >= 0 ? row[nameCol] : ''));
      const params = strOf(paramCol >= 0 ? row[paramCol] : '');
      // RVS/RVVSP 两张表没有「长度」列：原表口径就是 200 米/卷（与内置价库一致）
      const isBoxSheet = /^RVS|^RVVSP/i.test(sn);
      if (!length && isBoxSheet) length = '200米/卷';
      const mm = /(\d+(?:\.\d+)?)\s*米/.exec(length);
      let meters = mm ? Number(mm[1]) : null;
      const price_unit = isBoxSheet || /米/.test(length) ? 'box' : 'meter';
      models.push({
        model: model, sheet: sn, row: r + 1, spec: spec, length: length, meters: meters,
        price_unit: price_unit, params: params, adj_per_1000: null, prices: prices
      });
      used[model] = 1;
    }
  });
  return { ok: models.length > 0, data: { source: fileName || '', sheets: sheets, models: models }, models: models.length, sheets: sheets.length, skipped: skipped };
}

// ── 力锐斯蓄电池报价表（经销商报价表 + 工程商报价表，按铅价区间分列）──
function parseBatteryWorkbook(wb, XLSX, fileName) {
  const tables = {};
  let bands = [];
  (wb.SheetNames || []).forEach(function (sn) {
    const ws = wb.Sheets[sn];
    if (!ws) return;
    let aoa = [];
    try { aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }); } catch (e) { return; }
    if (!aoa || !aoa.length) return;
    let hr = -1;
    for (let i = 0; i < Math.min(aoa.length, 8); i++) {
      const joined = (aoa[i] || []).map(function (v) { return strOf(v); }).join('|');
      if (/型号/.test(joined) && /容量/.test(joined) && /14000\s*-\s*1?4499/.test(joined)) { hr = i; break; }
    }
    if (hr < 0) return;
    const hrow = aoa[hr] || [];
    let modelCol = 1, optCol = 2, capCol = 3, caseCol = 4, codeCol = 5, sizeCol = 6, warCol = 7, wtCol = 8;
    const bandCols = {};
    const myBands = [];
    hrow.forEach(function (v, c) {
      const s = strOf(v).replace(/\s+/g, '');
      if (/^序号$/.test(s)) return;
      if (/^型号$/.test(s)) { modelCol = c; return; }
      if (/可选容量/.test(s)) { optCol = c; return; }
      if (/^容量/.test(s)) { capCol = c; return; }
      if (/外壳/.test(s)) { caseCol = c; return; }
      if (/规格编号/.test(s)) { codeCol = c; return; }
      if (/尺寸/.test(s)) { sizeCol = c; return; }
      if (/质保/.test(s)) { warCol = c; return; }
      if (/重量/.test(s)) { wtCol = c; return; }
      const bm = /(\d{4,6})\s*[-~—－]\s*(\d{4,6})/.exec(s);
      if (bm) {
        const low = Number(bm[1]), high = Number(bm[2]);
        bandCols[String(low)] = c;
        myBands.push({ low: low, high: high, label: low + '-' + high });
      }
    });
    if (!myBands.length) return;
    const title = strOf((aoa[0] && aoa[0][0]) || '');
    const isDealer = /经销/.test(title) || /经销/.test(sn);
    const isEng = /工程/.test(title) || /工程/.test(sn);
    if (!isDealer && !isEng) return;
    if (!bands.length) bands = myBands;
    const rows = [];
    let last = {};
    for (let r = hr + 1; r < aoa.length; r++) {
      const row = aoa[r] || [];
      const mv = strOf(row[modelCol]);
      const cap = numOf(row[capCol]);
      if (mv) {
        last = {
          model: mv, opt: strOf(row[optCol]), caseName: strOf(row[caseCol]), code: strOf(row[codeCol]),
          size: strOf(row[sizeCol]), warranty: strOf(row[warCol]), weight: numOf(row[wtCol]), seq: numOf(row[modelCol - 1])
        };
      }
      if (cap === null) continue;
      if (!last.model) continue;
      const prices = {};
      myBands.forEach(function (b) {
        const col = bandCols[String(b.low)];
        const v = numOf(row[col]);
        if (v !== null) prices[String(b.low)] = v;
      });
      rows.push(Object.assign({}, last, { capacity: cap, prices: prices }));
    }
    tables[isEng ? 'eng' : 'dealer'] = rows;
  });
  if (!tables.dealer && !tables.eng) return { ok: false, data: null, models: 0, bands: 0, error: '未识别到蓄电池报价表（需含「型号 / 容量 / 14000-14499」表头）' };
  const map = {};
  const order = [];
  function take(kind) {
    (tables[kind] || []).forEach(function (row) {
      const key = row.model + '|' + row.capacity;
      if (!map[key]) {
        map[key] = {
          seq: row.seq || 0, model: row.model, capacity: row.capacity, capacity_list: row.opt || String(row.capacity),
          case: row.caseName, code: row.code, size: row.size, warranty: row.warranty, weight: row.weight, prices: {}
        };
        order.push(key);
      }
      const m = map[key];
      Object.keys(row.prices).forEach(function (band) {
        if (!m.prices[band]) m.prices[band] = { engineer: null, dealer: null };
        m.prices[band][kind === 'eng' ? 'engineer' : 'dealer'] = money2(row.prices[band]);
      });
    });
  }
  take('dealer');
  take('eng');
  const models = order.map(function (k) { return map[k]; }).filter(function (m) { return m.model && m.capacity; });
  // 某一侧缺价时用另一侧兜底（保证两个档都有值，不出现 null 参与比价）
  models.forEach(function (m) {
    Object.keys(m.prices).forEach(function (band) {
      const p = m.prices[band];
      if (p.engineer === null && p.dealer !== null) p.engineer = p.dealer;
      if (p.dealer === null && p.engineer !== null) p.dealer = p.engineer;
    });
  });
  // series（按型号汇总可选容量）
  const seriesMap = {};
  const series = [];
  models.forEach(function (m) {
    if (!seriesMap[m.model]) {
      seriesMap[m.model] = { seq: m.seq || series.length + 1, model: m.model, capacities: m.capacity_list, capacity_values: [], case: m.case, size: m.size, warranty: m.warranty };
      series.push(seriesMap[m.model]);
    }
    seriesMap[m.model].capacity_values.push(m.capacity);
  });
  const d = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return {
    ok: models.length > 0 && bands.length > 0,
    data: { source: fileName || '', brand: '力锐斯', category: '蓄电池', source_date: d, unit: '元/只', band_width: 500, bands: bands, series: series, models: models },
    models: models.length, series: series.length, bands: bands.length,
    error: models.length ? '' : '未解析到蓄电池型号行'
  };
}

module.exports = { parseCopperWorkbook: parseCopperWorkbook, parseBatteryWorkbook: parseBatteryWorkbook };
