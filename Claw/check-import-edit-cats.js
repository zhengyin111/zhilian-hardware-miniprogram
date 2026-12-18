// 守门：本轮三个反馈的修复行为
//  ① 上传/导入商品的类别映射（问题 1）：
//     - 类别名 → id 只认「当前有效类别」（云端 ∪ 内置 − 已删）
//     - 自定义类别（管理员新增）能映射到云端 id
//     - 已删除的类别 / 陌生名字 → 返回 ''（绝不把类别名原文当 id 落库）
//     - mapTable 全流程：陌生类别行进 catWarnCount，不丢行
//  ② 商品编辑页类别回填（问题 2）：
//     - 商品只有 categoryId、缺 categoryName（历史导入数据）→ 回填后显示名字
//     - 商品 brand 与类别 brand 推导不一致 → 当前类别不清空、名字有值
//     - 商品挂在已删类别上 → 下拉含当前类别、但不含其他已删类别
//  ③ 类别编辑移除图标项（问题 3）：
//     - onCatEditIcon 不存在；wxml 无图标输入框；保存时 icon 固定 '📦'
const path = require('path');
const fs = require('fs');
const Module = require('module');
const orig = Module.prototype.require;

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram/miniprogram';
const PROJ = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';

// ── 可控云端场景 ──
let S = { cloudItems: [], deleted: [], products: [] };

function cloudStub(name, data) {
  if (name === 'categoryMeta') {
    const action = (data && data.action) || '';
    if (action === 'get') return { success: true, ver: 'test-ver', items: S.cloudItems, deleted: S.deleted };
    if (action === 'save') {
      S.cloudItems = (data && data.items) || [];
      S.deleted = (data && data.deleted) || [];
      return { success: true, count: S.cloudItems.length };
    }
  }
  if (name === 'brandMeta') return { success: true, items: [], deleted: [] };
  return null;
}

const stubs = {
  // import.js（'../../xxx'）
  '../../utils/constants': require(path.join(ROOT, 'utils/constants.js')),
  '../../utils/auth': { isAdmin: () => true },
  '../../utils/cloud': { callFunction: async (n, d) => cloudStub(n, d) },
  '../../utils/share': { shareCard: () => ({}), timelineCard: () => ({}) },
  '../../services/product': {
    getProducts: async () => S.products,
    importProducts: async () => ({ success: true, added: 0, updated: 0, skipped: 0, warnings: [] })
  },
  './vendor/xlsx.full.min.js': null, // 置空：解析库不在本次验证范围（try/catch 已容错）

  // edit.js（'../../../xxx'）
  '../../../utils/constants': require(path.join(ROOT, 'utils/constants.js')),
  '../../../utils/cloud': { callFunction: async (n, d) => cloudStub(n, d) },
  '../../../utils/auth': { isAdmin: () => true },
  '../../../utils/modal': { confirm: async () => ({ ok: true }) },
  '../../../utils/share': { shareCard: () => ({}), timelineCard: () => ({}) },
  '../../../services/product': {
    getProductDetail: async (id) => (S.products.find((p) => p._id === id) || null),
    invalidateProducts: () => {}
  }
};

Module.prototype.require = function (id) {
  if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
  return orig.apply(this, arguments);
};

const storage = {};
global.wx = {
  showModal: () => {}, showToast: () => {}, showLoading: () => {}, hideLoading: () => {},
  stopPullDownRefresh: () => {}, navigateTo: () => {}, setClipboardData: () => {},
  setStorageSync: (k, v) => { storage[k] = v; },
  getStorageSync: (k) => storage[k],
  removeStorageSync: (k) => { delete storage[k]; }
};

let captured = null;
global.Page = function (obj) { captured = obj; };
global.getApp = () => ({ globalData: { role: 'admin', pricesAuthorized: {} } });

const { CATEGORIES } = require(path.join(ROOT, 'utils/constants.js'));
require(path.join(ROOT, 'pages/admin/import.js'));
const importProto = captured;
require(path.join(ROOT, 'pages/admin/products/edit.js'));
const editProto = captured;

let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('  ✔', label); }
  else { fail++; console.log('  ✘', label); }
}
function mkPage(proto) {
  const p = Object.create(proto);
  p.data = JSON.parse(JSON.stringify(proto.data));
  // setData 桩：支持 'a.b.c' 路径赋值与回调（对齐真实小程序行为）
  p.setData = function (o, cb) {
    Object.keys(o).forEach((k) => {
      if (k.indexOf('.') >= 0) {
        const segs = k.split('.');
        let t = this.data;
        for (let i = 0; i < segs.length - 1; i++) {
          if (!t[segs[i]]) t[segs[i]] = {};
          t = t[segs[i]];
        }
        t[segs[segs.length - 1]] = o[k];
      } else {
        this.data[k] = o[k];
      }
    });
    if (typeof cb === 'function') cb();
  };
  return p;
}
function reset(over) {
  S = Object.assign({ cloudItems: [], deleted: [], products: [] }, over || {});
  Object.keys(storage).forEach((k) => { delete storage[k]; });
}

// v1.1.6：内置类别常量已彻底清空，BUILTIN/BUILTIN2 改为「云端类别」模拟
// （与线上一致：管理员用＋新增创建、id 为自定义 id、品牌来自 brand 字段）。
const BUILTIN = { id: 'cat_new_gateway', name: '网关', brand: '锐捷' };
const BUILTIN2 = { id: 'cat_new_switch', name: '交换机', brand: '锐捷' };
const CUSTOM = { id: 'cat_ruijie_fiber_1690000000000', name: '光纤配件', brand: '锐捷' };
const CLOUD3 = [BUILTIN, BUILTIN2, CUSTOM];

(async () => {
  // ══ T0 内置类别常量已清空（v1.1.6）══
  console.log('T0 内置类别常量清空：类别体系完全云端化');
  ok(CATEGORIES.length === 0, '🚨 constants.CATEGORIES 已清空（21 个内置类别彻底移除）');

  // ══ T1 导入类别映射：只认当前有效类别 ══
  console.log('T1 导入映射：类别名 → id（云端 ∪ 内置 − 已删；v1.1.6 起内置为空，全部走云端）');
  reset({
    cloudItems: CLOUD3.slice(),
    deleted: [BUILTIN2.id]   // 「交换机」已被管理员删除
  });
  let q = mkPage(importProto);
  await q.loadCatMap();
  ok(q.catNameToId(BUILTIN.name) === BUILTIN.id, '未删的云端类别名 → 云端 id');
  ok(q.catNameToId(CUSTOM.name) === CUSTOM.id, '自定义类别名 → 云端 id（以前映射不上）');
  ok(q.catNameToId(BUILTIN2.name) === '', '已删除的类别名 → 空串（以前照样返回 id → 商品落未分类）');
  ok(q.catNameToId('完全不存在的类别') === '', '陌生类别名 → 空串（以前返回名字原文当 id → 脏数据）');
  ok(q.catNameToId('') === '' && q.catNameToId(undefined) === '', '空值 → 空串');

  // 本地已删记录也要生效（云端 get 偶发失败时）
  reset({ cloudItems: CLOUD3.slice(), deleted: [] });
  storage['catDeletedLocal'] = [BUILTIN2.id];
  q = mkPage(importProto);
  await q.loadCatMap();
  ok(q.catNameToId(BUILTIN2.name) === '', '本地已删记录同样排除（云端∪本地并集）');
  ok(q.catNameToId(BUILTIN.name) === BUILTIN.id, '本地已删不影响其他类别');

  // ══ T2 mapTable 全流程：陌生类别行进 catWarn，不丢行 ══
  console.log('T2 mapTable：映射不到的类别 → catWarn 计数，行不丢');
  reset({ cloudItems: CLOUD3.slice(), deleted: [BUILTIN2.id] });
  q = mkPage(importProto);
  const matrix = [
    ['品牌', '产品类别', '型号', '参数', '单位', '零售价', '成本价', '经销商价', '库存', '图片'],
    ['锐捷', BUILTIN.name, 'RG-OK-1', 'p', '台', 100, 80, 70, 5, ''],
    ['锐捷', CUSTOM.name, 'RG-OK-2', 'p', '台', 100, 80, 70, 5, ''],
    ['锐捷', BUILTIN2.name, 'RG-DEL', 'p', '台', 100, 80, 70, 5, ''],   // 已删类别
    ['锐捷', '野生类别', 'RG-WHO', 'p', '台', 100, 80, 70, 5, '']        // 陌生类别
  ];
  const r = await q.mapTable({ rows: matrix, idx: { brand: 0, categoryName: 1, model: 2, summary: 3, unitRaw: 4, retailPrice: 5, wholesalePrice: 6, dealerPrice: 7, stock: 8, imagesRaw: 9, paramsRaw: -1 }, headerRow: 0 });
  ok(r.validCount === 4, '4 行全部保留（实际 ' + r.validCount + '）');
  ok(r.catWarnCount === 2, '2 行类别待确认（实际 ' + r.catWarnCount + '）');
  ok(r.catWarnNames.length === 2 && r.catWarnNames.indexOf(BUILTIN2.name) >= 0 && r.catWarnNames.indexOf('野生类别') >= 0,
    'catWarnNames 含已删类别名与陌生名');
  ok(r.rows[0].categoryId === BUILTIN.id && r.rows[1].categoryId === CUSTOM.id, '正常行的 categoryId 正确');
  ok(r.rows[2].categoryId === '__uncat__' && r.rows[3].categoryId === '__uncat__',
    '问题行 categoryId=未分类桶（v1.5.46：不丢行，落 __uncat__ 待归类）');
  ok(r.rows.every((p) => !p.catWarn || p.model), 'catWarn 行带得上型号');

  // ══ T3 编辑页：缺 categoryName 的历史商品 → 回填显示 ══
  console.log('T3 编辑页回填：已有类别的商品打开就有值');
  // 场景 A：只有 categoryId、categoryName 为空（早期导入数据）——走真实 loadProduct 流程
  reset({ cloudItems: CLOUD3.slice(), deleted: [], products: [{ _id: 'p1', brand: '锐捷', categoryId: BUILTIN.id, categoryName: '' }] });
  q = mkPage(editProto);
  await q.loadMeta();
  await q.loadProduct('p1');
  ok(q.data.product.categoryId === BUILTIN.id, '当前类别未丢');
  ok(q.data.product.categoryName === BUILTIN.name,
    'categoryName 用选中项名字回填（实际 ' + JSON.stringify(q.data.product.categoryName) + '）');
  ok(q.data.categoryIndex >= 0 && q.data.catOptions[q.data.categoryIndex] && q.data.catOptions[q.data.categoryIndex].id === BUILTIN.id,
    'picker 索引指向当前类别');

  // 场景 B：商品 brand 与类别 brand 推导不一致 → 当前类别不清空、名字有值
  reset({ cloudItems: CLOUD3.slice(), deleted: [], products: [{ _id: 'p2', brand: '胜为', categoryId: BUILTIN.id, categoryName: '' }] });
  q = mkPage(editProto);
  await q.loadMeta();
  await q.loadProduct('p2');
  ok(q.data.product.categoryId === BUILTIN.id, '品牌推导不一致时当前类别不清空（以前被清空 → 默认类别空）');
  ok(q.data.product.categoryName === BUILTIN.name, '名字已回填');

  // ══ T4 编辑页：挂在已删类别上的商品 ══
  console.log('T4 编辑页：商品挂已删类别 → 当前类别可选、其他已删类别不复活');
  reset({
    cloudItems: CLOUD3.slice(),
    deleted: [BUILTIN.id, BUILTIN2.id],
    products: [{ _id: 'p3', brand: '锐捷', categoryId: BUILTIN.id, categoryName: BUILTIN.name }]
  });
  q = mkPage(editProto);
  await q.loadMeta();
  await q.loadProduct('p3');
  const opts = q.data.catOptions.map((c) => c.id);
  ok(opts.indexOf(BUILTIN.id) >= 0, '当前所挂已删类别在下拉里（能显示当前值）');
  ok(opts.indexOf(BUILTIN2.id) < 0, '其他已删类别不在下拉里（不复活）');
  ok(opts.indexOf(CUSTOM.id) >= 0, '自定义类别在下拉里');
  ok(q.data.product.categoryId === BUILTIN.id && q.data.product.categoryName === BUILTIN.name, '打开后类别有值');

  // ══ T5 图标项移除 ══
  console.log('T5 类别编辑：图标输入项已移除');
  ok(typeof importProto !== 'undefined' && typeof editProto !== 'undefined', '页面加载正常');
  const prodSrc = fs.readFileSync(path.join(ROOT, 'pages/admin/products/products.js'), 'utf8');
  ok(prodSrc.indexOf('onCatEditIcon') < 0, 'products.js 无 onCatEditIcon');
  ok(!/icon:\s*ed\.icon/.test(prodSrc), '保存逻辑不再读 ed.icon');
  const wxmlSrc = fs.readFileSync(path.join(ROOT, 'pages/admin/products/products.wxml'), 'utf8');
  ok(wxmlSrc.indexOf('图标（emoji）') < 0 && wxmlSrc.indexOf('onCatEditIcon') < 0, 'wxml 无图标输入框');

  // ══ T6 dbClean 脏数据判定不误伤 + 彻底清除已删类别 ══
  console.log('T6 dbClean：脏数据判定 = 云端 ∪ 未分类桶；purgeRemovedCats 存在');
  const cleanSrc = fs.readFileSync(path.join(PROJ, 'cloudfunctions/dbClean/index.js'), 'utf8');
  ok(cleanSrc.indexOf('loadValidCatIds') >= 0, 'dbClean 有 loadValidCatIds（动态有效类别）');
  ok(/validCatIds\s*=/.test(cleanSrc) && /_\.nin\(validArr\)/.test(cleanSrc),
    '判定走动态有效类别（v1.4.4：validCatIds → validArr → _.nin 定向查脏，不再写死白名单）');
  ok(!/const\s+VALID_CAT_IDS\s*=/.test(cleanSrc), '🚨 不再有写死的 21 类白名单（v1.1.6 随常量清空移除）');
  ok(/UNCAT_ID = '__uncat__'/.test(cleanSrc), '未分类桶 id 视为合法归属');
  ok(cleanSrc.indexOf("action === 'purgeRemovedCats'") >= 0, 'dbClean 有 purgeRemovedCats 动作');
  ok(/dryRun/.test(cleanSrc) && /afterDeleted/.test(cleanSrc), 'purgeRemovedCats 支持 dryRun 预览 + 回读校验（不假报成功）');

  // ══ T7 清理入口已移除（v1.5.88）：清理脏数据 / 清测试数据 / 彻底清除已删类别日常不再需要 ══
  console.log('T7 商品管理三个清理入口已移除（脏数据/测试数据/已删类别）');
  const prodSrc7 = fs.readFileSync(path.join(ROOT, 'pages/admin/products/products.js'), 'utf8');
  const wxmlSrc2 = fs.readFileSync(path.join(ROOT, 'pages/admin/products/products.wxml'), 'utf8');
  ok(prodSrc7.indexOf('async cleanDirty') < 0 && prodSrc7.indexOf('async purgeSeed') < 0 && prodSrc7.indexOf('async purgeRemovedCats') < 0,
    'products.js 仍残留清理脏数据/测试数据/已删类别方法');
  ok(wxmlSrc2.indexOf('bindtap="cleanDirty"') < 0 && wxmlSrc2.indexOf('bindtap="purgeSeed"') < 0 && wxmlSrc2.indexOf('bindtap="purgeRemovedCats"') < 0,
    'products.wxml 仍残留清理脏数据/测试数据/已删类别按钮');
  ok(wxmlSrc2.indexOf('清理脏数据') < 0 && wxmlSrc2.indexOf('清测试数据') < 0 && wxmlSrc2.indexOf('彻底清除已删类别') < 0,
    'products.wxml 仍残留清理入口文案');

  // ══ T8 类别名缓存：内置常量清空后购物车/搜索仍查得到类别名 ══
  console.log('T8 类别名缓存（catNameMap）');
  const constSrc = fs.readFileSync(path.join(ROOT, 'utils/constants.js'), 'utf8');
  ok(constSrc.indexOf('function writeCatNameMap') >= 0 && constSrc.indexOf('catNameMap') >= 0, 'constants.js 有 writeCatNameMap（页面加载类别时写缓存）');
  ok(prodSrc7.indexOf('writeCatNameMap(categories)') >= 0, '商品管理页 load 后写缓存');
  const idxSrc = fs.readFileSync(path.join(ROOT, 'pages/index/index.js'), 'utf8');
  ok(idxSrc.indexOf('writeCatNameMap(cats)') >= 0, '首页 loadCategories 后写缓存');
  const cartSrc = fs.readFileSync(path.join(ROOT, 'utils/cart.js'), 'utf8');
  ok(cartSrc.indexOf("getStorageSync('catNameMap')") >= 0, '购物车类别名查找读缓存（常量清空后不失真）');
  const searchSrc = fs.readFileSync(path.join(ROOT, 'utils/search.js'), 'utf8');
  ok(searchSrc.indexOf("getStorageSync('catNameMap')") >= 0, '搜索文本拼接读缓存');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('守门脚本异常：', e); process.exit(1); });
