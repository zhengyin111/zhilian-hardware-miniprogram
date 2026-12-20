const { themed } = require('../../utils/theme');
const tabHost = require('../../utils/tab-host');
// pages/auth/apply.js
const { applyCert } = require('../../services/user');
const { waitReady, isRegistered } = require('../../utils/auth');
const { shareCard, timelineCard } = require('../../utils/share');

// 角色 → 人话。认证页只用来在「已完成认证」卡里说明当前是什么身份。
const ROLE_TEXT = { wholesaler: '工程商', dealer: '经销商', admin: '管理员' };

Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 我的', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 我的' });
  },

  // 🚨 2026-11-03：未注册（没走微信手机号登录）不允许申请工程商认证。
  //    本页可能被**首页弹窗的跳转目标**、分享链接直达，所以不能假设用户是从「我的」页点进来的 ——
  //    页面自己必须判一次，而且判断前必须 await waitReady()：
  //    登录回包晚于本页 onLoad 时 globalData.registered 还是 false，
  //    刚注册完的人会被判成未注册（表现就是「我明明注册了，它还是让我去注册」）。
  onLoad() {
    // 隐私协议：收集手机号前需用户授权（需基础库 >= 2.32.3，以官方文档核实）
    if (typeof wx.requirePrivacyAuthorize === 'function') {
      wx.requirePrivacyAuthorize({ success() {}, fail() {} });
    }
    this.checkGate();
  },

  // 从注册流程返回时复检：注册是在别的页面（「我的」）完成的，本页实例还在，
  // 不 re-check 就会一直停在「请先注册」。
  // 只有当时被判为未注册才复检 —— 否则每次从键盘/弹窗回来都会用云端值覆盖用户已填内容。
  onShow() {
    if (this.data.needRegister) this.checkGate();
  },

  data: {
    checking: true,        // 身份确认中（未知态，不渲染表单也不渲染拦截页，避免闪一下又跳走）
    needRegister: false,   // true = 未注册，只渲染注册引导
    certified: false,      // true = 已认证，展示结果卡而不是表单
    roleText: '',
    company: '',
    name: '',
    phone: '',
    remark: '',
    submitting: false
  },

  // 身份闸门 + 已填资料预填（减少重复输入）
  async checkGate() {
    await waitReady();
    const app = getApp();
    const g = (app && app.globalData) || {};
    if (!isRegistered()) {
      this.setData({ checking: false, needRegister: true, certified: false });
      return;
    }
    // 已认证（工程商 / 经销商 / 有成本价授权）不再给表单：
    // 重复提交只会把 users.certApply.status 覆盖回 pending，管理员待审列表凭空多一条。
    if (g.certified) {
      this.setData({
        checking: false,
        needRegister: false,
        certified: true,
        roleText: ROLE_TEXT[g.role] || '',
        company: g.company || '',
        name: g.realName || ''
      });
      return;
    }
    // 手机号直接带出微信授权号：认证表单里再让人手打一遍 11 位数字，
    // 既是多余动作，也是错号的主要来源（审核通过后还要按这个号放成本价）。
    this.setData({
      checking: false,
      needRegister: false,
      certified: false,
      company: this.data.company || g.company || '',
      name: this.data.name || g.realName || '',
      phone: this.data.phone || String(g.phone || '')
    });
  },

  // 已认证卡上的「返回」：可能没有上级页（弹窗用 switchTab/navigateTo 进来的情况不同）
  goBack() {
    const pages = getCurrentPages();
    if (pages && pages.length > 1) { wx.navigateBack(); return; }
    tabHost.goTab('index', { fail: function () { wx.navigateBack({ fail: function () {} }); } });
  },

  // 去注册：切到「我的」页并让它自动展开注册弹窗；记下回跳目标，注册成功后自动回本页。
  goRegister() {
    const app = getApp();
    if (app && app.globalData) {
      app.globalData.afterRegisterGo = '/pages/auth/apply';
      app.globalData.openRegisterOnShow = true;
    }
    tabHost.goTab('mine');
  },

  onInput(e) {
    this.setData({ [e.currentTarget.dataset.field]: e.detail.value });
  },

  async onSubmit() {
    // 双保险：页面可能挂起很久（用户切后台去注册、或账号在别处被改），提交前再判一次。
    if (this.data.needRegister || !isRegistered()) {
      this.setData({ needRegister: true });
      wx.showToast({ title: '请先完成注册再申请认证', icon: 'none' });
      return;
    }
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
        // 云端闸门兜底：前端判据被绕过（老版本缓存 / 分享直达）时，云端会回 needRegister。
        // 这时要把页面切回注册引导，而不是只弹一句话让人反复点提交。
        if (res.needRegister) {
          this.setData({ submitting: false, needRegister: true });
        }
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
}));
