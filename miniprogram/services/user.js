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
async function adminSetPerm({ openid, role, wholesale, dealerBrands }) {
  return callFunction('adminSetPerm', { openid, role, wholesale, dealerBrands });
}

// 自助开通管理员：输入开通码
async function claimAdmin(code) {
  return callFunction('claimAdmin', { code });
}

// 保存用户资料（头像 fileID + 昵称 + 公司名 + 姓名），完成注册或资料编辑
async function saveProfile({ avatarUrl, nickName, company, realName }) {
  return callFunction('saveProfile', { avatarUrl, nickName, company, realName });
}

// 手机号快速验证：用 <button open-type="getPhoneNumber"> 回调的 code 换取真实手机号，
// 云端落库 users.phone 并顺带完成注册（后台客户管理可直接看到，便于联系）。
// 昵称 / 头像选填——只补手机号时可不传。
async function bindPhone({ code, nickName, avatarUrl }) {
  return callFunction('getPhone', { code, nickName, avatarUrl });
}

module.exports = { applyCert, getProfile, adminGetUsers, adminSetPerm, claimAdmin, saveProfile, bindPhone };
