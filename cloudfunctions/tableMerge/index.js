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
  // v1.8.133：★ 行锚点一对一打分匹配 —— 修复「新增产品列没对应原表原行」。
  //   旧实现把 rowIndex 当 Excel 物理行偏移（headIdx + rowIndex），原表在表头与数据之间有
  //   「主材费/辅材费」子表头时整体错位一行；冲突时又顺延到任意非空行，导致串位。
  //   现在先从 AOA 解析出结构化数据行（序号/名称/特征描述/品牌/型号/单位/工程量），
  //   再用 aiChat 下发的确定性锚点多信号打分、强锚定优先、一对一分配，冲突不顺延。
  // v1.8.140：★ 配套件不再抢占原表行 —— 实证：原表只有「熔纤盘」相关行，AI 清单按组合选型
  //   多给了配套件（ABS 熔纤盘要搭配 ODF 空箱），零真实锚点的项靠「纯顺序分 6 分」也能过
  //   旧 floor，被硬塞到下一个原表行上，把后面所有行的「我们的列」全部顶错。
  //   现在：① 名称/型号做关键词相似度加分；② 无任何真实信号（名称/序号/行号佐证/型号/
  //   特征/工程量相等）的项一律不落行，判为「原表无对应行」→ 以【补充】行追加到表尾。
  const cellText = function (v) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); };
  const posNum = function (v) { const n = Number(String(v == null ? '' : v).replace(/[^0-9.]/g, '')); return isFinite(n) && n > 0 ? n : 0; };
  const normKey = function (s) { return cellText(s).toLowerCase().replace(/[\s()（）*×·\-_/]/g, ''); };
  // v1.8.140：名称关键词相似度 —— 取中文 2-gram 与字母数字段，剔除通用施工词后比交集；
  //   「ABS熔纤盘」vs「光纤熔纤盘安装」→ 命中 熔纤/纤盘；「ODF空箱」vs「光纤熔纤盘安装」→ 0 命中
  const STOP_RE = /^(安装|敷设|布放|布线|调试|测试|施工|工程|系统|项目|材料|辅材|配件|敷设|以及|综合)$/;
  const tokensOf = function (s) {
    const segs = String(s || '').match(/[A-Za-z0-9]+|[\u4e00-\u9fa5]{2,}/g) || [];
    const out = [];
    segs.forEach(function (seg) {
      if (/^[A-Za-z0-9]+$/.test(seg)) { out.push(seg.toLowerCase()); return; }
      for (let i = 0; i + 1 < seg.length; i++) out.push(seg.slice(i, i + 2));
    });
    return out.filter(function (t) { return t && !STOP_RE.test(t); });
  };
  const nameSimScore = function (a, b) {
    const ta = tokensOf(a), tb = tokensOf(b);
    if (!ta.length || !tb.length) return 0;
    const seen = {};
    tb.forEach(function (t) { seen[t] = true; });
    const hit = {};
    let n = 0;
    ta.forEach(function (t) { if (seen[t] && !hit[t]) { hit[t] = true; n++; } });
    return n;
  };
  const findCol = function (head, re, ex) {
    for (let i = 0; i < head.length; i++) if (re.test(head[i]) && !(ex && ex.test(head[i]))) return i;
    return -1;
  };

  aoa = (aoa || []).map(function (r) { return (r || []).slice(); });
  if (!aoa.length) return { aoa: aoa, headIdx: 0, baseW: 0, changed: 0, head: [], missing: [], unmatched: 0 };
  let headIdx = -1;
  // v1.8.140：★ 表头行识别加固 —— 标题行「XX弱电工程工程量清单」含「工程量」被误判成表头，
  //   真表头没识别到 → 数据行全解析不出来 → 我们的四列全空（「没有对应到原行」的主因）。
  //   现在：取前 10 行里「表头关键词命中数最多」的行，且至少命中 2 个不同关键词才认定。
  let headHits = -1;
  const HEAD_RE = /序号|项目名称|品名|设备名称|名称|特征描述|项目特征|规格|型号|品牌|单位|工程量|数量|no\.?|name|spec|qty|unit/i;
  for (let hi = 0; hi < Math.min(aoa.length, 10); hi++) {
    const hits = (aoa[hi] || []).filter(function (h) { return HEAD_RE.test(String(h || '')); }).length;
    if (hits >= 2 && hits > headHits) { headHits = hits; headIdx = hi; }
  }
  if (headIdx < 0) {
    for (let hi = 0; hi < Math.min(aoa.length, 6); hi++) {
      if ((aoa[hi] || []).some(function (h) { return /型号|品牌|名称|项目名称|规格|序号|工程量/i.test(String(h || '')); })) { headIdx = hi; break; }
    }
  }
  if (headIdx < 0) headIdx = 0;
  const head = (aoa[headIdx] || []).map(function (h) { return String(h || ''); });
  let baseW = head.length;
  for (let ri = 0; ri < aoa.length; ri++) { if ((aoa[ri] || []).length > baseW) baseW = aoa[ri].length; }
  const idxSeq = findCol(head, /^序号$|^序$|^no\.?$/i, /商品|产品/);
  const idxName = findCol(head, /项目名称|品名|设备名称|名称|name/i, /品牌|公司|单位|类别/);
  const idxDesc = findCol(head, /特征描述|项目特征|规格参数|描述|参数|spec/i, /名称/);
  const idxBrand = findCol(head, /投标品牌|品牌|brand/i, /名称/);
  const idxModel = findCol(head, /投标型号|规格型号|型号|model/i, /品牌/);
  const idxUnit = findCol(head, /^单位$|计量单位|unit/i, /名称/);
  const idxQty = findCol(head, /工程量|工程数量|数量|qty/i, /单价|合价|合计|金额/);
  const C_BRAND = baseW, C_MODEL = baseW + 1, C_PARAM = baseW + 2, C_QTY = baseW + 3;
  while (aoa[headIdx].length < baseW) aoa[headIdx].push('');
  aoa[headIdx][C_BRAND] = '我们的品牌';
  aoa[headIdx][C_MODEL] = '我们的型号';
  aoa[headIdx][C_PARAM] = '我们的参数';
  aoa[headIdx][C_QTY] = '我们的数量';
  // v1.8.111：数据行判定 —— 必须有「项目名称」+「工程量（数字）」，排除子表头（主材费/辅材费…）、小计/合计行
  const dataRows = [];
  for (let i = headIdx + 1; i < aoa.length; i++) {
    const row = aoa[i] || [];
    const nm = idxName >= 0 ? cellText(row[idxName]) : '';
    if (!nm) continue;
    if (/小计|合计|总计|备注|说明|主材费|辅材费|人工费|其他费/.test(nm)) continue;
    let qty = idxQty >= 0 ? posNum(row[idxQty]) : 0;
    if (!qty && idxUnit >= 0) {
      for (let k = idxUnit + 1; k < Math.min(row.length, idxUnit + 4); k++) {
        const n = posNum(row[k]);
        if (n) { qty = n; break; }
      }
    }
    if (!(qty > 0)) continue;
    dataRows.push({
      idx: i,
      seq: idxSeq >= 0 ? posNum(row[idxSeq]) : 0,
      name: nm,
      desc: idxDesc >= 0 ? cellText(row[idxDesc]).slice(0, 120) : '',
      brand: idxBrand >= 0 ? cellText(row[idxBrand]) : '',
      model: idxModel >= 0 ? cellText(row[idxModel]) : '',
      unit: idxUnit >= 0 ? cellText(row[idxUnit]) : '',
      qty: qty
    });
  }
  function scoreOf(it, d, k) {
    let sc = 0;
    const rn = Number(it.origRowNo);
    const nameHit = !!(it.origName && cellText(it.origName) === d.name);
    const seqHit = !!(it.origSeq != null && Number(it.origSeq) > 0 && d.seq > 0 && Number(it.origSeq) === d.seq);
    const descPre = cellText(it.origDesc || '').slice(0, 16);
    const descHit = !!(descPre && d.desc && d.desc.indexOf(descPre) === 0);
    // 行号必须被项目名称/序号/描述/工程量之一佐证才采信，避免原表空行导致行号偏 1 时误锚
    if (isFinite(rn) && rn >= 1 && d.idx + 1 === rn && (nameHit || seqHit || descHit || Number(it.origQty) === d.qty)) sc += 100;
    else if (isFinite(rn) && rn >= 1 && Math.abs((d.idx + 1) - rn) <= 1) sc += 2;
    if (seqHit) sc += 40;
    if (nameHit) sc += 30;
    const mdl = cellText(it.origModel);
    if (mdl && normKey(mdl) === normKey(d.model) && normKey(mdl) !== normKey(d.brand)) sc += 25;
    if (descHit) sc += 20;
    if (it.origQty != null && Number(it.origQty) > 0 && Number(it.origQty) === Number(d.qty)) sc += 15;
    if (it.origUnit && d.unit && cellText(it.origUnit) === cellText(d.unit)) sc += 5;
    // v1.8.140：名称关键词相似度 —— 名称相近（含叫法差异，如「ABS熔纤盘」vs「光纤熔纤盘安装」）给中等级分
    const nsim = nameSimScore((it.origName || '') + ' ' + (it.model || '') + ' ' + (it.name || ''), d.name + ' ' + d.desc);
    if (nsim >= 2) sc += 16; else if (nsim >= 1) sc += 10;
    // rowIndex / origRowOrdinal 只当「第 N 个数据项」（从 1 起），不再当物理行偏移
    const ord = it.origRowOrdinal != null ? Number(it.origRowOrdinal) : (it.rowIndex != null ? Number(it.rowIndex) : null);
    if (ord >= 1 && dataRows[ord - 1] && dataRows[ord - 1].idx === d.idx) sc += 12;
    if (dataRows[k] && dataRows[k].idx === d.idx) sc += 6; // 纯顺序兜底
    return sc;
  }
  const cands = [];
  (items || []).forEach(function (it, k) {
    if (!it || it.matched === false) return;
    const order = dataRows.map(function (d, di) { return { di: di, sc: scoreOf(it, d, k) }; });
    order.sort(function (a, b) { return b.sc - a.sc || a.di - b.di; });
    cands.push({ it: it, k: k, order: order });
  });
  // 强锚定先挑行；已占用的行只改选下一个「未占用且有信号」的行，绝不顺延到任意行
  cands.sort(function (a, b) { return (b.order[0].sc - a.order[0].sc) || (a.k - b.k); });
  const used = {};
  const extraItems = [];
  let changed = 0, unmatched = 0;
  cands.forEach(function (c) {
    // 有强锚定（≥25）时，首选行被占也只能改选同样强的行，绝不落到弱顺序行造成串位
    // v1.8.140：无强锚定的项至少要有「真实信号」（工程量相等 15 / 名称相似 10+ 不会过 15，
    // 型号相等 25 / 名称精确 30 / 序号 40 / 行号佐证 100）；纯顺序分（12/6）不再足以落行
    const best = c.order[0] ? c.order[0].sc : 0;
    const floor = best >= 25 ? Math.max(25, Math.floor(best * 0.5)) : 15;
    let pick = null;
    for (let j = 0; j < c.order.length; j++) {
      const o = c.order[j];
      if (used[o.di]) continue;
      if (o.sc < floor) break;
      pick = o;
      break;
    }
    if (!pick) {
      // v1.8.140：原表无对应行（配套件/补充项，如 ODF 空箱）—— 不抢占任何原表行
      unmatched++;
      extraItems.push({
        name: cellText(c.it.name) || cellText(c.it.model),
        model: cellText(c.it.model),
        brand: cellText(c.it.brand),
        qty: Number(c.it.qty) > 0 ? Number(c.it.qty) : 1,
        param: paramOf(c.it) || cellText(c.it.summary)
      });
      return;
    }
    used[pick.di] = true;
    const it = c.it;
    const r = dataRows[pick.di].idx;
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
  dataRows.forEach(function (d, di) {
    if (used[di]) return;
    missing.push({ rowNo: d.idx + 1, name: d.name, qty: String(d.qty) });
  });
  // v1.8.140：★ 原表无对应行的项（配套件/补充项）追加到表尾 —— 原表原有行列不动，
  //   末尾加行：项目名称标注【补充】，我们的品牌/型号/参数/数量照填，保证配套件不丢
  (extraItems || []).forEach(function (x) {
    const row = [];
    for (let c = 0; c <= C_QTY; c++) row.push('');
    if (idxName >= 0) row[idxName] = '【补充】' + (x.name || x.model || '');
    if (idxQty >= 0) row[idxQty] = x.qty || 1;
    row[C_BRAND] = x.brand || '';
    row[C_MODEL] = x.model || '';
    row[C_PARAM] = x.param || '';
    row[C_QTY] = x.qty || 1;
    aoa.push(row);
  });
  return { aoa: aoa, headIdx: headIdx, baseW: baseW, changed: changed, head: head, C_BRAND: C_BRAND, C_MODEL: C_MODEL, C_PARAM: C_PARAM, C_QTY: C_QTY, missing: missing, unmatched: unmatched, extraItems: extraItems };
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
      extra: (res.extraItems || []).map(function (x) { return { name: x.name, model: x.model, qty: x.qty }; }),
      outName: base + '_已增补我们的型号.xlsx'
    };
  } catch (e) {
    return { success: false, errMsg: String((e && e.message) || e).slice(0, 160) };
  }
};

exports._test = { appendOurCols: appendOurCols, paramOf: paramOf };
