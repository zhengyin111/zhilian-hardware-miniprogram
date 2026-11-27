// utils/feedback.js
// 统一交互反馈层（v1.5.14）
// 把全站的 toast / loading / 振动反馈收敛到一处，风格一致、调用一致，
// 后续页面「谁改动谁接」，无需每处重写样式。
//
// 设计约定：
//   · 成功（fb.success）：带勾图标，短提示（1.5s），用于「存好了 / 已删除」这类明确结果
//   · 普通提示（fb.info）：无图标纯文字（2s），用于「已退出代客 / 已重新加载」等
//   · 错误结论（fb.error）：无图标纯文字、略长（2.6s），让人看清为什么失败；
//     仅用于不值得弹窗的轻错，硬失败仍走 wx.showModal（见 utils/modal.js）
//   · 振动（fb.haptic/fb.tap）：轻触用 'light'，关键操作（下单 / 删除）用 'medium' 兜底

const DURATION = { brief: 1500, normal: 2000, long: 2600 };

// 底层 toast：title 可为字符串，或 {title, icon, duration, mask}
function toast(title, opts) {
  const o = (typeof title === 'object' && title)
    ? title
    : Object.assign({}, opts, { title: String(title == null ? '' : title) });
  return new Promise(function (resolve) {
    wx.showToast({
      title: o.title || '',
      icon: o.icon || 'none',
      duration: o.duration || DURATION.normal,
      mask: !!o.mask,
      success: function () { resolve(true); },
      fail: function () { resolve(false); }
    });
  });
}

function success(title, opts) {
  return toast(Object.assign({ icon: 'success', duration: DURATION.brief, title: title }, typeof opts === 'object' ? opts : null));
}

function info(title, opts) {
  return toast(Object.assign({ icon: 'none', duration: DURATION.normal, title: title }, typeof opts === 'object' ? opts : null));
}

// 错误结论：无图标纯文字、略长。不盖过 modal，仅用于不值得弹窗的轻错
function error(title, opts) {
  return toast(Object.assign({ icon: 'none', duration: DURATION.long, title: title }, typeof opts === 'object' ? opts : null));
}

// 振动反馈：封装 wx.vibrateShort，失败静默（部分设备 / 无振动硬件会 fail，绝不能抛错打断业务）
function haptic(type) {
  if (typeof wx.vibrateShort !== 'function') return;
  try {
    wx.vibrateShort({ type: type || 'light' });
  } catch (e) { /* 忽略：无振动硬件或基础库不支持 */ }
}

// 轻触反馈：列表 / 卡片点击时的极短振动（用于「点到了」的确认感）
function tap() { haptic('light'); }

// 关键操作反馈：下单 / 删除等需要更强确认感的场景
function impact() { haptic('medium'); }

// 带 loading 遮罩的异步操作：自动隐藏、错误向上抛（调用方自行决定是否再提示）
function withLoading(fn, opts) {
  const o = opts || {};
  wx.showLoading({ title: o.title || '处理中', mask: o.mask !== false });
  const done = function () { try { wx.hideLoading(); } catch (e) {} };
  try {
    return Promise.resolve().then(fn).then(function (r) { done(); return r; }, function (e) { done(); throw e; });
  } catch (e) {
    done();
    throw e;
  }
}

module.exports = { DURATION, toast, success, info, error, haptic, tap, impact, withLoading };
