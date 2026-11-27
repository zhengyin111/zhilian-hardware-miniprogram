// pages/admin/services/customerMatch.js
// 客户管理页的「搜索框」关键词匹配（纯函数，无 wx 依赖，守门脚本可直接 require 单测）。
//
// ⚠️ 位置：放**分包**（pages/admin/services），不放主包 utils。
//    只被分包页面引用、却留在主包里的 JS，微信代码质量扫描会判「主包内使用了主包未使用的文件」，
//    上传/提审报告里直接标红。分包可以引用主包，主包不能引用分包，所以这类工具只能住分包。
//
// 🚨 事故（2026-11-26）：管理员在客户管理搜索「安阳」，切到「待认证 1」分栏，
//    列表却是空的 —— 那个人怎么都找不到。
//    原因：待认证的人的注册资料（company/name/phone）常常是空的（只登录过、没填资料），
//    公司和姓名只写在**认证申请**里（certApply.company / name / phone）。
//    旧的匹配字段只有 company/name/phone/nick/erpName/remarks/displayName，
//    不含认证申请 → 拿认证申请上的公司名去搜，永远搜不到自己刚看见的那个「待认证」。
//
// 口径：能想到这个人的任何一条信息都要能搜到 —— 注册资料、认证申请、档案名/别名/地址、ERP 名。

// 参与匹配的字段（改这里就等于改搜索范围；守门会拿真实函数跑一遍，不靠正则猜）
const CUSTOMER_KW_FIELDS = [
  'company', 'name', 'phone', 'nick',
  'erpName', 'erpCode', 'remarks', 'displayName',
  'alias', 'address',
  // 认证申请（待认证/已认证的人，资料往往只在这里）
  'certCompany', 'certName', 'certPhone', 'certRemark'
];

// 返回关键词命中的「片段说明」，给空态提示用（可选）。
// 简单起见就返回 bool：调用方需要的是「有没有命中」。
function customerMatchKeyword(row, kw) {
  const k = String(kw == null ? '' : kw).trim().toLowerCase();
  if (!k) return true; // 空关键词 = 全通过（绝不能因为没填就过滤掉人）
  if (!row) return false;
  let hay = '';
  for (let i = 0; i < CUSTOMER_KW_FIELDS.length; i++) {
    const v = row[CUSTOMER_KW_FIELDS[i]];
    if (v) hay += String(v);
    hay += '\u0001'; // 分隔符：防止「张三138」跨字段拼出假命中
  }
  return hay.toLowerCase().indexOf(k) >= 0;
}

module.exports = { customerMatchKeyword, CUSTOMER_KW_FIELDS };
