// utils/tab-host.js —— 单页面四栏切换（v1.5.136 三栏 → v1.6.2 增加 AI 配单）
//
// 背景（用户反复反馈「点 dock 切页先闪白再到页面」）：
//   微信 switchTab 会切换/新建 WebView，中间露出的原生窗口底层只跟随「系统」深浅色
//   （theme.json 按系统主题取值）。用户在小程序里强制夜间、系统仍浅色时，任何 page-meta /
//   wx.setBackgroundColor 都盖不住这一瞬间 → 每次首次切栏都会闪一下浅底。
//   根治办法：不再切原生页面。产品 / AI配单 / 购物车 / 我的 四个视图都挂在唯一的 tab 宿主页
//   （pages/index/index）里，dock 切换只做同一 WebView 内的显隐，零原生转场、零白闪。
//
// 三个原页面路径仍保留在 app.json tabBar.list（微信要求至少 2 个 tab），
// pages/cart/cart 与 pages/mine/mine 变成轻量壳：只写 pending 再切回宿主页。
// v1.6.2：dock 新增「AI 配单」栏（位于购物车与产品之间，索引 1）→ 原购物车 1→2、我的 2→3。
const HOST_ROUTE = 'pages/index/index';
const HOST_URL = '/pages/index/index';
const PENDING_KEY = 'ui.pendingTab';
// 顺序必须与 custom-tab-bar TABS / _tabIdx 完全一致：产品 0 / AI配单 1 / 购物车 2 / 我的 3
const KEYS = ['index', 'ai', 'cart', 'mine'];
const TITLES = {
  index: '数通&布线订单报价',
  ai: 'AI 配单',
  cart: '购物车',
  mine: '我的'
};

// 路径 / 栏位名 / 带 query 的地址 → 栏位 key（index | ai | cart | mine），无法识别返回 ''
function keyOf(input) {
  if (!input) return '';
  const s = String(input).trim();
  if (KEYS.indexOf(s) >= 0) return s;
  const path = s.split('?')[0].replace(/^\/+/, '');
  if (/(^|\/)pages\/index\/index$/.test(path)) return 'index';
  if (/(^|\/)pages\/ai\/ai$/.test(path)) return 'ai';
  if (/(^|\/)pages\/cart\/cart$/.test(path)) return 'cart';
  if (/(^|\/)pages\/mine\/mine$/.test(path)) return 'mine';
  return '';
}

function titleOf(key) { return TITLES[key] || TITLES.index; }

function setPending(key) {
  const k = keyOf(key);
  if (!k) return;
  try { wx.setStorageSync(PENDING_KEY, k); } catch (e) { /* 忽略 */ }
}

function takePending() {
  let v = '';
  try { v = wx.getStorageSync(PENDING_KEY) || ''; } catch (e) { v = ''; }
  if (v) { try { wx.removeStorageSync(PENDING_KEY); } catch (e) { /* 忽略 */ } }
  return keyOf(v);
}

function clearPending() {
  try { wx.removeStorageSync(PENDING_KEY); } catch (e) { /* 忽略 */ }
}

function topPage() {
  const ps = getCurrentPages();
  return ps && ps.length ? ps[ps.length - 1] : null;
}

// 当前页就在单页面宿主里：直接调用宿主内部切栏（不走原生页面切换）
function hostPage() {
  const p = topPage();
  return p && p.route === HOST_ROUTE && typeof p.switchTabTo === 'function' ? p : null;
}

// 统一入口：任意页面想「去产品 / 购物车 / 我的」都调它。
//   · 已在宿主页：直接内部切栏（零跳转、零闪白）；
//   · 在其他页面：记住目标栏位，switchTab 回唯一的宿主页，由宿主 onShow 消费。
function goTab(target, opts) {
  const key = keyOf(target) || 'index';
  const opts2 = opts || {};
  const host = hostPage();
  if (host) {
    host.switchTabTo(key);
    if (typeof opts2.complete === 'function') { try { opts2.complete(); } catch (e) { /* 忽略 */ } }
    return;
  }
  setPending(key);
  wx.switchTab({
    url: HOST_URL,
    fail: function (err) { if (typeof opts2.fail === 'function') opts2.fail(err); },
    complete: function (res) { if (typeof opts2.complete === 'function') opts2.complete(res); }
  });
}

module.exports = {
  HOST_ROUTE, HOST_URL, KEYS, PENDING_KEY,
  keyOf, titleOf, setPending, takePending, clearPending, hostPage, topPage, goTab
};
