// check-quote-export-options.js —— 报价单「导出设置」守门
//
// 业务：导出 Excel 时，成本价/经销商价不再默认带上，改为导出前弹层手动开。
//   · 经销商权限：两个开关（含经销商价 / 含成本价）
//   · 工程商权限：只有「含成本价」
//   · 开关默认关闭；无权限/对外分享视图不弹层，直接导零售口径
//   · 导出表里：经销商价 = 红色字（C00000），成本价 = 黄色字（BF8F00）
//
// 🚨 2026-11-27 重大修正：这套守门以前是**假绿**的。
//    旧版 stub 掉了一个假 XLSX，把 `cell.s` 留在内存里断言颜色 —— 断言的是「我写的样式对象」，
//    而不是「最终文件里有没有这个颜色」。而实际用的 xlsx.full.min.js 是 SheetJS 社区版，
//    **写文件时把 cell.s 静默丢弃**，于是守门 34 项全绿、用户导出来一片黑字，谁也不报错。
//
//    现在的铁律：**颜色必须在生成的字节里断言**。
//    做法是不 stub 表格库，让它真跑出 base64 → 解 zip → 解析 styles.xml 与 sheet1.xml
//    → 从 cellXfs 找到 fontId → 从 fonts 找到 rgb。这样「库不写样式」这类问题会立刻变红。
//
// 跑法：node Claw/check-quote-export-options.js
const Module = require('module');
const path = require('path');

const target = path.resolve(__dirname, '../miniprogram/pages/quote/preview.js');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg); }
}

/* ================= 可控的「环境」 ================= */
const AUTH = { cost: false, dealer: false, dealerBrands: [], admin: false };
const OUT = { toasts: [], opened: 0, written: 0, b64: '' };

const STUBS = {
  'utils/clipboard': { copySimple: function () {}, copyOnPage: function () {}, retryOnPage: function () {} },
  'utils/auth': {
    isCostAuthorized: function () { return !!AUTH.cost; },
    isDealerAuthorized: function () { return !!AUTH.dealer; },
    getDealerBrands: function () { return AUTH.dealerBrands || []; },
    isAdmin: function () { return !!AUTH.admin; }
  },
  'utils/cloud': { callFunction: async function () { return { success: true }; } },
  'utils/cart': { getCart: function () { return []; }, replaceCartWithQuoteItems: function () {}, setQuoteEdit: function () {} },
  'utils/modal': { confirm: async function () { return { ok: true }; } }
  // ⚠️ 故意**不** stub 表格库：必须让它真跑，否则颜色断言又变成自说自话
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  const keys = Object.keys(STUBS);
  for (let i = 0; i < keys.length; i++) {
    if (request.indexOf(keys[i]) >= 0) return STUBS[keys[i]];
  }
  return origLoad.apply(this, arguments);
};

global.wx = {
  showToast: function (o) { OUT.toasts.push((o && o.title) || ''); },
  showLoading: function () {},
  hideLoading: function () {},
  getFileSystemManager: function () {
    return {
      writeFile: function (o) {
        OUT.written++;
        OUT.b64 = o.data || '';       // 这就是真正写进磁盘的字节（base64）
        if (o.success) o.success();
      }
    };
  },
  openDocument: function () { OUT.opened++; },
  env: { USER_DATA_PATH: '/tmp/wx' }
};
global.getApp = function () { return { globalData: {} }; };

let PAGE = null;
global.Page = function (cfg) { PAGE = cfg; };
require(target);
Module._load = origLoad;

if (!PAGE) { console.log('✗ 未能加载报价单预览页'); process.exit(1); }

/* ================= 真文件解析：zip → xml → 样式 ================= */
function unzipStore(buf) {
  const files = {};
  let p = 0;
  while (p + 30 <= buf.length && buf.readUInt32LE(p) === 0x04034B50) {
    const method = buf.readUInt16LE(p + 8);
    const size = buf.readUInt32LE(p + 18);
    const nlen = buf.readUInt16LE(p + 26);
    const elen = buf.readUInt16LE(p + 28);
    const name = buf.toString('utf8', p + 30, p + 30 + nlen);
    const start = p + 30 + nlen + elen;
    if (method !== 0) throw new Error('xlsx 用了压缩，守门无法直接读 XML：' + name);
    files[name] = buf.toString('utf8', start, start + size);
    p = start + size;
  }
  return files;
}

function unesc(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

const PARSED = {
  files: {}, cells: {}, xfFont: [], fontColor: [], fontBold: [], b64len: 0
};

function colIdx(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
  return n - 1;
}
function colLetters(i) {
  let s = '', n = i + 1;
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

// 解析一次导出：把 base64 拆成可断言的结构
function parseExport(b64) {
  const buf = Buffer.from(b64, 'base64');
  const files = unzipStore(buf);
  const sheet = files['xl/worksheets/sheet1.xml'] || '';
  const styles = files['xl/styles.xml'] || '';

  const cells = {};
  const cellRe = /<c r="([A-Z]+\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let m;
  while ((m = cellRe.exec(sheet)) !== null) {
    const ref = m[1];
    const attrs = m[2] || '';
    const inner = m[3] || '';
    const sMatch = / s="(\d+)"/.exec(attrs);
    const isStr = / t="inlineStr"/.test(attrs);
    let v = '';
    if (isStr) {
      const tm = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner);
      v = tm ? unesc(tm[1]) : '';
    } else {
      const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
      v = vm ? (isNaN(Number(vm[1])) ? vm[1] : Number(vm[1])) : '';
    }
    cells[ref] = { v: v, s: sMatch ? Number(sMatch[1]) : 0, str: isStr };
  }

  const fontsBlock = (/<fonts[^>]*>([\s\S]*?)<\/fonts>/.exec(styles) || [])[1] || '';
  const fontColor = [];
  const fontBold = [];
  const fontRe = /<font>([\s\S]*?)<\/font>/g;
  while ((m = fontRe.exec(fontsBlock)) !== null) {
    const body = m[1];
    const c = /<color rgb="([0-9A-Fa-f]{8})"/.exec(body);
    fontColor.push(c ? c[1].toUpperCase() : '');
    fontBold.push(/<b\/>/.test(body));
  }

  const xfsBlock = (/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles) || [])[1] || '';
  const xfFont = [];
  const xfRe = /<xf\b([^>]*?)(?:\/>|>)/g;
  while ((m = xfRe.exec(xfsBlock)) !== null) {
    const f = /fontId="(\d+)"/.exec(m[1]);
    xfFont.push(f ? Number(f[1]) : 0);
  }

  return { files: files, cells: cells, xfFont: xfFont, fontColor: fontColor, fontBold: fontBold, b64len: buf.length };
}

function refresh() {
  if (!OUT.b64) return;
  const p = parseExport(OUT.b64);
  PARSED.files = p.files;
  PARSED.cells = p.cells;
  PARSED.xfFont = p.xfFont;
  PARSED.fontColor = p.fontColor;
  PARSED.fontBold = p.fontBold;
  PARSED.b64len = p.b64len;
}

// 从真文件重建二维数组（合计行断言要用值）
function aoaOf() {
  const rows = [];
  Object.keys(PARSED.cells).forEach(function (ref) {
    const m = /^([A-Z]+)(\d+)$/.exec(ref);
    const r = parseInt(m[2], 10) - 1;
    const c = colIdx(m[1]);
    if (!rows[r]) rows[r] = [];
    rows[r][c] = PARSED.cells[ref].v;
  });
  return rows;
}

function headerOf() { return aoaOf()[0] || []; }
function colOf(label) { return headerOf().indexOf(label); }
function cellAt(label, row) {
  const c = colOf(label);
  if (c < 0) return null;
  return PARSED.cells[colLetters(c) + row] || null;
}
// 颜色一律从「cellXfs → fontId → font.color」链路取，即真文件里的最终值
function colorOf(cell) {
  if (!cell) return '';
  const fi = PARSED.xfFont[cell.s || 0];
  const rgb = PARSED.fontColor[fi] || '';
  return rgb.replace(/^FF/, '');
}
function boldOf(cell) {
  if (!cell) return false;
  const fi = PARSED.xfFont[cell.s || 0];
  return !!PARSED.fontBold[fi];
}

/* ================= 页面实例 ================= */
function newPage() {
  const p = Object.assign({}, PAGE);
  p.data = JSON.parse(JSON.stringify(PAGE.data));
  p.setData = function (patch) { Object.assign(this.data, patch); };
  return p;
}

const ITEM = {
  brand: '锐捷', categoryName: '交换机', model: 'RG-S2910', summary: '24口千兆',
  unit: '台', quantity: 10,
  retailPrice: 1000, wholesalePrice: 600, dealerPrice: 800,
  gift: false, priceMissing: false
};

function seed(auth, opts) {
  AUTH.cost = !!auth.cost;
  AUTH.dealer = !!auth.dealer;
  AUTH.dealerBrands = auth.dealerBrands || [];
  AUTH.admin = !!auth.admin;
  const p = newPage();
  OUT.b64 = '';
  p._quote = { note: '测试项目', items: (opts && opts.items) || [ITEM] };
  p._isShare = !!(opts && opts.share);
  p._status = 'draft';
  p._editable = false;
  p.render();
  return p;
}

// 每次导出后都要 refresh() 才能断言——这是「断言真文件」的必要一步
function exportWith(p, cost, dealer) {
  p.onExport();
  if (cost) p.toggleExpCost({ detail: { value: true } });
  if (dealer) p.toggleExpDealer({ detail: { value: true } });
  p.confirmExport();
  refresh();
}

console.log('\nZ 先钉死「样式真的写进文件了」（旧守门在这里是假绿的）');
{
  const p = seed({ cost: true, dealer: true, dealerBrands: ['锐捷'] });
  exportWith(p, true, true);
  ok(OUT.written === 1, '确实写出了文件');
  ok(PARSED.b64len > 1000, '文件不是空壳（' + PARSED.b64len + ' 字节）');
  ok(!!PARSED.files['xl/styles.xml'], 'Z1 文件里有 styles.xml（社区版 xlsx 不会写它）');
  ok(!!PARSED.files['xl/worksheets/sheet1.xml'], '有工作表部件');
  ok(PARSED.fontColor.some(function (c) { return c === 'FFC00000'; }), 'Z2 styles.xml 里存在红字 FFC00000');
  ok(PARSED.fontColor.some(function (c) { return c === 'FFBF8F00'; }), 'Z3 styles.xml 里存在黄字 FFBF8F00');
  ok(Object.keys(PARSED.cells).some(function (k) { return PARSED.cells[k].s > 0; }), 'Z4 单元格确实带了样式索引（不是全 0）');
}

console.log('\nA 经销商身份：两个开关都有，默认全关');
{
  const p = seed({ cost: true, dealer: true, dealerBrands: ['锐捷'] });
  ok(p.data.canExportDealer === true, '经销商开关可选');
  ok(p.data.canExportCost === true, '成本开关可选');
  ok(p.data.exportSheet === false, '进页面不自动弹层');

  exportWith(p, false, false);
  ok(p.data.exportSheet === false, '确认后弹层关闭');
  ok(colOf('经销商价') === -1 && colOf('成本价') === -1, 'A1 默认导出不含经销商/成本列');
  ok(colOf('零售价') > -1, '零售列仍在');
  // 不带价档时整张表不该出现敏感色（防止「列没了但残留色板」被误读）
  ok(!Object.keys(PARSED.cells).some(function (k) {
    const c = PARSED.cells[k];
    return colorOf(c) === 'C00000' || colorOf(c) === 'BF8F00';
  }), 'A3 零售口径导出里没有任何红/黄字');
}

console.log('\nB 只开成本价');
{
  const p = seed({ cost: true, dealer: true, dealerBrands: ['锐捷'] });
  exportWith(p, true, false);
  ok(colOf('成本价') > -1, '成本列出现');
  ok(colOf('成本价小计') > -1, '成本小计列出现');
  ok(colOf('经销商价') === -1, '经销商列未出现');
  ok(colorOf(cellAt('成本价', 2)) === 'BF8F00', 'C1 成本价数据为黄色字 BF8F00');
  ok(colorOf(cellAt('成本价小计', 2)) === 'BF8F00', '成本小计同色');
  ok(colorOf(PARSED.cells['A1']) === '18191C', '其他表头保持深灰');
}

console.log('\nC 只开经销商价');
{
  const p = seed({ cost: true, dealer: true, dealerBrands: ['锐捷'] });
  exportWith(p, false, true);
  ok(colOf('经销商价') > -1, '经销商列出现');
  ok(colOf('成本价') === -1, '成本列未出现');
  ok(colorOf(cellAt('经销商价', 2)) === 'C00000', 'C1 经销商价数据为红色字 C00000');
  ok(colorOf(cellAt('经销商价小计', 2)) === 'C00000', '经销商小计同色');
  ok(colorOf(cellAt('经销商价', 1)) === 'C00000', 'C2 经销商列表头同色');
  ok(boldOf(cellAt('经销商价', 2)) === true, '经销商价加粗（与零售价区分）');
}

console.log('\nD 两个都开：列顺序 经销商 → 成本 → 零售');
{
  const p = seed({ cost: true, dealer: true, dealerBrands: ['锐捷'] });
  exportWith(p, true, true);
  const h = headerOf();
  ok(h.indexOf('经销商价') < h.indexOf('成本价') && h.indexOf('成本价') < h.indexOf('零售价'),
    'A2 价档顺序正确：' + h.join(' | '));
  const aoa = aoaOf();
  const totalRow = aoa[aoa.length - 1] || [];
  ok(totalRow.indexOf(6000) > -1 || totalRow.indexOf(8000) > -1, '合计行含两档小计');
  const totalR = aoa.length;
  ok(colorOf(cellAt('经销商价小计', totalR)) === 'C00000', '合计行经销商小计保持红字');
  ok(colorOf(cellAt('成本价小计', totalR)) === 'BF8F00', '合计行成本小计保持黄字');
  ok(boldOf(cellAt('成本价小计', totalR)) === true, '合计行仍为粗体（颜色与粗体共存）');
  ok(colorOf(cellAt('成本价', totalR)) === '', '合计行的「成本价」列（无值）不着色');
}

console.log('\nE 工程商权限：只有成本开关');
{
  const p = seed({ cost: true, dealer: false, dealerBrands: [] });
  ok(p.data.canExportCost === true, '成本开关可选');
  ok(p.data.canExportDealer === false, '没有经销商开关');
  p.onExport();
  ok(p.data.exportSheet === true, '仍会弹层（有成本选项）');
  // 越权模拟：前端被改出 expDealer=true
  p.setData({ expDealer: true, expCost: true });
  p.confirmExport();
  refresh();
  ok(colOf('经销商价') === -1, 'B1 无经销商权限时强行传 expDealer 也不出列');
  ok(colOf('成本价') > -1, '成本列正常出现');
}

console.log('\nF 对外分享视图 / 无权限：不弹层，只有零售价');
{
  const p = seed({ cost: false, dealer: false }, { share: true });
  ok(p.data.canExportDealer === false && p.data.canExportCost === false, '两个开关都不可选');
  p.onExport();
  ok(p.data.exportSheet === false, 'B2 不弹空面板');
  refresh();
  ok(colOf('经销商价') === -1 && colOf('成本价') === -1, 'B2 导出只有零售口径');
}

console.log('\nG 有经销商权限但本单品牌未放通：不出现死开关');
{
  const p = seed({ cost: false, dealer: true, dealerBrands: ['华为'] });
  ok(p.data.canExportDealer === false, '本单无可见经销商价 → 不给开关');
}

console.log('\nH 开关复位：上一次开过，下次打开必须回到关闭');
{
  const p = seed({ cost: true, dealer: true, dealerBrands: ['锐捷'] });
  p.onExport();
  p.toggleExpDealer({ detail: { value: true } });
  p.closeExportSheet();
  p.onExport();
  ok(p.data.expDealer === false && p.data.expCost === false, 'D1 每次打开都复位为关闭');
}

console.log('\nI 缺价格子不留色（空单元格染黄会被误读成 0 元）');
{
  const noPrice = Object.assign({}, ITEM, { priceMissing: true, retailPrice: 0, dealerPrice: null, wholesalePrice: null });
  const p = seed({ cost: true, dealer: true, dealerBrands: ['锐捷'] }, { items: [noPrice] });
  exportWith(p, true, true);
  const dc = cellAt('经销商价', 2);
  ok(!dc, '缺经销商价的格子根本不写入（连空壳都不留）');
  const rc = cellAt('零售价', 2);
  ok(!rc, '缺零售价的格子同样不写入');
}

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
