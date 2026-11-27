/* admin-web/app.js —— 智联五金 管理后台
 *
 * 范围只有三件事：商品、价格、客户（都是「批量维护」的表格活）。
 * 发货、审批、通知这类日常操作仍然留在小程序里 —— 手机更顺手。
 *
 * 🚨 两条铁律：
 *   ① 身份只认后端 token，存在 sessionStorage，不写 localStorage（关掉标签页即失效）；
 *      且**任何写操作都以后端返回为准**，前端不做「成功」的乐观假设。
 *   ② 价格解析规则与小程序 pages/admin/prices/prices.js 严格同源：
 *      空单元格 = 不改这一档、型号对不上绝不猜、表头乱序/别名都认。
 *      改这边之前先看那边，改完两边一起改。
 */

// ---------------------------------------------------------------- 配置

const API_BASE = (function () {
  // 优先级：URL 参数 > config.js 的 window.ZL_API_BASE > sessionStorage 覆盖
  const fromUrl = (location.search.match(/[?&]api=([^&]+)/) || [])[1];
  if (fromUrl) return decodeURIComponent(fromUrl).replace(/\/+$/, '');
  if (window.ZL_API_BASE) return String(window.ZL_API_BASE).replace(/\/+$/, '');
  const saved = sessionStorage.getItem('zl_api_base');
  return saved ? saved.replace(/\/+$/, '') : '';
})();

const TOKEN_KEY = 'zl_web_token';
const PAGE_SIZE = 50;
const XLSX_CDN = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';

// 云函数实际 timeout 只有 3 秒，单次 120 行上限 —— 前端按 80 行一片顺序跑
const PRICE_BATCH = 80;

let token = sessionStorage.getItem(TOKEN_KEY) || '';
let tab = 'products';
let meta = { brands: [], categories: [], counts: {} };
let priceIndex = null;   // { exact:{}, loose:{} } 型号→商品，用于价格预览
let submitRows = [];

// ---------------------------------------------------------------- 工具

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

let toastTimer = null;
function toast(msg, ms) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.hidden = true; }, ms || 2600);
}

function globalMsg(text, kind) {
  const el = $('globalMsg');
  if (!text) { el.hidden = true; return; }
  el.className = 'alert alert-global ' + (kind === 'err' ? 'alert-err' : 'alert-ok');
  el.textContent = text;
  el.hidden = false;
}

function fmtMoney(n) {
  const v = Number(n) || 0;
  return v.toFixed(2).replace(/\.00$/, '');
}

function download(name, text) {
  // BOM：Excel 打开 CSV 不加 BOM 会中文乱码
  const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 200);
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// ---------------------------------------------------------------- 接口

async function api(action, payload) {
  if (!API_BASE) {
    throw new Error('尚未配置后台接口地址：请在 index.html 顶部填入 adminApi 的 HTTP 访问地址，或用 ?api=xxx 传入');
  }
  const body = Object.assign({ action: action, token: token }, payload || {});
  let res, json;
  try {
    res = await fetch(API_BASE, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-web-token': token || '' },
      body: JSON.stringify(body)
    });
  } catch (e) {
    throw new Error('连不上后台服务（网络或地址问题）：' + ((e && e.message) || e));
  }
  try {
    json = await res.json();
  } catch (e) {
    throw new Error('后台返回的不是 JSON（HTTP ' + res.status + '），请检查接口地址是否指向 adminApi');
  }
  if (json && json.success === false) {
    // 会话失效 → 立刻回登录页，别让用户对着一个「无权限」发愣
    if (res.status === 401) {
      doLogout(true);
      throw new Error(json.errMsg || '会话已失效，请重新登录');
    }
    const err = new Error(json.errMsg || '操作失败');
    err.payload = json;
    throw err;
  }
  return json;
}

// ---------------------------------------------------------------- 登录

$('loginForm').addEventListener('submit', async function (e) {
  e.preventDefault();
  const btn = $('loginBtn');
  const errBox = $('loginErr');
  errBox.hidden = true;
  btn.disabled = true;
  btn.textContent = '登录中…';
  try {
    const r = await api('login', {
      name: $('loginName').value.trim(),
      pass: $('loginPass').value
    });
    token = r.token;
    sessionStorage.setItem(TOKEN_KEY, token);
    $('loginPass').value = '';
    await enterApp(r.by);
  } catch (e2) {
    errBox.textContent = e2.message;
    errBox.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = '登录';
  }
});

$('btnLogout').addEventListener('click', function () { doLogout(false); });

async function doLogout(silent) {
  if (!silent && token) { try { await api('logout'); } catch (e) { /* 忽略 */ } }
  token = '';
  sessionStorage.removeItem(TOKEN_KEY);
  $('app').hidden = true;
  $('login').hidden = false;
  globalMsg('');
}

async function enterApp(who) {
  $('login').hidden = true;
  $('app').hidden = false;
  $('who').textContent = (who || 'admin') + ' · ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  await loadMeta();
  await switchTab(tab, true);
}

// ---------------------------------------------------------------- 改口令

$('btnPass').addEventListener('click', function () {
  $('passErr').hidden = true;
  $('passOld').value = '';
  $('passNew').value = '';
  $('passModal').hidden = false;
  $('passOld').focus();
});
$('passCancel').addEventListener('click', function () { $('passModal').hidden = true; });

$('passOk').addEventListener('click', async function () {
  const errBox = $('passErr');
  errBox.hidden = true;
  try {
    const r = await api('changePass', { oldPass: $('passOld').value, newPass: $('passNew').value });
    $('passModal').hidden = true;
    toast(r.msg || '口令已修改');
    await doLogout(true);
  } catch (e) {
    errBox.textContent = e.message;
    errBox.hidden = false;
  }
});

// ---------------------------------------------------------------- 标签切换

$('tabs').addEventListener('click', function (e) {
  const b = e.target.closest('.tab');
  if (!b) return;
  switchTab(b.dataset.tab);
});

function switchTab(next, force) {
  if (next === tab && !force) return;
  tab = next;
  Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  Array.prototype.forEach.call(document.querySelectorAll('.panel'), function (p) {
    p.hidden = p.dataset.panel !== tab;
  });
  globalMsg('');
  if (tab === 'products') loadProducts(1);
  if (tab === 'prices') { markStep(1); loadPriceIndex(); }
  if (tab === 'customers') loadCustomers(1);
}

async function loadMeta() {
  try {
    const r = await api('meta');
    meta = r.meta || meta;
    const c = meta.counts || {};
    $('stats').innerHTML = [
      ['商品', c.products], ['客户', c.customers], ['订单', c.orders], ['用户', c.users]
    ].map(function (x) {
      return '<div class="stat"><b>' + (x[1] == null ? '—' : x[1]) + '</b><span>' + x[0] + '</span></div>';
    }).join('');
  } catch (e) {
    $('stats').innerHTML = '';
    globalMsg(e.message, 'err');
  }
}

// ---------------------------------------------------------------- 商品

const P = { page: 1, total: 0, sel: new Set(), state: 'all', keyword: '' };
const P_EDITABLE = ['summary', 'brand', 'category', 'unit'];

$('pSearch').addEventListener('click', function () {
  P.keyword = $('pKeyword').value.trim();
  P.state = $('pState').value;
  loadProducts(1);
});
$('pKeyword').addEventListener('keydown', function (e) {
  if (e.key === 'Enter') $('pSearch').click();
});
$('pState').addEventListener('change', function () {
  P.state = $('pState').value;
  loadProducts(P.page);
});
$('pPrev').addEventListener('click', function () { if (P.page > 1) loadProducts(P.page - 1); });
$('pNext').addEventListener('click', function () { loadProducts(P.page + 1); });

async function loadProducts(page) {
  P.page = page;
  const body = $('pBody');
  body.innerHTML = '<tr><td colspan="11" class="sub">读取中…</td></tr>';
  try {
    const r = await api('products.list', {
      page: P.page, pageSize: PAGE_SIZE, keyword: P.keyword, state: P.state
    });
    P.total = r.total || 0;
    renderProducts(r.list || []);
    let info = '共 ' + P.total + ' 条 · 第 ' + P.page + ' / ' + Math.max(1, Math.ceil(P.total / PAGE_SIZE)) + ' 页';
    if (r.droppedInPage) {
      // 状态筛选在服务端是「当前页内筛」，条数会少于 pageSize —— 如实说明，别让人以为只有这些
      info += '（本页按状态筛掉 ' + r.droppedInPage + ' 条，翻页可看到更多）';
    }
    $('pInfo').textContent = info;
    $('pEmpty').hidden = (r.list || []).length > 0;
  } catch (e) {
    body.innerHTML = '';
    $('pEmpty').hidden = false;
    $('pEmpty').textContent = e.message;
  }
  syncBulkBar();
}

function renderProducts(list) {
  const body = $('pBody');
  if (!list.length) { body.innerHTML = ''; return; }
  body.innerHTML = list.map(function (p) {
    const sel = P.sel.has(p._id);
    const erp = p.erpMissing
      ? '<span class="tag tag-mute">ERP 无此商品</span>'
      : (p.erpGoodsId ? '<span class="tag tag-ok">已映射</span>' : '<span class="tag tag-warn">未映射</span>');
    const stockTag = p.stock > 0 ? '' : ' <span class="tag tag-mute">零库存</span>';
    // v1.3.54 隐藏标记：行内降透明度 + 独立标签，一眼扫出「用户端看不到这批」
    const hideTag = p.visHidden === 1 ? ' <span class="tag tag-mute">用户端已隐藏</span>' : '';
    return '<tr class="' + (sel ? 'sel ' : '') + (p.visHidden === 1 ? 'hidden-row' : '') + '" data-id="' + esc(p._id) + '">' +
      '<td class="w-check"><input type="checkbox" class="pchk" ' + (sel ? 'checked' : '') + '></td>' +
      '<td class="model">' + esc(p.model) + '</td>' +
      '<td>' + esc(p.brand || '—') + '</td>' +
      '<td>' + esc(p.category || '—') + '</td>' +
      '<td>' + esc(p.unit || '—') + '</td>' +
      '<td class="num">' + p.stock + stockTag + '</td>' +
      '<td class="num">' + (p.retailPrice ? fmtMoney(p.retailPrice) : '<span class="tag tag-warn">0</span>') + '</td>' +
      '<td class="num">' + fmtMoney(p.wholesalePrice) + '</td>' +
      '<td class="num">' + fmtMoney(p.dealerPrice) + '</td>' +
      '<td>' + erp + hideTag + '</td>' +
      '<td class="sub">' + P_EDITABLE.join('/') + '</td>' +
      '</tr>';
  }).join('');
}

$('pBody').addEventListener('change', function (e) {
  const chk = e.target.closest('.pchk');
  if (!chk) return;
  const id = chk.closest('tr').dataset.id;
  if (chk.checked) P.sel.add(id); else P.sel.delete(id);
  syncBulkBar();
});

$('pCheckAll').addEventListener('change', function () {
  const on = this.checked;
  Array.prototype.forEach.call($('pBody').querySelectorAll('tr'), function (tr) {
    const chk = tr.querySelector('.pchk');
    if (!chk) return;
    chk.checked = on;
    if (on) P.sel.add(tr.dataset.id); else P.sel.delete(tr.dataset.id);
  });
  syncBulkBar();
});

$('pSelClear').addEventListener('click', function () {
  P.sel.clear();
  Array.prototype.forEach.call($('pBody').querySelectorAll('input.pchk'), function (c) { c.checked = false; });
  Array.prototype.forEach.call($('pBody').querySelectorAll('tr.sel'), function (t) { t.classList.remove('sel'); });
  $('pCheckAll').checked = false;
  syncBulkBar();
});

function syncBulkBar() {
  const n = P.sel.size;
  $('pBulk').hidden = n === 0;
  $('pSelCount').textContent = '已选 ' + n + ' 项';
}

$('pBulkApply').addEventListener('click', async function () {
  const field = $('pBulkField').value;
  const value = $('pBulkValue').value.trim();
  if (!value) return toast('请先填写要改成的值');
  const ids = Array.from(P.sel);
  if (!confirm('把选中的 ' + ids.length + ' 项的「' + field + '」全部改成「' + value + '」？')) return;
  const patch = {}; patch[field] = value;
  try {
    const r = await api('products.update', { ids: ids, patch: patch });
    toast('已修改 ' + r.updated + ' 项');
    $('pBulkValue').value = '';
    await loadProducts(P.page);
    await loadMeta();
  } catch (e) {
    toast(e.message, 4200);
  }
});

// v1.3.54 隐藏/显示：与删除共用「输入确认词」的确认范式，但词不同（「隐藏」），
// 避免手滑把「隐藏」当「删除」按下去 —— 两者后果差距很大。
function setVisibility(hidden) {
  const ids = Array.from(P.sel);
  const word = prompt(
    hidden
      ? '将在**用户端隐藏**选中的 ' + ids.length + ' 项商品：\n\n' +
        '首页、搜索、下单页都不再出现这些商品。\n管理员自己仍可见并可随时恢复，商品数据不会删除。\n\n' +
        '如确认，请输入「隐藏」二字：'
      : '将恢复显示选中的 ' + ids.length + ' 项商品：\n\n如确认，请输入「显示」二字：'
  );
  if (word === null) return;
  if (word.trim() !== (hidden ? '隐藏' : '显示')) return toast('未确认，操作已取消');
  api('products.visibility', { ids: ids, hidden: hidden ? 1 : 0, confirm: word.trim() })
    .then(async function (r) {
      toast((hidden ? '已隐藏 ' : '已恢复 ') + r.updated + ' 项');
      P.sel.clear();
      await loadProducts(P.page);
      await loadMeta();
    })
    .catch(function (e) { toast(e.message, 4200); });
}

$('pBulkHide').addEventListener('click', function () { setVisibility(true); });
$('pBulkShow').addEventListener('click', function () { setVisibility(false); });

$('pBulkDel').addEventListener('click', async function () {
  const ids = Array.from(P.sel);
  const word = prompt(
    '⚠️ 这是不可恢复的操作：\n\n' +
    '将下架选中的 ' + ids.length + ' 项商品（商品与图片都不再展示）。\n\n' +
    '如确认，请输入「删除」二字：'
  );
  if (word === null) return;
  if (word.trim() !== '删除') return toast('未确认，操作已取消');
  try {
    const r = await api('products.delete', { ids: ids, confirm: word.trim() });
    toast('已删除 ' + r.removed + ' 项');
    P.sel.clear();
    await loadProducts(P.page);
    await loadMeta();
  } catch (e) {
    toast(e.message, 4200);
  }
});

$('pExport').addEventListener('click', async function () {
  toast('导出中…');
  try {
    const r = await api('products.export', {});
    const head = ['型号', '品牌', '类别', '单位', '库存', '零售价', '成本价', '经销商价', 'ERP商品编号'];
    const lines = [head.join(',')];
    (r.rows || []).forEach(function (p) {
      lines.push([
        p.model, p.brand, p.category, p.unit, p.stock,
        p.retailPrice, p.wholesalePrice, p.dealerPrice, p.erpGoodsId || ''
      ].map(csvCell).join(','));
    });
    download('商品列表-' + dateTag() + '.csv', lines.join('\n'));
    toast('已导出 ' + r.total + ' 条' + (r.truncated ? '（达到 3000 上限，可能不完整）' : ''));
  } catch (e) {
    toast(e.message, 4200);
  }
});

function dateTag() {
  const d = new Date();
  const p = function (n) { return String(n).padStart(2, '0'); };
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate());
}

// ---------------------------------------------------------------- 价格

const PRICE_COLS = [
  { key: 'retailPrice', label: '零售价' },
  { key: 'wholesalePrice', label: '成本价' },
  { key: 'dealerPrice', label: '经销商价' }
];

// 表头别名：与小程序端 HEAD_ALIAS 完全一致，别单方面改
const HEAD_ALIAS = {
  model: ['型号', '产品型号', '商品型号', '规格型号', 'model', '型号model', '产品型号model'],
  retailPrice: ['零售价', '零售价格', '零售', '售价', '销售价', '门市价'],
  wholesalePrice: ['成本价', '成本价格', '成本', '进货价', '底价'],
  dealerPrice: ['经销商价', '经销价', '经销商价格', '经销商', '批发价', '渠道价', '工程价']
};

function normKey(s) {
  return String(s == null ? '' : s).replace(/[\s\u3000（）()：:]/g, '').toLowerCase();
}
function normModel(v) {
  return String(v == null ? '' : v).replace(/[\s\u3000]+/g, '').toUpperCase();
}

// 空 → null（不改）；非法 → NaN（上层拦下来）。与小程序端 parsePrice 同源
function parsePrice(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).trim();
  if (!s || s === '-' || s === '—' || s === '/') return null;
  s = s.replace(/[¥￥,，\s]/g, '');
  if (!s) return null;
  if (!/^-?\d+(\.\d+)?$/.test(s)) return NaN;
  const n = Number(s);
  return isFinite(n) ? n : NaN;
}

// 矩阵里找表头行（命中列名最多的那行）
function locateHeader(matrix) {
  let best = null;
  for (let r = 0; r < Math.min(matrix.length, 8); r++) {
    const row = matrix[r] || [];
    const map = {};
    row.forEach(function (cell, ci) {
      const k = normKey(cell);
      if (!k) return;
      Object.keys(HEAD_ALIAS).forEach(function (field) {
        if (map[field] !== undefined) return;
        if (HEAD_ALIAS[field].some(function (a) { return normKey(a) === k; })) map[field] = ci;
      });
    });
    const score = Object.keys(map).length;
    if (map.model !== undefined && (!best || score > best.score)) best = { headerIndex: r, map: map, score: score };
  }
  return best;
}

// 读文件 → 二维数组
function readFile(file) {
  return new Promise(function (resolve, reject) {
    if (!window.XLSX) {
      return reject(new Error('表格解析库没加载成功（CDN 不通）。请联网后刷新，或把 xlsx.full.min.js 下载到同目录并改 index.html 的 script 标签。'));
    }
    const fr = new FileReader();
    fr.onerror = function () { reject(new Error('文件读取失败')); };
    fr.onload = function (e) {
      try {
        const wb = XLSX.read(new Uint8Array(e.target.result), { type: 'array' });
        const sheets = [];
        (wb.SheetNames || []).forEach(function (name) {
          const ws = wb.Sheets[name];
          if (!ws) return;
          const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: '' });
          if (rows && rows.length) sheets.push(rows);
        });
        // 多 sheet：取行数最多的那张（价格表旁边常有「说明」页）
        sheets.sort(function (a, b) { return b.length - a.length; });
        resolve(sheets[0] || []);
      } catch (err) {
        reject(new Error('表格解析失败：' + ((err && err.message) || err)));
      }
    };
    fr.readAsArrayBuffer(file);
  });
}

// 矩阵 → 行（表头乱序、无表头都能读）
function matrixToRows(matrix) {
  const out = { rows: [], invalid: [], headerRow: true };
  const head = locateHeader(matrix);
  let start;
  if (head) {
    start = head.headerIndex + 1;
  } else {
    // 无表头：按「型号/零售/成本/经销」顺序猜，并提示用户核对
    start = 0;
    out.guessedHeader = true;
  }

  for (let r = start; r < matrix.length; r++) {
    const line = matrix[r] || [];
    const empty = line.every(function (c) { return String(c == null ? '' : c).trim() === ''; });
    if (empty) continue;

    const pick = function (field, fallbackIdx) {
      if (head && head.map[field] !== undefined) return line[head.map[field]];
      return fallbackIdx === undefined ? '' : line[fallbackIdx];
    };

    const model = String(pick('model', 0) == null ? '' : pick('model', 0)).trim();
    if (!model) { out.invalid.push({ row: r + 1, model: '', reason: '型号为空' }); continue; }

    const item = { row: r + 1, model: model };
    let bad = '';
    PRICE_COLS.forEach(function (c, i) {
      const raw = pick(c.key, i + 1);
      const n = parsePrice(raw);
      if (n !== null && !isFinite(n)) bad = c.label + '不是数字（' + raw + '）';
      item[c.key] = n;
    });
    if (bad) { out.invalid.push({ row: r + 1, model: model, reason: bad }); continue; }
    out.rows.push(item);
  }
  return out;
}

// 与商品库匹配，生成预览 + 待提交行
function matchRows(rows, invalidRows) {
  const idx = priceIndex;
  const preview = [];
  const notFound = [];
  const dupModels = [];
  const submitMap = {};
  const changedKeys = {};
  // 🚨 判重必须用**独立容器**。曾把 __seen__ 假键塞进 submitMap（同一个对象），
  //    结果后一行覆盖前一行后，那条假键又被末尾的清理循环删掉，
  //    判重直接失效 —— 表现为「重复型号以后一行为准」这条规则时灵时不灵。
  const seenKeys = new Set();
  let ok = 0, loose = 0;

  rows.forEach(function (r) {
    let p = idx.exact[r.model];
    let hitType = 'exact';
    if (!p) { p = idx.loose[normModel(r.model)]; hitType = p ? 'loose' : ''; }
    if (!p) { notFound.push({ row: r.row, model: r.model }); return; }

    // 🚨 判重的键必须是**最终落库的那款商品**，不是「表里写的型号」。
    //    反例（真踩过）：表里同一款写了 'AP-740' 和 'ap 740' 两行，
    //    前者精确命中、后者归一化命中，**指向库里同一个 _id**。
    //    若按表内型号归一化判重，两行键不同 → 判不出重复 → 提交两条 →
    //    同一款被写两遍，最终落哪个值取决于并发顺序（行为不可预期）。
    //    云端 priceCore 也是按上报型号归一化去重的，所以必须上报库里的原型号。
    const libModel = p.model || r.model;
    const nk = normModel(libModel);
    if (seenKeys.has(nk)) dupModels.push(r.model);
    seenKeys.add(nk);
    if (hitType === 'loose') loose++;

    const changes = [];
    let dirty = false;
    PRICE_COLS.forEach(function (c) {
      const to = r[c.key];
      if (to === null) return;                    // 空 = 不改这一档
      const from = Number(p[c.key]) || 0;
      const same = Math.abs(from - to) < 0.001;
      if (!same) dirty = true;
      changes.push({
        label: c.label,
        from: fmtMoney(from),
        to: to === 0 ? '<b>0</b>' : fmtMoney(to),
        same: same
      });
    });

    ok++;
    // 只提交「真的有变化」的行：价格没动的不写库，审计日志也不留噪声
    if (dirty) {
      changedKeys[nk] = true;
      submitMap[nk] = {
        __row: r.row,
        model: libModel,          // 上报库里的型号，避免大小写/空格差异导致写不到
        retailPrice: r.retailPrice,
        wholesalePrice: r.wholesalePrice,
        dealerPrice: r.dealerPrice
      };
    }
    preview.push({ row: r.row, model: r.model, hitType: hitType, changes: changes, dirty: dirty });
  });

  const submit = Object.keys(submitMap).map(function (k) { return submitMap[k]; });
  return {
    preview: preview,
    notFound: notFound,
    invalid: invalidRows || [],
    dupModels: dupModels,
    submit: submit,
    stat: {
      total: rows.length + (invalidRows || []).length,
      ok: ok,
      changed: Object.keys(changedKeys).length,
      notFound: notFound.length,
      invalid: (invalidRows || []).length,
      loose: loose
    }
  };
}

async function loadPriceIndex() {
  if (priceIndex) return;
  try {
    const r = await api('products.export', {});
    const exact = {}, loose = {};
    (r.rows || []).forEach(function (p) {
      const m = String(p.model || '');
      if (!m) return;
      if (!exact[m]) exact[m] = p;
      const k = normModel(m);
      if (!loose[k]) loose[k] = p;
    });
    priceIndex = { exact: exact, loose: loose };
    globalMsg('价格表已就绪（' + r.total + ' 款）。点「导出价格表 CSV」，改完再传回来。', 'ok');
  } catch (e) {
    globalMsg(e.message, 'err');
  }
}

function markStep(n) {
  Array.prototype.forEach.call(document.querySelectorAll('.step'), function (s) {
    const v = Number(s.dataset.step);
    s.classList.toggle('active', v === n);
    s.classList.toggle('done', v < n);
  });
}

$('xReset').addEventListener('click', function () {
  $('xFile').value = '';
  $('xFileName').textContent = '';
  $('xPreview').hidden = true;
  $('xResult').hidden = true;
  submitRows = [];
  markStep(1);
});

$('xExport').addEventListener('click', async function () {
  if (!priceIndex) { await loadPriceIndex(); if (!priceIndex) return; }
  const head = ['型号', '品牌', '产品类别', '零售价', '成本价', '经销商价', '库存'];
  const lines = [head.join(',')];
  // 顺序与后台索引一致（_id 升序），便于用户在 Excel 里按型号查找
  const all = await api('products.export', {});
  (all.rows || []).forEach(function (p) {
    lines.push([p.model, p.brand, p.category, p.retailPrice, p.wholesalePrice, p.dealerPrice, p.stock].map(csvCell).join(','));
  });
  download('商品价格表-' + dateTag() + '.csv', lines.join('\n'));
  markStep(2);
  toast('已导出 ' + (all.rows || []).length + ' 条');
});

$('xFile').addEventListener('change', async function () {
  const f = this.files && this.files[0];
  if (!f) return;
  $('xFileName').textContent = '解析中：' + f.name;
  try {
    if (!priceIndex) await loadPriceIndex();
    if (!priceIndex) throw new Error('商品库索引没加载成功，无法校验型号');
    const matrix = await readFile(f);
    if (!matrix.length) throw new Error('这个文件里没读到数据行');
    const parsed = matrixToRows(matrix);
    if (!parsed.rows.length) {
      throw new Error('没读到任何有效数据行。请确认表格里有「型号」列（表头写法如：型号 / 产品型号 / model）。');
    }
    showPreview(parsed, f.name);
    markStep(3);
  } catch (e) {
    $('xFileName').textContent = '';
    toast(e.message, 5200);
  }
});

function showPreview(parsed, fileName) {
  const built = matchRows(parsed.rows, parsed.invalid);
  submitRows = built.submit;
  $('xPreview').hidden = false;
  $('xResult').hidden = true;

  const s = built.stat;
  $('xStat').innerHTML = [
    ['读到数据', s.total + ' 行'],
    ['型号匹配', s.ok + ' 行'],
    ['确实要改', s.changed + ' 款'],
    ['库里没有', s.notFound + ' 行'],
    ['格式异常', s.invalid + ' 行'],
    ['归一化命中', s.loose + ' 行']
  ].map(function (x) {
    return '<div class="stat"><b>' + x[1] + '</b><span>' + x[0] + '</span></div>';
  }).join('');

  $('xPreviewInfo').textContent = fileName + ' · 预览 ' + built.preview.length + ' 行';
  $('xSubmit').textContent = '确认写入 ' + s.changed + ' 款';
  $('xSubmit').disabled = s.changed === 0;

  $('xBody').innerHTML = built.preview.map(function (r) {
    const badge = r.hitType === 'loose'
      ? '<span class="tag tag-loose">归一化</span>'
      : '<span class="tag tag-ok">精确</span>';
    const chg = r.changes.length
      ? r.changes.map(function (c) {
          return c.same
            ? '<span class="tag tag-mute">' + c.label + ' ' + c.to + ' 未变</span>'
            : '<span class="tag tag-warn">' + c.label + ' ' + c.from + ' → ' + c.to + '</span>';
        }).join(' ')
      : '<span class="sub">（三档都留空 = 不改）</span>';
    return '<tr><td>' + r.row + '</td><td class="model">' + esc(r.model) + '</td><td>' + badge + '</td><td>' + chg + '</td></tr>';
  }).join('');

  // 异常明细：有就一定要看到，不能默默跳过
  const box = $('xIssues');
  const bits = [];
  if (parsed.guessedHeader) {
    bits.push('<b>没找到表头行</b>，已按「第 1 列=型号，其后依次=零售/成本/经销」读取，请务必核对下面的预览是否对得上。');
  }
  if (built.notFound.length) {
    bits.push('<b>商品库里找不到这些型号（' + built.notFound.length + ' 个，已跳过，绝不猜）</b><ul>' +
      built.notFound.slice(0, 40).map(function (x) { return '<li>第 ' + x.row + ' 行：' + esc(x.model) + '</li>'; }).join('') +
      (built.notFound.length > 40 ? '<li>…还有 ' + (built.notFound.length - 40) + ' 个</li>' : '') + '</ul>');
  }
  if (built.invalid.length) {
    bits.push('<b>这几行格式有问题，整行未提交（' + built.invalid.length + ' 行）</b><ul>' +
      built.invalid.slice(0, 40).map(function (x) { return '<li>第 ' + x.row + ' 行 ' + esc(x.model) + '：' + esc(x.reason) + '</li>'; }).join('') +
      (built.invalid.length > 40 ? '<li>…还有 ' + (built.invalid.length - 40) + ' 行</li>' : '') + '</ul>');
  }
  if (built.dupModels.length) {
    bits.push('<b>型号重复出现（' + built.dupModels.length + ' 个）</b>，同一型号以<b>最后一行</b>为准：' +
      esc(built.dupModels.slice(0, 20).join('、')) + (built.dupModels.length > 20 ? ' 等' : ''));
  }
  box.hidden = bits.length === 0;
  box.innerHTML = bits.join('');
}

$('xSubmit').addEventListener('click', async function () {
  if (!submitRows.length) return;
  const msg = '即将写入 ' + submitRows.length + ' 款商品的价格。\n\n' +
    '⚠️ 成本价与经销商价也包含在内，写入后立即生效。\n\n确定继续？';
  if (!confirm(msg)) return;

  const btn = this;
  btn.disabled = true;
  $('xResult').hidden = false;
  $('xResult').innerHTML = '<div class="hint-box">写入中，请勿关闭页面…（云函数单次 3 秒超时，正在分批提交）</div>';

  let total = 0;
  const problems = [];
  const byField = { retailPrice: 0, wholesalePrice: 0, dealerPrice: 0 };

  for (let i = 0; i < submitRows.length; i += PRICE_BATCH) {
    const slice = submitRows.slice(i, i + PRICE_BATCH);
    btn.textContent = '写入中 ' + Math.min(i + PRICE_BATCH, submitRows.length) + ' / ' + submitRows.length;
    try {
      const r = await api('prices.apply', { items: slice });
      total += r.updated || 0;
      if (r.byField) {
        Object.keys(byField).forEach(function (k) { byField[k] += r.byField[k] || 0; });
      }
      (r.failed || []).forEach(function (x) { problems.push({ model: x.model, why: x.reason }); });
      (r.mismatched || []).forEach(function (x) { problems.push({ model: x.model, why: '回读不一致：' + x.reason }); });
      (r.invalid || []).forEach(function (x) { problems.push({ model: x.model, why: x.reason }); });
    } catch (e) {
      problems.push({ model: '第 ' + (i + 1) + '~' + Math.min(i + PRICE_BATCH, submitRows.length) + ' 行', why: e.message });
    }
  }

  btn.textContent = '确认写入 ' + submitRows.length + ' 款';
  btn.disabled = submitRows.length === 0;
  markStep(4);

  const head = '<div class="stat-row">' +
    '<div class="stat"><b>' + total + '</b><span>确认写入</span></div>' +
    '<div class="stat"><b>' + byField.retailPrice + '</b><span>改了零售价</span></div>' +
    '<div class="stat"><b>' + byField.wholesalePrice + '</b><span>改了成本价</span></div>' +
    '<div class="stat"><b>' + byField.dealerPrice + '</b><span>改了经销商价</span></div>' +
    '<div class="stat"><b>' + problems.length + '</b><span>有问题</span></div>' +
    '</div>';

  let detail = '';
  if (problems.length) {
    detail = '<div class="issue"><b>以下 ' + problems.length + ' 条没能确认写入，请按型号复查：</b><ul>' +
      problems.slice(0, 60).map(function (x) { return '<li>' + esc(x.model) + '：' + esc(x.why) + '</li>'; }).join('') +
      (problems.length > 60 ? '<li>…还有 ' + (problems.length - 60) + ' 条</li>' : '') + '</ul></div>';
  } else {
    detail = '<div class="hint-box" style="background:#e9f8ef;border-color:#bfe6cf;color:#1f7a45">✅ 全部写入成功并已回读校验通过。小程序里的价格会在下次打开时刷新（若仍显示旧价，把小程序彻底关掉再进）。</div>';
  }
  $('xResult').innerHTML = head + detail;
  $('xResult').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  toast('写入完成：成功 ' + total + ' 款', 4200);
});

// ---------------------------------------------------------------- 客户

const C = { page: 1, total: 0, keyword: '' };
let CUSTOMER_ROWS = {};   // 当前页客户原值（编辑提示用）

$('cSearch').addEventListener('click', function () {
  C.keyword = $('cKeyword').value.trim();
  loadCustomers(1);
});
$('cKeyword').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('cSearch').click(); });
$('cPrev').addEventListener('click', function () { if (C.page > 1) loadCustomers(C.page - 1); });
$('cNext').addEventListener('click', function () { loadCustomers(C.page + 1); });

async function loadCustomers(page) {
  C.page = page;
  const body = $('cBody');
  body.innerHTML = '<tr><td colspan="7" class="sub">读取中…</td></tr>';
  try {
    const r = await api('customers.list', { page: C.page, pageSize: PAGE_SIZE, keyword: C.keyword });
    C.total = r.total || 0;
    renderCustomers(r.list || []);
    $('cInfo').textContent = '共 ' + C.total + ' 条 · 第 ' + C.page + ' / ' + Math.max(1, Math.ceil(C.total / PAGE_SIZE)) + ' 页';
    $('cEmpty').hidden = (r.list || []).length > 0;
  } catch (e) {
    body.innerHTML = '';
    $('cEmpty').hidden = false;
    $('cEmpty').textContent = e.message;
  }
}

function renderCustomers(list) {
  const body = $('cBody');
  if (!list.length) { body.innerHTML = ''; return; }
  // 🚨 客户原值放内存而不是 data-* 属性：JSON 里带引号会被 HTML 属性截断，
  //    而且「编辑」时必须拿到**库里的原值**做提示，否则用户会把没显示的字段清空。
  CUSTOMER_ROWS = {};
  body.innerHTML = list.map(function (c) {
    CUSTOMER_ROWS[c._id] = {
      name: c.name, phone: c.phone, company: c.company, address: c.address, note: c.note
    };
    return '<tr data-id="' + esc(c._id) + '">' +
      '<td class="model">' + esc(c.name) + '</td>' +
      '<td>' + esc(c.phone || '—') + '</td>' +
      '<td>' + esc(c.company || '—') + '</td>' +
      '<td>' + esc(c.address || '—') + '</td>' +
      '<td class="sub">' + esc(c.erpBtypeId || '未同步') + '</td>' +
      '<td>' + (c.erpEtypeName
        ? esc(c.erpEtypeName) + ' <span class="sub">' + esc(c.erpEtypeid) + '</span>'
        : '<span class="tag tag-mute">未设</span>') + '</td>' +
      '<td><button class="btn btn-xs btn-ghost c-edit">编辑</button></td>' +
      '</tr>';
  }).join('');
}

$('cBody').addEventListener('click', function (e) {
  const btn = e.target.closest('.c-edit');
  if (!btn) return;
  const tr = btn.closest('tr');
  const cur = CUSTOMER_ROWS[tr.dataset.id] || {};
  const fields = [
    ['name', '客户名', true],
    ['phone', '手机号', false],
    ['company', '公司', false],
    ['address', '地址', false],
    ['note', '备注', false]
  ];
  const next = {};
  for (let i = 0; i < fields.length; i++) {
    const v = prompt(fields[i][1], cur[fields[i][0]] == null ? '' : cur[fields[i][0]]);
    if (v === null) return;                       // 取消就不改
    if (fields[i][2] && !v.trim()) { toast('客户名不能为空'); return; }
    next[fields[i][0]] = v.trim();
  }
  api('customers.update', { id: tr.dataset.id, patch: next })
    .then(function () { toast('已保存'); return loadCustomers(C.page); })
    .catch(function (err) { toast(err.message, 4200); });
});

// ---------------------------------------------------------------- 启动

if (!API_BASE) {
  $('loginErr').hidden = false;
  $('loginErr').textContent = '尚未配置接口地址：打开 admin-web/config.js（或直接改 app.js 顶部的 API_BASE），填入云函数 adminApi 的 HTTP 访问地址。';
}

if (token) {
  enterApp().catch(function () { doLogout(true); });
}
