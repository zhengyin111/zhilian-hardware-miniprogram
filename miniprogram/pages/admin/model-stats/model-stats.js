// pages/admin/model-stats/model-stats.js —— AI 模型表现（v1.6.141）
// 读 config/aiModelStats（aiChat 每次对话结束写一条，按天聚合）：按天列出各模型的成功/失败次数、平均耗时。
// 仅超管可看（服务端校验）；另外把「回答赞/踩」的累计数一并展示。
const { themed } = require('../../../utils/theme');
const ai = require('../../../services/ai');

function fmtSec(ms) {
  const n = Number(ms) || 0;
  if (!n) return '—';
  const sec = n / 1000;
  return sec < 10 ? sec.toFixed(1) + 's' : Math.round(sec) + 's';
}

Page(themed({
  data: {
    loading: true,
    noAuth: false,
    days: [],        // [{ day, ok, fail, avgMsText, okRate, models: [{model, ok, fail, avgMsText, okRate}] }]
    feedback: { up: 0, down: 0, total: 0 },
    fbLoaded: false
  },

  onLoad() { this.load(); },
  onShow() { if (!this.data.loading) this.load(); },

  async load() {
    this.setData({ loading: true });
    try {
      const r = await ai.modelStats();
      if (!r || !r.success) {
        const msg = (r && r.errMsg) || '加载模型表现失败';
        if (/仅超管/.test(msg)) { this.setData({ loading: false, noAuth: true, days: [] }); return; }
        wx.showToast({ title: msg, icon: 'none' });
        this.setData({ loading: false, days: [] });
        return;
      }
      const days = (r.days || []).map(function (d) {
        const models = (d.models || []).map(function (m) {
          const total = (Number(m.ok) || 0) + (Number(m.fail) || 0);
          return {
            model: m.model || '未命名',
            ok: Number(m.ok) || 0,
            fail: Number(m.fail) || 0,
            avgMsText: fmtSec(m.avgMs),
            okRate: total ? Math.round(((Number(m.ok) || 0) / total) * 100) : 0
          };
        });
        const t = (Number(d.ok) || 0) + (Number(d.fail) || 0);
        return {
          day: d.day || '',
          ok: Number(d.ok) || 0,
          fail: Number(d.fail) || 0,
          avgMsText: fmtSec(d.avgMs),
          okRate: t ? Math.round(((Number(d.ok) || 0) / t) * 100) : 0,
          models: models
        };
      });
      this.setData({ days: days, loading: false, noAuth: false });
    } catch (e) {
      this.setData({ loading: false });
      wx.showToast({ title: '加载模型表现失败', icon: 'none' });
    }
    // 顺手拉一下赞/踩累计
    try {
      const f = await ai.feedbackStats();
      if (f && f.success) this.setData({ feedback: { up: f.up || 0, down: f.down || 0, total: f.total || 0 }, fbLoaded: true });
    } catch (e2) {}
  },

  goBack() { wx.navigateBack({ delta: 1 }); },
  noop() {}
}));
