// utils/tab-transition.js —— 三栏（产品 / 购物车 / 我的）切换过渡状态（v1.5.87）
//
// ① 页面进场动画（tab-enter-left / tab-enter-right）：
//    用户反馈 560ms 整页跳入偏生硬 → v1.5.87 起**暂时关闭**（ENABLE_ENTER = false）。
//    链路（mark / consume / applyEnter）、三页根节点上的 {{tabEnter}}、app.wxss 的 keyframes 全部保留，
//    以后要把页面进场动画开回来，只改 ENABLE_ENTER 一个开关即可，不用重新接三页。
// ② Tab Bar 水滴滑块起点：
//    custom-tab-bar 在每个 tab 页各有一份实例，跨页切换时靠这里记下「从哪一栏出发」，
//    目标页 tab bar 的 selectTab() 取走后，让水滴从旧栏位滑到新栏位（左右滑动 + 拖尾光晕 + 落位回弹）。
//
// 时序：tab bar 的 onTabTap → mark(旧, 新) → wx.switchTab → 目标页 onShow → tabBar.selectTab(新)
// 过期：切 Tab 后页面实例可能要几百毫秒才 ready，给 1500ms 窗口；超时不再播，避免回流误触发。
const ENABLE_ENTER = false; // 页面进场动画总开关：暂关（用户要求先取消，后续需要再开）
const TTL = 1500;

let pending = '';
let pendingAt = 0;
let slideFrom = -1;
let slideAt = 0;

function mark(fromIdx, toIdx) {
  if (fromIdx === toIdx) return;
  pending = toIdx > fromIdx ? 'right' : 'left';
  pendingAt = Date.now();
  slideFrom = fromIdx;
  slideAt = Date.now();
}

function consume() {
  if (!pending) return '';
  const dir = pending;
  pending = '';
  if (Date.now() - pendingAt > TTL) return '';
  return dir;
}

// 目标页 tab bar 取水滴起点（一次性；超时作废，普通 navigateBack / 外部跳转不会误滑）
function takeStart() {
  if (slideFrom < 0) return -1;
  const f = slideFrom;
  slideFrom = -1;
  if (Date.now() - slideAt > TTL) return -1;
  return f;
}

// 目标页 onShow 里调用：有方向才播，播完 620ms（> 560ms 动画时长）摘掉类
function applyEnter(page) {
  if (!ENABLE_ENTER) return;
  const dir = consume();
  if (!dir || !page || typeof page.setData !== 'function') return;
  const cls = 'tab-enter-' + dir;
  if (page._tabEnterTimer) clearTimeout(page._tabEnterTimer);
  page.setData({ tabEnter: cls }, function () {
    page._tabEnterTimer = setTimeout(function () {
      page._tabEnterTimer = null;
      if (page.data && page.data.tabEnter === cls) page.setData({ tabEnter: '' });
    }, 620);
  });
}

module.exports = { ENABLE_ENTER, mark, consume, takeStart, applyEnter };
