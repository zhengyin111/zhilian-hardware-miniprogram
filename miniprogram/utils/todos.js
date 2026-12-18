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
// 节流：sync() 默认 2 秒内合并重复调用（三个 tab 页 onShow 都会触发，避免来回切页刷接口读数）。
const { callFunction } = require('./cloud');
const { isAdmin } = require('./auth');

let raw = null;      // 云端原始计数（最近一次成功结果）
let at = 0;          // 最近一次成功时间戳
let loading = false; // 是否在途
const listeners = [];

function derive() {
  const adminView = isAdmin();
  if (!raw) {
    return { isAdmin: adminView, myOrders: 0, quotes: 0, adminOrders: 0, adminCert: 0, tabTotal: 0 };
  }
  const myOrders = Number(raw.myOrders) || 0;
  const quotes = Number(raw.quoteDraft) || 0;
  const adminOrders = Number(raw.adminOrders) || 0;
  const adminCert = Number(raw.adminCert) || 0;
  const b = {
    isAdmin: adminView,
    myOrders: adminView ? 0 : myOrders,
    quotes: quotes,
    adminOrders: adminView ? adminOrders : 0,
    adminCert: adminView ? adminCert : 0
  };
  b.tabTotal = b.myOrders + b.quotes + b.adminOrders + b.adminCert;
  return b;
}

function notify() {
  const b = derive();
  for (let i = 0; i < listeners.length; i++) {
    try { listeners[i](b); } catch (e) { /* 单个订阅方异常不影响其它 */ }
  }
}

function currentBadges() {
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

// 拉取待处理计数：默认 2 秒节流；force=true 立即拉（下单 / 发货 / 审核等动作后可用）
function sync(force) {
  const now = Date.now();
  if (!force) {
    if (loading) return Promise.resolve(derive());
    if (at && now - at < 2000) return Promise.resolve(derive());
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
