// Claw/check-customer-search.js
// 🚨 防「明明有待认证，却怎么都找不到他」。
//
// 事故（2026-11-26）：管理员把搜索框留着「安阳」，顶部与分栏都显示「待认证 1」，
// 点进分栏却是空的 —— 那个人被搜索词挡在了列表外，界面上没有任何提示。
// 两个叠加原因：
//   ① 匹配字段不含认证申请（certApply.company/name/phone）—— 待认证的人注册资料常为空，
//      公司名只写在认证申请里，拿它去搜必然搜不到；
//   ② 分栏计数是全量口径、列表是「分栏 ∩ 关键词」口径，两个口径不一致却没有任何解释。
//
// 规则：
//   R1  关键词匹配 = utils/customerMatch 单一实现（页面不许再自写一份字段清单）
//   R2  认证申请里的公司/姓名/电话必须参与匹配
//   R3  列表因关键词为空时，必须说明「被挡了几条」并给一键清除搜索
//   R4  待认证徽标（全量口径）点进去必须清掉关键词，不能把人挡在外面
//   R5  云端关键词兜底搜索同样要查 certApply
//
// 运行：node Claw/check-customer-search.js
const fs = require('fs');
const path = require('path');
const { customerMatchKeyword, CUSTOMER_KW_FIELDS } = require('../miniprogram/pages/admin/services/customerMatch');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; failures.push(msg); console.log('  ✗ ' + msg); }
}

console.log('【R2 关键词匹配：认证申请字段必须能搜到】');
// 待认证用户的真实形态：只登录过，注册资料全空，资料只在 certApply 里
const pendingUser = {
  openid: 'o-pending', docId: 'd-pending',
  company: '', name: '', phone: '', nick: '', erpName: '', remarks: '',
  certCompany: '安阳鑫源网络工程有限公司',
  certName: '李建国',
  certPhone: '13903720000',
  certRemark: '做弱电工程，想开经销价',
  displayName: '安阳鑫源网络工程有限公司'
};
ok(customerMatchKeyword(pendingUser, '安阳') === true, 'T1 用认证申请的公司名「安阳」能搜到待认证的人');
ok(customerMatchKeyword(pendingUser, '鑫源') === true, 'T2 公司名片段能搜到');
ok(customerMatchKeyword(pendingUser, '李建国') === true, 'T3 认证申请里的姓名能搜到');
ok(customerMatchKeyword(pendingUser, '1390372') === true, 'T4 认证申请里的手机号片段能搜到');
ok(customerMatchKeyword(pendingUser, '弱电') === true, 'T5 认证备注能搜到（管理员常按备注找）');
ok(customerMatchKeyword(pendingUser, '郑州') === false, 'T6 不含的关键词不误命中');

console.log('\n【R1 匹配函数行为：边界】');
ok(customerMatchKeyword(pendingUser, '') === true, 'T7 空关键词=全通过（绝不过滤掉人）');
ok(customerMatchKeyword(pendingUser, '   ') === true, 'T8 纯空格=空关键词');
ok(customerMatchKeyword(pendingUser, '安阳鑫源') === true, 'T9 连续片段命中');
ok(customerMatchKeyword({ company: 'ABC' }, 'abc') === true, 'T10 大小写不敏感');
ok(customerMatchKeyword({}, '任何') === false, 'T11 全空行不误命中、不抛错');
ok(customerMatchKeyword(null, '任何') === false, 'T12 null 行不抛错');
ok(customerMatchKeyword({ company: '张三', phone: '1380000' }, '张三138') === false, 'T13 跨字段不拼出假命中');
ok(customerMatchKeyword({ alias: '安阳分部' }, '安阳') === true, 'T14 档案别名能搜到');
ok(CUSTOMER_KW_FIELDS.indexOf('certCompany') > -1 &&
  CUSTOMER_KW_FIELDS.indexOf('certName') > -1 &&
  CUSTOMER_KW_FIELDS.indexOf('certPhone') > -1, 'T15 字段清单显式含三个认证字段');

console.log('\n【R1 页面只认一份实现】');
const custJs = read('miniprogram/pages/admin/customers.js');
ok(/require\('\.\/services\/customerMatch'\)/.test(custJs), 'T16 页面引用分包内的 customerMatch');
ok(!require('fs').existsSync(path.resolve(__dirname, '..', 'miniprogram/utils/customerMatch.js')), 'T16b 主包 utils 里不再留这份文件（否则微信判「主包未使用」）');
ok(/customerMatchKeyword\(r, kw\)/.test(custJs), 'T17 applyFilter 走统一匹配函数');
ok(custJs.indexOf("(r.erpName || '') + (r.remarks || '')") === -1, 'T18 页面里旧的字段拼接已删除（不许两份清单并存）');
ok(/displayName:[\s\S]{0,200}u\.certApply\.company/.test(custJs), 'T19 卡片标题用认证公司名兜底（否则显示「（未填资料）」认不出人）');

console.log('\n【R3 空态必须解释「被搜索挡住」】');
const custWxml = read('miniprogram/pages/admin/customers.wxml');
ok(/regKwHidden/.test(custJs) && /archKwHidden/.test(custJs), 'T20 applyFilter 记录被关键词挡掉的条数');
ok(/regKwHidden > 0/.test(custWxml) && /archKwHidden > 0/.test(custWxml), 'T21 空态按「是否被搜索挡住」分流');
ok(/bindtap="clearKeyword"|catchtap="clearKeyword"/.test(custWxml), 'T22 空态给「清除搜索」出口');
ok(/csearch-clear[\s\S]{0,80}clearKeyword/.test(custWxml), 'T23 搜索框内有一键清除（✕）');

console.log('\n【R4 待认证徽标直达】');
ok(/class="badge-red" catchtap="gotoPending"/.test(custWxml), 'T24 徽标可点，且 catchtap 不冒泡成切 Tab');
ok(/gotoPending\(\)[\s\S]{0,160}regSegment: 'pending'/.test(custJs), 'T25 gotoPending 切到待认证分栏');
ok(/gotoPending\(\)[\s\S]{0,160}keyword: ''/.test(custJs), 'T26 gotoPending 必须清关键词（徽标是全量口径）');
ok(/clearKeyword\(\)[\s\S]{0,120}keyword: ''[\s\S]{0,80}applyFilter/.test(custJs), 'T27 clearKeyword 清词后重算列表');

console.log('\n【R5 云端兜底搜索同口径】');
const custCf = read('cloudfunctions/customers/index.js');
ok(custCf.indexOf("'certApply.company': rx") > -1, 'T28 云端 kw 正则匹配 certApply.company');
ok(custCf.indexOf("'certApply.name': rx") > -1, 'T29 云端 kw 正则匹配 certApply.name');
ok(custCf.indexOf("'certApply.phone': rx") > -1, 'T30 云端 kw 正则匹配 certApply.phone');
ok(/USER_FIELDS = \{[\s\S]{0,400}certApply: true/.test(custCf), 'T31 USER_FIELDS 带出 certApply（否则查到也用不上）');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
if (fail) { console.log('失败项：\n- ' + failures.join('\n- ')); process.exit(1); }
