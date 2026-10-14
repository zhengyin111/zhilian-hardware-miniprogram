// cloudfunctions/quotation/index.js
// 报价单：购物车内容可「存为报价单」（带项目名称备注），之后可直接提交为订单。
// 与 pages/quote/generate（图片版报价单文档）互不影响，本集合为 quotations。
// 结构：{ _openid, note, items:[{productId,model,unit,quantity,unitPrice}],
//         total, status:'draft'|'ordered', orderId, orderNo, createdAt, orderedAt }
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const MAX_QUOTES = 50;

function clean(s, n) { return String(s == null ? '' : s).trim().slice(0, n || 120); }

// 报价单 items 快照字段。报价单现在要「放回购物车」继续编辑（购物车即编辑器），
// 图片/参数/品牌/类别/三档价不再是可砍的装饰字段——缺了它们，购物车里就是一行干巴巴的型号。
// 价目字段缺失时存 null（不伪造 unitPrice），购物车页 fillPrices 会回源商品库补齐。
function snapItem(i) {
  return {
    productId: i.productId, model: i.model || '', brand: i.brand || '',
    categoryId: i.categoryId || '', categoryName: i.categoryName || '',
    summary: i.summary || '', unit: i.unit || '',
    quantity: Number(i.quantity) || 0, unitPrice: Number(i.unitPrice) || 0,
    retailPrice: i.retailPrice != null ? i.retailPrice : null,
    wholesalePrice: i.wholesalePrice != null ? i.wholesalePrice : null,
    dealerPrice: i.dealerPrice != null ? i.dealerPrice : null,
    params: Array.isArray(i.params) ? i.params.slice(0, 8) : [],
    image: i.image || ''
  };
}

async function isAdminOpenid(openid) {
  try {
    const u = (await db.collection('users').where({ _openid: openid }).get()).data[0];
    return !!(u && u.role === 'admin');
  } catch (e) { return false; }
}

async function ensureCollection(name) {
  try { await db.createCollection(name); } catch (e) { /* 已存在 */ }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  const ev = event || {};
  const col = db.collection('quotations');
  await ensureCollection('quotations');

  try {
    switch (ev.action) {
      case 'save': {
        const note = clean(ev.note, 80);
        if (!note) return { success: false, errMsg: '请填写项目名称（备注）' };
        const items = Array.isArray(ev.items) ? ev.items : [];
        if (!items.length) return { success: false, errMsg: '购物车为空，没有可保存的商品' };
        const cnt = await col.where({ _openid: OPENID, status: 'draft' }).count();
        if ((cnt.total || 0) >= MAX_QUOTES) return { success: false, errMsg: '未提交的报价单最多 ' + MAX_QUOTES + ' 条，请先清理' };
        const total = items.reduce(function (s, i) { return s + (Number(i.unitPrice) || 0) * (Number(i.quantity) || 0); }, 0);
        const res = await col.add({ data: {
          _openid: OPENID,
          note: note,
          items: items.map(snapItem).filter(function (i) { return i.quantity > 0; }),
          total: Math.round(total * 100) / 100,
          status: 'draft',
          orderId: '', orderNo: '',
          createdAt: db.serverDate(), updatedAt: db.serverDate()
        }});
        return { success: true, id: res._id };
      }
      case 'list': {
        const admin = await isAdminOpenid(OPENID);
        const where = (admin && ev.all) ? {} : { _openid: OPENID };
        const LIMIT = 100;
        let list = [];
        for (let skip = 0; skip <= 10000; skip += LIMIT) {
          const r = await col.where(where).orderBy('createdAt', 'desc').skip(skip).limit(LIMIT).get();
          list = list.concat(r.data || []);
          if ((r.data || []).length < LIMIT) break;
        }
        // 管理员看全部时带出归属人资料
        if (admin && ev.all) {
          const opens = list.map(q => q._openid).filter((v, i, a) => v && a.indexOf(v) === i);
          let umap = {};
          if (opens.length) {
            try {
              const us = await db.collection('users').where({ _openid: _.in(opens) }).get();
              (us.data || []).forEach(u => { umap[u._openid] = (u.company || '') + (u.realName ? ' · ' + u.realName : ''); });
            } catch (e) {}
          }
          list.forEach(q => { q.ownerText = umap[q._openid] || '未注册用户'; });
        }
        return { success: true, list: list, all: !!(admin && ev.all) };
      }
      // 单条详情：本人或管理员可读；editable 告诉前端能否编辑（本人 + 未提交订单）。
      // 对外分享：非本人请求时若带 share:true，降级返回「对外摘要」——仅零售价口径，
      // 绝不带成本价/经销商价/_openid（报价单经微信转发给客户后，客户打开预览就走这条路）。
      // ⚠️ doc().get() 对不存在的文档会抛异常，这里统一走 where 查询（查不到返回空数组），避免异常裸奔。
      case 'get': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const q = (await col.where({ _id: ev.id }).get()).data[0];
        if (!q) return { success: false, errMsg: '报价单不存在' };
        const owner = q._openid === OPENID;
        if (!owner && !(await isAdminOpenid(OPENID))) {
          if (!ev.share) return { success: false, errMsg: '无权查看该报价单' };
          return { success: true, share: true, quote: {
            _id: q._id, note: q.note, status: q.status, createdAt: q.createdAt,
            items: (q.items || []).map(function (i) {
              return {
                productId: i.productId, model: i.model, brand: i.brand || '',
                categoryName: i.categoryName || '', summary: i.summary || '', unit: i.unit || '',
                quantity: i.quantity,
                unitPrice: i.retailPrice != null ? i.retailPrice : (Number(i.unitPrice) || 0)
              };
            })
          }};
        }
        return { success: true, quote: q, editable: owner && q.status !== 'ordered' };
      }
      // 编辑保存：仅本人、且未提交订单的草稿可改。数量为 0 的行视为移除。
      // 单价不在详情页开放编辑——提交订单时服务端按权限重新计价，改快照价只会误导。
      case 'update': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const q = (await col.where({ _id: ev.id, _openid: OPENID }).get()).data[0];
        if (!q) return { success: false, errMsg: '报价单不存在或无权修改' };
        if (q.status === 'ordered') return { success: false, errMsg: '已提交订单的报价单不能再编辑' };
        const note = clean(ev.note, 80);
        if (!note) return { success: false, errMsg: '请填写项目名称（备注）' };
        const items = (Array.isArray(ev.items) ? ev.items : [])
          .map(snapItem)
          .filter(function (i) { return i.quantity > 0; });
        if (!items.length) return { success: false, errMsg: '至少保留一件商品（数量为 0 的行会被移除）' };
        const total = items.reduce(function (s, i) { return s + i.unitPrice * i.quantity; }, 0);
        await col.doc(ev.id).update({ data: {
          note: note, items: items, total: Math.round(total * 100) / 100, updatedAt: db.serverDate()
        }});
        return { success: true, total: Math.round(total * 100) / 100, count: items.length };
      }
      // 购物车（报价单编辑态）里直接「提交订单」后，由 confirm 页回调这里把该报价单
      // 标记为已转订单——否则它会永远停在「待提交」，且内容与实际订单脱节。幂等。
      case 'markOrdered': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const q = (await col.where({ _id: ev.id, _openid: OPENID }).get()).data[0];
        if (!q) return { success: false, errMsg: '报价单不存在或无权操作' };
        if (q.status === 'ordered') return { success: true };
        await col.doc(ev.id).update({ data: {
          status: 'ordered', orderId: ev.orderId || '', orderNo: ev.orderNo || '',
          orderedAt: db.serverDate(), updatedAt: db.serverDate()
        }});
        return { success: true };
      }
      case 'remove': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const st = await col.where({ _id: ev.id, _openid: OPENID }).remove();
        if (!(st.stats && st.stats.removed)) return { success: false, errMsg: '报价单不存在或无权删除' };
        return { success: true };
      }
      // 报价单 → 订单：复用 createOrder 主流程（服务端按授权重算价、自动 ERP 开单与通知）。
      // 只允许本人提交自己的报价单；已提交过的不能再提（避免重复下单）。
      case 'toOrder': {
        if (!ev.id) return { success: false, errMsg: '缺少报价单 id' };
        const q = (await col.where({ _id: ev.id, _openid: OPENID }).get()).data[0];
        if (!q) return { success: false, errMsg: '报价单不存在或无权操作' };
        if (q.status === 'ordered') return { success: false, errMsg: '该报价单已提交过订单（' + (q.orderNo || '') + '），请勿重复提交' };
        if (!q.items || !q.items.length) return { success: false, errMsg: '报价单内没有商品' };
        // 经 cloud.callFunction 调用 createOrder 时，内层 getWXContext().OPENID 为空，
        // 必须透传真实下单人 OPENID，否则 createOrder 按空 OPENID 查用户会抛「查询参数值不能均为 undefined」。
        const r = await cloud.callFunction({ name: 'createOrder', data: { items: q.items, shipTo: ev.shipTo || null, _callerOpenid: OPENID } });
        const rr = (r && r.result) || {};
        if (!rr.success) return { success: false, errMsg: rr.errMsg || '提交订单失败' };
        await col.doc(ev.id).update({ data: {
          status: 'ordered', orderId: rr.orderId, orderNo: rr.orderNo,
          orderedAt: db.serverDate(), updatedAt: db.serverDate()
        }});
        return { success: true, orderId: rr.orderId, orderNo: rr.orderNo };
      }
      default:
        return { success: false, errMsg: '未知 action：' + (ev.action || '(空)') };
    }
  } catch (e) {
    return { success: false, errMsg: String((e && e.message) || e) };
  }
};
