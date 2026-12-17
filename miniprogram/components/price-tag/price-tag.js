// components/price-tag/price-tag.js
const { priceForRole, isLowestPriceHidden } = require('../../utils/auth');

Component({
  properties: {
    product: { type: Object, value: {} },
    // display: 详情/列表展示；order: 仅高亮下单默认价
    mode: { type: String, value: 'display' }
  },
  data: {
    rows: []
  },
  observers: {
    'product, mode': function (p, mode) {
      if (!p || !p.retailPrice) { this.setData({ rows: [] }); return; }
      const pr = priceForRole(p);
      // 列出当前账号权限内的全部价档：零售价（公开）+ 成本价（认证后）+ 经销商价（按品牌放通 / 管理员直通）
      // 零售价永不藏；勾选隐藏时按身份藏掉可见最低价档（工程商藏成本价 / 经销商·管理员藏经销价）。
      // 下单流程不经过本组件，默认价仍由 priceForRole 的真实最低档决定，不受影响。
      const rows = [{ label: '零售价', value: '¥' + pr.retail, tier: 'retail' }];
      if (pr.cost != null && !isLowestPriceHidden(p, 'b2b')) rows.push({ label: '成本价', value: '¥' + pr.cost, tier: 'b2b' });
      if (pr.dealer != null && !isLowestPriceHidden(p, 'dealer')) rows.push({ label: '经销商价', value: '¥' + pr.dealer, tier: 'dealer' });
      if (mode === 'order') {
        const orderRow = rows.find(r => r.label === pr.orderLabel);
        rows.forEach(r => (r.active = orderRow && r.label === orderRow.label));
      }
      this.setData({ rows });
    }
  }
});
