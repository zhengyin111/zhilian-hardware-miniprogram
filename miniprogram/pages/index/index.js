const { themed } = require('../../utils/theme');
// pages/index/index.js
const { getAllProducts, loadProductsInc, getLastLoadMode, peekProducts, peekProductsLoose, filterVisible, commitProducts, subscribeProducts, invalidateProducts, fetchByCategory, getDataSource, getLastErrorText, getProductsHealth, getTierVersion } = require('../../services/product');
const { copySimple } = require('../../utils/clipboard');
const { writeCatNameMap } = require('../../utils/constants');
// 身份切换入口只在「我的」页（首页那条身份条已在 v1.0.106 移除）
const { isB2BAuthorized, waitReady, isAdmin, isPlatformManager, getViewAs, isDealerAuthorized, isRegistered } = require('../../utils/auth');
const { callFunction } = require('../../utils/cloud');
const { buildSearchText, fuzzyMatch, sortByMatchPriority, filterHit, searchSorted, fastFilter, topSorted, topFromMemo, pageSorted, diffPages } = require('../../utils/search');
const { erpApiStockAll, erpEnsureStock, driveJob } = require('../../services/erp');
// 库存的归一化 / 分级 / 合并统一走 services/stock（与商品管理页同一口径，改一处两边同时生效）。
// 这三个函数原先写在本文件里，抽出去是为了避免「首页一种算法、商品管理页另一种」的口径漂移。
const { flattenStockMap, stockTimeText, stockAgeText, normModel } = require('../../services/stock');
const { shareCard, timelineCard } = require('../../utils/share');
// 原始报错绝不直接上界面：状态条只显示一句话（humanError），技术细节收进「详情」日志。
const { humanError } = require('../../utils/errtext');
// 排序数据层：置顶顺序（productPin）+ 热度（productRank）
const rank = require('../../services/rank');
// 统一交互反馈（v1.5.14）：toast / loading / 振动收敛到一处，全站风格一致
const fb = require('../../utils/feedback');
// 首页运营弹窗的决策层（频控 / 排队 / 时机）：v1.5.24 只做「站内页跳转」一种形态
const popupUtil = require('../../utils/popup');
// 配置型元数据（brandMeta / categoryMeta / popupMeta）本地缓存：1 天有效，管理端保存时主动清（v1.8.155）
const metaCache = require('../../utils/meta-cache');
// 三栏左右切换的水滴过渡（custom-tab-bar 记方向，目标页 onShow 消费）
const tabTransition = require('../../utils/tab-transition');
// v1.5.136：单页面三栏宿主 —— 产品/购物车/我的 都在本页内切换，dock 不再 switchTab
const tabHost = require('../../utils/tab-host');


// 品牌面板「完全展开」的揭示高度（rpx）。面板本体含 head + 网格(≤480rpx) + 按钮条 + 收起箭头，
// 真实高度约 690rpx；这里给足上限即可（max-height 超过内容高度后由内容决定实际高度），
// 让 0→此值的过渡几乎全程都在做有效位移，收起反向同理。
const BRAND_REVEAL_MAX = 860;
// 手指位移 px → rpx（跟手揭示高度用 rpx，保证不同屏宽展开速率一致）
function brandPxToRpx(px) {
  let w = 375;
  try { w = (wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()).windowWidth || 375; } catch (e) { /* 兜底 375 */ }
  return px * 750 / w;
}

// ── 库存时间自动对齐（v1.5.7 增强）─────────────────────────────
// 云端 erpApi 有定时触发器：每天 8~19 点**每个整点**自动同步库存（config.json → stockAutoSync），
// 每次跑完会把快照的 updatedAt 推到整点时刻。
// 原来首页只在「onShow / 手动点刷新」时读一次快照 —— 用户开着页面不动，
// 15:00 云端明明刷过了，页面还停在 14:2x。于是状态条上那个时间**只对手动刷新有反应**。
// v1.5.7 加了自动对齐，但初版把它锁死在「整点后第 2~9 分钟」的窄窗口里，窗口一错过就整小时追不上。
// 现在改成**按时间差轮询**（见 tickStockAutoAlign）：回到首页立即补一次 + 之后每 5 分钟补一次 +
// 本整点刷新没捕获就立刻补 —— 后台整点刷新一定会在 5 分钟内反映到状态条，相对时间每个 tick 本地重算。
// 🚨 v1.5.76：60s → 120s。2026-12-14 线上日志实测：首页 tick **逐分钟**打一次 stockAll
//    （快照落后本整点时这个节奏会一直持续），前台开一小时就是 60 次读。
//    翻倍到 2 分钟后同场景读请求直接减半；代价只是状态条「x 分钟前」每 2 分钟才重算一次。
//    这是唯一能在「用户开着页面不动」时继续烧额度的路径，不能再回到 60s。
// 🚨 v1.8.155：2 分钟 → 10 分钟。云端库存每小时整点才同步一次，2 分钟轮询远快于数据变化
//    （7 天 stockAll 约 804 次，是 erpApi 的最大头）。10 分钟 + 下方兜底 30 分钟，
//    整点后最迟 10 分钟内仍能捕获新快照；页面隐藏 / 切走由 stopStockAutoAlign 停表，不后台空转。
const STOCK_TICK_MS = 10 * 60 * 1000;
// 兜底重读间隔：快照已捕获到本整点后，每 30 分钟再轻读一次（防云端延迟触发 / 漏捕获）
const STOCK_RECHECK_MS = 30 * 60 * 1000;
const STOCK_SYNC_HOUR_FROM = 8;   // 与云端触发器 8~19 点保持一致（其余时段读也是旧值，不浪费请求）
const STOCK_SYNC_HOUR_TO = 19;
// 快照超过这个时长没动（白天）→ 前端自驱补刷一次（v1.5.17）。
// 为什么要有这一层：云端 erpApi 的 stockAutoSync 定时触发器一旦没注册/被禁用，
// 「后台每小时自动刷新」就是空话，状态条永远停在最后一次**手动**刷新时间 ——
// 用户看到的就是「只有我点刷新它才变」。前端兜一层，开着页面的管理员自己也能把它推上去。
const STOCK_STALE_DRIVE_MS = 75 * 60 * 1000;
// v1.5.22：一旦**确认**定时器没在跑（云端反馈里没有任何执行痕迹），就不必再等 75 分钟 ——
// 40 分钟没动静就补，否则「停下来看一会儿」的这段时间里，界面还是停在旧时间上。
const STOCK_STALE_DRIVE_MS_CRON_DEAD = 40 * 60 * 1000;
const STOCK_DRIVE_COOLDOWN_MS = 30 * 60 * 1000;   // 两次自驱至少隔 30 分钟（服务端还有 TTL 兜底）
// 定时任务「该跑却没跑」的判定线：云端每小时一次，正常最多 60 分钟 + 少量延迟。
const STOCK_CRON_STALE_MS = 75 * 60 * 1000;

// v1.8.14：类别品牌归属统一以云端 categoryMeta 下发的 brand 为准（云端 get/save 已对每条补齐），
//   不再按 id 前缀（cat_ruijie_/cat_shengwei_）写死品牌映射。
function catBrandById(id) { return ''; }

// 类别归一化：确保每条类别都带 brand 字段（云端 categoryMeta 已对每条补齐）。
function normCats(list) {
  return (list || []).map(function (c) {
    return Object.assign({}, c, { brand: (c && c.brand) || catBrandById(c.id) });
  });
}

// 类别顺序：管理员在「商品管理 → 类别管理 → 排序」里拖的顺序（v1.3.53）。
// 🚨 未配置 ord 的老类别保持原有相对顺序**跟在已排序的后面**：
//    若用「ord 都相等就让比较器返回 0」交给 Array.sort 决定，iOS / Android 的
//    排序实现不同会导致两端首页类别顺序不一样 —— 这种 bug 只有真机才复现。
//    这里显式按原 index 排，不用引擎的稳定性假设。
function sortCatsByOrd(list) {
  const src = list || [];
  const idx = {};
  src.forEach(function (c, i) { idx[c && c.id] = i; });
  const has = (c) => (Number(c && c.ord) || 0) > 0;
  return src.filter(has).sort((a, b) => (Number(a.ord) || 0) - (Number(b.ord) || 0))
    .concat(src.filter((c) => !has(c)).sort((a, b) => (idx[a.id] || 0) - (idx[b.id] || 0)));
}

// 「未分类」判定用的常量集合已随 v1.1.6 内置类别清空而移除（见 utils/constants.js）。
// 商品 categoryId 是否有效一律以「当前有效类别表」为准（loadCategories 合并结果 / effCatIds），
// 早期失败导入把「类别名」当 id 存的数据（如 "交换机"）不在有效表里 → 归入「未分类」桶，
// 不生成垃圾侧栏类别，也绝不因此把商品藏起来。
const UNCAT_ID = '__uncat__';

// 分类 / 搜索统一在本地对「已缓存的全量商品」过滤：点分类零等待，不再每次请求云函数
// 关键字搜索走模糊匹配：型号 / 品牌 / 类别 / 参数 / 单位 任意片段都能命中
// （如「路由器」「家用路由器」「千兆路由」均可搜到对应商品）
function filterList(all, categoryId, keyword, effCatIds) {
  const kw = (keyword || '').trim();
  if (kw) {
    return all.filter(function (p) {
      return fuzzyMatch(buildSearchText(p), kw);
    });
  }
  if (!categoryId) return all;
  // 「未分类」= 商品的 categoryId 不在**当前有效类别表**里（脏 categoryId，或该类别已被删除）。
  // 🚨 计数与筛选必须同用有效类别表：v1.1.6 前计数端用写死的常量集合、筛选端用有效表，
  //    管理员新建的自定义类别不在常量里 → 商品全被算进未分类（显示 493），
  //    点进去按有效表筛选又是空 → 「显示有、点进去没有」（用户实测的 bug）。
  //    effCatIds 未传时无法判定：保守按「不是未分类」处理，绝不把全部商品都算成未分类。
  if (categoryId === UNCAT_ID) {
    const eff = effCatIds || null;
    return all.filter(function (p) {
      const id = p && p.categoryId;
      if (!id) return true;
      return eff ? !eff[id] : false;
    });
  }
  return all.filter(function (p) { return p.categoryId === categoryId; });
}

// 是否属于当前选中的类别（含「未分类」桶）。判定口径必须与 filterList 完全一致：
// 不传 effCatIds 时保守判「不是」，绝不把全部商品都算成未分类。
function inCat(p, categoryId, effCatIds) {
  if (!categoryId) return false;
  if (categoryId === UNCAT_ID) {
    const id = p && p.categoryId;
    if (!id) return true;
    const eff = effCatIds || null;
    return eff ? !eff[id] : false;
  }
  return !!p && p.categoryId === categoryId;
}

// 搜索时「已选定类别」→ 该类别下的命中项优先展示（v1.5.0）。
//
// 🚨 优先 ≠ 过滤：类别在这里是**排序偏好**，不是硬范围。搜「SFP」时如果只留下「交换机」
//    类别里的那几款，用户会以为库里就这么多；实际常见的是类别选错、或商品挂错类目。
//    所以两类都保留：命中类别的排前面，其余类别接在后面，并在分界处给一条「其他类别 · N 款」，
//    让「顺序变了」这件事有解释，而不是莫名其妙地重排。
// 🚨 分组必须**稳定**：组内保持原有顺序（管理员置顶 / 热度 / 库存口径都已排过），绝不重排；
//    这里用「两轮遍历」而不是 sort，避免 JS 引擎稳定性差异导致 iOS / Android 顺序不同。
// 返回 { list, split, hit, rest }：split = 命中类别的条数（分组起点），
// hit / rest = 两组各多少条 —— 🚨 必须分开返回：只靠 split 判不出「该类 0 命中」和
// 「全部命中都在该类内」（两种情况的 split 都是 0 或满载），会给出相反的提示文案。
function priorByCat(list, categoryId, effCatIds) {
  const hit = [];
  const rest = [];
  (list || []).forEach(function (p) {
    (inCat(p, categoryId, effCatIds) ? hit : rest).push(p);
  });
  return { list: hit.concat(rest), split: hit.length, hit: hit.length, rest: rest.length };
}

// ══════ 排序（v1.3.55：口径由管理员统一设定，用户端无入口）══════
// 四种口径，全部在本地排：列表已经是全量内存数据，排序不该再发网络请求。
//  · default 管理员置顶优先，其余保持云端顺序（兜底，最稳）
//  · search  常搜：搜到次数多的在前
//  · used    常用：加过购物车多的在前
//  · stock   库存：数量多的在前
//
// 🚨 口径**不是本地偏好**：v1.3.55 起存云端全局值（productRank setSort），
//    用户端不提供切换入口。所以这里只保留排序算法与文案，不再有 SORT_TABS 供页面渲染。
// 🚨 排序只允许改变「展示先后」，绝不能把商品**滤掉**：热度为 0 的商品照样在列表里，
//    只是排到后面。曾经有实现把「没热度的」过滤掉，结果新人打开首页是空的。
// 🚨 排序必须是**稳定**的：热度相同的商品要保持原有相对顺序，
//    否则货架就会乱跳。这里用「原 index」做第二排序键，不依赖引擎的稳定性假设。
const SORT_LABELS = {
  default: '推荐排序（置顶优先）',
  search: '常搜优先',
  used: '常用优先',
  stock: '库存从多到少'
};

function sortList(list, sortBy, ctx) {
  const src = list || [];
  if (!sortBy || sortBy === 'default') return src;
  const idx = {};
  src.forEach(function (p, i) { idx[p.id] = i; });
  const base = function (a, b) { return (idx[a.id] || 0) - (idx[b.id] || 0); };

  if (sortBy === 'search' || sortBy === 'used') {
    const map = (ctx && ctx.rank) || {};
    const field = sortBy;
    // 热度值必须是有限数字：Number(undefined)=NaN，NaN 参与比较会恒为 false，
    // 排序结果变得不可预期（曾经踩过：因此这里显式兜成 0）。
    const val = function (p) {
      const r = map[p.id];
      const n = r ? Number(r[field]) : 0;
      return isFinite(n) ? n : 0;
    };
    return src.slice().sort(function (a, b) { return val(b) - val(a) || base(a, b); });
  }

  if (sortBy === 'stock') {
    const stockMap = (ctx && ctx.stockMap) || {};
    const num = function (p) {
      const key = normModel(p.model);
      const hit = stockMap[key];
      if (hit == null) return -1;                 // 没取到库存排最后，而不是当 0 混在缺货里
      const n = Number(hit);
      return isFinite(n) ? n : -1;
    };
    return src.slice().sort(function (a, b) { return num(b) - num(a) || base(a, b); });
  }
  return src;
}

// 置顶排序：pinOrder 越小越靠前；未置顶的保持在原位置之后。
function applyPin(list, pinMap) {
  if (!pinMap || !Object.keys(pinMap).length) return list;
  const src = list || [];
  const idx = {};
  src.forEach(function (p, i) { idx[p.id] = i; });
  const rankOf = function (p) {
    const o = pinMap[p.id];
    const n = o == null ? NaN : Number(o);
    return (isFinite(n) && n > 0) ? n : Infinity;
  };
  return src.slice().sort(function (a, b) { return rankOf(a) - rankOf(b) || ((idx[a.id] || 0) - (idx[b.id] || 0)); });
}

Page(themed({
  data: {
    // 🚨 首帧必须为空：预填任何常量类别都会让「已删除的类别」在云端数据回来前先闪一帧
    //    （用户感知 = 删不掉/没清干净）。类别在 loadCategories 合并（含 deleted 过滤）后才上屏。
    categories: [],
    activeCat: '',
    adminFor: null,          // 代客开单进行中：{company, name, title, ...}（来自 storage）
    // ── 品牌横列 ──
    brands: [],          // [{name, mark, color, intro, count}]，从已载入商品统计
    // ── 品牌筛选（多选）──
    // 选中的品牌名数组；空数组 = 全部品牌。多选用于「只看锐捷+胜为的交换机」这类跨品牌对比。
    brandFilters: [],
    brandSelCount: 0,    // 已选数量（WXML 不能对数组取 length，必须 JS 预计算）
    brandAllIntro: '',   // 兼容旧字段（v1.5.86 起横列改下拉，已不再渲染）
    brandDropOpen: false,   // 品牌下拉面板是否展开（整个品牌框下拉，无右侧单独按钮）
    brandDropClosing: false, // 收起过渡播放中：面板向上缩回播完才卸载节点（v1.5.96）
    brandDragging: false,   // 跟手拖拽中：揭示高度实时跟手指，CSS 过渡临时关闭（v1.5.97）
    brandReveal: 0,         // v1.5.116 面板揭示高度（rpx）：顶部固定，卡片底部随下拉长出；0=收起，BRAND_REVEAL_MAX=全开
    brandDragO: 0,          // 面板当前不透明度：拖动时随揭示高度渐显/渐隐
    tabEnter: '',        // 三栏切换进场动画类：tab-enter-left / tab-enter-right（当前暂关，链路保留）
    products: [],
    pageSize: 60,         // 首屏只渲前 60 款，滚动到底再追加（长列表性能，避免一次性渲上千卡片）
    authorized: false,
    loading: false,          // 仅「一条数据都还没有」的首次冷启动显示加载指示
    // 无本地缓存时的首屏骨架（v1.5.41）：以前只有一个居中转圈，用户盯着白屏不知道在等什么。
    // 有缓存时**永远不出现**（直接铺货），只在「新装 / 清缓存 / 刚换账号」这种真空启动时出现。
    skeleton: false,
    keyword: '',
    searchPreview: false,     // v1.6.87：打字中预览态（尚未全量精确排序）
    searchTotal: 0,           // v1.6.87：当前搜索命中总数（不再上屏，仅内部使用）
    listTop: 0,
    qtyNonce: 0,             // 每次回到本页变化一次，用来让商品卡重算购物车数量
    // 高度自检（见 fitHeights）：首选由 CSS 链路定高（index.wxss 里 page{height:100%} → .container → .home），
    // 正常环境下 rootH 保持 0、不写内联。仅当真机上 page 高度没解析出确定值时，才用可视窗实测值兜底写 rootH(px)。
    // 注意：绝不再把高度写死在 scroll-view 上——测量失败时会写成 height:0px，把兜底也钉死、整列不可见。
    rootH: 0,
    allCount: 0,             // 已载入的商品总数（空状态诊断用）
    mismatch: false,         // 已载入商品、但都不属于当前类别体系 → 空状态给出可执行排查提示
    // ── 空状态自诊断 ──
    // 首页空白时，把「代码版本 / 数据来源 / 载入条数」直接显示在页面上，
    // 一眼就能分辨是「新代码没编译上」还是「库里没有数据」，不用再靠猜。
    build: 'v34',
    catDiag: '',          // 底部诊断行：目录 N 类 · 覆盖品牌，便于一眼看出云端类别到底有哪些
    isAdmin: false,
    // v1.8.63：库存「详细数量」只给超管 + 平台管理员（其他人只看有货/无货）
    canSeeStockNum: false,
    // 库存（仅管理员可见）：stockMap = 归一化型号 → 库存数量，合并进 products 后交给商品卡展示
    stockMap: {},
    stockOnly: false,      // 「只看有货」筛选开关（v1.5.48）：所有人可见，数据源按权限切换
    stockFilterReady: false, // 是否有可用的库存数据源（管理员快照就绪 / 授权客户已拿到 stockStatus）
    stockMapped: {},       // 归一化型号 → true：erpGoods 里有映射（能拉库存）。用于「未映射(红)」判定（需求4）
    stockReady: false,     // 是否已拿到映射信息：没拿到前不要乱标红，先灰「···」
    stockLoading: false,   // 库存正在取（卡片显示「···」，与「缺货」区分开）
    stockOk: false,        // 是否取到过库存（取不到时不能假装库存充足）
    stockAt: 0,            // 快照更新时间戳（0 = 从没更新过）
    stockAtText: '',// 快照时间文案（WXML 不能调方法，必须 JS 算好）
    stockAgeText: '',// 「12 分钟前」：一眼判断数据新不新（每分钟本地重算，不发请求）
    stockAgeStale: false, // 白天超 90 分钟没更新 → 标黄（夜里云端本来不跑，不标）
    // ── 后台定时任务的执行痕迹（v1.5.22）──
    // 之前界面只能显示「快照时间」，而快照时间分不清「定时器刷的」和「人点刷新刷的」，
    // 定时器坏掉时两者一模一样 → 只能靠猜。现在云端每次定时触发都留痕，这里如实展示。
    stockCronAt: 0,        // 定时任务最后一次执行的时间戳（0 = 从没跑过）
    stockCronBad: false,   // 白天 75 分钟内没有任何执行痕迹 = 定时器没在跑
    stockCronNote: '',     // 状态条副行文案（「后台自动同步 10:00」/「没在跑，本机代刷」）
    stockEnsure: null,     // 按需自愈的痕迹 {at,ok,phase,updatedAt,note}：定时器坏了时由它接手
    stockNote: '',         // 取库存失败的原因 / 提示，管理员能一眼看到为什么没有库存
    stockDetail: '',       // 同步失败时的完整过程日志（点状态条「详情」查看，平时不显示）
    stockRefreshing: false,// 后台静默刷新进行中（不用遮罩，只在状态条上显示进度）
    stockProgress: '',     // 当前进度文案，如「已取 120 款…」
    dataSrc: '',             // cloud=云端真实数据 / mock=本地示例兜底 / error=云函数调用失败
    loadErr: '',             // 读取失败的真实原因（人话 + errCode），只在失败时非空
    // ── 排序（v1.3.55：管理员统一设定，用户端无入口）──
    // sortBy: 'default' 置顶优先 | 'search' 常搜 | 'used' 常用 | 'stock' 库存
    // 🚨 来自云端全局值（config.homeSort），**不再读本地 storage** ——
    //    本地记忆会让每个人看到不同的货架顺序，管理员改的口径对老用户不生效。
    sortBy: 'default',
    scopeText: '',           // 「在锐捷内搜索「xxx」」提示文案（空 = 不需要提示）
    // 「优先「交换机」· 12 款置前，其他类别 8 款排后」：搜索 + 选定类别时的口径说明（v1.5.0）
    catScopeText: '',
    // ── 商品数据完整性（v1.5.5）──
    // 续拉时若有一页彻底失败，页面就只有一部分商品。**绝不能静默**：
    // 用户会以为「库里就这么点货」，我们也会因为看不到异常而反复误判。
    dataIncomplete: false,
    dataCount: 0,
    dataTotal: 0,
    retrying: false,
    // ── 首页运营弹窗（v1.5.24）──
    // 只做「站内页跳转」一种：图片 + 标题 + 说明 + 一个按钮，点了用 navigateTo/switchTab 进站内页。
    // 开关、图、文案、跳转目标、人群、有效期全在管理端配（云函数 popupMeta），这里只负责画。
    popupShow: false,
    popup: null,       // { id, image, imageH, title, desc, btnText, subText, target, tab }
    // ── 单页面三栏（v1.5.136）──
    activeTab: 'index',   // 当前内部栏位：index(产品) | cart(购物车) | mine(我的)
    mountedAi: false,     // v1.6.2：AI 配单视图（dock 新增栏位，购物车与产品之间）
    mountedCart: false,   // 购物车视图一旦访问过就保留实例（hidden 切换，保留滚动/输入状态）
    mountedMine: false
  },

  // 分享/扫码带 ?tab=cart|mine 直达对应内部栏位（在 onShow 消费）
  onLoad(options) {
    const key = options && options.tab ? tabHost.keyOf(options.tab) : '';
    if (key) tabHost.setPending(key);
  },

  onReady() {
    // 渲染完成后做一次高度自检。真机上 page 元素默认高度是 auto，
    // 会让 .container{height:100%} 没有确定参照、.home 塌陷、两个 scroll-view 不可见
    // （这就是「开发者工具正常、体验版类别和商品全不见」的原因）。WXSS 已显式声明 page 高度，
    // 这里再自检一次，异常则用可视窗高度兜底，保证任何环境下内容都出得来。
    this.fitHeights();
  },

  onResize() {
    // 屏幕旋转 / 尺寸变化时重测，保持两侧独立滚动高度正确。
    // 🚨 尺寸变了必须**重新判定**：兜底写的是「当时那个尺寸」的 px，
    //    而 _heightFallback 一旦置位就只校正、不再重判 —— 不清掉的话，
    //    一次误判就会把内联高度永久留在页面上。先清内联、再测，才是干净的判据。
    this._heightFallback = false;
    this.setData({ rootH: 0 }, () => this.fitHeights());
  },

  fitHeights() {
    const self = this;
    let info = null;
    try {
      info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
    } catch (e) {
      return;
    }
    if (!info) return;
    const winH = (info.windowHeight || 0);
    // windowHeight = 可使用窗口高度（已排除导航栏与 tabBar），正是 **.container** 应有的高度。
    //
    // 🚨 判据必须是 .container，不能是 .home。
    //    .container 是页面可视内容区的那个根盒（rootH 也写在它身上），它恒等于 windowHeight；
    //    而 .home 是 container 里的 flex:1 子项，天然要扣掉上方常驻的品牌栏 / 代客开单横幅
    //    （实测 627 vs 688，差的 61px 就是品牌栏）。
    //    以前拿 .home 的实测值去比 windowHeight → 每进一次首页必然判「高度链路异常」→
    //    写死内联高度并置 _heightFallback，从此永久走兜底 —— 这句注释自己写的
    //    「有兜底但会掩盖真实布局问题」，就是这么来的（不是布局坏了，是尺子拿错了）。
    const expect = Math.max(0, Math.round(winH));
    if (!expect) return;

    wx.createSelectorQuery().in(this).select('.container').boundingClientRect(function (rect) {
      const cur = (rect && rect.height) || 0;
      // 还没布局完（0 值）就等下一次 —— 否则一次测量时机会让兜底永久钉死
      if (!cur) return;
      // 已判定走兜底：按新的可视高度持续校正
      if (self._heightFallback) {
        if (self.data.rootH !== expect) self.setData({ rootH: expect });
        return;
      }
      // 高度链路正常（偏差 32px 内视为正常）→ 完全交给 CSS，不写任何内联高度
      if (Math.abs(cur - expect) <= 32) {
        if (self.data.rootH) self.setData({ rootH: 0 });
        return;
      }
      // 链路异常（.container 明显偏矮或偏高，即 page 高度没解析成确定值）→ 用实测可视高度兜底写 px
      console.warn('[首页] 高度链路异常：.container=' + cur + 'px，应为 ' + expect + 'px，已用可视窗高度兜底');
      self._heightFallback = true;
      self.setData({ rootH: expect });
    }).exec();
  },

  onShow() {
    // 页面每次显示（冷启动 / 从子页返回 / 其他页 goTab 回宿主）：
    //   · 有 pending 目标栏（从其他页 goTab 回来）→ 切到目标栏；
    //   · 否则保持当前栏（从设置等子页返回时停在原来的我的/购物车/产品）。
    tabTransition.applyEnter(this);
    const pending = tabHost.takePending();
    const cur = this.data.activeTab || 'index';
    if (pending && pending !== cur) {
      tabTransition.mark(this._tabIdx(cur), this._tabIdx(pending), tabHost.HOST_URL);
      this._switchTabCore(pending, cur);
      return;
    }
    this._showTab(cur);
  },

  // 内部栏位下标（与 custom-tab-bar TABS 顺序一致：0=产品 1=AI配单 2=购物车 3=我的；v1.6.2）
  _tabIdx(key) { return key === 'ai' ? 1 : (key === 'cart' ? 2 : (key === 'mine' ? 3 : 0)); },

  // 取内部栏位的视图组件（产品栏就是本页）
  _tabComp(key) {
    if (key === 'cart') return this.selectComponent('#tabCart');
    if (key === 'mine') return this.selectComponent('#tabMine');
    if (key === 'ai') return this.selectComponent('#tabAi');
    return null;
  },

  // 显示某栏：先同步底部 dock，再跑该栏的显示逻辑
  //   · 产品栏 = 原 onShow（推迟一拍再加载，先让水滴动画上屏）
  //   · 购物车 / 我的 = 调组件内原 onShow（_tabShow）
  _showTab(key) {
    const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
    if (tb) tb.selectTab(this._tabIdx(key));
    if (key === 'cart' || key === 'mine' || key === 'ai') {
      const c = this._tabComp(key);
      if (c && typeof c._tabShow === 'function') { c._tabShow(); return; }
      // 首次挂载的组件可能比 setData 回调再晚一帧才可选中：补一次，避免新栏空白/不刷新
      setTimeout(() => {
        if ((this.data.activeTab || 'index') !== key) return;
        const c2 = this._tabComp(key);
        if (c2 && typeof c2._tabShow === 'function') c2._tabShow();
      }, 30);
      return;
    }
    if (this._showDeferT) clearTimeout(this._showDeferT);
    this._showDeferT = setTimeout(() => {
      this._showDeferT = null;
      this._afterShow();
    }, 0);
  },

  // 切换内部栏位核心：先收起旧栏（产品栏停定时器/关面板；组件调原 onHide），再显隐切换
  _switchTabCore(key, curKey) {
    if (curKey !== key) {
      if (curKey === 'index') this._leaveIndex();
      else {
        const old = this._tabComp(curKey);
        if (old && typeof old._tabHide === 'function') old._tabHide();
      }
    }
    const patch = { activeTab: key };
    if (key === 'cart') patch.mountedCart = true;
    if (key === 'mine') patch.mountedMine = true;
    if (key === 'ai') patch.mountedAi = true;
    try { wx.setNavigationBarTitle({ title: tabHost.titleOf(key) }); } catch (e) {}
    this.setData(patch, () => { this._showTab(key); });
  },

  // 底部 dock / 其他页 goTab 的统一入口：只切本页内部栏位，绝不 wx.switchTab（无原生切页 → 无白闪）
  switchTabTo(target) {
    const key = tabHost.keyOf(target) || 'index';
    const cur = this.data.activeTab || 'index';
    if (key === cur) {
      const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
      if (tb) tb.selectTab(this._tabIdx(key));
      return;
    }
    tabTransition.mark(this._tabIdx(cur), this._tabIdx(key), tabHost.HOST_URL);
    this._switchTabCore(key, cur);
  },

  // 产品栏离开：原 onHide 逻辑（停定时器 / 收品牌面板 / 撤弹窗 / 冲热度队列）
  // v1.6.87：再加「完全休眠」—— 产品栏的 DOM / 商品卡（30~60 张 / 每张 5+ 节点 / 自带 <image>）
  //   留在 DOM 里会每帧参与样式重算、布局、绘制；切到购物车/AI/我的时更明显是：
  //   「进过首页后，其余三栏之间切换变得一顿一顿」。这里用 wx:if 把产品栏整块从渲染树摘掉，
  //   回产品栏时再挂回来（商品状态全在 this.all / renderList 内存里，不丢）。
  _leaveIndex() {
    if (this._showDeferT) { clearTimeout(this._showDeferT); this._showDeferT = null; }
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this._searchRaf) { try { clearTimeout(this._searchRaf); } catch (e) {} this._searchRaf = null; }
    if (this._bdCloseT) { clearTimeout(this._bdCloseT); this._bdCloseT = null; }
    if (this._popupAt) { clearTimeout(this._popupAt); this._popupAt = null; }
    this.disarmHomePopup();
    this.stopStockAutoAlign();
    rank.flushNow();
    // （v1.6.87：不摘渲染树 —— 试过 wx:if 摘掉产品栏，但回挂时 60 张商品卡 + 图片原生层重新创建
    //  反而更卡；改为「离开时停掉所有定时器 / 面板 / 轮询」+ 回来走轻量恢复，见 _afterShow 开头）
  },

  // onShow 推迟一拍后才执行的加载（原 onShow 主体，逻辑不变）
  async _afterShow() {
    // v1.6.87：★ 回到产品栏的「轻量恢复」—— 之前每次切回产品栏都会重跑一遍 _afterShow：
    //   loadBrandMeta（云函数）→ loadSortData（云函数）→ loadProducts（data + 可能联网）→
    //   applyFilter（全量过滤 + 排序 + 整页 setData）→ fitHeights（同步布局测量）→ loadStock（云函数）。
    //   这堆活里大部分是首屏才需要的，切回来时数据早已在内存里 —— 它们会把主线程占住几百毫秒，
    //   紧接着用户再点 dock 就会「等一会才切」。
    //   现在：已经加载过（this._loadedOnce = true）→ 只做「零网络、零重算」的恢复：
    //     ① 恢复购物车数量 qtyNonce（商品卡步进器刷新）；
    //     ② 恢复品牌条 / 范围提示（只在变了才 setData）；
    //     ③ 若商品集合真的变了（订阅通知已改过 this.all）→ 才重算列表；否则什么都不 setData。
    //     ④ 联网刷新放到 1.2s 后的空闲（不阻塞切栏、不阻塞用户继续点 dock）。
    if (this._loadedOnce && (this.all || []).length) {
      const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
      if (tb && typeof tb.selectTab === 'function') tb.selectTab(0);
      const patch = {};
      const adminNow = wx.getStorageSync('adminFor') || null;
      if (JSON.stringify(adminNow) !== JSON.stringify(this.data.adminFor)) patch.adminFor = adminNow;
      if (this.data.authorized !== isB2BAuthorized()) patch.authorized = isB2BAuthorized();
      patch.qtyNonce = Date.now();
      if (Object.keys(patch).length) this.setData(patch);
      this.buildScopeText();
      const bp = this._brandPatch();
      if (bp) this.setData(bp);
      // 商品集合签名变了（订阅通知在离开期间改过 this.all）→ 补一次重算
      const sig = (this.all || []).length;
      if (this._lastApplyCount !== sig) { this._lastApplyCount = sig; this.applyFilter(); }
      else if (this._searchDirty) { this._searchDirty = false; this.applyFilter(); }
      // 联网刷新放到后面，且只在距上次刷新够久时
      const now = Date.now();
      if (!this._bgRefreshAt || now - this._bgRefreshAt > 5 * 60 * 1000) {
        this._bgRefreshAt = now;
        this._bgRefreshT = setTimeout(() => {
          this._bgRefreshT = null;
          if ((this.data.activeTab || 'index') !== 'index') return;
          this._afterShowBgRefresh();
        }, 1200);
      } else if (this._bgRefreshT) {
        // 已排过的后台刷新还没跑：保持
      }
      // 恢复库存时间对齐定时器（离开时 _leaveIndex → stopStockAutoAlign 停了它）
      this.startStockAutoAlign();
      // 运营弹窗：首次已处理过就不再重复判定（_popupArmed 还在）；dirty 标记时重新武装
      try {
        const app1 = getApp();
        if (app1 && app1.globalData && app1.globalData.popupDirty) {
          app1.globalData.popupDirty = false;
          this._popupArmed = false;
          this._popupCfg = null;
          this._popupWait = 0;
          this._popupBought = null;
        }
        this.armHomePopup();
      } catch (e) {}
      return;
    }
    // 管理员刚改过弹窗配置（管理页保存后置位 popupDirty）：本次进首页重新判断一遍。
    // 否则本页实例已经「尝试过」，改完返回首页看不到效果，会被当成「保存没成功」。
    const app0 = getApp();
    if (app0 && app0.globalData && app0.globalData.popupDirty) {
      app0.globalData.popupDirty = false;
      this._popupArmed = false;
      this._popupCfg = null;
      this._popupWait = 0;
      // 型号豁免条件可能也改了：必须重查，否则「刚加了型号却还在弹」
      this._popupBought = null;
    }
    this.setData({ authorized: isB2BAuthorized() });
    // 代客开单进行中：顶部常驻「正在替谁下单」，避免管理员以为跳转出错
    this.setData({ adminFor: wx.getStorageSync('adminFor') || null });
    // 回到本页时同步购物车数量：非零值变化，触发商品卡重算步进器
    this.setData({ qtyNonce: Date.now() });
    // 品牌展示信息云端优先：异步拉取，不阻塞商品列表
    this.loadBrandMeta();
    // 排序数据（置顶顺序 + 热度榜单）：同样不阻塞首屏
    this.loadSortData();
    try {
      await this.loadProducts();
    } finally {
      // 库存时间对齐的定时器（管理员才有）：整点后自动把状态条的时间推到最新一次，
      // 顺带每分钟重算「x 分钟前」。放在 finally 里 —— 商品加载失败也不能让它不启动，
      // 否则「时间不动」会跟着一个完全无关的失败一起出现。切走就停，不后台空转。
      this.startStockAutoAlign();
      // 运营弹窗：等首屏商品渲染完 + 800ms 再判断要不要弹（见 armHomePopup）
      this.armHomePopup();
    }
  },

  onHide() {
    // 页面被压入子页 / 切后台：按当前栏位执行对应的离开逻辑
    const cur = this.data.activeTab || 'index';
    if (cur === 'index') this._leaveIndex();
    else {
      const c = this._tabComp(cur);
      if (c && typeof c._tabHide === 'function') c._tabHide();
    }
  },

  // 商品卡加购/减购后刷新底部玻璃 Tab Bar 的购物车角标
  // （自定义 tabBar 下原生 wx.setTabBarBadge 不生效，角标由 custom-tab-bar 自己画）
  onCartChange() {
    const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
    if (tb && typeof tb.refreshBadge === 'function') tb.refreshBadge();
  },

  onUnload() {
    if (this.unsub) this.unsub();
    if (this.timer) clearTimeout(this.timer);
    if (this.rankUnsub) this.rankUnsub();
    this.disarmHomePopup();
    this.stopStockAutoAlign();
    rank.flushNow();
  },

  // 退出代客开单：清掉 storage 与横幅。点了必须有反馈，否则又变成「点了没反应」。
  cancelAdminFor() {
    wx.removeStorageSync('adminFor');
    this.setData({ adminFor: null });
    fb.info('已退出代客开单');
  },

  /* ===== 排序（v1.3.55：口径由管理员统一设定，用户端无排序入口）=====
     以前排序条是给每个用户自己挑的，结果每个人货架顺序都不一样 ——
     但货架顺序本质上是老板对「什么该先被看到」的决定，不是个人偏好。
     v1.3.53 的「置顶」已经说明这一点，用户要的是**统一**。
     现在：口径存云端全局值，所有人一致；用户端一个排序按钮都不给。 */
  async loadSortData() {
    // 热度榜单：常搜/常用口径要用。订阅变化 → 本地加购后立刻能反映
    if (!this.rankUnsub) {
      this.rankUnsub = rank.subscribe(() => {
        const sb = this.data.sortBy;
        if (sb === 'search' || sb === 'used') this.applyFilter();
      });
    }
    // 🚨 必须等榜单回来再排一次：getRank 首次是异步的，首批 applyFilter 跑在榜单还没到达时，
    //    会把 search/used 全当 0 → 排序「没效果」。这里在榜单回源完成后，对依赖榜单的口径主动重排一次，
    //    第一次进页面也能正确生效（订阅只覆盖「已有磁盘缓存」的分支，首装首访靠这里兜底）。
    rank.getRank(false).then(() => {
      const sb = this.data.sortBy;
      if (sb === 'search' || sb === 'used') this.applyFilter();
    });

    // 置顶顺序（管理员指定，商品级粒度）与全局口径（货架级粒度）各拉各的，互不阻塞
    const tasks = [];

    tasks.push((async () => {
      // 先用上次的口径渲染，回来后若变了静默重排（用户无感）。
      let by = await rank.getSortBy(false);
      // 🚨 口径是全局的，但**可见数据是按人裁剪的**：管理员可能把货架设成「按库存排」，
      //    而这个用户没有库存权限（stockMap 为空）。此时绝不能硬排 ——
      //    「取不到库存」会全被判成 -1 排最后，等于把这个用户的货架整个倒过来，
      //    看起来就像「商品全没了」。降级到推荐序（置顶优先）并在本地记一笔，
      //    等真拿到库存数据再切回去。
      if (by === 'stock' && !this._canStockSort()) {
        by = 'default';
      }
      if (by !== this.data.sortBy) {
        this.setData({ sortBy: by, listTop: this.data.listTop === 0 ? 0.01 : 0 }, () => {
          this.applyFilter();
        });
      }
    })());

    tasks.push((async () => {
      try {
        const res = await callFunction('productPin', { action: 'get' });
        const map = {};
        if (res && res.success !== false && Array.isArray(res.list)) {
          res.list.forEach((m) => { if (m && m.id) map[m.id] = Number(m.pinOrder) || 0; });
        }
        this._pinMap = map;
        // 置顶只影响默认口径：正按热度排时不该被插队
        if (this.data.sortBy === 'default') this.applyFilter();
      } catch (e) {
        this._pinMap = {};   // 取不到就用默认顺序，不打断首页
      }
    })());

    await Promise.all(tasks);
  },

  // 能不能按库存排：管理员直通；其余账号必须有库存数据。
  // 库存是服务端按权限裁剪下发的，所以「有没有 stockMap」就是权限的真实体现 ——
  // 比再查一次 users 表可靠，也不会因为权限刚变更而拿到过期判断。
  _canStockSort() {
    if (this.data.canSeeStockNum) return true;
    const m = this.data.stockMap;
    return !!(m && Object.keys(m).length);
  },

  async loadProducts() {
    // 冷启动提速：商品请求与「登录链路(waitReady)」并行发起。
    // getProducts 返回的列表内容与身份无关（一次返回全部价档，显示裁剪在 applyFilter 做），
    // 所以无需等登录就能先发请求 —— 登录那一次云往返被商品网络请求覆盖，首屏少等一轮。
    const launchT0 = (getApp() && getApp().globalData && getApp().globalData.__launchT0) || 0;

    // 🚨🚨 订阅必须**先于请求**注册（v1.5.41 修）。
    //    以前这段在 await waitReady() 之后才跑，而商品请求在本函数第一行就发出去了：
    //    服务端首批（全量模式 1000 条）回来得比登录快时，onPartial → commit(notify) 已经发生，
    //    此刻 listeners 还是空数组 → 这一批被**静默丢弃**，页面只能继续等续拉把 3000 条全拼完。
    //    「一秒就拿到 1000 条，却要等 7 秒才看见货」的真因就在这里，不是网络慢。
    if (!this.unsub) {
      this.unsub = subscribeProducts((next) => {
        this._setAll(next || []);
        this.applyFilter();            // 纯本地计算（类别过滤/品牌计数/排序），无网络
        // 🚨 首屏埋点：任意一批上屏（磁盘缓存 / 首批 1000 条 / 续拉中间批次）都算「用户已看见货」。
        //    只记一次，取最早的那次 —— 这才是用户真实感知的首屏。
        if (!this._firstPaintMs && launchT0 && this.all && this.all.length) {
          this._firstPaintMs = Date.now() - launchT0;
        }
      });
    }

    const productsPromise = loadProductsInc();
    // 🚨 类别元数据与商品/登录**并行**发起：原来它排在商品回来之后串着跑，
    //    冷启动白白多一个云函数往返（categoryMeta 也要 200~800ms）。
    //    合并逻辑仍在 loadCategories 里，只是把「发请求」这一步提前了。
    const catsPromise = this.fetchCategoryMeta();

    // ① 首帧（<0.3s）：**不等登录**，有本地缓存就直接把货架铺出来。
    //    真机实测（2026-10-26）：等登录 2009ms、等全量回源 4654ms，合计 7s 才看得见货。
    //    缓存只含公开字段（零售价），先渲染不泄露成本价/经销商价；登录完成后下一段会按
    //    真实身份再 applyFilter 一次，把价档/隐藏商品裁对 —— 最多闪一下，不会错价。
    //    没有缓存（新装 / 清过缓存 / 刚换账号）→ 上骨架屏，别让用户对着一个字都没有的白屏等。
    const earlyList = peekProductsLoose();
    const earlyCache = !!(earlyList && earlyList.length);
    if (earlyCache) {
      this._setAll(earlyList);
      this.applyFilter();            // 纯本地计算（类别过滤/品牌计数/排序），无网络
      if (launchT0) this._firstPaintMs = Date.now() - launchT0;
    } else {
      this.setData({ loading: true, skeleton: true });
    }

    // 等启动登录链路完成，保证按当前身份取数（管理员可一次拿到成本价 + 经销商价）
    const tWait0 = Date.now();
    await waitReady();
    const waitReadyMs = Date.now() - tWait0;
    this.setData({ authorized: isB2BAuthorized(), isAdmin: isAdmin(), canSeeStockNum: isPlatformManager() });

    // ② 快数据（~0.6s）：类别/品牌筛选条**不等商品**，先把入口摆出来。
    //    categoryMeta 与商品请求一直是并行的，这里只等它自己那一趟往返（通常 <800ms）。
    //    此刻商品可能还是空（无缓存启动）→ 品牌计数暂时为空，商品到齐后下方会再合并一次。
    await this.loadCategories(catsPromise);

    // 登录后按真实身份再看缓存（命中则用带完整价档的列表覆盖一次）
    const cached = peekProducts();
    const hasCache = earlyCache || !!cached;
    if (!cached && !earlyCache) {
      this.setData({ loading: true, skeleton: true });
    }

    const tProd0 = Date.now();
    const list = await productsPromise;
    const productsMs = Date.now() - tProd0;
    // 🚨 按**真实身份**再裁一次（v1.4.8）：loadProductsInc 与登录并行，它可能在 openid
    //    落地之前就 return，那时 dropHidden 只能原样返回（身份未明时过滤会把管理员的
    //    隐藏商品误剔）。此处 openid 已就绪，裁剪口径才是准的；同时保证写回磁盘的
    //    列表与当前身份一致 —— 否则管理员下次冷启动会「少货」。
    this._setAll(filterVisible(list || []));
    // 并行预取时可能按访客指纹落了库，登录态落地后用真实身份指纹重写，
    // 避免下次进入因 key 不匹配而重复回源（改数据路径已 invalidateProducts，所见即库不受影响）。
    commitProducts(this.all);

    // 类别体系云端优先：管理员在商品管理里新增的品牌+类别都写在 categoryMeta，
    // 首页必须读它，否则「点新增品牌的卡片 → 左侧类别整列空」。
    // 这是**第二次**合并（第一次在等商品之前，为了让筛选条先出来）：metaPromise 已 resolve，
    // 零网络；目的是补正「未分类」计数与浏览视图的空货架隐藏 —— 第一次合并时商品可能还没到。
    await this.loadCategories(catsPromise);
    await this.applyFilter();
    // 商品这一程结束了（成功 / 空库 / 失败都算）：骨架与转圈必须收掉，
    // 否则空库会一直挂着骨架、用户以为永远加载不完。
    if (this.data.skeleton || this.data.loading) this.setData({ loading: false, skeleton: false });

    // ── 首屏性能埋点（仅首次冷启动记一次，纯调试输出，不影响业务）──
    // 测「值不值得上数据预拉取」：把网络等待（登录 + 商品回源）单独拆出来，
    // 看它在总首屏耗时里占多大头。缓存命中时商品回源几近 0，说明本地兜底已够快。
    if (!this._firstPaint && launchT0) {
      this._firstPaint = true;
      const fullMs = Date.now() - launchT0;
      // 「可见首屏」= 用户第一次看到商品卡片；「数据齐全」= 拿到云端最新全量并渲染完。
      // 有本地缓存时两者会差很多（前者几百 ms、后者几秒），这正是先铺货架的价值。
      const paintMs = this._firstPaintMs || fullMs;
      // 本次走的是「增量」还是「全量」—— 验收核心指标：日常冷启动应当是「增量」。
      const mode = getLastLoadMode();
      const modeText = mode === 'incr' ? '增量' : (mode === 'full' ? '全量' : '未知');
      console.log('[首屏性能] 可见首屏=' + paintMs + 'ms | 数据齐全=' + fullMs + 'ms | 登录链路=' + waitReadyMs
        + 'ms | 商品回源=' + productsMs + 'ms | 加载=' + modeText + ' | 缓存命中=' + hasCache
        + ' | 商品数=' + (this.all ? this.all.length : 0));
      // 上报签名是位置参数 wx.reportPerformance(id, value)，不是对象 —— 传对象会连报 4 条错。
      // id 1001 为自定义指标位；值必须是整数且在 0~4294967295 内。
      try {
        if (typeof wx.reportPerformance === 'function') {
          wx.reportPerformance(1001, Math.max(0, Math.round(paintMs)));
        }
      } catch (e) {}
      // 屏上调试角标已下线（v1.4.9）：指标只留 Console 输出 + storage 记录，不再占用首页 UI。
      // 要复看最近一次冷启动数据，读 storage 的 perf_lastColdStart 即可（不影响任何业务逻辑）。
      try {
        wx.setStorageSync('perf_lastColdStart',
          '⏱可见 ' + paintMs + 'ms｜数据齐 ' + fullMs + 'ms｜登录 ' + waitReadyMs
          + 'ms｜回源 ' + productsMs + 'ms｜' + modeText + '｜缓存 ' + (hasCache ? '命中' : '未命中')
          + '｜' + (this.all ? this.all.length : 0) + '款');
      } catch (e) {}
    }

    // 数据渲染完再校验一次高度：真机上 page 高度若没解析成确定值，.home 会塌陷，
    // 表现为「只剩『产品类别』表头和搜索栏、类别与商品全消失」。
    // 首帧（onReady）测量时列表可能还没渲染，这里补测一次，兜底才真正生效。
    this.fitHeights();

    // v1.6.87：标记「首屏加载过」—— 以后再回产品栏走轻量恢复（见 _afterShow 开头），不再整套重跑
    this._loadedOnce = true;
    this._lastApplyCount = (this.all || []).length;

    // 商品是否真的拉全了：不完全就在列表上方摆一条可点的提示（v1.5.5）
    this.refreshDataHealth();

    // 库存单独异步拉：列表先渲染出来，库存后到再补上。
    // 刻意不 await —— 库存要打 ERP（可能好几秒），不能让它拖住首屏。
    this.loadStock();
  },

  // v1.6.87：回产品栏的空闲刷新（不阻塞切栏）——只做「轻增量 + 静默」，不重排列表、不整页 setData
  _afterShowBgRefresh() {
    // ⚠️ 这些 loadXxx 大多是 async：同步 try/catch 抓不到异步 rejection → 每个都接 .catch
    const safe = (fn) => { try { const r = fn(); if (r && typeof r.catch === 'function') r.catch(function () {}); } catch (e) {} };
    safe(() => this.loadBrandMeta());
    safe(() => this.loadSortData());
    // 商品：静默增量（服务端有变化才会通知订阅 → 订阅回调里 applyFilter）
    safe(() => this.loadProducts());
    // 库存：只读快照（毫秒级）
    safe(() => { if (this.data.canSeeStockNum) return this.loadStock({ silent: true }); });
  },

  // ── 商品数据完整性自检（v1.5.5）──────────────────────────────────
  // 「只能出来 500 款」这次事故里最伤的一点是**完全没有异常可看**：
  // 页面安安静静显示 500 款，用户以为库就这么大，我们只能靠猜。
  // 现在服务端会回总数（total），只要「实际拿到 < 总数的 80%」就明说一句，并给一键重试。
  refreshDataHealth() {
    let h = null;
    try { h = getProductsHealth(); } catch (e) { h = null; }
    if (!h) return;
    const total = Number(h.total) || 0;
    // 没有标尺（旧服务端 / 详情查询 / count 失败）时一律不提示：宁可不说，也不能乱说。
    const bad = total > 0 && h.complete === false;
    if (bad === this.data.dataIncomplete
      && (!bad || (h.count === this.data.dataCount && total === this.data.dataTotal))) return;
    this.setData({
      dataIncomplete: bad,
      dataCount: bad ? (Number(h.count) || 0) : 0,
      dataTotal: bad ? total : 0
    });
  },

  // 用户手动重试：force 回源 + 重新落盘（磁盘上保留的仍是上次完整基线，不会被半成品覆盖）
  async onRetryLoadProducts() {
    if (this.data.retrying) return;
    this.setData({ retrying: true });
    try {
      const list = await getAllProducts({ force: true });
      this._setAll(filterVisible(list || []));
      commitProducts(this.all);
      await this.applyFilter();
    } catch (e) { /* 仍然失败：保持原样，提示条继续留着 */ }
    this.setData({ retrying: false });
    this.refreshDataHealth();
  },

  // v1.6.85：搜索三条路共用同一套过滤/排序 ——
  //   applyFilter：常规（分类、品牌、库存、排序口径变化、恢复关键词等）
  //   _applySearchPreview：打字中即时预览（只排前 N 条，不等全量）
  //   _applySearchCommit：提交（键盘确认 / 停顿 / 清空）→ 全量精确排序
  // 🚨 三者共用 _applyFilterWithSearch，保证「预览看到的前几条」与「提交后的顺序」口径一致。

  // mode: 'commit' 全量精确 | 'preview' 只排前 N 条（打字中）
  //   resumeFrom：预览时传入上一次的 top（商品引用），命中且仍有序的直接沿用
  // v1.6.87：加一个「尽快返回」的快路径 —— 不涉及自愈拉取（需要网络的只有「没关键词+选类别+商品缺 categoryId」），
  //   所以搜索（kw 非空）时整条管线**同步跑完**，不 await 任何东西；只有那条自愈分支需要异步。
  _applyFilterWithSearch(mode, resumeFrom) {
    const cat = this.data.activeCat;
    const kw = (this.data.keyword || '').trim();
    const bf = this.data.brandFilters || [];   // 多选：命中任意一个选中品牌即保留
    const all = this.all || [];
    const effCatIds = {};
    (this._cats || this.data.categories || []).forEach(function (c) { if (c && c.id && c.id !== UNCAT_ID) effCatIds[c.id] = 1; });
// 🚨 品牌筛选**必须与关键字同时生效**（v1.3.53 修正）。
//    旧写法是 `if (!kw && bf.length)` —— 一旦输入关键字就整段跳过品牌收窄，
//    于是「选了锐捷 → 搜『交换机』 → 胜为的跳线也冒出来」，用户以为品牌没生效。
//    品牌是**范围**，关键字是**范围内的检索**，两者是交集关系，不该互相取代。
//    品牌下拉只有一个品牌时给出提示文案，让人一眼知道搜索被限定在哪个品牌里。
let pool = all;
if (bf.length) {
  pool = all.filter((p) => bf.indexOf(p.brand || catBrandById(p.categoryId)) >= 0);
}
// 过滤：v1.6.87 —— 打字中（preview）用超快 fastFilter（只做 型号/名称/品牌 子串判定，2000 条 < 1ms）；
//   提交（commit）用完整 filterHit（含参数/子序列的模糊匹配口径不变）。
// 过滤：v1.6.88 —— 预览与提交都用 fastFilter（倒排索引，2000 条 < 1ms）；
//   提交（键盘确认/失焦）只是把排序换成 pageSorted（只排前 N 条），不再走慢的 filterHit 全量计算。
let list = kw ? fastFilter(pool, kw) : filterList(pool, cat, kw, effCatIds);

    // 自愈：线上 getProducts 若是旧版本（响应不带 categoryId），本地按类目过滤会全部落空。
    // 此时改由「服务端按类目查询」补拉一次（服务端是对数据库字段过滤，不依赖响应字段），
    // 结果并入本地列表后即可正常显示 —— 无需重新部署云函数也能看到产品。
    // 判定用「是否还存在没带上 categoryId 的商品」：逐个类目访问后本地数据会补齐，
    // 一旦补齐就自动回到纯本地过滤（零网络请求）。
    const hasUntagged = all.some((p) => !p.categoryId);
    if (!list.length && !kw && cat && hasUntagged) {
      // 自愈：异步拉取类别商品 → 合并后重跑一次（不阻塞当前这一帧）
      const self = this;
      fetchByCategory(cat).then(function (fetched) {
        if (!fetched || !fetched.length) return;
        const mainAll = self.all || [];
        const idx2 = {};
        mainAll.forEach((p, i) => { idx2[p.id] = i; });
        fetched.forEach((p) => {
          if (idx2[p.id] === undefined) { idx2[p.id] = mainAll.length; mainAll.push(p); }
          else { mainAll[idx2[p.id]] = p; }
        });
        self._allVer = (self._allVer || 0) + 1;
        self._syncCache = {};
        self.applyFilter();
      }).catch(function () {});
    }

    // 诊断标志：已取到商品，但没有任何一款落在当前类别体系内 —— 说明数据与类别对不上
    const catIds = {};
    const delDiag = this._deletedCatIds || [];
    (this._cats || []).filter((c) => delDiag.indexOf(c.id) < 0).forEach((c) => { catIds[c.id] = 1; });
    const mismatch = list.length === 0 && all.length > 0 && !all.some((p) => catIds[p.categoryId]);
    if (mismatch) {
      const present = Array.from(new Set(all.map((p) => p.categoryId || '(无)')));
      console.warn('[首页] 已载入 ' + all.length + ' 款商品，但均不属于当前产品类别；现有类别：' + present.join(', '));
    }

    // 「只看有货」筛选（v1.5.49）
    if (this.data.stockOnly) {
      const smap = this.data.stockMap || {};
      list = list.filter(function (p) {
        if (p && p.stockStatus) return p.stockStatus === 'in';
        const hit = smap[normModel(p.model)];
        return hit != null && (Number(hit) || 0) > 0;
      });
    }

    // 排序：默认口径下先套管理员置顶顺序（置顶优先，其余保持云端顺序）；
// 其余口径直接按热度/库存排。全部本地完成，零网络等待。
const sortBy = this.data.sortBy || 'default';
    if (sortBy === 'default') list = applyPin(list, this._pinMap);
    else list = sortList(list, sortBy, { rank: rank.getLocal(), stockMap: this.data.stockMap });

    // 搜索 + 已选定类别 → 命中该类别优先（排在前面），其余类别保留在后（v1.5.0）。
    let hitN = 0, restN = 0;
    if (kw && cat) {
      const pr = priorByCat(list, cat, effCatIds);
      list = pr.list;
      hitN = pr.hit;
      restN = pr.rest;
    }
    // 匹配度排序：预览 = 上次 top 续排（0 成本）；提交 = 全量精确
    const N = this.data.pageSize || 60;
    if (kw) {
      if (mode === 'preview') {
        list = topFromMemo(list, kw, N, resumeFrom);
      } else if (cat) {
        // 类别分组内各自按匹配度排（只排前 N 条即可，其余命中保持输入序）
        list = pageSorted(list.slice(0, hitN), kw, N).concat(list.slice(hitN));
      } else {
        // 未选类别：全量精确排序 —— v1.6.88 改 pageSorted（只排前 N 条，2000 命中不再排全量）
        list = pageSorted(list, kw, N);
      }
    }
    // 分界下标（-1 = 不分界）：只在「两类都有」时插分隔条
    this._catSplitIndex = (hitN > 0 && restN > 0) ? hitN : -1;

    this.renderList = list;
    const PAGE = N;
    const hasAny = all.length > 0;
    const prevProducts = this.data.products || [];
    // 🚨 v1.8.146：srcKey 必须带上**价档版本号**（getTierVersion）。
    //    修复「进主页不显示成本/经销商价格，点别的类目才刷出来」：
    //    首帧用磁盘瘦身缓存渲染（只有零售价），结果被 _syncCache 缓存；登录后价档
    //    窄带**原地填充**到商品对象上再重跑渲染时，srcKey 没变 → 命中缓存复用无价档的
    //    旧渲染结果 → diffPages 逐项同引用判零差异 → 连 setData 都不带 products，
    //    页面就卡在无价档状态，直到切类目 key 变了才重新切片。带上版本号后 band 一变
    //    缓存必失效，重切片 + 下方 forceSet 保证价档真正上屏。
    const srcKey = (this._searchSrcKey = (mode === 'preview' ? 'p:' : 'c:') + (this.data.activeCat || '') + '|' + (this.data.brandFilters || []).join(',') + '|' + (this.data.sortBy || '') + '|' + (this.data.stockOnly ? 1 : 0) + '|t' + getTierVersion() + '|a' + (this._allVer || 0));
    const kwKey = kw || '';
    const cache = this._syncCache = this._syncCache || {};
    let nextProducts;
    let cached = null;
    // v1.6.88：同步缓存 —— 同一个 关键词+源条件 再次出现（清空搜索又搜回、删字、开关切换）直接复用上次的渲染结果（省一次 _sliceForRender + mergeStock）
    if (cache[kwKey] && cache[kwKey].key === srcKey && cache[kwKey].products) {
      cached = cache[kwKey];
      nextProducts = cached.products;
    } else {
      nextProducts = this._sliceForRender(PAGE);
      cache[kwKey] = { key: srcKey, products: nextProducts };
      // 缓存只留最近 8 个关键词，防内存膨胀
      const ks = Object.keys(cache);
      if (ks.length > 8) { for (let zi = 0; zi < ks.length - 8; zi++) { if (ks[zi] !== kwKey) delete cache[ks[zi]]; } }
    }
    const prodPatch = diffPages(prevProducts, nextProducts);
    const prodPatchKeys = Object.keys(prodPatch);
    // v1.8.146：srcKey 与上一次不同 = 筛选条件或价档版本变了 → 强制重传 products。
    //    渲染项与 this.all 是同一批对象引用（价档原地填充），diffPages 的引用比较
    //    察觉不到字段级变化；key 变化时必须整段重传（60 条引用传递成本极低）。
    const forceProducts = (this._lastApplySrcKey !== srcKey);
    this._lastApplySrcKey = srcKey;
    const prodPatchKeys2 = forceProducts ? ['*'] : prodPatchKeys;
    // v1.6.88：页 diff —— 只有变化的项才走 setData（清空搜索时 60 条里多半没变 → 只写差异项）
    //   🚨 用「整段 products 数组」而不是 products[i] 路径键：路径键在真机小程序里支持，
    //      但任何 mock / 测试的 setData（Object.assign）都不认 → 结果被吞（守门当场抓到）。
    //      商品对象是同一批引用，数组重传只是引用传递，成本远低于重新渲染。
    const prodData = {};
    if (prodPatchKeys2.length) prodData.products = nextProducts;
    // 同步缓存命中且首屏无差异 → 不需要 setData products（清空搜索常见：回到原来那页完全一样）
    this.setData(Object.assign(prodData, {
      loading: hasAny ? false : this.data.loading,
      skeleton: hasAny ? false : this.data.skeleton,
      allCount: all.length,
      stockFilterReady: this._stockFilterReady(),
      mismatch: mismatch,
      dataSrc: getDataSource(),
      loadErr: getLastErrorText(),
      catScopeText: this._catScopeText(cat, kw, hitN, restN, list.length),
      // 预览态（打字中只排了前 N 条）与总数提示：全量命中数要等提交后才知道
      searchPreview: mode === 'preview',
      searchTotal: mode === 'preview' ? -1 : (kw ? list.length : 0)   // -1 = 预览态（总数待提交后给出）
    }));
    if (kw && mode === 'preview') { try { this.reportSearchHit(); } catch (eR) {} }
  },

  // 🚨 v1.8.148：**唯一**的 this.all 写入口。数据集一换（首帧瘦身缓存 → 带价档的正式列表），
  //    立刻递增版本并清空渲染同步缓存，避免渲染层复用旧的无价档结果。
  //    v1.8.146 只拼了 getTierVersion()，但价档版本号在数据到 this.all 之前就已递增，
  //    首帧瘦身渲染已带着新版本号入缓存 → 正式数据到达后 srcKey 没变 → 命中旧缓存卡住。
  _setAll(list) {
    this.all = list || [];
    this._allVer = (this._allVer || 0) + 1;
    this._syncCache = {};
    return this.all;
  },

  // 常规过滤入口：品牌条 / 限定提示一并刷新
  //   buildBrands 只在数据真的变了才 setData（其它情况下 0 次跨线程写），搜索时不再白算一遍
  async applyFilter() {
    const prev = this._brandPatch();
    if (prev) this.setData(prev);
    this.buildScopeText();
    return this._applyFilterWithSearch('commit');
  },

  // v1.6.87：打字中的即时预览 —— 上一次 top 续排，只排前 pageSize 条（不补分）
  //   prev 取上一次的 top（最多 2×pageSize）：新关键词下上次排好的前 60 条大多仍命中，
  //   直接沿用 → 0 次补分；不够 60 条才按输入序补（命中不丢）。
  _applySearchPreview(prev) {
    const N = this.data.pageSize || 60;
    if (!prev) prev = (this.renderList || []).slice(0, N * 2);
    return this._applyFilterWithSearch('preview', prev);
  },

  // v1.6.87：搜索提交（键盘确认 / 失焦 / 清空）—— 全量精确排序
  _applySearchCommit() {
    return this._applyFilterWithSearch('commit');
  },

  // 取 [from, to) 这一段用于上屏，并在「其他类别」分界处挂分隔标记。
  // 🚨 标记挂在**渲染副本**上（sepText），不改 this.all / renderList 里共享的商品对象：
  //    那些对象同时被商品管理页、购物车复用，挂字段会互相污染（而且下次搜索会带着旧标记）。
  // 🚨 分界下标每次都从完整列表算：翻页时若只按新片判断，分界条会随切片边界漂移。
  _sliceRange(from, to) {
    const full = this.renderList || [];
    const end = Math.min(full.length, Math.max(0, to));
    const start = Math.max(0, from);
    const split = this._catSplitIndex;
    const other = split > 0 ? full.length - split : 0;
    const out = [];
    for (let i = start; i < end; i++) {
      if (split > 0 && i === split) {
        out.push(Object.assign({}, full[i], { sepText: '其他类别 · ' + other + ' 款' }));
      } else {
        out.push(full[i]);
      }
    }
    return this.mergeStock(out);
  },

  // 首屏：重置为前 upTo 条（筛选/搜索/排序变化后必须重来）
  _sliceForRender(upTo) {
    return this._sliceRange(0, upTo);
  },

  _catName(id) {
    if (!id) return '全部商品';
    if (id === UNCAT_ID) return '未分类';
    const src = this._cats || this.data.categories || [];
    for (let i = 0; i < src.length; i++) {
      if (src[i] && src[i].id === id) return src[i].name || id;
    }
    return id;
  },

  // 类别优先提示文案：只有「搜索 + 选定类别」时才需要解释一句，其余情况一律清空
  // （多一行字就多一分噪音，用户未必在看）。
  //  ⓐ 两类都有 → 说清「谁置前、谁排后」
  //  ⓑ 该类别内一款都没命中 → 必须明说，否则用户看到一堆别家商品会以为类别筛选没生效
  //     （这正是「选着交换机、搜出来的全是跳线」的困惑来源）
  //  🚨 判断依据是 hitN / restN 两个计数，**不是** split：只靠 split 时
  //     「该类 0 命中」与「全部命中都在该类内」会撞在一起，必然有一种给错文案。
  _catScopeText(cat, kw, hitN, restN, total) {
    if (!kw || !cat || !total) return '';
    const name = this._catName(cat);
    if (hitN > 0 && restN > 0) {
      return '优先「' + name + '」· ' + hitN + ' 款置前，其他类别 ' + restN + ' 款排后';
    }
    if (hitN === 0) {
      return '「' + name + '」内无匹配，以下为其他类别的 ' + restN + ' 款';
    }
    return '';
  },

  // 「只看有货」是否有可用数据源：管理员快照就绪，或授权客户的数据里带服务端状态标。
  _stockFilterReady() {
    if (this.data.stockReady && this.data.stockOk) return true;
    return (this.all || []).some((p) => p && p.stockStatus);
  },

  // 「只看有货」开关（v1.5.49 按钮对所有人显示）。数据源按权限自动切换：
  //   管理员 → 本地 stockMap 快照；授权客户（showStock）→ 服务端下发的 stockStatus。
  //   两者都没有的账号（未授权访客）没有任何库存信息，筛出来必然是空 —— 与其
  //   让列表突然清空让人懵，不如明确告诉需要开通库存权限。
  toggleStockOnly() {
    if (!this.data.stockOnly && !this._stockFilterReady()) {
      wx.showToast({
        title: this.data.canSeeStockNum ? '还没有库存数据，先点上方「刷新」' : '暂无库存信息，稍后再试',
        icon: 'none'
      });
      return;
    }
    this.setData({ stockOnly: !this.data.stockOnly });
    this.applyFilter();
  },

  // 把库存合并进商品对象：写 product.stock 与 product.stockMapped。
  // 需求4 判定口径：
  //   - stockMapped=true  → 已映射（能拉库存）；有数字则绿(>0)/黄(=0)，没数字灰「—」
  //   - stockMapped=false → 明确未映射 → 红色「未映射」
  //   - stockMapped 未设置（stockReady=false，还没拉过映射信息）→ 灰「···」
  // 没拿到映射信息前绝不乱标红，否则首屏会一片红、误导。
  mergeStock(list) {
    const map = this.data.stockMap || {};
    const mappedSet = this.data.stockReady ? (this.data.stockMapped || {}) : null;
    return list.map(function (p) {
      const key = normModel(p.model);
      const hit = map[key];
      const np = Object.assign({}, p);
      if (mappedSet) np.stockMapped = mappedSet[key] === true;
      if (hit != null) np.stock = Number(hit) || 0;
      return np;
    });
  },

  // 管理员加载 ERP 库存。
//
// 🚩 这里刻意**只读云端快照、绝不直接打 ERP**：拉ERP 全量档案要 3~8 次 HTTPS 往返，
//   而 wx.cloud.callFunction 的同步调用约 3 秒就会被掐断（-504003，用户已遇到）。
//   快照由管理员点「刷新库存」时单独跑一次（慢路径，允许超时后重试累积），
//   列表这边永远只读库，所以首屏不受影响。
//
// opts.silent（v1.5.7）：后台自动对齐用 —— 不显示「读取中」、失败不留红字、数据没变不重排。
async loadStock(opts) {
    const silent = !!(opts && opts.silent);
    // v1.8.63：数字库存只给超管 / 平台管理员；其他人不拉（只看 stockStatus 有货/无货）
    if (!this.data.canSeeStockNum) return false;
    if (this._stockLoading) return false;
    this._stockLoading = true;
    // 非静默（首屏 / 手动刷新后）无论成败都要重排一次：管理员可能把口径设成「库存」，
    // 库存是异步补的，不重排会停在默认序。静默对齐只在数据真变了时才重排。
    let needApply = !silent;
    try {
      const res = await erpApiStockAll();
      // 云函数返回 {success:false} 不抛错，必须显式判断
      if (!res || res.success === false) {
        if (silent) return false;
        this.setData({ stockLoading: false, stockOk: false, stockNote: humanError(res && res.errMsg, '库存查询失败') });
        return false;
      }
      const map = flattenStockMap(res.map);
      const at = Number(res.updatedAt) || 0;
      const prevAt = Number(this.data.stockAt) || 0;
      // 定时任务的执行痕迹：即使快照没动（定时器跑了但写库失败 / 被防重入跳过），
      // 这一笔也要更新 —— 否则界面会一直说「定时器没在跑」，误导排查方向。
      const cronPatch = this._stockCronPatch(res.cron, res.ensure);

      // 快照没动（静默对齐最常见的结果）：只补时间文案 —— 跨日时「今天 15:08」要变成
      // 「10/31 15:08」，相对时间也要跟着走。**不碰库存、不重排**，用户完全无感。
      if (silent && at === prevAt) {
        this.setData(Object.assign(this._stockTimePatch(at), cronPatch));
        return true;
      }

      needApply = true;
      this.setData(Object.assign({
        stockMap: map,
        stockMapped: res.mapped || {},
        stockReady: true,
        stockOk: Object.keys(map).length > 0,
        stockFilterReady: Object.keys(map).length > 0,   // 快照就绪即时解除按钮弱化态（不必等重筛）
        stockLoading: false,
        stockNote: Object.keys(map).length ? '' : '还没有库存数据，点右侧「刷新」从 ERP 拉一次',
        stockAt: at
      }, this._stockTimePatch(at), cronPatch));
      return true;
    } catch (e) {
      if (silent) return false;
      this.setData({ stockLoading: false, stockOk: false, stockNote: humanError(e, '库存读取失败，稍后重试') });
      return false;
    } finally {
      this._stockLoading = false;
      if (needApply) {
        // 排序口径是「库存」→ 数量变了顺序也跟着变，必须重排。
        // 「只看有货」开着也一样：库存快照变了，哪些商品算有货就变了，
        // 只做就地回填（patchRenderedStock）不重筛的话，刚变 0 的商品还挂在列表里。
        // 排序口径是「库存」→ 数量变了顺序也跟着变，必须重排。
        // 「只看有货」开着也一样：库存快照变了，哪些商品算有货就变了，
        // 只做就地回填（patchRenderedStock）不重筛的话，刚变 0 的商品还挂在列表里。
        if (this.data.sortBy === 'stock' || this.data.stockOnly) await this.applyFilter();
        else this.patchRenderedStock();
      }
    }
  },

  // 库存补丁：把新到的库存合并进**当前已渲染**的卡片（默认 60 条），不重排、不重建筛选条。
  // 后续滚动追加的卡片走 _sliceForRender → mergeStock，读的是最新 stockMap，所以不会漏。
  patchRenderedStock() {
    const cur = this.data.products || [];
    if (!cur.length) return;
    this.setData({ products: this.mergeStock(cur) });
  },

  /* ── 库存时间的自动对齐（v1.5.7 增强）─────────────────────────────
     背景：云端 erpApi 每小时（8~19 点整点）自动同步库存并把快照 updatedAt 推到整点，
     但页面原来只在「进页面 / 手动点刷新」时读一次快照。用户开着页面不动，云端 15:00 明明刷过了，
     状态条还停在 14:2x —— 于是那个时间「只对手动刷新有反应」，还让人误以为数据是刚的。
     对齐策略（见 tickStockAutoAlign）：
       ① 每分钟本地重算「x 分钟前」：零请求，让「数据正在变旧」看得见；
       ② 回到首页立即补一次 + 之后每 5 分钟补一次 + 本整点刷新没捕获就立刻补：
          只读快照（不连 ERP，毫秒级），后台整点刷新一定会在 5 分钟内反映到状态条。 */
  startStockAutoAlign() {
    this.stopStockAutoAlign();
    if (!this.data.canSeeStockNum) return;
    const self = this;
    // 回到首页立即补一次：后台若已整点刷新，回来就能看到最新时间，不必等下一个周期
    if (!this._stockLastSilentAt || (Date.now() - this._stockLastSilentAt) >= 60 * 1000) {
      this._stockLastSilentAt = Date.now();
      // 读完顺手判一次「定时器是不是死的」：死了就立刻让云端按需补刷，
      // 不等 60 秒后的第一次 tick —— 用户「打开就用」的那一分钟库存才不会是旧的。
      this.loadStock({ silent: true }).then(function () {
        if (self.data.stockCronBad) self.ensureStock();
      }, function () { /* 读失败不影响 tick 继续兜 */ });
    }
    this._stockTick = setInterval(function () { self.tickStockAutoAlign(); }, STOCK_TICK_MS);
  },

  stopStockAutoAlign() {
    if (this._stockTick) { clearInterval(this._stockTick); this._stockTick = null; }
  },

  tickStockAutoAlign() {
    if (!this.data.canSeeStockNum) return;

    // 相对时间始终跟着走（纯本地，零请求）：页面停着不动也不会凝固在「刚刚」
    if (this.data.stockAt) {
      const age = stockAgeText(this.data.stockAt);
      if (age !== this.data.stockAgeText) this.setData(this._stockTimePatch(this.data.stockAt));
    }

    if (this._stockRefreshing || this._stockLoading) return;   // 手动同步进行中，别插队
    const now = new Date();
    const h = now.getHours();
    if (h < STOCK_SYNC_HOUR_FROM || h > STOCK_SYNC_HOUR_TO) return;   // 云端定时器只在 8~19 点整点跑，其余时段读也是旧值

    // 是否该去读一次快照（只读库、不连 ERP，单次毫秒级，可常读）：
    //  ① 还没拿到时间（首次 / 未知时间）—— 任意分钟补一次；
    //  ② 本整点的后台刷新还没被前端捕获（stockAt 早于本整点）—— 立刻读，不必等下个小时；
    //  ③ 距上次静默读取已 ≥ 5 分钟 —— 兜底轮询，云端哪怕延迟触发也能在 5 分钟内追上。
    // 🚨 关键修复：旧逻辑只在「整点后第 2~9 分钟」窗口读，窗口错过（页面刚打开 / 定时器晚触发）
    //    就整小时追不上，表现成「时间只对手动刷新有反应」。改成「按时间差轮询」后，
    //    后台整点刷新一定会在 5 分钟内反映到状态条，且回到首页立即补一次。
    const hourStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, 0, 0, 0).getTime();

    // ⓪ 快照已经「旧到不正常」→ 让云端按需补刷一次，不再白读一遍。
    //    阈值分两档（v1.5.22）：云端已明确反馈「定时器没在跑」时用 40 分钟，
    //    否则用 75 分钟（给定时器留出延迟余量，避免正常运行时反复打 ERP）。
    //    🚨 判据里**不能**写 `this.data.stockAt && ...`：stockAt=0（从没同步过）
    //    是「最该补」的状态，却被这个前置条件挡掉，新环境会永远没有库存。
    const staleMs = this.data.stockCronBad ? STOCK_STALE_DRIVE_MS_CRON_DEAD : STOCK_STALE_DRIVE_MS;
    if ((!this.data.stockAt || (Date.now() - Number(this.data.stockAt)) > staleMs)
        && !this._stockRefreshing
        && (!this._stockLastDriveAt || (Date.now() - this._stockLastDriveAt) > STOCK_DRIVE_COOLDOWN_MS)) {
      this.ensureStock();
      return;
    }

    const needSync = !this.data.stockAt
      || Number(this.data.stockAt) < hourStart
      || !this._stockLastSilentAt
      || (Date.now() - this._stockLastSilentAt) >= STOCK_RECHECK_MS;
    if (!needSync) return;
    // 两次静默读取至少隔一个 tick（10 分钟）—— 与 setInterval 绑死，**别再写死 60s**：
    // 这个数才是「真花钱的那道闸」，比上面那条 5 分钟兜底更紧。写死 60s 就等于每分钟读一次库，
    // 而且快照一见落后就无限持续（2026-12-14 线上就是每分钟一次）。
    if (this.data.stockAt && this._stockLastSilentAt && (Date.now() - this._stockLastSilentAt) < STOCK_TICK_MS) return;
    this._stockLastSilentAt = Date.now();
    this.loadStock({ silent: true });
  },

  // 按需自愈补刷库存（v1.5.63，取代 v1.5.17 的「前端接力」）。
  //
  // 为什么换掉：旧做法是前端一步步调 driveJob 推进任务，**必须页面一直开着**——
  // 用户切后台、锁屏、随手退出，任务就停在半路，下次进来又要从头算冷却，
  // 表现就是「状态条上那句『本机已代为刷新』说了很多次，库存还是旧的」。
  // 现在改成让云端自己跑完（erpApi.ensureStock → autoStockSync 单次调用内循环跑完），
  // 前端只管**发起**，不关心结果：
  //   · 客户端 3 秒必然超时（-504003）→ 这是预期行为，云端仍在跑，绝不能当失败重试；
  //   · 成功与否由服务端写进 config/stockEnsure，下一次 tick 读 stockAll 就能看到；
  //   · 多台设备同时打开 → 服务端租约挡住，只有一轮真的在跑。
  async ensureStock() {
    if (!this.data.canSeeStockNum) return;
    // 与 tick 共用同一个冷却戳：30 分钟内最多发一次（服务端另有 20 分钟 TTL + 租约）。
    // 🚨 这里只「挡请求」不「挡读数」—— 冷却期内的 tick 要照常落到 loadStock 把
    //    刚补上来的快照读进来，否则补成功了界面还要再等半小时才显示。
    const now = Date.now();
    if (this._stockLastDriveAt && (now - this._stockLastDriveAt) < STOCK_DRIVE_COOLDOWN_MS) return;
    this._stockLastDriveAt = now;
    try {
      // 不 await 结果：await 也只会等到一个「超时」，
      // 而超时恰恰说明云端**正在跑**，把它当错误处理就会误报、误重试。
      erpEnsureStock().then(function () { /* 云端跑完了（少见：快到没超时） */ },
        function () { /* 3 秒超时是常态，忽略 */ });
    } catch (e) { /* 同上 */ }
  },

  // 时间相关的三个展示字段一起算：绝对时间、相对时间、是否该标黄。
  // 分开写极易出现「时间更新了、相对时间没更新」这种自相矛盾的界面。
  _stockTimePatch(at) {
    return {
      stockAtText: stockTimeText(at),
      stockAgeText: stockAgeText(at),
      stockAgeStale: this.stockIsStale(at)
    };
  },

  // 点状态条副行：只在「后台定时同步真的出问题」时才解释，正常状态下什么都不做
  //（否则每次误触都弹窗，很烦）。文案直接给出要去哪里检查 —— 看到这句话的人就是能修的人。
  showCronHelp() {
    if (!this.data.stockCronBad) return;
    const at = Number(this.data.stockCronAt) || 0;
    const when = at ? stockTimeText(at) : '从未出现';
    // 按需自愈的状态也要说清楚：否则用户看到「定时同步未运行」会以为库存是旧的，
    // 而实际上云端已经接手刷新过了。
    const ens = this.data.stockEnsure || {};
    const ea = Number(ens.at) || 0;
    const ensLine = ens.phase === 'running'
      ? '\n按需补刷：正在云端同步中（10~50 秒，可先切走）'
      : (ea
        ? '\n按需补刷：' + (ens.ok === false ? '失败（' + String(ens.note || '未知原因').slice(0, 30) + '）' : '成功') + ' · ' + stockTimeText(ea)
        : '\n按需补刷：尚未发起');
    wx.showModal({
      title: '后台定时同步未执行',
      content: '云端定时触发器（erpApi / stockAutoSync）本应 8:00–19:00 每小时同步一次库存，\n'
        + '最近一次执行痕迹：' + when + '。' + ensLine + '\n\n'
        + '库存不会因此停在旧时间：管理员打开首页时，云端会自动接手补刷（按需同步）。\n'
        + '但想让它回到「无人值守也每小时刷新」，需要在控制台手动建一次触发器：\n'
        + '云开发控制台 → 云函数 → 定时触发器 → 新建：\n'
        + '　函数 erpApi、名称 stockAutoSync、Cron「0 0 8-19 * * * *」。\n'
        + '（用命令行部署代码不会自动创建触发器，必须手动建；建好后长期有效，之后部署代码不会删掉它。）',
      showCancel: false,
      confirmText: '知道了'
    });
  },

  // 定时任务痕迹 → 状态条副行文案（v1.5.22）。
  // 判「没在跑」：白天（8~19 点，云端每小时一跑）从没留过痕迹，或最近 75 分钟没有新痕迹。
  // 夜里不判 —— 19 点后云端本来就不跑，拿它吓人没意义。
  // 只在值真变了时才写回 setData，避免每分钟无谓刷新界面。
  _stockCronPatch(cron, ensure) {
    const at = Number(cron && cron.at) || 0;
    const ok = !!(cron && cron.ok);
    const phase = String((cron && cron.phase) || '');
    const ens = ensure || {};
    const h = new Date().getHours();
    const inDay = h >= STOCK_SYNC_HOUR_FROM && h <= STOCK_SYNC_HOUR_TO;
    const missed = !at || (inDay && (Date.now() - at) > STOCK_CRON_STALE_MS);
    let note;
    if (missed) {
      // 定时器没在跑 —— 但库存**不一定**是旧的：v1.5.63 起云端有「按需自愈」接手。
      // 这里必须按实际状态说话，否则用户分不清「数据旧了」和「只是定时器坏了」。
      const ea = Number(ens.at) || 0;
      // 服务端写的 note 可能是「异常：document.get:fail…」这种原文，一律先过 humanError
      const enote = String(humanError(String(ens.note || ''), '') || '').slice(0, 30);
      if (ens.phase === 'running') {
        note = '⚠️ 定时同步未运行 · 正在按需补刷…';
      } else if (ea && ens.ok === true) {
        note = '⚠️ 定时同步未运行 · 已按需补刷（' + stockTimeText(Number(ens.updatedAt) || ea) + '）';
      } else if (ea && ens.ok === false) {
        note = '⚠️ 定时同步未运行 · 按需补刷失败' + (enote ? '：' + enote : '');
      } else {
        note = '⚠️ 定时同步未运行 · 已发起按需补刷';
      }
    } else if (phase === 'start') {
      // 只留下「开始」，没有对应的「完成」——函数跑到一半被掐断（最常见是超时）。
      // 不能笼统报「没在跑」：定时器明明在跑，去查触发器是白跑一趟，该改的是超时时间。
      note = '⚠️ 后台自动同步 ' + stockTimeText(at) + ' 开始后没跑完（疑似超时）';
    } else if (!ok) {
      // 跑了但失败（ERP 账号、网络、取数异常…）：必须说「失败」，不能只报时间。
      // 🚨 note 是云端原样写的（常带 document.get:fail 这类英文原文），必须过 humanError
      //    再上界面 —— 状态条只有一行，塞技术原文等于没告诉用户任何事。
      const why = String(humanError(String((cron && cron.note) || ''), '') || '').slice(0, 30);
      note = '⚠️ 后台自动同步 ' + stockTimeText(at) + ' 失败' + (why ? '：' + why : '');
    } else {
      note = '后台自动同步 ' + stockTimeText(at) + ' · 每小时';
    }
    const warn = missed || !ok || phase === 'start';
    const patch = {};
    if (at !== this.data.stockCronAt) patch.stockCronAt = at;
    if (warn !== this.data.stockCronBad) patch.stockCronBad = warn;
    if (note !== this.data.stockCronNote) patch.stockCronNote = note;
    // 按需补刷的痕迹也带上：点开弹窗要能说清「是没在跑，还是跑了但失败了」
    const ensSig = JSON.stringify(ens);
    if (ensSig !== this._stockEnsureSig) { this._stockEnsureSig = ensSig; patch.stockEnsure = ens; }
    return patch;
  },

  // 「旧到该提醒」只在白天判：8~19 点云端每小时刷，超过 90 分钟没动静就是真出问题。
  // 夜里（19 点后）云端本来就不跑，快照停在昨晚 19:00 是正常的 —— 不能拿橙色吓人。
  stockIsStale(ts) {
    if (!ts) return false;
    const h = new Date().getHours();
    if (h < STOCK_SYNC_HOUR_FROM || h > STOCK_SYNC_HOUR_TO) return false;
    return (Date.now() - Number(ts)) > 90 * 60 * 1000;
  },

  // 手动刷新库存：**后台静默跑**，界面不遮罩、可继续浏览商品，进度实时写在状态条上。
  //
  // 🚩 这里刻意不用 wx.showLoading({mask:true})：
  //   ① 拉 ERP 全量要 5~20 秒（云函数被客户端 3秒上限掐断过），遮罩那么久用户会以为死机；
  //   ② 现在改成「一次点一下、后台自己推进完」，遮罩没有任何必要，还会挡住状态条。
  //   用户要求「静默刷新、告诉我结果就行」——所以全程不弹遮罩、不打断操作。
  async refreshStock() {
    if (!this.data.canSeeStockNum || this._stockRefreshing) return;
    this._stockRefreshing = true;
    this.setData({
      stockRefreshing: true,
      stockProgress: '正在启动…',
      stockNote: ''
    });
    let out = null;
    try {
      out = await driveJob({
        type: 'stock',
        force: true,
        maxSteps: 30,
        onProgress: function (p) {
          // 🚨 只把**一句话**写上界面。原始报错（errCode / callid / trace / 文档链接）
          //   一律通过 p.log 收进 stockDetail，由状态条上的「详情」按需查看 ——
          //   v1.0.113 真机截图里那两屏红字就是把 progress 直接绑到界面上造成的。
          const d = {};
          if (p && p.progress) d.stockProgress = String(p.progress);
          if (p && p.log && p.log.length) d.stockDetail = p.log.slice(-8).join('\n');
          if (Object.keys(d).length) this.setData(d);
        }.bind(this)
      });
    } catch (e) {
      out = { ok: false, log: [humanError(e, '刷新异常')], errMsg: humanError(e, '刷新异常') };
    } finally {
      this._stockRefreshing = false;
      this.setData({ stockRefreshing: false, stockProgress: '' });
    }

    // 无论成功失败都重新读一次快照：过程中可能已经落库了
    await this.loadStock();
    const got = Object.keys(this.data.stockMap || {}).length;
    const log = (out && out.log) || [];

    // 🚩 结果一律「一句话 toast + 状态条写原因」，**不再弹大对话框**：
    //    用户反馈「一失败就糊一脸」。完整日志收进 stockDetail，想看再点状态条上的「详情」。
    if (out && out.ok) {
      if (out.skipped) {
        fb.info(log[0] || '库存仍新鲜，未重拉');
        return;
      }
      this.setData({ stockDetail: '' });
      fb.success('库存已同步 ' + got + ' 款');
      return;
    }
    if (out && out.needManual) {
      // 只有「必须人工介入」（如 ERP 账号被锁）才值得打断一次，且只说结论
      wx.showModal({
        title: '需要人工处理',
        content: (out.errMsg || '请检查 ERP 配置与账号状态'),
        showCancel: false
      });
      this.setData({ stockDetail: log.slice(-8).join('\n') || (out.errMsg || '') });
      return;
    }
    const brief = humanError(out && out.errMsg, '未知原因');
    // 「慢」和「失败」是两件事：接力任务被 3 秒上限掐断是常态，服务端往往还在跑。
    // 这种情况不该写成失败，否则用户会以为要重新点一次。文字只体现差别，状态条样式一致。
    this.setData({
      stockOk: got > 0,
      stockNote: got > 0 ? ('已更新 ' + got + ' 款；' + brief) : brief,
      stockDetail: log.slice(-8).join('\n') || brief
    });
    fb.info(got > 0 ? ('已更新 ' + got + ' 款') : (out && out.soft ? '后台仍在同步' : '同步未完成，可再点一次'), { duration: 2500 });
  },

  // 库存同步失败时，完整过程日志的查看入口（状态条上的「详情」）。
  // 日志平时不占地方，但排查「为什么没拉到」必须拿得到 —— 之前它只能从大弹窗里看到。
  showStockLog() {
    const d = this.data.stockDetail;
    if (!d) { fb.info('暂无详细日志'); return; }
    wx.showModal({
      title: '库存同步日志',
      content: d,
      showCancel: false,
      confirmText: '复制',
      success(r) {
        // 走 utils/clipboard：失败会自动重试 / 弹隐私授权，实在不行也会说明**为什么**失败
        if (r.confirm) copySimple(d, '日志已复制');
      }
    });
  },

  // 空状态里的「重新加载」：清空缓存 + 强制回源，数据刚变更（seed / 导入）后可手动拉最新商品
  reload() {
    invalidateProducts();
    this._setAll([]);
    this.setData({ loading: true, skeleton: true, products: [], mismatch: false });
    this.loadProducts().then(() => {
      fb.info('已重新加载 · ' + (this.data.build || ''));
    });
  },

  // ══════ v1.6.87：搜索输入 —— 打字永不被卡、不被清 ══════
  // v1.6.85 的毛病（真机反馈「输入容易被打断、内容会被清掉」）：
  //   onSearch 在 input 事件里**同步**跑整条搜索（全量过滤 + 排序 + 一次 products 的 setData）。
  //   input 事件每上一个字都触发，输入法一次上屏 4~6 个字 → 连续 4~6 次 100~300ms 的同步计算 +
  //   多次跨线程序列化 → 逻辑层 / 渲染层互相等，输入框被重置回旧值 → 输入被「清掉」、光标跳走。
  // v1.6.87 做法：
  //   ① onSearch **只做一件事**：把 keyword 写进 data（一次极小 setData）—— 让输入框回显即时跟上，
  //      不再在 input 回调里做任何搜索计算（永远不卡键盘）；
  //   ② 真正的过滤 / 排序放到 **渲染之后**（wx.nextTick / setTimeout 0）执行一次：
  //      「一拍一次」排队去重（同一帧多次 input 只算最后一次），永远不堆积；
  //   ③ 打字中（预览）过滤用 fastFilter（型号/名称/品牌子串，2000 条 < 1ms）+ topFromMemo（上次 top 续排，
  //      0 次补分）；连按多次也只在最后一帧算一次；
  //   ④ 键盘「搜索」键 / 失焦 → 走一次完整精确排序（filterHit + sortByMatchPriority）；
  //   ⑤ 停顿 260ms 不再重新排列表（删掉了 v1.6.85 的 commit 定时器 —— 它会在用户正在打字时再 setData 一次，
  //      这也是「被打断」的来源之一）。
  onSearch(e) {
    const v = (e && e.detail && e.detail.value) || '';
    this._kwInput = v;
    if (this.data.keyword !== v) this.setData({ keyword: v });
    this._scheduleSearchRender();
  },

  // 排版后执行一次搜索渲染（同一帧的多次输入只跑最后一次）
  _scheduleSearchRender() {
    if (this._searchRaf) return;
    const run = () => {
      this._searchRaf = null;
      // 离开产品栏（切到购物车/我的/AI）就不算
      if ((this.data.activeTab || 'index') !== 'index') return;
      const kw = (this.data.keyword || '').trim();
      if (!kw) { this._applySearchCommit(true); return; }
      const prev = (this.renderList || []).slice(0, (this.data.pageSize || 60) * 2);
      this._applySearchPreview(prev);
    };
    // 让渲染层先把输入框的 keyword 画出来（不阻塞输入），下一拍再算列表
    try {
      if (typeof wx !== 'undefined' && typeof wx.nextTick === 'function') {
        wx.nextTick(() => { if (!this._searchRaf) return; this._searchRaf = null; run(); });
        this._searchRaf = true;
        return;
      }
    } catch (e) { /* 走 setTimeout */ }
    this._searchRaf = setTimeout(run, 0);
  },

  // 「常搜」热度：把这次搜索命中的商品记一次被搜到。
  // 🚨 只上报**前 20 个**命中项；🚨 只上报商品 id：搜索词不出小程序（隐私）。
  reportSearchHit() {
    const kw = (this.data.keyword || '').trim();
    if (!kw) return;
    const list = this.renderList || [];
    if (!list.length) return;
    const ids = list.slice(0, 20).map((p) => p.id).filter(Boolean);
    if (ids.length) rank.mark(ids, 'search');
  },

  // 键盘「搜索」键：一次完整精确排序（不等任何东西）
  onSearchConfirm(e) {
    const v = (e && e.detail && e.detail.value != null) ? e.detail.value : this.data.keyword;
    if (this.data.keyword !== v) this.setData({ keyword: v });
    this._applySearchCommit(true);
    this.reportSearchHit();
  },

  // 输入框失焦：把预览态补成完整精确排序
  onSearchBlur() {
    this._applySearchCommit(true);
  },

  onClear() {
    this.setData({ keyword: '' });
    this._applySearchCommit(true);
  },

  // 长列表性能：首屏只渲前 pageSize 款，滚动到底再追加。一次性渲染上千个 product-card
  // 组件实例会白屏 + 滚动掉帧（商品变多后尤为明显）。
  // 🚨 v1.5.41 改成**真追加**：以前每次都 `_sliceForRender(n)` 重建前 n 条并整体 setData，
  //    滚到底 3000 条时等于每滚一次就传 3000 个对象（几百 KB 序列化），越滚越卡。
  //    现在只切新增的那一段 concat 上去，单次 setData 恒定 60 条。
  onReachBottom() {
    const full = this.renderList || [];
    const cur = this.data.products || [];
    const shown = cur.length;
    if (shown >= full.length) return;
    const PAGE = this.data.pageSize || 60;
    const next = this._sliceRange(shown, Math.min(full.length, shown + PAGE));
    if (!next.length) return;
    this.setData({ products: cur.concat(next) });
  },

  onCatTap(e) {
    const id = e.currentTarget.dataset.id;
    if (id === this.data.activeCat) return;
    // 本地切换：立刻出结果，无网络等待；列表同时回到顶部
    this.setData({ activeCat: id, listTop: this.data.listTop === 0 ? 0.01 : 0 });
    this.applyFilter();
  },

  /* ===== 品牌横列 ===== */
  // 品牌展示信息（logo 颜色 / 简介）：**只认云端配置 brandMeta**，代码里不再有品牌常量。
  // 异步拉、不阻塞列表：回来后重建一次品牌条即可。
  async loadBrandMeta() {
    // v1.5.162：冷启动（还没成功拉到过品牌元数据）先标记「未就绪」，buildBrands 在就绪前不渲染，
    // 杜绝首帧用 BRAND_STYLE 预设简介 + 预设蓝色块冒充「老版本/老LOGO」再被上传数据覆盖的闪现。
    // 已经拉到过（切 tab 回来 / 二次 onShow）则保留上次的真实数据继续显示，后台刷新完再重建，
    // 避免品牌条「先空一下再回来」的二次闪动。
    if (typeof this._brandMetaReady !== 'boolean') this._brandMetaReady = false;
    try {
      // v1.8.155：先读本地缓存（1 天有效；管理员保存品牌配置时清缓存）→ 命中就不打 brandMeta
      let res = metaCache.get('brandMeta');
      if (!res || !Array.isArray(res.items)) {
        res = await callFunction('brandMeta', { action: 'get' });
        if (res && res.success !== false && Array.isArray(res.items)) metaCache.put('brandMeta', res);
      }
      if (res && res.success !== false && Array.isArray(res.items)) {
        const map = {};
        (res.items || []).forEach(function (m) {
          if (m && m.name) map[m.name] = { color: m.color, intro: m.intro, logo: m.logo || '', logoW: Number(m.logoW) || 0, logoH: Number(m.logoH) || 0 };
        });
        this._brandMeta = map;
        // 横列顺序 = items 的**数组顺序**（管理员在「品牌管理 → 排序」里定的）。
        // 🚨 显式存一份名字数组，不靠 Object.keys(map) 的枚举顺序：品牌名若是纯数字串（"123"），
        //    JS 对象会把数字型键按数值升序枚举 —— 管理员排好的顺序会被静默打乱。
        this._brandOrder = (res.items || []).filter(function (m) { return m && m.name; }).map(function (m) { return m.name; });
        // 「已隐藏的品牌」：管理员在品牌管理里删掉的品牌名。
        // ⚠️ 以前它叫 deleted，存在的理由是压制代码里的 BRANDS 常量；现在代码里没有品牌了，
        //    它只剩一个正经用途 —— 某个品牌**还有商品**、但管理员不想让它在横列出现时，用它挡住。
        //    商品把品牌带回来这件事本身是对的，能挡住它的只有这份显式的隐藏名单。
        this._brandHidden = Array.isArray(res.deleted) ? res.deleted.filter(Boolean) : [];
        // 🚨 v1.5.53：LOGO 不再让 <image> 直连 cloud:// fileID。用户端弱网首屏几十张商品图
        //    和 LOGO 一起并发换链，LOGO 这种小图偶发失败一次就永久变色块（v1.5.52 重试也不够，
        //    实测仍持续失败）。改为主动统一换「带签名的临时 https 链接」再渲染 —— 走普通
        //    https 图片加载路径，与商品图的 fileID 直显彻底分开；换链失败的品牌保留原 fileID
        //    交给 <image> 直显 + onBrandLogoErr 重试兜底，绝不因为换链挂掉而丢 LOGO。
        await this.resolveLogoUrls(map);
      }
    } catch (e) { /* 云函数不可用时用商品自带的品牌兜底，不打断首页 */ }
    finally {
      // v1.5.162：成功/失败都标记就绪 —— 失败时按商品兜底品牌渲染，但绝不显示本地预设简介/配色。
      this._brandMetaReady = true;
      this.buildBrands();
    }
  },

  // 把品牌 LOGO 的 cloud:// fileID 批量换成临时 https 直链（最多 50 个/次，超出分片）。
  // 只动 map（_brandMeta 的引用），buildBrands 拿到的已是直链；成功项替换、失败项原样保留。
  async resolveLogoUrls(map) {
    const names = Object.keys(map).filter(function (n) {
      return map[n].logo && map[n].logo.indexOf('cloud://') === 0;
    });
    if (!names.length) return;
    for (let i = 0; i < names.length; i += 50) {
      const part = names.slice(i, i + 50);
      try {
        const r = await new Promise(function (resolve, reject) {
          wx.cloud.getTempFileURL({
            fileList: part.map(function (n) { return map[n].logo; }),
            success: resolve,
            fail: reject
          });
        });
        const list = (r && r.fileList) || [];
        // getTempFileURL 返回的 fileList 与传入顺序一一对应（官方保证）
        list.forEach(function (f, idx) {
          const n = part[idx];
          if (f && f.status === 0 && f.tempFileURL) map[n].logo = f.tempFileURL;
          else console.warn('[品牌LOGO] 换链失败，保留 fileID 直显兜底：', n, f && f.status, f && f.errMsg);
          // status!==0（文件不存在/无权限）：保留 cloud://，image 直显失败后走 logoErr 重试
        });
      } catch (e) { console.warn('[品牌LOGO] getTempFileURL 调用失败（本片保留 fileID）：', part.join(','), e && e.errMsg || e); }
    }
  },

  // 从已载入商品统计每个品牌的款数，并建立「类别 → 品牌」映射
  //（预设类别另有前缀兜底；导入的自定义类别靠商品自带 brand 补齐）。
  // ══════ v1.6.85：品牌条不再跟着每次搜索重算 + setData ══════
  //  搜索只改「商品列表」，品牌条（名称/计数/选中态/简介）根本没变 ——
  //  以前每次搜索都要遍历全量商品统计品牌、重建 brands 数组、再 setData 一次：
  //  与 products 的 setData 叠加 = 每次按键两次跨线程写 + 一次全量统计，真机就是「慢半拍」。
  //  现在：签名（商品数 + 品牌集合 + 选中态 + 元数据就绪）没变 → 直接返回 null（不 setData）。
  //  只有商品/品牌/选中态真的变了（force 或签名变）才重建并返回 { brands, brandSelCount }。
  _brandPatch(force) {
    // v1.5.162：品牌元数据未就绪时不渲染（不闪出预设简介/色块）
    if (!this._brandMetaReady) return;
    const all = this.all || [];
    const sel = this.data.brandFilters || [];
    const _bset = {};
    for (let i = 0; i < all.length; i++) { const b = all[i] && all[i].brand; if (b) _bset[b] = 1; }
    const _sig = all.length + '|' + (this.data.brandMetaReadyToken || '1') + '|' + sel.join(',') + '|' + Object.keys(_bset).sort().join(',');
    if (!force && this._brandSig === _sig) return null;
    this._brandSig = _sig;
    const catBrand = {};
    const counts = {};
    for (let i = 0; i < all.length; i++) {
      const p = all[i];
      const b = p.brand || catBrandById(p.categoryId);
      if (!b) continue;
      if (p.categoryId && !catBrand[p.categoryId]) catBrand[p.categoryId] = b;
      counts[b] = (counts[b] || 0) + 1;
    }
    this._catBrand = catBrand;
    const cloudMeta = this._brandMeta || {};
    const hidden = this._brandHidden || [];
    const names = [];
    (this._brandOrder || []).forEach(function (b) { if (hidden.indexOf(b) < 0 && names.indexOf(b) < 0) names.push(b); });
    Object.keys(cloudMeta).forEach(function (b) { if (hidden.indexOf(b) < 0 && names.indexOf(b) < 0) names.push(b); });
    Object.keys(counts).forEach(function (b) { if (hidden.indexOf(b) < 0 && names.indexOf(b) < 0) names.push(b); });
    const self = this;
    (this._cats || []).forEach(function (c) {
      const b = self.catBrandResolved(c);
      if (b && hidden.indexOf(b) < 0 && names.indexOf(b) < 0) names.push(b);
    });
    const selArr = this.data.brandFilters || [];
    const DEFAULT_INTRO = '综合产品系列';
    const brands = names.map(function (b) {
      const cloud = cloudMeta[b] || {};
      const intro = (cloud.intro && String(cloud.intro).trim()) || DEFAULT_INTRO;
      const color = cloud.color || '#6B7280';
      const logoArr = (cloud.logoW > 0 && cloud.logoH > 0) ? (cloud.logoW / cloud.logoH) : 2;
      const logoBoxW = cloud.logo ? Math.max(40, Math.min(132, Math.round(40 * logoArr))) : 0;
      return {
        name: b,
        mark: (b || '?').slice(0, 1),
        color: color,
        intro: intro,
        logo: cloud.logo || '',
        logoBoxW: logoBoxW,
        count: counts[b] || 0,
        on: selArr.indexOf(b) >= 0
      };
    });
    const logoCnt = brands.filter(function (b) { return b.logo; }).length;
    console.log('[品牌LOGO] v1.5.54 构建品牌条：' + brands.length + ' 个品牌，' + logoCnt + ' 个带 LOGO');
    return { brands: brands, brandSelCount: selArr.length };
  },

  // 兼容旧调用口径：buildBrands() 内部仍然 setData（仅在真变了时）
  buildBrands(force) {
    // v1.5.162：品牌元数据未就绪时不渲染（与 _brandPatch 同一闸门，旧入口保留）
    if (!this._brandMetaReady) return null;
    const patch = this._brandPatch(force);
    if (patch) this.setData(patch);
    return patch;
  },

  // 品牌 LOGO 加载失败（fileID 失效 / 换环境后文件没了 / 弱网首屏并发加载失败）：
  // 退回「首字色块 + 品牌名」，不这么做的话横列上就是一张空白卡。
  // 🚨 一次失败就永久退回的话，弱网冷启动时 LOGO 偶发失败一次，整个会话都只剩色块
  //    （管理员端后开页面网络已稳所以能显示，表现为「两端不一致」）。
  //    策略：第一次失败先退色块，2 秒后自动重建 <image> 重试一次；再失败才认命。
  onBrandLogoErr(e) {
    const name = e.currentTarget.dataset.name;
    if (!name) return;
    const fails = (this._logoFails = this._logoFails || {});
    fails[name] = (fails[name] || 0) + 1;
    const setErr = (on) => {
      const brands = (this.data.brands || []).map(function (b) {
        return b.name === name ? Object.assign({}, b, { logoErr: on }) : b;
      });
      this.setData({ brands: brands });
    };
    setErr(true);
    if (fails[name] === 1) {
      this._logoRetryT = this._logoRetryT || {};
      clearTimeout(this._logoRetryT[name]);
      this._logoRetryT[name] = setTimeout(() => {
        // 期间已被重建（buildBrands 会清 logoErr）或二次失败过：不再重试
        if (!this._logoFails || this._logoFails[name] !== 1) return;
        setErr(false);
      }, 2000);
    }
  },

  // 品牌限定提示文案：只有「选了品牌」且「正在搜索」时才需要说这句话。
  // 目的是让用户明确知道搜索被限定在哪个范围里，而不是去猜品牌筛选为什么"好像没生效"。
  buildScopeText() {
    const sel = this.data.brandFilters || [];
    const kw = (this.data.keyword || '').trim();
    if (!sel.length || !kw) { if (this.data.scopeText) this.setData({ scopeText: '' }); return; }
    const who = sel.length === 1 ? sel[0] : ('所选 ' + sel.length + ' 个品牌');
    const text = '在 ' + who + ' 内搜索「' + kw + '」';
    if (this.data.scopeText !== text) this.setData({ scopeText: text });
  },

  // 类别归属解析（健壮性）：优先用类别自带的 brand，其次用「商品引用的 brand」反推
  //（早期测试数据可能丢了 brand 字段，但商品天然带 brand，凭它也能归对品牌），
  // 最后才用 id 前缀兜底。保证「点品牌 → 该品牌类别出现」始终成立。
  catBrandResolved(cat) {
    if (cat && cat.brand) return cat.brand;
    const id = (cat && cat.id) || '';
    const fromProd = this._catBrand && this._catBrand[id];
    if (fromProd) return fromProd;
    return catBrandById(id);
  },

  // 类别源统一入口：_cats 优先；内置类别常量已移除，为空就返回 []。
  _catSrc() {
    return (this._cats && this._cats.length) ? this._cats : [];
  },

  // 选中品牌下的类别列表：多选取**并集**（空选 = 全量类别）。
  // 类别源只认云端 categoryMeta（含动态新增品牌的类别）；
  // 归属判断兼顾问商品引用的 brand（见 catBrandResolved），不再只信类别自带的 brand。
  catsForBrand(sel) {
    const src = this._catSrc();
    const list = Array.isArray(sel) ? sel : (sel ? [sel] : []);
    if (!list.length) return src;
    const self = this;
    return src.filter(function (c) {
      return list.indexOf(self.catBrandResolved(c)) >= 0;
    });
  },

  // 计算「当前选中品牌 → 左侧类别视图」，并给出诊断信息。
  // 健壮性：选中某品牌却一个类别都没有 → 只显示干净的空列表（不要再把别的品牌的类别塞进来，
  // 那会让用户误以为「点锐捷却出现了力锐斯的类别」、以为数据错乱）。
  // 浏览（经销商/工程商/访客）视图：隐藏「没有任何商品」的类别，避免把空货架
  // （如尚未导入商品的 家用/易光/服务 等）摆给客户看，造成「传错类别」的错觉。
  // 管理视图（管理员且非经销商视角）仍显示全量类别，便于管理。
  isBrowseMode() {
    let viewAs = '';
    try { viewAs = (typeof getViewAs === 'function') ? getViewAs() : ''; } catch (e) { viewAs = ''; }
    if (viewAs === 'dealer') return true;
    try { return !isAdmin(); } catch (e) { return true; }
  },

  // 统计当前已载入商品实际覆盖到的类别 id（空货架判定用）
  buildCatHasProduct() {
    const has = {};
    (this.all || []).forEach(function (p) { if (p && p.categoryId) has[p.categoryId] = 1; });
    return has;
  },

  catViewFor(sel) {
    // 兜底：_cats 若因任何原因成了空数组，绝不能让左栏变空白 —— 退回预设常量（排除已删除的）。
    const src = this._catSrc();
    const list = Array.isArray(sel) ? sel : (sel ? [sel] : []);
    let cats = list.length ? this.catsForBrand(list) : src;
    if (this.isBrowseMode()) {
      const has = this._catHasProduct || {};
      // 「未分类」桶永远保留：里面的商品（非规范 categoryId）也是真实商品，绝不能因浏览视图隐藏空货架而消失
      cats = cats.filter(function (c) { return c.id === UNCAT_ID || has[c.id]; });
    }
    // 侧栏「暂未配置类别…」提示已按需求移除：选中品牌但无类别时只显示空列表。
    let activeCat = this.data.activeCat;
    if (activeCat !== '' && !cats.some(function (c) { return c.id === activeCat; })) {
      activeCat = cats.length ? cats[0].id : '';
    }
    return { cats: cats, activeCat: activeCat };
  },

  // 底部诊断文案：云端目录共 N 个类别、覆盖哪些品牌，外加「当前身份拿到哪几档价」。
  // 一眼看出「测试品牌到底在不在目录里」，以及工程商/经销商有没有真正拿到价目权限
  // （掉权限时会显示成「访客·零售」，与管理员的「管理员·零售/成本/经销」明显不同）。
  catDiagText() {
    const del = this._deletedCatIds || [];
    const src = this._catSrc();
    const brands = {};
    src.forEach(function (c) { const b = c.brand || ''; if (b) brands[b] = 1; });
    const names = Object.keys(brands);
    const ROLE_CN = { visitor: '访客', wholesaler: '工程商', dealer: '经销商', admin: '管理员' };
    let who = '';
    try {
      const g = (getApp() && getApp().globalData) || {};
      const role = g.role || 'visitor';
      const a = g.pricesAuthorized || {};
      const tiers = ['零售'];
      if (a.wholesale) tiers.push('成本');
      if (a.dealer) tiers.push('经销');
      who = ' · ' + (ROLE_CN[role] || role) + '·' + tiers.join('/');
    } catch (e) { /* 启动早期 globalData 未就绪：忽略身份段 */ }
    // 带上构建版本号：客户与管理员跑的是不是同一个包，看这一行就能一锤定音
    //（版本旧 → 目录类数/品牌也会是旧的，不用再靠猜）。
    // 「已删 N 类」是删除是否真正生效的唯一可见凭证：若这里长期显示 0，
    // 说明 categoryMeta 云函数没返回 deleted（云函数未部署 / 旧版），删除只在本机内存里生效。
    return 'v' + (this.data.build || '') + ' · 目录 ' + src.length + ' 类 · 已删 ' + del.length + ' 类 · 品牌：'
      + (names.length ? names.join('、') : '（空）') + who;
  },

  // 类别体系：云端 categoryMeta（管理员可动态新增品牌+类别）与本地预设常量（锐捷/胜为 17 类）**合并**，
  // 而不是二选一替换——否则云端一旦有了「别的品牌」类别，就会把预设的锐捷/胜为类别整组顶掉，
  // 表现为「点锐捷/胜为看不到类别」（这正是 v1.0.91 之前反复出现的 bug）。
  // 合并规则：按 id 唯一，预设常量打底、云端同名覆盖（万一管理员在云端编辑过预设类别则取云端最新）。
  // 只发请求、不做合并：让 loadProducts 能在等登录/商品的同时就把它发出去。
  // 失败一律返回空集合 —— 类别有本地兜底，绝不因为这一个请求把首页打断。
  async fetchCategoryMeta() {
    // v1.8.155：改为本地缓存 1 天（metaCache）。管理员在商品管理里保存类别时主动清缓存 →
    //   回到首页立刻看到最新类别，不靠短 TTL 赌；普通用户也不再每次冷启动都拉一次 categoryMeta。
    const cached = metaCache.get('categoryMeta');
    if (cached && Array.isArray(cached.cats)) return cached;
    try {
      const res = await callFunction('categoryMeta', { action: 'get' });
      const ok = res && res.success !== false;
      const out = {
        cats: (ok && Array.isArray(res.items)) ? (res.items || []) : [],
        deleted: (res && Array.isArray(res.deleted)) ? res.deleted.filter(Boolean) : []
      };
      if (ok) metaCache.put('categoryMeta', out);
      return out;
    } catch (e) {
      return { cats: [], deleted: [] };
    }
  },

  async loadCategories(metaPromise) {
    let cloudCats = [];
    let deletedCats = [];
    if (metaPromise) {
      const meta = await metaPromise;
      cloudCats = (meta && meta.cats) || [];
      deletedCats = ((meta && meta.deleted) || []).slice();
    } else {
      try {
        const res = await callFunction('categoryMeta', { action: 'get' });
        cloudCats = (res && res.success !== false && Array.isArray(res.items)) ? (res.items || []) : [];
        deletedCats = (res && Array.isArray(res.deleted)) ? res.deleted.filter(Boolean) : [];
      } catch (e) {
        cloudCats = []; // 云函数不可用：保持本地兜底，不打断首页
      }
    }
    // 🚨 删除即彻底：云端 deleted 与本地记录取**并集**。
    //    categoryMeta.get 在读取异常（文档不存在等）时会静默返回 deleted:[]，
    //    若只看云端，管理员已删除的类别会在首页「复活」。本地这份是删除时同步写下的，
    //    两边并集才能保证「删了就彻底消失，首页与管理页一致」。
    try {
      const local = wx.getStorageSync('catDeletedLocal') || [];
      if (Array.isArray(local) && local.length) {
        const all = {};
        deletedCats.forEach(function (d) { if (d) all[d] = 1; });
        local.forEach(function (d) { if (d) all[d] = 1; });
        deletedCats = Object.keys(all);
      }
    } catch (e) { /* 读不到本地记录就只按云端，不影响主流程 */ }
    const del = {};
    // 「未分类」是自动归集桶（虚拟 id），不是可删除的类别：历史版本曾误写进 deleted，一律剔除
    deletedCats = deletedCats.filter(function (d) { return d && d !== UNCAT_ID; });
    deletedCats.forEach(function (d) { if (d) del[d] = 1; });
    // 类别体系（v1.1.6 起内置常量已清空）：云端 categoryMeta 是唯一来源，
    // 被管理员删除过的类别（deleted，云端 ∪ 本地并集）一律跳过，否则已删类别会重新出现。
    const byId = {};
    cloudCats.forEach(function (c) { if (c && c.id && !del[c.id]) byId[c.id] = c; });
    // 🚨 无类别 / 类别已被管理员删除（del[id]）/ 不在当前有效类别表（byId：云端 − 已删）
    //    三类一律计入「未分类」桶，**绝不跳过**。跳过会让「类别删了、商品还挂着它」的商品
    //    失去侧栏入口（按类别永远选不到），表现为「商品凭空少了」。
    //    🚨 判定必须用 byId（有效表）而不是写死的常量清单：v1.1.6 前这里用常量判定，
    //    管理员新建的自定义类别不在常量里 → 493 款商品全被算进未分类（显示 493），
    //    而 applyFilter 的筛选用有效表 → 点进去为空。两边现在同走 byId，永不打架。
    let uncat = 0;
    (this.all || []).forEach(function (p) {
      const id = p && p.categoryId;
      if (!id || del[id] || !byId[id]) { uncat++; return; }
    });
    const cats = sortCatsByOrd(normCats(Object.keys(byId).map(function (k) { return byId[k]; })));
    if (uncat > 0) cats.push({ id: UNCAT_ID, name: '未分类 (' + uncat + ')', icon: '🗂', brand: '', ord: 0 });
    this._cats = cats;
    this._deletedCatIds = deletedCats;
    // 类别名缓存：购物车 / 搜索等无页面上下文的地方查类别名用（内置常量已清空，见 constants.js）
    writeCatNameMap(cats);
    // 统计「有商品的类别」，浏览视图据此隐藏空货架（见 catViewFor）
    this._catHasProduct = this.buildCatHasProduct();
    // 先按当前商品重建「类别→品牌」映射（this._catBrand），让早期测试数据（类别丢了 brand）
    // 也能凭商品的 brand 把类别归到正确品牌下，再据此算可见类别 + 校正选中类目。
    this.buildBrands(true);
    const view = this.catViewFor(this.data.brandFilters || []);
    this.setData({
      categories: view.cats,
      activeCat: view.activeCat,
      catDiag: this.catDiagText()
    });
    this.applyFilter();
  },

  // 品牌下拉：展开 / 收起 / 清空 + 跟手拖拽（v1.5.87 整框下拉；v1.5.97 位置跟随手指）。
  // 面板里的多选仍走 onBrandTap：改选后背后列表立即筛选，品牌会越来越多也不怕横排溢出。
  // 动效模型（v1.5.97）：面板位移/透明度全部走内联 style + CSS transition ——
  //   拖动中 brandDragging=true 关掉过渡（位置实时跟手）；松手后关掉 dragging，
  //   过渡接管把面板弹回展开位（0/1）或缩回上沿（-16/0）再卸载。三个收起入口
  //   （点箭头 / 上滑 / 点遮罩）与点按展开都复用同一套 settle 动画。
  // 把手（.bd-handle，DOM 上排在面板之后）：收起态点击 = 展开；展开后被面板推到卡片最底部，
  // 只响应上滑收起（点击直接 return），不再夹在品牌条和面板之间（v1.5.127）
  onBrandHandleTap() {
    if (this.data.brandDropOpen || this.data.brandDropClosing) return;
    if (this._brandSwipeT && Date.now() - this._brandSwipeT < 350) return;
    this._openPanelAnimated();
  },
  toggleBrandDrop() {
    // 刚在品牌栏上滑收起的 350ms 内，忽略手势尾部的 tap，避免收起后立刻又被点开
    if (this._brandSwipeT && Date.now() - this._brandSwipeT < 350) return;
    if (this.data.brandDropOpen) { this.closeBrandDrop(); return; }
    this._openPanelAnimated();
  },
  _openPanelAnimated() {
    if (this._bdCloseT) { clearTimeout(this._bdCloseT); this._bdCloseT = null; }
    // v1.5.119：先按实际面板内容高度测量，不再用固定 860rpx（远高于内容，会出现「拉了没反应」的死区）
    this._bdFullH = 0;
    // 首帧揭示高度 0（透明），下一拍过渡到实测全高 —— 卡片底部平滑向下长出，顶部不动
    this.setData({ brandDropOpen: true, brandDropClosing: false, brandDragging: false, brandReveal: 0, brandDragO: 0 });
    wx.nextTick(() => {
      if (!this.data.brandDropOpen || this.data.brandDragging) return;
      this._measureBdFull((full) => {
        if (this.data.brandDropOpen && !this.data.brandDragging) this.setData({ brandReveal: full, brandDragO: 1 });
      });
    });
  },
  // 实测展开面板真实高度（rpx）：品牌数量不同、网格行数不同，固定上限会导致跟手/结算失准。
  _measureBdFull(cb) {
    this.createSelectorQuery().select('.bd-panel').boundingClientRect((rect) => {
      if (rect && rect.height > 0) this._bdFullH = Math.max(160, brandPxToRpx(rect.height));
      if (cb) cb(this._bdFullH || 700);
    }).exec();
  },
  _bdFull() {
    return this._bdFullH || Number(this.data.brandReveal) || 600;
  },
  closeBrandDrop() {
    if (!this.data.brandDropOpen && !this.data.brandDropClosing) return;
    if (this._bdCloseT) clearTimeout(this._bdCloseT);
    // 从当前揭示高度继续向上缩回（拖到一半松手也从此处出发，不跳变）+ 淡出，播完卸载
    const h = Math.max(0, Number(this.data.brandReveal) || 0);
    this.setData({ brandDropOpen: false, brandDropClosing: true, brandDragging: false, brandReveal: 0, brandDragO: 0 });
    this._bdCloseT = setTimeout(() => {
      this._bdCloseT = null;
      if (this.data.brandDropClosing) this.setData({ brandDropClosing: false, brandReveal: 0, brandDragO: 0 });
    }, 300);
    return h;
  },
  // 松手结算（上滑收起）：不是非得拖过半屏 —— 快速上滑甩一下直接收起；
  // 慢速拖动则按「剩余高度」决定：仍超过一半才弹回全开，否则缩回卸载。
  _settlePanelDrag(vy) {
    const h = Number(this.data.brandReveal) || 0;
    const o = Number(this.data.brandDragO) || 0;
    const v = Number(vy) || 0;
    const full = Math.max(this._bdFullH || 0, h, 160);
    // 惯性外推 140ms（px/ms → rpx）
    const projected = h + brandPxToRpx(v * 140);
    // 上滑收起判定放宽（v1.5.121）：不需要快甩 —— 速度阈值从 -0.28 降到 -0.10 px/ms，
    // 慢慢往上拖一小段（只要确实往上移动了）松手也会收起；慢速拖动时，剩余高度跌破 65% 即收起。
    const flingClose = v <= -0.10 && h < full * 0.97;
    if (!flingClose && projected > full * 0.65 && o > 0.4) {
      this.setData({ brandDragging: false, brandReveal: full, brandDragO: 1 });
      return;
    }
    if (this._bdCloseT) clearTimeout(this._bdCloseT);
    this.setData({ brandDropOpen: false, brandDropClosing: true, brandDragging: false, brandReveal: 0, brandDragO: 0 });
    this._bdCloseT = setTimeout(() => {
      this._bdCloseT = null;
      if (this.data.brandDropClosing) this.setData({ brandDropClosing: false, brandReveal: 0, brandDragO: 0 });
    }, 300);
  },
  clearBrands() {
    if (!this.data.brandSelCount) return;
    this.onBrandTap({ currentTarget: { dataset: { name: '' } } });
  },
  // 品牌栏/下拉把手手势（v1.5.116 重做，v1.5.118 补上滑收起）：**品牌卡顶部固定不动**，只有卡片底部
  // 随手指往下「长出」面板；面板展开后在同一品牌栏上向上滑，则卡片底部往回缩 + 渐隐。
  // 松手按「位置 + 惯性」结算 —— 过半弹全开，不过半缩回。横滑浏览品牌条仍走原方向判据，不会误触发。
  onBrandTouchStart(e) {
    const t = (e.touches && e.touches[0]) || null;
    if (!t) return;
    // 面板已展开 → 品牌栏上的竖向上滑用来收起；未展开 → 下滑展开
    const closing = !!(this.data.brandDropOpen && !this.data.brandDropClosing);
    this._brandPull = { x: t.clientX, y: t.clientY, opened: false, closing, active: false, lastY: t.clientY, lastT: Date.now(), vy: 0 };
  },
  onBrandTouchMove(e) {
    const s = this._brandPull;
    if (!s) return;
    const t = (e.touches && e.touches[0]) || null;
    if (!t) return;
    const dy = t.clientY - s.y;
    const dx = t.clientX - s.x;
    // 方向分流：横滑始终留给品牌条横向滚动 —— 只有明显竖向位移才接管为展开/收起
    if (s.closing) {
      if (!s.active) {
        if (!this.data.brandDropOpen || this.data.brandDropClosing) return;
        if (dy >= 0) return; // 只处理上滑
        if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx) * 1.2) {
          s.active = true;
          this.setData({ brandDragging: true });
        } else return;
      }
      const nowT = Date.now();
      const dt = nowT - s.lastT;
      if (dt > 0 && dt < 200) s.vy = 0.7 * s.vy + 0.3 * ((t.clientY - s.lastY) / dt);
      s.lastY = t.clientY; s.lastT = nowT;
      // 跟手上收：顶部固定，卡片底部往回缩 + 渐隐（起点=实测全高，手指一滑立刻跟手）
      const upRpx = Math.min(0, brandPxToRpx(dy + 8));
      const h = Math.max(0, this._bdFull() + upRpx);
      this.setData({ brandReveal: h, brandDragO: Math.max(0, Math.min(1, h / 120)) });
      return;
    }
    if (!s.opened) {
      if (this.data.brandDropOpen || this.data.brandDropClosing) return;
      if (Math.abs(dx) > Math.abs(dy)) return; // 横滑浏览品牌条，不展开
      if (dy > 8 && dy > Math.abs(dx) * 1.4) {
        s.opened = true;
        // 立即挂上面板（揭示高度 0），后续跟手把卡片底部往下长；同时实测全高，用于拖动上限与松手结算
        this.setData({ brandDropOpen: true, brandDropClosing: false, brandDragging: true, brandReveal: 0, brandDragO: 0 });
        this._measureBdFull();
      }
      return;
    }
    // 速度采样（px/ms）：松手结算用「位置 + 惯性外推」
    const nowT = Date.now();
    const dt = nowT - s.lastT;
    if (dt > 0 && dt < 120) s.vy = 0.7 * s.vy + 0.3 * ((t.clientY - s.lastY) / dt); // 轻平滑
    s.lastY = t.clientY; s.lastT = nowT;
    // 底部跟手：8rpx 起算，最多揭示到实测全高（拉满即止，不拖出空白卡底）
    const raw = Math.max(0, brandPxToRpx(dy - 8));
    const h = this._bdFullH ? Math.min(this._bdFullH, raw) : raw;
    this.setData({ brandReveal: h, brandDragO: Math.min(1, h / 120) });
  },
  onBrandTouchEnd() {
    const s = this._brandPull;
    this._brandPull = null;
    if (!s) return;
    if (s.closing) {
      if (!s.active) return;
      // 刚上滑收起过，短时间内忽略品牌栏的 bindtap，避免同一次手势把面板又点开
      this._brandSwipeT = Date.now();
      this._settlePanelDrag(s.vy);
      return;
    }
    if (!s.opened) return;
    const h = Number(this.data.brandReveal) || 0;
    const full = Math.max(this._bdFullH || 0, h, 160);
    // 惯性外推 140ms：快甩一下即使位移不大也能送卡（速度 px/ms → rpx）
    const projected = h + brandPxToRpx((s.vy || 0) * 140);
    const pass = projected >= full * 0.45 && h >= full * 0.2;
    this.setData({ brandDragging: false, brandReveal: pass ? full : 0, brandDragO: pass ? 1 : 0 });
    this._brandSwipeT = Date.now();
    if (pass) return; // 过半：过渡补到全开
    // 不过半：缩回后卸载
    if (this._bdCloseT) clearTimeout(this._bdCloseT);
    this._bdCloseT = setTimeout(() => {
      this._bdCloseT = null;
      if (this.data.brandDropOpen) this.setData({ brandDropOpen: false, brandDropClosing: false });
    }, 300);
  },
  // 面板展开后：底部（按钮条 .bd-foot）上滑 → 面板实时跟手指上移 + 渐隐。
  // 单击这些区域不触发任何收起（只有 touchmove 位移超过阈值才进入 active）。
  // v1.5.127：「上滑收起」箭头与热区随 .bd-handle 移到面板 DOM 之后 → 展开时就在卡片最底部，
  // 其上的上滑走 onBrandTouch*（closing 分支），与这里同一套结算 _settlePanelDrag。
  // 🚨 只由 foot / up 两处绑定：中间 .bd-scroll 是纵向滚动区，若把手势绑在 .bd-panel 上，
  //    滚动品牌网格的上滑会冒泡到这里，被误判成收起面板（用户实测的上滑 Bug）。
  onBrandPanelTouchStart(e) {
    const t = (e.touches && e.touches[0]) || null;
    if (!t) return;
    this._brandPanelPull = { x: t.clientX, y: t.clientY, active: false, lastY: t.clientY, lastT: Date.now(), vy: 0 };
  },
  onBrandPanelTouchMove(e) {
    const s = this._brandPanelPull;
    if (!s) return;
    const t = (e.touches && e.touches[0]) || null;
    if (!t) return;
    const dy = t.clientY - s.y;
    const dx = t.clientX - s.x;
    if (!s.active) {
      if (!this.data.brandDropOpen || this.data.brandDropClosing) return;
      if (dy >= 0) return; // 只处理上滑
      if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx) * 1.2) {
        s.active = true;
        this.setData({ brandDragging: true });
      }
      return;
    }
    // 速度采样（与品牌栏上滑同一套口径）
    const nowT = Date.now();
    const dt = nowT - s.lastT;
    if (dt > 0 && dt < 200) s.vy = 0.7 * s.vy + 0.3 * ((t.clientY - s.lastY) / dt);
    s.lastY = t.clientY; s.lastT = nowT;
    // 跟手：卡片底部往回收（揭示高度递减）+ 渐隐（~120rpx 渐没），顶部始终不动
    const upRpx = Math.min(0, brandPxToRpx(dy + 8));
    const h = Math.max(0, this._bdFull() + upRpx);
    this.setData({ brandReveal: h, brandDragO: Math.max(0, Math.min(1, h / 120)) });
  },
  onBrandPanelTouchEnd() {
    const s = this._brandPanelPull;
    this._brandPanelPull = null;
    if (s && s.active) this._settlePanelDrag(s.vy); // 松手按速度 + 停留位置决定弹回或缩回
  },

  // 点品牌项：**多选**。已选中的再点一次 = 取消；data-name 为空 = 清空选择还原全量。
  // 左侧类别随选择取并集，并自动落到一个仍在选择范围内的类别。
  onBrandTap(e) {
    const name = e.currentTarget.dataset.name || '';
    let sel = (this.data.brandFilters || []).slice();
    if (!name) {
      sel = [];
    } else {
      const i = sel.indexOf(name);
      if (i >= 0) sel.splice(i, 1); else sel.push(name);
    }
    const view = this.catViewFor(sel);
    this.setData({
      brandFilters: sel,
      categories: view.cats,
      activeCat: view.activeCat,
      catDiag: this.catDiagText(),
      listTop: this.data.listTop === 0 ? 0.01 : 0
    });
    this.applyFilter();
  },

  goDetail(e) {
    // 兜底守卫：只有组件自定义事件（带 id）才跳转。
    // 万一将来又出现原生 tap 冒泡之类的意外，也不至于跳出一个「商品不存在」的空页面。
    const id = e && e.detail && e.detail.id;
    if (!id) return;
    // 🚨 统一跳「商品详情」，管理员也不例外：
    //    以前管理员点首页商品卡会被直接带去「商品管理 → 编辑页」，导致同一个型号
    //    在首页点进编辑、在购物车点进详情 —— 两个入口两个页面，管理员自己都容易懵。
    //    现在一律进详情，管理员在详情页顶部仍有「编辑」入口（detail.wxml 的 edit-bar），
    //    想看规格 / 加购 / 改价都能从这页走，动线唯一。
    wx.navigateTo({ url: '/pages/product/detail?id=' + id });
  },

  /* ══════════════ 首页运营弹窗（v1.5.24）══════════════
     时机三件套：
       ① 首屏商品渲染完之后再弹（弹窗抢在列表前面，用户会以为页面卡了）；
       ② 再等 800ms，让图片有机会先解出来；
       ③ 图片预加载失败就本次不弹 —— 绝不放一个空白框在用户脸上。
     频控 / 排队 / 每日次数全部在 utils/popup 里判，这里只管「什么时候去问它」。

     🚨 弹窗配置走独立云函数 popupMeta，**不并进 getProducts**：
        商品列表是 3 秒预算里最吃紧的一环，多加一次 config 读取就是给首屏多加一次 IO。
        这里单独异步取，取不到就不弹，完全不影响货架。 */
  async loadHomePopup(force) {
    const now = Date.now();
    const c = this._popupCfg;
    // v1.8.155：弹窗配置按天缓存（当天首次进首页才查一次）；管理员保存后 popupDirty 会清空 _popupCfg 强制重查
    const day = new Date(now).toDateString();
    if (!force && c && c.day === day) return c.data;
    try {
      const res = await callFunction('popupMeta', { action: 'get' });
      const data = (res && res.success !== false) ? res : null;
      this._popupCfg = { at: now, day: day, data: data };
      // 目标页面的 tabBar 标记：tabBar 页必须 switchTab，用 navigateTo 会直接失败
      const tabs = {};
      ((data && data.targets) || []).forEach(function (t) { if (t && t.path) tabs[t.path] = !!t.tab; });
      this._popupTabs = tabs;
      return data;
    } catch (e) {
      // 弹窗是运营附加动作，取不到就静默跳过 —— 绝不能因为弹窗把首页报错刷出来
      return null;
    }
  },

  armHomePopup() {
    // 一个页面实例只尝试一次：切走再回来不重复调度（频控虽然也会挡住，但没必要白算）
    if (this._popupArmed) return;
    this._popupArmed = true;
    this.disarmHomePopup();
    const self = this;
    this._popupTimer = setTimeout(function () {
      self._popupTimer = null;
      self.maybeShowHomePopup();
    }, 800);
  },

  disarmHomePopup() {
    if (this._popupTimer) { clearTimeout(this._popupTimer); this._popupTimer = null; }
  },

  async maybeShowHomePopup() {
    if (this.data.popupShow) return;
    // 首屏还没有商品：等它出来（最多 6 秒）。
    // 空货架 / 加载失败时一律不弹 —— 把弹窗盖在「未找到产品」上是最招人烦的时机。
    if (!this.data.products || !this.data.products.length) {
      this._popupWait = (this._popupWait || 0) + 500;
      if (this._popupWait > 6000) return;
      const self = this;
      this._popupTimer = setTimeout(function () {
        self._popupTimer = null;
        self.maybeShowHomePopup();
      }, 500);
      return;
    }

    // 身份必须在落地之后再判「人群」：登录回包晚于首屏时，
    // 已认证用户会被当成访客弹一次「去认证」——这是最刺眼的一种弹错。
    try { await waitReady(); } catch (e) {}

    const cfg = await this.loadHomePopup();
    if (!cfg || cfg.enabled === false) return;
    const items = Array.isArray(cfg.items) ? cfg.items : [];
    if (!items.length) return;

    const app = getApp();
    const g = (app && app.globalData) || {};
    const isMember = !!(g.registered || (g.role && g.role !== 'visitor'));

    // 行为条件（买过活动型号）：只有配置里真的声明了才去查，且结果缓存 6 小时。
    // 普通弹窗（未认证 / 访客）完全不触发这次请求。
    let bought = [];
    if (isMember && popupUtil.needsBoughtCheck(items)) {
      bought = await this.loadBoughtModels(items);
    }

    const ctx = {
      isMember: isMember,
      certified: isB2BAuthorized(),
      dealer: isDealerAuthorized(),
      admin: isAdmin(),   // 「仅管理员」人群档：管理员也是真实用户，运营可能只对管理员发通知
      boughtModels: bought
    };
    // 管理员跳过频控与人群/条件限制方便验收（静默期与时间窗照样遵守）。
    // 🚨 不跳人群的话，管理员自己是已认证身份，永远看不到「未认证用户」那条弹窗。
    const adminBypass = ctx.admin;
    const pick = popupUtil.decide(items, {
      isMember: isMember,
      ctx: ctx,
      bypassDaily: adminBypass,
      bypassRules: adminBypass
    });
    if (!pick) return;

    const ok = await this.preloadPopupImage(pick.image);
    if (!ok) return;   // 图拿不到：本次不弹，也不记账（下次仍有机会）

    popupUtil.markShown(pick, Date.now());
    this._popupPick = pick;
    const disp = popupUtil.displayOf(pick);
    // 目标解析统一走 utils/popup.actionUrl：
    // 商品详情要拼 ?id=xxx，普通页面原样；没有目标 = 纯图广告（点图只关闭）。
    const url = popupUtil.actionUrl(pick.action);
    // tabBar 判断必须用**纯路径**：拿带 ?id= 的完整地址去查表永远查不到，
    // 结果对 tabBar 页用 navigateTo → 直接失败 → 用户看到「页面暂不可用」。
    const path = url ? url.split('?')[0] : '';
    this.setData({
      popupShow: true,
      popup: {
        id: pick.id,
        image: pick.image,
        // 纯图片广告：三个块都不渲染，卡片高度完全由图片决定。
        // 这时高度上限放宽到 1100rpx —— 海报被裁掉上下两端比「卡片矮一点」难看得多。
        imageH: popupUtil.imageHeight(pick.imageW, pick.imageH, disp.bare ? 1100 : 780),
        // 纯图片广告：三个块都不渲染，卡片高度完全由图片决定
        showText: disp.text,
        showBtn: disp.btn,
        showSub: disp.sub,
        bare: disp.bare,
        title: pick.title || '',
        desc: pick.desc || '',
        btnText: pick.btnText || '去看看',
        subText: pick.subText || '今天不再提示',
        target: url,
        path: path
      }
    });
  },

  /* 「买过哪些活动型号」—— 只在需要时查一次，缓存 6 小时。
     为什么缓存：这个条件只服务少数活动弹窗，却要扫最近 60 单；
     每次进首页都查等于给弹窗链路加一次固定 RTT，而用户一小时内不会买两次同样一批型号。
     key 带 openid：换账号（或清缓存后重登）必须重查，不能拿上一个人的订单做判断。
     🚨 查询失败一律当「没买过」→ 宁可多弹一次，也不因为查单超时让活动彻底弹不出来。 */
  async loadBoughtModels(items) {
    const app = getApp();
    const g = (app && app.globalData) || {};
    const key = g.openid || 'anon';
    const c = this._popupBought;
    const now = Date.now();
    if (c && c.key === key && (now - c.at) < 6 * 60 * 60 * 1000) return c.models;

    const models = popupUtil.collectBoughtModels(items);
    if (!models.length) return [];

    try {
      const res = await callFunction('popupMeta', { action: 'check', models: models });
      const list = (res && res.success !== false && Array.isArray(res.boughtModels)) ? res.boughtModels : [];
      this._popupBought = { key: key, at: now, models: list };
      return list;
    } catch (e) {
      // 不缓存失败：下次进首页还有机会查成功（缓存空结果会让活动整天失效）
      return [];
    }
  },

  // 图片预检：<image src="cloud://..."> 是「开始加载」不是「能加载」。
  // 不预检的话用户会先看到一个空白框、半秒后图才冒出来（或者永远不冒）。
  preloadPopupImage(src) {
    return new Promise(function (resolve) {
      if (!src) { resolve(false); return; }
      let done = false;
      const finish = function (ok) { if (done) return; done = true; resolve(ok); };
      const fallback = function () {
        // getImageInfo 对某些基础库 / 云文件组合不认，退一层：能下下来就算能显示
        if (/^cloud:\/\//.test(src) && wx.cloud && wx.cloud.downloadFile) {
          wx.cloud.downloadFile({
            fileID: src,
            success: function () { finish(true); },
            fail: function () { finish(false); }
          });
        } else {
          finish(false);
        }
      };
      try {
        wx.getImageInfo({ src: src, success: function () { finish(true); }, fail: fallback });
      } catch (e) { fallback(); }
      // 3 秒没结果：慢网络不等于图坏了，交还给 <image>，由 binderror 兜底收起
      setTimeout(function () { finish(true); }, 3000);
    });
  },

  // 卡片上的点击不能穿透到遮罩（否则点文案也把弹窗关了）
  noop() {},

  onPopupMask() { this.closeHomePopup(true); },
  onPopupClose() { this.closeHomePopup(true); },

  closeHomePopup(recordClose) {
    const p = this._popupPick || this.data.popup;
    if (recordClose && p) popupUtil.markClose(p, Date.now());
    this._popupPick = null;
    this.setData({ popupShow: false });
    // 延迟清数据：让收起/淡出动画跑完再抹内容，避免文字「啪」地消失
    const self = this;
    setTimeout(function () { if (!self.data.popupShow) self.setData({ popup: null }); }, 220);
  },

  onPopupSkipToday() {
    const p = this._popupPick || this.data.popup;
    if (p) popupUtil.markSkipToday(p, Date.now());
    this._popupPick = null;
    this.setData({ popupShow: false });
    fb.toast('今天不再提示');
  },

  onPopupImgErr() {
    // 图裂了：图片是这条弹窗的全部内容，留着只会是一块灰。
    // 直接收起，并记成「今天别再试」—— 否则每次进首页都要裂一次。
    const p = this._popupPick;
    if (p) popupUtil.markSkipToday(p, Date.now());
    this._popupPick = null;
    this.setData({ popupShow: false, popup: null });
  },

  onPopupGo() {
    const p = this._popupPick;
    const cur = this.data.popup || {};
    // target 是已解析好的完整地址（商品详情自带 ?id=xxx）
    const url = cur.target || '';
    // 没配跳转 = 纯图片广告（或只做曝光）。点图只关闭，按「关闭」记账而不是「转化」：
    // 用户既没跳走也没看到新东西，当成转化会让频控误以为他感兴趣。
    if (!url) { this.closeHomePopup(true); return; }
    if (p) popupUtil.markClick(p, Date.now());
    this.closeHomePopup(false);
    // tabBar 页必须用 switchTab：拿完整地址去 navigateTo 一定失败
    const path = cur.path || url.split('?')[0];
    const isTab = !!(this._popupTabs && this._popupTabs[path]);
    const toastFail = function () { fb.toast('页面暂不可用'); };
    if (isTab) {
      tabHost.goTab(path, { fail: toastFail });
      return;
    }
    // 目标被配成 tabBar 页（或页面已下线）时 navigateTo 会失败。
    // 不再静默吞掉：换 goTab（单页面三栏内部切栏）再试一次，两次都失败才提示，避免「点了没反应」。
    wx.navigateTo({ url: url, fail: function () { tabHost.goTab(path, { fail: toastFail }); } });
  },

  // ⚠️ 不指定 imageUrl 时微信会用**本页截图**做卡片配图 —— 首页商品卡上有三档价，
  //    收到的人在聊天窗口里就能看到发送者的价格体系。一律走 utils/share 的中性封面。
  onShareAppMessage() {
    const k = this.data.activeTab || 'index';
    if (k === 'cart') return shareCard({ title: '数通&布线订单报价 · 购物车', path: '/pages/index/index?tab=cart' });
    if (k === 'mine') return shareCard({ title: '数通&布线订单报价 · 我的', path: '/pages/index/index?tab=mine' });
    if (k === 'ai') return shareCard({ title: '数通&布线订单报价 · AI 配单', path: '/pages/index/index?tab=ai' });
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    const k = this.data.activeTab || 'index';
    if (k === 'cart') return timelineCard({ title: '数通&布线订单报价 · 购物车' });
    if (k === 'mine') return timelineCard({ title: '数通&布线订单报价 · 我的' });
    if (k === 'ai') return timelineCard({ title: '数通&布线订单报价 · AI 配单' });
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  }
}));
