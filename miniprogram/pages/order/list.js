const { themed } = require('../../utils/theme');
// pages/order/list.js
// 订单列表：支持搜索（订单号 / 型号）、状态筛选、按日期分组折叠。
// 管理员查看全部订单；普通用户仅本人订单。搜索 / 筛选 / 折叠均在已载入订单上本地完成，不再反复请求云函数。
//
//状态有两个**互相独立**的维度，管理员列表要同时看：
//   开单状态：待开单 → 已开单（ERP 是否已生成单据）
//   发货状态：待发货 → 已发货 → 已收货
// 两者不是同一条流水：可以「已开单但待发货」，也可以「待开单但已发货」（先发货后补单）。
// 所以不能合并成一个 status 字段，否则会丢掉"该开单了"或"该发货了"其中任一提醒。
const { getOrders, deleteOrder } = require('./services/order');
// 统一弹窗：wx.showModal 的 confirmText/cancelText 最多 4 个字，超限会静默失败（弹窗不出来也不报错）。
const { confirm } = require('../../utils/modal');

const STATUS_TEXT = {
  pending: '待发货',
  shipped: '已发货',
  received: '已收货'
};
const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

function fmtDate(dt) {
  const y = dt.getFullYear();
  const m = ('0' + (dt.getMonth() + 1)).slice(-2);
  const d = ('0' + dt.getDate()).slice(-2);
  return y + '-' + m + '-' + d;
}
function fmtLabel(dt) {
  if (!dt) return '未知日期';
  return fmtDate(dt) + ' 周' + WEEK[dt.getDay()];
}
function r2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

// 整单折扣归一化，与云函数 updateOrderItems / erpApi 同口径（0.95 = 95折）。
// 1~10 之间的小数视为笔误 → 不打折，避免 1.5 被当成 1.5% 算出巨额折扣。
function normDiscount(v) {
  let d = Number(v);
  if (!isFinite(d) || d <= 0) return 1;
  if (d > 1) {
    if (d >= 10 && d <= 100) d = d / 100;
    else return 1;
  }
  if (d <= 0 || d >= 1) return 1;
  return Math.round(d * 10000) / 10000;
}

// 折扣中文文案：0.95 → 「95折」。
// ⚠️ 不要写成 d*100/10，那样 0.95 会变成「9.5折」——中文「N折」是按百分数说的，
// 0.95 就是 95折（九五折），9.5折会被理解成只付 9.5%，比实际便宜 10 倍。
function discountLabel(d) {
  if (!(d < 1)) return '';
  const pct = Math.round(d * 10000) / 100;
  return pct + '折';
}

// 能否删除：**只有「待开单 + 待发货」的订单可删**。
// 已开单 → ERP 里已有一张真实单据，删了小程序侧会造成两边对不上账（要删先去详情撤销 ERP 单据）；
// 已发货 / 已收货 → 货已出库，删除等于把物流与收款凭证一起抹掉。
// ⚠️ 这里只是**界面灰化与文案**，真正的拦截在云函数 deleteOrder，前端判断不可信也不可依赖。
function deleteState(o) {
  if (o.erpSynced || o.erpBillNo) return { canDelete: false, deleteReason: '已开单不能删除' };
  const st = o.status || '';
  if (st === 'shipped') return { canDelete: false, deleteReason: '已发货不能删除' };
  if (st === 'received') return { canDelete: false, deleteReason: '已收货不能删除' };
  return { canDelete: true, deleteReason: '' };
}

// 折叠策略：**默认全部折叠，只自动展开「最近有单的那一天」**。
// 为什么要这么做：订单是按 createdAt 分组的，同一天的单往往挤在一起，
// 而列表是全量渲染（不分页），一屏铺开几十张卡片，真正的「今天/昨天」被挤到很下面。
// 默认只留最新一天展开，其余折叠成一行标题，扫一眼就知道最近有没有单。
//
// 白名单（expandedDates）天然「默认收起」，新增日期不写进去就是折叠的，符合预期，不用维护。
const { shareCard, timelineCard } = require('../../utils/share');
function decorateOrders(orders, admin) {
  return orders.map(function (o) {
      const items = o.items || [];
      const subtotal = o.subtotal != null ? o.subtotal : (o.total || items.reduce(function (s, i) { return s + i.quantity * i.unitPrice; }, 0));
      const discount = normDiscount(o.billDiscount);
      const erpSynced = o.erpStatus === 'synced';
      return Object.assign({}, o, {
        statusText: STATUS_TEXT[o.status] || o.status || '待发货',
        // subtotal 是未折扣小计，total 是折后应付（列表显示折后，与开单金额一致）
        subtotal: r2(subtotal),
        total: r2(o.total != null ? o.total : subtotal * discount),
        billDiscount: discount,
        hasDiscount: discount < 1,
        // 折扣百分比文案：0.95 →「95折」
        discountText: discountLabel(discount),
        erpSynced: erpSynced,
        erpStatusText: erpSynced ? '已开单' : '待开单',
        erpBillNo: o.erpBillNo || '',
        erpError: o.erpError || '',
        // 客户名：云端已按角色解析好（顾客端=本人注册身份，管理端=档案名优先）
        customerText: o.customerText || (o.forCustomer && (o.forCustomer.company + ' · ' + o.forCustomer.name)) || '',
        // 是否已关联客户档案（决定客户名显示绿色还是黄色）。
        // 云端没给这个字段的老数据：退化为「有客户名就算已关联」，至少不会把已建档的单显示成黄色。
        customerLinked: o.customerLinked != null ? !!o.customerLinked : !!(o.customerText || o.forCustomer),
        // 对应的 ERP 客户名（档案绑定），管理员开单前核对用 —— **仅管理员**，顾客端一律空
        customerErp: admin ? (o.customerErp || (o.forCustomer && o.forCustomer.erpName) || '') : '',
        // ── 卡片主身份 ──
        // 管理员：ERP 映射成功的客户名优先（只有映射成功的客户才能在 ERP 开单，
        //   第一眼要看「这张单对应 ERP 里哪家客户」；没映射的把「未绑ERP」摆在名字旁）。
        // 顾客端：只显示客户名本身（云端给的就是本人注册身份），不碰 ERP 名。
        custMain: admin
          ? (o.customerErp || o.customerText || (o.forCustomer && (o.forCustomer.company + ' · ' + o.forCustomer.name)) || '')
          : (o.customerText || (o.forCustomer && (o.forCustomer.company + ' · ' + o.forCustomer.name)) || ''),
        custMapped: admin && !!o.customerErp,
        // ERP 名与档案/下单名不一致时，把另一个也带出来，便于核对（仅管理员）
        custSub: (admin && o.customerErp && o.customerText && o.customerText !== o.customerErp) ? o.customerText : '',
        itemCount: items.length,
        // 订单备注（需求①：管理员的订单管理里用红字显示，点进详情可一键复制）
        remark: o.remark || ''
      }, deleteState(o));
  });
}

Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 订单', path: '/pages/order/list' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 订单' });
  },

  data: {
    admin: false,
    allOrders: [],      // 已经载入的全部订单（搜索 / 筛选 / 折叠都基于它）
    dayGroups: [],      // 按日期分组后的展示结构
    loading: false,
    keyword: '',
    // all | pending | shipped | received | unpaid | paid
    // unpaid/paid 是**开单**维度筛选（仅管理员），与发货维度分开，避免"筛不出来"
    statusFilter: 'all',
    // 已展开的日期 key 白名单。首次载入 / 下拉刷新时会重置成「仅最近一天」
    expandedDates: [],
    everExpanded: false,  // 用户是否手动操作过折叠。操作过之后就不再自动重置，避免和用户打架
    allCollapsed: true,   // 当前是否处于「全部折叠」，决定一键按钮的文案
    canToggleAll: false,  // 只有一组日期时一键按钮无意义，禁用掉
    // 待办角标（仅管理员有意义）：待开单 / 待发货 各有多少张单等着处理。
    // 数字为 0 时不渲染角标 —— 常驻一个「0」会让整个筛选栏全是红点，久了就成噪音。
    countWaitBill: 0,
    countWaitShip: 0,
    // 正在删除的订单 id（按钮转圈，避免连点重复提交）
    deletingId: '',
    // 触底加载下一页中（底部提示用）
    loadingMore: false,
    // 还有没有下一页（wxml 读不到实例属性 _hasMore，必须放在 data 里）
    hasMore: false
  },

  onLoad(options) {
    // ⚠️ options.admin 只是**进入时的提示**，仅用于避免标题闪一下（管理员从「订单管理」点进来）。
    //    真正的身份以 load() 里云端返回的 isAdmin 为准 —— URL 参数谁都能拼 &admin=1。
    //    以前直接拿它当身份，于是不传时出现「标题写『我的订单』、列表却是全站订单」的自相矛盾。
    const hintAdmin = options.admin === '1';
    // 入口模式（2026-11-05 老板需求）：admin=1 = 「订单管理」入口（管理视角，显示库存等管理侧信息）；
    // 不带 = 「我的订单」入口（顾客视角：只看本人单、不显示库存）。URL 参数只决定**视角**，
    // 权限仍以服务端身份为准 —— 伪造 &admin=1 的非管理员依然拿不到管理数据。
    this._adminEntry = hintAdmin;
    this._titleAdmin = hintAdmin;
    this.setData({ admin: hintAdmin });
    wx.setNavigationBarTitle({ title: hintAdmin ? '订单管理' : '我的订单' });
  },

  onShow() {
    this.load();
  },

  async load() {
    this.setData({ loading: true });
    const seq = (this._loadSeq = (this._loadSeq || 0) + 1);
    let orders = [];
    let hasMore = false;
    let counts = null;
    // 数据口径 = 身份（2026-11-06 修正）：管理员无论从哪个入口进，列表都是全站订单 +
    // 管理口径客户名/ERP 名 ——「我的订单」与「订单管理」的差异**只在详情页的库存显示**。
    // 🚨 v1.5.56 曾按 scope=mine 收窄成顾客口径，导致管理员看不到客户的单、客户名变成
    //    自己的名字（v1.5.56 事故）。scope 参数已废弃，云端对旧值兼容忽略。
    let isAdmin = this.data.admin === true;
    try {
      // 分页取第一页（50 条）。管理员返回全部订单（含已发货/已收货），普通用户仅本人。
      // 🚨 2026-11-03：云端原来写死 limit(100) 没有分页 —— 第 101 单起**永远看不到**，
      //    而且看起来就像「老订单被删了」。现在按页取，滚到底再拉下一页。
      // 🚨 v1.5.125：发货状态筛选（待发货/已发货/已收货）必须带 status 走服务端 ——
      //    列表每页只有 50 条，而待办角标是云端按全量算的（如 65）。只做本地筛选时，
      //    未载入的下一页单子根本不在内存里，就会出现「角标 65、订单里只筛出 20」找不到单。
      const res = await getOrders(this._remoteStatus(), 0);
      if (seq !== this._loadSeq) return;   // 快速切筛选：丢弃旧请求回包，别覆盖新结果
      orders = res.list || [];
      hasMore = !!res.hasMore;
      counts = res.counts || null;
      // 🚨 身份以服务端为准：URL 的 options.admin 只能当提示，不能当判据。
      //    服务端 getOrders 本来就算好了 isAdmin（并按它裁剪 ERP 客户名等字段），
      //    前端拿不到就只能靠 URL 猜 —— 标题与列表内容因此会对不上。
      if (typeof res.isAdmin === 'boolean') isAdmin = res.isAdmin;
    } catch (e) {
      orders = [];
    }
    // 数据口径随身份走（管理员=全站单+管理列）；入口只决定**标题**：
    // 「我的订单」入口进来标题保持「我的订单」，管理侧列照常显示（数据口径不收窄）。
    const adminView = isAdmin;
    this._page = 0;
    this._hasMore = hasMore;
    this._loadingMore = false;
    // 本地演示单只在「全部」且云端确实没返回任何单时兜底；筛选状态下的空结果就是空，
    // 绝不能把演示单塞进「待发货」结果里制造假订单。
    if (!orders.length && this.data.statusFilter === 'all') orders = wx.getStorageSync('localOrders') || [];
    // 角色分流（v1.3.22 老板定）：ERP 客户名是管理侧核对字段，**仅管理员**可见——
    // 顾客端（我的订单）的客户名只显示「本人注册身份」（公司·姓名 → 微信昵称），
    // 绝不把管理侧匹配到的 ERP 名摆到顾客眼前。云端已按角色解析，这里再挡一道
    // 本地回落：raw 订单数据里带着 forCustomer.erpName，云函数旧版/本地演示单都会漏出来。
    // ⚠️ decorateOrders 是模块级函数，拿不到 Page 实例 —— admin 必须当参数传进去。
    orders = decorateOrders(orders, adminView);
    // admin 一并写回 data：wxml 里的管理侧列（下单人 / ERP 客户名 / 开单入口）都读它
    this.setData({ allOrders: orders, hasMore: hasMore, admin: adminView });
    // 标题只随入口走（onLoad 已设过一次），不再随身份翻转 ——
    // 管理员从「我的订单」进来标题仍是「我的订单」，只是列表数据是管理口径。
    // （v1.5.56 及之前曾按身份翻转标题，管理员从我的订单进来会被改成「订单管理」，已废弃。）
    // ⚠️ 这里必须传 resetCollapse（渲染完自动展开最近一天）。
    // 曾经误写成 applyFilter(this.load)：渲染完又整体 load 一次 → 无限重载，
    // 且 expandedDates 永远为空 = 所有日期都是折叠的，「最近一天默认展开」从来没生效过。
    // bind 是必须的：setData 回调里是「裸调用」，不绑 this 会丢失页面实例。
    this.applyFilter(this.resetCollapse.bind(this));
    // 角标优先用云端算的全量数字：分页之后本地只有前 50 条，
    // 本地统计会把「待开单 30 张」显示成「3 张」，比没有角标更误导。
    if (counts) this.setData({ countWaitBill: counts.waitBill || 0, countWaitShip: counts.waitShip || 0 });
    else this.computeCounts();
    this.setData({ loading: false });
  },

  // 触底加载下一页。
  // 🚨 追加而不是重载：重载会把用户已经滚到的位置和展开状态全冲掉。
  //    追加后重新分组，但**不**重置折叠状态（resetCollapse 只在首次载入时用）。
  async loadMore() {
    if (!this._hasMore || this._loadingMore) return;
    this._loadingMore = true;
    this.setData({ loadingMore: true });
    try {
      const next = (this._page || 0) + 1;
      const res = await getOrders(this._remoteStatus(), next);
      const more = decorateOrders(res.list || [], this.data.admin);
      if (!more.length) { this._hasMore = false; this.setData({ hasMore: false }); return; }
      this._page = next;
      this._hasMore = !!res.hasMore;
      this.setData({ hasMore: this._hasMore });
      // 去重：翻页边界上同一张单可能被取两次（排序并列时的历史遗留），
      // 用 orderId 兜一层，避免列表里出现两张一样的卡片。
      const seen = {};
      const merged = (this.data.allOrders || []).concat(more).filter(function (o) {
        const k = o.orderId || o._id;
        if (!k) return true;
        if (seen[k]) return false;
        seen[k] = 1;
        return true;
      });
      this.setData({ allOrders: merged });
      this.applyFilter();
    } catch (e) {
      /* 静默：触底加载失败不该弹窗打断浏览，用户再滑一下会重试 */
    } finally {
      this._loadingMore = false;
      this.setData({ loadingMore: false });
    }
  },

  onReachBottom() {
    this.loadMore();
  },

  // 待办数量角标：管理员最需要的是「有几张单等我开单 / 等我发货」。
  // ⚠️ 必须在**全量订单**上算，不能在筛选后的列表上算 —— 筛选时角标会跟着变，
  //   用户点「待开单」后角标归零、但其实还有别的待开单，反而更看不懂。
  //   这两个计数是「待办」而不是「导航」，语义上就该永远反映全量。
  computeCounts() {
    const all = this.data.allOrders || [];
    let waitBill = 0;    // 待开单：ERP 里还没单据
    let waitShip = 0;    // 待发货：还没发货（不论是否已开单）
    all.forEach(function (o) {
      if (!o.erpSynced) waitBill++;
      if (o.status === 'pending') waitShip++;
    });
    this.setData({
      countWaitBill: waitBill,
      countWaitShip: waitShip
    });
  },

  // 搜索 / 筛选 / 折叠 全部在本地对 allOrders 处理
  // onFirstRender 为函数时，在首次渲染后调用它（用来自动展开最近一天）——
  // 必须等 dayGroups 算出来才知道「最近一天」是哪天，所以放在 setData 回调里。
  applyFilter(onFirstRender) {
    const kw = (this.data.keyword || '').trim().toLowerCase();
    const sf = this.data.statusFilter;
    let list = this.data.allOrders;
    // 开单维度筛选（云端不支持按开单过滤，仍本地筛）：unpaid = 待开单，paid = 已开单
    if (sf === 'unpaid') list = list.filter(function (o) { return !o.erpSynced; });
    else if (sf === 'paid') list = list.filter(function (o) { return !!o.erpSynced; });
    // 发货维度（pending / shipped / received）已在服务端按 status 过滤（见 _remoteStatus），
    // 本地不再重复过滤 —— 这样筛选结果覆盖全量订单，与待办角标数字一致。
    if (kw) {
      list = list.filter(function (o) {
        const no = (o.orderNo || '').toLowerCase();
        const items = (o.items || []).map(function (p) {
          return ((p.model || '') + ' ' + (p.unit || '')).toLowerCase();
        }).join(' ');
        // 管理员还要能按客户名 / ERP 客户名搜（「张总的单在哪」）
        const cust = ((o.customerText || '') + ' ' + (o.customerErp || '')).toLowerCase();
        return no.indexOf(kw) >= 0 || items.indexOf(kw) >= 0 || cust.indexOf(kw) >= 0;
      });
    }
    // 按 createdAt 的日期分组（ISO 日期串按字典序即时间序）
    const map = {};
    list.forEach(function (o) {
      const dt = o.createdAt ? new Date(o.createdAt) : null;
      const key = (dt && !isNaN(dt.getTime())) ? fmtDate(dt) : '未知日期';
      if (!map[key]) map[key] = { date: key, label: fmtLabel(dt), orders: [] };
      map[key].orders.push(o);
    });
    const sorted = Object.keys(map).map(function (k) { return map[k]; })
      .sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });

    // 实际生效的展开集合 = 白名单 + 「兜底的最近一天」。
    // 为什么在**这里**兜底而不是等渲染完再补：搜索/筛选会改变分组（最近一天可能被筛掉），
    // 靠回调补一次只能覆盖首次载入，一搜就又变成全折叠了。
    // 用户手动操作过折叠（everExpanded）之后完全尊重用户，不再自动展开 —— 否则跟用户打架。
    const expanded = (this.data.expandedDates || []).slice();
    if (!this.data.everExpanded && sorted.length) {
      const hasOpen = sorted.some(function (g) { return expanded.indexOf(g.date) >= 0; });
      if (!hasOpen) expanded.push(sorted[0].date);   // sorted[0] 就是最近一天（倒序）
    }
    const groups = sorted.map(function (g) {
      return Object.assign({}, g, { collapsed: expanded.indexOf(g.date) < 0 });
    });
    // 是否存在折叠项 → 决定「一键展开 / 一键折叠」按钮的文案与可用状态
    const allCollapsed = groups.length > 0 && groups.every(function (g) { return g.collapsed; });
    this.setData({
      dayGroups: groups,
      allCollapsed: allCollapsed,
      // 只有一组日期时一键按钮无意义，禁用掉
      canToggleAll: groups.length > 1 || (groups.length === 1 && groups[0].collapsed)
    }, onFirstRender ? function () { onFirstRender(groups); } : undefined);
  },

  // 首次载入 / 下拉刷新：只展开最近一天，其余全折叠。
  // 用户手动操作过折叠之后就不再自动重置 —— 否则每刷新一次就把人家点开的日期全收起来，很烦。
  resetCollapse(groups) {
    if (this.data.everExpanded) return;
    const latest = groups.length ? [groups[0].date] : [];
    this.setData({ expandedDates: latest });
    // ⚠️ 必须重算一次：dayGroups 里的 collapsed 是**改 expandedDates 之前**算出来的，
    // 不重算的话「最近一天」在界面上仍然是折叠的（数据对、界面对不上，最难自查的一类 bug）。
    this.applyFilter();
  },

  onSearch(e) {
    this.setData({ keyword: e.detail.value });
    this.applyFilter();
  },
  clearSearch() {
    this.setData({ keyword: '' });
    this.applyFilter();
  },
  // 当前筛选是否走服务端按发货状态拉取
  _remoteStatus() {
    const f = this.data.statusFilter;
    return (f === 'pending' || f === 'shipped' || f === 'received') ? f : '';
  },
  setFilter(e) {
    const f = e.currentTarget.dataset.f;
    if (f === this.data.statusFilter) return;
    // 切筛选一律回服务端重拉第一页：发货状态筛选要全量准确（不能只筛已载入的 50 条）；
    // 同时清掉旧的展开白名单，让新结果自动展开最近一天（否则全折叠看起来像没数据）。
    this.setData({ statusFilter: f, expandedDates: [], everExpanded: false });
    this.load();
  },
  toggleDay(e) {
    const date = e.currentTarget.dataset.date;
    const expanded = this.data.expandedDates.slice();
    const i = expanded.indexOf(date);
    if (i >= 0) expanded.splice(i, 1); else expanded.push(date);
    this.setData({ expandedDates: expanded, everExpanded: true });
    this.applyFilter();
  },

  // 一键全展开 / 全折叠：切到「全展开」时把所有日期都放进白名单；
  // 切到「全折叠」时清空白名单（不是把所有日期塞进折叠黑名单）。
  toggleAllDays() {
    const dates = this.data.dayGroups.map(function (g) { return g.date; });
    // ⚠️ 判定必须跟按钮文案同源：文案由 allCollapsed 决定，所以动作也必须由 allCollapsed 决定。
    // 之前按「白名单里是不是全都有」判断，但白名单只有最近一天、界面上却是「最近一天展开 + 其余折叠」，
    // 两者对不上 → 按钮写着「全部折叠」，点下去却变成全部展开（v1.0.72 修）。
    const shouldExpand = !!this.data.allCollapsed;   // 当前全折叠 → 一键展开；否则一键折叠
    this.setData({
      expandedDates: shouldExpand ? dates : [],
      everExpanded: true
    });
    this.applyFilter();
  },

  // 删除订单：用户删自己的、管理员删任意人的；已开单 / 已发货的由云端拒绝。
  // 只对「待开单 + 待发货」的订单开放，其余按钮灰化并直接写明原因 ——
  // 宁可把「为什么不能删」写死在卡片上，也不要让用户点一下才发现不行。
  //
  // 交互铁律：点击瞬间必须留痕迹。确认框取消也要回一句「已取消，订单未删除」，
  // 否则用户遇到任何静默失败都只能描述成「点了没反应」。
  async onDeleteOrder(e) {
    const id = e.currentTarget.dataset.id;
    const no = e.currentTarget.dataset.no || '';
    if (!id) { wx.showToast({ title: '订单数据未载入，下拉刷新后再试', icon: 'none' }); return; }
    const o = (this.data.allOrders || []).filter(function (x) { return x.orderId === id; })[0];
    if (!o) { wx.showToast({ title: '找不到这张订单，下拉刷新后再试', icon: 'none' }); return; }
    if (!o.canDelete) { wx.showToast({ title: o.deleteReason || '该订单不能删除', icon: 'none' }); return; }
    if (this.data.deletingId) { wx.showToast({ title: '正在删除中，请稍候', icon: 'none' }); return; }

    const r = await confirm({
      title: '删除订单',
      content: '订单 ' + (o.orderNo || no) + ' 删除后不可恢复，确定删除？',
      confirmText: '删除',
      cancelText: '取消'
    });
    if (!r.ok) {
      // r.raw 有值 = 弹窗压根没弹出来（多半是按钮文案超 4 字），必须说出来而不是静默
      if (r.raw) wx.showToast({ title: '确认框弹出失败：' + r.raw, icon: 'none' });
      else wx.showToast({ title: '已取消，订单未删除', icon: 'none' });
      return;
    }

    this.setData({ deletingId: id });
    try {
      await deleteOrder({ orderId: id });
    } catch (err) {
      // 本地演示订单（云函数里没有这条记录）→ 从本地存储删掉，也算成功，
      // 否则用户删自己的演示单永远失败，看着像功能坏了。
      const msg = (err && err.message) || '删除失败';
      const local = wx.getStorageSync('localOrders') || [];
      const hit = local.filter(function (x) { return x.orderId === id; })[0];
      if (!hit) {
        this.setData({ deletingId: '' });
        wx.showToast({ title: msg, icon: 'none', duration: 2500 });
        return;
      }
      wx.setStorageSync('localOrders', local.filter(function (x) { return x.orderId !== id; }));
    }
    // 删完：本地全量里摘掉它再重算，不再整页 load —— 整页 load 会把用户手动展开的日期全收起来。
    const rest = (this.data.allOrders || []).filter(function (x) { return x.orderId !== id; });
    this.setData({ allOrders: rest, deletingId: '' });
    this.applyFilter();
    this.computeCounts();
    wx.showToast({ title: '订单已删除' });
  },

  // 点击整张订单卡 = 进入订单详情（管理员与顾客同一口径）。
  // ⚠️ 旧版「点卡片直接把商品退回购物车」已下线：管理员点单是要开单/发货，
  //    被塞进购物车会打断动线；顾客也只是想先看一眼。要改数量走详情页的「退回购物车编辑」。
  goDetail(e) {
    const id = e.currentTarget.dataset.id;
    const no = e.currentTarget.dataset.no;
    if (!id) { wx.showToast({ title: '订单数据未载入，下拉刷新后再试', icon: 'none' }); return; }
    // 🚨 入口标志必须跟「入口」走（_adminEntry = 本次是从「订单管理」还是「我的订单」进来），
    //    绝不能用 this.data.admin —— v1.5.57 起 data.admin 回归了**身份**口径（管理员恒 true），
    //    用它拼 &admin=1 会让「我的订单」进详情也被当成管理入口，库存列全部回显（11-06 事故）。
    wx.navigateTo({
      url: '/pages/order/detail?orderId=' + id + '&orderNo=' + (no || '') + (this._adminEntry ? '&admin=1' : '')
    });
  }
}));
