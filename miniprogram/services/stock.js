// services/stock.js
// 库存的**单一口径**：首页商品卡（components/product-card）与商品管理页必须长得一样，
// 否则管理员会在两个地方看到互相矛盾的库存（一边说未映射、一边显示个旧数字）。
// 以前商品管理页直接打印 products.stock 快照 —— 未映射的型号也照样显示一个数字，
// 那个数字多半是历史残留，看着像"有货"，实际根本没在 ERP 里对上。
//
// 展示口径（与 product-card 完全一致）：
//   未映射（stockMapped===false） → 红「未映射」    = ERP 里对不上，无从谈库存
//   已映射 + 数字 > 0             → 绿（显示数量）
//   已映射 + 数字 == 0            → 黄「0」
//   已映射 + 没数字（快照没刷到）  → 灰「—」
//   还没拿到映射信息（在取 / 取失败）→ 不显示，绝不乱标红（否则一进页满屏红，全是误报）
const { callFunction } = require('../utils/cloud');

// 云端快照返回 { key: {qty, code, name} }，页面只关心数字，压平一层。
// 兼容两种形态：对象 {qty:…} 与裸数字 —— 云函数改版时前端不会因此崩掉。
function flattenStockMap(m) {
  const out = {};
  Object.keys(m || {}).forEach(function (k) {
    const v = m[k];
    if (v == null) return;
    out[k] = (typeof v === 'object') ? (Number(v.qty) || 0) : (Number(v) || 0);
  });
  return out;
}

// 快照更新时间文案。WXML 不能调 JS 方法，必须在 JS 里算好再绑定。
function stockTimeText(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const p = function (n) { return (n < 10 ? '0' : '') + n; };
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  const hm = p(d.getHours()) + ':' + p(d.getMinutes());
  return sameDay ? ('今天 ' + hm) : ((d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm);
}

// 距今多久。绝对时间要心算（「现在几点来着？」），相对时间一眼就能判断数据新不新 ——
// 「今天 15:08」在被问到「这是刚才刷的吗」时是答不上来的，「12 分钟前」可以。
// 前端每分钟重算一次即可，纯本地计算、零请求。
function stockAgeText(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const ms = Date.now() - d.getTime();
  // 服务端时钟比手机快一点点很正常：不要显示「-1 分钟前」这种怪话，统一算「刚刚」
  if (ms < 0) return '刚刚';
  const min = Math.floor(ms / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return min + ' 分钟前';
  const h = Math.floor(min / 60);
  if (h < 24) return h + ' 小时前';
  return Math.floor(h / 24) + ' 天前';
}

// 型号归一化：与云函数 erpApi 的 normModelKey 完全同口径（改了要两边一起改）。
// ERP 编码常带空格 / 下划线 / 大小写差异（rg s2910 vs RG-S2910），
// 不归一化就大面积匹配不上，表现为「库存全是未知」——很难自查。
// ⚠️ 空格与下划线统一转成连字符，**不能直接删**：删掉会让 'rg eg3220' 变成 'rgeg3220'，
//   与库里的 'rg-eg3220' 永远对不上（这个 bug 真出现过）。
function normModel(m) {
  return String(m == null ? '' : m).trim().toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

// 读云端库存快照（毫秒级，只读库，不直连 ERP）
// 真正连 ERP 拉一次要走后台任务（见 services/erp.js 的 driveJob / type:'stock'）。
async function fetchStockSnapshot() {
  const res = await callFunction('erpApi', { action: 'stockAll' });
  // 云函数返回 {success:false} 不抛错，必须显式判断
  if (!res || res.success === false) {
    throw new Error((res && res.errMsg) || '库存查询失败');
  }
  return {
    map: flattenStockMap(res.map),
    mapped: res.mapped || {},
    updatedAt: res.updatedAt || 0
  };
}

// 大数字压缩显示：12345 → 1.2万
function stockTextOf(q) {
  if (q == null) return '—';
  const n = Number(q) || 0;
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}

// 把快照合并进商品列表：写 stock / stockMapped。
// ready=false（还没拉到映射信息）时**不写** stockMapped —— 避免首屏一片红误报。
function mergeStock(list, snapshot, ready) {
  const map = (snapshot && snapshot.map) || {};
  const mapped = (snapshot && snapshot.mapped) || {};
  return (list || []).map(function (p) {
    const key = normModel(p.model);
    const np = Object.assign({}, p);
    if (ready) np.stockMapped = mapped[key] === true;
    const hit = map[key];
    if (hit != null) np.stock = Number(hit) || 0;
    return np;
  });
}

// 单件商品的库存展示三件套：{visible, level, text}
// visible=false 表示「还不知道映射情况」，页面应当什么都不显示（而不是显示 0 或红）。
function stockView(p) {
  const mapped = (p && p.stockMapped === true);
  const unmapped = (p && p.stockMapped === false);
  if (unmapped) return { visible: true, level: 'unmapped', text: '未映射' };
  if (!mapped) return { visible: false, level: 'unknown', text: '···' };
  const q = (p && p.stock != null) ? Number(p.stock) : null;
  if (q == null) return { visible: true, level: 'unknown', text: '—' };
  return { visible: true, level: q > 0 ? 'ok' : 'zero', text: stockTextOf(q) };
}

module.exports = {
  flattenStockMap,
  stockTimeText,
  stockAgeText,
  normModel,
  fetchStockSnapshot,
  stockTextOf,
  mergeStock,
  stockView
};
