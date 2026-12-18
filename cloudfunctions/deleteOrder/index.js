// cloudfunctions/deleteOrder/index.js
// 删除订单（用户删自己的、管理员删任意人的）。
//
// 🚨 硬规则：**已开单 / 已发货（含已收货）的订单不允许删除**。
//   理由：已开单的订单在管家婆里有一张真实单据，小程序侧删掉只会造成两边对不上账，
//   要删必须先在 ERP 里撤销单据（订单详情的「撤销开单」）；已发货的单据同理，
//   货已经发出，删掉等于把物流与收款凭证一起抹掉。
//   ⚠️ 这个校验**必须放在云端**：前端按钮可以做灰化提示，但小程序端一切输入都不可信，
//   只有服务端拦住才是真的拦住。
//
// 权限：管理员（白名单 / users.role==='admin'）可删任意订单；普通用户只能删 _openid 属于自己的。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

// 公司管理员（v1.5.99）：本人是某公司创建者，或被创建者列入该公司 admins 名单。
// 只放通管理后台（订单/商品/客户/ERP 对接），不改定价档位；dbClean 等系统级功能不放通。
async function isCompanyAdminOpenid(openid) {
  if (!openid) return false;
  try {
    const a = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
    if ((a.data || []).length > 0) return true;
    const b = await db.collection('customers').where({ admins: openid }).limit(1).get();
    return (b.data || []).length > 0;
  } catch (e) { return false; }
}
async function resolveIsAdmin(openid) {
  if (await isCompanyAdminOpenid(openid)) return true; // v1.5.99 公司管理员放通管理后台
  try {
    const res = await db.collection('config').doc('adminWhitelist').get();
    const doc = res.data && res.data[0];
    const list = (doc && doc.openids) || [];
    if (Array.isArray(list) && list.indexOf(openid) >= 0) return true;
  } catch (e) {
    // config 集合或 adminWhitelist 文档尚未创建：忽略，继续按 users.role 判定
  }
  try {
    const u = await db.collection('users').where({ _openid: openid }).get();
    return !!(u.data[0] && u.data[0].role === 'admin');
  } catch (e) {
    return false;
  }
}

exports.main = async (event) => {
  const orderId = (event && event.orderId) || '';
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未获取到 openid' };
  if (!orderId) return { success: false, errMsg: '缺 orderId' };

  const isAdmin = await resolveIsAdmin(OPENID);

  // ⚠️ doc().get() 对不存在的文档是**抛异常**而不是返回 null。
  // 不 try/catch 的话异常会一路冒到入口，前端只能看到 document.get:fail，
  // 表现为"点了没反应"。这里必须翻译成人话。
  let order = null;
  try {
    const r = await db.collection('orders').doc(orderId).get();
    order = r && r.data;
  } catch (e) {
    return { success: false, errMsg: '订单不存在或已被删除' };
  }
  if (!order) return { success: false, errMsg: '订单不存在或已被删除' };

  if (!isAdmin && order._openid !== OPENID) {
    return { success: false, errMsg: '只能删除自己的订单', reason: 'notOwner' };
  }

  // 已开单：ERP 侧已有真实单据，不能删
  if (order.erpStatus === 'synced' || order.erpBillNo) {
    return {
      success: false,
      errMsg: '已开单的订单不能删除，请先在订单详情撤销 ERP 单据',
      reason: 'billed',
      erpBillNo: order.erpBillNo || ''
    };
  }
  // 已发货 / 已收货：货已出库，不能删
  const status = order.status || '';
  if (status && status !== 'pending') {
    return {
      success: false,
      errMsg: status === 'received' ? '已收货的订单不能删除' : '已发货的订单不能删除',
      reason: 'shipped',
      status: status
    };
  }

  try {
    await db.collection('orders').doc(orderId).remove();
  } catch (e) {
    return { success: false, errMsg: '删除失败：' + (e.message || '数据库错误') };
  }

  // 取消订单通知（需求⑤）：删除成功后向企微 / 微信订阅推送「订单已取消」。
  // ⚠️ 改为「不阻塞返回」：不 await，避免 notifyAdmin（含订阅消息一次性额度）慢时拖垮删除接口。
  // notifyAdmin 在自身实例独立跑完；订单已删，快照全部取自删除前的 order 变量。
  try {
    // 客户名：ERP 客户名优先（需求②——推送统一抓 ERP 客户名，不用微信昵称），
    // 其次代客快照公司名，最后才回落下单人资料。
    let custName = '未填写';
    if (order.forCustomer && order.forCustomer.erpName) {
      custName = order.forCustomer.erpName;
    } else if (order.forCustomer && order.forCustomer.company) {
      custName = order.forCustomer.company;
    } else if (order._openid) {
      try {
        const uu = await db.collection('users').where({ _openid: order._openid }).get();
        const u = (uu.data || [])[0] || {};
        custName = u.company || u.realName || (u.userInfo && u.userInfo.nickName) || '未填写资料';
      } catch (e) { /* 忽略 */ }
    }
    cloud.callFunction({
      name: 'notifyAdmin',
      data: {
        action: 'pushOrderCancel',
        orderNo: order.orderNo || '',
        remark: String(order.remark || ''),
        items: order.items || [],
        customer: custName
      }
    }).catch(function (e) {
      console.error('[deleteOrder] 取消通知推送（异步）异常（不影响删除结果）：', e);
    });
  } catch (e) {
    console.error('[deleteOrder] 取消通知发起失败（不影响删除结果）：', e);
  }

  return { success: true, orderId: orderId, orderNo: order.orderNo || '' };
};
