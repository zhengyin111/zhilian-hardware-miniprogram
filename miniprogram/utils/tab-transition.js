// utils/tab-transition.js —— 三栏（产品 / 购物车 / 我的）左右切换「水滴」过渡（v1.5.86）
//
// 为什么只做目标页进场动画：
//   wx.switchTab 是原生切换，旧页面立刻销毁，没有自定义转场 API，做不出「旧页滑出 + 新页滑入」。
//   退而求其次的最优解：点击 Tab Bar 时记住方向，目标页 onShow 时按方向加一个类，
//   让新页从对应一侧带挤压回弹地进场（app.wxss 里的 .tab-enter-left / .tab-enter-right）。
//
// 时序：tab bar 的 onTabTap → mark(旧, 新) → wx.switchTab → 目标页 onShow → applyEnter(page)
// 过期：切 Tab 后页面实例可能要几百毫秒才 ready，给 1500ms 窗口；超时不再播，避免回流误触发。
const TTL = 1500;
let pending = '';
let pendingAt = 0;

function mark(fromIdx, toIdx) {
  if (fromIdx === toIdx) return;
  pending = toIdx > fromIdx ? 'right' : 'left';
  pendingAt = Date.now();
}

function consume() {
  if (!pending) return '';
  const dir = pending;
  pending = '';
  if (Date.now() - pendingAt > TTL) return '';
  return dir;
}

// 目标页 onShow 里调用：有方向才播，播完 620ms（> 560ms 动画时长）摘掉类
function applyEnter(page) {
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

module.exports = { mark, consume, applyEnter };
