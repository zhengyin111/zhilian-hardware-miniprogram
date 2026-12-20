// 通用设置（v1.5.114）：外观模式（日间/夜间/跟随系统）+ 主题（通用/圣诞）
// + 提交运行日志（已合并原「发给开发者」：日志 + 文字 + ≤4 张截图一次提交）。
const { themed } = require('../../utils/theme');
const theme = require('../../utils/theme');
const { callFunction } = require('../../utils/cloud');
const applog = require('../../utils/applog');
const version = require('../../utils/version');

Page(themed({
  data: {
    mode: 'system',   // light | dark | system
    theme: 'christmas', // default | christmas（首次默认开启圣诞）
    modes: [
      { key: 'light', label: '日间' },
      { key: 'dark', label: '夜间' },
      { key: 'system', label: '跟随系统' }
    ],
    // v1.5.118：两组设置都默认折叠，折叠态用摘要显示当前值
    appearanceOpen: false,
    logOpen: false,
    modeLabel: '跟随系统',
    themeLabel: '通用',
    // 提交运行日志时附带的问题说明与截图
    fbText: '',
    fbImages: [],     // 本地临时路径（提交时上传云存储换 fileID）
    fbBusy: false,
    logCount: 80,
    // v1.5.158：版本号（体验版/线上版取上传版本号，开发版回落兜底常量）
    appVersion: version.getVersionLabel()
  },

  onLoad() {
    const mode = theme.getMode();
    const t = theme.getTheme();
    this.setData({ mode: mode, theme: t, modeLabel: this._modeLabel(mode), themeLabel: t === 'christmas' ? '圣诞' : '通用', appVersion: version.getVersionLabel() });
  },

  _modeLabel(m) {
    return m === 'dark' ? '夜间' : (m === 'light' ? '日间' : '跟随系统');
  },

  // 折叠/展开：只切一个字段，两组互不联动，用户展开提交日志时外观仍保持折叠
  toggleAppearance() { this.setData({ appearanceOpen: !this.data.appearanceOpen }); },
  toggleLog() { this.setData({ logOpen: !this.data.logOpen }); },

  onMode(e) {
    const m = e.currentTarget.dataset.m;
    theme.setMode(m);
    this.setData({ mode: m, modeLabel: this._modeLabel(m) });
    wx.showToast({ title: m === 'dark' ? '已切换夜间' : (m === 'light' ? '已切换日间' : '已跟随系统'), icon: 'none' });
  },

  onTheme(e) {
    const t = e.currentTarget.dataset.t;
    theme.setTheme(t);
    this.setData({ theme: t, themeLabel: t === 'christmas' ? '圣诞' : '通用' });
    wx.showToast({ title: t === 'christmas' ? '🎄 圣诞主题已开启' : '已切回通用主题', icon: 'none' });
  },

  // ── 发给开发者 ──────────────────────────────────────────────
  onFbText(e) { this.setData({ fbText: e.detail.value }); },

  addFbImage() {
    const left = 4 - this.data.fbImages.length;
    if (left <= 0) return;
    wx.chooseMedia({
      count: left,
      mediaType: ['image'],
      sizeType: ['compressed'],
      success: (res) => {
        const add = (res.tempFiles || []).map((f) => f.tempFilePath);
        this.setData({ fbImages: this.data.fbImages.concat(add).slice(0, 4) });
      }
    });
  },

  removeFbImage(e) {
    const i = Number(e.currentTarget.dataset.i);
    const arr = this.data.fbImages.slice();
    arr.splice(i, 1);
    this.setData({ fbImages: arr });
  },

  previewFbImage(e) {
    const i = Number(e.currentTarget.dataset.i);
    const cur = this.data.fbImages[i];
    if (cur) wx.previewImage({ current: cur, urls: this.data.fbImages });
  },

  // ── 提交运行日志（v1.5.114：合并原「发给开发者」）────────────
  // 一次点击 = 最近 80 条日志 + 问题说明 + 最多 4 张截图，共用 submitLog 通道。
  async submitLogs() {
    if (this.data.fbBusy) return;
    this.setData({ fbBusy: true });
    const { fbText, fbImages } = this.data;
    const app = getApp();
    const gd = (app && app.globalData) || {};
    let route = '';
    try {
      const ps = getCurrentPages();
      route = (ps.length && ps[ps.length - 1] && ps[ps.length - 1].route) || '';
    } catch (e) { /* 取不到就不带 */ }
    let sys = {};
    try { sys = wx.getSystemInfoSync() || {}; } catch (e) { /* 兼容旧基础库 */ }
    const logs = applog.recent(80);
    wx.showLoading({ title: '提交日志中…', mask: true });
    try {
      // 截图先传云存储，fileID 与日志同一条提交，云端落 feedback 集合，企微里也能一起看到
      const fileIDs = [];
      for (let i = 0; i < fbImages.length; i++) {
        const ext = /\.png$/i.test(fbImages[i]) ? 'png' : 'jpg';
        const up = await wx.cloud.uploadFile({
          cloudPath: 'feedback/' + Date.now() + '-' + i + '.' + ext,
          filePath: fbImages[i]
        });
        fileIDs.push(up.fileID);
      }
      const res = await callFunction('notifyAdmin', {
        action: 'submitLog',
        logs: logs,
        text: fbText.trim(),
        images: fileIDs,
        ctx: {
          route: route,
          role: gd.role || '',
          nick: gd.realName || (gd.userInfo && gd.userInfo.nickName) || '',
          company: gd.company || '',
          model: sys.model || '',
          system: sys.system || '',
          SDKVersion: sys.SDKVersion || '',
          wxVersion: sys.version || ''
        }
      });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '提交失败');
      this.setData({ fbText: '', fbImages: [] });
      wx.showToast({ title: res.pushed === false ? '已保存（推送未配置）' : '日志已提交，谢谢反馈', icon: 'success' });
    } catch (err) {
      wx.hideLoading();
      wx.showModal({ title: '日志提交失败', content: String((err && err.message) || err), showCancel: false });
    } finally {
      this.setData({ fbBusy: false });
    }
  }
}));
