// 验证：商品管理页在「云端空库」时不再把内置示例摆出来（dbEmpty=true / list 为空），
// 且云端有数据时行为不变。用 Module.require 桩替换依赖，直接跑真实 products.js。
const path = require('path');
const Module = require('module');
const orig = Module.prototype.require;

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram/miniprogram';

let scenario = { list: [], source: 'mock' };

const stubs = {
  '../../../utils/clipboard': { copySimple: () => {} },
  '../../../services/product': {
    getRealProducts: async () => scenario,
    invalidateProducts: () => {},
    // 🚨 products.js 顶部解构了 getLastErrorText（readErr 横幅用），桩里必须提供，
    //    否则 C3「读失败」分支一调它就抛异常，load 中断 → readFailed 恒为 false（假红）。
    getLastErrorText: () => ''
  },
  '../../../utils/cloud': {
    // 内置类别常量已移除，类别名走云端 categoryMeta（本用例造一条 cat_a）
    callFunction: async (name) => (name === 'categoryMeta'
      ? { items: [{ id: 'cat_a', name: '交换机' }], ver: 'v2' }
      : null)
  },
  '../../../utils/auth': {
    isAdmin: () => true, isRealAdmin: () => true, getRole: () => 'admin',
    getRealRole: () => 'admin', getViewAs: () => '', setViewAs: () => {}
,
    isPlatformManager: () => true, isSuper: () => true
  },
  '../../../utils/constants': {
    BRAND_META: { 锐捷: { color: '#1D4ED8' } },
    writeCatNameMap: () => {}   // v1.1.6：类别名缓存写入（本用例不关心，空实现即可）
  },
  '../../../utils/modal': { confirm: async () => ({ ok: true }) },
  '../../../services/erp': { driveJob: async () => ({ ok: true }) },
  '../../../services/stock': {
    fetchStockSnapshot: async () => ({ map: {}, updatedAt: Date.now() }),
    mergeStock: (l) => l,
    stockView: () => ({ visible: false, level: '', text: '' }),
    stockTimeText: () => '刚刚'
  },
  '../../../utils/errtext': { humanError: (e, f) => f },
  '../../../utils/share': { shareCard: () => ({}), timelineCard: () => ({}) }
};

Module.prototype.require = function (id) {
  if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
  return orig.apply(this, arguments);
};

let page = null;
global.Page = function (obj) { page = obj; };
global.wx = {
  showModal: () => {}, showToast: () => {}, showLoading: () => {}, hideLoading: () => {},
  stopPullDownRefresh: () => {}, navigateTo: () => {},
  // 内置类别常量已移除，类别名改走本地缓存 catNameMap（页面加载类别时写入）
  getStorageSync: (k) => (k === 'catNameMap' ? { cat_a: '交换机' } : '')
};

require(path.join(ROOT, 'pages/admin/products/products.js'));

let pass = 0, fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('  ✔', label); }
  else { fail++; console.log('  ✘', label); }
}
function mkPage() {
  const p = Object.create(page);
  p.data = JSON.parse(JSON.stringify(page.data));
  p.setData = function (o) { Object.assign(this.data, o); };
  return p;
}

(async () => {
  console.log('C1 云端空库（source=mock）→ 不摆示例');
  scenario = { list: [], source: 'mock' };
  let p = mkPage();
  await p.load();
  ok(p.data.dbEmpty === true, 'dbEmpty=true');
  ok(p.data.readFailed === false, 'readFailed=false');
  ok(p.data.products.length === 0, 'products 为空（示例被挡住）= ' + p.data.products.length);
  ok(p.data.list.length === 0, 'list 为空');
  ok(p.data.loading === false, 'loading 已收起');
  ok(p.data.erpUnmappedCount === 0, '未映射计数为 0');

  console.log('C2 云端有 1 款真实商品 → 正常显示');
  scenario = {
    list: [{ id: 'RG-ES05', model: 'RG-ES05', categoryId: 'cat_a', brand: '锐捷', retailPrice: 100, summary: 'x' }],
    source: 'cloud'
  };
  p = mkPage();
  await p.load();
  ok(p.data.dbEmpty === false, 'dbEmpty=false');
  ok(p.data.readFailed === false, 'readFailed=false');
  ok(p.data.products.length === 1, 'products=1');
  ok(p.data.list.length === 1, 'list=1');
  ok(p.data.list[0].catName === '交换机', '类别名已 join = ' + p.data.list[0].catName);

  console.log('C3 读取失败（source=error）→ 不摆示例，且文案走 readFailed');
  scenario = { list: [], source: 'error' };
  p = mkPage();
  await p.load();
  ok(p.data.dbEmpty === false, 'dbEmpty=false（不把"没读到"说成"没有"）');
  ok(p.data.readFailed === true, 'readFailed=true');
  ok(p.data.products.length === 0, 'products 为空');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
