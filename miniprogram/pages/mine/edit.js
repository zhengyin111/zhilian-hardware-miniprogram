// pages/mine/edit.js
// 编辑个人资料：头像（chooseAvatar）/ 昵称 / 公司名 / 姓名。
// 保存调 saveProfile 落库 users，mine 页与管理后台（adminGetUsers）实时同步。
const { saveProfile } = require('../../services/user');
const { callFunction } = require('../../utils/cloud');

const { shareCard, timelineCard } = require('../../utils/share');
Page({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 我的', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 我的' });
  },

  data: {
    avatarUrl: '',
    nickName: '',
    company: '',
    realName: '',
    saving: false,
    unregistering: false,
    isAdmin: false
  },

  onLoad() {
    const app = getApp();
    const u = app.globalData.userInfo || {};
    this.setData({
      avatarUrl: u.avatarUrl || '',
      nickName: u.nickName || '',
      company: app.globalData.company || '',
      realName: app.globalData.realName || '',
      isAdmin: app.globalData.realRole === 'admin'
    });
  },

  // 自助注销账号：效果与管理员删除注册用户一致（删 users 文档、保留客户档案、订单不受影响）。
  // 仅能删自己，且云函数拦截管理员自助注销；确认文案对齐管理员 removeReg 的警示。
  async onUnregister() {
    if (this.data.unregistering) return;
    const app = getApp();
    const who = this.data.nickName || app.globalData.company || '我';
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({
      title: '注销账号',
      content: '⚠️ 注销「' + who + '」后不可恢复：\n' +
        '· 登录账号、价目授权、客户备注会一起清除\n' +
        '· 下次打开小程序会重新注册成新访客，需重新授权才能看价\n' +
        '· 已下的订单、报价单不受影响\n' +
        '\n确定注销？',
      confirmText: '确认注销'
    });
    if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
    this.setData({ unregistering: true });
    wx.showLoading({ title: '注销中' });
    try {
      const res = await callFunction('unregister', {});
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '注销失败');
      wx.showToast({ title: res.archivesKept ? '已注销 · 档案保留' : '已注销', icon: 'success' });
      // 重新拉取登录态：云函数 login 会自动建一个 registered:false 的骨架文档，
      // 本地回到未注册访客态，与管理员删除后「重新注册成新访客」一致。
      await app.refreshProfile();
      setTimeout(() => wx.navigateBack(), 600);
    } catch (err) {
      wx.hideLoading();
      wx.showModal({ title: '注销失败', content: String((err && err.message) || err), showCancel: false });
      this.setData({ unregistering: false });
    }
  },

  // 微信头像授权（chooseAvatar 拿到临时文件，上传云存储后取 fileID）
  onChooseAvatar(e) {
    const temp = e.detail && e.detail.avatarUrl;
    if (!temp) return;
    const app = getApp();
    const openid = app.globalData.openid || 'tmp';
    wx.showLoading({ title: '上传头像…' });
    wx.cloud.uploadFile({ cloudPath: `avatars/${openid}.png`, filePath: temp })
      .then((res) => {
        this.setData({ avatarUrl: res.fileID });
        wx.hideLoading();
      })
      .catch(() => {
        wx.hideLoading();
        wx.showToast({ title: '头像上传失败，请重试', icon: 'none' });
      });
  },

  // 🚨 输入必须同时挂 bindinput：**只挂 bindblur 会丢数据**。
  //    真实事故：用户填姓名 → 直接点「保存」，input 的 blur 与 button 的 tap 谁先谁后
  //    由微信内部控制（实测存在 tap 先于 blur 的情况），onSave 读到的 this.data.realName
  //    还是旧值（''）→ 落库写成空 → 再次进入编辑页姓名消失。
  //    这里 bindinput 实时同步 data，保存时不再依赖 blur 时序；blur/confirm 只负责 trim。
  onNickInput(e) { this.setData({ nickName: (e.detail && e.detail.value) || '' }); },
  onCompanyInput(e) { this.setData({ company: (e.detail && e.detail.value) || '' }); },
  onNameInput(e) { this.setData({ realName: (e.detail && e.detail.value) || '' }); },

  onNickBlur(e) { this.setData({ nickName: ((e.detail && e.detail.value) || '').trim() }); },
  onCompanyBlur(e) { this.setData({ company: ((e.detail && e.detail.value) || '').trim() }); },
  onNameBlur(e) { this.setData({ realName: ((e.detail && e.detail.value) || '').trim() }); },

  async onSave() {
    if (this.data.saving) return;
    const nickName = (this.data.nickName || '').trim() || '微信用户';
    this.setData({ saving: true });
    try {
      const res = await saveProfile({
        avatarUrl: this.data.avatarUrl,
        nickName,
        company: this.data.company,
        realName: this.data.realName
      });
      if (res && res.ok) {
        const app = getApp();
        app.globalData.userInfo = res.userInfo || { avatarUrl: this.data.avatarUrl, nickName };
        app.globalData.company = res.company || '';
        app.globalData.realName = res.realName || '';
        app.globalData.wxSynced = !!res.wxSynced;
        wx.showToast({ title: '已保存', icon: 'success' });
        setTimeout(() => wx.navigateBack(), 600);
      } else {
        wx.showModal({ title: '保存失败', content: (res && res.msg) || '请稍后重试', showCancel: false });
        this.setData({ saving: false });
      }
    } catch (e) {
      wx.showModal({ title: '保存失败', content: '网络异常，请稍后重试', showCancel: false });
      this.setData({ saving: false });
    }
  }
});
