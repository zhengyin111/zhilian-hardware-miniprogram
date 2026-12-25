// utils/auth.js
// 登录态与价目判断。所有价目显隐以服务端下发的角色为准，前端只做展示裁剪。
// 价目三档：零售价（公开）/ 成本价（认证后，黄色）/ 经销商价（按品牌放通，仅经销商本人可见）。
// 管理员（admin）天然拥有全部权限：无需认证即可见成本价 + 全品牌经销商价。
// 下单默认取「当前账号对某商品可见的最低价」。
/* ===================== 身份切换（仅真实管理员可用） =====================
   背景：管理员账号天然拥有全部权限（三档价 + 全部管理入口），但有时需要
   「以经销商身份」去用小程序（自查经销商看到什么、以经销商口径下单/演示），用完再切回来。
   实现：服务端角色不动（云端 users.role 仍是 admin），只在本机存一个视角开关
   `viewAsRole`，getRole() 返回「生效角色」，isAdmin() 因此跟着变 —— 管理入口自动隐藏。
   ⚠️ 真实身份一律走 getRealRole()，切换入口据此显隐，保证任何视角下都能切回来。 */
const VIEW_AS_KEY = 'viewAsRole';
const VIEW_AS_DEALER = 'dealer';
// 「我的」页可勾选的显示偏好：隐藏成本价格（仅影响浏览展示，不动下单默认价）。
// 字段名/存储键沿用 hideDealerPrice 仅为历史兼容，语义已扩展为「按身份藏可见最低价档」。
const HIDE_DEALER_KEY = 'hideDealerPrice';

function getRealRole() {
  const app = getApp();
  const g = (app && app.globalData) || {};
  return g.realRole || g.role || 'visitor';
}

function getViewAs() {
  try { return wx.getStorageSync(VIEW_AS_KEY) || ''; } catch (e) { return ''; }
}

function isRealAdmin() {
  return getRealRole() === 'admin';
}

// v1.6.11：超管（平台所有者）= 登录时服务端下发的 isSuper。
// 超管专属（平台模型 / 全局知识库 / 设超管 / admin 全品牌直通）只认它；
// 普通平台管理员档（role==='admin' 但非超管）的公司内权限与普通员工一致，受本公司管理。
function isSuper() {
  const app = getApp();
  const g = (app && app.globalData) || {};
  return !!g.isSuper;
}

// v1.6.11 补：过渡兜底 —— 系统里识别不出任何超管（名单为空、users 也无 isSuper 标记）时，
// 退回「老口径：role===admin 即超管」，避免「超管没登记 → 管理员连入口都没有」把平台锁死。
// login 每次登录下发 superExists（任一超管存在即 true）；一旦有了超管（认领后/名单配好后）此兜底自动失效。
function isLegacyAdminFallback() {
  const app = getApp();
  const g = (app && app.globalData) || {};
  return g.superExists === false && (g.realRole || g.role) === 'admin';
}

function isPlatformManager() {
  return isSuper() || (isLegacyAdminFallback() && getRole() === 'admin');
}

// v1.6.20：当前是否处于「经销商视角」。管理入口 / 管理页 / 模型设置都用它关掉，
// 但 isPlatformManager() 本身不能受它影响（否则切过去就切不回来了 —— 切换按钮的守卫也调它）。
function isDealerView() {
  return getViewAs() === VIEW_AS_DEALER;
}

// 公司管理员（v1.5.99）：本人是某公司的创建者，或被创建者列入 admins 名单（login 下发）。
// 与平台管理员（users.role==='admin'）正交：只放通管理后台，不改定价档位（users.role 不动）。
function isCompanyAdmin() {
  const app = getApp();
  const g = (app && app.globalData) || {};
  return !!g.companyAdmin;
}

// v1.6.14：本人所属公司是否持有「平台管理员权限」（customers.platformAdmin）。
// 权限属于整家公司：公司内所有员工共享（进管理后台、看全站订单/客户/商品/ERP/通知/知识库）；
// 与「超管」（平台所有者）区分：超管是个人身份，仅平台级能力（平台模型/全局知识库/超管任免）。
function isCompanyPlatformAdmin() {
  const app = getApp();
  const g = (app && app.globalData) || {};
  return !!g.companyIsPlatformAdmin;
}

// 公司普通成员（v1.5.165）：本人在某公司的 members / admins 里但不是创建者。
// 用于 ERP 对接页按「员工」形态展示：只填自己的 ERP 账号，不露出全局开关。
function isCompanyStaff() {
  const app = getApp();
  const g = (app && app.globalData) || {};
  return !!g.companyStaff;
}

// 设置视角：传 'dealer' 切到经销商，传 '' / 其他 切回本尊
function setViewAs(role) {
  const next = role === VIEW_AS_DEALER ? VIEW_AS_DEALER : '';
  try {
    if (next) wx.setStorageSync(VIEW_AS_KEY, next);
    else wx.removeStorageSync(VIEW_AS_KEY);
  } catch (e) {}
  return next;
}

function getRole() {
  const real = getRealRole();
  if (real === 'admin' && getViewAs() === VIEW_AS_DEALER) return 'dealer';
  return real;
}

function getPricesAuthorized() {
  const app = getApp();
  const a = (app && app.globalData && app.globalData.pricesAuthorized) || {};
  return {
    wholesale: !!a.wholesale,        // 成本价（工程商/经销商均可见）
    dealer: !!a.dealer,              // 经销商身份
    dealerBrands: a.dealerBrands || [], // 已放通「经销商价」的品牌列表
    showStock: !!a.showStock         // 需求③：能否查看库存（有货/无货标识）
  };
}

// ══════════════ 代客开单的价目视角（v1.3.55）══════════════
// 背景：管理员替客户下单时，价格必须按**那个客户**的授权档来显示与下单。
// 以前的实现完全按管理员本人取价，而管理员天然直通三档、取最低价 —— 于是
// 代客开单看到的是经销商价，客户自己进来下单看到的却是零售价/成本价。
// 同一张单、同一批货，两个价，事后对不上账，还容易被客户当成乱收费。
//
// 设计：把「价目视角」独立成一个概念，代客期间切到客户档，退出代客立刻恢复本人。
// 🚨 铁律一：**只改价目，不改身份**。isAdmin()/isRealAdmin() 一律走真实身份，
//    否则代客一开管理员的管理入口就全没了（隐藏商品、类别排序、价格维护都点不到）。
// 🚨 铁律二：视角只读不写。代客时看到的是客户的档位，管理员仍可在自己的「我的」页
//    切换到经销商视角自查，两者互不干扰。
// 🚨 铁律三：退出代客（cancelAdminFor → removeStorageSync('adminFor')）后视角自动复原，
//    不留残余状态 —— 否则下一次正常开单会顶着上一个客户的价格口径。
function getAdminFor() {
  try {
    const f = wx.getStorageSync('adminFor');
    return (f && typeof f === 'object') ? f : null;
  } catch (e) { return null; }
}

// 当前价目视角：null = 用本账号；对象 = 代客中（按客户授权档）。
// 返回结构固定为 { role, wholesale, dealer, dealerBrands }，缺项一律补 false / []，
// 绝不让 undefined 渗进比较逻辑（Number(undefined)=NaN 参与比较恒 false）。
function getPriceCtx() {
  const f = getAdminFor();
  if (!f) return null;
  const role = String((f.priceRole == null ? '' : f.priceRole) || 'visitor').trim() || 'visitor';
  const dealer = role === 'dealer' || !!f.priceDealer;
  return {
    onBehalf: true,
    role: role,
    // 🚨 经销商**本就同时具备成本价权限**（与云端 login 下发
    //    pricesAuthorized:{wholesale:true, dealer:true} 完全同口径）。
    //    这里以前只认 f.priceWholesale，于是「只标了 dealer、没标 wholesale」的档案
    //    在代客时会丢掉成本价 —— 同一个客户自己进来能看成本价，代客却看不到。
    wholesale: !!f.priceWholesale || role === 'dealer' || role === 'wholesaler' || role === 'admin',
    dealer: dealer || role === 'admin',
    dealerBrands: role === 'admin' ? [] : (Array.isArray(f.priceBrands) ? f.priceBrands.slice() : [])
  };
}

// 是否代客中（供页面做提示用，不影响权限判定）
function isOnBehalf() {
  return !!getPriceCtx();
}

function isAdmin() {
  // v1.5.99：公司管理员也放通管理后台。
  // 平台管理员走生效角色（「以经销商视角」时 isAdmin 必须为 false，管理入口随之隐藏）；
  // 公司管理员真实身份直通（没有视角切换功能，不受 viewAs 影响）。
  // v1.6.11：普通平台管理员档（admin 但非超管）与普通员工同口径 —— 不能凭 role='admin' 直接放通
  // 「整站管理后台」，只能在公司里当公司管理员（isCompanyAdmin）；超管走 getRole()==='admin' 直通。
  // v1.6.11 补：系统里一个超管都没登记时，走 isLegacyAdminFallback 兜底（role===admin 视为超管）。
  // v1.6.14：公司持有「平台管理员权限」（companyIsPlatformAdmin）→ 公司内全体员工共享管理后台，
  // 与超管（个人身份，仅平台级能力）区分开。
  // v1.6.20：切到「经销商视角」后一律不算管理员 —— 之前公司管理员/公司平台管理员
  // 不看视角，切了经销商的（原逻辑）还能进管理页面。
  // v1.6.60：平台管理员恢复为个人身份（users.role==='admin'，由超管在成员管理逐个授予/取消），
  // 不再按「公司持有 platformAdmin 权限全员共享」判定；公司管理员（owner/admins）仍只放通本公司管理。
  // v1.8.64：公司管理员不再是「管理员」—— 平台级管理（商品/价格/订单/ERP/知识库）一律不给。
  //   公司管理员的合法能力只走公司页（成员/邀请/地址簿）与自己的 ERP 账号，不靠 isAdmin() 放通。
  if (isDealerView()) return false;
  return getRole() === 'admin';
}

// 等待启动链路（initData → 静默登录）完成后再取数 / 渲染价格，
// 避免首帧以「访客」身份渲染导致少显示成本价、经销商价。
function waitReady() {
  const app = getApp();
  if (app && app.ready && typeof app.ready.then === 'function') {
    return app.ready.catch(function () {});
  }
  return Promise.resolve();
}

// ══════════════ 是否「已注册」 ══════════════
// 小程序内「注册」的唯一口径：微信手机号登录成功（getPhone 落 users.registered=true + phone）。
// 用途：工程商认证等需要「能联系到本人」的动作，未注册一律先拦（前端拦入口 + 云端硬校验）。
// 🚨 老档案兼容：v1.5.x 之前注册的账号只有 phone、没有 registered 字段，
//    只认 registered 会把老客户误判成未注册 —— 表现为「以前能认证，更新后反而点不进去」。
// 🚨 必须 await waitReady() 之后再判：globalData 未落地时 registered 恒 false，
//    刚注册完的用户会被再挡一次。
function isRegistered() {
  const app = getApp();
  const g = (app && app.globalData) || {};
  if (g.registered) return true;
  // 有 11 位手机号 = 走过手机号授权 = 已注册（与云端 applyPriceAuth 判据完全同口径）
  return /^1\d{10}$/.test(String(g.phone || ''));
}

// 成本价可见：管理员直通；工程商（wholesale）与经销商（dealer）均可见。
// 🚨 角色兜底（与云端 login / getProducts 完全同口径）：只要服务端下发的 role 是
//    工程商 / 经销商，就按有成本价权限渲染。
//    原因：价目权限单独存在 pricesAuthorized 里，历史数据存在「role 已改、它没同步」的账号，
//    仅凭 pricesAuthorized 判断会把已授权的工程商渲染成访客（首页挂认证卡、只剩零售价）。
//    这里是纯加法——本来就有权限的不受影响。
// 🚨 v1.3.55：代客开单时改用**客户**的授权档，绝不沿用管理员本人（否则代客必然出经销商价）。
function isCostAuthorized() {
  const ctx = getPriceCtx();
  if (ctx) {
    if (ctx.role === 'admin') return true;
    if (ctx.role === 'wholesaler' || ctx.role === 'dealer') return true;
    return !!ctx.wholesale || !!ctx.dealer;
  }
  // v1.6.11：admin 全品牌直通只给超管（isSuper）；普通 admin 档按 pricesAuthorized 的价目档走
  if (isSuper() || isLegacyAdminFallback()) return true;
  const role = getRole();
  if (role === 'wholesaler' || role === 'dealer') return true;
  const a = getPricesAuthorized();
  if (role === 'admin' && !a.wholesale && !a.dealer) return true;   // 历史未配授权的 admin 至少成本价（与云端 login 同口径）
  return !!a.wholesale || !!a.dealer;
}
// 兼容旧引用：b2b / 工程商认证 = 可见成本价
function isB2BAuthorized() {
  return isCostAuthorized();
}

// ⚠️ 这三个用 isRealAdmin()：管理员切到经销商视角时价目放通能力保持不变
//（切身份是为了换入口/换视角，不该顺手把自己能看的价档弄丢）
// 🚨 v1.3.55：代客时一律按客户档，管理员本人的权限在这里**不生效**。
function isWholesaleAuthorized() {
  const ctx = getPriceCtx();
  if (ctx) return ctx.role === 'admin' || !!ctx.wholesale;
  // v1.6.11：超管才直通；普通 admin 档按 pricesAuthorized（历史未配兜底成本价）
  if (isSuper()) return true;
  if (getRole() === 'admin' && !getPricesAuthorized().wholesale && !getPricesAuthorized().dealer) return true;
  return !!getPricesAuthorized().wholesale;
}

function isDealerAuthorized() {
  const ctx = getPriceCtx();
  if (ctx) return ctx.role === 'admin' || !!ctx.dealer;
  // v1.6.11：超管才直通；普通 admin 档按 pricesAuthorized
  return isSuper() || isLegacyAdminFallback() || !!getPricesAuthorized().dealer;
}

function getDealerBrands() {
  const ctx = getPriceCtx();
  if (ctx) return ctx.role === 'admin' ? [] : ctx.dealerBrands;
  return getPricesAuthorized().dealerBrands || [];
}

// 经销商能否看到某商品的「经销商价」：管理员直通全品牌；经销商须该商品品牌在放通列表内
// 🚨 v1.3.55：代客时按客户的放通品牌判断 —— 客户没被放通的品牌，
//    即使管理员本人全品牌直通，代客也必须按客户口径不给看经销商价。
function canSeeDealerPrice(product) {
  const ctx = getPriceCtx();
  if (ctx) {
    if (ctx.role === 'admin') return true;
    if (!(ctx.role === 'dealer' || ctx.dealer)) return false;
    const brand = product && product.brand;
    if (!brand) return false;
    return ctx.dealerBrands.indexOf(brand) >= 0;
  }
  // v1.6.11：全品牌直通只给超管；普通 admin 档与经销商同口径（按品牌放通）
  if (isSuper() || isLegacyAdminFallback()) return true;
  if (!isDealerAuthorized()) return false;
  const brand = product && product.brand;
  if (!brand) return false;
  return getDealerBrands().indexOf(brand) >= 0;
}

// 「我的」页「隐藏成本价格」偏好：**账号级**（云端字段名沿用 users.hideDealerPrice，跨设备生效）。
// 读取优先级：① 登录后同步的 globalData（云端真值）→ ② 本机缓存（冷启动/未登录兜底，
//   由 refreshProfile 在登录后用云端值覆盖，因此下次冷启动首帧也能用上次云端值，不闪）。
// 仅控制浏览展示是否画出可见最低价档，**不**改 priceForRole —— 下单默认价仍走真实最低价。
function isDealerPriceHidden() {
  const app = getApp();
  const g = (app && app.globalData) || {};
  if (typeof g.hideDealerPrice === 'boolean') return g.hideDealerPrice;
  try { return !!wx.getStorageSync(HIDE_DEALER_KEY); } catch (e) { return false; }
}

// 仅写本机缓存 + globalData（云端写入由调用方经 saveProfile 完成）。
// 商品卡 / 价格标签同步快读本函数，保证切换即时生效、无需等冷启动。
function setHideDealerLocal(v) {
  const b = !!v;
  try { wx.setStorageSync(HIDE_DEALER_KEY, b); } catch (e) {}
  const app = getApp();
  if (app && app.globalData) app.globalData.hideDealerPrice = b;
}

// 显示层可见性 = 有权看经销商价 且 没勾隐藏。商品卡 / 价格标签据此决定是否渲染经销商行；
// 下单链路（cart.js / order/pick / order/detail）不调用本函数，故开单默认价不受影响。
function dealerPriceVisible(product) {
  return canSeeDealerPrice(product) && !isDealerPriceHidden();
}

// 「隐藏成本价格」新口径（2026-12-17）：按身份藏掉「当前身份能看到的最低价档」。
//   工程商可见最低档 = 成本价(b2b)；经销商 / 管理员可见最低档 = 经销商价(dealer)。
//   零售价(retail)是公开底价、永不隐藏 —— 访客没有「底价」可藏，所以开关也不对访客开放。
// tier 传 priceForRole().tiers 里的 tier 值（retail / b2b / dealer）。
// 🚨 本函数只用于浏览展示层过滤，绝不能进 priceForRole / 下单链路：
//    下单默认价始终取真实可见最低档，勾了隐藏也照常按该价开单。
function isLowestPriceHidden(product, tier) {
  if (tier === 'retail') return false;
  if (!isDealerPriceHidden()) return false;
  const pr = priceForRole(product);
  return !!pr && pr.orderTier === tier;
}

// 取某商品当前用户可见的价格结构（元）。三档价 + 下单默认最低价。
// 🚨 v1.3.55：走上面四个判断（已含代客视角），所以代客时自动按客户授权档取价，
//    管理员本人直通三档的特权在代客期间不生效 —— 这正是要修的那个 bug。
function priceForRole(product) {
  const retail = product.retailPrice;
  const cost = isCostAuthorized() ? product.wholesalePrice : null;          // 成本价
  const dealer = canSeeDealerPrice(product) ? product.dealerPrice : null;   // 经销商价（按品牌放通 / 管理员直通）

  const tiers = [{ tier: 'retail', label: '零售价', value: retail }];
  if (cost != null) tiers.push({ tier: 'b2b', label: '成本价', value: cost });
  if (dealer != null) tiers.push({ tier: 'dealer', label: '经销商价', value: dealer });

  // 下单默认最低价（取可见档位中最小者）
  // 🚨 Number(undefined)=NaN，NaN 参与比较恒为 false，顺序反了会漏掉更低的档。
  //    这里显式兜成 +Infinity：非法值绝不参与「选最低」，否则可能挑出一个虚高的价。
  let lowest = tiers[0];
  for (let i = 1; i < tiers.length; i++) {
    const v = Number(tiers[i].value);
    if (!isFinite(v)) continue;
    const lv = Number(lowest.value);
    if (!isFinite(lv) || v < lv) lowest = tiers[i];
  }

  return {
    retail,
    cost,
    dealer,
    b2b: cost,            // 兼容旧组件：成本档
    b2bLabel: '成本价',
    orderPrice: lowest.value,
    orderTier: lowest.tier,
    orderLabel: lowest.label,
    tiers
  };
}

// 对外报价单价格（强制口径）：单价=零售价，成本=成本价；经销商价不写入对外单据
function quotePrice(product) {
  return {
    unitPrice: product.retailPrice,
    costPrice: product.wholesalePrice
  };
}

module.exports = {
  getRole,
  getRealRole,
  isRealAdmin,
  isSuper,
  isPlatformManager,
  isDealerView,
  isLegacyAdminFallback,
  isCompanyPlatformAdmin,
  getViewAs,
  setViewAs,
  waitReady,
  isRegistered,
  isCostAuthorized,
  isB2BAuthorized,
  isWholesaleAuthorized,
  isDealerAuthorized,
  getDealerBrands,
  canSeeDealerPrice,
  isDealerPriceHidden,
  setHideDealerLocal,
  dealerPriceVisible,
  isLowestPriceHidden,
  isAdmin,
  isCompanyAdmin,
  isCompanyStaff,
  priceForRole,
  quotePrice,
  // v1.3.55 代客价目视角
  getAdminFor,
  getPriceCtx,
  isOnBehalf
};
