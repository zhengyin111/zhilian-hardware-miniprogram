// utils/rules-import.js —— 配单规则库「批量上传表格」解析（纯函数，无 wx 依赖，Node 可直接 require 做守门）
//
// 表格约定（表头列序不限，按表头识别）：
//   分类 / 优先级 / 标题 / 内容 / 启用
// 没写表头时按上面这个顺序解析。
// 输出：{ list: [{category, priority, title, content, enabled}], invalid: [{row, reason}], dupInFile, totalRows }
//   · 标题、内容必填；分类缺省「其他」；优先级缺省 50（截到 0~100，超过 100 按 100 算）；启用缺省 true
//   · 同文件内标题重复：保留第一条，后面的计入 dupInFile
const TEMPLATE_HEAD = ['分类', '优先级', '标题', '内容', '启用'];
const HEAD_ALIAS = {
  category: ['分类', '类别', '类目', '分类名', '分组', 'category'],
  priority: ['优先级', '优先', '排序', '顺序', '权重', 'priority'],
  title: ['标题', '规则标题', '名称', '规则名称', 'title', 'name'],
  content: ['内容', '规则内容', '规则说明', '说明', '正文', 'content', 'rule'],
  enabled: ['启用', '是否启用', '状态', 'enabled']
};
const DEFAULT_MAP = { category: 0, priority: 1, title: 2, content: 3, enabled: 4 };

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
  // CSV：逐字符状态机，支持引号内换行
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

// 在矩阵前 6 行里找表头行（必须同时认出「标题」和「内容」两列）
function findRulesHeader(matrix) {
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
    if (map.title === undefined || map.content === undefined) continue;
    const score = Object.keys(map).length;
    if (!best || score > best.score) best = { headerIndex: r, map: map, score: score };
  }
  return best;
}

// 启用列取值：默认启用；明确写「否/停用/禁用/关闭/false/0/no」才停用
function toEnabled(v) {
  if (v === false || v === 0) return false;
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return true;
  if (/^(否|停用|禁用|关闭|不启用|no|n|false|f|0|×|x)$/.test(s)) return false;
  if (/^(是|启用|开启|打开|有效|true|t|1|yes|y|√|✓)$/.test(s)) return true;
  return true;
}

function clampPriority(v) {
  if (v === '' || v == null) return 50;
  const cleaned = String(v).replace(/[^\d.\-]/g, '');
  if (!cleaned) return 50;
  const n = Number(cleaned);
  if (!isFinite(n) || isNaN(n)) return 50;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function cellOf(row, idx) {
  if (idx === undefined || idx === null || idx < 0 || idx >= row.length) return '';
  const v = row[idx];
  return v == null ? '' : String(v).trim();
}

function parseRulesMatrix(matrix) {
  const rows = Array.isArray(matrix) ? matrix : [];
  const found = findRulesHeader(rows);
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
    const title = cellOf(row, map.title).slice(0, 60);
    const content = cellOf(row, map.content).slice(0, 1000);
    if (!title && !content) { invalid.push({ row: r + 1, reason: '标题和内容都为空' }); continue; }
    if (!title) { invalid.push({ row: r + 1, reason: '缺少标题' }); continue; }
    if (!content) { invalid.push({ row: r + 1, reason: '缺少内容' }); continue; }
    if (seen[title]) { dupInFile++; continue; }
    seen[title] = 1;
    list.push({
      category: (cellOf(row, map.category).slice(0, 20) || '其他'),
      priority: clampPriority(cellOf(row, map.priority)),
      title: title,
      content: content,
      enabled: toEnabled(cellOf(row, map.enabled))
    });
  }
  return { list: list, invalid: invalid, dupInFile: dupInFile, totalRows: totalRows, headerFound: !!found };
}

// 导入模板的表头行（第一行）；下载模板时用
function templateMatrix() {
  return [TEMPLATE_HEAD.slice()];
}

module.exports = {
  TEMPLATE_HEAD: TEMPLATE_HEAD,
  HEAD_ALIAS: HEAD_ALIAS,
  normKey: normKey,
  textToMatrix: textToMatrix,
  findRulesHeader: findRulesHeader,
  parseRulesMatrix: parseRulesMatrix,
  templateMatrix: templateMatrix,
  toEnabled: toEnabled,
  clampPriority: clampPriority
};
