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
const { getRealProducts, invalidateProducts, getLastErrorText } = require('../../../services/product');
const { callFunction } = require('../../../utils/cloud');
const { isAdmin, isRealAdmin, getRole, getRealRole, getViewAs, setViewAs } = require('../../../utils/auth');
const { CATEGORIES, BRAND_STYLE, writeCatNameMap } = require('../../../utils/constants');
const { confirm } = require('../../../utils/modal');
// 🚨 连 ERP 的动作一律走 driveJob（后台接力），不能同步直调 —— 见 services/erp.js 顶部注释
const { driveJob, erpApiGoodsIndexBuild } = require('../../../services/erp');
// 库存口径与首页商品卡完全一致（已映射绿 / 为 0 黄 / 未映射红 / 没取到不显示），
// 不再直接打印 products.stock —— 未映射型号的库存数字是历史残留，会让人误以为有货。
const { fetchStockSnapshot, mergeStock, stockView, stockTimeText } = require('../../../services/stock');
// v1.3.55：首页排序口径的数据层。管理页与首页共用同一个模块，
// 保证「管理员设的」和「用户看到的」一定是同一份逻辑，不会各写一套漂移。
const rank = require('../../../services/rank');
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

// 型号归一化键（v1.3.54 按型号删除用）：去所有空白 + 转大写。
// 与 priceCore / ERP 匹配的容差口径一致，但**只做归一化兜底**：
// 精确匹配永远优先，且对不上就如实报「未匹配」，绝不在这里做模糊猜测——
// 删除是不可恢复操作，猜错一个型号就是误删别的货。
function normKeyLocal(m) {
  return String(m == null ? '' : m).replace(/\s+/g, '').toUpperCase();
}

// v1.3.55 首页排序口径选项（管理员设定，用户端无入口）。
// 🚨 key 必须与云端 productRank 的 SORT_MODES、首页 index.js 的 sortList **三处逐字一致**，
//    多一个少一个就会出现「管理员选得进去、用户端排不出来」的哑弹。
const SORT_OPTIONS = [
  { key: 'default', label: '推荐（置顶优先）', desc: '你置顶的商品排最前，其余按导入顺序。最稳，建议作为常态' },
  { key: 'search', label: '常搜优先', desc: '被搜索次数多的排前面。热度按天累积，刚启用时变化不明显' },
  { key: 'used', label: '常用优先', desc: '被加购或真实下单次数多的排前面。最接近真实成交意向（开单即计入）' },
  { key: 'stock', label: '库存从多到少', desc: '有货的排前面。注意：看不到库存的用户仍按推荐序展示' }
];

function sortLabelOf(by) {
  const k = String(by == null ? '' : by).trim();
  for (let i = 0; i < SORT_OPTIONS.length; i++) {
    if (SORT_OPTIONS[i].key === k) return SORT_OPTIONS[i].label;
  }
  return SORT_OPTIONS[0].label;   // 非法值一律显示默认项，绝不显示空白
}

// 未分类桶 id（侧栏/筛选专用，不属于任何真实类别，不可被删除）// 「非规范 categoryId」（早期失败导入把「类别名」当 id 存，如 "交换机"）的识别：
// v1.1.6 起不再有常量白名单，一律以 mergeCats 的合并结果（云端 − 已删）为有效类别表，
// 不在表里的一律归入「未分类」桶，绝不生成垃圾侧栏类别，也绝不会因此从列表里消失。
const UNCAT_ID = '__uncat__';

// 🚨 云端类别是**整包覆盖写**，所以每一次保存都必须把 ord（排序权重）原样带上。
//    漏带的直接后果：管理员刚拖好的顺序被「编辑个名字」或「删个别的人类别」清空，
//    首页顺序悄悄跳回原样，而且没有任何提示 —— 比不做排序更难查。
//    所有 map 到保存结构的代码一律走这里，不要手写对象字面量。
function catToSave(m) {
  return {
    id: m.id,
    name: m.name,
    icon: m.icon || '📦',
    brand: m.brand || catBrandOf(m),
    ord: Number(m.ord) || 0
  };
}

// 类别排序（v1.3.53）：管理员拖动的顺序按 ord 升序生效。
// 🚨 未配置 ord（老类别 ord=0）的必须**保持原有相对顺序**跟在已排序的后面，
//    绝不能因为「ord 都是 0 就用比较器返回 0」而让 Array.sort 的实现决定顺序 ——
//    不同 JS 引擎的稳定排序行为不一致，会让首页类别顺序在 iOS / Android 上不一样。
//    实现：先按 ord 分成「已排 / 未排」两段，各自内部用 indexOf 做**原序**（不排序）。
function sortCatsByOrd(list) {
  const src = list || [];
  const idx = {};
  src.forEach(function (c, i) { idx[c && c.id] = i; });
  const has = (c) => (Number(c && c.ord) || 0) > 0;
  return src.filter(has).sort((a, b) => (Number(a.ord) || 0) - (Number(b.ord) || 0))
    .concat(src.filter((c) => !has(c)).sort((a, b) => (idx[a.id] || 0) - (idx[b.id] || 0)));
}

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
  const list = sortCatsByOrd(normCats(Object.keys(byId).map(function (k) { return byId[k]; })));
  if (uncat > 0) list.push({ id: UNCAT_ID, name: '未分类 (' + uncat + ')', icon: '🗂', brand: '', ord: 0 });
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
    brands: [],             // 品牌名数组（云端配置 ∪ 商品实际用到的品牌 − 已隐藏，去重；代码里没有品牌常量）
    // 🚨 首帧必须为空（categories/cats/catList 同）：预填 CATEGORIES 会让已删除的类别
    //    在云端数据回来前先闪一帧（感知 = 删不掉）。load() 合并（含 deleted 过滤）后才上屏。
    categories: [],         // 全量类别（categoryMeta，缺省用常量兜底）
    cats: [],               // 侧边栏当前展示的类别（随品牌筛选收窄）
    activeCat: 'all',       // 当前选中的侧边栏类别
    products: [],           // 已 join erpMapped 的全量
    list: [],               // 筛选后的展示列表（首屏只取前 pageSize 条，滚动加载更多）
    pageSize: 60,           // 长列表性能：避免一次性渲染上千张卡片
    erpMappedCount: 0,
    erpUnmappedCount: 0,
    erpMissingCount: 0,     // 已确认「管家婆没有这个商品」的型号数（不是没查过）
    // v1.3.54 隐藏商品：管理员在用户端藏起来的商品数（自己仍全量可见，可随时恢复）
    hiddenCount: 0,
    // 按型号批量删除弹层
    showDelByModel: false,
    delModelText: '',
    delModelPreview: null,   // { total, hits:[{id,model,name}], miss:[], dup:[] }
    // v1.3.55 全局排序口径：管理员设定，全店用户同一口径，用户端无切换入口
    showSortSet: false,
    sortBy: 'default',       // 云端全局值 config.homeSort.by
    sortOptions: SORT_OPTIONS,
    sortByText: '推荐（置顶优先）',
    sortSaving: false,
    // 管理员天然能看全量库存，所以「库存口径」对管理员永远可用。
    // 真正的限制在用户端：看不到库存的账号会自动退回推荐序（见 index.js _canStockSort）。
    stockSortable: true,
    // 品牌管理弹层
    showBrandManage: false,
    brandList: [],          // [{name, mark, color, intro}]
    brandEdit: null,        // null=列表态；{mode:'add'|'edit', name, color, intro, origName}
    brandColors: BRAND_COLORS,
    brandSaving: false,
    brandSortMode: false,       // 排序模式：行内换成 ↑ ↓ ⠿，隐藏编辑/删除（与类别排序同款交互）
    brandDragId: '',            // 正在拖动的品牌名（空 = 没在拖）
    brandDragDy: 0,             // 拖动位移 px（内联 transform 用）
    brandSavingOrder: false,    // 顺序保存中（串行写，防并发覆盖）
    brandLogoUploading: false,  // LOGO 上传中（防连点重复上传，cloudPath 用时间戳会撞多份）
    // 类别管理弹层
    showCatManage: false,
    catList: [],            // 全量类别（管理列表用，load 合并后才填充，见上方首帧说明）
    catViewList: [],        // 类别管理弹层的渲染列表 = catList 按品牌筛选后的子集（'all' 时等于全量）
    catBrandFilter: 'all',  // 类别管理弹层的品牌筛选：'all' 或品牌名（只影响弹层展示，不动主列表筛选）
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
    // ── 类别拖动排序（v1.3.53）──
    catSortMode: false,      // 排序模式下才显示拖动手柄（默认不显示，免得干扰点选）
    catDragId: '',          // 正在拖动的类别 id（空 = 没在拖）
    catDragDy: 0,           // 拖动位移（px），被拖行的视觉位移
    catSavingOrder: false,  // 保存顺序中：期间禁止再次拖动，避免连点写串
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
    readFailed: false,  // 商品那一档读失败（云函数没通）：同样不摆示例，但文案与「空库」区分
    readErr: ''         // 失败原因原文（人话 + errCode）：把超时 / 未部署 / 返回体超限区分开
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
        safe('ERP映射', () => callFunction('erpSync', { action: 'listGoodsMap' }), null),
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
      // 失败原因随同一条横幅带出（不额外开一个信息出口，避免两处说法不一致）
      const readErr = readFailed ? getLastErrorText() : '';

      // 品牌名来源（**代码里没有品牌名单**）：云端配置 ∪ 商品实际用到的品牌 − 已隐藏的品牌。
      // 🚨 v1.5.35 之前这里是「云端 ∪ BRAND_META 常量」，于是删掉的品牌会被常量加回来，
      //    只好再拉一份 deleted 名单去压制它。现在常量删了，deleted 只剩「隐藏」这一个用途：
      //    某个品牌还有商品、但管理员不想让它出现在筛选里时，靠它挡住。
      const brandHidden = (brandRes && brandRes.deleted ? brandRes.deleted : []).filter(Boolean);
      this._brandHidden = brandHidden;
      const cloudNames = (brandRes && brandRes.items ? brandRes.items : []).map((m) => m.name);
      const brandMetaMap = {};
      (brandRes && brandRes.items ? brandRes.items : []).forEach((m) => { if (m.name) brandMetaMap[m.name] = { color: m.color, intro: m.intro, logo: m.logo || '', logoW: Number(m.logoW) || 0, logoH: Number(m.logoH) || 0 }; });
      this._brandMeta = brandMetaMap;
      const names = [];
      cloudNames.forEach((n) => { if (n && names.indexOf(n) < 0 && brandHidden.indexOf(n) < 0) names.push(n); });
      // 商品里出现、但品牌配置里没有的品牌也要能筛（导入数据自带品牌，漏了就只能靠搜索找人）
      (all || []).forEach((p) => {
        const b = (p && p.brand) || '';
        if (b && names.indexOf(b) < 0 && brandHidden.indexOf(b) < 0) names.push(b);
      });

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

      // 🚨 v1.4.4：listGoodsMap 直接返回按 model 索引的 maps（只读 erpGoods，毫秒级），
      //    不再返回全量 list 后本地 join——避免 listGoods 全表扫描撞 3 秒上限。
      const mapByModel = (goodsRes && goodsRes.maps) || {};
      // 类别 id → 名称，卡片上要显示类别（管理员排查「这货归哪类」全靠它）
      const catNameById = {};
      categories.forEach((c) => { if (c.id) catNameById[c.id] = c.name; });
      let mapped = 0;
      let missCount = 0;
      let hiddenCount = 0;
      const joined = (all || []).map((p) => {
        const m = mapByModel[p.model];
        const erpMapped = !!(m && (m.erpCode || m.ptypeid));
        // 「管家婆里没有这个商品」：同步时已确认查不到（不是没查过）。
        // 必须单独成一档 —— 否则这几千个永远堆在「未映射」里，看起来像同步没生效。
        const erpMissing = !erpMapped && !!(m && m.erpMissing);
        if (erpMapped) mapped++;
        else if (erpMissing) missCount++;
        // v1.3.54：getProducts 对管理员不下发过滤，所以这里能拿到 visHidden 原值
        if (Number(p.visHidden) === 1) hiddenCount++;
        return Object.assign({}, p, {
          erpMapped,
          erpMissing,
          // 匹配方式：exact 完全一致 / code 编号包含 / name 名称包含 / manual 人工填写。
          // 容差项（code/name）界面上要能看出来，供人工复核——映射错一次，以后每张单都开错货。
          erpMatchType: (m && m.matchType) || '',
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
      // 置顶信息（v1.3.53）：管理页自己也要按置顶排，否则「首页排前面、这里排最后」会对不上。
      // _pinMax 记当前最大次序，新增置顶从它后面接着排，不会把已有次序顶乱。
      let pinMax = 0;
      products.forEach(function (p) {
        const n = Number(p && p.pinOrder) || 0;
        if (p && p.pinned === 1 && n > pinMax) pinMax = n;
      });
      this._pinMax = pinMax;
      const stockBarText = stockRes
        ? ('库存快照 ' + (stockTimeText(stockRes.updatedAt) || '未知时间') + ' · 覆盖 ' + gotStock + ' 款')
        : '库存未取到（先不显示库存）；点右侧「刷新库存」从 ERP 拉一次';

      this.setData({
        brands: names,
        categories,
        catList: categories.filter(function (c) { return c.id !== UNCAT_ID; }),
        catViewList: categories.filter(function (c) { return c.id !== UNCAT_ID; }),
        catBrands: names,
        catCloudVer: this._catVer,
        products,
        loading: false,
        erpMappedCount: mapped,
        erpMissingCount: missCount,
        // 「未映射」只算**还没查过**的：已确认管家婆没有的单独归到「ERP 无此商品」，
        // 否则同步跑完了这个数字也不动，看起来像没生效（用户报的就是这个现象）。
        erpUnmappedCount: products.length - mapped - missCount,
        hiddenCount: hiddenCount,
        stockReady: !!stockRes,
        stockBarText: stockBarText,
        dbEmpty: dbEmpty,
        readFailed: readFailed,
        readErr: readErr
      });
      // 类别名缓存：购物车 / 搜索查类别名用（内置常量已清空，见 utils/constants.js）
      writeCatNameMap(categories);
      this.rebuildCats();
      this.applyFilter();
      // 首页排序口径：让「排序设置」入口的副标题一开始就是真实值，
      // 不然管理员第一眼看到「推荐（置顶优先）」，可能以为没设置过。
      // 不 await —— 列表渲染优先级更高，这里只是补一行副标题。
      rank.getSortBy(true).then((by) => {
        this.setData({ sortBy: by, sortByText: sortLabelOf(by) });
      }).catch(function () { /* 读不到就用默认文案，不打扰管理员 */ });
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
    const total = (this.fullList || this.data.list).length;
    this.setData({ selectedMap: map, selectedCount: count, selectAll: total > 0 && count === total });
  },
  // 全选 / 取消全选：针对当前筛选后的列表
  // 全选作用于 fullList（完整筛选结果），不受分页渲染影响；删除仍走 deleteProduct({ids})。
  toggleSelectAll() {
    const on = !this.data.selectAll;
    const map = {};
    const src = this.fullList || this.data.list;
    if (on) src.forEach((p) => { map[p.id] = true; });
    this.setData({ selectedMap: map, selectedCount: Object.keys(map).length, selectAll: on });
  },

  // 长列表性能：首屏只渲前 pageSize 款，滚动到底再追加（与首页同策略）。
  onReachBottom() {
    const full = this.fullList || [];
    const shown = (this.data.list || []).length;
    if (shown >= full.length) return;
    const n = Math.min(full.length, shown + (this.data.pageSize || 60));
    this.setData({ list: full.slice(0, n) });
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

  /* ===== 置顶：指定首页先看哪些商品（v1.3.53）===== */
  // 置顶是**顺序**而不是开关：连续多次置顶会依次排到最前面（1、2、3…），
  // 顺序存在 pinOrder，所以「取消全部置顶」能把首页完整还原成默认顺序。
  async pinSelected() {
    const ids = Object.keys(this.data.selectedMap);
    if (!ids.length) { wx.showToast({ title: '请先选择商品', icon: 'none' }); return; }
    const r = await confirm({
      title: '置顶到首页',
      content: '将选中的 ' + ids.length + ' 个商品置顶，首页「推荐」排序里排在最前。\n多次置顶会依次排列，取消全部置顶即可还原默认顺序。',
      confirmText: '置顶', cancelText: '取消'
    });
    if (!r.ok) return;
    await this._writePin(ids, 1, '已置顶');
  },
  async unpinSelected() {
    const ids = Object.keys(this.data.selectedMap);
    if (!ids.length) { wx.showToast({ title: '请先选择商品', icon: 'none' }); return; }
    const r = await confirm({
      title: '取消置顶',
      content: '将选中的 ' + ids.length + ' 个商品取消置顶，恢复到默认顺序。',
      confirmText: '取消置顶', cancelText: '返回'
    });
    if (!r.ok) return;
    await this._writePin(ids, 0, '已取消置顶');
  },
  // 分片提交（云函数单次上限 50 个），并按结果讲清「成功几个、失败几个」——
  // 部分失败绝不能报「全部成功」，否则管理员会以为首页顺序已经生效。
  async _writePin(ids, pinned, okText) {
    wx.showLoading({ title: pinned ? '置顶中' : '取消中' });
    let ok = 0, fail = 0, lastErr = '';
    try {
      const CHUNK = 40;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const slice = ids.slice(i, i + CHUNK);
        const items = slice.map((id, k) => ({
          id: id,
          pinned: pinned,
          // 置顶时给一个递增的次序：接着现有最大值往后排，保持先后关系稳定
          pinOrder: pinned === 1 ? ((this._pinMax || 0) + i + k + 1) : 0
        }));
        const res = await callFunction('productPin', { action: 'write', items: items });
        if (res && res.success !== false) ok += res.verified || res.updated || slice.length;
        else { fail += slice.length; lastErr = (res && res.errMsg) || '云端返回失败'; }
      }
      if (pinned === 1) {
        const max = this.data.products.reduce(function (m, p) {
          return Math.max(m, Number(p && p.pinOrder) || 0);
        }, this._pinMax || 0);
        this._pinMax = max;
      }
      if (fail && ok) {
        wx.showModal({ title: '部分未生效', content: '成功 ' + ok + ' 个，' + fail + ' 个没成功（' + lastErr + '）。可再选一次重试。', showCancel: false });
      } else if (fail) {
        wx.showModal({ title: '操作失败', content: lastErr || '没有成功任何一项', showCancel: false });
      } else {
        wx.showToast({ title: okText + ' ' + ok + ' 款', icon: 'success' });
      }
      await this.load();
    } catch (e) {
      wx.showModal({ title: '操作失败', content: humanError(e, '置顶失败') + '\n\n技术细节：' + (techLine(e) || '无'), showCancel: false });
    } finally {
      wx.hideLoading();
      this.exitSelect();
    }
  },

  /* ===== 隐藏 / 显示商品（v1.3.54）===== */
  // 与置顶是两条互不越界的通道：「往前排」和「藏起来」是两回事，绝不能连带。
  async hideSelected() {
    await this._writeVisibility(Object.keys(this.data.selectedMap), 1);
  },
  async showSelected() {
    await this._writeVisibility(Object.keys(this.data.selectedMap), 0);
  },
  async _writeVisibility(ids, visHidden) {
    if (!ids.length) { wx.showToast({ title: '请先选择商品', icon: 'none' }); return; }
    const r = await confirm({
      title: visHidden === 1 ? '在用户端隐藏' : '恢复显示',
      content: visHidden === 1
        ? ('选中的 ' + ids.length + ' 个商品将在用户端消失（下单页、搜索、首页都不再出现）。\n管理员自己仍能看到并可随时恢复，商品数据不会删除。')
        : ('选中的 ' + ids.length + ' 个商品将重新对用户可见。'),
      confirmText: visHidden === 1 ? '隐藏' : '恢复', cancelText: '返回'
    });
    if (!r.ok) return;
    wx.showLoading({ title: visHidden === 1 ? '隐藏中' : '恢复中' });
    let ok = 0, fail = 0, lastErr = '';
    try {
      const CHUNK = 40;   // 云函数单次上限 50，留余量
      for (let i = 0; i < ids.length; i += CHUNK) {
        const slice = ids.slice(i, i + CHUNK);
        const items = slice.map(function (id) { return { id: id, visHidden: visHidden }; });
        const res = await callFunction('productVisibility', { action: 'write', items: items });
        if (res && res.success !== false) ok += res.verified || res.updated || slice.length;
        else { fail += slice.length; lastErr = (res && res.errMsg) || '云端返回失败'; }
      }
      if (fail && ok) {
        wx.showModal({ title: '部分未生效', content: '成功 ' + ok + ' 个，' + fail + ' 个没成功（' + lastErr + '）。可再选一次重试。', showCancel: false });
      } else if (fail) {
        wx.showModal({ title: '操作失败', content: lastErr || '没有成功任何一项', showCancel: false });
      } else {
        wx.showToast({ title: (visHidden === 1 ? '已隐藏 ' : '已恢复 ') + ok + ' 款', icon: 'success' });
      }
      // 🚨 隐藏/显示改的是商品可见性，本地商品缓存必须作废：
      //    否则冷启动先渲染旧缓存，管理员明明藏了，用户仍会看到一阵子。
      invalidateProducts();
      await this.load();
    } catch (e) {
      wx.showModal({ title: '操作失败', content: humanError(e, visHidden === 1 ? '隐藏失败' : '恢复失败') + '\n\n技术细节：' + (techLine(e) || '无'), showCancel: false });
    } finally {
      wx.hideLoading();
      this.exitSelect();
    }
  },

  // 一键隐藏「未映射商品」：ERP 同步后仍匹配不到管家婆编号的那些。
  // 这批商品下单时开不出货，让它们留在用户端只会让用户下错单。
  async hideUnmapped() {
    const all = this.data.products || [];
    // 口径与管理页「未映射」筛选一致：ERP 无此商品 + 从未查过 = 全部未映射。
    const targets = all.filter(function (p) { return !p.erpMapped && !p.visHidden; })
      .map(function (p) { return p.id; });
    if (!targets.length) {
      wx.showToast({ title: '没有可隐藏的未映射商品', icon: 'none' });
      return;
    }
    const r = await confirm({
      title: '一键隐藏未映射商品',
      content: '将 ' + targets.length + ' 个未映射到管家婆的商品在用户端隐藏。\n\n' +
        '这些商品用户端将看不到（搜索、首页、下单页都不出现），但数据不会删除，管理员自己仍可见并可随时恢复。\n\n是否继续？',
      confirmText: '全部隐藏', cancelText: '返回'
    });
    if (!r.ok) return;
    // 数量可能上千，分批跑并给出进度：让管理员知道在动，而不是卡住不动
    wx.showLoading({ title: '隐藏 0/' + targets.length, mask: true });
    let ok = 0, fail = 0, lastErr = '';
    try {
      const CHUNK = 40;
      for (let i = 0; i < targets.length; i += CHUNK) {
        const slice = targets.slice(i, i + CHUNK);
        const items = slice.map(function (id) { return { id: id, visHidden: 1 }; });
        const res = await callFunction('productVisibility', { action: 'write', items: items });
        if (res && res.success !== false) ok += res.verified || res.updated || slice.length;
        else { fail += slice.length; lastErr = (res && res.errMsg) || '云端返回失败'; }
        wx.showLoading({ title: '隐藏 ' + Math.min(i + CHUNK, targets.length) + '/' + targets.length, mask: true });
      }
      if (fail && ok) {
        wx.showModal({ title: '部分未生效', content: '成功 ' + ok + ' 个，' + fail + ' 个没成功（' + lastErr + '）。可再点一次继续。', showCancel: false });
      } else if (fail) {
        wx.showModal({ title: '操作失败', content: lastErr || '没有成功任何一项', showCancel: false });
      } else {
        wx.showToast({ title: '已隐藏 ' + ok + ' 款', icon: 'success' });
      }
      invalidateProducts();
      await this.load();
    } catch (e) {
      wx.showModal({ title: '操作失败', content: humanError(e, '隐藏失败') + '\n\n技术细节：' + (techLine(e) || '无'), showCancel: false });
    } finally {
      wx.hideLoading();
    }
  },

  // 一键恢复所有隐藏商品：管理员最怕「藏完找不回来」，这个出口必须显眼。
  async showAllHidden() {
    const all = this.data.products || [];
    const targets = all.filter(function (p) { return Number(p.visHidden) === 1; })
      .map(function (p) { return p.id; });
    if (!targets.length) {
      wx.showToast({ title: '当前没有被隐藏的商品', icon: 'none' });
      return;
    }
    const r = await confirm({
      title: '恢复全部隐藏商品',
      content: '将 ' + targets.length + ' 个已隐藏商品全部恢复显示。',
      confirmText: '全部恢复', cancelText: '返回'
    });
    if (!r.ok) return;
    await this._writeVisibility(targets, 0);
  },

  /* ===== 首页排序口径设置（v1.3.55）===== */
  // 弹层内容区的空处理器：mask 上绑了关闭，点到内容区必须吞掉这次 tap，
  // 否则点弹层里的选项会顺手把弹层关掉。名字刻意叫 noop（wxml: catchtap="noop"），
  // 与其他 sheet 的写法保持一致。
  noop() {},
  // 排序是**全局规则**：管理员在这里定，所有用户按同一口径排，用户端一个排序按钮都不给。
  // 为什么不放用户端：货架顺序是「什么该先被看到」的决定，属于老板的判断；
  // 让每人自己挑，结果是每个人看到的顺序都不一样，客户问起来没法解释。
  // 打开弹层时先读云端当前值，而不是用页面里的旧值 —— 别的管理员刚改过，
  // 这里必须显示最新的，否则会「保存」把别人的设置覆盖掉。
  async openSortSetting() {
    this.setData({ showSortSet: true });
    try {
      const by = await rank.getSortBy(true);
      this.setData({ sortBy: by, sortByText: sortLabelOf(by) });
    } catch (e) {
      // 读不到就沿用当前显示值，绝不在弹层里显示空白让人以为没设置过
      this.setData({ sortByText: sortLabelOf(this.data.sortBy) });
    }
  },
  closeSortSetting() {
    this.setData({ showSortSet: false });
  },
  setSortBy(e) {
    const k = e.currentTarget.dataset.k;
    if (!k || k === this.data.sortBy) return;
    // 只改本地待选值，**不立即落库**：点「保存并应用」才写。
    // 边选边存会让管理员点错一下就全店生效，没有反悔机会。
    this.setData({ sortBy: k, sortByText: sortLabelOf(k) });
  },
  async applySortBy() {
    if (this.data.sortSaving) return;
    const by = this.data.sortBy;
    this.setData({ sortSaving: true });
    try {
      const back = await rank.setSortBy(by);
      this.setData({ sortSaving: false, showSortSet: false, sortByText: sortLabelOf(back) });
      wx.showToast({ title: '已设为' + sortLabelOf(back), icon: 'none', duration: 2000 });
    } catch (e) {
      // 🚨 失败必须如实说「没生效」，绝不能弹成功。管理员以为全店已改、
      //    实际只有他自己那台变了，这种「假成功」比报错难查得多。
      // 🚨 必须附上 errCode：-504002（缺依赖）和 -504003（超时）是完全不同的病，
      //    只给一句「云端代码运行异常」的话，下次还得从头猜。
      this.setData({ sortSaving: false });
      wx.showModal({
        title: '未能保存',
        content: ((humanError(e, '保存失败') || '保存失败') + '\n排序方式没有生效，用户端仍是原来的顺序。可以再试一次。'
          + '\n\n技术细节：' + (techLine(e) || '无')),
        showCancel: false
      });
    }
  },

  /* ===== 按型号批量删除（v1.3.54）===== */
  // 场景：老板给一张「这些型号不要了」的清单，直接粘贴进来删。
  // 🚨 三条铁律：
  //   ① 先匹配预览再删，绝不「粘贴即删除」——型号打错一个字就可能误删别的货；
  //   ② 匹配口径与 ERP/价格一致：精确 → 归一化（去空格+大写），**对不上绝不猜**，
  //      对不上的型号要如实列出来，而不是悄悄跳过（跳过 = 管理员以为都删了）；
  //   ③ 删除不可恢复，必须二次确认。
  openDelByModel() {
    this.setData({ showDelByModel: true, delModelText: '', delModelPreview: null });
  },
  closeDelByModel() {
    this.setData({ showDelByModel: false, delModelText: '', delModelPreview: null });
  },
  onDelModelInput(e) {
    this.setData({ delModelText: e.detail.value });
  },
  matchDelModels() {
    const text = this.data.delModelText || '';
    const all = this.data.products || [];
    // 一行一个型号，允许逗号/顿号/分号/制表符分隔，容错录入
    const raw = text.split(/[\n\r,，、;；\t]+/).map(function (s) { return s.trim(); })
      .filter(Boolean);
    if (!raw.length) {
      wx.showToast({ title: '请先粘贴型号', icon: 'none' });
      return;
    }
    const exact = {}, norm = {};
    all.forEach(function (p) {
      const m = String(p.model || '').trim();
      if (!m) return;
      exact[m.toLowerCase()] = p;
      norm[normKeyLocal(m)] = p;
    });
    const seen = {};      // 同一型号重复出现只算一次
    const hits = [], miss = [], dup = [];
    raw.forEach(function (m) {
      const k = m.toLowerCase();
      if (seen[k]) { dup.push(m); return; }
      seen[k] = 1;
      const hit = exact[k] || norm[normKeyLocal(m)] || null;
      if (hit) hits.push({ id: hit.id, model: hit.model || m, name: hit.name || '' });
      else miss.push(m);
    });
    this.setData({ delModelPreview: { total: raw.length, hits: hits, miss: miss, dup: dup } });
  },
  async confirmDelByModel() {
    const pv = this.data.delModelPreview;
    if (!pv || !pv.hits.length) {
      wx.showToast({ title: '请先点「匹配预览」', icon: 'none' });
      return;
    }
    const r = await confirm({
      title: '按型号删除',
      content: '将删除 ' + pv.hits.length + ' 个商品（不可恢复）：\n' +
        pv.hits.slice(0, 8).map(function (h) { return h.model; }).join('、') +
        (pv.hits.length > 8 ? ' 等' : '') +
        '\n\n' + (pv.miss.length ? ('对不上（不会删）：' + pv.miss.slice(0, 5).join('、') + (pv.miss.length > 5 ? ' 等' : '')) : ''),
      confirmText: '删除', cancelText: '取消', confirmColor: '#EF4444'
    });
    if (!r.ok) { wx.showToast({ title: '已取消，没改动', icon: 'none' }); return; }
    wx.showLoading({ title: '删除中' });
    try {
      const ids = pv.hits.map(function (h) { return h.id; });
      const res = await callFunction('deleteProduct', { ids: ids });
      if (res && res.success) {
        const removed = res.removed || 0;
        const notFound = res.notFound || 0;
        const tail = notFound ? ('，' + notFound + ' 款未在库中匹配') : '';
        const miss = pv.miss.length ? ('；' + pv.miss.length + ' 个型号对不上，未处理') : '';
        wx.showModal({ title: '删除结果', content: '已删除 ' + removed + ' 款' + tail + miss + '。', showCancel: false });
        this.closeDelByModel();
        invalidateProducts();
        await this.load();
      } else {
        wx.showModal({ title: '删除失败', content: (res && res.errMsg) || '删除失败', showCancel: false });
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
    let cats = brandFilter === 'all'
      ? categories
      : categories.filter((c) => catBrandOf(c) === brandFilter);
    // 🚨 「未分类」桶不随品牌筛选被收窄掉：导入时类别没建的货（v1.5.46 起落未分类桶）
    //    挂在未分类下，若按品牌筛选时把桶滤掉，管理员切到该品牌就找不到这批货
    //    （实测反馈「没有找到未分类」）。桶内商品的品牌过滤照常生效（applyFilter 对
    //    UNCAT_ID 单独判定后再过品牌），点进去只看到该品牌的未分类货。
    const uncatEntry = (categories || []).find((c) => c && c.id === UNCAT_ID);
    if (uncatEntry && !cats.some((c) => c && c.id === UNCAT_ID)) cats = cats.concat([uncatEntry]);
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
      if (erpFilter === 'unmapped' && (p.erpMapped || p.erpMissing)) return false;
      if (erpFilter === 'missing' && !p.erpMissing) return false;
      // v1.3.54 已隐藏档：只看被藏起来的那批，方便批量恢复。
      // 默认（全部分类）时隐藏商品**仍然显示**，只带个角标 —— 它们是管理员自己藏的，
      // 凭空从列表里消失会让人以为商品被删了，反而更不敢用这个功能。
      if (erpFilter === 'hidden' && Number(p.visHidden) !== 1) return false;
      if (kw) {
        const hay = (p.model + ' ' + (p.brand || '') + ' ' + (p.summary || '')).toLowerCase();
        if (hay.indexOf(kw) < 0) return false;
      }
      return true;
    });
    // 多选态下，若某些已选项被当前筛选过滤掉，全选标记要重算
    const selCount = Object.keys(this.data.selectedMap).filter((id) => list.some((p) => p.id === id)).length;
    // 置顶优先（v1.3.53）：与首页「推荐」口径一致 —— 管理页排出来的顺序必须和首页对得上，
    // 否则管理员会以为置顶没生效。稳定排序：次序相同保持筛选原序。
    const idx = {};
    list.forEach(function (p, i) { idx[p.id] = i; });
    const pinRank = function (p) {
      const n = (p && p.pinned === 1) ? (Number(p.pinOrder) || 0) : -1;
      return n > 0 ? n : Infinity;
    };
    const sorted = list.slice().sort(function (a, b) {
      return pinRank(a) - pinRank(b) || ((idx[a.id] || 0) - (idx[b.id] || 0));
    });
    this.fullList = sorted;
    const PAGE = this.data.pageSize || 60;
    this.setData({ list: sorted.slice(0, PAGE), selectAll: sorted.length > 0 && selCount === sorted.length });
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
  goPrices() { wx.navigateTo({ url: '/pages/admin/prices/prices' }); },
  // 首页运营弹窗（v1.5.24）：独立一页，因为它是「运营配置」不是「商品维护」，
  // 混在商品列表的弹层里既装不下（图片+文案+跳转+人群+有效期），也找不到。
  goHomePopup() { wx.navigateTo({ url: '/pages/admin/popup/popup' }); },

  /* ===== 批量映射 ERP 商品 ===== */
  // 🚨 做法（2026-10-19 起）：先把管家婆商品档案整份拉成索引，再在本地逐个型号比对。
  //    旧做法「每个型号去 ERP 搜一次」，云端一步只处理 1 个：2615 个型号要 2615 步、
  //    每步还要出网一次，跑一个多小时也跑不完 —— 用户看到的「改了很多遍还是一直有未映射」，
  //    本质是任务压根没跑到那些型号。索引化后：拉档案 5 次出网，匹配零出网，每步 25 个。
  //    匹配口径不变：完全一致 > 型号是 ERP 编号的一部分 > 型号是 ERP 名称的一部分，
  //    边界/长度/唯一性四道闸照旧；容差命中带 matchType，界面标注供复核。
  async syncErpGoods() {
    if (this.data.goodsSyncing) return;
    const unmapped = this.data.erpUnmappedCount || 0;
    const ok = await new Promise((resolve) => {
      wx.showModal({
        title: '批量映射 ERP 商品',
        content: '先把管家婆商品档案整份拉下来（约 1900 条），再在本地比对每个型号：\n· 完全一致优先\n· 对不上时按「型号是 ERP 商品编号/名称的一部分」容差匹配（会标注供复核）\n· 管家婆里确实没有的，明确记为「ERP 无此商品」，不再反复重试\n\n'
          + (unmapped ? ('当前未映射 ' + unmapped + ' 个，') : '') + '点一次即可自动跑完，中途不用再点。开始？',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false)
      });
    });
    if (!ok) { wx.showToast({ title: '已取消，没改动', icon: 'none' }); return; }

    // 一次点击跑完：每轮 300 个，云端一批跑完前端自动接力，直到没有待映射型号。
    // 🚨 绝不同时开两个任务：上一批到时长上限（soft）还在跑时，直接停下让它在后台跑完，
    //    再开新任务会让两个 goodsSync 抢同一个 ERP 会话（有 -11003 锁定风险）。
    const that = this;
    const ROUND_LIMIT = 300;   // 每批 300 个（云端 goodsSyncTargets 上限 600）
    const PER_STEP = 25;       // 与云端 jobStepGoodsSync 的 BATCH 一致
    const MAX_ROUNDS = 20;     // 安全阀：最多接力 20 批（6000 个型号）
    let accDone = 0;
    let accFailed = 0;
    let accExact = 0;
    let accLoose = 0;
    let accMissed = 0;
    let idxTotal = 0;
    const accLooseList = [];
    const accMissList = [];
    let accTodo = 0;
    let rounds = 0;

    this.setData({ goodsSyncing: true, goodsSyncLog: '正在拉取管家婆商品档案…' });
    try {
      // ① 拉档案索引（每片 400 条，正常 5 片）
      let chunk = 0;
      let idxDone = false;
      for (let i = 0; i < 30 && !idxDone; i++) {
        const ir = await erpApiGoodsIndexBuild(chunk);
        if (!ir || ir.success === false) throw new Error((ir && ir.errMsg) || '拉取管家婆商品档案失败');
        if (ir.total) idxTotal = ir.total;
        idxDone = !!ir.done;
        if (!idxDone) chunk = ir.next;
      }
      if (!idxDone) throw new Error('管家婆商品档案条数异常，索引没拉完，请稍后重试');
      this.setData({ goodsSyncLog: '管家婆商品档案 ' + idxTotal + ' 条，开始比对…' });

      while (rounds < MAX_ROUNDS) {
        rounds += 1;
        const round = rounds;
        const out = await driveJob({
          type: 'goodsSync',
          payload: { limit: ROUND_LIMIT },
          maxSteps: Math.ceil(ROUND_LIMIT / PER_STEP) + 10,   // login 1 步 + 300/25 工作步 + 余量
          stepDelay: 60,
          budgetMs: 240000,             // 单批 4 分钟预算（本地比对，正常 15 秒内跑完）
          onProgress(p) {
            const base = String((p && p.progress) || '');
            const head = round > 1 ? ('第 ' + round + ' 批 · ') : '';
            that.setData({ goodsSyncLog: head + base + '（累计映射 ' + accDone + '）' });
          }
        });
        if (!out || !out.ok) {
          // 到时长上限（soft）：本批后台仍在跑，停在这里，别再开新一批
          if (out && out.soft) {
            const softLog = [
              '已跑 ' + rounds + ' 批 · 累计映射 ' + accDone + '（完全一致 ' + accExact + ' / 容差 ' + accLoose + '）· ERP 无此商品 ' + accMissed,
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
        accExact += res.doneExact || 0;
        accLoose += res.doneLoose || 0;
        accMissed += res.missed || 0;
        (res.looseModels || []).forEach(function (m) { if (accLooseList.indexOf(m) < 0) accLooseList.push(m); });
        (res.missSamples || []).forEach(function (m) { if (accMissList.indexOf(m) < 0) accMissList.push(m); });
        if (!accTodo && res.todo) accTodo = res.todo;
        if (!res.batch) break;                                    // 这一批没有待映射型号 → 全跑完了
        if (!res.done && !res.missed && !res.failed) break;        // 一整批都没进展 → 别死循环
        await new Promise(function (r) { setTimeout(r, 300); });   // 批间小间隔，别把云函数打太热
      }
      const log = [];
      log.push('管家婆商品档案 ' + (idxTotal || '?') + ' 条');
      log.push('映射成功 ' + accDone + ' 个（完全一致 ' + accExact + ' / 容差匹配 ' + accLoose + '）');
      if (accMissed) {
        log.push('管家婆里没有 ' + accMissed + ' 个 —— 这些型号在 ERP 商品档案里查不到，不是匹配没对上');
        if (accMissList.length) log.push('例：' + accMissList.slice(0, 8).join('、') + (accMissList.length > 8 ? ' …' : ''));
        log.push('（要么在管家婆补录这些商品，要么核对清单里的型号写法）');
      }
      if (accLooseList.length) {
        log.push('容差匹配（建议抽查）：' + accLooseList.slice(0, 8).join('、') + (accLooseList.length > 8 ? ' …' : ''));
      }
      if (accTodo && (accDone + accMissed) < accTodo) {
        log.push('还有 ' + (accTodo - accDone - accMissed) + ' 个没跑完，再点一次「批量映射」继续。');
      }
      this.setData({ goodsSyncLog: log.join('\n') });
      this.load();
      wx.showToast({ title: accDone ? ('映射成功 ' + accDone + ' 个') : '没有可映射的型号', icon: accDone ? 'success' : 'none' });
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
      const meta = brandMetaMap[name] || BRAND_STYLE[name] || {};
      return { name, mark: (name || '').slice(0, 1), color: meta.color || '#6B7280', intro: meta.intro || '', logo: meta.logo || '', logoW: Number(meta.logoW) || 0, logoH: Number(meta.logoH) || 0 };
    });
    this._brandDrag = null;
    this._brandOrderDirty = false;
    this.setData({ showBrandManage: true, brandList, brandEdit: null, brandSortMode: false, brandDragId: '', brandDragDy: 0 });
  },
  closeBrandManage() {
    this._brandDrag = null;
    this.setData({ showBrandManage: false, brandEdit: null, brandSortMode: false, brandDragId: '', brandDragDy: 0 });
  },

  /* ===== 品牌排序（v1.5.36）=====
     顺序的**唯一真相 = config.brands.items 的数组顺序**，不另设 ord 字段。
     理由：数组顺序与 ord 一旦不一致就是新的 bug；而 brandMeta.save 本来就按传入顺序写。
     交互与「类别排序」完全一致（同一套 *.cat-* 控件样式）：进排序态 → 长按 ⠿ 拖 / 点 ↑↓ 微调 → 自动保存。

     ⚠️ 商品里出现、但还没进品牌配置的品牌（列表里有、items 里没有）保存时必须**补进 items**：
        否则管理员把它拖到第 1 位，首页仍按「配置在前、商品带出的在后」显示 —— 拖了等于没拖。
     🚨 **被隐藏（已删除）的品牌绝不能补进 items**：brandMeta.save 的规则是「名字出现在 items 里
        就从 deleted 名单剔除」，补进去 = 让它当场复活。而这类品牌的展示配置早在 deleteBrand
        时就随「从 items 移除」一起没了，deleted 里只有名字，本来就没有配置可救。 */
  toggleBrandSortMode() {
    const on = !this.data.brandSortMode;
    this._brandDrag = null;
    this.setData({ brandSortMode: on, brandDragId: '', brandDragDy: 0 });
    if (on) {
      this.measureBrandRow();
      wx.showToast({ title: '长按 ⠿ 可拖动排序', icon: 'none' });
    }
  },
  // 量一次品牌行高（px）：拖动按「位移 / 行高 = 移动几行」换算落位，量不到就退回 56px
  measureBrandRow() {
    const self = this;
    wx.createSelectorQuery().in(this).select('.brand-row').boundingClientRect(function (rect) {
      const h = rect && rect.height;
      self._brandRowH = (h && h > 20) ? h : 56;
    }).exec();
  },
  onBrandDragStart(e) {
    if (!this.data.brandSortMode) return;
    const name = e.currentTarget.dataset.name;
    if (!name) return;
    const touch = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {};
    this._brandDrag = { name: name, startY: touch.clientY || 0, dy: 0, moved: false };
    this.setData({ brandDragId: name, brandDragDy: 0 });
  },
  onBrandDragMove(e) {
    const d = this._brandDrag;
    if (!d) return;
    const touch = (e.touches && e.touches[0]) || {};
    const y = touch.clientY;
    if (y == null) return;
    d.dy = y - d.startY;
    if (Math.abs(d.dy) > 2) d.moved = true;
    const rowH = this._brandRowH || 56;
    const list = (this.data.brandList || []).slice();
    const from = list.findIndex((b) => b.name === d.name);
    if (from < 0) return;
    const step = Math.round(d.dy / rowH);
    const to = Math.max(0, Math.min(list.length - 1, from + step));
    if (to !== from) {
      const [it] = list.splice(from, 1);
      list.splice(to, 0, it);
      // 换位后重设基准：否则累积位移没清零，一次拖动会连跨多行
      d.startY = y;
      d.dy = 0;
      this.setData({ brandList: list, brandDragDy: 0 });
      return;
    }
    this.setData({ brandDragDy: d.dy });
  },
  onBrandDragEnd() {
    const d = this._brandDrag;
    this._brandDrag = null;
    this.setData({ brandDragId: '', brandDragDy: 0 });
    if (!d || !d.moved) return;   // 没真正移动：不触发云端写
    this.saveBrandOrder();
  },
  // 上移 / 下移：拖不动时的确定性路径，也便于一根手指微调
  moveBrand(e) {
    const name = e.currentTarget.dataset.name;
    const dir = Number(e.currentTarget.dataset.dir) || 0;
    const list = (this.data.brandList || []).slice();
    const from = list.findIndex((b) => b.name === name);
    if (from < 0) return;
    const to = Math.max(0, Math.min(list.length - 1, from + dir));
    if (to === from) return;
    const [it] = list.splice(from, 1);
    list.splice(to, 0, it);
    // 先本地生效（点一下立刻看到位置变化），再串行写云端
    this.setData({ brandList: list });
    if (this.data.brandSavingOrder) { this._brandOrderDirty = true; return; }
    this.saveBrandOrder();
  },
  async saveBrandOrder() {
    if (this.data.brandSavingOrder) { this._brandOrderDirty = true; return; }
    const order = (this.data.brandList || []).map((b) => b.name).filter(Boolean);
    if (!order.length) return;
    this.setData({ brandSavingOrder: true });
    try {
      // 以云端整包为基底：少带一个字段 = 保存一次顺序就把所有 LOGO 清空（与 saveBrand 同一个坑）
      const res = await callFunction('brandMeta', { action: 'get' });
      const cloud = (res && res.items ? res.items : []).map((m) => ({
        name: m.name,
        color: m.color,
        intro: m.intro || '',
        logo: m.logo || '',
        logoW: Number(m.logoW) || 0,
        logoH: Number(m.logoH) || 0
      }));
      const byName = {};
      cloud.forEach((m) => { if (m.name) byName[m.name] = m; });

      const items = [];
      order.forEach((n) => {
        if (byName[n]) { items.push(byName[n]); return; }
        // 商品带出、还没进配置的品牌：补一条最小配置，顺序才固定得住
        const row = (this.data.brandList || []).find((b) => b.name === n) || {};
        const style = BRAND_STYLE[n] || {};
        items.push({
          name: n,
          color: row.color || style.color || '#6B7280',
          intro: row.intro || style.intro || '',
          logo: row.logo || '',
          logoW: Number(row.logoW) || 0,
          logoH: Number(row.logoH) || 0
        });
      });
      // 隐藏品牌**不追加**：它们在 deleted 名单里、不在 items 里（见上方 🚨 注释）。
      // 只传名字，云端会保留「不在 items 里」的那些，隐藏状态不受排序影响。

      const save = await callFunction('brandMeta', { action: 'save', items, deleted: (this._brandHidden || []).slice() });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '保存顺序失败');

      // 回读校验：云端前 N 位必须与本地完全一致。万一云函数做过重排，这里立刻暴露，不假装成功。
      const chk = await callFunction('brandMeta', { action: 'get' });
      const cloudOrder = ((chk && chk.items) || []).map((m) => (m && m.name) || '');
      const wrong = order.filter((n, i) => cloudOrder[i] !== n);
      if (wrong.length) {
        wx.showModal({
          title: '顺序未完整保存',
          content: '本地顺序已生效，但有 ' + wrong.length + ' 个品牌在云端的顺序对不上（可能是旧版 brandMeta 云函数）。请通知技术重新部署该云函数。',
          showCancel: false
        });
      }

      const brandMetaMap = {};
      items.forEach((m) => { if (m.name) brandMetaMap[m.name] = { color: m.color, intro: m.intro, logo: m.logo, logoW: m.logoW, logoH: m.logoH }; });
      this._brandMeta = brandMetaMap;
      const newHidden = (save && Array.isArray(save.deleted)) ? save.deleted.filter(Boolean) : (this._brandHidden || []).slice();
      this._brandHidden = newHidden;
      // 筛选条 / 类别下拉的品牌顺序与首页横列保持同一份顺序
      const brandNames = [];
      items.forEach((m) => { if (m.name && brandNames.indexOf(m.name) < 0 && newHidden.indexOf(m.name) < 0) brandNames.push(m.name); });
      (this.data.products || []).forEach((p) => {
        const b = (p && p.brand) || '';
        if (b && brandNames.indexOf(b) < 0 && newHidden.indexOf(b) < 0) brandNames.push(b);
      });
      const brandList = brandNames.map((name) => {
        const meta = brandMetaMap[name] || {};
        return { name, mark: (name || '').slice(0, 1), color: meta.color || '#6B7280', intro: meta.intro || '', logo: meta.logo || '', logoW: Number(meta.logoW) || 0, logoH: Number(meta.logoH) || 0 };
      });
      this.setData({ brands: brandNames, catBrands: brandNames, brandList: brandList });
      this.rebuildCats();
      this.applyFilter();
    } catch (e) {
      wx.showModal({ title: '保存顺序失败', content: humanError(e, '保存顺序失败'), showCancel: false });
      // 失败就还原成云端实际顺序，绝不把界面停在一个「只在本机成立」的顺序上
      this.openBrandManage();
    } finally {
      this.setData({ brandSavingOrder: false });
      if (this._brandOrderDirty) { this._brandOrderDirty = false; this.saveBrandOrder(); }
    }
  },
  openBrandAdd() { this.setData({ brandEdit: { mode: 'add', name: '', color: this.data.brandColors[1], intro: '', logo: '', logoW: 0, logoH: 0 } }); },
  openBrandEdit(e) {
    const name = e.currentTarget.dataset.name;
    const b = this.data.brandList.find((x) => x.name === name) || {};
    this.setData({ brandEdit: { mode: 'edit', name: b.name || '', color: b.color || this.data.brandColors[1], intro: b.intro || '', logo: b.logo || '', logoW: Number(b.logoW) || 0, logoH: Number(b.logoH) || 0, origName: name } });
    // 老数据（v1.5.19 传的图）只存了 fileID、没存宽高 → 首页只能按 2:1 猜，方标两侧会留白。
    // 这里借 getImageInfo 补一次（它认 cloud:// fileID），补到就回填，管理员点一次「保存」即永久生效。
    if (b.logo && !(Number(b.logoW) > 0 && Number(b.logoH) > 0)) this.probeBrandLogoSize(b.logo, name);
  },
  probeBrandLogoSize(url, name) {
    wx.getImageInfo({
      src: url,
      success: (info) => {
        const ed = this.data.brandEdit;
        // 探测是异步的：期间可能已切到别的品牌或关掉弹层 —— 对不上就整块丢弃，绝不串数据
        if (!ed || ed.mode !== 'edit' || ed.origName !== name || ed.logo !== url) return;
        this.setData({ 'brandEdit.logoW': Math.round(Number(info.width) || 0), 'brandEdit.logoH': Math.round(Number(info.height) || 0) });
      },
      fail: () => { /* 取不到就继续用 2:1 兜底，不打扰管理员 */ }
    });
  },
  onBrandEditName(e) { this.setData({ 'brandEdit.name': e.detail.value }); },
  onBrandEditIntro(e) { this.setData({ 'brandEdit.intro': e.detail.value }); },
  onBrandEditColor(e) { this.setData({ 'brandEdit.color': e.currentTarget.dataset.color }); },

  /* ── 品牌 LOGO（v1.5.19）──
     只上传到云存储、配置里存 fileID（见 brandMeta 注释：配置文档是首页热点，不能塞图片）。
     上传成功仅代表拿到 fileID，**点「保存」才写进 brandMeta** —— 与名称/简介同一个提交口，
     避免出现「图传上去了但配置没存」的半成品状态。 */
  chooseBrandLogo() {
    if (this.data.brandLogoUploading) return;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      // 原图：LOGO 多为带透明底的 PNG，压缩会掉透明通道变成黑底
      sizeType: ['original'],
      sourceType: ['album', 'camera'],
      success: (res) => {
        const f = (res.tempFiles || [])[0];
        if (!f || !f.tempFilePath) return;
        // 云存储单文件上限足够，但 LOGO 用不到 2MB；超了直接挡，避免白传一次再报错
        if (f.size && f.size > 2 * 1024 * 1024) {
          wx.showToast({ title: '图片超过 2MB，请先压缩', icon: 'none' });
          return;
        }
        // 先取原图像素宽高（v1.5.20）：首页 LOGO 定高、按比例算宽，
        // 拿到比例才能既不拉伸、也不给方标两侧留大白边。取不到就记 0，前端按 2:1 兜底。
        wx.getImageInfo({
          src: f.tempFilePath,
          success: (info) => {
            this.setData({ 'brandEdit.logoW': Math.round(Number(info.width) || 0), 'brandEdit.logoH': Math.round(Number(info.height) || 0) });
          },
          fail: () => this.setData({ 'brandEdit.logoW': 0, 'brandEdit.logoH': 0 }),
          complete: () => this.uploadBrandLogo(f.tempFilePath)
        });
      }
    });
  },
  uploadBrandLogo(filePath) {
    const ext = (String(filePath).split('.').pop() || 'png').toLowerCase().replace(/[^a-z0-9]/g, '') || 'png';
    const cloudPath = 'brands/' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.' + ext;
    this.setData({ brandLogoUploading: true });
    wx.showLoading({ title: '上传 LOGO…' });
    wx.cloud.uploadFile({
      cloudPath: cloudPath,
      filePath: filePath,
      success: (r) => {
        wx.hideLoading();
        this.setData({ brandLogoUploading: false });
        if (!r || !r.fileID) {
          wx.showToast({ title: '上传失败，请重试', icon: 'none' });
          return;
        }
        this.setData({ 'brandEdit.logo': r.fileID });
        wx.showToast({ title: '已上传，记得保存', icon: 'none' });
      },
      fail: () => {
        wx.hideLoading();
        this.setData({ brandLogoUploading: false });
        wx.showToast({ title: '上传失败，请检查网络', icon: 'none' });
      }
    });
  },
  removeBrandLogo() {
    // 只清空表单里的引用；云存储旧文件不删 —— 用户可能只是换一张，
    // 删文件属于不可逆操作，留给专门的清理入口。
    this.setData({ 'brandEdit.logo': '', 'brandEdit.logoW': 0, 'brandEdit.logoH': 0 });
  },
  previewBrandLogo() {
    const url = (this.data.brandEdit && this.data.brandEdit.logo) || '';
    if (!url) return;
    // 🚨 previewImage 不认 cloud:// fileID，必须先换临时 https 地址；换失败就直接用原值兜底
    if (/^cloud:\/\//.test(url)) {
      wx.cloud.getTempFileURL({
        fileList: [url],
        success: (r) => {
          const f = (r && r.fileList && r.fileList[0]) || {};
          if (f.tempFileURL) wx.previewImage({ urls: [f.tempFileURL], current: f.tempFileURL });
          else wx.showToast({ title: '预览失败', icon: 'none' });
        },
        fail: () => wx.showToast({ title: '预览失败', icon: 'none' })
      });
      return;
    }
    wx.previewImage({ urls: [url], current: url });
  },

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
      // ⚠️ 必须以「云端整包」为基底再改：map 里少带 logo 字段 = 保存一次别的品牌，
      //    所有已上传的 LOGO 被静默清空。
      const items = (res && res.items ? res.items : []).map((m) => ({ name: m.name, color: m.color, intro: m.intro || '', logo: m.logo || '', logoW: Number(m.logoW) || 0, logoH: Number(m.logoH) || 0 }));
      if (ed.mode === 'add') {
        items.push({ name, color: ed.color, intro: (ed.intro || '').trim(), logo: ed.logo || '', logoW: Number(ed.logoW) || 0, logoH: Number(ed.logoH) || 0 });
      } else {
        const t = items.find((m) => m.name === ed.origName);
        if (t) { t.name = name; t.color = ed.color; t.intro = (ed.intro || '').trim(); t.logo = ed.logo || ''; t.logoW = Number(ed.logoW) || 0; t.logoH = Number(ed.logoH) || 0; }
      }
      // 新增 / 改名：把该品牌从「隐藏名单」里移除（重新加回）；其余隐藏项保持不变
      const curHidden = (this._brandHidden || []).slice();
      if (ed.mode === 'add') {
        const i = curHidden.indexOf(name); if (i >= 0) curHidden.splice(i, 1);
      } else if (ed.origName && ed.origName !== name) {
        const i = curHidden.indexOf(ed.origName); if (i >= 0) curHidden.splice(i, 1);
      }
      const save = await callFunction('brandMeta', { action: 'save', items, deleted: curHidden });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '保存失败');
      wx.hideLoading();
      const brandMetaMap = {};
      items.forEach((m) => { if (m.name) brandMetaMap[m.name] = { color: m.color, intro: m.intro, logo: m.logo || '', logoW: Number(m.logoW) || 0, logoH: Number(m.logoH) || 0 }; });
      this._brandMeta = brandMetaMap;
      // 隐藏名单以云端回包为准（云端会剔除「已重新加回配置」的名字）
      const newHidden = (save && Array.isArray(save.deleted)) ? save.deleted.filter(Boolean) : curHidden;
      this._brandHidden = newHidden;
      const brandNames = [];
      items.forEach((m) => { if (m.name && brandNames.indexOf(m.name) < 0 && newHidden.indexOf(m.name) < 0) brandNames.push(m.name); });
      // 商品里还有、但没进品牌配置的品牌也留在筛选列表（与 load() 同口径，代码里没有品牌名单）
      (this.data.products || []).forEach((p) => {
        const b = (p && p.brand) || '';
        if (b && brandNames.indexOf(b) < 0 && newHidden.indexOf(b) < 0) brandNames.push(b);
      });
      this.setData({
        brands: brandNames,
        catBrands: brandNames,
        brandList: items.map((m) => ({ name: m.name, mark: (m.name || '').slice(0, 1), color: m.color, intro: m.intro || '', logo: m.logo || '', logoW: Number(m.logoW) || 0, logoH: Number(m.logoH) || 0 })),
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
    // 文案按**真实行为**写：删除只移除品牌配置，商品一条不动；该品牌的商品仍在商品库里，
    // 所以还要把它写进隐藏名单，否则它会从商品数据里被重新带出来（看起来像「删不掉」）。
    const r = await confirm({ title: '删除品牌', content: '删除「' + name + '」后将不再出现在首页品牌横列与筛选里，该品牌下的商品不受影响（品牌标记与商品都保留）。确定删除？', confirmText: '删除', confirmColor: '#EF4444' });
    if (!r.ok) return;
    wx.showLoading({ title: '删除中…' });
    try {
      const res = await callFunction('brandMeta', { action: 'get' });
      const items = (res && res.items ? res.items : []).filter((m) => m.name !== name).map((m) => ({ name: m.name, color: m.color, intro: m.intro || '', logo: m.logo || '', logoW: Number(m.logoW) || 0, logoH: Number(m.logoH) || 0 }));
      // 从品牌配置里移除 + 写进隐藏名单：只删配置的话，商品数据会把品牌名重新带出来
      const curHidden = (this._brandHidden || []).slice();
      if (curHidden.indexOf(name) < 0) curHidden.push(name);
      const save = await callFunction('brandMeta', { action: 'save', items, deleted: curHidden });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '删除失败');
      wx.hideLoading();
      const brandMetaMap = {};
      items.forEach((m) => { if (m.name) brandMetaMap[m.name] = { color: m.color, intro: m.intro, logo: m.logo || '', logoW: Number(m.logoW) || 0, logoH: Number(m.logoH) || 0 }; });
      this._brandMeta = brandMetaMap;
      const newHidden = (save && Array.isArray(save.deleted)) ? save.deleted.filter(Boolean) : curHidden;
      this._brandHidden = newHidden;
      const brandNames = [];
      items.forEach((m) => { if (m.name && brandNames.indexOf(m.name) < 0 && newHidden.indexOf(m.name) < 0) brandNames.push(m.name); });
      // 商品里还有的品牌也补回来（刚被删的这个已被 newHidden 挡住）—— 名单里不能凭空少人
      (this.data.products || []).forEach((p) => {
        const b = (p && p.brand) || '';
        if (b && brandNames.indexOf(b) < 0 && newHidden.indexOf(b) < 0) brandNames.push(b);
      });
      this.setData({
        brands: brandNames,
        catBrands: brandNames,
        brandList: items.map((m) => ({ name: m.name, mark: (m.name || '').slice(0, 1), color: m.color, intro: m.intro || '', logo: m.logo || '', logoW: Number(m.logoW) || 0, logoH: Number(m.logoH) || 0 }))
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
      showCatManage: true, catEdit: null, catSelectMode: false, catSortMode: false,
      catSelectedMap: {}, catSelectedCount: 0, catSelectAll: false,
      catBrandFilter: 'all', catViewList: (this.data.catList || []).slice()
    });
  },
  closeCatManage() {
    this._drag = null;
    this.setData({
      showCatManage: false, catEdit: null, catSelectMode: false, catSortMode: false,
      catSelectedMap: {}, catSelectedCount: 0, catSelectAll: false, catDragId: '', catDragDy: 0,
      catBrandFilter: 'all'
    });
  },

  /* ----- 类别管理弹层：品牌筛选（v1.5.44）-----
     所有品牌类别混在一个列表里，排序/编辑要先在一长串里找同品牌的，很费劲。
     加一层「弹层内」品牌筛选：catList 仍是全量真源（排序落库口径不变），
     弹层渲染与勾选只看 catViewList（筛选子集）。 */
  // 取筛选视图。list 参数用于「catList 刚重算、还没 setData」的时机同步取子集，避免读到旧值
  catViewListOf(filter, list) {
    const src = list || this.data.catList || [];
    if (!filter || filter === 'all') return src.slice();
    return src.filter((c) => catBrandOf(c) === filter);
  },
  onCatFilterBrand(e) {
    const b = (e && e.currentTarget && e.currentTarget.dataset.b) || 'all';
    const nb = (b === this.data.catBrandFilter) ? 'all' : b;   // 再点一次当前品牌 = 回到全部
    this.setData({ catBrandFilter: nb, catViewList: this.catViewListOf(nb) });
  },
  // 筛选态排序的关键：子集内部已经重排好，按它们原来在全量列表里占据的位置塞回去，
  // 其他品牌的相对顺序、全局 ord 绝对序号都不受影响（saveCatOrder 依旧整包写 1..N）。
  reorderCatVisible(subset, extra) {
    const full = (this.data.catList || []).slice();
    const inSubset = {};
    subset.forEach((c) => { if (c && c.id) inSubset[c.id] = 1; });
    let k = 0;
    const next = full.map((c) => (c && inSubset[c.id]) ? subset[k++] : c);
    const d = { catList: next, catViewList: subset.slice() };
    if (extra) Object.assign(d, extra);
    this.setData(d);
  },

  // v1.1.5 起类别不再有图标输入项（设计多余，已移除）：图标统一固定 '📦'。
  openCatAdd() {
    // 默认品牌优先级：弹层品牌筛选 > 主列表品牌筛选 > 品牌字典第一个
    const f = this.data.catBrandFilter;
    const defBrand = f !== 'all' ? f
      : (this.data.brandFilter !== 'all' ? this.data.brandFilter : (this.data.catBrands[0] || ''));
    this.setData({ catEdit: { mode: 'add', id: '', name: '', brand: defBrand, brandIndex: Math.max(0, this.data.catBrands.indexOf(defBrand)) } });
  },

  /* ===== 类别拖动排序（v1.3.53）=====
     交互：类别管理弹层里点「排序」进入排序模式 → 长按手柄提起 → 上下拖 → 松手落位。
     为什么自己实现而不是用 movable-view：movable-view 需要把整个列表改成绝对定位层，
     一旦列表里还有编辑/删除按钮和多选态，层级与点击都会打架；而长按+位移这套只需
     「计算目标 index + 重排数组」，行为可控，也能在真机上验证。
     行高用 selector 量一次（类��行高固定，量一次就够），换算成「移动几行」。
     保存走 categoryMeta.save 整包覆盖，写完回读校验 ord，失败直接告诉管理员。 */
  toggleCatSortMode() {
    const on = !this.data.catSortMode;
    this._drag = null;
    this.setData({ catSortMode: on, catDragId: '', catDragDy: 0 });
    if (on) {
      this.measureCatRow();
      wx.showToast({ title: '长按手柄可拖动排序', icon: 'none' });
    }
  },
  // 量一次类别行高（px），拖动换算目标位置要用；量不到就退回 56px 经验值
  measureCatRow() {
    const self = this;
    wx.createSelectorQuery().in(this).select('.cat-row').boundingClientRect(function (rect) {
      const h = rect && rect.height;
      self._catRowH = (h && h > 20) ? h : 56;
    }).exec();
  },
  onCatDragStart(e) {
    if (!this.data.catSortMode || this.data.catSavingOrder) return;
    const id = e.currentTarget.dataset.id;
    if (!id) return;
    const touch = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || {};
    this._drag = { id: id, startY: touch.clientY || 0, dy: 0, moved: false };
    this.setData({ catDragId: id, catDragDy: 0 });
  },
  onCatDragMove(e) {
    const d = this._drag;
    if (!d) return;
    const touch = (e.touches && e.touches[0]) || {};
    const y = touch.clientY;
    if (y == null) return;
    d.dy = y - d.startY;
    if (Math.abs(d.dy) > 2) d.moved = true;
    // 位移过半行高时立刻换位：连续多次 setData 排序，避免「松手才跳」的滞后感
    const rowH = this._catRowH || 56;
    // 🚨 在「筛选视图」内计算换位：品牌筛选开着时，拖动只在同品牌之间换位，
    //    绝不能和被隐藏的其他品牌类别交换位置（v1.5.44）
    const list = this.catViewListOf(this.data.catBrandFilter);
    const from = list.findIndex((c) => c.id === d.id);
    if (from < 0) return;
    const step = Math.round(d.dy / rowH);
    const to = Math.max(0, Math.min(list.length - 1, from + step));
    if (to !== from) {
      const [it] = list.splice(from, 1);
      list.splice(to, 0, it);
      // 换位后重设基准：否则会一次拖动跨越过多行（累积位移没清零）
      d.startY = y;
      d.dy = 0;
      this.reorderCatVisible(list, { catDragDy: 0 });
      return;
    }
    this.setData({ catDragDy: d.dy });
  },
  onCatDragEnd() {
    const d = this._drag;
    this._drag = null;
    this.setData({ catDragId: '', catDragDy: 0 });
    if (!d || !d.moved) return;   // 没真正移动：不触发保存（避免无意义的云端写）
    this.saveCatOrder();
  },
  // 上移 / 下移：给不方便长按拖动的人一条确定性路径（也是守门：拖不动还能点得到）
  moveCat(e) {
    if (this.data.catSavingOrder) return;
    const id = e.currentTarget.dataset.id;
    const dir = Number(e.currentTarget.dataset.dir) || 0;  // -1 上移 / +1 下移
    // 🚨 筛选态下同样只在可见子集内换位（与拖动同口径，v1.5.44）
    const list = this.catViewListOf(this.data.catBrandFilter);
    const from = list.findIndex((c) => c.id === id);
    if (from < 0) return;
    const to = Math.max(0, Math.min(list.length - 1, from + dir));
    if (to === from) return;
    const [it] = list.splice(from, 1);
    list.splice(to, 0, it);
    this.reorderCatVisible(list);
    this.saveCatOrder();
  },
  // 把当前 catList 顺序写回云端：ord 写成 1..N 绝对序号。
  // 保存后立即回读校验 ord 是否真的落库（旧版云函数会静默丢弃 ord），
  // 不一致就如实告诉管理员「云端还是旧版、顺序只在本机生效」，绝不假装成功。
  async saveCatOrder() {
    if (this.data.catSavingOrder) return;
    const order = (this.data.catList || []).filter((c) => c && c.id && c.id !== UNCAT_ID);
    this.setData({ catSavingOrder: true });
    try {
      const save = await callFunction('categoryMeta', {
        action: 'save',
        items: order.map(function (c, i) { return catToSave(Object.assign({}, c, { ord: i + 1 })); }),
        deleted: (this._catDeleted || []).slice()
      });
      if (!save || save.success === false) throw new Error((save && save.errMsg) || '保存顺序失败');
      const chk = await callFunction('categoryMeta', { action: 'get' });
      const cloudOrd = {};
      ((chk && chk.items) || []).forEach(function (m) { if (m && m.id) cloudOrd[m.id] = Number(m.ord) || 0; });
      const wrong = order.filter(function (c, i) { return cloudOrd[c.id] !== i + 1; });
      this.setData({ catCloudVer: (chk && chk.ver) || '' });
      if (wrong.length) {
        wx.showModal({
          title: '顺序未保存到云端',
          content: '本地顺序已生效，但有 ' + wrong.length + ' 个类别的顺序没有存上（云端类别服务是旧版 ' + ((chk && chk.ver) || '无版本号') + '，不认识排序字段）。\n请通知技术重新部署 categoryMeta 云函数；在此之前顺序只在当前设备有效。',
          showCancel: false
        });
      } else {
        wx.showToast({ title: '顺序已保存', icon: 'success', duration: 1500 });
      }
      // 同步会话缓存，避免下次打开弹层读到旧顺序
      this._cloudCats = ((chk && chk.items) || []);
      const categories = mergeCats(this._cloudCats, this.data.products, this._catDeleted || []);
      const fullCats = sortCatsByOrd(categories.filter((c) => c.id !== UNCAT_ID));
      this.setData({ categories: categories, catList: fullCats, catViewList: this.catViewListOf(this.data.catBrandFilter, fullCats) });
      this.rebuildCats();
      this.applyFilter();
    } catch (e) {
      wx.showModal({ title: '保存顺序失败', content: humanError(e, '保存顺序失败'), showCancel: false });
    } finally {
      this.setData({ catSavingOrder: false });
    }
  },

  /* ----- 类别多选批量删除（与商品列表同款交互）----- */
  toggleCatSelectMode() {
    const on = !this.data.catSelectMode;
    this.setData({ catSelectMode: on, catSelectedMap: {}, catSelectedCount: 0, catSelectAll: false, catSortMode: false });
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
    // 全选态按「可见子集」判断：品牌筛选开着时，勾完当前品牌的全部就算全选（v1.5.44）
    const total = this.catViewListOf(this.data.catBrandFilter).length;
    this.setData({ catSelectedMap: map, catSelectedCount: count, catSelectAll: total > 0 && count === total });
  },
  toggleCatSelectAll() {
    const on = !this.data.catSelectAll;
    const map = {};
    // 只全选当前筛选视图里的类别：筛选态下「全选本品牌」，绝不把隐藏品牌的一起勾上
    if (on) this.catViewListOf(this.data.catBrandFilter).forEach((c) => { if (c && c.id) map[c.id] = true; });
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
        .map(catToSave);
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
        catViewList: this.catViewListOf(this.data.catBrandFilter, categories.filter((c) => c.id !== UNCAT_ID)),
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
      const items = (res && res.items ? res.items : []).map(catToSave);
      let id = ed.id;
      if (ed.mode === 'add') {
        id = 'cat_' + brandSlug(ed.brand) + '_' + Date.now();
        // 新类别排在最后：取当前最大 ord +1，避免管理员排好的顺序被新类别顶到前面
        const maxOrd = items.reduce(function (m, x) { return Math.max(m, Number(x.ord) || 0); }, 0);
        items.push({ id: id, name: name, icon: '📦', brand: ed.brand, ord: maxOrd + 1 });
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
        catViewList: this.catViewListOf(this.data.catBrandFilter, categories.filter((x) => x.id !== UNCAT_ID)),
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
      const items = (res && res.items ? res.items : []).filter((m) => m.id !== id).map(catToSave);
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
        catList: categories.filter((x) => x.id !== UNCAT_ID),
        catViewList: this.catViewListOf(this.data.catBrandFilter, categories.filter((x) => x.id !== UNCAT_ID))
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
      wx.showModal({ title: '检查失败', content: humanError(e, '检查失败') + '\n\n技术细节：' + (techLine(e) || '无'), showCancel: false });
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
      wx.showModal({ title: '清除失败', content: humanError(e, '清除失败') + '\n\n技术细节：' + (techLine(e) || '无'), showCancel: false });
    }
  },

  // 阻止弹层内容区点击穿透到遮罩（关闭）
  stopTap() {}
});
