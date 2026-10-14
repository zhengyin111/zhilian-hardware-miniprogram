// utils/search.js
// 产品模糊搜索：依据型号 / 品牌 / 类别 / 参数 / 单位 任意片段，
// 且支持「路由器」能命中、「家用路由器」也能命中（中文逐字匹配，顺序无关）。
const { CATEGORIES } = require('./constants');

function norm(s) {
  return (s == null ? '' : String(s)).toLowerCase().trim();
}

// 是否含中日韩统一表意文字（这里只覆盖常用汉字区）
function isCJK(ch) {
  return ch && /[一-鿿]/.test(ch);
}

// 类别 id → 名称。v1.1.6 起内置常量已清空：常量 → 本地缓存 catNameMap → 原始值兜底。
function categoryName(id) {
  if (!id) return '';
  const c = CATEGORIES.find(function (x) { return x.id === id; });
  if (c) return c.name;
  try {
    const map = wx.getStorageSync('catNameMap') || {};
    if (map[id]) return map[id];
  } catch (e) { /* 存储不可用：继续走原始值兜底 */ }
  // 导入时类别名不在预设列表内，categoryId 会存成原始类别名，直接展示
  return /^cat_/.test(id) ? '' : id;
}

// 把商品拼成一段小写可搜文本：型号 + 名称 + 品牌 + 类别名 + 摘要 + 参数(label/value) + 单位
function buildSearchText(p) {
  const parts = [
    p.model || '',
    p.name || '',
    p.brand || '',
    categoryName(p.categoryId) || '',
    p.summary || '',
    p.unit || ''
  ];
  if (Array.isArray(p.params)) {
    p.params.forEach(function (pa) {
      if (!pa) return;
      if (pa.label) parts.push(pa.label);
      if (pa.value) parts.push(pa.value);
    });
  }
  return parts.join(' ');
}

// 模糊匹配规则：
// 1) 空关键词 → 命中
// 2) 关键词整体作为子串 → 命中（"路由器" 命中 "家用无线路由器"）
// 3) 按空白分词，每个分词都作为子串 → 命中（AND，如 "家用 千兆"）
// 4) 单段含中文 → 关键词每个字都出现在目标里即命中（顺序无关，
//    "家用路由器" → 家/用/路/由/器 都在 "家用无线路由器" 里）
function fuzzyMatch(text, keyword) {
  const t = norm(text);
  const k = norm(keyword);
  if (!k) return true;
  if (!t) return false;
  if (t.indexOf(k) >= 0) return true;            // 规则 2
  const tokens = k.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {                        // 规则 3：多词 AND
    return tokens.every(function (tok) { return t.indexOf(tok) >= 0; });
  }
  if (isCJK(k)) {                                 // 规则 4：中文逐字匹配
    for (let i = 0; i < k.length; i++) {
      if (t.indexOf(k[i]) < 0) return false;
    }
    return true;
  }
  return false;
}

module.exports = { buildSearchText, fuzzyMatch, categoryName };
