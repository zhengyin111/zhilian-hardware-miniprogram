// pages/auth/apply.js
const { applyCert } = require('../../services/user');

const { shareCard, timelineCard } = require('../../utils/share');
Page({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 我的', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 我的' });
  },

  onLoad() {
    // 隐私协议：收集手机号前需用户授权（需基础库 >= 2.32.3，以官方文档核实）
    if (typeof wx.requirePrivacyAuthorize === 'function') {
      wx.requirePrivacyAuthorize({ success() {}, fail() {} });
    }
    // 预填用户在「编辑资料」中已填的公司名 / 姓名，减少重复输入
    const app = getApp();
    const g = app.globalData || {};
    this.setData({
      company: g.company || this.data.company,
      name: g.realName || this.data.name
    });
  },
  data: {
    company: '',
    name: '',
    phone: '',
    remark: '',
    submitting: false
  },

  onInput(e) {
    this.setData({ [e.currentTarget.dataset.field]: e.detail.value });
  },

  async onSubmit() {
    const { company, name, phone, remark, submitting } = this.data;
    if (submitting) return;
    if (!company || !name || !phone) {
      wx.showToast({ title: '请填写公司 / 姓名 / 电话', icon: 'none' });
      return;
    }
    if (!/^1\d{10}$/.test(phone)) {
      wx.showToast({ title: '手机号格式有误', icon: 'none' });
      return;
    }
    this.setData({ submitting: true });
    try {
      const res = await applyCert({ company, name, phone, remark });
      // 云函数返回 success:false 不会走 fail 回调，必须显式判断，否则会误报提交成功
      if (res && res.success === false) {
        throw new Error(res.errMsg || '提交失败');
      }
      wx.showToast({ title: '已提交，1 个工作日开通', icon: 'none' });
      setTimeout(() => wx.navigateBack(), 1200);
    } catch (e) {
      // 用 modal 而非 toast：云函数未部署 / 集合不存在这类提示较长，toast 会截断
      const msg = (e && e.message) || '提交失败，请重试';
      wx.showModal({ title: '提交失败', content: msg, showCancel: false });
      this.setData({ submitting: false });
    }
  }
});
