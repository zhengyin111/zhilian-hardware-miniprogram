// app.js
// ✅ 已配置：env = cloudbase-d9gsgg7pqde507163；project.config.json 的 appid = wxb0dff8a16d7099f4。
const { callFunction } = require('./utils/cloud');
const theme = require('./utils/theme');
// 运行日志环形缓冲（v1.5.88）：我的 → 提交日志，把最近日志推到企微群排查 BUG
const applog = require('./utils/applog');

App({
  onError(err) {
    applog.record('error', 'app.onError ' + ((err && (err.message || err)) || ''));
  },
  onUnhandledRejection(res) {
    const r = res && res.reason;
    applog.record('error', 'app.unhandledRejection ' + ((r && (r.message || r)) || res || ''));
  },
  globalData: {
    // 云开发环境 ID（微信开发者工具 → 云开发控制台 → 环境设置 中复制）
    env: 'cloudbase-d9gsgg7pqde507163',
    role: 'visitor', // visitor（访客）| wholesaler（工程商，可见成本价）| dealer（经销商，按品牌可见经销商价+成本价）| admin（管理员）
    realRole: 'visitor', // 服务端下发的真实角色（不受「身份切换」影响），切换入口据此显隐
    pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [], showStock: false },
    userInfo: null,
    registered: false, // 是否已授权微信资料（完成注册）
    company: '',       // 公司名称（认证 / 编辑资料后写入 users）
    realName: '',      // 联系人姓名
    certified: false,  // 是否已认证工程商 / 经销商（或拥有成本价权限）
    wxSynced: false,   // 是否已同步微信头像昵称（点过「使用微信头像」后为真）
    needPrivacy: false,
    openid: '',
    hasAdmin: false,       // 系统是否已存在管理员（login 返回），控制开通入口默认显隐
    companyAdmin: false,   // 本人是否公司管理员（v1.5.99 login 返回）
    companyStaff: false,   // 本人是否公司普通成员（v1.5.165 login 返回，非创建者）
    companyIsPlatformAdmin: false, // v1.6.14：本人所属公司是否持有「平台管理员权限」（整家公司共享）
    isSuper: false,        // v1.6.11：本人是否超管（平台所有者，login 返回）
    superExists: true,     // v1.6.11 补：系统里是否已有超管（false=一个都没登记 → 前端走老口径兜底）
    dbReady: true, // 数据库集合是否已就绪（login 返回 dbReady），false 表示需重试初始化
    phone: '',     // 微信授权的真实手机号（users.phone），仅本人与管理员可见，不对外展示
    updateReady: false // 新版本包是否已后台下载完成（仅记录，不弹提示）
  },

  onLaunch() {
    // v1.5.131：启动第一件事先按当前解析主题同步原生导航栏 / 窗口底色（不等首屏 onShow），
    // 否则强制夜间时冷启动/切页瞬间还是 theme.json 的系统浅色底。
    try { theme.applyNativeChrome(); } catch (e) {}
    // v1.5.164：本地演示订单（localOrders）已删除，订单只认云端。清掉老版本留在本机的假单。
    try { wx.removeStorageSync('localOrders'); } catch (e) {}
    // 先接管 console 并记一条启动，之后的日志（含云函数失败）都能进最近日志缓冲
    applog.install();
    applog.record('app', 'onLaunch');
    // 首屏性能埋点起点（测冷启动耗时用，不影响业务）。首页首次渲染完会用它算总耗时。
    this.globalData.__launchT0 = Date.now();
    if (!wx.cloud) {
      console.error('当前基础库不支持云开发，请使用 2.2.3 以上基础库');
    } else {
      wx.cloud.init({
        env: this.globalData.env,
        traceUser: true
      });
    }
    // 启动链路（初始化数据 → 静默登录）的 Promise。
    // 页面首次取商品前应 await 它，否则可能在登录态落地前渲染，价格档位少显示。
    this.ready = this.bootstrap();
    this.initPrivacy();
    this.initUpdate();
    // 底部购物车角标：冷启动就要显示正确。
    // 微信在切到后台时可能重置 tabBar 状态，且从「我的→订单」等路径回来时
    // 不一定经过 cart 页面，这里统一按 cart 重算一次。
    setTimeout(() => {
      try { require('./utils/cart').syncCartBadge(); } catch (e) {}
    }, 0);
  },

  onShow() {
    // 回前台先让原生导航栏 / 窗口底色对齐当前主题（v1.5.127：避免强制夜间时切页闪白底）
    try { theme.applyNativeChrome(); } catch (e) {}
    // 从后台回到前台：购物车可能在别处被改过，重新对齐角标
    try { require('./utils/cart').syncCartBadge(); } catch (e) {}
  },

  // 接管小程序版本更新 —— 静默生效，不再弹系统提示。
  // 背景：不接管时，微信客户端在后台下载完新版本后会弹系统提示「已更新，请重新进入」，
  //      打断下单 / 报价操作，且文案与时机都不可控。
  //      一旦注册 UpdateManager，更新行为就交由我们决定，系统那句提示不再出现。
  // 策略：静默 —— onUpdateReady 里故意不调用 applyUpdate()，
  //      新版本在用户「下次冷启动」时自动生效，本次使用全程无打扰。
  // 将来若要改成「提示后重启」，把 onUpdateReady 内部替换为：
  //      wx.showModal({ title: '更新提示', content: '新版本已就绪，是否重启？',
  //        success: (r) => { if (r.confirm) um.applyUpdate(); } });
  initUpdate() {
    if (typeof wx.getUpdateManager !== 'function') return;
    const um = wx.getUpdateManager();
    if (um.onCheckForUpdate) {
      um.onCheckForUpdate(() => {}); // 无论有无新版本都静默
    }
    if (um.onUpdateReady) {
      um.onUpdateReady(() => {
        // 静默：这里不调用 applyUpdate()，避免强制重启打断当前操作
        this.globalData.updateReady = true;
      });
    }
    if (um.onUpdateFailed) {
      um.onUpdateFailed(() => {}); // 下载失败同样静默，下次启动会重新检查
    }
  },

  // 启动引导：先确保集合就绪（首次启动时集合尚未创建），再拉取登录态。
  // 顺序不可颠倒 —— 否则 login 会在 initData 建好 users 集合之前执行而失败。
  // 🚨 initData 只建集合 + 写 adminWhitelist，**不再写入任何种子商品/类别**
  //    （旧版会在 products 为空时插回 17 款演示货 → 表现为「删了又出现」，见该云函数头部注释）。
  async bootstrap() {
    await this.initDataOnce();
    await this.initLogin();
    // 登录返回 dbReady:false 说明集合尚未建好：清掉 24h 标记，下次启动立即重试，
    // 避免一次失败就把自动初始化锁死一整天。
    if (this.globalData.dbReady === false) {
      wx.removeStorageSync('initDataLastRun');
    }
  },

  // 启动自动初始化：首次（或 24h 内未成功跑过）调用一次 initData（只建集合 + 白名单，幂等）。
  // 这里只是避免每次启动都发一次无意义请求；标记只影响「建表检查」的频率，
  // 与商品数据无关（本函数已不再写任何种子数据）。
  // 只有「确实成功」才写标记 —— 云函数未部署、或集合建不出来时都不写，下次启动继续重试。
  async initDataOnce() {
    const KEY = 'initDataLastRun';
    const last = wx.getStorageSync(KEY) || 0;
    const now = Date.now();
    if (now - last < 24 * 3600 * 1000) return;
    try {
      const res = await callFunction('initData');
      if (res && res.success === false) {
        // 云函数执行成功但初始化未完成（例如集合建不出来）：不写标记，下次启动重试
        console.error('[初始化] ' + (res.msg || '数据库初始化未完成'), res);
        return;
      }
      wx.setStorageSync(KEY, now);
    } catch (e) {
      console.warn('初始化数据云函数暂不可用（部署后下次启动会自动重试）', e);
    }
  },

  // 静默登录：拿 openid 并写入 users 集合；session_key 绝不在前端存储
  async initLogin() {
    await this.refreshProfile();
  },

  // 重新拉取登录态（角色 / 价格授权），用于授权变更后即时刷新界面
  async refreshProfile() {
    try {
      // v1.8.155：记录刷新前的身份指纹 —— 身份（角色/超管/公司管理员/账号）没变时
      //   不强制重拉 pendingCounts（走 60s 缓存），变了才 force 刷新，避免每次切到「我的」白打一次
      const _idSig = () => { const g = this.globalData || {}; return [g.openid, g.role, g.realRole, g.isSuper, g.companyAdmin, g.companyStaff].join('|'); };
      const _sigBefore = _idSig();
      // 走 utils/cloud 封装，失败时输出可执行的中文提示（如「云函数未部署」）
      const result = (await callFunction('login')) || {};
      this.globalData.openid = result.openid || '';
      // v1.5.138：购物车按 openid 隔离 —— 登录态落地后重新同步角标，换账号时不沿用上一个账号的件数
      try { require('./utils/cart').syncCartBadge(); } catch (e) {}
      const realRole = result.role || 'visitor';
      this.globalData.role = realRole;
      this.globalData.realRole = realRole;
      // v1.5.109 登录就绪标记：todos 角标在此之前一律按「未加载」渲染。
      // 否则 pendingCounts 回包早于登录时，管理员的全站待办（64）会被按访客视角
      // 错挂到「我的订单」上（管理员自己开单，本人订单恰好就是全站单）。
      this.globalData.loginDone = true;
      // 身份切换只对真实管理员有效：一旦不再是管理员（被撤权 / 换账号），视角开关自动失效，
      // 否则会残留一个「切不回管理员」的经销商视角。
      if (realRole !== 'admin') {
        try { require('./utils/auth').setViewAs(''); } catch (e) {}
      }
      this.globalData.pricesAuthorized = result.pricesAuthorized || { wholesale: false, dealer: false, dealerBrands: [] };
      // 需求③：能否查看库存（管理员 / 授权客户）。折进 pricesAuthorized 一起存，
      // 商品缓存 identityKey 与 auth.getPricesAuthorized() 都从这里读，不用另开通道。
      this.globalData.pricesAuthorized.showStock = !!result.showStock;
      this.globalData.userInfo = result.userInfo || null;
      // 账号级偏好：云端 hideDealerPrice 同步进 globalData（供商品卡/价格标签同步快读），
      // 同时写本机缓存作冷启动兜底（下次首帧即云端值，无需等回包）。undefined → false。
      this.globalData.hideDealerPrice = !!result.hideDealerPrice;
      try { wx.setStorageSync('hideDealerPrice', !!result.hideDealerPrice); } catch (e) {}
      this.globalData.registered = result.registered || false;
      this.globalData.company = result.company || '';
      this.globalData.realName = result.realName || '';
      this.globalData.certified = !!result.certified;
      this.globalData.wxSynced = !!result.wxSynced;
      this.globalData.hasAdmin = result.hasAdmin || false;
      this.globalData.companyAdmin = !!result.companyAdmin;   // v1.5.99 公司管理员（创建者/被提名成员）
      this.globalData.companyStaff = !!result.companyStaff;   // v1.5.165 公司普通成员（非创建者）
      this.globalData.companyIsPlatformAdmin = !!result.companyIsPlatformAdmin;   // v1.6.14 公司持有平台管理员权限（员工共享）
      this.globalData.isSuper = !!result.isSuper;             // v1.6.11 超管（平台所有者）
      this.globalData.superExists = result.superExists !== false;   // v1.6.11 补：无超管时前端兜底
      this.globalData.dbReady = result.dbReady !== false;
      this.globalData.phone = result.phone || '';
      // 登录态字段全部落定后再重算角标（原先后 recompute 早于 companyIsPlatformAdmin/isSuper 赋值，
      // 会拿上一轮身份算角标）；并强制拉一次 pendingCounts，避免撤权后仍挂着旧的 99+ 全站角标。
      try {
        const todos = require('./utils/todos');
        todos.recompute();
        // v1.8.155：身份变了（含冷启动首次登录，_sigBefore 为空）才强制拉 pendingCounts；
        //   身份没变时按 60s 缓存复用，避免每次刷新登录态都白打一次 pendingCounts。
        const _sigAfter = _idSig();
        todos.sync(_sigAfter !== _sigBefore);
      } catch (e) {}
      wx.setStorageSync('openid', this.globalData.openid);
      // 落一份「登录态兜底缓存」：只存身份识别类字段（openid / 是否已注册 / 头像昵称 / 手机号），
      // 不含任何权限（role / pricesAuthorized 一律只认服务端）。
      // 用途见 catch 分支：login 偶发超时不该让老用户被打回注册卡。
      try {
        wx.setStorageSync('profileCache', {
          openid: this.globalData.openid,
          registered: this.globalData.registered,
          userInfo: this.globalData.userInfo,
          phone: this.globalData.phone
        });
      } catch (e) {}
    } catch (e) {
      // 🚨 login 调用失败（3 秒超时 / 未部署 / 网络抖动）时，**不能**用空状态覆盖已有登录态。
      //    以前这里只是 warn 一句，于是冷启动一旦登录慢一点，globalData 就停在初值
      //    （registered:false），「我的」页立刻铺出注册卡 —— 用户看到的就是
      //    「明明登录过，每次重进都要重新注册登录」。
      //    现在退回上一次成功登录落下的本地快照；权限类字段仍然只认服务端，不会越权。
      try {
        const c = wx.getStorageSync('profileCache') || null;
        if (c) {
          if (c.openid && !this.globalData.openid) this.globalData.openid = c.openid;
          if (c.registered) this.globalData.registered = true;
          if (c.userInfo && !this.globalData.userInfo) this.globalData.userInfo = c.userInfo;
          if (c.phone && !this.globalData.phone) this.globalData.phone = c.phone;
        }
      } catch (e2) {}
      // 云函数未部署时，保持 visitor，前端用示例数据兜底展示
      console.warn('登录云函数暂不可用，使用访客态 + 本地示例数据', e);
    }
  },

  // 隐私协议：需基础库 >= 2.32.3（以官方文档核实）
  initPrivacy() {
    if (typeof wx.getPrivacySetting === 'function') {
      wx.getPrivacySetting({
        success: (res) => {
          if (res.needAuthorization) {
            this.globalData.needPrivacy = true;
          }
        },
        fail: () => {}
      });
    }
  }
});
