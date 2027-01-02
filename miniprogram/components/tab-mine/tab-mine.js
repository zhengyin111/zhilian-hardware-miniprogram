// components/tab-mine/tab-mine.js —— 「我的」视图（v1.5.136 单页面三栏：原 pages/mine/mine.js 逻辑原样迁入，由 utils/tab-component 适配成组件）
const tabComponent = require('../../utils/tab-component');
// pages/mine/mine.js
const { getRole, isB2BAuthorized, isAdmin, isRealAdmin, isSuper, isPlatformManager, isDealerView, isCompanyPlatformAdmin, isDealerPriceHidden, setHideDealerLocal, getViewAs, setViewAs, waitReady, isRegistered } = require('../../utils/auth');
const { saveProfile, bindPhone } = require('../../services/user');
const { confirm } = require('../../utils/modal');
// 三栏左右切换的水滴过渡（custom-tab-bar 记方向，目标页 onShow 消费）
const tabTransition = require('../../utils/tab-transition');
// 「我的」待处理角标：各细分卡片数量 + 底部「我的」Tab 角标共用同一份云端计数（utils/todos.js）
const todos = require('../../utils/todos');
// 运行日志（v1.5.88）：所有人「提交日志」把最近日志推到企微群，帮助发现 BUG
const applog = require('../../utils/applog');
const { callFunction } = require('../../utils/cloud');

// 手机号脱敏：138****8888。WXML 不能调 JS 方法，必须在 JS 里算好再绑定。
function maskPhone(p) {
  const s = String(p || '');
  if (s.length < 7) return s;
  return s.slice(0, 3) + '****' + s.slice(-4);
}

// 默认昵称（未获取到昵称时展示）。
// 2026-11-03 按需求改回「微信用户」：与用户在微信里的自我认知一致，
// 也免得「新用户」看起来像一句状态提示。
// 两个哨兵值都要认：老档案里存过「新用户」的，仍视为「未填真实昵称」，
// 否则「去完善头像昵称」的入口会对这些人永远消失。
const DEFAULT_NICK = '微信用户';
const LEGACY_DEFAULT_NICK = '新用户';
function isDefaultNick(n) {
  return !n || n === DEFAULT_NICK || n === LEGACY_DEFAULT_NICK;
}

// 「隐藏成本价格」偏好：账号级（云端字段名沿用 users.hideDealerPrice，避免数据迁移）。
// 语义已扩展为「按身份藏可见最低价档」，字段名不变只是历史兼容。
// 这里读的是 auth 的统一入口（优先 globalData 云端同步值，兜底本机缓存），保持一致。
function readHideDealerPref() {
  try { return isDealerPriceHidden(); } catch (e) { return false; }
}

const { shareCard, timelineCard } = require('../../utils/share');
const __pageCfg = ({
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
    nickName: DEFAULT_NICK, // 展示用（顶部资料区）
    nickInput: '',        // 注册卡输入框内容（选填）
    avatarUrl: '',
    avatarInitial: '',    // 占位头像里显示的首字（空 = 落人像剪影背景）
    company: '',
    realName: '',
    registered: false,
    saving: false,
    // 身份切换（仅真实管理员可见）：viewAs='dealer' 表示当前以经销商身份使用
    realIsAdmin: false,
    isSuperAdmin: false,
    isStrictSuper: false,            // v1.6.59：真实超管（通知设置唯一入口门禁）
    isCompanyPlatformAdmin: false,   // v1.6.14：公司持有平台管理员权限（员工共享）
    showAdminEntries: false,         // v1.6.14：我的页管理入口 = 超管 或 公司平台管理员
    viewAs: '',
    identityLabel: '',
    identityBtn: '',
    phone: '',       // 微信授权的真实手机号（仅本人可见；后台在客户管理里查看）
    phoneMask: '',   // 脱敏展示：138****8888
    binding: false,  // 补绑手机号进行中
    privacyNeedAuth: false,    // 隐私授权前置：未同意隐私协议时为 true，引导先同意
    privacyContractName: '',   // 隐私协议名称（官方弹窗里展示）
    // 新用户「微信快捷登录」弹窗里的头像 / 昵称（选填，与手机号同一次提交）
    // 🚨 2026-11-03 起不再有「登录后就地展开红框卡片」这一步：头像昵称直接放进登录弹窗，
    //    登录成功那一刻就已经带上了，不再二次打扰。data 里仍沿用 fill* 这组字段名。
    fillAvatarUrl: '',         // 弹窗里已选头像（chooseAvatar 临时文件 → 上传云存储后的 fileID）
    fillNickName: '',          // 弹窗里昵称输入（type="nickname" 微信自动带出建议）
    fillUploading: false,      // 弹窗头像上传中，防重复提交
    agreed: false,             // 协议勾选：未勾选不允许点「微信手机号一键登录」
    profileComplete: false,    // 头像 + 昵称是否都已填（用于「我的」页常驻「去完善」卡片显隐）
    // 「隐藏成本价格」开关：有底价可藏的身份可见（工程商 / 经销商 / 管理员），访客不显示。
    // 仅控制浏览展示，不动开单默认价（与 priceForRole 解耦）。
    showDealerToggle: false,   // 是否展示该开关
    hideDealerPrice: false,    // 当前是否勾选隐藏（云端字段名沿用）
    // 「微信快捷登录」后弹出的手机号授权弹窗显隐
    showPhonePopup: false,
    // 待处理角标（v1.5.87）：0 不显示角标，避免常驻红点变噪音
    badgeOrders: 0,      // 「我的订单」：本人未完成订单（待发货 + 已发货）—— 顾客/经销商视角
    badgeQuotes: 0,      // 「我的报价单」：待提交草稿数
    badgeAdminOrders: 0, // 「订单管理」：全站待办订单（待开单 ∪ 待发货）—— 管理员视角
    badgeAdminCert: 0,   // 「客户与授权」：待审核工程商认证数 —— 管理员视角
    badgeInvites: 0,     // v1.6.147：待接受的「公司邀请」数（我的公司入口 + 内部入口角标）
    // 三栏切换进场动画类（tab-enter-left / tab-enter-right），当前暂关，链路保留
    tabEnter: ''
  },

  onShow() {
    // 液态玻璃底部 Tab Bar（custom-tab-bar）：同步当前选中项（2=我的）+ 水滴滑动 + 实时角标
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().selectTab(3);  // v1.6.2：四栏后我的索引 2→3
    }
    // 页面进场动画按当前开关决定是否播放（v1.5.87 起暂关，只保留链路）
    tabTransition.applyEnter(this);
    // 待处理角标：订阅共用计数（「我的」Tab 角标与各卡片角标同一来源），并刷新一次云端计数
    if (!this._todoOff) {
      this._todoOff = todos.onChange(() => this.applyTodos());
    }
    this.applyTodos();
    todos.sync();
    // 先用当前 globalData 铺一版（不闪白），再等登录态落地后重铺一次。
    this.renderProfile();

    // v1.6.60：每次打开「我的」都向服务端刷新一次登录态（角色 / 公司身份）。
    // 超管取消员工的平台管理员后，员工热启动（进程未杀）只有重新拉 login 才能立刻
    // 收起管理入口 / 换回顾客角标；顺带强制刷新 pendingCounts 角标，避免残留 99+。
    const app = getApp();
    if (app && typeof app.refreshProfile === 'function') {
      // v1.8.155：切到「我的」不再每次都打 login（原每次 onShow 一次）—— 30 秒内复用上次刷新结果；
      //   身份真的变了（撤权/换绑）refreshProfile 内部会自己强制刷 pendingCounts，这里不再重复 sync(true)。
      const _now = Date.now();
      if (!this._refreshing && (!this._profileAt || (_now - this._profileAt) > 30000)) {
        this._refreshing = true;
        this._profileAt = _now;
        Promise.resolve(app.refreshProfile()).then(() => {
          this.applyTodos();
          this.renderProfile();
        }).catch(() => {}).then(() => { this._refreshing = false; });
      }
    }
    // 等启动链路（bootstrap 的 login）落地后再铺一次，避免 onShow 早于登录回包时
    // 用未就绪的 globalData 渲染（「明明登录过却显示未注册」的历史问题）。
    if (app && app.ready && typeof app.ready.then === 'function') {
      Promise.resolve(app.ready).then(() => { this.applyTodos(); this.renderProfile(); }).catch(() => {});
    }

    // 从「工程商认证」页被引导来注册（未注册用户点认证 → 确认去注册）：
    // 到本页直接把注册弹窗展开，少一次「自己再找按钮」的流失。
    // 只消费一次；已注册（别处补完了 / 老档案）就不打扰。
    if (app && app.globalData && app.globalData.openRegisterOnShow) {
      app.globalData.openRegisterOnShow = false;
      Promise.resolve(app.ready || Promise.resolve()).then(() => {
        if (this.data.registered) return;
        // 🚨 只展开面板，不调用 getPhoneNumber —— 隐私接口必须由用户手势触发。
        this.setData({ showPhonePopup: true });
      }).catch(() => {});
    }

    // 隐私授权前置：未同意隐私协议时先把官方隐私弹窗引导出来，否则点 getPhoneNumber 直接 fail 且连弹框都没有
    this.checkPrivacy();
  },

  // 待处理角标 → 各细分卡片（utils/todos 按当前身份换算好，这里只负责写进 data）
  applyTodos() {
    const b = todos.currentBadges() || {};
    this.setData({
      badgeOrders: Number(b.myOrders) || 0,
      badgeQuotes: Number(b.quotes) || 0,
      badgeAdminOrders: Number(b.adminOrders) || 0,
      badgeAdminCert: Number(b.adminCert) || 0,
      badgeInvites: Number(b.companyInvites) || 0
    });
  },

  // 把 globalData → 页面的整段映射集中在一处（onShow / 登录态变化 / 开通管理员后都复用它）。
  // 抽出来的原因：以前这段只写在 onShow 里，任何「数据变了但页面没重进」的场景都刷不出来。
  renderProfile() {
    const role = getRole();
    // 角色区分展示：经销商单独标识（其可见经销商价 + 成本价）
    const roleMap = {
      visitor: '访客 · 仅零售价',
      wholesaler: '工程商 · 已认证',
      dealer: '经销商 · 已认证',
      admin: '超级管理员'   // v1.6.11：role='admin' 且非超管时在下方按实际价目档改写
    };
    const app = getApp();
    const g = app.globalData || {};
    const userInfo = g.userInfo || {};
    // 登录态的唯一判据是服务端 users.registered（login 下发），昵称只是老数据的兼容兜底。
    const registered = !!g.registered || !!userInfo.nickName;
    // 头像 + 昵称是否都已填（非默认哨兵值）：决定「我的」页「去完善」卡片是否常驻。
    const hasRealAvatar = !!userInfo.avatarUrl;
    const hasRealNick = !!userInfo.nickName && !isDefaultNick(userInfo.nickName);
    const profileComplete = hasRealAvatar && hasRealNick;
    // 已注册但仍是访客：明确标识「注册用户」，与未注册访客区分
    let roleText = roleMap[role] || '访客';
    if (role === 'visitor' && registered) roleText = '注册用户 · 已注册';
    // 身份切换：只有真实管理员能看到这张卡；切到经销商后本卡仍在，随时切回
    const realAdmin = isRealAdmin();
    // v1.6.11 补：无超管时（superExists=false）admin 走老口径兜底 —— 用 isPlatformManager 让入口恢复
    const superAdmin = isPlatformManager();
    // v1.6.14：公司持有「平台管理员权限」→ 公司内全体员工共享管理后台入口（与超管身份无关）
    const companyPlatformAdmin = isCompanyPlatformAdmin();
    // v1.6.20：切到「经销商视角」时必须隐藏管理入口（与 v1.6.11 的切换说明一致）
    // —— 之前超管/公司平台管理员用 getViewAs() 切换后入口没隐藏，员工共享的管理入口也不受切换影响。
    const dealerView = isDealerView();
    const showAdminEntries = !dealerView && (superAdmin || companyPlatformAdmin);
    // v1.6.11：平台管理员档（admin）但非超管 —— 他不享有「管理员」称呼，按实际价目档展示
    if (role === 'admin' && !superAdmin) {
      const paNow = g.pricesAuthorized || {};
      if (paNow.dealer && (paNow.dealerBrands || []).length) roleText = '经销商 · 已认证';
      else if (paNow.wholesale || paNow.dealer) roleText = '工程商 · 已认证';
      else roleText = registered ? '注册用户 · 已注册' : '访客 · 仅零售价';
    }
    const viewAs = getViewAs() === 'dealer' ? 'dealer' : '';
    // 占位头像里显示的字：真实昵称首字（默认昵称「微信用户」/「新用户」不算）。
    // 用 Array.from 取首字符，避免 emoji 昵称被 slice 切出半个代理对变成乱码。
    const rawNick = (userInfo.nickName || '').trim();
    const avatarInitial = (!isDefaultNick(rawNick) && rawNick) ? (Array.from(rawNick)[0] || '') : '';
    this.setData({
      roleText,
      // 「隐藏成本价格」开关：凡有底价可藏的身份都显示（工程商藏成本价 / 经销商·管理员藏经销价）。
      // 访客只有零售价、无底价可藏，不显示开关 —— 用 isB2BAuthorized（能看成本价）作为口径。
      showDealerToggle: isB2BAuthorized(),
      // 🚨 readHideDealerPref 是本文件的**模块级函数**，不是 Page 的方法。
      //    写成 this.readHideDealerPref() 会抛 TypeError，而这一整行 setData 就整块作废 ——
      //    表现极隐蔽：页面上半部分用默认值渲染（昵称「微信用户」、角色「访客」），
      //    只有「开通管理员」「绑定手机号」这类包了 try 的动作才把错误弹出来。
      hideDealerPrice: !!readHideDealerPref(),
      realIsAdmin: realAdmin,
      isSuperAdmin: superAdmin,
      // v1.6.59：通知设置只给「真实超管」——isSuper() 不含老口径兜底，平台管理员公司员工一律不给
      isStrictSuper: isSuper(),
      isCompanyPlatformAdmin: companyPlatformAdmin,
      showAdminEntries: showAdminEntries,
      viewAs: viewAs,
      identityLabel: viewAs === 'dealer' ? '经销商（切换视角）' : (superAdmin ? '超管（完整权限）' : '管理员'),
      identityBtn: viewAs === 'dealer' ? '切回管理员' : '切换为经销商',
      authorized: isB2BAuthorized(),
      isAdmin: isAdmin(),
      certified: !!g.certified,
      registered,
      nickName: userInfo.nickName || DEFAULT_NICK,
      avatarUrl: userInfo.avatarUrl || '',
      avatarInitial: avatarInitial,
      company: g.company || '',
      realName: g.realName || '',
      phone: g.phone || '',
      phoneMask: maskPhone(g.phone || ''),
      profileComplete
    });
  },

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
  // 拒绝则不打扰（保留引导条），后续 getPhoneNumber 仍会 fail，由本页隐私引导条 / 弹窗透出真实原因。
  // 注：v1.5.0 起头像昵称卡只在**登录成功后**就地展开，隐私同意这一步不会再触发任何填写界面。
  onAgreePrivacy() {
    if (typeof wx.requirePrivacyAuthorize !== 'function') {
      this.setData({ privacyNeedAuth: false });
      return;
    }
    wx.requirePrivacyAuthorize({
      success: () => {
        this.setData({ privacyNeedAuth: false });
      },
      fail: () => {}
    });
  },

  // 「点击即表示同意《隐私保护指引》」里的链接：打开官方隐私协议原文。
  // 老基础库没有该 API 时给一句提示，不静默失败。
  onOpenPrivacyContract() {
    if (typeof wx.openPrivacyContract === 'function') {
      wx.openPrivacyContract({ fail: () => {} });
    } else {
      wx.showToast({ title: '当前微信版本过低，请升级后查看', icon: 'none' });
    }
  },

  // 🚨 微信平台限制（以官方最新文档为准）：没有任何「一次点击同时拿到真实头像 + 昵称」的接口。
  //    wx.getUserProfile 自 2022-10-25 起收回（只返回灰头像 +「微信用户」）；open-data 的
  //    userNickName / userAvatarUrl 官方明确「不再返回」。合法路径只有两个官方组件：
  //    ① button open-type="chooseAvatar" → 头像面板里点「使用微信头像」；
  //    ② input type="nickname" → 键盘上方点自己的微信昵称。
  //    所以「一键」能做到的极限是：把这两个入口直接摆进登录弹窗，跟手机号授权一次提交，
  //    用户不用再进二级页、也不会被登录后的二次弹卡打扰。

  // 隐私协议是否还未同意（true = 头像/昵称授权会被微信静默拦截）。
  // 查询失败或老基础库不支持该机制时一律返回 false（不阻塞登录/填写流程）。
  privacyBlocked() {
    return new Promise((resolve) => {
      if (typeof wx.getPrivacySetting !== 'function') { resolve(false); return; }
      wx.getPrivacySetting({
        success(res) { resolve(!!(res && res.needAuthorization)); },
        fail() { resolve(false); }
      });
    });
  },

  // 弹窗内头像 tap 前置（先于 chooseavatar）：隐私未同意时微信静默拦截，点了毫无反应。
  // 前置检测 + 亮本页引导条；用户点「同意并继续」后再点一次头像即可（不会自动弹任何东西）。
  async onPopupAvatarTap() {
    if (await this.privacyBlocked()) {
      this.setData({ privacyNeedAuth: true });
      wx.showToast({ title: '请先同意隐私协议', icon: 'none' });
    }
  },

  // 弹窗内昵称 tap 前置：同理，隐私未同意时微信不弹默认昵称面板（静默无反应）。
  async onPopupNickTap() {
    if (await this.privacyBlocked()) {
      this.setData({ privacyNeedAuth: true });
      wx.showToast({ title: '请先同意隐私协议', icon: 'none' });
    }
  },

  // 头像选完 → 先上传云存储拿 fileID，**这里绝不落库**。
  // 注册口径是「微信身份 + 手机号，二者缺一不可」：此刻还没手机号，
  // 提前 saveProfile 会把人写成「已注册」，等于绕过手机号那道门。头像跟手机号同一次提交。
  onPopupChooseAvatar(e) {
    const temp = e.detail && e.detail.avatarUrl;
    if (!temp) return;
    const openid = (getApp().globalData.openid) || 'tmp';
    this.setData({ fillUploading: true });
    wx.cloud.uploadFile({ cloudPath: `avatars/${openid}.png`, filePath: temp })
      .then((res) => {
        this.setData({ fillAvatarUrl: res.fileID, fillUploading: false });
      })
      .catch(() => {
        this.setData({ fillUploading: false });
        wx.showToast({ title: '头像上传失败，可重试', icon: 'none' });
      });
  },

  // 昵称：只记在 data 里，跟手机号同一次提交（同样不单独落库）。
  // 🚨 输入框故意不绑 value：type="nickname" 的 input 一旦有 value，微信就不再弹
  //    「用微信昵称」建议面板，用户反而抓不到自己的昵称。
  onPopupNickInput(e) {
    this.setData({ fillNickName: ((e.detail && e.detail.value) || '').trim() });
  },

  onPopupNickBlur(e) {
    const v = ((e.detail && e.detail.value) || '').trim();
    if (v) this.setData({ fillNickName: v });
  },

  // 协议勾选：不勾选不允许点「微信手机号一键登录」。
  // 合规口径：隐私接口必须在用户**主动同意**后才调用，默认勾选等于没同意。
  onToggleAgree() {
    this.setData({ agreed: !this.data.agreed });
  },

  // 没勾协议就点了登录按钮：给一句明确提示（而不是让人对着禁用按钮猜为什么点不动）。
  onRemindAgree() {
    wx.showToast({ title: '请先勾选下方协议', icon: 'none' });
  },

  // 「我的」页「去完善」入口：直接进资料编辑页（真正的表单页，头像 / 昵称 / 公司 / 联系人都能改）。
  // 🚨 2026-11-03 修：以前这里在本页就地展开那张头像昵称卡 —— 而登录后它已经被自动展开过，
  //    再点「去完善」只是把同一张卡重新 copy 一遍（人看着就是「点了没反应」）。
  //    现在改成跳转独立的编辑页，入口行为明确、也避免两套头像昵称界面。
  onOpenProfileFill() {
    this.goEdit();
  },

  onNickBlur(e) {
    const v = ((e.detail && e.detail.value) || '').trim();
    this.setData({ nickInput: v, nickName: v || DEFAULT_NICK });
  },

  // 微信快捷登录（第一步）：wx.login 走微信身份，随后弹手机号授权弹窗。
  // openid 实际已在 app 启动静默拿到，这里再显式走一次 wx.login 作为「微信快捷登录」的明确身份动作；
  // 即使 wx.login 失败也不阻塞，直接弹手机号弹窗。
  async onWechatQuickLogin() {
    if (this.data.saving) return;
    try {
      await new Promise((resolve, reject) => {
        wx.login({ success: resolve, fail: reject });
      });
    } catch (e) { /* 不阻塞后续弹窗 */ }
    this.setData({ showPhonePopup: true });
  },

  // 弹窗内手机号授权（第二步）：成功走 doBindPhone 完成注册（成功时弹窗随之关闭）；
  // 用户拒绝 → 关闭弹窗回注册卡、不降级无手机号登录（「二者缺一不可注册成功」）；
  // 平台/配置失败 → 透出原因但保留弹窗供重试。
  async onPopupGetPhone(e) {
    const d = (e && e.detail) || {};
    const errMsg = (d && d.errMsg) || '';
    const ok = errMsg.indexOf('getPhoneNumber:ok') >= 0;
    if (!ok) {
      const userCancel = /user[\s_-]*cancel|user[\s_-]*deny/i.test(errMsg);
      if (userCancel) {
        // 「二者缺一不可注册成功」：拒绝手机号则仅关闭弹窗、回注册卡，绝不降级为无手机号登录。
        this.setData({ showPhonePopup: false });
        return;
      }
      wx.showModal({
        title: '手机号授权未成功',
        content: '明细：' + errMsg + '\n\n常见原因：① 小程序主体未完成企业认证；② 公众平台「隐私保护指引」未声明收集手机号；③ 真机尚未同意隐私协议。',
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    const code = d.code || d.cloudID || '';
    if (!code) { wx.showToast({ title: '未拿到手机号凭证，请重试', icon: 'none' }); return; }
    // 头像 / 昵称与手机号**同一次提交**：弹窗里点过就一起带上，没点就留空，
    // 不再像以前那样「登录成功后再弹一张卡让你补」。
    await this.doBindPhone(code, {
      login: true,
      nickName: this.data.fillNickName,
      avatarUrl: this.data.fillAvatarUrl
    });
  },

  // 点弹窗外区域关闭（不登录，用户仍是未注册态，不强制）。
  onClosePhonePopup() {
    this.setData({ showPhonePopup: false });
  },

  // 弹窗内部点击不冒泡到 mask（避免误关）。
  onPopupNoop() {},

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
          content: '明细：' + errMsg + '\n\n常见原因：① 小程序主体未完成企业认证；② 隐私保护指引未声明收集手机号。可稍后在「我的」页补绑。',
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
      const res = await bindPhone({ code: code, nickName: o.nickName, avatarUrl: o.avatarUrl });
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
        showPhonePopup: false,   // 手机号授权成功 → 关闭弹窗
        nickName: (res.userInfo && res.userInfo.nickName) || this.data.nickName,
        avatarUrl: (res.userInfo && res.userInfo.avatarUrl) || this.data.avatarUrl
      });
      // 🚨 登录后必须重新拉一次服务端档案：
      //    手机号落库只补了 users.phone，角色 / 价目权限仍以 login 返回为准。
      //    不刷新就一直用启动时那份 globalData（可能还是 visitor），
      //    表现就是「管理员快捷登录后变成访客」。
      try { await app.refreshProfile(); } catch (e) {}
      wx.showToast({ title: o.login ? '登录成功' : '手机号已绑定', icon: 'success' });
      this.renderProfile();
      // 注册完成后自动回到当初想去的地方（如工程商认证页）：
      // 用户在认证页点「去注册」留下的意图，不该让他自己再找一遍路。
      // 跳一次即清空，避免以后每次登录都被带走。
      const back = app.globalData.afterRegisterGo || '';
      if (back) {
        app.globalData.afterRegisterGo = '';
        setTimeout(function () { wx.navigateTo({ url: back, fail: function () {} }); }, 900);
      }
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

  /* ===== 身份切换（仅真实管理员） =====
     切到「经销商」= 以经销商身份使用小程序（管理入口隐藏、角色标识变成经销商），
     服务端角色不变，价目权限也不缩水；随时可在本卡切回管理员。
     点了一定留痕：取消也明确回一句「已取消，什么都没做」。 */
  async switchIdentity() {
    // v1.6.11：身份切换只给超管（模板 isSuperAdmin 已隐藏按钮，这里再兜一层）
    if (!isPlatformManager()) { wx.showToast({ title: '仅超级管理员可切换视角', icon: 'none' }); return; }
    const toDealer = this.data.viewAs !== 'dealer';
    const r = await confirm({
      title: toDealer ? '切换为经销商' : '切回管理员',
      content: toDealer
        ? '将以「经销商」身份使用小程序：管理入口（订单 / 商品 / 客户 / ERP / 通知）会隐藏，价格仍按你的超管权限显示。\n\n随时可在「我的」这一张卡切回超管。'
        : '切回「超管」身份，全部管理入口恢复显示。',
      confirmText: toDealer ? '切换' : '切回'
    });
    if (!r.ok) {
      wx.showToast({ title: '已取消，什么都没做', icon: 'none' });
      return;
    }
    setViewAs(toDealer ? 'dealer' : '');
    wx.showToast({ title: toDealer ? '已切换为经销商' : '已切回管理员', icon: 'none' });
    this.renderProfile();
    // 视角变了 → 各卡片 / Tab 角标按新身份重算（用缓存计数，不打接口）
    todos.recompute();
    this.applyTodos();
  },

  /* ===== 显示设置：隐藏成本价格（工程商 / 经销商 / 管理员可见） =====
     账号级偏好：仅控制浏览展示，按身份藏掉可见最低价档
     （工程商藏成本价 / 经销商·管理员藏经销价），零售价永远不藏。
     不改下单默认价 —— 开单仍按 priceForRole 的真实最低价走（与展示层解耦）。
     切换：先本机即时生效（商品卡同步快读），再异步写云端；云端失败则回滚本机。 */
  async onToggleHideDealer(e) {
    const v = !!(e && e.detail && e.detail.value);
    if (this.data.saving) return;
    // 先本地即时生效，不阻塞 UI
    setHideDealerLocal(v);
    this.setData({ hideDealerPrice: v });
    this.setData({ saving: true });
    try {
      const res = await saveProfile({ hideDealerPrice: v });
      if (!res || res.ok === false) {
        setHideDealerLocal(!v);
        this.setData({ hideDealerPrice: !v });
        wx.showToast({ title: '保存失败，已撤销', icon: 'none' });
      } else {
        wx.showToast({ title: v ? '已隐藏成本价（开单不受影响）' : '已显示成本价', icon: 'none' });
      }
    } catch (err) {
      setHideDealerLocal(!v);
      this.setData({ hideDealerPrice: !v });
      wx.showToast({ title: '保存失败，已撤销', icon: 'none' });
    } finally {
      this.setData({ saving: false });
    }
  },

  // 提交最近运行日志（v1.5.88，所有人可见）：一键把最近日志推到企业微信「用户日志推送」群。
  // 日志只含 console 输出 / 未捕获异常 / 云函数失败，已在 utils/applog.js 脱敏截断，不落库。
  async submitLogs() {
    if (this._submittingLog) return;
    this._submittingLog = true;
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
      const res = await callFunction('notifyAdmin', {
        action: 'submitLog',
        logs: logs,
        ctx: {
          route: route,
          role: this.data.roleText || '',
          viewAs: this.data.viewAs || '',
          nick: this.data.nickName || '',
          company: this.data.company || '',
          model: sys.model || '',
          system: sys.system || '',
          SDKVersion: sys.SDKVersion || '',
          wxVersion: sys.version || ''
        }
      });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '提交失败');
      wx.showToast({ title: '日志已提交，谢谢反馈', icon: 'success' });
    } catch (err) {
      wx.hideLoading();
      wx.showModal({ title: '日志提交失败', content: String((err && err.message) || err), showCancel: false });
    } finally {
      this._submittingLog = false;
    }
  },

  goOrders() { wx.navigateTo({ url: '/pages/order/list' }); },
  goQuotes() { wx.navigateTo({ url: '/pages/quote/list' }); },
  goCompany() { wx.navigateTo({ url: '/pages/company/company' }); },
  goSettings() { wx.navigateTo({ url: '/pages/settings/settings' }); },
  // 工程商认证入口。
  // 🚨 2026-11-03：未注册（没走微信手机号登录）不允许进认证页 —— 认证要按手机号核实身份、
  //    通过后放成本价，没有已验证的号等于谁都能替别人报名。
  //    这里先拦，再进页面（认证页自己也有一道，防弹窗/分享直达）。
  async goApply() {
    await waitReady();   // 登录回包可能还没到，未落地时 registered 恒 false，会误判
    if (!isRegistered()) {
      wx.showModal({
        title: '请先完成注册',
        content: '工程商认证要用手机号核实身份、通过后开通成本价，请先手机号快捷登录。约 10 秒，不收短信验证码。',
        confirmText: '去注册',
        cancelText: '先看看',
        success: (r) => {
          // 就地展开注册弹窗（不跳页），避免「点了没反应」和来回找入口。
          // 🚨 只展开面板，绝不自动调用 getPhoneNumber：隐私接口必须由用户手势触发。
          if (!r.confirm) return;
          // 用户是从「工程商认证」来的：注册成功后直接送到认证页（资料已预填），
          // 不用再回来点一次同样的入口。
          const app = getApp();
          if (app && app.globalData) app.globalData.afterRegisterGo = '/pages/auth/apply';
          this.setData({ showPhonePopup: true });
        }
      });
      return;
    }
    wx.navigateTo({ url: '/pages/auth/apply' });
  },
  goEdit() { wx.navigateTo({ url: '/pages/mine/edit' }); },
  goAdminOrders() { wx.navigateTo({ url: '/pages/order/list?admin=1' }); },
  // v1.6.147：内部入口「收到公司邀请」→ 进「我的公司」看邀请并接受/拒绝
  goAdminInvites() { wx.navigateTo({ url: '/pages/company/company' }); },
  goAdminProducts() { wx.navigateTo({ url: '/pages/admin/products/products' }); },
  goAdminCustomers() { wx.navigateTo({ url: '/pages/admin/customers' }); },
  // v1.6.59：通知设置只开放给超级管理员（含直接输入路径/旧缓存的二次拦截）
  goAdminNotify() {
    if (!isSuper() || isDealerView()) {
      wx.showToast({ title: '仅超级管理员可访问通知设置', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/admin/notify' });
  },
  goAdminErp() { wx.navigateTo({ url: '/pages/admin/erp' }); },
});

Component(tabComponent.makeTabComponent(__pageCfg));
