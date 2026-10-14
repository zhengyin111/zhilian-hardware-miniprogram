// pages/mine/mine.js
const { getRole, isB2BAuthorized, isAdmin, isRealAdmin, getViewAs, setViewAs } = require('../../utils/auth');
const { claimAdmin, saveProfile, bindPhone } = require('../../services/user');
const { confirm } = require('../../utils/modal');

// 手机号脱敏：138****8888。WXML 不能调 JS 方法，必须在 JS 里算好再绑定。
function maskPhone(p) {
  const s = String(p || '');
  if (s.length < 7) return s;
  return s.slice(0, 3) + '****' + s.slice(-4);
}

const { shareCard, timelineCard } = require('../../utils/share');
Page({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 我的', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 我的' });
  },

  data: {
    roleText: '访客',
    authorized: false,
    isAdmin: false,
    certified: false,     // 是否已认证（管理员/工程商/经销商），驱动认证信息卡
    nickName: '微信用户', // 展示用（顶部资料区）
    nickInput: '',        // 注册卡输入框内容（选填）
    avatarUrl: '',
    company: '',
    realName: '',
    registered: false,
    openid: '',
    claimCode: '',
    claiming: false,
    saving: false,
    showClaim: false,
    hasAdmin: false,
    // 身份切换（仅真实管理员可见）：viewAs='dealer' 表示当前以经销商身份使用
    realIsAdmin: false,
    viewAs: '',
    identityLabel: '',
    identityBtn: '',
    phone: '',       // 微信授权的真实手机号（仅本人可见；后台在客户管理里查看）
    phoneMask: '',   // 脱敏展示：138****8888
    binding: false,  // 补绑手机号进行中
    privacyNeedAuth: false,    // 隐私授权前置：未同意隐私协议时为 true，引导先同意
    privacyContractName: '',   // 隐私协议名称（官方弹窗里展示）
    // 新用户首次登录后：微信官方头像昵称一次性填写弹窗
    showProfileFill: false,    // 是否展示「完善头像昵称」弹窗（弹过一次后永不再弹）
    fillAvatarUrl: '',         // 弹窗里已选头像（chooseAvatar 拿到临时文件 → 上传云存储后的 fileID）
    fillNickName: '',          // 弹窗里昵称输入（type="nickname" 微信自动带出建议）
    fillUploading: false       // 弹窗头像上传中，防重复提交
  },

  onShow() {
    const role = getRole();
    // 角色区分展示：经销商单独标识（其可见经销商价 + 成本价）
    const roleMap = {
      visitor: '访客 · 仅零售价',
      wholesaler: '工程商 · 已认证',
      dealer: '经销商 · 已认证',
      admin: '管理员'
    };
    const app = getApp();
    const userInfo = app.globalData.userInfo || {};
    // 系统是否已存在管理员：无管理员则放开开通按钮（首个管理员 bootstrap），有管理员则隐藏
    const hasAdmin = app.globalData.hasAdmin;
    const registered = app.globalData.registered || !!userInfo.nickName;
    // 已注册但仍是访客：明确标识「注册用户」，与未注册访客区分
    let roleText = roleMap[role] || '访客';
    if (role === 'visitor' && registered) roleText = '注册用户 · 已注册';
    // 身份切换：只有真实管理员能看到这张卡；切到经销商后本卡仍在，随时切回
    const realAdmin = isRealAdmin();
    const viewAs = getViewAs() === 'dealer' ? 'dealer' : '';
    this.setData({
      roleText,
      realIsAdmin: realAdmin,
      viewAs: viewAs,
      identityLabel: viewAs === 'dealer' ? '经销商（切换视角）' : '管理员（完整权限）',
      identityBtn: viewAs === 'dealer' ? '切回管理员' : '切换为经销商',
      authorized: isB2BAuthorized(),
      isAdmin: isAdmin(),
      certified: !!app.globalData.certified,
      registered,
      nickName: userInfo.nickName || '微信用户',
      avatarUrl: userInfo.avatarUrl || '',
      company: app.globalData.company || '',
      realName: app.globalData.realName || '',
      openid: app.globalData.openid || '',
      phone: app.globalData.phone || '',
      phoneMask: maskPhone(app.globalData.phone || ''),
      hasAdmin: !!hasAdmin,
      showClaim: !isAdmin() && !hasAdmin
    });
    // 登录态尚未返回 hasAdmin（首屏可能 undefined）时补查一次，避免误判显隐
    if (hasAdmin === undefined) {
      app.refreshProfile().then(() => {
        const h = app.globalData.hasAdmin;
        this.setData({ hasAdmin: !!h, showClaim: !isAdmin() && !h });
      });
    }
    // 隐私授权前置：未同意隐私协议时先把官方隐私弹窗引导出来，否则点 getPhoneNumber 直接 fail 且连弹框都没有
    this.checkPrivacy();
  },

  onClaimInput(e) { this.setData({ claimCode: e.detail.value }); },

  // 隐私授权前置：检测是否需要弹隐私协议。仅在 __usePrivacyCheck__ 下、且接口存在时才走，
  // 老基础库无该 API 时静默跳过（不影响任何现有登录路径）。
  checkPrivacy() {
    if (typeof wx.getPrivacySetting !== 'function') return;
    const that = this;
    wx.getPrivacySetting({
      success(res) {
        if (res && res.needAuthorization) {
          that.setData({ privacyNeedAuth: true, privacyContractName: res.privacyContractName || '' });
        }
      }
    });
  },

  // 用户点「同意并继续」：调官方隐私授权弹窗，同意后即视为已授权，隐藏引导条。
  // 拒绝则不打扰（保留引导条），后续 getPhoneNumber 仍会 fail 并由 onOneKeyLogin 透出真实原因。
  onAgreePrivacy() {
    if (typeof wx.requirePrivacyAuthorize !== 'function') {
      this.setData({ privacyNeedAuth: false });
      return;
    }
    wx.requirePrivacyAuthorize({
      success: () => { this.setData({ privacyNeedAuth: false }); },
      fail: () => {}
    });
  },

  // 长按角色文字才显示开通入口，避免其他人看到管理员自助开通提示
  // 已是管理员则彻底禁用（开通成功后不可再触发）
  onRevealClaim() {
    if (this.data.isAdmin) return;
    this.setData({ showClaim: true });
  },

  // 新用户首次登录后，弹一次微信官方「头像 + 昵称」填写（点「确认」才生效，弹过一次后永不再弹）。
  // 触发点：本页 onLogin（无手机号注册）与 doBindPhone(login:true)（带手机号一键登录）注册成功后。
  // 判定「新用户」：从未弹过（storage 标记）+ 当前还没有真实头像/昵称。已填过或老用户不弹。
  maybeShowProfileFill() {
    const KEY = 'profileFillShown';
    if (wx.getStorageSync(KEY)) return;            // 已弹过（无论确认还是跳过）→ 不再打扰
    const app = getApp();
    const u = app.globalData.userInfo || {};
    const hasProfile = !!u.avatarUrl || (u.nickName && u.nickName !== '微信用户');
    if (hasProfile) {
      // 已有真实资料的用户直接标记已弹，避免反复打扰
      wx.setStorageSync(KEY, true);
      return;
    }
    this.setData({
      showProfileFill: true,
      fillAvatarUrl: '',
      fillNickName: (u.nickName && u.nickName !== '微信用户') ? u.nickName : ''
    });
  },

  // 弹窗内：chooseAvatar 拿到临时文件 → 上传云存储取 fileID（与编辑页同一套路径）
  onFillChooseAvatar(e) {
    const temp = e.detail && e.detail.avatarUrl;
    if (!temp) return;
    const app = getApp();
    const openid = app.globalData.openid || 'tmp';
    this.setData({ fillUploading: true });
    wx.cloud.uploadFile({ cloudPath: `avatars/${openid}.png`, filePath: temp })
      .then((res) => { this.setData({ fillAvatarUrl: res.fileID, fillUploading: false }); })
      .catch(() => {
        this.setData({ fillUploading: false });
        wx.showToast({ title: '头像上传失败，可重试', icon: 'none' });
      });
  },

  onFillNickInput(e) {
    this.setData({ fillNickName: ((e.detail && e.detail.value) || '').trim() });
  },

  // 弹窗「确认」：保存头像（若有）+ 昵称，落库并即时刷新顶部资料；标记已弹。
  async onFillConfirm() {
    if (this.data.fillUploading) return;
    const nickName = this.data.fillNickName || '微信用户';
    try {
      const app = getApp();
      const res = await saveProfile({
        avatarUrl: this.data.fillAvatarUrl,
        nickName,
        company: app.globalData.company || '',
        realName: app.globalData.realName || ''
      });
      if (res && res.ok) {
        app.globalData.userInfo = res.userInfo || { avatarUrl: this.data.fillAvatarUrl, nickName };
        app.globalData.wxSynced = !!res.wxSynced;
        this.setData({
          showProfileFill: false,
          nickName: (res.userInfo && res.userInfo.nickName) || nickName,
          avatarUrl: (res.userInfo && res.userInfo.avatarUrl) || this.data.fillAvatarUrl
        });
        wx.setStorageSync('profileFillShown', true);
        wx.showToast({ title: '已保存', icon: 'success' });
      } else {
        wx.showModal({ title: '保存失败', content: (res && res.msg) || '请稍后重试', showCancel: false });
      }
    } catch (e) {
      wx.showModal({ title: '保存失败', content: '网络异常，请稍后重试', showCancel: false });
    }
  },

  // 弹窗「暂不填写」：标记已弹、关闭，不落库（用户留默认头像昵称）。
  onFillSkip() {
    wx.setStorageSync('profileFillShown', true);
    this.setData({ showProfileFill: false });
  },

  onNickBlur(e) {
    const v = ((e.detail && e.detail.value) || '').trim();
    this.setData({ nickInput: v, nickName: v || '微信用户' });
  },

  // 微信一键登录：一步完成注册。
  // 身份由静默 wx.login 得到的 openid 决定；头像昵称为选填，未填则用默认值，
  // 保证任何情况下「点一下就能登录成功」，不再因昵称未填被拦。
  async onLogin() {
    const nickName = (this.data.nickInput || '').trim() || '微信用户';
    if (this.data.saving) return;
    this.setData({ saving: true });
    try {
      const res = await saveProfile({ avatarUrl: this.data.avatarUrl, nickName });
      if (res && res.ok) {
        const app = getApp();
        app.globalData.userInfo = res.userInfo || { avatarUrl: this.data.avatarUrl, nickName };
        app.globalData.registered = true;
        this.setData({ registered: true, saving: false, nickName });
        wx.showToast({ title: '登录成功', icon: 'success' });
        // 新用户首次登录后，弹一次官方头像昵称填写
        this.maybeShowProfileFill();
      } else {
        wx.showModal({ title: '登录失败', content: (res && res.msg) || '请稍后重试', showCancel: false });
        this.setData({ saving: false });
      }
    } catch (e) {
      wx.showModal({ title: '登录失败', content: e && e.message ? e.message : '网络异常，请稍后重试', showCancel: false });
      this.setData({ saving: false });
    }
  },

  // 一键登录（含手机号）：点按钮 → 微信弹窗确认手机号 → 云端换取并落库 → 完成注册。
  // 用户可在微信弹窗里拒绝；拒绝不阻塞登录，可走下方「暂不提供手机号，直接登录」旁路。
  // ⚠️ 审核合规：不能强制「必须给手机号才能用」，所以无手机号登录路径必须保留。
  async onOneKeyLogin(e) {
    const d = (e && e.detail) || {};
    const errMsg = (d && d.errMsg) || '';
    const ok = errMsg.indexOf('getPhoneNumber:ok') >= 0;
    if (!ok) {
      // 失败分两种：
      // ① 用户主动拒绝（user cancel/deny）→ 给一个不显眼的「仍要登录」兜底 modal；
      //    首页不再有独立「暂不提供手机号」入口，满足「去掉旁路入口」诉求，又不卡审核。
      // ② 平台/配置失败（主体未认证 / 隐私指引未声明手机号 / 真机未同意隐私协议）→
      //    透出真实 errMsg，便于真机定位；不再引导去已删除的旁路入口。
      const userCancel = /user[\s_-]*cancel|user[\s_-]*deny/i.test(errMsg);
      if (userCancel) {
        wx.showModal({
          title: '未授权手机号',
          content: '未获取手机号也能登录，仅用于订单沟通的客户手机号将留空，登录后可在「我的」补绑。',
          confirmText: '仍要登录',
          cancelText: '再想想',
          success: (r) => { if (r.confirm) this.onLogin(); }
        });
      } else {
        wx.showModal({
          title: '手机号授权未成功',
          content: '明细：' + errMsg + '\n\n常见原因：① 小程序主体未做企业微信认证；② 公众平台「隐私保护指引」未声明收集手机号；③ 真机尚未同意隐私协议。',
          showCancel: false,
          confirmText: '知道了'
        });
      }
      return;
    }
    const code = d.code || d.cloudID || '';
    if (!code) {
      wx.showToast({ title: '未拿到手机号凭证，请重试', icon: 'none' });
      return;
    }
    // 登录只带手机号完成注册：微信没有「一次点击同时拿手机号 + 真实头像昵称」的接口，
    // 所以登录后不再出现任何「手动获取头像昵称 / 保存同步」的二次操作卡片（已按需求移除）。
    // 需要自定义头像昵称的用户走「点顶部头像 → 信息编辑页」。
    await this.doBindPhone(code, { login: true });
  },

  // 已登录但还没手机号：单独补绑一次（后台客户管理能看到真实手机号，便于联系）
  async onBindPhone(e) {
    const d = (e && e.detail) || {};
    const errMsg = (d && d.errMsg) || '';
    const ok = errMsg.indexOf('getPhoneNumber:ok') >= 0;
    if (!ok) {
      const userCancel = /user[\s_-]*cancel|user[\s_-]*deny/i.test(errMsg);
      if (userCancel) {
        wx.showToast({ title: '已取消', icon: 'none' });
      } else {
        wx.showModal({
          title: '手机号授权未成功',
          content: '明细：' + errMsg + '\n\n常见原因：① 小程序主体未做企业微信认证；② 隐私保护指引未声明收集手机号。可稍后在「我的」页补绑。',
          showCancel: false,
          confirmText: '知道了'
        });
      }
      return;
    }
    const code = d.code || d.cloudID || '';
    if (!code) return;
    await this.doBindPhone(code, { login: false });
  },

  // 换取 + 落库的公共逻辑。失败时把云端回传的诊断日志一并弹出，便于真机定位
  //（手机号能力依赖主体认证与隐私指引，本地/工具环境常常拿不到）。
  async doBindPhone(code, opt) {
    const o = opt || {};
    if (this.data.binding || this.data.saving) return;
    this.setData({ binding: true, saving: true });
    try {
      const res = await bindPhone({ code: code });
      // 云函数返回 {success:false} 不会走 fail，必须显式判断
      if (!res || res.success === false) {
        const msg = (res && res.errMsg) || '绑定失败';
        const logs = (res && res.log) || [];
        wx.showModal({
          title: '手机号授权失败',
          content: msg + (logs.length ? '\n\n' + logs.join('\n') : ''),
          showCancel: false
        });
        return;
      }
      const app = getApp();
      app.globalData.phone = res.phone || '';
      app.globalData.registered = true;
      if (res.userInfo) app.globalData.userInfo = res.userInfo;
      this.setData({
        phone: res.phone || '',
        phoneMask: res.phoneMask || '',
        registered: true,
        nickName: (res.userInfo && res.userInfo.nickName) || this.data.nickName
      });
      wx.showToast({ title: o.login ? '登录成功' : '手机号已绑定', icon: 'success' });
      this.onShow();
      // 带手机号一键登录完成注册 → 新用户弹一次官方头像昵称填写
      if (o.login) this.maybeShowProfileFill();
    } catch (err) {
      wx.showModal({
        title: '操作失败',
        content: String((err && err.message) || err || '网络异常，请稍后重试'),
        showCancel: false
      });
    } finally {
      this.setData({ binding: false, saving: false });
    }
  },

  async onClaimAdmin() {
    const code = (this.data.claimCode || '').trim();
    if (!code) { wx.showToast({ title: '请输入开通码', icon: 'none' }); return; }
    this.setData({ claiming: true });
    try {
      const res = await claimAdmin(code);
      if (res && res.ok) {
        wx.showToast({ title: '已开通管理员', icon: 'success' });
        // 重新拉取角色并刷新界面
        const app = getApp();
        if (app.refreshProfile) { try { await app.refreshProfile(); } catch (e) {} }
        this.setData({ showClaim: false });
        this.onShow();
      } else {
        wx.showModal({ title: '开通失败', content: (res && res.msg) || '开通码不正确', showCancel: false });
      }
    } catch (e) {
      wx.showModal({ title: '开通失败', content: '网络异常，请稍后重试', showCancel: false });
    } finally {
      this.setData({ claiming: false });
    }
  },

  /* ===== 身份切换（仅真实管理员） =====
     切到「经销商」= 以经销商身份使用小程序（管理入口隐藏、角色标识变成经销商），
     服务端角色不变，价目权限也不缩水；随时可在本卡切回管理员。
     点了一定留痕：取消也明确回一句「已取消，什么都没做」。 */
  async switchIdentity() {
    const toDealer = this.data.viewAs !== 'dealer';
    const r = await confirm({
      title: toDealer ? '切换为经销商' : '切回管理员',
      content: toDealer
        ? '将以「经销商」身份使用小程序：管理入口（订单 / 商品 / 客户 / ERP / 通知）会隐藏，价格仍按你的管理员权限显示。\n\n随时可在「我的」这一张卡切回管理员。'
        : '切回「管理员」身份，全部管理入口恢复显示。',
      confirmText: toDealer ? '切换' : '切回'
    });
    if (!r.ok) {
      wx.showToast({ title: '已取消，什么都没做', icon: 'none' });
      return;
    }
    setViewAs(toDealer ? 'dealer' : '');
    wx.showToast({ title: toDealer ? '已切换为经销商' : '已切回管理员', icon: 'none' });
    this.onShow();
  },

  goOrders() { wx.navigateTo({ url: '/pages/order/list' }); },
  goQuotes() { wx.navigateTo({ url: '/pages/quote/list' }); },
  goAddresses() { wx.navigateTo({ url: '/pages/mine/addresses' }); },
  goApply() { wx.navigateTo({ url: '/pages/auth/apply' }); },
  goEdit() { wx.navigateTo({ url: '/pages/mine/edit' }); },
  goAdminOrders() { wx.navigateTo({ url: '/pages/order/list?admin=1' }); },
  goAdminProducts() { wx.navigateTo({ url: '/pages/admin/products/products' }); },
  goAdminCustomers() { wx.navigateTo({ url: '/pages/admin/customers' }); },
  goAdminNotify() { wx.navigateTo({ url: '/pages/admin/notify' }); },
  goAdminErp() { wx.navigateTo({ url: '/pages/admin/erp' }); }
});
