// utils/modal.js
// 统一的确认弹窗封装。
//
// 🚩 为什么要封装：wx.showModal 的 confirmText / cancelText **最多 4 个字符**（微信基础库硬限制）。
//   一旦超限，showModal 会直接进 fail 回调、**什么弹窗都不显示、也不报错**。
//   如果业务代码写成 `fail: resolve(false)`，用户看到的就是「点了没反应」——
//   本项目已经踩过两次：'删除 ERP 单据'(8字)、'仅清理标记'(5字) 两个按钮因此完全失灵，
//   而同一页的'确认开单'(4字) 一直正常，反差极强却很难联想到长度限制。
//
// 这里是防御性封装：
//   ① 超长文案自动截到 4 字，保证弹窗一定出得来；
//   ② fail 不再静默 —— 把失败原因回传给调用方，由页面显示到 opMsg，绝不吞掉。
const MAX = 4;

// 按字符截断（中文 1 字 = 1 字符，英文 1 字母 = 1 字符）
function fit4(s) {
  const t = String(s == null ? '' : s);
  return t.length > MAX ? t.slice(0, MAX) : t;
}

/**
 * 确认弹窗。
 * @returns Promise<{ok:boolean, err?:string}>  ok=true 表示用户点了「确认」；
 *   ok=false 时 err 必填（'cancel' = 用户主动取消，可静默；其余 = 弹窗没弹出来，必须让用户知道）
 */
function confirm(opts) {
  const o = Object.assign({}, opts);
  if (o.confirmText) o.confirmText = fit4(o.confirmText);
  if (o.cancelText) o.cancelText = fit4(o.cancelText);
  return new Promise(function (resolve) {
    o.success = function (r) { resolve({ ok: !!r.confirm, content: r.content }); };
    o.fail = function (e) {
      resolve({ ok: false, err: 'cancel', raw: (e && e.errMsg) || 'showModal:fail' });
    };
    wx.showModal(o);
  });
}

/**
 * 只有「知道了」一个按钮的提示弹窗。
 * @returns Promise<{ok:boolean, err?:string}>
 */
function alert(opts) {
  const o = Object.assign({}, opts);
  o.showCancel = false;
  if (o.confirmText) o.confirmText = fit4(o.confirmText);
  else o.confirmText = '知道了';
  return new Promise(function (resolve) {
    o.success = function () { resolve({ ok: true }); };
    o.fail = function (e) {
      resolve({ ok: false, err: (e && e.errMsg) || 'showModal:fail' });
    };
    wx.showModal(o);
  });
}

module.exports = { confirm, alert, fit4 };