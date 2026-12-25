// utils/skills-import.js —— 技能库「批量上传表格」解析（纯函数，无 wx 依赖，Node 可直接 require 做守门）
//
// 表格约定（表头列序不限，按表头识别）：
//   名称 / 简介 / 内容 / 标签 / 可见身份 / 可调用身份 / 启用
// 没写表头时按上面这个顺序解析。
// 输出：{ list: [{name, desc, content, tags, visibleRoles, callableRoles, enabled}], invalid: [{row, reason}], dupInFile, totalRows }
//   · 名称、内容必填；简介缺省空；标签用逗号分隔；身份列可写「访客/工程商/经销商」或英文，多选用顿号/逗号分隔；空/「全部」= 三种身份
//   · 同文件内名称重复：保留第一条，后面的计入 dupInFile
const TEMPLATE_HEAD = ['名称', '简介', '内容', '标签', '可见身份', '可调用身份', '启用'];
const ROLE_KEYS = ['visitor', 'wholesaler', 'dealer'];
const ROLE_WORDS = {
  visitor: ['访客', '访客用户', '普通用户', 'visitor', 'guest'],
  wholesaler: ['工程商', '工程商用户', 'wholesaler', 'engineer'],
  dealer: ['经销商', '经销商用户', 'dealer', 'distributor']
};
const HEAD_ALIAS = {
  name: ['名称', '技能名称', '名字', 'title', 'name', 'skill'],
  desc: ['简介', '说明', '描述', 'desc', 'description'],
  content: ['内容', '技能内容', '正文', 'content', 'rule', 'prompt'],
  tags: ['标签', 'tag', 'tags', '分类', '类别'],
  visibleRoles: ['可见身份', '可见', '谁能看', 'visibleRoles', 'visible_roles', '可见角色'],
  callableRoles: ['可调用身份', '可调用', '可调用角色', 'callableRoles', 'callable_roles', '调用身份'],
  enabled: ['启用', '状态', 'enabled']
};
const DEFAULT_MAP = { name: 0, desc: 1, content: 2, tags: 3, visibleRoles: 4, callableRoles: 5, enabled: 6 };

function normKey(s) {
  return String(s == null ? '' : s)
    .replace(/^\ufeff/, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/[:：*＊]/g, '')
    .toLowerCase();
}

// 纯文本 → 矩阵：优先按 Tab 分列（从 Excel 复制粘贴的格式），否则按 CSV（支持双引号包裹与引号内逗号 / 换行）
function textToMatrix(text) {
  const raw = String(text == null ? '' : text).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return [];
  if (raw.indexOf('\t') >= 0) {
    return raw.split('\n').filter(function (l) { return l.trim() !== ''; }).map(function (l) {
      return l.replace(/\r$/, '').split('\t').map(function (c) { return c.trim().replace(/^"(.*)"$/, '$1'); });
    });
  }
  const rows = [];
  let row = [], cur = '', quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quoted) {
      if (ch === '"') {
        if (raw[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cur); cur = '';
    } else if (ch === '\n') {
      row.push(cur); rows.push(row); row = []; cur = '';
    } else cur += ch;
  }
  row.push(cur);
  rows.push(row);
  return rows.filter(function (r) { return r.some(function (c) { return String(c).trim() !== ''; }); })
    .map(function (r) { return r.map(function (c) { return String(c).trim(); }); });
}

// 在矩阵前 6 行里找表头行（必须同时认出「名称」和「内容」两列）
function findSkillsHeader(matrix) {
  let best = null;
  const rows = Array.isArray(matrix) ? matrix : [];
  for (let r = 0; r < Math.min(rows.length, 6); r++) {
    const row = rows[r] || [];
    const map = {};
    for (let ci = 0; ci < row.length; ci++) {
      const k = normKey(row[ci]);
      if (!k) continue;
      Object.keys(HEAD_ALIAS).forEach(function (field) {
        if (map[field] !== undefined) return;
        if (HEAD_ALIAS[field].some(function (a) { return normKey(a) === k; })) map[field] = ci;
      });
    }
    if (map.name === undefined || map.content === undefined) continue;
    const score = Object.keys(map).length;
    if (!best || score > best.score) best = { headerIndex: r, map: map, score: score };
  }
  return best;
}

function toEnabled(v) {
  if (v === false || v === 0) return false;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return true;
  if (/^(否|停用|禁用|关闭|不启用|no|n|false|f|0|×|x)$/.test(s)) return false;
  return true;
}

function cellOf(row, idx) {
  if (idx === undefined || idx === null || idx < 0 || idx >= row.length) return '';
  const v = row[idx];
  return v == null ? '' : String(v).trim();
}

// 身份列解析：空 / 「全部」→ 三种身份；否则按中文/英文词识别
function parseRoles(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw || /^(全部|全部身份|所有|all)$/i.test(raw)) return ROLE_KEYS.slice();
  const low = raw.toLowerCase();
  const keys = [];
  Object.keys(ROLE_WORDS).forEach(function (k) {
    if (ROLE_WORDS[k].some(function (w) { return low.indexOf(w.toLowerCase()) >= 0; })) keys.push(k);
  });
  return keys.length ? ROLE_KEYS.filter(function (k) { return keys.indexOf(k) >= 0; }) : ROLE_KEYS.slice();
}

function parseTags(text) {
  return String(text == null ? '' : text).split(/[,，、;；\s]+/).map(function (x) { return x.trim().slice(0, 20); }).filter(Boolean).slice(0, 12);
}

function parseSkillsMatrix(matrix) {
  const rows = Array.isArray(matrix) ? matrix : [];
  const found = findSkillsHeader(rows);
  const map = found ? found.map : DEFAULT_MAP;
  const start = found ? found.headerIndex + 1 : 0;
  const list = [];
  const invalid = [];
  const seen = {};
  let dupInFile = 0;
  let totalRows = 0;
  for (let r = start; r < rows.length; r++) {
    const row = rows[r] || [];
    if (!row.some(function (c) { return String(c == null ? '' : c).trim() !== ''; })) continue;
    totalRows++;
    const name = cellOf(row, map.name).slice(0, 60);
    const content = cellOf(row, map.content).slice(0, 8000);
    if (!name && !content) { invalid.push({ row: r + 1, reason: '名称和内容都为空' }); continue; }
    if (!name) { invalid.push({ row: r + 1, reason: '缺少名称' }); continue; }
    if (!content) { invalid.push({ row: r + 1, reason: '缺少内容' }); continue; }
    if (seen[name]) { dupInFile++; continue; }
    seen[name] = 1;
    list.push({
      name: name,
      desc: cellOf(row, map.desc).slice(0, 200),
      content: content,
      tags: parseTags(cellOf(row, map.tags)),
      visibleRoles: parseRoles(cellOf(row, map.visibleRoles)),
      callableRoles: parseRoles(cellOf(row, map.callableRoles)),
      enabled: toEnabled(cellOf(row, map.enabled))
    });
  }
  return { list: list, invalid: invalid, dupInFile: dupInFile, totalRows: totalRows, headerFound: !!found };
}

function templateMatrix() {
  return [TEMPLATE_HEAD.slice()];
}

module.exports = {
  TEMPLATE_HEAD: TEMPLATE_HEAD,
  HEAD_ALIAS: HEAD_ALIAS,
  normKey: normKey,
  textToMatrix: textToMatrix,
  findSkillsHeader: findSkillsHeader,
  parseSkillsMatrix: parseSkillsMatrix,
  parseRoles: parseRoles,
  templateMatrix: templateMatrix,
  toEnabled: toEnabled
};
