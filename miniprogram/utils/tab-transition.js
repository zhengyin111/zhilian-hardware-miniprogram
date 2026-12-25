// utils/tab-transition.js —— 三栏（产品 / 购物车 / 我的）切换过渡状态（v1.5.87 建，v1.5.90 修时序）
//
// ① 页面进场动画（tab-enter-left / tab-enter-right）：
//    用户反馈 560ms 整页跳入偏生硬 → v1.5.87 起**暂时关闭**（ENABLE_ENTER = false）。
//    链路（mark / consume / applyEnter）、三页根节点上的 {{tabEnter}}、app.wxss 的 keyframes 全部保留，
//    以后要把页面进场动画开回来，只改 ENABLE_ENTER 一个开关即可，不用重新接三页。
// ② Tab Bar 水滴滑块起点（v1.5.90 重做）：
//    custom-tab-bar 在每个 tab 页各有一份实例，跨页切换时靠这里记下「从哪一栏出发」。
//
// ⚠️ v1.5.90 修掉两个真实 BUG（用户反馈：选中框总是比页面慢半拍、起点会先跳到别的栏）：
//    旧版只有一份全局 slideFrom，任何 tab bar 实例的 attached() 都能 takeStart() 抢走它，
//    且起点取自实例自己的 this.data.selected（可能是上一次 onTabTap 写入的目标值）。
//    于是：① 动画要等目标页 onShow → selectTab 才播（页面早已上屏）；
//          ② 抢到过期起点时，新页首帧把滑块摆到「我的」，再从「我的」滑向「产品」。
//    现在改成「权威当前栏位 currentIdx」+「按目标栏位认领的一次性过渡 claim(toIdx)」：
//      - current() 是选中态唯一真源，attached() 首帧直接把滑块摆到目标栏位；
//      - claim() 只把过渡交给 to 匹配的那一页，过期/错页一律作废，绝不串栏；
//      - 动画在 attached() 首帧就开播（keyframes 的 0% 就是旧栏位），不再等 onShow。
const ENABLE_ENTER = false; // 页面进场动画总开关：暂关（用户要求先取消，后续需要再开）
const TTL = 1500;

let pending = '';
let pendingAt = 0;
let slideFrom = -1;        // 旧版一次性起点（保留给 takeStart 兜底，claim 会同步清掉）
let slideAt = 0;

// 权威状态：当前选中的栏位（0 产品 / 1 AI配单 / 2 购物车 / 3 我的；v1.6.2 由三栏扩展为四栏）
let currentIdx = 0;
// 待播放的一次性过渡：只有 to 匹配的那一页 tab bar 能认领
let transition = null;     // { from, to, at }

function current() { return currentIdx; }
function setCurrent(idx) {
  const n = Number(idx);
  if (n === 0 || n === 1 || n === 2 || n === 3) currentIdx = n;
}

function mark(fromIdx, toIdx, toPath) {
  const from = Number(fromIdx);
  const to = Number(toIdx);
  if (from === to) return;
  pending = to > from ? 'right' : 'left';
  pendingAt = Date.now();
  slideFrom = from;
  slideAt = Date.now();
  transition = { from: from, to: to, at: Date.now(), path: toPath || '' };
  currentIdx = to; // 点下那一刻，选中态就归到目标栏（权威真源）
}

// 目标栏位的 tab bar 认领过渡：to / 页面路径都对得上才给，且超期作废。
// 不匹配时**不清除** transition —— 预加载的隐藏页 tab bar 先跑 attached 也不会把真正目标页的过渡抢走。
function claim(toIdx, pagePath) {
  const tr = transition;
  if (!tr) { slideFrom = -1; return null; }
  const pathOk = !tr.path || !pagePath || tr.path === pagePath;
  if (Number(toIdx) !== tr.to || !pathOk) return null;
  transition = null;
  // 认领成功才清掉旧版一次性起点，避免 takeStart() 又播一次
  slideFrom = -1;
  if (Date.now() - tr.at > TTL) return null;
  return { from: tr.from, to: tr.to };
}

function consume() {
  if (!pending) return '';
  const dir = pending;
  pending = '';
  if (Date.now() - pendingAt > TTL) return '';
  return dir;
}

// 旧版一次性取起点（兼容链路，正常路径已由 claim 取代；claim 会先清掉 slideFrom）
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

module.exports = { ENABLE_ENTER, mark, consume, takeStart, applyEnter, current, setCurrent, claim };
