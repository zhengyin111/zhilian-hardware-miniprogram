// 验证「管理员视角这些类别到底在哪 + 删除是否真的生效」这条链路。
// 用 Module.require 桩替换依赖，直接跑真实的 pages/index/index.js 与 pages/admin/products/products.js。
//
// 覆盖四条结论：
//  ① v1.1.6 起内置类别常量已彻底清空（用户：彻底删除、不再找回），类别体系完全云端化——
//     constants 里 CATEGORIES/MOCK_PRODUCTS 已移除，importProducts 不得再保留写死的 id 字典；
//  ② 管理员视角显示全量类别（含 0 商品的空货架），客户 / 经销商视角隐藏空货架 → 同一个库，两种视角；
//  ③ 类别写进 categoryMeta.deleted 后真的消失（云端自定义类别同样生效）；
//  ④ 🚨 类别被删、但商品仍引用该 categoryId 时，商品落入「未分类」桶而不是凭空消失
//     （否则就是「删个类别 → 商品按类别永远选不到」的幽灵货）。
//  ⑤ 🚨 未分类「计数」与「点击筛选」必须同走有效类别表（v1.1.6：显示 493、点进去为空）。
const path = require('path');
const fs = require('fs');
const Module = require('module');
const orig = Module.prototype.require;

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram/miniprogram';
const PROJ = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';

// 云端类别：模拟管理员「＋新增」创建的 21 个类别（v1.1.6 后类别体系完全云端化）。
// id 故意不带 cat_ruijie_/cat_shengwei_ 前缀：品牌来自 brand 字段而不是 id 推导。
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
const C0 = CLOUD[0].id;   // 网关
const C1 = CLOUD[1].id;   // 交换机
const C2 = CLOUD[2].id;   // 无线
const CLAST = CLOUD[CLOUD.length - 1].id; // 网线

// ── 可控场景（每个用例重置）──
let S = { products: [], deleted: [], cloudItems: [], isAdmin: true, viewAs: '' };
const saves = [];

function cloudStub(name, data) {
  if (name === 'categoryMeta') {
    const action = (data && data.action) || '';
    if (action === 'get') return { success: true, ver: 'test-ver', items: S.cloudItems, deleted: S.deleted };
    if (action === 'save') {
      saves.push(data);
      if (S.throwOnSave) { const err = new Error('云服务调用失败，请重试'); err.errCode = -504005; throw err; }
      S.cloudItems = (data && data.items) || [];
      // saveDropsDeleted 模拟「云端在跑旧版函数」：save 返回 success 但 deleted 不落库
      if (!S.saveDropsDeleted) S.deleted = (data && data.deleted) || [];
      return { success: true, count: S.cloudItems.length };
    }
  }
  return null;
}

const stubs = {
  // ── 首页 index.js（'../../xxx'）──
  '../../services/product': {
    getAllProducts: async () => S.products, peekProducts: () => S.products,
    subscribeProducts: () => {}, invalidateProducts: () => {},
    fetchByCategory: async () => [], getDataSource: () => 'cloud',
    getLastErrorText: () => ''
  },
  '../../services/rank': {
    getRank: async () => ({}), getLocal: () => ({}), subscribe: () => {},
    mark: () => {}, bumpLocal: () => {}, flushNow: () => {}
  },
  '../../utils/clipboard': { copySimple: () => {} },
  '../../utils/auth': {
    isB2BAuthorized: () => true, waitReady: async () => {},
    isAdmin: () => S.isAdmin, getViewAs: () => S.viewAs
  },
  '../../utils/cloud': { callFunction: async (n, d) => cloudStub(n, d) },
  '../../services/erp': { erpApiStockAll: async () => ({ map: {}, updatedAt: Date.now() }), driveJob: async () => ({ ok: true }) },
  '../../services/stock': {
    flattenStockMap: () => ({}), stockTimeText: () => '刚刚',
    normModel: (m) => String(m == null ? '' : m).toUpperCase()
  },
  '../../utils/share': { shareCard: () => ({}), timelineCard: () => ({}) },
  '../../utils/errtext': { humanError: (e, f) => f || '失败' },

  // ── 商品管理页 products.js（'../../../xxx'）──
  '../../../utils/clipboard': { copySimple: () => {} },
  '../../../services/product': {
    getRealProducts: async () => ({ list: S.products, source: 'cloud' }),
    invalidateProducts: () => {}
  },
  '../../../utils/cloud': { callFunction: async (n, d) => cloudStub(n, d) },
  '../../../utils/auth': {
    isAdmin: () => S.isAdmin, isRealAdmin: () => S.isAdmin, getRole: () => 'admin',
    getRealRole: () => 'admin', getViewAs: () => S.viewAs, setViewAs: () => {}
,
    isPlatformManager: () => true, isSuper: () => true
  },
  '../../../utils/modal': { confirm: async () => ({ ok: true }) },
  '../../../services/erp': { driveJob: async () => ({ ok: true }) },
  '../../../services/stock': {
    fetchStockSnapshot: async () => ({ map: {}, updatedAt: Date.now() }),
    mergeStock: (l) => l, stockView: () => ({ visible: false, level: '', text: '' }),
    stockTimeText: () => '刚刚'
  },
  '../../../utils/errtext': { humanError: (e, f) => f || '失败', techLine: () => 'errCode -1 · stub' },
  '../../../utils/share': { shareCard: () => ({}), timelineCard: () => ({}) }
};

Module.prototype.require = function (id) {
  if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
  return orig.apply(this, arguments);
};

let captured = null;
global.Page = function (obj) { captured = obj; };
global.getApp = () => ({ globalData: { role: 'admin', pricesAuthorized: {} } });
// wx 桩：弹窗/提示全部留痕（断言「删不掉时给了诊断、而不是假成功」），本地存储用内存模拟
const calls = { modal: [], toast: [] };
const storage = {};
global.wx = {
  showModal: (o) => calls.modal.push(o), showToast: (o) => calls.toast.push(o),
  showLoading: () => {}, hideLoading: () => {},
  stopPullDownRefresh: () => {}, navigateTo: () => {}, setClipboardData: () => {},
  setStorageSync: (k, v) => { storage[k] = v; }, getStorageSync: (k) => storage[k],
  removeStorageSync: (k) => { delete storage[k]; }
};

// constants 用真实文件（本脚本要断言的就是它）
const constantsSrc = fs.readFileSync(path.join(ROOT, 'utils/constants.js'), 'utf8');
require(path.join(ROOT, 'pages/index/index.js'));
const indexProto = captured;
require(path.join(ROOT, 'pages/admin/products/products.js'));
const productsProto = captured;

let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('  ✔', label); }
  else { fail++; console.log('  ✘', label); }
}
function mkPage(proto) {
  const p = Object.create(proto);
  p.data = JSON.parse(JSON.stringify(proto.data));
  p.setData = function (o) { Object.assign(this.data, o); };
  return p;
}
function mkIndex() {
  const p = mkPage(indexProto);
  p.mergeStock = (l) => l;    // 库存归一化与本次结论无关，直通
  return p;
}
function reset(over) {
  S = Object.assign({ products: [], deleted: [], cloudItems: [], isAdmin: true, viewAs: '', saveDropsDeleted: false }, over || {});
  saves.length = 0;
  calls.modal.length = 0;
  calls.toast.length = 0;
  Object.keys(storage).forEach((k) => { delete storage[k]; });
}

(async () => {
  // ══ T1 内置类别常量已彻底清空 + importProducts 不再有写死字典 ══
  console.log('T1 v1.1.6：内置类别常量清空，类别体系完全云端化');
  ok(!/\bCATEGORIES\b/.test(constantsSrc) && !/\bMOCK_PRODUCTS\b/.test(constantsSrc), '🚨 constants 里内置类别/示例常量已移除');
  const impSrc = fs.readFileSync(path.join(PROJ, 'cloudfunctions/importProducts/index.js'), 'utf8');
  ok(impSrc.indexOf('VALID_CAT_IDS') < 0, '🚨 importProducts 不再有写死的 id 字典（任何字典都是复活入口）');
  ok(impSrc.indexOf('loadValidCatIds') >= 0 && impSrc.indexOf("config').doc('categories')") >= 0,
    'importProducts 有效类别改为动态读云端 categoryMeta');
  const cleanSrc = fs.readFileSync(path.join(PROJ, 'cloudfunctions/dbClean/index.js'), 'utf8');
  ok(cleanSrc.indexOf('purgeRemovedCats') < 0, 'dbClean 不再有 purgeRemovedCats 历史动作');

  // ══ T2 管理员视角：0 商品也把 21 类全列出来 ══
  console.log('T2 管理员视角：0 款商品仍显示全量类别');
  reset({ isAdmin: true, cloudItems: CLOUD.slice() });
  let p = mkIndex();
  p.all = [];
  await p.loadCategories();
  ok(p.isBrowseMode() === false, '管理员视角 isBrowseMode=false（不隐藏空货架）');
  ok(p._cats.length === 21, '左栏 = 21 类（实际 ' + p._cats.length + '）');
  ok(p.catViewFor([]).cats.length === 21, 'catViewFor([]) = 21 类');

  // ══ T3 客户 / 经销商视角：空货架隐藏 ══
  console.log('T3 客户视角：同一个库、0 商品 → 类别全部隐藏');
  reset({ isAdmin: false, cloudItems: CLOUD.slice() });
  p = mkIndex();
  p.all = [];
  await p.loadCategories();
  ok(p.isBrowseMode() === true, '客户视角 isBrowseMode=true（隐藏空货架）');
  ok(p.catViewFor([]).cats.length === 0, '左栏 0 类（实际 ' + p.catViewFor([]).cats.length + '）');

  // ══ T4 删除生效：写进 deleted，云端自定义类别同样消失 ══
  console.log('T4 删除生效：deleted 排除列表（含云端自定义类别）');
  reset({ cloudItems: CLOUD.slice(), deleted: [C0, C1] });
  p = mkIndex();
  p.all = [];
  await p.loadCategories();
  const names4 = p.catViewFor([]).cats.map((c) => c.name);
  ok(p._cats.length === 19, '删 2 条后 = 19 类（实际 ' + p._cats.length + '）');
  ok(names4.indexOf('网关') < 0 && names4.indexOf('交换机') < 0, '被删的「网关 / 交换机」不再出现');
  ok(names4.indexOf('无线') >= 0, '未删的「无线」仍在');

  // ══ T5 🚨 删了类别、商品还引用它 → 落「未分类」，不消失 ══
  console.log('T5 删类别后仍被商品引用 → 商品落「未分类」而非消失');
  const demo = [
    { id: 'A', model: 'A', categoryId: C1, brand: '锐捷' },  // 类别已被删
    { id: 'B', model: 'B', categoryId: '交换机', brand: '锐捷' }, // 旧脏数据：类别名当 id
    { id: 'C', model: 'C', categoryId: '', brand: '锐捷' }    // 无类别
  ];
  reset({ products: demo, cloudItems: CLOUD.slice(), deleted: [C1], isAdmin: true });
  p = mkIndex();
  p.all = demo;
  await p.loadCategories();
  const uncat = p._cats.filter((c) => c.id === '__uncat__')[0];
  ok(!!uncat, '出现「未分类」桶');
  ok(uncat && uncat.name === '未分类 (3)', '未分类计数 = 3（实际 ' + (uncat && uncat.name) + '）');
  ok(p._cats.filter((c) => c.id === C1).length === 0, '被删的类别没有偷偷回来');
  // 首页「选未分类」能看到全部 3 款（含类别被删的那款）——计数与筛选同口径
  p.data.categories = p._cats;
  p.data.activeCat = '__uncat__';
  p.data.keyword = '';
  p.data.brandFilters = [];
  await p.applyFilter();
  ok(p.data.products.length === 3, '首页选「未分类」→ 3 款全可见（实际 ' + p.data.products.length + '）');

  // ══ T5b 🚨 有效云端类别上的商品：不进未分类、点未分类也选不到（v1.1.6 回归点）══
  console.log('T5b 有效云端类别商品 ↔ 未分类计数/筛选同口径');
  const valid = [
    { id: 'V1', model: 'V1', categoryId: C0, brand: '锐捷' },
    { id: 'V2', model: 'V2', categoryId: CLAST, brand: '胜为' },
    { id: 'V3', model: 'V3', categoryId: '交换机', brand: '锐捷' } // 脏 id → 未分类
  ];
  reset({ products: valid, cloudItems: CLOUD.slice(), isAdmin: true });
  p = mkIndex();
  p.all = valid;
  await p.loadCategories();
  const bucket5b = p._cats.filter((c) => c.id === '__uncat__')[0];
  ok(!!bucket5b && bucket5b.name === '未分类 (1)', '只有脏 id 那款进未分类（实际 ' + (bucket5b && bucket5b.name) + '）');
  p.data.categories = p._cats;
  p.data.activeCat = '__uncat__';
  p.data.keyword = '';
  p.data.brandFilters = [];
  await p.applyFilter();
  ok(p.data.products.length === 1 && p.data.products[0].id === 'V3', '点「未分类」→ 正好脏 id 那 1 款（有效类别商品不混入）');

  // ══ T6 商品管理页同口径 ══
  console.log('T6 商品管理页：同一份数据同样口径');
  reset({ products: demo, cloudItems: CLOUD.slice(), deleted: [C1], isAdmin: true });
  let q = mkPage(productsProto);
  await q.load();
  const qUncat = q.data.categories.filter((c) => c.id === '__uncat__')[0];
  ok(!!qUncat && qUncat.name === '未分类 (3)', '管理页也出现「未分类 (3)」');
  ok(q.data.catList.every((c) => c.id !== '__uncat__'), '「未分类」不出现在可删除列表里');
  q.setCat({ currentTarget: { dataset: { c: '__uncat__' } } });
  ok(q.data.list.length === 3, '管理页选「未分类」→ 3 款可见（实际 ' + q.data.list.length + '）');

  // ══ T7 类别管理多选批量删除 ══
  console.log('T7 类别管理：多选批量删除（写入 deleted 并重建侧栏）');
  reset({ isAdmin: true, cloudItems: CLOUD.slice() });
  q = mkPage(productsProto);
  await q.load();
  ok(q.data.catList.length === 21, '管理页类别列表 = 21（实际 ' + q.data.catList.length + '）');
  const ids = q.data.catList.slice(0, 3).map((c) => c.id);
  ids.forEach((id) => q.toggleCatSelect(id));
  ok(q.data.catSelectedCount === 3, '勾选 3 个 → 计数 3（实际 ' + q.data.catSelectedCount + '）');
  q.toggleCatSelectAll();
  ok(q.data.catSelectedCount === 21 && q.data.catSelectAll === true, '全选 → 21 / selectAll=true');
  q.toggleCatSelectAll();
  ok(q.data.catSelectedCount === 0 && q.data.catSelectAll === false, '再点全选 → 清空 / selectAll=false');
  ids.forEach((id) => q.toggleCatSelect(id));
  await q.batchDeleteCats();
  ok(saves.length === 1, '只提交 1 次 categoryMeta.save（实际 ' + saves.length + '）');
  ok(S.deleted.length === 3 && ids.every((id) => S.deleted.indexOf(id) >= 0),
    'deleted 已写入 3 个 id（实际 ' + S.deleted.length + '）');
  ok(q.data.catList.length === 18, '删除后列表 = 18（实际 ' + q.data.catList.length + '）');
  ok(ids.every((id) => !q.data.catList.some((c) => c.id === id)), '被删类别已从列表移除');
  ok(q.data.catSelectMode === false && q.data.catSelectedCount === 0, '删除后自动退出多选态并清空勾选');

  // ══ T8 单条删除也走同一条链 ══
  console.log('T8 单条删除：同样写 deleted');
  reset({ isAdmin: true, cloudItems: CLOUD.slice() });
  q = mkPage(productsProto);
  await q.load();
  await q.deleteCat({ currentTarget: { dataset: { id: CLAST } } });
  ok(S.deleted.indexOf(CLAST) >= 0, '「网线」已写入 deleted');
  ok(!q.data.categories.some((c) => c.id === CLAST), '「网线」已从侧栏类别移除');
  ok(q.data.catList.length === 20, '列表 = 20（实际 ' + q.data.catList.length + '）');

  // ══ T9 删除即彻底：恢复入口已移除 ══
  // 需求变更（v1.0.140 / v1.1.4）：管理员要求「删除就彻底删除，不要恢复按钮」。
  console.log('T9 删除即彻底：无恢复入口');
  reset({ cloudItems: CLOUD.slice(), deleted: CLOUD.map((c) => c.id), isAdmin: true }); // 全部 21 个类别被删
  q = mkPage(productsProto);
  await q.load();
  ok(q.data.catList.length === 0, '全部类别进 deleted → 弹层空（实际 ' + q.data.catList.length + '）');
  q.openCatManage();
  ok(q.data.catHiddenCount === undefined || q.data.catHiddenCount === 0, 'openCatManage 不再计算「被隐藏内置数」（恢复入口已移除）');
  ok(typeof q.restoreDefaultCats !== 'function', 'restoreDefaultCats 已移除（无恢复按钮）');

  // ══ T10 删除即彻底、无恢复入口（v1.1.4 改写）══
  // 背景：v1.0.144 曾为「删空后干瞪眼」加过「已删除」区 + 逐个恢复；用户已明确要求
  // 「取消类别删除后的恢复功能」（与 v1.0.140「不要恢复按钮」同一立场）。钉死：
  // 恢复相关函数/状态一律不存在；删空后弹层只给「新增」引导。
  console.log('T10 删除即彻底：无恢复入口');
  reset({ cloudItems: CLOUD.slice(), deleted: CLOUD.map((c) => c.id), isAdmin: true });
  q = mkPage(productsProto);
  await q.load();
  q.openCatManage();
  ok(q.data.catList.length === 0, '全部删除后弹层列表为空（实际 ' + q.data.catList.length + '）');
  ok(typeof q.restoreCat !== 'function', '🚨 restoreCat 已移除（无恢复入口）');
  ok(typeof q.toggleDeleted !== 'function', '🚨 toggleDeleted 已移除');
  ok(typeof q.buildDeletedCatList !== 'function', '🚨 buildDeletedCatList 已移除');
  ok(q.data.deletedCats === undefined, '🚨 data 无 deletedCats 字段');
  ok(q.data.showDeleted === undefined, '🚨 data 无 showDeleted 字段');
  ok(S.deleted.length === 21, '云端 deleted 仍是 21 个（删除保持彻底）');

  // ══ T11 「未分类」桶永远删不掉 + 删除链路全量加固（v1.0.145）══
  // 背景：deleteCat/saveCatEdit 重建 catList 时漏过滤 UNCAT，弹层里冒出带「删除」按钮的
  // 「未分类」行——它是自动归集桶，mergeCats 无条件追加，点了永远删不掉（本次根因）。
  console.log('T11 「未分类」桶不可删 + 删除链路加固');
  // ① 直接删 __uncat__：拦截，绝不发起 save
  reset({ products: demo, cloudItems: CLOUD.slice(), isAdmin: true });
  q = mkPage(productsProto);
  await q.load();
  await q.deleteCat({ currentTarget: { dataset: { id: '__uncat__' } } });
  ok(saves.length === 0, '删除「未分类」被拦截（未发起 save）');
  ok(calls.toast.some((t) => /不能删除/.test((t && t.title) || '')), '并提示「未分类」不能删除');
  // ② deleteCat 后 catList 仍不含「未分类」桶（此前漏过滤，桶带删除按钮混进列表）
  reset({ products: demo, cloudItems: CLOUD.slice(), isAdmin: true });
  q = mkPage(productsProto);
  await q.load();
  await q.deleteCat({ currentTarget: { dataset: { id: CLAST } } });
  ok(q.data.catList.every((c) => c.id !== '__uncat__'), '单条删除后，弹层列表仍无「未分类」行');
  ok(S.deleted.indexOf('__uncat__') < 0, 'deleted 里没有混入 __uncat__ 垃圾 id');
  // ③ saveCatEdit（新增）后 catList 也不含桶
  reset({ products: demo, cloudItems: CLOUD.slice(), isAdmin: true });
  q = mkPage(productsProto);
  await q.load();
  q.setData({ catEdit: { mode: 'add', id: '', name: '测试新类', icon: '📦', brand: '锐捷', brandIndex: 0 } });
  await q.saveCatEdit();
  ok(q.data.catList.every((c) => c.id !== '__uncat__'), '新增类别后，弹层列表仍无「未分类」行');
  ok(q.data.catList.some((c) => c.name === '测试新类'), '新类别已入列');
  // ④ deleted 里就算残留 __uncat__ 垃圾 id，桶也必须照常显示（首页 + 管理页同口径）
  reset({ products: demo, cloudItems: CLOUD.slice(), deleted: ['__uncat__'], isAdmin: true });
  p = mkIndex();
  p.all = demo;
  await p.loadCategories();
  ok(p._cats.some((c) => c.id === '__uncat__'), '首页：deleted 含 __uncat__ 垃圾 id，桶仍显示');
  q = mkPage(productsProto);
  await q.load();
  ok(q.data.categories.some((c) => c.id === '__uncat__'), '管理页：deleted 含 __uncat__ 垃圾 id，桶仍显示');
  // ⑤ 🚨 落库校验：云端跑旧版函数（save 丢弃 deleted）→ 弹「删除未生效」诊断，绝不假报成功
  reset({ isAdmin: true, cloudItems: CLOUD.slice(), saveDropsDeleted: true });
  q = mkPage(productsProto);
  await q.load();
  await q.deleteCat({ currentTarget: { dataset: { id: CLAST } } });
  ok(calls.modal.some((m) => m && m.title === '删除未生效'), '旧版云函数 → 弹出「删除未生效」诊断');
  ok(!calls.toast.some((t) => (t && t.title) === '已删除'), '未假报「已删除」成功提示');
  // ⑥ 删除后会话内缓存同步：不重新 load 直接开弹层，列表立刻反映删除结果
  reset({ isAdmin: true, cloudItems: CLOUD.slice() });
  q = mkPage(productsProto);
  await q.load();
  await q.deleteCat({ currentTarget: { dataset: { id: CLAST } } });
  q.openCatManage();
  ok(!q.data.catList.some((c) => c.id === CLAST), '删除后即刻开弹层，列表已不含刚删的类别');
  // ⑦ 调用层失败（未知 errCode）→ 弹窗带「失败环节 + 技术细节」，不再只有一句兜底话
  reset({ isAdmin: true, cloudItems: CLOUD.slice(), throwOnSave: true });
  q = mkPage(productsProto);
  await q.load();
  await q.deleteCat({ currentTarget: { dataset: { id: CLAST } } });
  const failModal = calls.modal.filter((m) => m && m.title === '删除失败')[0];
  ok(!!failModal, 'save 抛错 → 弹「删除失败」');
  ok(failModal && /失败环节：保存类别配置/.test(failModal.content), '弹窗标明失败在「保存类别配置」环节');
  ok(failModal && /errCode -504005/.test(failModal.content) && /截图/.test(failModal.content), '弹窗带 errCode 技术细节并引导截图回传');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
