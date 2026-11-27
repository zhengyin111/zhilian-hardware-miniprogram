// 首页类别视图守门：钉死「删除即彻底」+ 「未分类计数与筛选同口径」。
// 背景：
//  ① v1.1.2：catsForBrand 兜底曾用「原始 CATEGORIES」（不过滤 deleted），与 catViewFor
//     口径不一致 → _cats 为空时点品牌，已删类别整组复活（「全部商品无类别、品牌下还有」）。
//  ② v1.1.6：21 个内置类别常量已按用户要求彻底清空，类别体系完全云端化。同时修掉
//     「未分类显示 493、点进去没有」：计数端曾用写死常量判定，自定义云端类别不在常量里
//     → 商品全被算进未分类；筛选用有效表 → 点进去为空。现在两边同走有效类别表。
const Module = require('module');
const path = require('path');
const orig = Module._load;
const ROOT = path.join(__dirname, '..');
const { CATEGORIES } = require(path.join(ROOT, 'miniprogram/utils/constants.js'));

// 云端类别：模拟管理员「＋新增」创建的类别（v1.1.6 后类别体系完全云端化）。
// id 故意不带 cat_ruijie_/cat_shengwei_ 前缀：品牌必须来自 brand 字段而不是 id 推导，
// 这也顺手验证「自定义 id 不在任何常量里」时各视图行为正确。
const CLOUD = [
  { id: 'cat_new_gateway', name: '网关', icon: '🛰', brand: '锐捷' },
  { id: 'cat_new_switch', name: '交换机', icon: '🔀', brand: '锐捷' },
  { id: 'cat_new_wireless', name: '无线', icon: '📶', brand: '锐捷' },
  { id: 'cat_new_router', name: '家用路由器', icon: '📡', brand: '锐捷' },
  { id: 'cat_new_firewall', name: '防火墙', icon: '🛡', brand: '锐捷' },
  { id: 'cat_new_acg', name: '行为管理器', icon: '🕵', brand: '锐捷' },
  { id: 'cat_new_nic', name: '网卡', icon: '🔋', brand: '锐捷' },
  { id: 'cat_new_module', name: '光模块', icon: '💡', brand: '锐捷' },
  { id: 'cat_new_cabinet', name: '机柜', icon: '🗄', brand: '锐捷' },
  { id: 'cat_new_home', name: '家用', icon: '🏠', brand: '锐捷' },
  { id: 'cat_new_security', name: '安全&云桌面', icon: '🔐', brand: '锐捷' },
  { id: 'cat_new_eoptical', name: '易光', icon: '🌐', brand: '锐捷' },
  { id: 'cat_new_service', name: '服务', icon: '🤝', brand: '锐捷' },
  { id: 'cat_new_fiber_patch', name: '光纤跳线', icon: '🔦', brand: '胜为' },
  { id: 'cat_new_fiber_tool', name: '光纤工具', icon: '🛠', brand: '胜为' },
  { id: 'cat_new_net_patch', name: '网络跳线', icon: '🔗', brand: '胜为' },
  { id: 'cat_new_net_tool', name: '网络工具', icon: '🧰', brand: '胜为' },
  { id: 'cat_new_hdmi', name: 'HDMI线', icon: '📺', brand: '胜为' },
  { id: 'cat_new_adapter', name: '转接线', icon: '🔌', brand: '胜为' },
  { id: 'cat_new_rj45', name: '水晶头', icon: '🧩', brand: '胜为' },
  { id: 'cat_new_cable', name: '网线', icon: '🧵', brand: '胜为' }
];
const ALL_IDS = CLOUD.map((c) => c.id);
const BRAND0 = '锐捷';
const brand0Cats = CLOUD.filter((c) => c.brand === BRAND0).map((c) => c.id);

const S = { deleted: [], cloudItems: [], localDeleted: [], products: [] };

Module._load = function (request, parent, isMain) {
  if (request.indexOf('utils/cloud') >= 0) return {
    callFunction: async (name, data) => {
      if (name === 'categoryMeta' && data.action === 'get') {
        return { success: true, items: S.cloudItems.slice(), deleted: S.deleted.slice(), ver: 'test' };
      }
      if (name === 'brandMeta') return { success: true, items: [], deleted: [] };
      return { success: true, list: [] };
    }
  };
  if (request.indexOf('utils/errtext') >= 0) return { humanError: (e, f) => f || '失败', explainError: () => 'x', techLine: () => '' };
  if (request.indexOf('services/product') >= 0) return {
    getAllProducts: async () => S.products, peekProducts: () => S.products,
    subscribeProducts: () => {}, invalidateProducts: () => {},
    fetchByCategory: async () => [], getDataSource: () => 'cloud',
    getLastErrorText: () => ''
  };
  // v1.3.53：首页引入 services/rank（排序数据层）。守门里不跑真实网络，统一给空实现。
  if (request.indexOf('services/rank') >= 0) return {
    getRank: async () => ({}), getLocal: () => ({}), subscribe: () => {},
    mark: () => {}, bumpLocal: () => {}, flushNow: () => {}
  };
  return orig.apply(this, arguments);
};

let captured = null;
global.Page = function (obj) { captured = obj; };
global.getApp = () => ({ globalData: { role: 'admin', pricesAuthorized: { wholesale: true, dealer: true } } });
global.wx = {
  showModal: () => {}, showToast: () => {}, showLoading: () => {}, hideLoading: () => {},
  stopPullDownRefresh: () => {}, navigateTo: () => {}, setClipboardData: () => {},
  getStorageSync: (k) => (k === 'catDeletedLocal' ? S.localDeleted.slice() : (k === 'catNameMap' ? {} : [])),
  setStorageSync: () => {}, removeStorageSync: () => {}
};

require(path.join(ROOT, 'miniprogram/pages/index/index.js'));
const proto = captured;

function mkPage(products) {
  const data = JSON.parse(JSON.stringify(proto.data));
  const p = Object.create(proto);
  p.data = data;
  p.data.isAdmin = true;
  p.setData = function (patch) { Object.assign(this.data, patch); };
  p.all = products || [];
  p.mergeStock = (l) => l; // 库存归一化与本次结论无关，直通
  return p;
}

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}

(async () => {
  console.log('首页类别视图守门（删除一致性 + 计数/筛选同口径）\n');

  // ── 场景 0：首帧不得预填类别；内置常量已清空 ──
  ok(Array.isArray(proto.data.categories) && proto.data.categories.length === 0, '🚨 首帧 categories 必须为空（预填常量 = 已删类别闪屏）');
  ok(proto.data.activeCat === '', '首帧 activeCat 落在「全部商品」');
  ok(CATEGORIES.length === 0, '🚨 内置类别常量已彻底清空（v1.1.6，用户要求不再找回）');

  // ── 场景 1：全部类别已删 + 商品已载入（商品挂着已删类别）──
  console.log('场景1：21 类全删 + 1004 款商品在已删类别上');
  S.deleted = ALL_IDS.slice(); S.localDeleted = ALL_IDS.slice(); S.cloudItems = CLOUD.slice();
  let products = [];
  for (let i = 0; i < 1004; i++) products.push({ _id: 'p' + i, categoryId: ALL_IDS[i % 3], brand: BRAND0, model: 'M' + i });
  let q = mkPage(products);
  await q.loadCategories();
  let viewAll = q.catViewFor([]);
  ok(viewAll.cats.length === 1 && viewAll.cats[0].id === '__uncat__', '「全部商品」只剩未分类桶（商品不丢）');
  ok(viewAll.cats[0].name.indexOf('1004') >= 0, '未分类桶计数 = 1004');
  let viewBrand = q.catViewFor([BRAND0]);
  ok(viewBrand.cats.length === 0, '选中品牌后侧栏为空（已删类别不复活）');
  ok((q.data.catDiag || '').indexOf('已删 21 类') >= 0, '诊断行显示「已删 21 类」');

  // ── 场景 2：全部类别已删 + 商品未载入（_cats 为空，兜底路径）──
  console.log('场景2：21 类全删 + 商品未载入（_cats 空兜底）');
  q = mkPage([]);
  await q.loadCategories();
  viewAll = q.catViewFor([]);
  ok(viewAll.cats.length === 0, '「全部商品」侧栏为空');
  viewBrand = q.catViewFor([BRAND0]);
  ok(viewBrand.cats.length === 0, '🚨 选中品牌后侧栏仍为空（兜底不过滤 deleted 的回归点）');

  // ── 场景 3：只删某品牌的全部类别 + 商品未载入 ──
  console.log('场景3：只删 ' + BRAND0 + ' 的 ' + brand0Cats.length + ' 类 + 商品未载入');
  S.deleted = brand0Cats.slice(); S.localDeleted = brand0Cats.slice();
  q = mkPage([]);
  await q.loadCategories();
  viewAll = q.catViewFor([]);
  ok(viewAll.cats.length === CLOUD.length - brand0Cats.length, '「全部商品」= 剩余 ' + (CLOUD.length - brand0Cats.length) + ' 类');
  ok(!viewAll.cats.some((c) => brand0Cats.indexOf(c.id) >= 0), '「全部商品」不含已删类别');
  viewBrand = q.catViewFor([BRAND0]);
  ok(viewBrand.cats.length === 0, '🚨 选中被删光的品牌后侧栏为空（不复活）');
  const viewOther = q.catViewFor(['胜为']);
  ok(viewOther.cats.length > 0 && viewOther.cats.every((c) => (c.brand || '') === '胜为' || c.id !== '__uncat__'), '未删品牌类别不受影响');

  // ── 场景 4：部分删除 + 商品已载入，品牌视图只显示剩余 ──
  console.log('场景4：删 1 类 + 商品已载入');
  S.deleted = [ALL_IDS[0]]; S.localDeleted = [ALL_IDS[0]];
  products = [{ _id: 'p1', categoryId: ALL_IDS[1], brand: BRAND0, model: 'X' }];
  q = mkPage(products);
  await q.loadCategories();
  viewAll = q.catViewFor([]);
  ok(!viewAll.cats.some((c) => c.id === ALL_IDS[0]), '「全部商品」不含被删的 1 类');
  ok(viewAll.cats.some((c) => c.id === ALL_IDS[1]), '「全部商品」保留其余类别');

  // ── 场景 5：🚨 计数与筛选同口径（v1.1.6 用户实测 bug 的回归点）──
  // 493 款商品全部挂在「有效云端类别」上（自定义 id，不在任何常量里）：
  // 未分类桶不该出现；就算把 activeCat 设成未分类，筛出来也必须是 0 款。
  console.log('场景5：493 款商品挂在有效云端类别 → 未分类不误计数、点进去为空');
  S.deleted = []; S.localDeleted = [];
  products = [];
  for (let i = 0; i < 493; i++) products.push({ _id: 'p' + i, categoryId: ALL_IDS[i % ALL_IDS.length], brand: i % 2 ? '锐捷' : '胜为', model: 'M' + i });
  q = mkPage(products);
  await q.loadCategories();
  ok(!q._cats.some((c) => c.id === '__uncat__'), '有效类别商品不产生「未分类」桶（以前显示 493）');
  q.data.categories = q._cats;
  q.data.activeCat = '__uncat__';
  q.data.keyword = '';
  q.data.brandFilters = [];
  await q.applyFilter();
  ok(q.data.products.length === 0, '🚨 点「未分类」→ 0 款（计数与筛选同口径，以前显示 493 点进去却空）');

  // ── 场景 6：混合数据 → 未分类只数「无类别/已删/脏 id」，且计数 == 筛选结果 ──
  console.log('场景6：混合数据（有效 490 + 已删 2 + 脏 id 1 + 无类别 1）');
  S.deleted = [ALL_IDS[0], ALL_IDS[1]]; S.localDeleted = [ALL_IDS[0], ALL_IDS[1]];
  const VALID_IDS = ALL_IDS.slice(2); // 490 款有效商品只挂在未删类别上
  products = [];
  for (let i = 0; i < 490; i++) products.push({ _id: 'v' + i, categoryId: VALID_IDS[i % VALID_IDS.length], brand: '锐捷', model: 'V' + i });
  products.push({ _id: 'd1', categoryId: ALL_IDS[0], brand: '锐捷', model: 'D1' });   // 类别已删
  products.push({ _id: 'd2', categoryId: ALL_IDS[1], brand: '锐捷', model: 'D2' });   // 类别已删
  products.push({ _id: 'g1', categoryId: '交换机', brand: '锐捷', model: 'G1' });     // 脏 id（类别名当 id）
  products.push({ _id: 'n1', categoryId: '', brand: '锐捷', model: 'N1' });           // 无类别
  q = mkPage(products);
  await q.loadCategories();
  const bucket = q._cats.filter((c) => c.id === '__uncat__')[0];
  ok(!!bucket && bucket.name === '未分类 (4)', '未分类桶计数 = 4（实际 ' + (bucket && bucket.name) + '）');
  q.data.categories = q._cats;
  q.data.activeCat = '__uncat__';
  q.data.keyword = '';
  q.data.brandFilters = [];
  await q.applyFilter();
  ok(q.data.products.length === 4, '🚨 点「未分类」→ 正好 4 款（计数 == 筛选结果）');
  ok(q.data.products.every((p) => ['d1', 'd2', 'g1', 'n1'].indexOf(p._id) >= 0), '且正是那 4 款（有效类别商品不混进桶）');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
