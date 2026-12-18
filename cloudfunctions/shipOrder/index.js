// cloudfunctions/shipOrder/index.js
// 管理员发货：更新订单状态为 shipped，保存发货单云存储 fileID 与物流单号
//
// 🚨 2026-11-03 安全修复（审计第 1 条）：本函数原来**完全不校验调用者** ——
//    任何登录用户都能把任意订单改成「已发货」并塞进任意物流单号，
//    等于把发货状态交给全站用户改。现在入口先判管理员，判不过直接返回、绝不写库。
//    判据与 login / claimAdmin 同口径（白名单 ∪ users 双主键取最高角色），
//    否则会出现「登录是管理员、发货说无权限」的两套身份。判定实现见同目录 _guard.js。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const isAdminOpenid = require('./_guard')(db, { allowCompanyAdmin: true });

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未登录' };
  if (!(await isAdminOpenid(OPENID))) return { success: false, errMsg: '无权限（仅管理员）' };

  const { orderId, imageFileID, shippingNo } = event || {};
  if (!orderId) return { success: false, errMsg: '缺 orderId' };
  // 单号与 fileID 长度收口：这两个值会显示在订单详情/发货单上，超长会把布局撑破
  const shipNo = String(shippingNo || '').trim().slice(0, 60);
  const imgId = String(imageFileID || '').trim().slice(0, 300);

  try {
    const st = await db.collection('orders').doc(orderId).update({
      data: {
        status: 'shipped',
        shipImage: imgId,
        shippingNo: shipNo,
        shippedAt: db.serverDate()
      }
    });
    // 🚨 stats.updated 是 nModified：订单不存在时返回 0 且不报错，
    //    只回 success 会让管理员以为发货成功（表现为「发了但列表没变」）。
    if (!(st && st.stats && st.stats.updated)) return { success: false, errMsg: '订单不存在或未发生变更' };
    // 写后回读：以库里真实值为准，绝不假报成功
    const back = await db.collection('orders').doc(orderId).get().catch(() => null);
    const doc = back && back.data;
    if (!doc || doc.status !== 'shipped') return { success: false, errMsg: '写入未生效，请重试' };
    return { success: true, status: doc.status, shippingNo: doc.shippingNo || '' };
  } catch (e) {
    console.error('[shipOrder] 发货失败', e);
    return { success: false, errMsg: '发货失败：' + ((e && e.message) || '未知错误') };
  }
};
