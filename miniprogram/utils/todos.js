// utils/todos.js —— 「我的」待处理角标（v1.5.87）
//
// 数据源：云函数 pendingCounts（只 count，不返明细）→ 缓存在本模块原始计数 raw 上。
// 消费方：
//   · custom-tab-bar：「我的」Tab 角标 = 各可见待处理项之和（tabTotal），实时随 onChange 更新
//   · pages/mine/mine：每个细分卡片自己的角标（我的订单 / 我的报价单 / 订单管理 / 客户与授权）
//
// 身份换算（管理员 ↔ 经销商视角切换）在本地 derive() 里做，不重新打接口：
//   管理员视角：管理员的待办集中在「订单管理」「客户与授权」，「我的订单」不重复挂角标；
//   顾客 / 经销商视角：「我的订单」显示本人未完成订单数，管理入口角标归 0。
// 缓存（v1.8.155）：sync() 默认在缓存有效期 STALE_MS（60s）内直接复用上次结果，不再打接口 ——
//   三个 tab 页 onShow、custom-tab-bar 切栏都会触发 sync()，以前只做了 2 秒节流，
//   来回切栏/切页每次都真发 pendingCounts（7 天 1558 次，调用量第 2 大来源）。
//   强制刷新走 sync(true)（登录身份落定、下单/发货/审核等动作后），不会漏实时性。
const { callFunction } = require('./cloud');
const { isDealerView } = require('./auth');

let raw = null;      // 云端原始计数（最近一次成功结果）
let at = 0;          // 最近一次成功时间戳
let loading = false; // 是否在途
const listeners = [];

// 缓存有效期 60s（v1.5.107）：热启动（微信里重新进入，进程未被杀）时模块缓存还在，
// 旧计数会先渲染出来 —— 用户看到的是上一次会话的残留角标（如 64），几秒后拉到新数才纠正。
// 过期后一律按「未加载」处理：角标先隐藏，onShow 触发的 sync 拉回新数后再亮。
const STALE_MS = 60000;

function derive() {
  // 登录未就绪（冷启动首帧 / login 回包未到）：一律按空角标渲染。
  // 否则 sync 回包早于登录时，管理员的全站待办会按访客视角错挂到「我的订单」
  //（管理员自己开单，本人订单 ≈ 全站单，数字看着完全像真的）。
  let app = null;
  try { app = getApp(); } catch (e) { /* App 未注册时 getApp 抛错，按未就绪处理 */ }
  const loginDone = !!(app && app.globalData && app.globalData.loginDone);
  // v1.6.60：管理员身份以 pendingCounts 服务端返回的 raw.isAdmin 为准（超管 / users.role==='admin'），
  // 不再用前端 globalData.isAdmin() —— 超管取消员工平台管理员后，员工热启动（进程未杀）时
  // globalData 可能还停在旧 admin 身份，会把全站待办角标（99+）继续挂在「我的 / 我的订单」上。
  const serverAdmin = !!(raw && raw.isAdmin);
  const dealerView = loginDone && serverAdmin && isDealerView();
  const adminView = loginDone && serverAdmin && !dealerView;
  if (!raw || !loginDone || (at && Date.now() - at > STALE_MS)) {
    return { isAdmin: adminView, myOrders: 0, quotes: 0, adminOrders: 0, adminCert: 0, companyInvites: 0, tabTotal: 0 };
  }
  let myOrders = Number(raw.myOrders) || 0;
  // v1.5.137：真实管理员切到「经销商/工程商视角」——「我的订单」排除管理员代客开的单
  // （云端 myOrdersSelf；代客单 _openid 记的是开单管理员，不排除会把 65 张客户单挂成他的待办）。
  if (dealerView) myOrders = Number(raw.myOrdersSelf) || 0;
  const quotes = Number(raw.quoteDraft) || 0;
  const adminOrders = Number(raw.adminOrders) || 0;
  const adminCert = Number(raw.adminCert) || 0;
  // v1.6.147：待接受的「公司邀请」数（对方已有公司也允许邀请 → 接受即自动注销原公司）
  const companyInvites = Number(raw.companyInvites) || 0;
  const b = {
    isAdmin: adminView,
    myOrders: adminView ? 0 : myOrders,
    quotes: quotes,
    adminOrders: adminView ? adminOrders : 0,
    adminCert: adminView ? adminCert : 0,
    companyInvites: companyInvites
  };
  b.tabTotal = b.myOrders + b.quotes + b.adminOrders + b.adminCert + b.companyInvites;
  return b;
}

function notify() {
  const b = derive();
  for (let i = 0; i < listeners.length; i++) {
    try { listeners[i](b); } catch (e) { /* 单个订阅方异常不影响其它 */ }
  }
}

function currentBadges() {
  // 缓存过期（在页面上停留超过 60s、或热启动残留）：先按空角标返回，
  // 同时静默补一次拉取 —— 拉到新数 notify() 后角标立刻回来，不会一直空着。
  if (raw && at && Date.now() - at > STALE_MS && !loading) sync();
  return derive();
}

// 订阅角标变化：fn(badges)，返回取消订阅函数
function onChange(fn) {
  if (typeof fn !== 'function') return function () {};
  listeners.push(fn);
  return function () {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

// 拉取待处理计数：默认在缓存有效期（60s）内复用结果；force=true 立即拉（下单 / 发货 / 审核等动作后可用）
function sync(force) {
  const now = Date.now();
  if (!force) {
    if (loading) return Promise.resolve(derive());
    // v1.8.155：以前这里只拦 2 秒（节流），60 秒缓存形同虚设 → 每次切 tab 都真发一次；
    //   现在缓存未过期且非强制刷新时直接复用，角标数据本身分钟级变化，无感知。
    if (at && now - at < STALE_MS) return Promise.resolve(derive());
  }
  loading = true;
  return callFunction('pendingCounts', {}).then(function (res) {
    loading = false;
    if (res && res.success !== false) {
      raw = res;
      at = Date.now();
      notify();
    }
    return derive();
  }).catch(function () {
    loading = false;
    return derive();
  });
}

// 本地视角切换（管理员 ↔ 经销商）时用缓存重算并广播，不打接口
function recompute() {
  notify();
  return derive();
}

module.exports = { sync, currentBadges, onChange, recompute };
