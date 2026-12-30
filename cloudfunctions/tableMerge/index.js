// cloudfunctions/tableMerge/index.js
// v1.8.128：原表增补（原表 + 我们的品牌/型号/参数/数量）改在云函数服务端生成 ——
//   小程序端不再依赖 SheetJS 表格引擎（不用加载 881KB 库，也不跨分包），客户端只下载并 openDocument。
const cloud = require('wx-server-sdk');
const XLSX = require('xlsx');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

// 清单项的参数列文本（客户端已传预拼好的 param 时直接用）
function paramOf(it) {
  if (!it) return '';
  if (typeof it.param === 'string' && it.param.trim()) return it.param.trim();
  const p = it.params;
  if (typeof p === 'string' && p.trim()) return p.trim();
  if (Array.isArray(p) && p.length) {
    return p.map(function (x) {
      if (!x) return '';
      if (typeof x === 'string') return x.trim();
      const l = String(x.label || x.name || '').trim();
      const v = String(x.value || '').trim();
      if (l && v) return l + ':' + v;
      return l || v;
    }).filter(Boolean).join('；');
  }
  return String(it.summary || '').trim();
}

function appendOurCols(aoa, items) {
  aoa = (aoa || []).map(function (r) { return (r || []).slice(); });
  if (!aoa.length) return { aoa: aoa, headIdx: 0, baseW: 0, changed: 0, head: [] };
  let headIdx = -1;
  for (let hi = 0; hi < Math.min(aoa.length, 6); hi++) {
    if ((aoa[hi] || []).some(function (h) { return /型号|品牌|名称|项目名称|规格/i.test(String(h || '')); })) { headIdx = hi; break; }
  }
  if (headIdx < 0) headIdx = 0;
  const head = (aoa[headIdx] || []).map(function (h) { return String(h || ''); });
  let baseW = head.length;
  for (let ri = 0; ri < aoa.length; ri++) { if ((aoa[ri] || []).length > baseW) baseW = aoa[ri].length; }
  const idxModel = head.findIndex(function (h) { return /型号|规格型号|model/i.test(h); });
  const idxName = head.findIndex(function (h) { return /名称|品名|name/i.test(h); });
  const C_BRAND = baseW, C_MODEL = baseW + 1, C_PARAM = baseW + 2, C_QTY = baseW + 3;
  while (aoa[headIdx].length < baseW) aoa[headIdx].push('');
  aoa[headIdx][C_BRAND] = '我们的品牌';
  aoa[headIdx][C_MODEL] = '我们的型号';
  aoa[headIdx][C_PARAM] = '我们的参数';
  aoa[headIdx][C_QTY] = '我们的数量';
  // v1.8.111：数据行判定 —— 必须有「项目名称」+「工程量（数字）」，排除子表头（主材费/辅材费…）、小计/合计行
  const idxQtyCol = head.findIndex(function (h) { return /工程量|数量|qty/i.test(h); });
  const dataRows = [];
  for (let i = headIdx + 1; i < aoa.length; i++) {
    const row = aoa[i] || [];
    const nm = (idxName >= 0 ? String(row[idxName] || '') : '').trim();
    if (!nm) continue;
    if (/小计|合计|总计|备注|说明|主材费|辅材费|人工费|其他费/.test(nm)) continue;
    const qv = idxQtyCol >= 0 ? Number(String(row[idxQtyCol] == null ? '' : row[idxQtyCol]).replace(/[^0-9.]/g, '')) : NaN;
    if (!(isFinite(qv) && qv > 0)) continue;
    dataRows.push(i);
  }
  function findRow(it, k) {
    // v1.8.111：优先 origModel/origName 精确匹配（rowIndex 常被模型写成「数据第几行」或按 1 起算，容易错位一行）
    if (it.origModel && idxModel >= 0) {
      for (let i = headIdx + 1; i < aoa.length; i++) if (String(aoa[i][idxModel] || '').trim() === String(it.origModel).trim()) return i;
    }
    if (it.origName && idxName >= 0) {
      for (let i = headIdx + 1; i < aoa.length; i++) if (String(aoa[i][idxName] || '').trim() === String(it.origName).trim()) return i;
    }
    if (it.rowIndex != null) {
      const ri = Number(it.rowIndex);
      const candA = headIdx + ri, candB = ri - 1;
      if (candA < aoa.length && dataRows.indexOf(candA) >= 0) return candA;
      if (candB > headIdx && candB < aoa.length && dataRows.indexOf(candB) >= 0) return candB;
    }
    return dataRows[k] != null ? dataRows[k] : -1;
  }
  const idxQty = head.findIndex(function (h) { return /工程量|数量|qty/i.test(h); });
  let changed = 0;
  const used = {};
  (items || []).forEach(function (it, k) {
    if (!it || it.matched === false) return;
    let r = findRow(it, k);
    if (r < 0 || r >= aoa.length) return;
    if (used[r]) {
      let alt = -1;
      for (let i = r + 1; i < aoa.length; i++) { if (!used[i] && (aoa[i] || []).some(function (c) { return String(c == null ? '' : c).trim() !== ''; })) { alt = i; break; } }
      if (alt < 0) return;
      r = alt;
    }
    used[r] = true;
    const row = (aoa[r] || []).slice();
    while (row.length <= C_QTY) row.push('');
    row[C_BRAND] = it.brand || '';
    row[C_MODEL] = it.model || '';
    row[C_PARAM] = paramOf(it) || it.summary || '';
    // v1.8.111：★ 我们的数量以「原表该行工程量」为准（原表有值就用原表值，保证与原表工程量一致；原表空才用清单 qty）
    let oq = idxQty >= 0 ? row[idxQty] : '';
    const oqNum = Number(String(oq == null ? '' : oq).replace(/[^0-9.]/g, ''));
    if (isFinite(oqNum) && oqNum > 0) oq = oqNum;
    else if (it.origQty != null && Number(it.origQty) > 0) oq = Number(it.origQty);
    else oq = it.qty || 1;
    row[C_QTY] = oq;
    aoa[r] = row;
    changed++;
  });
  // v1.8.111：★ 缺项 —— 原表数据行（非小计/非备注行）里没有任何「我们的型号」的行
  const missing = [];
  dataRows.forEach(function (i) {
    if (used[i]) return;
    const row = aoa[i] || [];
    const name = (idxName >= 0 ? String(row[idxName] || '') : '').trim() || ('第 ' + (i + 1) + ' 行');
    missing.push({ rowNo: i + 1, name: name, qty: idxQty >= 0 ? String(row[idxQty] == null ? '' : row[idxQty]) : '' });
  });
  return { aoa: aoa, headIdx: headIdx, baseW: baseW, changed: changed, head: head, C_BRAND: C_BRAND, C_MODEL: C_MODEL, C_PARAM: C_PARAM, C_QTY: C_QTY, missing: missing };
}


exports.main = async (event) => {
  event = event || {};
  const fileID = event.fileID;
  const items = Array.isArray(event.items) ? event.items : [];
  const origName = String(event.name || '').trim();
  if (!fileID) return { success: false, errMsg: '缺少原表 fileID' };
  if (!items.length) return { success: false, errMsg: '清单为空' };
  try {
    const dl = await cloud.downloadFile({ fileID: fileID });
    const buf = dl && dl.fileContent;
    if (!buf || !buf.length) return { success: false, errMsg: '原表下载为空（文件可能已过期）' };
    const wb = XLSX.read(buf, { type: 'buffer' });
    const wsName = wb.SheetNames[0];
    const ws = wb.Sheets[wsName];
    if (!ws) return { success: false, errMsg: '原表没有工作表' };
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
    if (!aoa.length) return { success: false, errMsg: '原表为空' };
    const res = appendOurCols(aoa, items);
    const nws = XLSX.utils.aoa_to_sheet(res.aoa);
    const cols = (ws['!cols'] || []).slice();
    [res.C_BRAND, res.C_MODEL, res.C_PARAM, res.C_QTY].forEach(function (c) {
      let w = 8;
      for (let i = res.headIdx; i < res.aoa.length; i++) {
        const v = String((res.aoa[i] || [])[c] == null ? '' : res.aoa[i][c]);
        let l = 0; for (let j = 0; j < v.length; j++) l += v.charCodeAt(j) > 255 ? 2 : 1;
        if (l > w) w = l;
      }
      cols[c] = { wch: Math.min(w + 2, 48) };
    });
    nws['!cols'] = cols;
    const nwb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(nwb, nws, wsName || 'Sheet1');
    const out = XLSX.write(nwb, { type: 'buffer', bookType: 'xlsx' });
    const base = (origName || '原表').replace(/\.(xlsx?|csv)$/i, '');
    const cloudPath = 'ai/tableMerge/' + Date.now() + '_' + Math.floor(Math.random() * 1e6) + '.xlsx';
    const up = await cloud.uploadFile({ cloudPath: cloudPath, fileContent: out });
    return {
      success: true,
      fileID: up.fileID,
      changed: res.changed,
      totalRows: res.aoa.length,
      missing: (res.missing || []).map(function (m) { return { rowNo: m.rowNo, name: m.name, qty: m.qty }; }),
      outName: base + '_已增补我们的型号.xlsx'
    };
  } catch (e) {
    return { success: false, errMsg: String((e && e.message) || e).slice(0, 160) };
  }
};

exports._test = { appendOurCols: appendOurCols, paramOf: paramOf };
