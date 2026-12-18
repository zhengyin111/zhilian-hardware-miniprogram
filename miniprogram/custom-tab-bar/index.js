// custom-tab-bar —— iOS 27 液态玻璃底部 Tab Bar（2026-12-18，首页 + Tab Bar 试点）
// 为什么必须自建：原生 tabBar 不支持背景模糊，做不出「浮在内容上方的玻璃胶囊」。
// app.json 里 tabBar.custom=true 后，三个 tab 页的 onShow 都要调用：
//   this.getTabBar().setData({ selected: N })   （0 产品 / 1 购物车 / 2 我的）
// 角标同步：自定义 tabBar 下原生 wx.setTabBarBadge 不生效，
// 这里直接读 utils/cart 的 cartCount() 自己画（页面 show / 加购 / 改数量时刷新）。
const cartUtil = require('../utils/cart');
// 三栏左右切换的水滴过渡：点 Tab 时记下方向，目标页 onShow 消费（见 utils/tab-transition.js）
const tabTransition = require('../utils/tab-transition');

// 顺序必须与 app.json tabBar.list 完全一致：[0]=产品 [1]=购物车 [2]=我的
const TABS = [
  {
    pagePath: '/pages/index/index',
    text: '产品',
    icon: '/assets/icons/tab-catalog.png',
    activeIcon: '/assets/icons/tab-catalog-active.png'
  },
  {
    pagePath: '/pages/cart/cart',
    text: '购物车',
    icon: '/assets/icons/tab-cart.png',
    activeIcon: '/assets/icons/tab-cart-active.png'
  },
  {
    pagePath: '/pages/mine/mine',
    text: '我的',
    icon: '/assets/icons/tab-mine.png',
    activeIcon: '/assets/icons/tab-mine-active.png'
  }
];

Component({
  data: {
    selected: 0,
    cartBadge: '',
    list: TABS
  },
  pageLifetimes: {
    // 每次页面显示都按当前购物车重算角标（从详情页加购返回也能同步）
    show() {
      this.refreshBadge();
    }
  },
  methods: {
    refreshBadge() {
      let n = 0;
      try { n = cartUtil.cartCount(); } catch (e) { n = 0; }
      n = Number(n) || 0;
      this.setData({ cartBadge: n <= 0 ? '' : (n > 99 ? '99+' : String(n)) });
    },
    onTabTap(e) {
      const idx = Number(e.currentTarget.dataset.index);
      const item = TABS[idx];
      if (!item) return;
      // 已在当前页：不重复 switchTab，只对齐选中态
      const pages = getCurrentPages();
      const cur = pages && pages.length ? pages[pages.length - 1] : null;
      if (cur && ('/' + cur.route) === item.pagePath) {
        this.setData({ selected: idx });
        return;
      }
      // 先记方向（旧 → 新），目标页 onShow 才能按左右滑入；再切选中态并跳转
      tabTransition.mark(Number(this.data.selected), idx);
      this.setData({ selected: idx });
      wx.switchTab({ url: item.pagePath });
    }
  }
});
