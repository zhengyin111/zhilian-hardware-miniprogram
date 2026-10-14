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
    dealerBrands: a.dealerBrands || [] // 已放通「经销商价」的品牌列表
  };
}

function isAdmin() {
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

// 成本价可见：管理员直通；工程商（wholesale）与经销商（dealer）均可见。
// 🚨 角色兜底（与云端 login / getProducts 完全同口径）：只要服务端下发的 role 是
//    工程商 / 经销商，就按有成本价权限渲染。
//    原因：价目权限单独存在 pricesAuthorized 里，历史数据存在「role 已改、它没同步」的账号，
//    仅凭 pricesAuthorized 判断会把已授权的工程商渲染成访客（首页挂认证卡、只剩零售价）。
//    这里是纯加法——本来就有权限的不受影响。
function isCostAuthorized() {
  if (isRealAdmin()) return true;
  const role = getRole();
  if (role === 'wholesaler' || role === 'dealer') return true;
  const a = getPricesAuthorized();
  return !!a.wholesale || !!a.dealer;
}
// 兼容旧引用：b2b / 工程商认证 = 可见成本价
function isB2BAuthorized() {
  return isCostAuthorized();
}

// ⚠️ 这三个用 isRealAdmin()：管理员切到经销商视角时价目放通能力保持不变
//（切身份是为了换入口/换视角，不该顺手把自己能看的价档弄丢）
function isWholesaleAuthorized() {
  return isRealAdmin() || !!getPricesAuthorized().wholesale;
}

function isDealerAuthorized() {
  return isRealAdmin() || !!getPricesAuthorized().dealer;
}

function getDealerBrands() {
  return getPricesAuthorized().dealerBrands || [];
}

// 经销商能否看到某商品的「经销商价」：管理员直通全品牌；经销商须该商品品牌在放通列表内
function canSeeDealerPrice(product) {
  if (isRealAdmin()) return true;
  if (!isDealerAuthorized()) return false;
  const brand = product && product.brand;
  if (!brand) return false;
  return getDealerBrands().indexOf(brand) >= 0;
}

// 取某商品当前用户可见的价格结构（元）。三档价 + 下单默认最低价。
function priceForRole(product) {
  const retail = product.retailPrice;
  const cost = isCostAuthorized() ? product.wholesalePrice : null;          // 成本价
  const dealer = canSeeDealerPrice(product) ? product.dealerPrice : null;   // 经销商价（按品牌放通 / 管理员直通）

  const tiers = [{ tier: 'retail', label: '零售价', value: retail }];
  if (cost != null) tiers.push({ tier: 'b2b', label: '成本价', value: cost });
  if (dealer != null) tiers.push({ tier: 'dealer', label: '经销商价', value: dealer });

  // 下单默认最低价（取可见档位中最小者）
  let lowest = tiers[0];
  for (let i = 1; i < tiers.length; i++) {
    if (tiers[i].value < lowest.value) lowest = tiers[i];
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
  getViewAs,
  setViewAs,
  waitReady,
  isCostAuthorized,
  isB2BAuthorized,
  isWholesaleAuthorized,
  isDealerAuthorized,
  getDealerBrands,
  canSeeDealerPrice,
  isAdmin,
  priceForRole,
  quotePrice
};
