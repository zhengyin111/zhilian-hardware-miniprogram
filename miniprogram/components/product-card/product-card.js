// components/product-card/product-card.js
const { priceForRole, isLowestPriceHidden } = require('../../utils/auth');
const { changeCartQty, getQty, setCartQty } = require('../../utils/cart');

// 库存展示分级：0 缺货（红）/ 1~9 偏低（橙）/ ≥10 充足（绿）/ 未取到（灰）
// 分级而不是只显示数字：老板扫一眼就知道哪几款要补货，不用逐个读数字。
// ⚠️ 已加购数量必须参与判定：库存 100 但购物车已加 120 件，一样是「不够」，
//    只看 ERP 库存会把真正发不出的单显示成绿色充足。
function stockLevelOf(q, inCart) {
  if (q == null) return 'unknown';
  if (q <= 0) return 'out';
  const need = Number(inCart) || 0;
  if (need > q) return 'out';      // 已加购量超过现有库存
  if (q < 10) return 'low';
  return 'ok';
}

// 大数字压缩显示：12345 → 1.2万。库存上万时「12345」会把型号挤没。
function stockTextOf(q) {
  if (q == null) return '—';
  const n = Number(q) || 0;
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}

Component({
  properties: {
    product: { type: Object, value: {} },
    // 页面每次显示时变化，用来重算购物车数量（商品本身没有变化时不会触发重渲染）
    qtyNonce: { type: Number, value: 0 },
    // 库存标记是否展示：只有管理员关心库存（普通访客看到会误以为「只有这些货」）
    showStock: { type: Boolean, value: false },
    // 库存正在取：显示「···」而不是留空，避免"没库存"和"没取到"两种情况长得一样
    stockLoading: { type: Boolean, value: false }
  },
  data: {
    retail: null,
    cost: null,
    dealer: null,
    unit: '',
    cartQty: 0,
    // v1.5.127：整卡缩小只由 .pc-top 的按压驱动（点加号/减号/价格区不缩小，见 wxml 顶部注释）
    cardPressed: false,
    stockVisible: false,
    stockText: '',
    stockLevel: 'unknown'
  },
  observers: {
    'product, qtyNonce': function (p) {
      if (!p || !p.retailPrice) return;
      const pr = priceForRole(p);
      // 仅列出当前账号权限内的价档：零售（绿）/ 成本（黄）/ 经销商（红）
      // 可见最低价 = 默认下单价，加「默认」角标
      const mk = function (tier, label) {
        const t = (pr.tiers || []).find(function (x) { return x.tier === tier; });
        if (!t) return null;
        return { label: label || t.label, value: '¥' + t.value, tier: tier, active: tier === pr.orderTier };
      };
      // 「隐藏成本价格」：按身份藏掉可见最低价档——工程商藏成本价、经销商/管理员藏经销价；
      // 零售价永不藏。priceForRole 内部三档仍照常算，下单默认价（开单）完全不受影响。
      const retail = mk('retail', '零售价');
      const cost = !isLowestPriceHidden(p, 'b2b') ? mk('b2b', '成本价') : null;
      const dealer = !isLowestPriceHidden(p, 'dealer') ? mk('dealer', '经销商价') : null;
      const ds = (p.unit || '');
      const key = p.id + '_' + ds;
      // 🚨 商品卡只显示「参数」（一句话，p.summary），**不再拼详细参数**：
      //    详细参数条目多、字又密，挤在同一行既看不清也把价格区顶下去；
      //    要看完整规格进商品详情页的「详细参数」。
      this.setData({
        retail: retail, cost: cost, dealer: dealer, unit: ds,
        cartQty: getQty(key)
      });
      this.applyStock();
    },

    // 库存展示逻辑独立成一个方法：库存是异步补齐的，
    // 单独一个 observer 会让「先渲染列表、后到库存」时容易漏更新，这里显式调用更可控。
    'product.stock, product.stockMapped, showStock, stockLoading': function () {
      this.applyStock();
    }
  },
  methods: {
    // 库存展示的单一出口：谁触发都走这里，避免各处各写一份判断导致状态不一致
    // 需求4 配色口径：
    //   未映射（stockMapped===false）→ 红色「未映射」（代表无法拉取库存）
    //   已映射 + 数字>0             → 绿色（显示数量）
    //   已映射 + 数字==0            → 黄色
    //   已映射 + 数字缺失（没刷新）  → 灰「—」
    //   还没拿到映射信息（加载中）    → 灰「···」
    applyStock() {
      const p = this.properties.product;
      const show = !!this.properties.showStock;
      if (!show) {
        if (this.data.stockVisible) this.setData({ stockVisible: false, stockText: '', stockLevel: 'unknown' });
        return;
      }
      const mapped = (p && p.stockMapped === true);
      const unmapped = (p && p.stockMapped === false);
      const q = (p && p.stock != null) ? Number(p.stock) : null;
      if (unmapped) {
        // 明确未映射：红色，代表无法拉取库存
        this.setData({ stockVisible: true, stockText: '未映射', stockLevel: 'unmapped' });
        return;
      }
      if (!mapped) {
        // 还没拿到映射信息（加载中 / 首屏）：灰「···」，绝不乱标红
        this.setData({ stockVisible: !!this.properties.stockLoading, stockText: '···', stockLevel: 'unknown' });
        return;
      }
      if (q == null) {
        // 已映射但快照还没刷到数字：灰「—」，不假装充足也不假装缺货
        this.setData({ stockVisible: true, stockText: '—', stockLevel: 'unknown' });
        return;
      }
      // 已映射 + 有数字：>0 绿，==0 黄
      this.setData({
        stockVisible: true,
        stockText: stockTextOf(q),
        stockLevel: q > 0 ? 'ok' : 'zero'
      });
    },
    // ── 整卡按压缩小（v1.5.127）──
    // 只在 .pc-top（真正会跳商品详情的区域）上按下时触发；价格区/加号/减号不绑定这些事件，
    // 所以点它们卡片保持原样。手指按下后纵向滑动滚动列表（位移 > 10px）或 touchcancel 立刻还原，
    // 避免卡片缩着不弹回来。
    onPressStart(e) {
      const t = (e.touches && e.touches[0]) || null;
      if (!t) return;
      this._pressAt = { x: t.clientX, y: t.clientY };
      if (!this.data.cardPressed) this.setData({ cardPressed: true });
    },
    onPressMove(e) {
      if (!this.data.cardPressed) return;
      const t = (e.touches && e.touches[0]) || null;
      const s = this._pressAt;
      if (!t || !s) return;
      if (Math.abs(t.clientX - s.x) > 10 || Math.abs(t.clientY - s.y) > 10) {
        this._pressAt = null;
        this.setData({ cardPressed: false });
      }
    },
    onPressEnd() {
      this._pressAt = null;
      if (this.data.cardPressed) this.setData({ cardPressed: false });
    },
    // ⚠️ 事件名必须是 open，绝不能叫 tap：
    //    页面在组件标签上写 bind:tap 时，组件内部的**原生** tap 也会冒泡穿过组件边界
    //    被同一个 bind:tap 再接一次，而那次 e.detail 只有 {x,y}、没有 id
    //    → 二次跳转成 id=undefined 的空详情页（表现：先跳详情显示「商品不存在」，
    //      返回一次才看到正常的；点无处理器的空白区则直接跳空页）。
    onTap() {
      const p = this.properties.product || {};
      const id = p.id || (this.data.product && this.data.product.id);
      if (!id) return;   // 拿不到 id 宁可不跳，也不要跳一个「商品不存在」的页
      this.triggerEvent('open', { id: id });
    },
    // 价格区点击拦截：挂在 .pc-bottom 整块上（不是只挂两行价格），
    // 连两行之间的缝隙与上下 padding 一起兜住，红框内怎么点都不会跳详情。
    // 步进器 / 加减按钮各有自己的 catchtap 处理动作，内层先接住，不受影响。
    onPriceTap() {},
    onAdd() {
      const p = this.properties.product;
      const q = changeCartQty(p, 1);
      // 购物车数量变化会影响库存告警等级（加购量超库存要变红），必须重算而不是只改数字
      this.setData({ cartQty: q }, this.applyStock.bind(this));
      wx.showToast({ title: '已加入购物车', icon: 'none' });
      // 通知宿主页刷新底部玻璃 Tab Bar 的购物车角标
      this.triggerEvent('cartchange', { qty: q });
    },
    onMinus() {
      const p = this.properties.product;
      const q = changeCartQty(p, -1);
      this.setData({ cartQty: q }, this.applyStock.bind(this));
      this.triggerEvent('cartchange', { qty: q });
    },
    // 中间数字点击/失焦直接编辑数量：输入即按用户填写值设定（最小 1，避免误删）
    onQtyCommit(e) {
      const p = this.properties.product;
      const q = setCartQty(p, e.detail.value);
      this.setData({ cartQty: q }, this.applyStock.bind(this));
      this.triggerEvent('cartchange', { qty: q });
    }
  }
});
