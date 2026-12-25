// services/user.js
const { callFunction } = require('../utils/cloud');

// 工程商认证：公司名称 / 姓名 / 联系电话（资质附件选填）。后端云函数为 applyPriceAuth。
async function applyCert({ company, name, phone, remark }) {
  return callFunction('applyPriceAuth', { company, name, phone, remark });
}

// 拉取个人档案（角色 + 授权状态）
async function getProfile() {
  return callFunction('login');
}

// 管理员：列出用户与授权状态
async function adminGetUsers() {
  return callFunction('adminGetUsers', {});
}

// 管理员：按品牌放通权限
// params: { openid, role, wholesale, dealerBrands }
async function adminSetPerm({ openid, role, wholesale, dealerBrands, showStock, isSuper }) {
  // v1.6.11：支持超管开关 isSuper（仅超管可调）
  const data = { openid, role, wholesale, dealerBrands, showStock };
  if (isSuper !== undefined) data.isSuper = isSuper;
  return callFunction('adminSetPerm', data);
}

// v1.6.11 补：超管自举 / 恢复（仅当系统里一个超管都没登记时允许；认领后立刻写入 platformSuper 名单）

// 管理员：审核工程商认证（通过 / 驳回）
// params: { openid, decision: 'approve' | 'reject', role, dealerBrands, showStock }
//   通过时可以**一次把身份定下来**（决策在审核面板里做）：
//   role = visitor（访客/零售价）/ wholesaler（工程商/成本价）/ dealer（经销商/按品牌）；
//   dealerBrands 仅经销商有效；showStock = 能否查看库存（有货/无货）。
//   不传 role 时云端按旧口径给 wholesaler，老调用不受影响。
async function reviewCert({ openid, decision, role, dealerBrands, showStock }) {
  return callFunction('reviewCert', { openid, decision, role, dealerBrands, showStock });
}

// 自助开通管理员：输入开通码
async function claimAdmin(code) {
  return callFunction('claimAdmin', { code });
}

// 保存用户资料（头像 fileID + 昵称 + 公司名 + 姓名），完成注册或资料编辑。
// hideDealerPrice 选填：账号级「隐藏经销商价」偏好；不传表示本次不改动该字段。
async function saveProfile({ avatarUrl, nickName, company, realName, hideDealerPrice }) {
  const payload = { avatarUrl, nickName, company, realName };
  if (typeof hideDealerPrice === 'boolean') payload.hideDealerPrice = hideDealerPrice;
  return callFunction('saveProfile', payload);
}

// 手机号快速验证：用 <button open-type="getPhoneNumber"> 回调的 code 换取真实手机号，
// 云端落库 users.phone 并顺带完成注册（后台客户管理可直接看到，便于联系）。
// 昵称 / 头像选填——只补手机号时可不传。
async function bindPhone({ code, nickName, avatarUrl }) {
  return callFunction('getPhone', { code, nickName, avatarUrl });
}

module.exports = { applyCert, getProfile, adminGetUsers, adminSetPerm, claimAdmin, saveProfile, bindPhone, reviewCert };
