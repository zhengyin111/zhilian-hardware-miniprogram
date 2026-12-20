// utils/tab-component.js —— 把原 tab 页面的 Page 配置适配成单页面内的自定义组件（v1.5.136）
//
// 原 pages/cart/cart.js、pages/mine/mine.js 的方法逻辑几乎原样保留，只把外层的
// Page(themed({...})) 换成 Component(makeTabComponent(config))：
//   · data → 组件 data
//   · 原方法 → 组件 methods（this.setData / this.createSelectorQuery 等照常可用）
//   · 原 onLoad → attached 时执行一次；原 onShow / onHide / onUnload → 由宿主页切栏时调 _tabShow / _tabHide / detached
//   · this.getTabBar() → 转发给当前唯一 tab 宿主页的 custom-tab-bar 实例
//   · 样式隔离用 apply-shared：app.wxss 的全局类 / CSS 变量（主题）在组件内照常生效
//
// 注意：onShareAppMessage / onShareTimeline 是页面级能力，组件里不生效 ——
//       由宿主页 index 按当前栏位统一返回对应文案与路径。
const SKIP = {
  data: 1, onLoad: 1, onShow: 1, onHide: 1, onUnload: 1, onReady: 1,
  onShareAppMessage: 1, onShareTimeline: 1,
  onPullDownRefresh: 1, onReachBottom: 1, onPageScroll: 1, onResize: 1, onTabItemTap: 1
};

function makeTabComponent(cfg) {
  const conf = cfg || {};
  const methods = {};
  Object.keys(conf).forEach(function (k) {
    if (SKIP[k]) return;
    if (typeof conf[k] === 'function') methods[k] = conf[k];
  });
  // 组件内没有页面实例的 getTabBar：转给宿主页（唯一 tab 页）的 custom-tab-bar
  methods.getTabBar = function () {
    const ps = getCurrentPages();
    const p = ps && ps.length ? ps[ps.length - 1] : null;
    return p && typeof p.getTabBar === 'function' ? p.getTabBar() : null;
  };
  methods._tabShow = function () { if (typeof conf.onShow === 'function') conf.onShow.call(this); };
  methods._tabHide = function () { if (typeof conf.onHide === 'function') conf.onHide.call(this); };
  methods._tabUnload = function () { if (typeof conf.onUnload === 'function') conf.onUnload.call(this); };
  return {
    options: { styleIsolation: 'apply-shared' },
    data: conf.data || {},
    lifetimes: {
      attached() {
        if (typeof conf.onLoad === 'function') conf.onLoad.call(this);
      },
      detached() {
        this._tabUnload && this._tabUnload();
      }
    },
    methods: methods
  };
}

module.exports = { makeTabComponent };
