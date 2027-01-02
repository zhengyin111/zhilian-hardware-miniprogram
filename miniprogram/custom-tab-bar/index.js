// custom-tab-bar —— iOS 27 液态玻璃底部 Tab Bar（v1.5.87 水滴滑块；v1.5.90 修切换时序；v1.6.2 四栏：产品 / AI配单 / 购物车 / 我的，图标在上文字在下）
// 为什么必须自建：原生 tabBar 不支持背景模糊，做不出「浮在内容上方的玻璃胶囊」。
// app.json 里 tabBar.custom=true 后，三个 tab 页的 onShow 都要调用：
//   const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
//   if (tb) tb.selectTab(N)                    （0 产品 / 1 AI配单 / 2 购物车 / 3 我的）
//
// v1.5.90 时序重做（用户反馈：选中框动画总比页面慢半拍；起点会先跳到别的栏）：
//   ① 选中态唯一真源是 utils/tab-transition 的 current()，不再信实例自己的 selected；
//   ② 过渡按「目标栏位」认领 claim(to)，别的 tab bar 实例抢不走，过期过渡直接作废；
//   ③ 动画在 attached() 首帧就开播（keyframes 0% = 旧栏位），不再等目标页 onShow → selectTab；
//   ④ 点击时不再把旧页实例的 selected 改成目标栏，避免旧页上先滑一下 / 留下错值。
//   selectTab() 保留为幂等对齐 + 兜底认领（正常路径动画早已开播，不会重播）。
//
// v1.5.91 再修（用户反馈：切首页延迟仍明显；会出现「动画没到位、选中先到位」）：
//   ⑤ 新增 lit（点亮栏位）+ 动画事件驱动：滑行期间旧栏位保持点亮，bindanimationend
//      （水滴 keyframes 真正播完）才把图标/文字切到新栏位 —— 点亮永远不跑在动画前面，
//      即使主线程卡了动画延迟收尾，JS 定时器也不再提前点亮（兜底定时器只负责兜底）。
//   ⑥ 离页即藏滑块：缓存页回显的第一帧，滑块按上次终位摆着 —— 看起来「选中框已经
//      在目标位、动画才跟过来」。现在 pageLifetimes.hide 里把滑块藏掉 + 清点亮态，
//      回页时由过渡认领唤出动画（0% = 旧栏位），绝不再先画终位。
//   ⑦ selectTab 里把 _tryStart（动画）提到角标计算之前，动画 setData 不再排在
//      角标/待办同步后面。首页 onShow 的加载重活也整体推迟一拍（见 pages/index）。
//
// v1.5.93 再修（用户反馈：水滴没到位，选中就先亮了）：
//   ⑧ 点亮事件加「滑行时长守卫」：水滴滑行 280ms，animationend 若在开播后 240ms 内到达，
//      必然不是「水滴滑完」（子元素液滴动画冒泡 / WebView 渲染卡顿时的异常回调），
//      直接忽略 —— 点亮永远不会早于水滴大半程。真实事件无论动画何时开播（晚开播晚结束）
//      都会在真正落位那一刻到达，守卫按开播时间戳计算，不误伤。
//   ⑨ 兜底点亮改从「渲染层真正开播」起算：定时器放进 setData 回调（回调触发 = 样式已
//      提交、keyframes 已开播）+400ms（280ms 滑行 + 120ms 余量）。旧版从 JS 时间起算
//      600ms，首页这类重渲染页面首帧卡顿会把动画开播拖晚，定时器跑到动画前面 → 提前亮。
//
// 角标同步（v1.5.87）：自定义 tabBar 下原生 wx.setTabBarBadge 不生效，
// 这里自己画角标 —— 实例创建先算一次，并订阅 utils/cart 的 onCartBadgeChange：
// 任何地方写了购物车（加购 / 改数量 / 清空 / 报价单回填）都会实时推最新件数，不再只靠切页刷新。
const cartUtil = require('../utils/cart');
// 三栏左右切换的状态：页面进场动画开关（暂关）+ 权威选中栏位 / 一次性过渡（见 utils/tab-transition.js）
const tabTransition = require('../utils/tab-transition');
// 「我的」待处理角标（订单待办 / 报价单草稿 / 认证待审）：待处理总数实时挂到「我的」Tab 上
const todos = require('../utils/todos');
// 主题（v1.5.111）：圣诞主题 = 雪花飘落层（盖全屏，不挡点击）+ dock 两侧圣诞树/圣诞老人
const themeUtil = require('../utils/theme');
// v1.5.136：单页面三栏 —— dock 点击不再 wx.switchTab，直接调宿主页内部切栏（无原生页面切换 → 无白闪）
const tabHost = require('../utils/tab-host');
// v1.5.127：首帧就带当前主题变量/圣诞开关（模块加载时求值）——
// 初始 data 留空会让选中页的 dock 在第一帧按默认日间玻璃渲染，暗色下先闪一下亮底。
const INIT_THEME_STYLE = themeUtil.pageStyle();
const INIT_THM = themeUtil.getTheme();
const INIT_XMAS = INIT_THM === 'christmas';
// v1.8.84：2027 新年主题（羊年）—— 金边 dock + 小羊/灯笼摆件（与圣诞同一套挂点，换一张图）
const INIT_NEWYEAR = INIT_THM === 'newyear';

// 顺序必须与 app.json tabBar.list 完全一致：[0]=产品 [1]=AI配单 [2]=购物车 [3]=我的
// v1.6.2：AI 配单入口放到 dock 栏「购物车和产品之间」（索引 1），原购物车 1→2、我的 2→3。
// 四栏图标统一实心剪影 PNG（未选中灰 / 选中蓝各一张）；v1.8.156 起 AI配单也用 PNG（tab-ai），
// 与其他三栏同风格同色值（灰 #8A8A93 / 蓝 #2563EB），不再有 CSS 特例。
const TABS = [
  {
    pagePath: '/pages/index/index',
    text: '产品',
    icon: '/assets/icons/tab-catalog.png',
    activeIcon: '/assets/icons/tab-catalog-active.png'
  },
  {
    pagePath: '/pages/ai/ai',
    text: 'AI配单',
    // v1.8.156：CSS 方块换成同风格星芒剪影 PNG（灰 #8A8A93 / 蓝 #2563EB 与其他三栏一致）
    icon: '/assets/icons/tab-ai.png',
    activeIcon: '/assets/icons/tab-ai-active.png'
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
    dropFrom: -1,      // 起点栏位（0/1/2；-1=无动画）—— CSS keyframes 的 from 位置
    dropNoAnim: false, // 临时关掉 transition（改由 keyframes 驱动）
    dropHidden: false, // 本页不在前台时藏掉滑块：缓存页回显不能先画上次终位（v1.5.91）
    xmas: INIT_XMAS,   // 圣诞主题（v1.5.111）：雪花层 + dock 圣诞树/圣诞老人
    newyear: INIT_NEWYEAR, // 2027 新年主题（v1.8.84）：金边 + 小羊/灯笼
    // 组件不在 page 树内，拿不到 <page-meta> 注入的全局变量；把整组主题变量内联到根节点
    themeStyle: INIT_THEME_STYLE,    // 夜间 / 日间 / 跟随系统 + 圣诞彩带都由它带进 dock
    lit: 0,            // 点亮栏位（图标/文字变蓝跟随它）：滑行中停在旧栏位，动画播完才切新栏位；-1=全灭
    list: TABS
  },
  lifetimes: {
    attached() {
      // 首帧就摆到「权威当前栏位」，并认领属于本页的过渡立刻开播：
      // 页面出现的同时水滴从旧栏位出发，不再等 onShow，也不会先跳到无关的栏位。
      const to = tabTransition.current();
      this._tryStart(to);
      // 主题（v1.5.113）：组件拿不到页面内联变量，直接把 pageStyle() 挂到根节点；
      // 设置页切换模式/主题时 dock 的玻璃、文字、彩带同步换装。
      const applyTheme = () => {
        const _th = themeUtil.getTheme();
        this.setData({
          xmas: _th === 'christmas',
          newyear: _th === 'newyear',
          themeStyle: themeUtil.pageStyle()
        });
      };
      applyTheme();
      this._offTheme = themeUtil.onChange(applyTheme);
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
      if (this._offTheme) { this._offTheme(); this._offTheme = null; }
      if (this._slideT1) { clearTimeout(this._slideT1); this._slideT1 = null; }
      if (this._slideT2) { clearTimeout(this._slideT2); this._slideT2 = null; }
    }
  },
  pageLifetimes: {
    // 每次页面显示都按当前购物车重算角标；缓存页的 tab bar 不会重跑 attached，在这里兜底认领过渡
    show() {
      this.refreshBadge();
      this.refreshTodoBadge();
      this._tryStart(tabTransition.current());
    },
    // 页面一旦离开前台就藏掉滑块 + 熄灭点亮态（v1.5.91）：
    // 缓存页下次回显的第一帧绝不能是「上次终位」——那正是「选中框先到位、动画才跟过来」的根源。
    // 回页时由 show → _tryStart 认领过渡重新唤出（0% = 旧栏位），无过渡则直接摆到权威栏位。
    hide() {
      if (this._slideT1) { clearTimeout(this._slideT1); this._slideT1 = null; }
      if (this._slideT2) { clearTimeout(this._slideT2); this._slideT2 = null; }
      this._animatingTo = -1;
      this.setData({ dropHidden: true, lit: -1 });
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

    // 本实例所属页面路径（getCurrentPages 栈顶即当前显示的页面）；用于按目标页认领过渡，防预加载页抢走
    _ownPath() {
      const pages = getCurrentPages();
      const p = pages && pages.length ? pages[pages.length - 1] : null;
      return p ? '/' + p.route : '';
    },

    // 幂等地「对齐选中态 + 认领一次过渡」：attached / pageLifetimes.show / selectTab 共用，绝不重播动画
    _tryStart(idx) {
      const to = Number(idx) || 0;
      tabTransition.setCurrent(to);
      if (this._animatingTo === to) return; // 本实例已经为这次切换开播了
      const tr = tabTransition.claim(to, this._ownPath());
      // 兼容旧版一次性起点（正常路径 claim 已清掉，takeStart 返回 -1）
      const legacy = tabTransition.takeStart();
      const from = tr ? tr.from : legacy;
      if (from >= 0 && from !== to) {
        this._slideFrom(from, to);
        return;
      }
      // 无过渡（冷启动 / 从子页返回 / 过渡已过期）：直接摆到权威栏位并亮出来
      if (Number(this.data.selected) !== to || this.data.lit !== to || this.data.dropHidden) {
        this.setData({ selected: to, lit: to, dropHidden: false });
      }
    },

    // 页面 onShow 调用：幂等对齐选中项 + 刷新角标；动画正常已在 attached/show 首帧开播。
    // v1.5.90：动画对齐放在最前面 —— 首页这类重渲染页面切进来时，水滴的 setData
    // 不再排在角标/待办同步后面，避免多等一帧。
    selectTab(idx) {
      idx = Number(idx) || 0;
      this._tryStart(idx);
      this.refreshBadge();
      // 每次进 tab 页都刷新一次待处理计数（内部 2 秒节流），「我的」角标保持实时
      todos.sync();
      this.refreshTodoBadge();
    },

    // 水滴滑动：一次 setData 带上起点/终点/方向，滑行由 CSS keyframes 驱动。
    // 点亮（lit）由 bindanimationend 驱动并带时长守卫（见 onDropLanded）：水滴滑完才算「到位」；
    // 兜底定时器在 setData 回调（渲染层开播）后才挂，从动画真正开播起算 400ms —— 绝不早亮。
    _slideFrom(from, to) {
      if (this._slideT1) { clearTimeout(this._slideT1); this._slideT1 = null; }
      if (this._slideT2) { clearTimeout(this._slideT2); this._slideT2 = null; }
      this._animatingTo = to;
      this._slideAt = Date.now(); // 开播（JS 侧）时间戳：onDropLanded 用它过滤提前到达的伪事件
      this.setData({
        selected: to,
        lit: from, // 滑行期间旧栏位保持点亮，水滴滑完才切到新栏位
        dropHidden: false,
        dropFrom: from,
        dropMoving: true,
        dropDir: to > from ? 'to-right' : 'to-left',
        dropNoAnim: true
      }, () => {
        // setData 回调 = 渲染层已提交本次样式、keyframes 此刻才真正开播。
        // 兜底从这里起算 400ms（280ms 滑行 + 120ms 余量）：animationend 丢失也不会早亮。
        // 旧版从 JS 时间起算 600ms：首页等重渲染页面首帧卡顿拖晚动画开播，定时器跑到动画前面。
        this._slideT1 = setTimeout(() => this._settle(to), 400);
      });
      // 极端兜底：setData 回调丢失（理论不会发生）也要在 900ms 内强制落位
      this._slideT2 = setTimeout(() => this._settle(to), 900);
    },

    // 水滴 keyframes（含内部液滴拉伸）播完：此刻才把点亮切到新栏位 —— 动画永远跑在选中前面。
    // 时长守卫：滑行 280ms，开播后 240ms 内到达的 animationend 一律是伪事件
    // （子元素液滴动画冒泡 / WebView 渲染卡顿时的异常回调），忽略，绝不能用它提前点亮。
    // 真实事件跟随动画实际结束时间（晚开播就晚到），按开播时间戳算守卫不会误伤。
    onDropLanded() {
      if (!(this._animatingTo >= 0)) return; // 已被兜底/上一次落位处理过
      if (Date.now() - (this._slideAt || 0) < 240) return; // 滑行未过大半程：伪事件，忽略
      this._settle(this._animatingTo);
    },

    // 落位：点亮切到目标栏 + 摘掉动画类（transform 回到内联的 selected 终位，视觉无跳变）
    _settle(to) {
      if (this._slideT2) { clearTimeout(this._slideT2); this._slideT2 = null; }
      this._animatingTo = -1;
      this.setData({ lit: to, dropMoving: false, dropFrom: -1, dropNoAnim: false });
    },

    onTabTap(e) {
      const idx = Number(e.currentTarget.dataset.index);
      const item = TABS[idx];
      if (!item) return;
      // v1.5.136：单页面三栏宿主下，唯一真实 tab 页就是 /pages/index/index ——
      // 不能再按「当前 route === item.pagePath」判断（否则点购物车/我的会被当成已在当前页）。
      // 真正当前栏位以 tabTransition.current()（权威选中栏位）为准。
      const from = tabTransition.current();
      if (from === idx) {
        tabTransition.setCurrent(idx);
        this.setData({ selected: idx, lit: idx });
        return;
      }
      tabTransition.mark(from, idx, tabHost.HOST_URL);
      try { themeUtil.applyNativeChrome(); } catch (e) {}
      const host = tabHost.hostPage();
      if (host) {
        // 已在单页面宿主里：只切内部视图（零原生跳转、零白闪）
        host.switchTabTo(item.pagePath);
        return;
      }
      // 兜底：当前不在宿主页（理论上不会出现，除非停在旧入口壳页）→ goTab 回宿主并定位目标栏
      tabHost.goTab(item.pagePath);
    }
  }
});
