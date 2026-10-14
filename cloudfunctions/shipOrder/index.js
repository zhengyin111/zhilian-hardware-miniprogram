// cloudfunctions/shipOrder/index.js
// 管理员发货：更新订单状态为 shipped，保存发货单云存储 fileID 与物流单号
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

exports.main = async (event) => {
  const { orderId, imageFileID, shippingNo } = event;
  if (!orderId) return { success: false, errMsg: '缺 orderId' };
  await db.collection('orders').doc(orderId).update({
    data: {
      status: 'shipped',
      shipImage: imageFileID || '',
      shippingNo: shippingNo || '',
      shippedAt: db.serverDate()
    }
  });
  return { success: true };
};
