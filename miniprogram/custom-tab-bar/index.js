// custom-tab-bar —— iOS 27 液态玻璃底部 Tab Bar（v1.5.87：水滴滑块 + 角标实时同步）
// 为什么必须自建：原生 tabBar 不支持背景模糊，做不出「浮在内容上方的玻璃胶囊」。
// app.json 里 tabBar.custom=true 后，三个 tab 页的 onShow 都要调用：
//   const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
//   if (tb) tb.selectTab(N)                    （0 产品 / 1 购物车 / 2 我的）
// selectTab 会对齐选中项，并让「水滴滑块」从旧栏位滑到当前栏位（起点由 utils/tab-transition 记）。
//
// 角标同步（v1.5.87）：自定义 tabBar 下原生 wx.setTabBarBadge 不生效，
// 这里自己画角标 —— 实例创建先算一次，并订阅 utils/cart 的 onCartBadgeChange：
// 任何地方写了购物车（加购 / 改数量 / 清空 / 报价单回填）都会实时推最新件数，不再只靠切页刷新。
const cartUtil = require('../utils/cart');
// 三栏左右切换的状态：页面进场动画开关（暂关）+ 水滴滑块起点（见 utils/tab-transition.js）
const tabTransition = require('../utils/tab-transition');
// 「我的」待处理角标（订单待办 / 报价单草稿 / 认证待审）：待处理总数实时挂到「我的」Tab 上
const todos = require('../utils/todos');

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
    todoBadge: '',
    dropMoving: false, // 水滴正在滑行（横向拉长 + 纵向压扁 + 拖尾光晕）
    dropDir: '',       // 滑行方向：to-right / to-left（决定拖尾光晕落在哪一侧）
    dropFrom: -1,      // 起点栏位（0/1/2；-1=无动画）—— CSS keyframes 的 from 位置，首帧直接开播不等 JS
    dropNoAnim: false, // 临时关掉 transition（改由 keyframes 驱动）
    list: TABS
  },
  lifetimes: {
    attached() {
      // 新页 tab bar 一挂载就先认领「从哪一栏来」并立刻摆到旧栏位，避免首帧闪一下 0 号位；
      // 真正的滑动交给 selectTab 后由 CSS keyframes 在首帧开播（不再等 setData 回调 + 40ms）。
      const from0 = tabTransition.takeStart();
      this._initFrom = from0;
      if (from0 >= 0 && from0 !== Number(this.data.selected)) {
        this.setData({ selected: from0 });
      }
      // 角标是 cart / 待办列表的派生状态：实例一创建就先算一次（首屏就能看到已有数量）
      this.refreshBadge();
      this.refreshTodoBadge();
      if (typeof cartUtil.onCartBadgeChange === 'function') {
        this._offBadge = cartUtil.onCartBadgeChange((n, text) => {
          if (this.data.cartBadge !== text) this.setData({ cartBadge: text });
        });
      }
      this._offTodo = todos.onChange(() => this.refreshTodoBadge());
    },
    detached() {
      if (this._offBadge) { this._offBadge(); this._offBadge = null; }
      if (this._offTodo) { this._offTodo(); this._offTodo = null; }
      if (this._slideT1) { clearTimeout(this._slideT1); this._slideT1 = null; }
      if (this._slideT2) { clearTimeout(this._slideT2); this._slideT2 = null; }
    }
  },
  pageLifetimes: {
    // 每次页面显示都按当前购物车重算角标（从详情页加购返回也能同步）
    show() {
      this.refreshBadge();
      this.refreshTodoBadge();
    }
  },
  methods: {
    refreshBadge() {
      let text = '';
      try {
        const n = cartUtil.cartCount();
        text = typeof cartUtil.badgeTextOf === 'function'
          ? cartUtil.badgeTextOf(n)
          : (Number(n) <= 0 ? '' : (Number(n) > 99 ? '99+' : String(Number(n) || 0)));
      } catch (e) { text = ''; }
      if (this.data.cartBadge !== text) this.setData({ cartBadge: text });
    },

    // 「我的」Tab 角标：有待处理时才显示总数（0 → 空串，不渲染红点）
    refreshTodoBadge() {
      let text = '';
      try {
        const b = todos.currentBadges();
        const n = Number(b && b.tabTotal) || 0;
        text = n <= 0 ? '' : (n > 99 ? '99+' : String(n));
      } catch (e) { text = ''; }
      if (this.data.todoBadge !== text) this.setData({ todoBadge: text });
    },

    // 页面 onShow 调用：对齐选中项 + 刷新角标；若有 Tab 切换记录，让水滴从旧栏位滑到当前栏位
    selectTab(idx) {
      idx = Number(idx) || 0;
      this.refreshBadge();
      // 每次进 tab 页都刷新一次待处理计数（内部 2 秒节流），「我的」角标保持实时
      todos.sync();
      this.refreshTodoBadge();
      // 起点：attached 已认领优先；否则现场取（兜底直接调用 selectTab 的场景）
      const from = this._initFrom >= 0 ? this._initFrom : tabTransition.takeStart();
      this._initFrom = -1;
      const cur = Number(this.data.selected);
      // 优先用切换记录里的起点（缓存页的 tab bar 可能还停在旧值上），否则从当前值出发
      const start = (from >= 0 && from !== idx) ? from : cur;
      if (start === idx) {
        if (cur !== idx) this.setData({ selected: idx });
        return;
      }
      this._slideFrom(start, idx);
    },

    // 水滴滑动（v1.5.88）：一次 setData 直接切到目标栏位 + 带上起点，滑行由 CSS keyframes 在首帧开播。
    // 旧实现先「瞬移回起点 → 等 setData 回调 → 再 setTimeout 40ms 才滑」，新页刚显示完要等半秒才动，故废弃。
    _slideFrom(from, to) {
      if (this._slideT1) clearTimeout(this._slideT1);
      if (this._slideT2) clearTimeout(this._slideT2);
      this.setData({
        selected: to,
        dropFrom: from,
        dropMoving: true,
        dropDir: to > from ? 'to-right' : 'to-left',
        dropNoAnim: true
      });
      // 560ms 滑行结束后摘掉动画类（transform 回到内联的 selected 终位，视觉无跳变）
      this._slideT1 = setTimeout(() => {
        this._slideT1 = null;
        this.setData({ dropMoving: false, dropFrom: -1, dropNoAnim: false });
      }, 580);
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
      // 先记「从哪一栏出发」：当前页马上被 switchTab 换掉，
      // 水滴的左右滑动在目标页的 tab bar 上播（目标页 onShow → selectTab 取走起点）
      tabTransition.mark(Number(this.data.selected), idx);
      this.setData({ selected: idx });
      wx.switchTab({ url: item.pagePath });
    }
  }
});
