// pages/admin/services/notify.js
// 管理员通知设置：读取 / 保存配置、记录订阅授权、发送测试推送。
// 🚨 只被 admin 分包用（pages/admin/notify）：必须留在分包内，
//    否则主包会多出一个「主包未使用的 JS 文件」（代码质量扫描 未通过）。
const { callFunction } = require('../../../utils/cloud');

// 读取当前通知配置（含「我」剩余的微信订阅额度）
async function notifyGet() {
  return callFunction('notifyAdmin', { action: 'get' });
}

// 保存配置片段：{ wecomWebhook } / { tmplId } / { miniprogramState }
async function notifySave(patch) {
  return callFunction('notifyAdmin', Object.assign({ action: 'save' }, patch));
}

// 前端已拿到订阅授权后，向服务端登记一次额度
async function notifySubscribe() {
  return callFunction('notifyAdmin', { action: 'subscribe' });
}

// 发一条测试推送，验证配置是否真的能收到
async function notifyTest(orderId) {
  return callFunction('notifyAdmin', { action: 'test', orderId: orderId || '' });
}

module.exports = { notifyGet, notifySave, notifySubscribe, notifyTest };
