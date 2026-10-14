// pages/admin/products/products.js
const { copySimple } = require('../../../utils/clipboard');
// 商品管理（仅管理员）：浏览 / 搜索 / 按品牌·类别·ERP映射筛选 / 进详情编辑。
//  · 上传与模版复用 pages/admin/import（这里只放跳转入口，避免两套解析逻辑）。
//  · 列表数据走 services/product（管理员拿全量含三档价）；ERP 映射状态由 erpSync.listGoods 按 model join。
//  · 布局与首页一致：品牌横列 + 左侧类别侧边栏（点品牌时侧边栏只显示该品牌下的类别）。
//  · 品牌 / 类别的云端配置分别走 brandMeta / categoryMeta（仅管理员可写）。
// 🚨 管理页必须用 getRealProducts（不回落到内置示例）：
//    这套 17 款 MOCK_PRODUCTS 是「首页防空白」的演示货，不在数据库里 ——
//    若照单全收，管理员看到的是「看着是真的、其实不存在」的商品，勾选删除永远 notFound。
const { getRealProducts, invalidateProducts } = require('../../../services/product');
const { callFunction } = require('../../../utils/cloud');
const { isAdmin, isRealAdmin, getRole, getRealRole, getViewAs, setViewAs } = require('../../../utils/auth');
const { CATEGORIES, BRAND_META, writeCatNameMap } = require('../../../utils/constants');
const { confirm } = require('../../../utils/modal');
// 🚨 连 ERP 的动作一律走 driveJob（后台接力），不能同步直调 —— 见 services/erp.js 顶部注释
const { driveJob } = require('../../../services/erp');
// 库存口径与首页商品卡完全一致（已映射绿 / 为 0 黄 / 未映射红 / 没取到不显示），
// 不再直接打印 products.stock —— 未映射型号的库存数字是历史残留，会让人误以为有货。
const { fetchStockSnapshot, mergeStock, stockView, stockTimeText } = require('../../../services/stock');
// 原始报错不上界面：诊断条 / 状态条只写一句人话，技术细节进可复制的日志（见 utils/errtext.js）
const { humanError, techLine } = require('../../../utils/errtext');

// 品牌底色色板
const BRAND_COLORS = ['#1D4ED8', '#2563EB', '#0EA5E9', '#059669', '#E8890C', '#DC2626', '#7C3AED', '#4B5563'];

// 类别 → 品牌归属：优先用云端存的自有 brand 字段，缺失时按 id 前缀兜底（与首页同口径）
function catBrandOf(cat) {
  if (cat && cat.brand) return cat.brand;
  const id = (cat && cat.id) || '';
  if (/^cat_ruijie_/.test(id)) return '锐捷';
  if (/^cat_shengwei_/.test(id)) return '胜为';
  return '';
}

// 品牌 → 类别 id 前缀：任意品牌都生成稳定可读的前缀（不再写死 ruijie_/shengwei_），
// 让 id 前缀与 brand 字段始终一致，第三品牌也不会落到错的前缀上。
function brandSlug(brand) {
  const s = String(brand || '').toLowerCase().replace(/[^a-z0-9一-龥]/g, '');
  return s.slice(0, 16) || 'cat';
}

// 读取端归一化：确保每条类别都带品牌字段（兜底用 id 前缀推算），
// 避免云端类别丢失 brand 时，品牌筛选/侧边栏整组落空。
function normCats(list) {
  return (list || []).map(function (c) {
    return Object.assign({}, c, { brand: (c && c.brand) || catBrandOf(c) });
  });
}

// 未分类桶 id（侧栏/筛选专用，不属于任何真实类别，不可被删除）
// 「非规范 categoryId」（早期失败导入把「类别名」当 id 存，如 "交换机"）的识别：
// v1.1.6 起不再有常量白名单，一律以 mergeCats 的合并结果（云端 − 已删）为有效类别表，
// 不在表里的一律归入「未分类」桶，绝不生成垃圾侧栏类别，也绝不会因此从列表里消失。
const UNCAT_ID = '__uncat__';

// 🚨 类别必须「云端 ∪ 预设 ∪ 商品实际用到」三者合并，绝不能整包替换。
//    只取云端会顶掉内置的锐捷 / 胜为 17 类（早期测试数据全是这两个品牌），
//    表现就是「点胜为 / 锐捷，左侧类别栏空空如也，商品也选不到」——首页已踩过同一坑。
//    v1.1.6：内置常量已彻底清空（用户要求），「预设」层实际为空，类别体系完全云端化。
// 🚨 deleted：被管理员删除过的类别 id。合并时跳过它们，否则已删类别会重新加回来
//    → 表现为「删了又出现」。
function mergeCats(cloudCats, products, deleted) {
  const del = {};
  // 🚨 UNCAT_ID 永不进 del：「未分类」是自动归集桶（只要还有未归类的商品就必须显示），
  //    历史版本曾把它误写进 deleted，剔除兜底，防止桶被「删除」后商品失去侧栏入口。
  (deleted || []).forEach(function (d) { if (d && d !== UNCAT_ID) del[d] = 1; });
  const byId = {};
  CATEGORIES.forEach(function (c) { if (!del[c.id]) byId[c.id] = c; });
  (cloudCats || []).forEach(function (c) { if (c && c.id && !del[c.id]) byId[c.id] = c; });
  let uncat = 0;
  (products || []).forEach(function (p) {
    const id = p && p.categoryId;
    // 🚨 无类别 / 类别已被管理员删除（del[id]）/ 不在当前有效类别表（byId）
    //    三类一律计入「未分类」桶，**绝不跳过**。跳过会让「类别删了、商品还挂着它」的商品
    //    失去侧栏入口（按类别永远选不到），表现为「商品凭空少了」。
    //    🚨 判定必须用 byId（有效表）而不是写死的常量清单：v1.1.6 前这里用常量判定，
    //    管理员新建的自定义类别不在常量里 → 493 款商品全被算进未分类（显示 493），
    //    而 applyFilter 的筛选用有效表 → 点进去为空。两边现在同走 byId，永不打架。
    if (!id || del[id] || !byId[id]) { uncat++; return; }
  });
  const list = normCats(Object.keys(byId).map(function (k) { return byId[k]; }));
  if (uncat > 0) list.push({ id: UNCAT_ID, name: '未分类 (' + uncat + ')', icon: '🗂', brand: '' });
  return list;
}

const { shareCard, timelineCard } = require('../../../utils/share');
Page({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  },

  data: {
    isAdmin: false,
    loading: true,
    keyword: '',
    brandFilter: 'all',     // 'all' 或品牌名
    categoryFilter: 'all',  // 'all' 或 categoryId（与 activeCat 同步）
    erpFilter: 'all',       // 'all' | 'mapped' | 'unmapped'
    brands: [],             // 品牌名数组（云端配置 ∪ 内置常量，去重）
    // 🚨 首帧必须为空（categories/cats/catList 同）：预填 CATEGORIES 会让已删除的类别
    //    在云端数据回来前先闪一帧（感知 = 删不掉）。load() 合并（含 deleted 过滤）后才上屏。
    categories: [],         // 全量类别（categoryMeta，缺省用常量兜底）
    cats: [],               // 侧边栏当前展示的类别（随品牌筛选收窄）
    activeCat: 'all',       // 当前选中的侧边栏类别
    products: [],           // 已 join erpMapped 的全量
    list: [],               // 筛选后的展示列表
    erpMappedCount: 0,
    erpUnmappedCount: 0,
    // 品牌管理弹层
    showBrandManage: false,
    brandList: [],          // [{name, mark, color, intro}]
    brandEdit: null,        // null=列表态；{mode:'add'|'edit', name, color, intro, origName}
    brandColors: BRAND_COLORS,
    brandSaving: false,
    // 类别管理弹层
    showCatManage: false,
    catList: [],            // 全量类别（管理列表用，load 合并后才填充，见上方首帧说明）
    catHiddenCount: 0,      // 被 deleted 隐藏的内置类别数（用于「恢复默认类别」提示）
    catBrands: [],          // 类别表单里的「所属品牌」可选项
    catEdit: null,          // null=列表态；{mode:'add'|'edit', id, name, brand, brandIndex, origId}
    catSaving: false,
    // 类别多选批量删除态：类别动辄 20+ 条，逐条点删太累；与商品列表同款多选交互
    catSelectMode: false,
    catSelectedMap: {},     // { [catId]: true }
    catSelectedCount: 0,
    catSelectAll: false,
    catCloudVer: '',        // 云端 categoryMeta 版本（空 = 旧版函数，弹层诊断条可见）
    // 批量映射 ERP 商品（后台接力，进度常驻可见）
    goodsSyncing: false,
    goodsSyncLog: '',
    // 批量删除多选态：selectMode 进入多选；selectedMap 记选中的 id；selectedCount 计数；selectAll 标记全选
    selectMode: false,
    selectedMap: {},
    selectedCount: 0,
    selectAll: false,
    viewAsDealer: false,   // 真实管理员正切在「经销商视角」（管理入口因此隐藏）
    // 库存：与首页商品卡同口径。stockReady=false 表示还没拿到映射信息 → 一张 badge 都不显示
    stockReady: false,
    stockBarText: '',
    stockRefreshing: false,
    // 数据库里一件商品都没有（云端返回空 → 内置示例已被挡掉）。此时列表要显示「空库」说明，
    // 绝不能把 17 款示例货摆出来冒充真实商品（那正是「删不掉」的根源）。
    dbEmpty: false,
    readFailed: false   // 商品那一档读失败（云函数没通）：同样不摆示例，但文案与「空库」区分
  },

  onShow() {
    const admin = isAdmin();
    const viewAsDealer = isRealAdmin() && getViewAs() === 'dealer';
    this.setData({ isAdmin: admin, viewAsDealer: viewAsDealer });
    if (admin) this.load();
    else this.setData({ loading: false });
  },

  async load() {
    this.setData({ loading: true });
    // 单项容错：任何一路失败只降级自己（品牌/类别回落到内置常量，ERP 映射按未映射算），
    // 🚨 绝不再让一路超时把整个商品列表拖成空白页。
    const safe = async (label, fn, fallback) => {
      try { return await fn(); }
      catch (e) { return fallback; }
    };
    try {
      const [prodRes, brandRes, catRes, goodsRes, stockRes] = await Promise.all([
        safe('商品', () => getRealProducts({ force: true }), { list: [], source: 'error' }),
        safe('品牌', () => callFunction('brandMeta', { action: 'get' }), null),
        safe('类别', () => callFunction('categoryMeta', { action: 'get' }), null),
        safe('ERP映射', () => callFunction('erpSync', { action: 'listGoods', keyword: '', mapped: 'all' }), null),
        safe('库存', () => fetchStockSnapshot(), null)
      ]);
      // 云端库里一条商品都没有（source='mock'）→ 内置示例已被 getRealProducts 挡掉，
      // 列表按「空库」渲染，并明确告知管理员「不是筛选没结果，是数据库真没商品」。
      // source='error' 是读取失败，同样不摆示例货，但文案要区分开（别把"没读到"说成"没有"）。
      const all = (prodRes && prodRes.list) || [];
      const prodSrc = (prodRes && prodRes.source) || 'error';
      // 🚨 库空：fetchAll 现在返回 lastSource='empty'（已移除 MOCK 兜底），
      //    故 dbEmpty 同时接纳 'mock'（旧语义）与 'empty'，保证「数据库暂无商品」提示照常出现。
      const dbEmpty = (prodSrc === 'mock' || prodSrc === 'empty');
      const readFailed = prodSrc === 'error';

      // 品牌名并集：云端配置在前，内置常量补在后；已删品牌（含常量品牌）一律排除
      const brandDeleted = (brandRes && brandRes.deleted ? brandRes.deleted : []).filter(Boolean);
      this._brandDeleted = brandDeleted;
      const cloudNames = (brandRes && brandRes.items ? brandRes.items : []).map((m) => m.name);
      const brandMetaMap = {};
      (brandRes && brandRes.items ? brandRes.items : []).forEach((m) => { if (m.name) brandMetaMap[m.name] = { color: m.color, intro: m.intro }; });
      this._brandMeta = brandMetaMap;
      const names = [];
      cloudNames.forEach((n) => { if (n && names.indexOf(n) < 0 && brandDeleted.indexOf(n) < 0) names.push(n); });
      Object.keys(BRAND_META).forEach((n) => { if (names.indexOf(n) < 0 && brandDeleted.indexOf(n) < 0) names.push(n); });

      // 类别：云端 ∪ 内置常量 ∪ 商品实际用到的类目（见 mergeCats 注释）
      const cloudCats = (catRes && catRes.items ? catRes.items : []);
      const cloudDeleted = (catRes && catRes.deleted ? catRes.deleted : []);
      this._catVer = (catRes && catRes.ver) || ''; // 云端类别服务版本（空 = 旧版，无 deleted 读写能力）
      // 🚨 与首页同口径：云端 deleted ∪ 本地 catDeletedLocal 取**并集**。
      //    此前管理页只信云端——云端 get 偶发失败（冷启动超时）或旧版函数返回空 deleted 时，
      //    已删类别会在管理页「复活」，表现为「怎么都删不掉」。本地这份是删除时同步写下的。
      const delUnion = {};
      cloudDeleted.forEach(function (d) { if (d) delUnion[d] = 1; });
      try {
        const local = wx.getStorageSync('catDeletedLocal') || [];
        if (Array.isArray(local)) local.forEach(function (d) { if (d) delUnion[d] = 1; });
      } catch (e) { /* 读不到本地就只按云端 */ }
      delete delUnion[UNCAT_ID]; // 虚拟「未分类」桶不是类别：历史误写入的垃圾 id 一律剔除
      const deletedCats = Object.keys(delUnion);
      this._catDeleted = deletedCats; // 供类别管理弹层计算「被隐藏的内置类别」数量
      this._cloudCats = cloudCats;    // 云端类别原始列表（恢复已删的自定义类别时要靠它拿回 name/icon/brand）
      // 🚨 删除即彻底：并集结果同步落一份本地（仅在非空时写，避免云端偶发返回空时把本地记录清掉）。
      //    首页取「云端 ∪ 本地」并集排除，这样即使某次云端读取异常，已删类别也不会在首页复活。
      if (deletedCats.length) { try { wx.setStorageSync('catDeletedLocal', deletedCats.filter(Boolean)); } catch (e) {} }
      const categories = mergeCats(cloudCats, all, deletedCats);

      // ERP 映射按 model 索引
      const mapByModel = {};
      const goodsList = (goodsRes && goodsRes.list) || [];
      goodsList.forEach((g) => { if (g.model) mapByModel[g.model] = g; });
      // 类别 id → 名称，卡片上要显示类别（管理员排查「这货归哪类」全靠它）
      const catNameById = {};
      categories.forEach((c) => { if (c.id) catNameById[c.id] = c.name; });
      let mapped = 0;
      const joined = (all || []).map((p) => {
        const m = mapByModel[p.model];
        const erpMapped = !!(m && (m.erpCode || m.ptypeid));
        if (erpMapped) mapped++;
        return Object.assign({}, p, {
          erpMapped,
          catName: catNameById[p.categoryId] || p.categoryName || ''
        });
      });
      // 库存：mergeStock 只覆盖「ERP 里对得上型号」的那些；对不上的 stockMapped=false → 红「未映射」。
      // stockRes 为 null（库存那一路失败）时 ready=false → 一张 badge 都不显示，绝不拿旧数字冒充库存。
      const products = mergeStock(joined, stockRes, !!stockRes).map((p) => {
        const v = stockView(p);
        return Object.assign({}, p, { stockLevel: v.visible ? v.level : '', stockText: v.text });
      });

      const gotStock = Object.keys((stockRes && stockRes.map) || {}).length;
      const stockBarText = stockRes
        ? ('库存快照 ' + (stockTimeText(stockRes.updatedAt) || '未知时间') + ' · 覆盖 ' + gotStock + ' 款')
        : '库存未取到（先不显示库存）；点右侧「刷新库存」从 ERP 拉一次';

      this.setData({
        brands: names,
        categories,
        catList: categories.filter(function (c) { return c.id !== UNCAT_ID; }),
        catBrands: names,
        catCloudVer: this._catVer,
        products,
        loading: false,
        erpMappedCount: mapped,
        erpUnmappedCount: products.length - mapped,
        stockReady: !!stockRes,
        stockBarText: stockBarText,
        dbEmpty: dbEmpty,
        readFailed: readFailed
      });
      // 类别名缓存：购物车 / 搜索查类别名用（内置常量已清空，见 utils/constants.js）
      writeCatNameMap(categories);
      this.rebuildCats();
      this.applyFilter();
    } catch (e) {
      const why = humanError(e, '读取失败');
      this.setData({ loading: false });
      wx.showModal({ title: '读取失败', content: why, showCancel: false });
    }
  },

  /* ===== 多选批量删除 ===== */
  // 进入 / 退出多选态：进入后卡片左侧出现勾选框，点击卡片切换选中（不再进编辑）。
  toggleSelectMode() {
    if (this.data.selectMode) { this.exitSelect(); return; }
    this.enterSelect();
  },
  enterSelect() { this.setData({ selectMode: true, selectedMap: {}, selectedCount: 0, selectAll: false }); },
  exitSelect() { this.setData({ selectMode: false, selectedMap: {}, selectedCount: 0, selectAll: false }); },
  // 卡片点击：多选态下切换选中，否则进编辑
  onCardTap(e) {
    const id = e.currentTarget.dataset.id;
    if (this.data.selectMode) this.toggleSelect(id);
    else this.goEdit(e);
  },
  toggleSelect(id) {
    const map = Object.assign({}, this.data.selectedMap);
    if (map[id]) delete map[id]; else map[id] = true;
    const count = Object.keys(map).length;
    const total = this.data.list.length;
    this.setData({ selectedMap: map, selectedCount: count, selectAll: total > 0 && count === total });
  },
  // 全选 / 取消全选：针对当前筛选后的列表
  toggleSelectAll() {
    const on = !this.data.selectAll;
    const map = {};
    if (on) this.data.list.forEach((p) => { map[p.id] = true; });
    this.setData({ selectedMap: map, selectedCount: Object.keys(map).length, selectAll: on });
  },
  async batchDelete() {
    const ids = Object.keys(this.data.selectedMap);
    if (!ids.length) { wx.showToast({ title: '请先选择商品', icon: 'none' }); return; }
    const { ok } = await confirm({
      title: '批量删除',
      content: '将删除选中的 ' + ids.length + ' 个商品，不可恢复。确定？',
      confirmText: '删除', cancelText: '取消', confirmColor: '#EF4444'
    });
    if (!ok) { wx.showToast({ title: '已取消，没改动', icon: 'none' }); return; }
    wx.showLoading({ title: '删除中' });
    try {
      const res = await callFunction('deleteProduct', { ids });
      if (res && res.success) {
        const removed = res.removed || 0;
        const notFound = res.notFound || 0;
        if (notFound && res.diag) {
          // 部分/全部未在库里匹配到：弹诊断，帮定位「传的 id 与库里字段对不上」
          wx.showModal({
            title: '删除结果',
            content: '已删除 ' + removed + ' 款，' + notFound + ' 款未在库中匹配。\n\n传入id示例：' + (res.diag.requestedIds || []).join('、') + '\n库中样例：' + JSON.stringify(res.diag.dbSample) + '\n（把这条念给技术，即可精准修复）',
            showCancel: false
          });
        } else {
          wx.showToast({ title: '已删除 ' + removed + ' 款', icon: 'success' });
        }
        this.exitSelect();
        invalidateProducts();
        await this.load();
      } else {
        // 删除失败：把云函数返回的诊断（库里真实字段特征）原样弹出来
        const d = res && res.diag;
        const diagText = d ? ('\n\n传入id示例：' + (d.requestedIds || []).join('、') + '\n库中样例：' + JSON.stringify(d.dbSample)) : '';
        wx.showModal({
          title: '删除失败',
          content: ((res && res.errMsg) || '删除失败') + diagText,
          showCancel: false
        });
      }
    } catch (e) {
      wx.showToast({ title: humanError(e, '删除失败'), icon: 'none' });
    } finally {
      wx.hideLoading();
    }
  },

  /* ===== 刷新库存（真正连 ERP 拉一次）===== */
  // 🚨 必须走 driveJob 后台接力：连 ERP 要 5~20 秒，同步直调必撞 3 秒上限（-504003）。
  //    全程不弹遮罩，进度写在状态条上（与首页同一套体验）。
  async refreshStock() {
    if (this._stockRefreshing) return;
    this._stockRefreshing = true;
    this.setData({ stockRefreshing: true, stockBarText: '正在连接管家婆…' });
    let out = null;
    try {
      out = await driveJob({
        type: 'stock',
        force: true,
        maxSteps: 30,
        onProgress: (p) => this.setData({ stockBarText: (p && p.progress) || '同步中…' })
      });
    } catch (e) {
      out = { ok: false, errMsg: humanError(e, '刷新异常') };
    } finally {
      this._stockRefreshing = false;
      this.setData({ stockRefreshing: false });
    }
    // 无论成败都重读一次快照：过程中可能已经落库了
    await this.load();
    if (out && out.ok) {
      // 🚨 部分页取数失败（ERP 抖动）时如实告知，别假报「已同步」误导用户以为全取到了
      if (out.result && out.result.partial) {
        wx.showModal({
          title: '库存已同步（有缺页）',
          content: '本次刷新有 ' + (out.result.partialPages || 0) + ' 页型号未能取到（管家婆取数抖动），快照可能缺少量型号。可再点一次「刷新库存」补齐。',
          showCancel: false
        });
      } else {
        wx.showToast({ title: '库存已同步', icon: 'none', duration: 2000 });
      }
      return;
    }
    // 「慢」不等于「失败」：接力任务被 3 秒上限掐断是常态，服务端往往还在跑完
    const why = humanError(out && out.errMsg, '未知原因');
    this.setData({ stockBarText: why });
    wx.showToast({
      title: out && out.soft ? '后台仍在同步' : '同步未完成，可再点一次',
      icon: 'none', duration: 2000
    });
  },

  // 从「经销商视角」切回管理员：改的是本机视角开关（服务端角色不动），改完立刻重新拉数据
  backToAdmin() {
    setViewAs('');
    this.setData({ viewAsDealer: false, isAdmin: true }, () => this.load());
    wx.showToast({ title: '已切回管理员', icon: 'none' });
  },

  // 侧边栏类别：随品牌筛选收窄到该品牌下的类别（与首页一致）
  rebuildCats() {
    const { categories, brandFilter } = this.data;
    const cats = brandFilter === 'all'
      ? categories
      : categories.filter((c) => catBrandOf(c) === brandFilter);
    // 若当前选中的类别不在新列表里，回退到「全部类别」
    let activeCat = this.data.activeCat;
    if (activeCat !== 'all' && !cats.some((c) => c.id === activeCat)) activeCat = 'all';
    this.setData({ cats, activeCat });
  },

  applyFilter() {
    const { products, keyword, brandFilter, categoryFilter, erpFilter, activeCat } = this.data;
    const kw = (keyword || '').trim().toLowerCase();
    // 「未分类」= 商品的 categoryId 不在**当前有效类别表**里（脏 categoryId，或该类别已被删除）。
    // 🚨 必须用有效类别表判定，而不是 VALID_CAT 常量：否则删掉某类别后，挂着它的商品既不在
    //    任何类别里、也进不了「未分类」，成了「按类别永远选不到」的幽灵货。
    const eff = {};
    (this.data.categories || []).forEach((c) => { if (c && c.id && c.id !== UNCAT_ID) eff[c.id] = 1; });
    const isUncat = (p) => { const id = p && p.categoryId; return !id || !eff[id]; };
    const list = products.filter((p) => {
      if (brandFilter !== 'all' && (p.brand || catBrandOf({ id: p.categoryId })) !== brandFilter) return false;
      if (categoryFilter !== 'all' && categoryFilter !== UNCAT_ID && p.categoryId !== categoryFilter) return false;
      if (categoryFilter === UNCAT_ID && !isUncat(p)) return false;
      if (activeCat !== 'all' && activeCat !== UNCAT_ID && p.categoryId !== activeCat) return false;
      if (activeCat === UNCAT_ID && !isUncat(p)) return false;
      if (erpFilter === 'mapped' && !p.erpMapped) return false;
      if (erpFilter === 'unmapped' && p.erpMapped) return false;
      if (kw) {
        const hay = (p.model + ' ' + (p.brand || '') + ' ' + (p.summary || '')).toLowerCase();
        if (hay.indexOf(kw) < 0) return false;
      }
      return true;
    });
    // 多选态下，若某些已选项被当前筛选过滤掉，全选标记要重算
    const selCount = Object.keys(this.data.selectedMap).filter((id) => list.some((p) => p.id === id)).length;
    this.setData({ list, selectAll: list.length > 0 && selCount === list.length });
  },

  onKeyword(e) { this.setData({ keyword: e.detail.value }); },
  onKeywordConfirm() { this.applyFilter(); },
  clearKeyword() { this.setData({ keyword: '' }, () => this.applyFilter()); },

  setBrand(e) {
    const b = e.currentTarget.dataset.b;
    this.setData({ brandFilter: b === this.data.brandFilter ? 'all' : b }, () => {
      this.rebuildCats();
      this.applyFilter();
    });
  },
  setCat(e) {
    const c = e.currentTarget.dataset.c;
    const next = c === this.data.activeCat ? 'all' : c;
    this.setData({ activeCat: next, categoryFilter: next }, () => this.applyFilter());
  },
  setErp(e) {
    const f = e.currentTarget.dataset.f;
    if (f === this.data.erpFilter) return;
    this.setData({ erpFilter: f }, () => this.applyFilter());
  },

  goUpload() { wx.navigateTo({ url: '/pages/admin/import' }); },

  /* ===== 批量映射 ERP 商品 ===== */
  // 把「还没映射」的型号逐个拿到管家婆里查，只有型号**完全一致**才写映射（模糊命中绝不写，
  // 否则以后每张单都开错货）。
  // 🚨 必须走 driveJob 后台接力：N 个型号 = N 次 ERP 往返，同步直调必撞 3 秒上限（-504003）。
  async syncErpGoods() {
    if (this.data.goodsSyncing) return;
    const unmapped = this.data.erpUnmappedCount || 0;
    const ok = await new Promise((resolve) => {
      wx.showModal({
        title: '批量映射 ERP 商品',
        content: '将拿每个未映射型号去管家婆查商品档案，只有「型号完全一致」才会写入映射；对不上的保持未映射，需要你逐条确认。\n\n'
          + (unmapped ? ('当前未映射 ' + unmapped + ' 个，') : '') + '点一次即可：后台自动分批接力跑完全部，中途不用再点。开始映射？',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false)
      });
    });
    if (!ok) { wx.showToast({ title: '已取消，没改动', icon: 'none' }); return; }

    // 一次点击跑完：每轮 100 个，云端跑完一批后前端自动接力下一批，直到没有待映射型号。
    // 🚨 绝不同时开两个任务：上一批到时长上限（soft）还在跑时，直接停下让它在后台跑完，
    //    再开新任务会让两个 goodsSync 抢同一个 ERP 会话（有 -11003 锁定风险）。
    const that = this;
    const ROUND_LIMIT = 100;  // 每批 100 个（云端 goodsSyncTargets 单批上限 200）
    const MAX_ROUNDS = 30;    // 安全阀：最多接力 30 批（3000 个型号）
    let accDone = 0;
    let accFailed = 0;
    let accTodo = 0;
    const accFails = [];
    let rounds = 0;

    this.setData({ goodsSyncing: true, goodsSyncLog: '正在连接管家婆…' });
    try {
      while (rounds < MAX_ROUNDS) {
        rounds += 1;
        const round = rounds;
        const out = await driveJob({
          type: 'goodsSync',
          payload: { limit: ROUND_LIMIT },
          maxSteps: ROUND_LIMIT + 20,   // login 1 步 + 100 个型号 + 余量
          stepDelay: 100,
          budgetMs: 300000,             // 单批 5 分钟预算（100 个型号 × 约 1~2 秒/个）
          onProgress(p) {
            const base = String((p && p.progress) || '');
            const head = round > 1 ? ('第 ' + round + ' 批 · ') : '';
            that.setData({ goodsSyncLog: head + base + '（累计成功 ' + accDone + '）' });
          }
        });
        if (!out || !out.ok) {
          // 到时长上限（soft）：本批后台仍在跑，停在这里，别再开新一批
          if (out && out.soft) {
            const softLog = [
              '已跑 ' + rounds + ' 批 · 累计成功 ' + accDone + ' / 对不上 ' + accFailed,
              '本批较慢，后台仍在继续；稍后刷新页面即可看到结果，不用重复点击。'
            ].join('\n');
            this.setData({ goodsSyncLog: softLog });
            this.load();
            wx.showModal({ title: '映射进行中', content: softLog, showCancel: false });
            return;
          }
          throw new Error((out && out.errMsg) || (((out && out.log) || []).join('\n')) || '映射失败');
        }
        const res = out.result || {};
        accDone += res.done || 0;
        accFailed += res.failed || 0;
        (res.fails || []).forEach(function (m) { if (accFails.indexOf(m) < 0) accFails.push(m); });
        if (!accTodo && res.todo) accTodo = res.todo;
        if (!res.batch) break;                                    // 这一批没有待映射型号 → 全跑完了
        if (accTodo && (accDone + accFailed) >= accTodo) break;    // 已处理数覆盖首轮统计的待映射总数
        await new Promise(function (r) { setTimeout(r, 600); });   // 批间小间隔，别把云函数打太热
      }
      const log = [];
      log.push('共 ' + rounds + ' 批 · 映射成功 ' + accDone + ' 个，对不上 ' + accFailed + ' 个');
      if (accFails.length) {
        log.push('对不上（保持未映射）：' + accFails.slice(0, 10).join('、') + (accFails.length > 10 ? ' …' : ''));
      }
      this.setData({ goodsSyncLog: log.join('\n') });
      this.load();
      wx.showToast({ title: accDone ? ('成功 ' + accDone + ' 个') : '没有可映射的型号', icon: accDone ? 'success' : 'none' });
    } catch (e) {
      this.setData({ goodsSyncLog: '映射失败：' + humanError(e, '映射失败') });
      wx.showModal({ title: '映射失败', content: humanError(e, '映射失败'), showCancel: false });
    } finally {
      this.setData({ goodsSyncing: false });
    }
  },
  copyGoodsLog() {
    const t = this.data.goodsSyncLog || '';
    if (!t) return;
    copySimple(t, '日志已复制');
  },
  goAdd() { wx.navigateTo({ url: '/pages/admin/products/edit' }); },
  goBatchImages() { wx.navigateTo({ url: '/pages/admin/zip-images/index' }); },
  goEdit(e) {
    const id = e.currentTarget.dataset.id;
    wx.navigateTo({ url: '/pages/admin/products/edit?id=' + id });
  },

  /* ===== 品牌管理（新增 / 编辑 / 删除）===== */
  openBrandManage() {
    const brandMetaMap = this._brandMeta || {};
    const brandList = (this.data.brands || []).map((name) => {
      const meta = brandMetaMap[name] || BRAND_META[name] || {};
      return { name, mark: (name || '').slice(0, 1), color: meta.color || '#6B7280', intro: meta.intro || '' };
    });
    this.setData({ showBrandManage: true, brandList, brandEdit: null });
  },
  closeBrandManage() { this.setData({ showBrandManage: false, brandEdit: null }); },
  openBrandAdd() { this.setData({ brandEdit: { mode: 'add', name: '', color: this.data.brandColors[1], intro: '' } }); },
  openBrandEdit(e) {
    const name = e.currentTarget.dataset.name;
    const b = this.data.brandList.find((x) => x.name === name) || {};
    this.setData({ brandEdit: { mode: 'edit', name: b.name || '', color: b.color || this.data.brandColors[1], intro: b.intro || '', origName: name } });
  },
  onBrandEditName(e) { this.setData({ 'brandEdit.name': e.detail.value }); },
  onBrandEditIntro(e) { this.setData({ 'brandEdit.intro': e.detail.value }); },
  onBrandEditColor(e) { this.setData({ 'brandEdit.color': e.currentTarget.dataset.color }); },

  async saveBrandEdit() {
    if (this.data.brandSaving) return;
    const ed = this.data.brandEdit;
    if (!ed) return;
    const name = (ed.name || '').trim();
    if (!name) { wx.showToast({ title: '请填写品牌名称', icon: 'none' }); return; }
    if (ed.mode === 'add' && this.data.brands.indexOf(name) >= 0) { wx.showToast({ title: '品牌已存在', icon: 'none' }); return; }
    if (ed.mode === 'edit' && ed.origName && ed.origName !== name && this.data.brands.indexOf(name) >= 0) { wx.showToast({ title: '品牌名已存在', icon: 'none' }); return; }
    this.setData({ brandSaving: true });
    wx.showLoading({ title: '保存中…' });
    try {
      const res = await callFunction('brandMeta', { action: 'get' });
      const items = (res && res.items ? res.items : []).map((m) => ({ name: m.name, color: m.color, intro: m.intro || '' }));
      if (ed.mode === 'add') {
        items.push({ name, color: ed.color, intro: (ed.intro || '').trim() });
      } else {
        const t = items.find((m) => m.name === ed.origName);
        if (t) { t.name = name; t.color = ed.color; t.intro = (ed.intro || '').trim(); }
      }
      // 编辑改名 / 新增：把对应品牌从「已删列表」移除（重新加回）；其余已删品牌保持删除
      const curDeleted = (this._brandDeleted || []).slice();
      if (ed.mode === 'add') {
        const i = curDeleted.indexOf(name); if (i >= 0) curDeleted.splice(i, 1);
      } else if (ed.origName && ed.origName !== name) {
        const i = curDeleted.indexOf(ed.origName); if (i >= 0) curDeleted.splice(i, 1);
      }
      const save = await callFunction('brandMeta', { action: 'save', items, deleted: curDeleted });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '保存失败');
      wx.hideLoading();
      const brandMetaMap = {};
      items.forEach((m) => { if (m.name) brandMetaMap[m.name] = { color: m.color, intro: m.intro }; });
      this._brandMeta = brandMetaMap;
      // 🚨 已删品牌据云函数返回的 deleted 排除，删除/改名才能真正生效（常量品牌不再被强补回来）
      const newDeleted = (save && Array.isArray(save.deleted)) ? save.deleted.filter(Boolean) : curDeleted;
      this._brandDeleted = newDeleted;
      const brandNames = [];
      items.forEach((m) => { if (m.name && brandNames.indexOf(m.name) < 0 && newDeleted.indexOf(m.name) < 0) brandNames.push(m.name); });
      Object.keys(BRAND_META).forEach((n) => { if (brandNames.indexOf(n) < 0 && newDeleted.indexOf(n) < 0) brandNames.push(n); });
      this.setData({
        brands: brandNames,
        catBrands: brandNames,
        brandList: items.map((m) => ({ name: m.name, mark: (m.name || '').slice(0, 1), color: m.color, intro: m.intro || '' })),
        brandEdit: null,
        // 新增/改名品牌后保持「全部」视图：新品牌暂无类别，若按新品牌筛选会让类别侧边栏整列变空。
        brandFilter: 'all'
      });
      this.rebuildCats();
      this.applyFilter();
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '保存失败', content: humanError(e, '保存失败'), showCancel: false });
    } finally {
      this.setData({ brandSaving: false });
    }
  },

  async deleteBrand(e) {
    const name = e.currentTarget.dataset.name;
    const r = await confirm({ title: '删除品牌', content: '删除「' + name + '」后，该品牌下的商品仍保留（品牌标记会变为空）。确定删除？', confirmText: '删除', confirmColor: '#EF4444' });
    if (!r.ok) return;
    wx.showLoading({ title: '删除中…' });
    try {
      const res = await callFunction('brandMeta', { action: 'get' });
      const items = (res && res.items ? res.items : []).filter((m) => m.name !== name).map((m) => ({ name: m.name, color: m.color, intro: m.intro || '' }));
      // 把被删品牌（含 BRAND_META 常量品牌）写入 deleted 排除列表，持久化后前端据 deleted 排除
      const curDeleted = (this._brandDeleted || []).slice();
      if (curDeleted.indexOf(name) < 0) curDeleted.push(name);
      const save = await callFunction('brandMeta', { action: 'save', items, deleted: curDeleted });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '删除失败');
      wx.hideLoading();
      const brandMetaMap = {};
      items.forEach((m) => { if (m.name) brandMetaMap[m.name] = { color: m.color, intro: m.intro }; });
      this._brandMeta = brandMetaMap;
      // 🚨 已删品牌据云函数返回的 deleted 排除，删除才真正生效（常量品牌不再被强补回来）
      const newDeleted = (save && Array.isArray(save.deleted)) ? save.deleted.filter(Boolean) : curDeleted;
      this._brandDeleted = newDeleted;
      const brandNames = [];
      items.forEach((m) => { if (m.name && brandNames.indexOf(m.name) < 0 && newDeleted.indexOf(m.name) < 0) brandNames.push(m.name); });
      Object.keys(BRAND_META).forEach((n) => { if (brandNames.indexOf(n) < 0 && newDeleted.indexOf(n) < 0) brandNames.push(n); });
      this.setData({
        brands: brandNames,
        catBrands: brandNames,
        brandList: items.map((m) => ({ name: m.name, mark: (m.name || '').slice(0, 1), color: m.color, intro: m.intro || '' }))
      });
      if (this.data.brandFilter === name) this.setData({ brandFilter: 'all' });
      this.rebuildCats();
      this.applyFilter();
      wx.showToast({ title: '已删除', icon: 'success' });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '删除失败', content: humanError(e, '删除失败'), showCancel: false });
    }
  },

  /* ===== 类别管理（新增 / 编辑 / 删除）===== */
  // 打开/关闭时一律退出多选态，避免「上次残留的勾选」跟着下次打开跑出来。
  // 删除即彻底删除：不提供任何恢复入口（用户两次明确要求：v1.0.140 移除「恢复默认类别」、
  // v1.1.4 移除「已删除」区）。误删的找回方式 = 「+」新增类别重建。
  openCatManage() {
    this.setData({
      showCatManage: true, catEdit: null, catSelectMode: false,
      catSelectedMap: {}, catSelectedCount: 0, catSelectAll: false
    });
  },
  closeCatManage() { this.setData({ showCatManage: false, catEdit: null, catSelectMode: false, catSelectedMap: {}, catSelectedCount: 0, catSelectAll: false }); },
  // v1.1.5 起类别不再有图标输入项（设计多余，已移除）：图标统一固定 '📦'。
  openCatAdd() {
    const defBrand = this.data.brandFilter !== 'all' ? this.data.brandFilter : (this.data.catBrands[0] || '');
    this.setData({ catEdit: { mode: 'add', id: '', name: '', brand: defBrand, brandIndex: Math.max(0, this.data.catBrands.indexOf(defBrand)) } });
  },

  /* ----- 类别多选批量删除（与商品列表同款交互）----- */
  toggleCatSelectMode() {
    const on = !this.data.catSelectMode;
    this.setData({ catSelectMode: on, catSelectedMap: {}, catSelectedCount: 0, catSelectAll: false });
    if (on) wx.showToast({ title: '勾选要删除的类别', icon: 'none' });
  },
  // 行点击：多选态下切换勾选；非多选态不响应（编辑/删除走各自按钮）
  onCatRowTap(e) {
    if (!this.data.catSelectMode) return;
    this.toggleCatSelect(e.currentTarget.dataset.id);
  },
  toggleCatSelect(id) {
    if (!id) return;
    const map = Object.assign({}, this.data.catSelectedMap);
    if (map[id]) delete map[id]; else map[id] = true;
    const count = Object.keys(map).length;
    const total = this.data.catList.length;
    this.setData({ catSelectedMap: map, catSelectedCount: count, catSelectAll: total > 0 && count === total });
  },
  toggleCatSelectAll() {
    const on = !this.data.catSelectAll;
    const map = {};
    if (on) this.data.catList.forEach((c) => { if (c && c.id) map[c.id] = true; });
    this.setData({ catSelectedMap: map, catSelectedCount: Object.keys(map).length, catSelectAll: on });
  },
  async batchDeleteCats() {
    // 「未分类」桶若因历史数据混入勾选，一律剔除（它是自动归集视图，不可删除）
    const ids = Object.keys(this.data.catSelectedMap).filter((id) => id && id !== UNCAT_ID);
    if (!ids.length) { wx.showToast({ title: '请先选择类别', icon: 'none' }); return; }
    const names = ids.map((id) => { const c = this.data.catList.find((x) => x.id === id) || {}; return c.name || id; });
    const preview = names.slice(0, 8).join('、') + (names.length > 8 ? ' 等 ' + names.length + ' 个' : '');
    const r = await confirm({
      title: '批量删除类别',
      content: '将删除：' + preview
        + '\n\n挂在这些类别下的商品不会被删除，会转入「未分类」桶，仍能在「未分类」里找到。'
        + '\n⚠️ 若这些类别还要用来导入商品（如 交换机 / 无线 / 网线），删除后需重新新增。确定删除？',
      confirmText: '删除', confirmColor: '#EF4444'
    });
    if (!r.ok) return;
    wx.showLoading({ title: '删除中…' });
    let step = '读取类别配置';
    try {
      const res = await callFunction('categoryMeta', { action: 'get' });
      const delSet = {};
      ids.forEach((id) => { delSet[id] = 1; });
      // 云端列表移除这些类别（常量类别本就不在云端列表中，靠下面的 deleted 排除才生效）
      const items = (res && res.items ? res.items : [])
        .filter((m) => !delSet[m.id])
        .map((m) => ({ id: m.id, name: m.name, icon: m.icon || '📦', brand: m.brand || catBrandOf(m) }));
      const deleted = Array.from(new Set([].concat((res && res.deleted) || [], ids))).filter((d) => d && d !== UNCAT_ID);
      step = '保存类别配置';
      const save = await callFunction('categoryMeta', { action: 'save', items: items, deleted: deleted });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '删除失败');
      // 🚨 删除即彻底：同上，批量删除也同步写本地，保证首页同步消失。
      try { wx.setStorageSync('catDeletedLocal', deleted); } catch (e) {}
      // 同步会话内缓存（重建列表 / 下次打开弹层用这份）
      this._catDeleted = deleted;
      this._cloudCats = items;
      wx.hideLoading();
      // 🚨 必须用 mergeCats（常量 ∪ 云端 ∪ 商品实际用到 − deleted）重建，不能只写云端 items，
      //    否则内置常量类别会被整组顶掉、左侧类别栏直接变空。
      const categories = mergeCats(items, this.data.products, deleted);
      // 当前选中的类别若被删掉，回退到「全部商品」，否则会停在一个不存在的筛选上
      if (!categories.some((c) => c.id === this.data.activeCat)) this.setData({ activeCat: 'all', categoryFilter: 'all' });
      this.setData({
        categories: categories,
        catList: categories.filter((c) => c.id !== UNCAT_ID),
        catSelectMode: false, catSelectedMap: {}, catSelectedCount: 0, catSelectAll: false
      });
      this.rebuildCats();
      this.applyFilter();
      // 落库校验：回读确认这批 id 真在 deleted 里（识别「云端在跑旧版函数」）
      step = '回读校验';
      const v = await this._verifyCatDeleted(ids);
      if (!v.ok) {
        wx.showModal({
          title: '删除未生效',
          content: '保存返回成功，但回读时有 ' + v.missing.length + ' 个类别不在云端已删列表里——云端跑的是旧版类别服务（' + (v.ver || '无版本号') + '）。请通知技术重新部署 categoryMeta 云函数。',
          showCancel: false
        });
        return;
      }
      wx.showToast({ title: '已删除 ' + ids.length + ' 个', icon: 'success' });
    } catch (e) {
      wx.hideLoading();
      this._catFailModal('删除失败', e, step);
    }
  },

  openCatEdit(e) {
    const id = e.currentTarget.dataset.id;
    const c = this.data.catList.find((x) => x.id === id) || {};
    const brand = c.brand || catBrandOf(c);
    this.setData({ catEdit: { mode: 'edit', id: c.id || '', name: c.name || '', brand: brand, brandIndex: Math.max(0, this.data.catBrands.indexOf(brand)), origId: id } });
  },
  onCatEditName(e) { this.setData({ 'catEdit.name': e.detail.value }); },
  onCatEditBrand(e) {
    const i = Number(e.detail.value);
    const brand = this.data.catBrands[i] || '';
    this.setData({ 'catEdit.brand': brand, 'catEdit.brandIndex': i });
  },

  async saveCatEdit() {
    if (this.data.catSaving) return;
    const ed = this.data.catEdit;
    if (!ed) return;
    const name = (ed.name || '').trim();
    if (!name) { wx.showToast({ title: '请填写类别名称', icon: 'none' }); return; }
    if (!ed.brand) { wx.showToast({ title: '请选择所属品牌', icon: 'none' }); return; }
    this.setData({ catSaving: true });
    wx.showLoading({ title: '保存中…' });
    let step = '读取类别配置';
    try {
      const res = await callFunction('categoryMeta', { action: 'get' });
      const items = (res && res.items ? res.items : []).map((m) => ({ id: m.id, name: m.name, icon: m.icon || '📦', brand: m.brand || catBrandOf(m) }));
      let id = ed.id;
      if (ed.mode === 'add') {
        id = 'cat_' + brandSlug(ed.brand) + '_' + Date.now();
        items.push({ id, name, icon: '📦', brand: ed.brand });
      } else {
        const t = items.find((m) => m.id === ed.origId);
        if (t) { t.name = name; t.icon = '📦'; t.brand = ed.brand; }
      }
      let deleted = (res && res.deleted ? res.deleted : []).filter((d) => d && d !== UNCAT_ID);
      if (ed.mode === 'add') deleted = deleted.filter(function (d) { return d !== id; }); // 新增即取消之前的删除
      step = '保存类别配置';
      const save = await callFunction('categoryMeta', { action: 'save', items: items, deleted: deleted });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '保存失败');
      // 同步会话内缓存 + 本地兜底，与删除链路同口径
      this._catDeleted = deleted;
      this._cloudCats = items;
      if (deleted.length) { try { wx.setStorageSync('catDeletedLocal', deleted); } catch (err) {} }
      wx.hideLoading();
      // 🚨 重建展示列表必须用 mergeCats（常量 ∪ 云端 ∪ 商品实际用到 − deleted），
      //    不能只写云端 items，否则常量类别会被整组顶掉、左侧栏变空。
      const categories = mergeCats(items, this.data.products, deleted);
      // 🚨 catList 必须滤掉「未分类」桶：漏过滤会让它带着「删除」按钮出现在弹层里，
      //    而它是自动归集桶、永远删不掉（本次「怎么都删不掉」的根因之一）。
      this.setData({
        categories: categories,
        catList: categories.filter((x) => x.id !== UNCAT_ID),
        catEdit: null
      });
      this.rebuildCats();
      this.applyFilter();
      wx.showToast({ title: '已保存', icon: 'success' });
    } catch (e) {
      wx.hideLoading();
      this._catFailModal('保存失败', e, step);
    } finally {
      this.setData({ catSaving: false });
    }
  },

  // 保存后回读校验：save 返回 success ≠ deleted 真的落库（旧版云函数会静默丢弃 deleted 字段）。
  // 立刻回读一次 categoryMeta.get，确认目标 id 都在 deleted 里；不在 → 弹诊断，直接给出结论，
  // 不再让「以为删掉了、刷新又复活」无声发生。
  async _verifyCatDeleted(ids) {
    try {
      const chk = await callFunction('categoryMeta', { action: 'get' });
      this._catVer = (chk && chk.ver) || '';
      this.setData({ catCloudVer: this._catVer });
      const chkDel = (chk && Array.isArray(chk.deleted)) ? chk.deleted : [];
      const missing = (ids || []).filter((id) => chkDel.indexOf(id) < 0);
      return { ok: missing.length === 0, missing: missing, ver: this._catVer };
    } catch (e) {
      return { ok: true, missing: [], ver: this._catVer || '', unchecked: true }; // 回读失败不阻断：本地已按删除生效
    }
  },

  // 类别操作失败弹窗：人话 + 失败环节 + 技术细节（errCode 与原文头），引导用户截图回传。
  // 「云服务调用失败，请重试」这类兜底文案零信息量——没有 errCode 就永远只能靠猜。
  _catFailModal(title, e, step) {
    const det = techLine(e) || '';
    const codeBit = (e && e.errCode != null) ? ('errCode ' + e.errCode) : '';
    const detail = (codeBit && det.indexOf(codeBit) < 0) ? (codeBit + (det ? ' · ' + det : '')) : (det || codeBit || '无');
    wx.showModal({
      title: title,
      content: humanError(e, title)
        + '\n\n失败环节：' + (step || '未知')
        + '\n技术细节：' + detail
        + '\n（请把本页截图发给技术，可一锤定音）',
      showCancel: false
    });
  },

  async deleteCat(e) {
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    // 「未分类」是自动归集桶（只要还有未归类商品就必须在），不是类别，不可删除。
    // 此前它能出现在弹层列表里（deleteCat/saveCatEdit 重建时漏过滤），点删除永远删不掉。
    if (id === UNCAT_ID) { wx.showToast({ title: '「未分类」是自动归集桶，不能删除', icon: 'none' }); return; }
    const c = this.data.catList.find((x) => x.id === id) || {};
    const r = await confirm({ title: '删除类别', content: '删除「' + (c.name || '该类别') + '」后，挂在该类别下的商品不会被删除，会转入「未分类」桶（仍能找到，不会丢货）。\n⚠️ 若该类别还要用来导入商品，删除后需重新新增。确定删除？', confirmText: '删除', confirmColor: '#EF4444' });
    if (!r.ok) return;
    wx.showLoading({ title: '删除中…' });
    // 失败定位三要素：失败在第几步（读取/保存/校验）+ 技术细节（errCode 与原文头）。
    // 「云服务调用失败」这类兜底文案本身没有信息量，必须让用户能截图把 errCode 带回来。
    let step = '读取类别配置';
    try {
      const res = await callFunction('categoryMeta', { action: 'get' });
      // 从云端列表移除该类别，并把它写入 deleted 排除列表（含常量类别也能真正删掉）
      const items = (res && res.items ? res.items : []).filter((m) => m.id !== id).map((m) => ({ id: m.id, name: m.name, icon: m.icon || '📦', brand: m.brand || catBrandOf(m) }));
      const deleted = Array.from(new Set([].concat((res && res.deleted) || [], [id]))).filter((d) => d && d !== UNCAT_ID);
      step = '保存类别配置';
      const save = await callFunction('categoryMeta', { action: 'save', items: items, deleted: deleted });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '删除失败');
      // 🚨 删除即彻底：本地也记一份。categoryMeta.get 读取异常时会静默返回 deleted:[]，
      //    只看云端会让已删类别在首页「复活」；首页会把云端与本地取并集排除。
      try { wx.setStorageSync('catDeletedLocal', deleted); } catch (e) {}
      // 同步会话内缓存：下次打开弹层 / 重建列表都用这份，不再停留在删除前的旧数据
      this._catDeleted = deleted;
      this._cloudCats = items;
      wx.hideLoading();
      // 🚨 重建展示列表必须用 mergeCats（常量 ∪ 云端 ∪ 商品实际用到 − deleted），
      //    不能只写云端 items，否则常量类别会被整组顶掉、左侧栏变空。
      const categories = mergeCats(items, this.data.products, deleted);
      this.setData({
        categories: categories,
        catList: categories.filter((x) => x.id !== UNCAT_ID)
      });
      if (this.data.activeCat === id) this.setData({ activeCat: 'all', categoryFilter: 'all' });
      this.rebuildCats();
      this.applyFilter();
      // 落库校验：回读确认 id 真在 deleted 里（识别「云端在跑旧版函数」）
      step = '回读校验';
      const v = await this._verifyCatDeleted([id]);
      if (!v.ok) {
        wx.showModal({
          title: '删除未生效',
          content: '保存返回成功，但回读时「' + (c.name || id) + '」不在云端已删列表里——云端跑的是旧版类别服务（' + (v.ver || '无版本号') + '），它会把 deleted 静默丢弃。请通知技术重新部署 categoryMeta 云函数。',
          showCancel: false
        });
        return;
      }
      wx.showToast({ title: '已删除', icon: 'success' });
    } catch (e) {
      wx.hideLoading();
      this._catFailModal('删除失败', e, step);
    }
  },


  onPullDownRefresh() {
    if (!isAdmin()) { wx.stopPullDownRefresh(); return; }
    this.load().then(() => wx.stopPullDownRefresh());
  },

  // 清理「类别错乱」的脏数据（categoryId 不在规范集合，即上次失败导入遗留）。
  // 🚨 诊断优先：先跑 diagnose 把「数据来源」摆出来（哪些 categoryId 值、各多少款），
  //    用户看清楚再确认删除，绝不盲删（盲删曾导致商品整批消失）。
  async cleanDirty() {
    wx.showLoading({ title: '诊断中' });
    let diag;
    try {
      diag = await callFunction('dbClean', { action: 'diagnose' });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '诊断失败', content: humanError(e, '诊断失败'), showCancel: false });
      return;
    }
    wx.hideLoading();
    if (!diag || diag.success === false) {
      wx.showModal({ title: '诊断失败', content: humanError((diag && diag.errMsg) || '后端未返回', '诊断失败'), showCancel: false });
      return;
    }
    const total = diag.total || 0;
    const dirty = diag.dirtyCount || 0;
    if (!dirty) {
      wx.showModal({ title: '无需清理', content: '当前没有类别错乱的脏数据（共 ' + total + ' 款均为正常类别）。', showCancel: false });
      return;
    }
    // 数据来源：把脏 categoryId 的取值与款数逐条列出来，让管理员一眼看清「到底是哪些类别名被当 id 存了」
    const breakdown = Object.keys(diag.dirtyCats || {}).map(function (k) { return '· ' + k + '：' + diag.dirtyCats[k] + ' 款'; }).join('\n');
    const r = await confirm({
      title: '清理脏数据',
      content: '共 ' + total + ' 款商品，其中 ' + dirty + ' 款「类别错乱」（categoryId 不在规范列表，即失败导入遗留的脏数据）。\n\n数据来源：\n' + breakdown + '\n\n确认删除这 ' + dirty + ' 款脏数据？正常商品不受影响。',
      confirmText: '确认删除',
      confirmColor: '#EF4444'
    });
    if (!r.ok) return;
    wx.showLoading({ title: '清理中' });
    try {
      const res = await callFunction('dbClean', { action: 'clean' });
      wx.hideLoading();
      if (!res || res.success === false) {
        wx.showModal({ title: '清理失败', content: humanError((res && res.errMsg) || '后端未返回', '清理失败'), showCancel: false });
        return;
      }
      const cats = Object.keys(res.dirtyCats || {}).join('、') || '未知';
      wx.showModal({
        title: '清理完成',
        content: '已删除 ' + (res.removed || 0) + ' 条脏数据（类别：' + cats + '）。剩余 ' + (res.remaining || 0) + ' 款正常商品。\n\n现在可以重新导入 532 款真实商品了。',
        showCancel: false
      });
      this.load();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '清理失败', content: humanError(e, '清理失败'), showCancel: false });
    }
  },

  // 清理「演示 / 测试种子商品」：早期 initData / seedData 两套种子共 80 个型号
  // （如 RG-EG2100S、SW-CABLE-01、RG-NIC-03）。它们是写死在云函数里的演示货，曾被
  // initData 在「products 为空」时反复插回 —— 表现为「17 款产品怎么删都删不掉、删完又出现」。
  // 🚨 源头已切断（initData 不再写任何种子）：本入口负责把存量一次清干净，清完就会一直干净。
  // 删除按 id/model 精确匹配（已在云函数内与实采 532 款目录逐型号比对，0 重名），不误伤真实商品。
  async purgeSeed() {
    const r = await confirm({
      title: '清理测试数据',
      content: '将删除早期演示 / 测试用的种子商品（锐捷 / 胜为示例型号，约 80 个型号）。\n\n真实导入的商品不受影响（已逐型号比对，无重名）。确认清理？',
      confirmText: '清理',
      confirmColor: '#EF4444'
    });
    if (!r.ok) return;
    wx.showLoading({ title: '清理中' });
    try {
      const res = await callFunction('dbClean', { action: 'purgeSeed' });
      wx.hideLoading();
      if (!res || res.success === false) {
        const why = (res && res.errMsg) || ((res && res.errors) || []).join('；') || '后端未返回';
        wx.showModal({ title: '清理失败', content: humanError(why, '清理失败'), showCancel: false });
        return;
      }
      const matched = res.matched || [];
      if (!res.removed) {
        wx.showModal({
          title: '无需清理',
          content: '库里没有测试种子商品（共 ' + (res.remaining || 0) + ' 款，均为真实商品）。',
          showCancel: false
        });
      } else {
        wx.showModal({
          title: '清理完成',
          content: '已删除 ' + res.removed + ' 款测试商品（命中 ' + (res.seedCount || 0) + ' 款）。\n\n'
            + matched.slice(0, 8).join('、') + (matched.length > 8 ? ' …' : '')
            + '\n剩余 ' + (res.remaining || 0) + ' 款真实商品。',
          showCancel: false
        });
      }
      invalidateProducts();
      this.load();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '清理失败', content: humanError(e, '清理失败'), showCancel: false });
    }
  },

  // 彻底清除「已删除类别」及其商品（v1.1.6）。
  // 背景：21 个内置类别已从 constants.js 移除（用户：「彻底删除，不再找回」）——代码里不会再
  // 有任何路径把它们加回来（mergeCats 常量层已空、导入映射只认云端）。本入口负责把云端
  // 存量清干净：① 删除 categoryId 挂在已删类别上的商品（用户明确要求「和商品彻底删除」）；
  // ② 清空云端 deleted 排除列表；③ 成功后清掉本机 catDeletedLocal（否则诊断行仍显示「已删 N 类」）。
  // 🚨 诊断优先：先 dryRun 把「将删哪些类别、各多少款商品」摆出来，用户确认才真删，绝不盲删。
  async purgeRemovedCats() {
    wx.showLoading({ title: '检查中' });
    let diag;
    try {
      diag = await callFunction('dbClean', { action: 'purgeRemovedCats', dryRun: true });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '检查失败', content: humanError(e, '检查失败'), showCancel: false });
      return;
    }
    wx.hideLoading();
    if (!diag || diag.success === false) {
      wx.showModal({ title: '检查失败', content: humanError((diag && diag.errMsg) || '后端未返回', '检查失败'), showCancel: false });
      return;
    }
    const delCount = diag.deletedCount || 0;
    const prodCount = diag.productCount || 0;
    if (!delCount && !prodCount) {
      wx.showModal({
        title: '无需清理',
        content: '云端没有已删类别记录，也没有挂在已删类别上的商品（共 ' + (diag.total || 0) + ' 款均为正常类别）。',
        showCancel: false
      });
      return;
    }
    // 数据来源：把「类别 id → 商品款数」逐条列出来，让管理员一眼看清将删什么
    const lines = Object.keys(diag.byCat || {}).map(function (k) { return '· ' + k + '：' + diag.byCat[k] + ' 款'; }).join('\n');
    const r = await confirm({
      title: '彻底清除已删类别',
      content: '将删除 ' + delCount + ' 个已删类别记录，并删除挂在它们下面的 ' + prodCount + ' 款商品。\n\n'
        + (lines ? '商品分布：\n' + lines + '\n\n' : '')
        + '⚠️ 彻底删除、不可找回（这些类别已从代码里移除，不会再出现）。正常商品不受影响。确认？',
      confirmText: '彻底删除',
      confirmColor: '#EF4444'
    });
    if (!r.ok) return;
    wx.showLoading({ title: '清除中' });
    try {
      const res = await callFunction('dbClean', { action: 'purgeRemovedCats' });
      wx.hideLoading();
      if (!res || res.success === false) {
        const why = (res && res.errMsg) || ((res && res.errors) || []).join('；') || '后端未返回';
        wx.showModal({ title: '清除失败', content: humanError(why, '清除失败'), showCancel: false });
        return;
      }
      // 本机已删记录一并清掉：loadCategories 取「云端∪本地」并集，不清本地诊断行仍显示「已删 N 类」
      try { wx.removeStorageSync('catDeletedLocal'); } catch (e) {}
      wx.showModal({
        title: '清除完成',
        content: '已删除 ' + (res.removed || 0) + ' 款商品、清空 ' + delCount + ' 个已删类别记录。剩余 ' + (res.remaining || 0) + ' 款正常商品。',
        showCancel: false
      });
      invalidateProducts();
      this.load();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '清除失败', content: humanError(e, '清除失败'), showCancel: false });
    }
  },

  // 阻止弹层内容区点击穿透到遮罩（关闭）
  stopTap() {}
});
