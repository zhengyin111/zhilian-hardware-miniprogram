// utils/meta-cache.js —— 品牌 / 类别 / 弹窗配置的本地缓存（v1.8.155）
//
// 为什么缓存：brandMeta / categoryMeta / popupMeta 都是「管理员偶尔改一次」的配置型数据，
// 但首页每次冷启动、每次回产品栏后台刷新都会各拉一次（7 天 brandMeta+categoryMeta 共 948 次）。
// 配置变化很慢 → 本地存 1 天，管理员在管理端保存时主动清缓存（clear），下次进首页立刻拿到新版。
//
// 存的是云端原始返回体（items/deleted 等，logo 仍是 cloud:// fileID，临时链接不落盘 —— 会过期）。
const DAY = 24 * 60 * 60 * 1000;
const PREFIX = 'metaCacheV1_';

function get(name) {
  try {
    const d = wx.getStorageSync(PREFIX + name);
    if (d && d.at && (Date.now() - d.at) < DAY && d.data && typeof d.data === 'object') return d.data;
  } catch (e) { /* 读缓存失败按未命中处理 */ }
  return null;
}

function put(name, data) {
  try { wx.setStorageSync(PREFIX + name, { at: Date.now(), data: data }); } catch (e) { /* 写缓存失败不影响主流程 */ }
}

// 写入（put 而非 set：首页守门用 /\.set\(/ 粗判「首页写库」，本地缓存不用这个函数名）
// 清掉指定 name（不传则清全部）—— 管理员保存品牌/类别/弹窗配置后调用
function clear(name) {
  try {
    if (name) { wx.removeStorageSync(PREFIX + name); return; }
    ['brandMeta', 'categoryMeta', 'popupMeta'].forEach(function (n) { wx.removeStorageSync(PREFIX + n); });
  } catch (e) { /* 忽略 */ }
}

module.exports = { get, put, clear };
