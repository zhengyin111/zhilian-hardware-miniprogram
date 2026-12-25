// pages/quote/vendor/xlsx-lite.js
//
// 🚨 为什么不用 xlsx.full.min.js 导出：SheetJS 社区版（CE 1.15.0）**写文件时不支持单元格样式**。
//    `cell.s = { font: { color: ... } }` 会被静默丢弃（`cellStyles: true` 是 Pro 版专有选项），
//    于是「经销商价红字 / 成本价黄字」导出来永远是黑色 —— 而且不报错、不告警，
//    表现得像「样式代码没生效」，实际是库根本不写 styles.xml。
//
// 这个文件只做一件很小的事：产出一个**带 styles.xml 的真 xlsx**。
//   · 单个工作表、单元格只有「文本 / 数字」两种
//   · 支持列宽、行高、以及下面 STYLES 里那几种有限的字体/底色组合
//   · zip 用 store（不压缩）：小程序里没有 zlib，而且不压缩反而让守门能直接扫 XML 断言
//
// 不依赖 Buffer / TextEncoder / zlib，小程序与 Node 行为一致（base64、UTF-8、CRC32 全部自带）。
//
// 用法：
//   const b64 = XL.build({
//     sheetName: '报价单',
//     cols: [{ wch: 12 }, { wch: 34 }],        // 列宽（字符数），可省略
//     heights: { 0: 26 },                       // 行号(0基) → 行高，可省略
//     rows: [                                   // 二维数组，每格 { v, s }
//       [{ v: '品牌', s: 'head' }, { v: '经销商价', s: 'headDealer' }],
//       [{ v: '锐捷' }, { v: 800, s: 'dealer' }]
//     ]
//   });

/* ============ 样式表：语义名 → cellXfs 索引 ============ */
// fonts（顺序即索引，慎改 —— styles.xml 里按索引引用）
// 0 默认 / 1 粗体 / 2 粗体+18191C / 3 BF8F00 / 4 BF8F00+粗体 / 5 C00000+粗体
const FONTS = [
  '<font><sz val="11"/><name val="等线"/><family val="2"/></font>',
  '<font><b/><sz val="11"/><name val="等线"/><family val="2"/></font>',
  '<font><b/><sz val="11"/><color rgb="FF18191C"/><name val="等线"/><family val="2"/></font>',
  '<font><sz val="11"/><color rgb="FFBF8F00"/><name val="等线"/><family val="2"/></font>',
  '<font><b/><sz val="11"/><color rgb="FFBF8F00"/><name val="等线"/><family val="2"/></font>',
  '<font><b/><sz val="11"/><color rgb="FFC00000"/><name val="等线"/><family val="2"/></font>'
];
// fills（前两个按 OOXML 规范必须是 none + gray125，否则 Excel 打开会提示修复）
const FILLS = [
  '<fill><patternFill patternType="none"/></fill>',
  '<fill><patternFill patternType="gray125"/></fill>',
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF5F6F8"/><bgColor indexed="64"/></patternFill></fill>',
  '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF7E0"/><bgColor indexed="64"/></patternFill></fill>'
];

const ALIGN_WRAP = '<alignment vertical="center" wrapText="1"/>';

// cellXfs：{ f: fontId, fill: fillId, align: bool }
const XFS = [
  { f: 0, fill: 0 },                                   // 0 默认
  { f: 1, fill: 0 },                                   // 1 bold      合计行普通列
  { f: 2, fill: 2, align: true },                       // 2 head      表头
  { f: 3, fill: 3 },                                   // 3 cost      成本明细（黄字+浅黄底）
  { f: 4, fill: 3 },                                   // 4 costBold  成本合计
  { f: 5, fill: 0 },                                   // 5 dealer    经销商明细/合计（红字粗体）
  { f: 4, fill: 2, align: true },                       // 6 headCost  表头成本列
  { f: 5, fill: 2, align: true }                        // 7 headDealer 表头经销商列
];

const STYLE_KEY = {
  '': 0,
  bold: 1,
  head: 2,
  cost: 3,
  costBold: 4,
  dealer: 5,
  headCost: 6,
  headDealer: 7
};

function styleIndex(key) {
  if (key == null) return 0;
  const i = STYLE_KEY[key];
  return i == null ? 0 : i;
}

/* ============ 基础编码 ============ */
// XML 转义 + 去掉 Excel 不接受的控制字符（否则打开时提示「发现不可读取的内容」）
function esc(s) {
  return String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// 手写 UTF-8（小程序没有 TextEncoder）
function utf8(str) {
  const s = String(str);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    // 代理对：合并成一个码点
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xDC00 && d <= 0xDFFF) {
        c = 0x10000 + ((c - 0xD800) << 10) + (d - 0xDC00);
        i++;
      }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return new Uint8Array(out);
}

const B64CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function base64(u8) {
  let out = '';
  const n = u8.length;
  for (let i = 0; i < n; i += 3) {
    const b0 = u8[i];
    const b1 = i + 1 < n ? u8[i + 1] : 0;
    const b2 = i + 2 < n ? u8[i + 2] : 0;
    out += B64CHARS[b0 >> 2];
    out += B64CHARS[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < n ? B64CHARS[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < n ? B64CHARS[b2 & 63] : '=';
  }
  return out;
}

/* ============ CRC32（zip 必需） ============ */
let CRC_TABLE = null;
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  CRC_TABLE = t;
  return t;
}
function crc32(u8) {
  const t = crcTable();
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i++) c = t[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/* ============ ZIP（store，不压缩） ============ */
function u16(n) { return [n & 0xFF, (n >>> 8) & 0xFF]; }
function u32(n) { return [n & 0xFF, (n >>> 8) & 0xFF, (n >>> 16) & 0xFF, (n >>> 24) & 0xFF]; }

// 固定时间戳 2026-01-01 00:00（不用当前时间：避免时区差异导致同输入不同字节，守门才好比对）
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function zip(files) {
  // files: [{ name, data: Uint8Array }]
  const chunks = [];
  const central = [];
  let offset = 0;

  files.forEach(function (f) {
    const nameBytes = utf8(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;

    const local = [].concat(
      u32(0x04034B50),
      u16(20),          // version needed
      u16(0x0800),      // flag: UTF-8 文件名
      u16(0),           // method: store
      u16(DOS_TIME), u16(DOS_DATE),
      u32(crc), u32(size), u32(size),
      u16(nameBytes.length), u16(0)
    );
    chunks.push(new Uint8Array(local), nameBytes, f.data);

    central.push([].concat(
      u32(0x02014B50),
      u16(20), u16(20),
      u16(0x0800), u16(0), u16(DOS_TIME), u16(DOS_DATE),
      u32(crc), u32(size), u32(size),
      u16(nameBytes.length), u16(0), u16(0),
      u16(0), u16(0), u32(0),
      u32(offset)
    ), nameBytes);

    offset += local.length + nameBytes.length + size;
  });

  let centralSize = 0;
  central.forEach(function (p) { centralSize += p.length; });
  const cdOffset = offset;

  const eocd = [].concat(
    u32(0x06054B50),
    u16(0), u16(0),
    u16(files.length), u16(files.length),
    u32(centralSize), u32(cdOffset),
    u16(0)
  );

  const all = chunks.concat(central.map(function (p) { return new Uint8Array(p); }), [new Uint8Array(eocd)]);
  let total = 0;
  all.forEach(function (a) { total += a.length; });
  const out = new Uint8Array(total);
  let pos = 0;
  all.forEach(function (a) { out.set(a, pos); pos += a.length; });
  return out;
}

/* ============ 各部分 XML ============ */
function stylesXml() {
  const xfs = XFS.map(function (x) {
    return '<xf numFmtId="0" fontId="' + x.f + '" fillId="' + x.fill + '" borderId="0" xfId="0"'
      + (x.f ? ' applyFont="1"' : '')
      + (x.fill ? ' applyFill="1"' : '')
      + (x.align ? ' applyAlignment="1">' + ALIGN_WRAP + '</xf>' : '/>');
  }).join('');

  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="' + FONTS.length + '">' + FONTS.join('') + '</fonts>'
    + '<fills count="' + FILLS.length + '">' + FILLS.join('') + '</fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="' + XFS.length + '">' + xfs + '</cellXfs>'
    + '<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>'
    + '<dxfs count="0"/>'
    + '</styleSheet>';
}

function colName(i) {
  let s = '';
  let n = i + 1;
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function isNum(v) {
  return typeof v === 'number' && isFinite(v);
}

function cellXml(ref, cell) {
  if (cell == null) return '';
  const v = cell.v;
  // 空单元格不写：与原来 aoa_to_sheet 的行为一致（导出表里空列不留痕迹）
  if (v === '' || v === null || v === undefined) return '';
  const s = styleIndex(cell.s);
  const sAttr = s ? ' s="' + s + '"' : '';

  if (isNum(v)) {
    return '<c r="' + ref + '"' + sAttr + '><v>' + v + '</v></c>';
  }
  // 文本：前后有空白时加 xml:space="preserve"，否则 Excel 会把空格吃掉
  const txt = String(v);
  const preserve = /^\s|\s$/.test(txt) ? ' xml:space="preserve"' : '';
  return '<c r="' + ref + '"' + sAttr + ' t="inlineStr"><is><t' + preserve + '>' + esc(txt) + '</t></is></c>';
}

function sheetXml(rows, cols, heights, selected) {
  const maxCol = rows.reduce(function (m, r) { return Math.max(m, r ? r.length : 0); }, 1);

  const colXml = (cols && cols.length)
    ? '<cols>' + cols.map(function (c, i) {
      return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + (c.wch || 12) + '" customWidth="1"/>';
    }).join('') + '</cols>'
    : '';

  const body = rows.map(function (row, r) {
    if (!row) return '';
    const cells = row.map(function (cell, c) {
      return cellXml(colName(c) + (r + 1), cell);
    }).join('');
    if (!cells) return '';
    const ht = heights && heights[r];
    const hAttr = ht ? ' ht="' + ht + '" customHeight="1"' : '';
    return '<row r="' + (r + 1) + '"' + hAttr + '>' + cells + '</row>';
  }).join('');

  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<dimension ref="A1:' + colName(Math.max(0, maxCol - 1)) + Math.max(1, rows.length) + '"/>'
    + '<sheetViews><sheetView workbookViewId="0"' + (selected !== false ? ' tabSelected="1"' : '') + '/></sheetViews>'
    + '<sheetFormatPr defaultRowHeight="15"/>'
    + colXml
    + '<sheetData>' + body + '</sheetData>'
    + '</worksheet>';
}

function workbookXml(sheetNames) {
  const names = (Array.isArray(sheetNames) && sheetNames.length) ? sheetNames : ['Sheet1'];
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets>' + names.map(function (n, i) {
      return '<sheet name="' + esc(n || ('Sheet' + (i + 1))) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
    }).join('') + '</sheets>'
    + '</workbook>';
}

function contentTypesXml(count) {
  const overrides = [];
  for (let i = 1; i <= count; i++) {
    overrides.push('<Override PartName="/xl/worksheets/sheet' + i + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>');
  }
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + overrides.join('')
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '</Types>';
}

const ROOT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
  + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
  + '</Relationships>';

function wbRelsXml(count) {
  const rels = [];
  for (let i = 1; i <= count; i++) {
    rels.push('<Relationship Id="rId' + i + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + i + '.xml"/>');
  }
  rels.push('<Relationship Id="rId' + (count + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + rels.join('') + '</Relationships>';
}

/* ============ 出口 ============ */
// v1.8.0：多工作表导出 —— sheets: [{ name, rows, cols, heights }, ...]
function buildSheets(opts) {
  const o = opts || {};
  let sheets = Array.isArray(o.sheets) ? o.sheets.filter(Boolean) : [];
  if (!sheets.length) sheets = [{ name: o.sheetName || 'Sheet1', rows: o.rows || [], cols: o.cols, heights: o.heights }];
  const files = [
    { name: '[Content_Types].xml', data: utf8(contentTypesXml(sheets.length)) },
    { name: '_rels/.rels', data: utf8(ROOT_RELS) },
    { name: 'xl/workbook.xml', data: utf8(workbookXml(sheets.map(function (s) { return s.name; }))) },
    { name: 'xl/_rels/workbook.xml.rels', data: utf8(wbRelsXml(sheets.length)) },
    { name: 'xl/styles.xml', data: utf8(stylesXml()) }
  ];
  sheets.forEach(function (s, i) {
    files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: utf8(sheetXml(s.rows || [], s.cols, s.heights, i === 0)) });
  });
  return base64(zip(files));
}

// 返回 xlsx 的 base64（直接喂 wx.getFileSystemManager().writeFile({ encoding:'base64' })）
function build(opts) {
  const o = opts || {};
  return buildSheets({ sheets: [{ name: o.sheetName, rows: o.rows, cols: o.cols, heights: o.heights }] });
}

module.exports = { build: build, buildSheets: buildSheets, STYLE_KEY: STYLE_KEY, _esc: esc, _utf8: utf8 };
