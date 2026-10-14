// services/product.js
// 商品数据层：一次取回「当前身份可见的全量商品」并做内存缓存，
// 分类切换 / 搜索全部走本地过滤 —— 避免每点一次分类就等一次云函数网络往返。
const { callFunction } = require('../utils/cloud');
const auth = require('../utils/auth');

// 缓存新鲜期：3 分钟内直接命中；超期也先用旧数据渲染，后台静默刷新（用户无感）
const TTL = 3 * 60 * 1000;

const cache = { key: '', list: null, ts: 0 };
const listeners = [];
let inflight = null; // { key, promise } 同一身份的并发请求去重
// 最近一次回源的真实来源：cloud=云端返回了商品 / mock=云端无数据走了本地示例 / error=云函数调用失败。
// 首页空状态会把它显示出来，用于快速区分「代码问题」和「数据问题」。
let lastSource = '';

// 身份指纹：角色 / 价目授权 / 放通品牌 任一变化都会让缓存自动失效，
// 不会出现「刚认证成经销商却还看到访客的价」这类串号问题。
function identityKey() {
  let role = 'visitor';
  let a = { wholesale: false, dealer: false, dealerBrands: [] };
  try {
    role = auth.getRole() || 'visitor';
    a = auth.getPricesAuthorized();
  } catch (e) { /* 启动早期 getApp 未就绪，按访客算 */ }
  return [role, a.wholesale ? 1 : 0, a.dealer ? 1 : 0, (a.dealerBrands || []).join(',')].join('|');
}

// 🚨 内置示例兜底已移除（v1.0.123）：production 交付后首页不再展示 17 款 MOCK_PRODUCTS。
//   库空（products 集合为空 / 云函数不可用）时直接返回空数组，前台显示空状态，
//   由用户到「商品管理 → 上传商品」导入真实数据。这样避免「看着有数据其实不在库里」的假象。
async function fetchAll() {
  try {
    const res = await callFunction('getProducts', { categoryId: '' });
    const list = (res && res.list) || [];
    if (!list.length) { lastSource = 'empty'; return []; }
    lastSource = 'cloud';
    return list;
  } catch (e) {
    lastSource = 'error';
    return [];
  }
}

// 供页面展示数据来源（首页空状态诊断用）
function getDataSource() {
  return lastSource || 'cloud';
}

// 🚨 严格取「数据库里的真实商品」——不回落到内置示例。**管理类页面必须用它。**
//    mockList 兜底是给「首页防空白」用的演示货，压根不在数据库里。一旦被当成真实商品管理：
//      ① 管理员看到 17 款假货，勾选/单删永远 notFound（"每个类别各留一个"，查了三遍的真凶）；
//      ② 拿它的库存 / 三档价做判断全是错的。
//    返回 { list, source }：source==='mock' 表示「云端库里没有商品，示例已被挡在门外」，
//    页面据此显示「数据库暂无商品」而不是把示例摆出来。
async function getRealProducts(options) {
  const force = !(options && options.force === false);
  const list = await getAllProducts({ force: force });
  const src = getDataSource();
  return { list: src === 'mock' ? [] : list, source: src };
}

function commit(key, list, notify) {
  cache.key = key;
  cache.list = list;
  cache.ts = Date.now();
  if (notify) {
    listeners.forEach(function (fn) { try { fn(list); } catch (e) { /* 页面已卸载 */ } });
  }
}

// 同步读缓存（身份一致且已加载）：页面用它判断「能否立即渲染、要不要显示骨架屏」
function peekProducts() {
  return cache.list && cache.key === identityKey() ? cache.list : null;
}

// 主动失效：管理员导入/更新商品后调用，保证下次进列表拿到最新数据
function invalidateProducts() {
  cache.key = '';
  cache.list = null;
  cache.ts = 0;
  inflight = null;
}

// 并行预取（登录态落地前就发出商品请求）拿到的列表，需要按「登录后」的真实身份指纹
// 重新落库：否则冷启动时按访客指纹落了库，下次进入（身份已变）会因 key 不匹配而重复回源。
// 列表内容本身与身份无关（getProducts 一次返回全部价档，显示裁剪在 applyFilter 里做），
// 所以只重写信封、不动数据。
function commitProducts(list) {
  commit(identityKey(), Array.isArray(list) ? list : [], false);
}

// 订阅静默刷新：后台回源拿到新数据后通知页面更新，全程不出现 loading
function subscribeProducts(fn) {
  listeners.push(fn);
  return function () {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

// 取当前身份可见的全量商品（优先命中缓存）。options.force = true 时强制回源。
async function getAllProducts(options) {
  const force = !!(options && options.force);
  const key = identityKey();

  if (!force && cache.list && cache.key === key) {
    // 已过期：先把旧数据给页面（0 等待），同时后台回源，回来后静默通知更新
    if (Date.now() - cache.ts >= TTL && (!inflight || inflight.key !== key)) {
      const p = fetchAll();
      inflight = { key: key, promise: p };
      p.then(function (list) {
        if (inflight && inflight.promise === p) inflight = null;
        commit(key, list, true);
      }).catch(function () {
        if (inflight && inflight.promise === p) inflight = null;
        cache.ts = Date.now(); // 回源失败也顺延一次，避免每次进页面都重试
      });
    }
    return cache.list;
  }

  // 同一个身份的请求已经在飞：搭车复用，不重复发请求
  if (inflight && inflight.key === key) {
    const list = await inflight.promise;
    commit(key, list, false);
    return list;
  }

  const p = fetchAll();
  inflight = { key: key, promise: p };
  let list;
  try {
    list = await p;
  } finally {
    if (inflight && inflight.promise === p) inflight = null;
  }
  commit(key, list, false);
  return list;
}

// 按类目向「服务端」补拉商品（仅在本地数据缺少 categoryId 时使用）。
// 场景：线上部署的 getProducts 可能还是旧版本（响应里不返回 categoryId），
// 此时前端「本地按类目过滤」会全部落空；改由服务端按数据库字段过滤，
// 不依赖响应是否带 categoryId —— 结果统一补上本次查询的 categoryId 后并入本地列表。
async function fetchByCategory(categoryId) {
  if (!categoryId) return [];
  try {
    const res = await callFunction('getProducts', { categoryId });
    const list = (res && res.list) || [];
    return list.map(function (p) {
      return p.categoryId ? p : Object.assign({}, p, { categoryId: categoryId });
    });
  } catch (e) {
    return [];
  }
}

// 兼容旧调用：按分类取（现在从全量缓存里本地筛，不再单独请求）
async function getProducts(categoryId) {
  const list = await getAllProducts();
  if (!categoryId) return list;
  return list.filter(function (p) { return p.categoryId === categoryId; });
}

async function getProductDetail(id) {
  // 首页已加载过：直接命中缓存，详情页秒开（不再等一次网络）
  const cached = peekProducts();
  if (cached) {
    const hit = cached.find(function (p) { return p.id === id; });
    if (hit) return hit;
  }
  try {
    const res = await callFunction('getProducts', { productId: id });
    if (res && res.list && res.list.length) return res.list[0];
  } catch (e) { /* 云函数不可用：同上，返回 null */ }
  // 云端查不到：返回 null（内置示例已移除，不再用 MOCK 兜底，避免详情页出现库里不存在的假商品）。
  return null;
}

// 管理员批量导入产品。products 已在前端按模板解析并映射好 categoryId。
// mode: 'overwrite'（覆盖重复项）| 'add'（跳过重复项，仅新增）
async function importProducts({ mode, products }) {
  const res = await callFunction('importProducts', { mode, products });
  // 导入成功即让缓存失效，返回首页立刻能看到新商品
  if (res && res.success) invalidateProducts();
  return res;
}

module.exports = {
  getProducts,
  getAllProducts,
  getRealProducts,
  getProductDetail,
  importProducts,
  peekProducts,
  invalidateProducts,
  commitProducts,
  subscribeProducts,
  fetchByCategory,
  getDataSource
};
