// pages/index/index.js
const { getAllProducts, peekProducts, commitProducts, subscribeProducts, invalidateProducts, fetchByCategory, getDataSource } = require('../../services/product');
const { copySimple } = require('../../utils/clipboard');
const { CATEGORIES, BRANDS, BRAND_META, writeCatNameMap } = require('../../utils/constants');
// 身份切换入口只在「我的」页（首页那条身份条已在 v1.0.106 移除）
const { isB2BAuthorized, waitReady, isAdmin, getViewAs } = require('../../utils/auth');
const { callFunction } = require('../../utils/cloud');
const { buildSearchText, fuzzyMatch } = require('../../utils/search');
const { erpApiStockAll, driveJob } = require('../../services/erp');
// 库存的归一化 / 分级 / 合并统一走 services/stock（与商品管理页同一口径，改一处两边同时生效）。
// 这三个函数原先写在本文件里，抽出去是为了避免「首页一种算法、商品管理页另一种」的口径漂移。
const { flattenStockMap, stockTimeText, normModel } = require('../../services/stock');
const { shareCard, timelineCard } = require('../../utils/share');
// 原始报错绝不直接上界面：状态条只显示一句话（humanError），技术细节收进「详情」日志。
const { humanError } = require('../../utils/errtext');

const SEARCH_DEBOUNCE = 180;

// 预设类别的品牌归属：按 id 前缀判断（导入的自定义类别靠商品自带 brand 在 buildBrands 里映射）
function catBrandById(id) {
  if (/^cat_ruijie_/.test(id)) return '锐捷';
  if (/^cat_shengwei_/.test(id)) return '胜为';
  return '';
}

// 类别归一化：确保每条类别都带 brand 字段（兜底用 id 前缀）。
// 与商品管理页同口径，避免云端类别丢失 brand 时，首页品牌筛选整组落空。
function normCats(list) {
  return (list || []).map(function (c) {
    return Object.assign({}, c, { brand: (c && c.brand) || catBrandById(c.id) });
  });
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

Page({
  data: {
    // 🚨 首帧必须为空：预填 CATEGORIES 会让「已删除的类别」在云端数据回来前先闪一帧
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
    brandAllIntro: '',   // 「全部品牌」卡的副文案：未选=总款数，已选=「已选 N 个 · 点此清空」
    products: [],
    authorized: false,
    loading: false,          // 仅「一条数据都还没有」的首次冷启动显示加载指示
    keyword: '',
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
    build: 'v23',
    catDiag: '',          // 底部诊断行：目录 N 类 · 覆盖品牌，便于一眼看出云端类别到底有哪些
    isAdmin: false,
    // 库存（仅管理员可见）：stockMap = 归一化型号 → 库存数量，合并进 products 后交给商品卡展示
    stockMap: {},
    stockMapped: {},       // 归一化型号 → true：erpGoods 里有映射（能拉库存）。用于「未映射(红)」判定（需求4）
    stockReady: false,     // 是否已拿到映射信息：没拿到前不要乱标红，先灰「···」
    stockLoading: false,   // 库存正在取（卡片显示「···」，与「缺货」区分开）
    stockOk: false,        // 是否取到过库存（取不到时不能假装库存充足）
    stockAt: 0,            // 快照更新时间戳（0 = 从没更新过）
    stockAtText: '',// 快照时间文案（WXML 不能调方法，必须 JS 算好）
    stockNote: '',         // 取库存失败的原因 / 提示，管理员能一眼看到为什么没有库存
    stockDetail: '',       // 同步失败时的完整过程日志（点状态条「详情」查看，平时不显示）
    stockRefreshing: false,// 后台静默刷新进行中（不用遮罩，只在状态条上显示进度）
    stockProgress: '',     // 当前进度文案，如「已取 120 款…」
    dataSrc: ''              // cloud=云端真实数据 / mock=本地示例兜底 / error=云函数调用失败
  },

  onReady() {
    // 渲染完成后做一次高度自检。真机上 page 元素默认高度是 auto，
    // 会让 .container{height:100%} 没有确定参照、.home 塌陷、两个 scroll-view 不可见
    // （这就是「开发者工具正常、体验版类别和商品全不见」的原因）。WXSS 已显式声明 page 高度，
    // 这里再自检一次，异常则用可视窗高度兜底，保证任何环境下内容都出得来。
    this.fitHeights();
  },

  onResize() {
    // 屏幕旋转 / 尺寸变化时重测，保持两侧独立滚动高度正确
    this.fitHeights();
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
    // windowHeight = 可使用窗口高度（已排除导航栏与 tabBar），正是 .home 应有的高度
    const expect = Math.max(0, Math.round(winH));
    if (!expect) return;

    wx.createSelectorQuery().in(this).select('.home').boundingClientRect(function (rect) {
      const cur = (rect && rect.height) || 0;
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
      // 链路异常（.home 明显偏矮或偏高，即 page 高度没解析成确定值）→ 用实测可视高度兜底写 px
      console.warn('[首页] 高度链路异常：.home=' + cur + 'px，应为 ' + expect + 'px，已用可视窗高度兜底');
      self._heightFallback = true;
      self.setData({ rootH: expect });
    }).exec();
  },

  async onShow() {
    this.setData({ authorized: isB2BAuthorized() });
    // 代客开单进行中：顶部常驻「正在替谁下单」，避免管理员以为跳转出错
    this.setData({ adminFor: wx.getStorageSync('adminFor') || null });
    // 回到本页时同步购物车数量：非零值变化，触发商品卡重算步进器
    this.setData({ qtyNonce: Date.now() });
    // 品牌展示信息云端优先：异步拉取，不阻塞商品列表
    this.loadBrandMeta();
    await this.loadProducts();
  },

  onHide() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  },

  // 退出代客开单：清掉 storage 与横幅。点了必须有反馈，否则又变成「点了没反应」。
  cancelAdminFor() {
    wx.removeStorageSync('adminFor');
    this.setData({ adminFor: null });
    wx.showToast({ title: '已退出代客开单', icon: 'none' });
  },

  onUnload() {
    if (this.unsub) this.unsub();
    if (this.timer) clearTimeout(this.timer);
  },

  async loadProducts() {
    // 冷启动提速：商品请求与「登录链路(waitReady)」并行发起。
    // getProducts 返回的列表内容与身份无关（一次返回全部价档，显示裁剪在 applyFilter 做），
    // 所以无需等登录就能先发请求 —— 登录那一次云往返被商品网络请求覆盖，首屏少等一轮。
    const productsPromise = getAllProducts();

    // 等启动登录链路完成，保证按当前身份取数（管理员可一次拿到成本价 + 经销商价）
    await waitReady();
    this.setData({ authorized: isB2BAuthorized(), isAdmin: isAdmin() });

    // 已有缓存（含身份一致）：立即渲染，不出现任何 loading 占位
    const cached = peekProducts();
    if (!cached) {
      this.setData({ loading: true });
    }

    // 首次进入时订阅「后台静默刷新」：回源拿到新数据后无 loading 地更新列表
    if (!this.unsub) {
      this.unsub = subscribeProducts((next) => {
        this.all = next || [];
        this.applyFilter();
      });
    }

    const list = await productsPromise;
    this.all = list || [];
    // 并行预取时可能按访客指纹落了库，登录态落地后用真实身份指纹重写，
    // 避免下次进入因 key 不匹配而重复回源（改数据路径已 invalidateProducts，所见即库不受影响）。
    commitProducts(this.all);

    // 类别体系云端优先：管理员在商品管理里新增的品牌+类别都写在 categoryMeta，
    // 首页必须读它，否则「点新增品牌的卡片 → 左侧类别整列空」。
    await this.loadCategories();
    await this.applyFilter();

    // 数据渲染完再校验一次高度：真机上 page 高度若没解析成确定值，.home 会塌陷，
    // 表现为「只剩『产品类别』表头和搜索栏、类别与商品全消失」。
    // 首帧（onReady）测量时列表可能还没渲染，这里补测一次，兜底才真正生效。
    this.fitHeights();

    // 库存单独异步拉：列表先渲染出来，库存后到再补上。
    // 刻意不 await —— 库存要打 ERP（可能好几秒），不能让它拖住首屏。
    this.loadStock();
  },

  async applyFilter() {
    this.buildBrands();
    const cat = this.data.activeCat;
    const kw = (this.data.keyword || '').trim();
    const bf = this.data.brandFilters || [];   // 多选：命中任意一个选中品牌即保留
    const all = this.all || [];
    // 当前有效类别表（全量合并结果，含所有品牌）：判定「未分类」用，必须与 loadCategories 同源，
    // 否则「删了类别 → 商品掉不进未分类」会出现按类别选不到的幽灵货。
    // 🚨 取 this._cats（全量）而不是 this.data.categories（可能被品牌视图收窄）：
    //    选了品牌时 data.categories 只含该品牌类别，别家商品会被误判成未分类。
    const effCatIds = {};
    (this._cats || this.data.categories || []).forEach(function (c) { if (c && c.id && c.id !== UNCAT_ID) effCatIds[c.id] = 1; });
    // 品牌筛选先收窄商品池（与「关键字优先于类别」同口径：有关键字时全局搜，不看品牌）
    let pool = all;
    if (!kw && bf.length) {
      pool = all.filter((p) => bf.indexOf(p.brand || catBrandById(p.categoryId)) >= 0);
    }
    let list = filterList(pool, cat, kw, effCatIds);

    // 自愈：线上 getProducts 若是旧版本（响应不带 categoryId），本地按类目过滤会全部落空。
    // 此时改由「服务端按类目查询」补拉一次（服务端是对数据库字段过滤，不依赖响应字段），
    // 结果并入本地列表后即可正常显示 —— 无需重新部署云函数也能看到产品。
    // 判定用「是否还存在没带上 categoryId 的商品」：逐个类目访问后本地数据会补齐，
    // 一旦补齐就自动回到纯本地过滤（零网络请求）。
    const hasUntagged = all.some((p) => !p.categoryId);
    if (!list.length && !kw && cat && hasUntagged) {
      const fetched = await fetchByCategory(cat);
      if (fetched.length) {
        // 按 id 合并：旧数据里同 id 的商品此时没有 categoryId，必须用服务端回来的版本「替换」掉，
        // 而不是当作重复项跳过（否则自愈拿到的商品会被丢弃，列表依旧为空）。
        const idx = {};
        all.forEach((p, i) => { idx[p.id] = i; });
        fetched.forEach((p) => {
          if (idx[p.id] === undefined) { idx[p.id] = all.length; all.push(p); }
          else { all[idx[p.id]] = p; }
        });
        this.all = all;
        let pool2 = all;
        if (!kw && bf.length) pool2 = all.filter((p) => bf.indexOf(p.brand || catBrandById(p.categoryId)) >= 0);
        list = filterList(pool2, cat, kw, effCatIds);
      }
    }

    // 诊断标志：已取到商品，但没有任何一款落在当前类别体系内 —— 说明数据与类别对不上
    // （数据库仍是旧品牌数据，或云函数未更新）。给出可执行的排查提示，避免继续盲猜。
    const catIds = {};
    const delDiag = this._deletedCatIds || [];
    (this._cats || CATEGORIES).filter((c) => delDiag.indexOf(c.id) < 0).forEach((c) => { catIds[c.id] = 1; });
    const mismatch = list.length === 0 && all.length > 0 && !all.some((p) => catIds[p.categoryId]);
    if (mismatch) {
      const present = Array.from(new Set(all.map((p) => p.categoryId || '(无)')));
      console.warn('[首页] 已载入 ' + all.length + ' 款商品，但均不属于当前产品类别；现有类别：' + present.join(', '));
    }

    this.setData({
      products: this.mergeStock(list),
      loading: false,
      allCount: all.length,
      mismatch: mismatch,
      dataSrc: getDataSource()
    });

    // 商品集合可能随订阅更新：重建「有商品的类别」并在浏览视图下同步隐藏空货架
    this._catHasProduct = this.buildCatHasProduct();
    if (this.isBrowseMode()) {
      const view = this.catViewFor(this.data.brandFilters || []);
      this.setData({ categories: view.cats, activeCat: view.activeCat });
    }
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
async loadStock() {
    if (!this.data.isAdmin) return;
    if (this._stockLoading) return;
    this._stockLoading = true;
    try {
      const res = await erpApiStockAll();
      // 云函数返回 {success:false} 不抛错，必须显式判断
      if (!res || res.success === false) {
        this.setData({ stockLoading: false, stockOk: false, stockNote: humanError(res && res.errMsg, '库存查询失败') });
        return;
      }
      const map = flattenStockMap(res.map);
      this.setData({
        stockMap: map,
        stockMapped: res.mapped || {},
        stockReady: true,
        stockOk: Object.keys(map).length > 0,
        stockLoading: false,
        stockNote: Object.keys(map).length ? '' : '还没有库存数据，点右侧「刷新」从 ERP 拉一次',
        stockAt: res.updatedAt || 0,
        stockAtText: stockTimeText(res.updatedAt)
      });
    } catch (e) {
      this.setData({ stockLoading: false, stockOk: false, stockNote: humanError(e, '库存读取失败，稍后重试') });
    } finally {
      this._stockLoading = false;
      await this.applyFilter();
    }
  },

  // 手动刷新库存：**后台静默跑**，界面不遮罩、可继续浏览商品，进度实时写在状态条上。
  //
  // 🚩 这里刻意不用 wx.showLoading({mask:true})：
  //   ① 拉 ERP 全量要 5~20 秒（云函数被客户端 3秒上限掐断过），遮罩那么久用户会以为死机；
  //   ② 现在改成「一次点一下、后台自己推进完」，遮罩没有任何必要，还会挡住状态条。
  //   用户要求「静默刷新、告诉我结果就行」——所以全程不弹遮罩、不打断操作。
  async refreshStock() {
    if (!this.data.isAdmin || this._stockRefreshing) return;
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
        wx.showToast({ title: log[0] || '库存仍新鲜，未重拉', icon: 'none' });
        return;
      }
      this.setData({ stockDetail: '' });
      wx.showToast({ title: '库存已同步 ' + got + ' 款', icon: 'none', duration: 2500 });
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
    wx.showToast({
      title: got > 0 ? ('已更新 ' + got + ' 款') : (out && out.soft ? '后台仍在同步' : '同步未完成，可再点一次'),
      icon: 'none', duration: 2500
    });
  },

  // 库存同步失败时，完整过程日志的查看入口（状态条上的「详情」）。
  // 日志平时不占地方，但排查「为什么没拉到」必须拿得到 —— 之前它只能从大弹窗里看到。
  showStockLog() {
    const d = this.data.stockDetail;
    if (!d) { wx.showToast({ title: '暂无详细日志', icon: 'none' }); return; }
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
    this.all = [];
    this.setData({ loading: true, products: [], mismatch: false });
    this.loadProducts().then(() => {
      wx.showToast({ title: '已重新加载 · ' + (this.data.build || ''), icon: 'none' });
    });
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value });
    // 本地过滤是瞬时的，这里只做防抖，避免每敲一个字就整体重渲染一次长列表
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.applyFilter(); }, SEARCH_DEBOUNCE);
  },

  onClear() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.setData({ keyword: '' });
    this.applyFilter();
  },

  onCatTap(e) {
    const id = e.currentTarget.dataset.id;
    if (id === this.data.activeCat) return;
    // 本地切换：立刻出结果，无网络等待；列表同时回到顶部
    this.setData({ activeCat: id, listTop: this.data.listTop === 0 ? 0.01 : 0 });
    this.applyFilter();
  },

  /* ===== 品牌横列 ===== */
  // 品牌展示信息（logo 颜色 / 简介）：云端配置优先（brandMeta），内置常量兜底。
  // 异步拉、不阻塞列表：回来后重建一次品牌条即可。
  async loadBrandMeta() {
    try {
      const res = await callFunction('brandMeta', { action: 'get' });
      if (res && res.success !== false && Array.isArray(res.items)) {
        const map = {};
        (res.items || []).forEach(function (m) {
          if (m && m.name) map[m.name] = { color: m.color, intro: m.intro };
        });
        this._brandMeta = map;
        // 已删品牌（含 BRAND_META 常量品牌）记下来，buildBrands 据此排除，删除才真正生效
        this._brandDeleted = Array.isArray(res.deleted) ? res.deleted.filter(Boolean) : [];
        this.buildBrands();
      }
    } catch (e) { /* 云函数不可用时保持内置常量，不打断首页 */ }
  },

  // 从已载入商品统计每个品牌的款数，并建立「类别 → 品牌」映射
  //（预设类别另有前缀兜底；导入的自定义类别靠商品自带 brand 补齐）。
  buildBrands() {
    const all = this.all || [];
    const catBrand = {};
    const counts = {};
    all.forEach(function (p) {
      const b = p.brand || catBrandById(p.categoryId);
      if (!b) return;
      if (p.categoryId && !catBrand[p.categoryId]) catBrand[p.categoryId] = b;
      counts[b] = (counts[b] || 0) + 1;
    });
      this._catBrand = catBrand;
      const cloudMeta = this._brandMeta || {};
      const del = this._brandDeleted || [];
      const names = BRANDS.slice().filter(function (b) { return del.indexOf(b) < 0; });
      // 云端已配置但暂时 0 商品的品牌（如刚新增的品牌）也要出现在横列，立即可见
      Object.keys(cloudMeta).forEach(function (b) { if (del.indexOf(b) < 0 && names.indexOf(b) < 0) names.push(b); });
      Object.keys(counts).forEach(function (b) { if (del.indexOf(b) < 0 && names.indexOf(b) < 0) names.push(b); });
      // 类别自带 brand（含早期测试数据）也算作品牌：保证「只建了品牌+类别、还没上商品」的品牌也能在横列出现
      const self = this;
      (this._cats || []).forEach(function (c) {
        const b = self.catBrandResolved(c);
        if (b && del.indexOf(b) < 0 && names.indexOf(b) < 0) names.push(b);
      });
    // 多选：命中选中数组即高亮。选中态必须由 JS 算成布尔字段 —— WXML 既不能调方法、
    // 也不能写 indexOf 之类的表达式，只能绑定预计算好的值。
    const sel = this.data.brandFilters || [];
    const brands = names.map(function (b) {
      const meta = cloudMeta[b] || BRAND_META[b] || { color: '#6B7280', intro: '' };
      return {
        name: b,
        mark: b.slice(0, 1),
        color: meta.color,
        intro: meta.intro || ((counts[b] || 0) + ' 款产品'),
        count: counts[b] || 0,
        on: sel.indexOf(b) >= 0
      };
    });
    const brandAllIntro = sel.length ? ('已选 ' + sel.length + ' 个 · 点此清空') : (all.length + ' 款产品');
    this.setData({ brands: brands, brandSelCount: sel.length, brandAllIntro: brandAllIntro });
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

  // 类别源统一入口：_cats 优先；为空时退回预设常量——**必须过滤已删除的**。
  // 🚨 此前 catsForBrand 自己兜底用的是「原始 CATEGORIES」（不过滤 deleted），
  //    与 catViewFor 的过滤兜底口径不一致：_cats 为空（如商品尚未载入）时点品牌，
  //    已删类别会整组复活——「全部商品看不见类别，品牌下面还是有类别」。
  _catSrc() {
    const del = this._deletedCatIds || [];
    return (this._cats && this._cats.length)
      ? this._cats
      : CATEGORIES.filter(function (c) { return del.indexOf(c.id) < 0; });
  },

  // 选中品牌下的类别列表：多选取**并集**（空选 = 全量类别）。
  // 类别源优先用云端 categoryMeta（含动态新增品牌的类别），constants.CATEGORIES 仅兜底；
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
  async loadCategories() {
    let cloudCats = [];
    let deletedCats = [];
    try {
      const res = await callFunction('categoryMeta', { action: 'get' });
      cloudCats = (res && res.success !== false && Array.isArray(res.items)) ? (res.items || []) : [];
      deletedCats = (res && Array.isArray(res.deleted)) ? res.deleted.filter(Boolean) : [];
    } catch (e) {
      cloudCats = []; // 云函数不可用：保持本地兜底，不打断首页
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
    CATEGORIES.forEach(function (c) { if (!del[c.id]) byId[c.id] = c; });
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
    const cats = normCats(Object.keys(byId).map(function (k) { return byId[k]; }));
    if (uncat > 0) cats.push({ id: UNCAT_ID, name: '未分类 (' + uncat + ')', icon: '🗂', brand: '' });
    this._cats = cats;
    this._deletedCatIds = deletedCats;
    // 类别名缓存：购物车 / 搜索等无页面上下文的地方查类别名用（内置常量已清空，见 constants.js）
    writeCatNameMap(cats);
    // 统计「有商品的类别」，浏览视图据此隐藏空货架（见 catViewFor）
    this._catHasProduct = this.buildCatHasProduct();
    // 先按当前商品重建「类别→品牌」映射（this._catBrand），让早期测试数据（类别丢了 brand）
    // 也能凭商品的 brand 把类别归到正确品牌下，再据此算可见类别 + 校正选中类目。
    this.buildBrands();
    const view = this.catViewFor(this.data.brandFilters || []);
    this.setData({
      categories: view.cats,
      activeCat: view.activeCat,
      catDiag: this.catDiagText()
    });
    this.applyFilter();
  },

  // 点品牌卡：**多选**。已选中的再点一次 = 取消；点「全部品牌」= 清空选择还原全量。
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

  goApply() {
    wx.navigateTo({ url: '/pages/auth/apply' });
  },

  // ⚠️ 不指定 imageUrl 时微信会用**本页截图**做卡片配图 —— 首页商品卡上有三档价，
  //    收到的人在聊天窗口里就能看到发送者的价格体系。一律走 utils/share 的中性封面。
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  }
});
