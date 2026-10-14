// components/price-tag/price-tag.js
const { priceForRole } = require('../../utils/auth');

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
      const rows = [{ label: '零售价', value: '¥' + pr.retail, tier: 'retail' }];
      if (pr.cost != null) rows.push({ label: '成本价', value: '¥' + pr.cost, tier: 'b2b' });
      if (pr.dealer != null) rows.push({ label: '经销商价', value: '¥' + pr.dealer, tier: 'dealer' });
      if (mode === 'order') {
        const orderRow = rows.find(r => r.label === pr.orderLabel);
        rows.forEach(r => (r.active = orderRow && r.label === orderRow.label));
      }
      this.setData({ rows });
    }
  }
});
