// utils/version.js —— 小程序版本号展示（v1.5.162 起）
// 优先取微信官方「上传时填写的版本号」（体验版 / 线上版都有值，开发版为空），
// 开发版或读取失败时回落到 FALLBACK（每次发版同步更新这一个常量即可）。
const FALLBACK = '1.8.107';

function getVersion() {
  try {
    const info = wx.getAccountInfoSync && wx.getAccountInfoSync();
    const v = info && info.miniProgram && info.miniProgram.version;
    if (v) return String(v);
  } catch (e) { /* 老基础库不支持，走兜底 */ }
  return FALLBACK;
}

// 展示用：统一带 v 前缀，例：v1.5.158
function getVersionLabel() {
  return 'v' + getVersion();
}

module.exports = { FALLBACK: FALLBACK, getVersion: getVersion, getVersionLabel: getVersionLabel };
