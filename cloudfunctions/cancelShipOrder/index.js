// cloudfunctions/cancelShipOrder/index.js
// 管理员取消发货：把订单从 shipped 回退到 pending，清空发货单照片与物流单号。
//
// 背景：发货是小程序侧的本地状态（云数据库），**不调用 ERP 出库接口**，
//   所以取消发货只是撤销本地发货记录，不会改变管家婆里的任何单据。
//   它与「开单到ERP」是两个独立维度：可以「已开单但待发货」，也可以「已发货后取消发货」。
//
// 权限与约束（必须在云端拦，前端按钮只是体验层门禁，不可信）：
//   - 仅管理员可操作；
//   - 只有 status==='shipped' 可取消；已收货（received）货已到客户手上，不能再取消；
//   - 待发货（pending）本来就没收货，无需取消。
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
  if (!isAdmin) return { success: false, errMsg: '无权限（仅管理员）', reason: 'notAdmin' };

  // ⚠️ doc().get() 对不存在的文档是**抛异常**而不是返回 null，必须翻译成人话。
  let order = null;
  try {
    const r = await db.collection('orders').doc(orderId).get();
    order = r && r.data;
  } catch (e) {
    return { success: false, errMsg: '订单不存在或已被删除' };
  }
  if (!order) return { success: false, errMsg: '订单不存在或已被删除' };

  const status = order.status || '';
  if (status === 'received') {
    return { success: false, errMsg: '订单已收货，不能取消发货', reason: 'received' };
  }
  if (status !== 'shipped') {
    return { success: false, errMsg: '该订单尚未发货，无需取消', reason: 'notShipped' };
  }

  try {
    await db.collection('orders').doc(orderId).update({
      data: {
        status: 'pending',
        shipImage: '',
        shippingNo: '',
        shippedAt: null
      }
    });
  } catch (e) {
    return { success: false, errMsg: '取消发货失败：' + (e.message || '数据库错误') };
  }
  return { success: true, orderId: orderId, orderNo: order.orderNo || '' };
};
