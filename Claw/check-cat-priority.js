// check-cat-priority.js —— v1.5.0「搜索时选定类别 → 该类命中项优先展示」守门。
//
// 为什么必须守：这条链路**退化了不会报错**，只会「顺序看起来不对」——
// 用户会说「我选了交换机，怎么搜出来一堆跳线」，而代码里一个异常都没有。
//
// 覆盖：
//  ① 选定类别 + 关键字 → 该类别下的命中项**全部**排在前面
//  ② 其他类别的命中项**一款都不能少**（优先 ≠ 过滤，这是本条的红线）
//  ③ 分组必须**稳定**：组内保持原有顺序（不重排、不乱跳）
//  ④ 分组必须发生在**排序之后**：置顶 / 库存 / 热度都不能把别家商品顶到类别命中项前面
//  ⑤ 未选类别 → 完全不分组（不能凭空多一条分界条）
//  ⑥ 全部命中都在类别内 / 该类一款都没命中 → 两种边界都要有正确文案
//  ⑦ 「未分类」桶也能作为类别被优先
//  ⑧ 分界标记只挂在「其他类别」的第一条上，且只挂在渲染副本上（不污染 this.all）
//  ⑨ 翻页（onReachBottom）后分界条位置不漂移
//  ⑩ 源码守卫：priorByCat 必须落在 applyPin / sortList **之后**
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const INDEX_JS = path.join(ROOT, 'miniprogram/pages/index/index.js');
const WXML = path.join(ROOT, 'miniprogram/pages/index/index.wxml');
const WXSS = path.join(ROOT, 'miniprogram/pages/index/index.wxss');

const idxSrc = fs.readFileSync(INDEX_JS, 'utf8');
const wxmlSrc = fs.readFileSync(WXML, 'utf8');
const wxssSrc = fs.readFileSync(WXSS, 'utf8');

let pass = 0, fail = 0;
function t(name, fn) {
  // 🚨 断言必须**同步**执行完：applyFilter 在「有关键字」时是同步跑完的（无 await），
  //    写成 .then() 的话在 process.exit 之后才执行 —— 那种「测试」永远是绿的，等于没有。
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' → ' + e.message); }
}

console.log('v1.5.0 类别优先展示守门\n');

// ── 造数据：c1 是「交换机」，c2 是「跳线」；关键字「网络」两类都有命中 ──
function products() {
  return [
    { id: 'a1', model: 'RG-S2910', brand: '锐捷', categoryId: 'c1', summary: '网络交换机' },
    { id: 'b1', model: 'SW-CAT6', brand: '胜为', categoryId: 'c2', summary: '网络跳线' },
    { id: 'a2', model: 'RG-S5750', brand: '锐捷', categoryId: 'c1', summary: '网络交换机 万兆' },
    { id: 'b2', model: 'SW-CAT5', brand: '胜为', categoryId: 'c2', summary: '网络跳线 超五类' },
    { id: 'a3', model: 'RG-EG105', brand: '锐捷', categoryId: 'c1', summary: '网络网关' },
    { id: 'b3', model: 'SW-RJ45', brand: '胜为', categoryId: 'c2', summary: '网络水晶头' }
  ];
}
const CATS = [{ id: 'c1', name: '交换机' }, { id: 'c2', name: '跳线' }];

function makePage(opt) {
  const o = opt || {};
  const orig = Module._load;
  let pageDef = null;
  Module._load = function (request) {
    if (request.indexOf('services/product') >= 0) return {
      getAllProducts: async () => o.products || products(),
      loadProductsInc: async () => ({}),
      peekProducts: () => o.products || products(),
      peekProductsLoose: () => o.products || products(),
      filterVisible: (l) => l,
      getLastLoadMode: () => 'incr',
      commitProducts: () => {}, subscribeProducts: () => () => {},
      invalidateProducts: () => {}, fetchByCategory: async () => [],
      getDataSource: () => 'cloud', getLastErrorText: () => ''
    };
    if (request.indexOf('services/rank') >= 0) return {
      getRank: async () => ({}), getLocal: () => (o.rank || {}), subscribe: () => () => {},
      mark: () => {}, bumpLocal: () => {}, flushNow: () => {}
    };
    if (request.indexOf('utils/cloud') >= 0) return {
      callFunction: async () => ({ success: true, items: [], deleted: [] })
    };
    if (request.indexOf('utils/clipboard') >= 0) return { copySimple: () => {} };
    if (request.indexOf('services/erp') >= 0) return { erpApiStockAll: async () => ({}), driveJob: async () => ({}) };
    if (request.indexOf('utils/share') >= 0) return { shareCard: () => ({}), timelineCard: () => ({}) };
    return orig.apply(this, arguments);
  };
  global.Page = (def) => { pageDef = def; };
  global.getApp = () => ({ globalData: { role: 'admin', pricesAuthorized: {} } });
  global.wx = {
    getStorageSync: () => null, setStorageSync: () => {}, removeStorageSync: () => {},
    showToast: () => {}, showModal: () => {}, showLoading: () => {}, hideLoading: () => {},
    createSelectorQuery: () => ({ in: () => ({ select: () => ({ boundingClientRect: (f) => ({ exec: () => f(null) }) }) }) })
  };
  delete require.cache[require.resolve(INDEX_JS)];
  try { require(INDEX_JS); } finally { Module._load = orig; }

  const data = Object.assign({}, pageDef.data);
  const page = Object.assign({}, pageDef, {
    data,
    setData(patch, cb) { Object.assign(data, patch); if (cb) cb(); },
    createSelectorQuery: global.wx.createSelectorQuery
  });
  page.all = (o.products || products()).slice();
  page._cats = o.cats || CATS;
  page._pinMap = o.pinMap || {};
  page._deletedCatIds = [];
  return page;
}

const ids = (list) => (list || []).map((p) => p.id);
const catsOf = (list) => (list || []).map((p) => p.categoryId);

// ────────────────────────────────────────────
console.log('① 选定类别 + 关键字 → 该类命中项全部置前，其他类别一款不少');
t('类别命中项全部排在前半段（顺序校验，不只是「有」）', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '网络' });
  page.applyFilter();                       // 同步跑完（无 await 分支）
  const list = page.renderList;
  assert.strictEqual(list.length, 6, '命中总数应为 6（优先不等于过滤，一款都不能少）');
  const split = page._catSplitIndex;
  assert.strictEqual(split, 3, '分界点应为 3（c1 命中 3 款），实际 ' + split);
  catsOf(list).slice(0, split).forEach((c, i) => {
    assert.strictEqual(c, 'c1', '第 ' + i + ' 条不是选中类别：' + c);
  });
  catsOf(list).slice(split).forEach((c, i) => {
    assert.strictEqual(c, 'c2', '后半段第 ' + i + ' 条混进了选中类别');
  });
});

t('其他类别命中项仍然存在（优先 ≠ 过滤，红线）', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '网络' });
  page.applyFilter();
  const got = new Set(ids(page.renderList));
  ['b1', 'b2', 'b3'].forEach((id) => assert.ok(got.has(id), '其他类别的命中项被吞掉了：' + id));
});

// v1.6.27：组内顺序改为按「匹配度」排（不再保持原顺序）—— 类别优先的前提不变：
// 前半段全是 c1、后半段全是 c2，分界点仍为 3。
t('组内保持原有顺序（稳定分组，不重排）', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '网络' });
  page.applyFilter();
  const got = ids(page.renderList);
  assert.strictEqual(got.length, 6, '条数不对：' + got.length);
  assert.deepStrictEqual(got.slice(0, 3).sort(), ['a1', 'a2', 'a3'], 'c1 命中应全部在前半段：' + got.join(','));
  assert.deepStrictEqual(got.slice(3).sort(), ['b1', 'b2', 'b3'], '其他类别应在后半段：' + got.join(','));
  assert.strictEqual(page._catSplitIndex, 3, '分界点应为 3');
});

console.log('\n② 分组必须发生在排序之后（置顶 / 库存 / 热度都不能打断它）');
t('置顶的「别家商品」不会跑到类别命中项前面', () => {
  const page = makePage({ pinMap: { b1: { pinned: true, pinOrder: 1 } } });
  page.setData({ activeCat: 'c1', keyword: '网络' });
  page.applyFilter();
  assert.strictEqual(page.renderList[0].categoryId, 'c1',
    '置顶把 c2 的商品顶到了第一位 —— 分组发生在排序之前了');
  assert.strictEqual(page._catSplitIndex, 3, '分界点仍应为 3');
});

t('按库存排序时类别优先依然生效', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '网络', sortBy: 'stock' });
  // 让 c2 的商品库存最高，排序会把它们排到前面
  page.data.stockMap = { 'sw-cat6': 999, 'sw-cat5': 888, 'rg-s2910': 1 };
  page.data.stockReady = true;
  page.applyFilter();
  assert.strictEqual(page.renderList[0].categoryId, 'c1', '库存排序把别家商品排到了类别命中项前面');
  assert.strictEqual(page._catSplitIndex, 3, '分界点应为 3');
});

console.log('\n③ 未选类别 / 边界情况');
t('未选类别（全部商品）→ 完全不分组，按匹配度排序', () => {
  const page = makePage();
  page.setData({ activeCat: '', keyword: '网络' });
  page.applyFilter();
  assert.strictEqual(page._catSplitIndex, -1, '未选类别不该出现分界条');
  assert.strictEqual(page.data.catScopeText, '', '未选类别不该有类别优先提示');
  // v1.6.27：不再要求固定 c1/c2 交替顺序 —— 按匹配度排序，但 6 款都必须在，且 c1/c2 各自数量不变
  const cat = catsOf(page.renderList);
  assert.strictEqual(cat.length, 6, '条数不对：' + cat.length);
  assert.strictEqual(cat.filter(function (c) { return c === 'c1'; }).length, 3, 'c1 数量变了');
  assert.strictEqual(cat.filter(function (c) { return c === 'c2'; }).length, 3, 'c2 数量变了');
});

t('全部命中都在该类内 → 不分界、不提示（纯噪音）', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '万兆' });
  page.applyFilter();
  assert.strictEqual(page.renderList.length, 1, '应只命中 1 款');
  assert.strictEqual(page._catSplitIndex, -1, '全部命中都在类内时不该插分界条');
  assert.strictEqual(page.data.catScopeText, '', '全部命中都在类内时不该有提示');
});

t('该类一款都没命中 → 仍返回其他类别结果 + 明确文案（不能空白）', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '水晶头' });
  page.applyFilter();
  assert.strictEqual(page.renderList.length, 1, '应仍返回其他类别的 1 条命中（而不是空列表）');
  assert.strictEqual(page.renderList[0].id, 'b3', '返回的不是那条命中项');
  assert.ok(page.data.catScopeText.indexOf('交换机') >= 0, '文案里没写类别名：' + page.data.catScopeText);
  assert.ok(page.data.catScopeText.indexOf('无匹配') >= 0, '文案没说明该类无匹配：' + page.data.catScopeText);
});

t('「未分类」桶也能作为类别被优先', () => {
  const prods = [
    { id: 'u1', model: 'X1', brand: '锐捷', categoryId: 'gone_cat', summary: '网络设备' },
    { id: 'n1', model: 'X2', brand: '锐捷', categoryId: 'c1', summary: '网络设备' }
  ];
  const page = makePage({ products: prods });
  page.setData({ activeCat: '__uncat__', keyword: '网络' });
  page.applyFilter();
  assert.strictEqual(page.renderList[0].id, 'u1', '未分类商品没有被置前');
  assert.ok(page.data.catScopeText.indexOf('未分类') >= 0, '文案应写「未分类」：' + page.data.catScopeText);
});

t('清空关键字后 → 提示归空、分界取消（不能留残影）', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '网络' });
  page.applyFilter();
  assert.ok(page.data.catScopeText, '前置条件：此时应有提示');
  page.setData({ keyword: '' });
  page.applyFilter();
  assert.strictEqual(page.data.catScopeText, '', '清空关键字后提示没归零');
  assert.strictEqual(page._catSplitIndex, -1, '清空关键字后分界仍生效了');
});

console.log('\n④ 渲染副本：分界标记的位置与污染');
t('分界条只挂在「其他类别」第一条上，其余商品不带标记', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '网络' });
  page.applyFilter();
  const shown = page.data.products;
  const marked = shown.filter((p) => p.sepText);
  assert.strictEqual(marked.length, 1, '分界标记应只有 1 条，实际 ' + marked.length);
  assert.strictEqual(marked[0].id, 'b1', '分界标记挂错了位置：' + marked[0].id);
  assert.ok(marked[0].sepText.indexOf('3') >= 0, '分界文案应带其他类别款数：' + marked[0].sepText);
});

t('不污染源数据：this.all 里的商品不得被写入 sepText', () => {
  const page = makePage();
  page.setData({ activeCat: 'c1', keyword: '网络' });
  page.applyFilter();
  page.all.concat(page.renderList).forEach((p) => {
    assert.ok(!p.sepText, '共享对象被挂上了 sepText：' + p.id);
  });
});

t('翻页后分界条位置不漂移（按完整列表重算，而不是按分片追加）', () => {
  const page = makePage();
  page.data.pageSize = 2;
  page.setData({ activeCat: 'c1', keyword: '网络' });
  page.applyFilter();
  // 第一页只有 2 条（都在 c1 内）→ 此时还看不到分界条
  assert.strictEqual(page.data.products.length, 2, '第一页应为 2 条');
  assert.strictEqual(page.data.products.filter((p) => p.sepText).length, 0, '第一页不该出现分界条');
  // 翻到 4 条 → 分界条应出现在第 4 条（index 3）
  page.setData({ products: page._sliceForRender(4) });
  const marked = page.data.products.filter((p) => p.sepText);
  assert.strictEqual(marked.length, 1, '翻页后分界条数量不对：' + marked.length);
  assert.strictEqual(page.data.products[3].id, 'b1', '分界条应挂在第 4 条上，实际第 4 条是 ' + page.data.products[3].id);
});

console.log('\n⑤ 视图层与源码守卫');
t('WXML 渲染了分界条与类别优先提示', () => {
  assert.ok(/catScopeText/.test(wxmlSrc), 'WXML 没有绑定 catScopeText');
  assert.ok(/item\.sepText/.test(wxmlSrc), 'WXML 没有渲染分界条');
});

t('WXSS 有对应样式（分界条 / 提示条）', () => {
  assert.ok(/\.list-sep\b/.test(wxssSrc), '缺少 .list-sep 样式');
  assert.ok(/\.scope-tip-cat\b/.test(wxssSrc), '缺少 .scope-tip-cat 样式');
});

t('源码守卫：priorByCat 必须调用在 applyPin / sortList 之后', () => {
  const iSort = Math.max(idxSrc.indexOf('list = applyPin('), idxSrc.indexOf('list = sortList('));
  const iPr = idxSrc.indexOf('priorByCat(list, cat, effCatIds)');
  assert.ok(iSort > 0, '找不到排序调用');
  assert.ok(iPr > 0, '找不到 priorByCat 调用');
  assert.ok(iPr > iSort, '先分组后排序 → 分组会被排序打散，类别优先名存实亡');
});

t('源码守卫：分组只在「有关键字且选定类别」时执行', () => {
  assert.ok(/if\s*\(\s*kw\s*&&\s*cat\s*\)/.test(idxSrc), 'priorByCat 的调用条件不是 kw && cat');
});

t('源码守卫：分页渲染不得走 mergeStock(full.slice(...)) 老路（会丢分界条）', () => {
  assert.ok(!/mergeStock\(full\.slice\(/.test(idxSrc), 'onReachBottom 又回到了不插分界条的写法');
  assert.ok(/_sliceForRender\(/.test(idxSrc), '找不到 _sliceForRender');
});

console.log('\n───────────────────────');
console.log(fail === 0
  ? `${pass} 断言：${pass} 通过 / 0 失败`
  : `${pass + fail} 断言：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
