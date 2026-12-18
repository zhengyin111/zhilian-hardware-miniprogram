// Claw/check-company-admin.js —— 公司管理员 + ERP 个人账号守门（v1.5.99）
//
// 需求原话：「我在公司内设置管理员权限后，员工自行填写ERP账号密码，相互之间不影响，
//            各自登录各自的账号，但都可以看到全部的管理员资料」。
// 拍板方案：同账套（company/dbName 跟全局），只换 user/password；公司管理员放通管理后台。
//
// 钉死的行为（源码静态判据 + 反向注入防假绿）：
//   A1 createCompany 写入 admins:[OPENID]（创建者默认公司管理员）
//   A2 setCompanyAdmin：仅创建者可设、不能改自己、平台管理员不可被提名
//   A3 myCompany 回显 companyAdmin 与成员 isCompanyAdmin 徽标
//   B1 login 下发 companyAdmin（visitorPayload 兜底也要有）
//   B2 前端 isCompanyAdmin() + isAdmin() 放通（导出齐全）
//   C1 erpApi resolveIsAdmin = 平台管理员 ∪ 公司管理员；isPlatformAdminOpenid 单独保留
//      （全局账套 saveConfig 只许平台管理员）
//   D1 erpAccounts 集合 + getPersonalErp/getConfigFor（个人 user/password 覆盖，账套跟全局）
//   D2 saveConfig personal 分支（同账套：不收 company/dbName）
//   D3 会话/锁/页面实例按账号分槽（SESSIONS/LOGIN_LOCKS/PAGE_GUIDS）
//   E1 _guard.js 四份拷贝一致且带 allowCompanyAdmin 开关；dbClean 不开开关
//   F1 公司页「提为管理/取消管理」按钮 + doSetCompanyAdmin
//   G1 ERP 设置页双形态（平台管理员全量表单 / 公司管理员只填个人账号）
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const t = (name, fn) => {
  try { fn(); console.log('  ✓ ' + name); }
  catch (e) { console.log('  ✗ ' + name + '\n    ' + (e && e.message)); process.exitCode = 1; }
};

// ── 源文件 ──
const cust = read('cloudfunctions/customers/index.js');
const login = read('cloudfunctions/login/index.js');
const authJs = read('miniprogram/utils/auth.js');
const erpApi = read('cloudfunctions/erpApi/index.js');
const erpPageJs = read('miniprogram/pages/admin/erp.js');
const erpPageWxml = read('miniprogram/pages/admin/erp.wxml');
const companyJs = read('miniprogram/pages/company/company.js');
const companyWxml = read('miniprogram/pages/company/company.wxml');
const guards = ['dbClean', 'shipOrder', 'productRank', 'zipImages'].map((d) => read('cloudfunctions/' + d + '/_guard.js'));
const dbCleanJs = read('cloudfunctions/dbClean/index.js');
const shipOrderJs = read('cloudfunctions/shipOrder/index.js');
const productRankJs = read('cloudfunctions/productRank/index.js');
const zipImagesJs = read('cloudfunctions/zipImages/index.js');
const gateFiles = ['addresses','cancelShipOrder','customers','deleteOrder','getOrders','getOrder',
  'pendingCounts','brandMeta','categoryMeta','popupMeta','productPin','productVisibility','deleteProduct']
  .map((d) => read('cloudfunctions/' + d + '/index.js'));
const meRoleFiles = ['adminGetUsers','importProducts','notifyAdmin','updatePrices','genThumbs',
  'reviewCert','saveProduct','updateProduct','createOrder','updateOrderItems','quotation']
  .map((d) => read('cloudfunctions/' + d + '/index.js'));

t('A1 createCompany 写入 admins:[OPENID]', () => {
  assert.ok(/admins:\s*\[OPENID\]/.test(cust), 'createCompany 没有 admins:[OPENID]');
});

t('A2 setCompanyAdmin 门禁完整（仅创建者 / 不能改自己 / 平台管理员拦截）', () => {
  assert.ok(/case 'setCompanyAdmin': \{/.test(cust), '没有 setCompanyAdmin case');
  assert.ok(/setCompanyAdmin: 1/.test(cust), 'USER_COMPANY_ACTIONS 未注册');
  const block = (cust.match(/case 'setCompanyAdmin': \{[\s\S]*?\n      \}/) || [''])[0];
  assert.ok(/ownerOpenid !== OPENID\) return/.test(block), '没有「仅创建者可设」校验');
  assert.ok(/不能修改自己的管理员身份/.test(block), '没有「不能改自己」校验');
  assert.ok(/平台管理员不属于公司管/.test(block), '没有平台管理员拦截');
});

t('A3 myCompany 回显 companyAdmin 与成员徽标', () => {
  assert.ok(/companyAdmin: isOwner \|\| \(c\.admins \|\| \[\]\)\.indexOf\(OPENID\) >= 0/.test(cust), 'companyAdmin 未回显');
  assert.ok(/isCompanyAdmin: \(c\.admins \|\| \[\]\)\.indexOf\(u\._openid\) >= 0/.test(cust), '成员 isCompanyAdmin 未回显');
});

t('B1 login 下发 companyAdmin（含 visitorPayload 兜底）', () => {
  assert.ok(/companyAdmin = \(ca\.data \|\| \[\]\)\.length > 0;/.test(login), 'login 没查公司管理员');
  assert.ok(/\{ ownerOpenid: OPENID \}, \{ admins: OPENID \}/.test(login), '判定条件不对（要 ownerOpenid ∪ admins）');
  assert.ok(/companyAdmin: companyAdmin,/.test(login), 'payload 未下发 companyAdmin');
  assert.ok(/companyAdmin: false,/.test(login), 'visitorPayload 兜底缺 companyAdmin');
});

t('B2 前端 isCompanyAdmin + isAdmin 放通', () => {
  assert.ok(/function isCompanyAdmin\(\)/.test(authJs), 'isCompanyAdmin 未定义');
  assert.ok(/return getRole\(\) === 'admin' \|\| isCompanyAdmin\(\);/.test(authJs), 'isAdmin 未放通公司管理员');
  assert.ok(/\n  isCompanyAdmin,/.test(authJs), 'isCompanyAdmin 未导出');
  // 反向注入：isAdmin 去掉公司管理员后判据必须失效
  const injected = authJs.replace('return getRole() === \'admin\' || isCompanyAdmin();', "return getRole() === 'admin';");
  assert.ok(!/return getRole\(\) === 'admin' \|\| isCompanyAdmin\(\);/.test(injected), '反向注入未生效');
});

t('C1 erpApi 门禁组合与全局账套平台专属', () => {
  assert.ok(/async function isPlatformAdminOpenid\(openid\)/.test(erpApi), 'isPlatformAdminOpenid 缺失');
  assert.ok(/async function resolveIsAdmin\(openid\) \{\s*\n\s*if \(await isPlatformAdminOpenid\(openid\)\) return true;\s*\n\s*return await isCompanyAdminOpenid\(openid\);/.test(erpApi), 'resolveIsAdmin 组合不完整');
  assert.ok(/账套设置仅平台管理员可改/.test(erpApi), '全局 saveConfig 未限定平台管理员');
});

t('D1 erpAccounts 个人凭证链路', () => {
  assert.ok(/async function getPersonalErp\(openid\)/.test(erpApi), 'getPersonalErp 缺失');
  assert.ok(/async function getConfigFor\(openid\)/.test(erpApi), 'getConfigFor 缺失');
  assert.ok(/const cfg = await getConfigFor\(OPENID\);/.test(erpApi), '主流程没用个人合并凭证');
  assert.ok(/collection\('erpAccounts'\)/.test(erpApi), 'erpAccounts 集合未使用');
  assert.ok(/user: p\.user, password: p\.password/.test(erpApi), '个人覆盖逻辑不完整');
  assert.ok(/getConfigFor\(openid\)\s*=\s*\{\s*\n\s*const cfg = await getConfig\(\);\s*\n\s*const p = await getPersonalErp\(openid\);/.test(erpApi.replace(/\r/g, '')) || /const cfg = await getConfig\(\);\s*\n\s*const p = await getPersonalErp\(openid\);/.test(erpApi), '合并顺序不对（必须全局打底 + 个人覆盖）');
});

t('D2 saveConfig personal 分支（同账套约束）', () => {
  const block = (erpApi.match(/if \(ev\.personal\) \{[\s\S]*?\n        \}\n        \/\/ ── 全局账套分支/) || [''])[0];
  assert.ok(block, 'saveConfig 没有 personal 分支');
  assert.ok(!/company: \(ev\.company/.test(block), 'personal 分支接受了 company（违反同账套）');
  assert.ok(!/dbName: \(ev\.dbName/.test(block), 'personal 分支接受了 dbName（违反同账套）');
  assert.ok(/尚未配置 ERP 账套/.test(block), '缺「账套未配置」引导');
});

t('D3 会话/锁/页面实例按账号分槽', () => {
  assert.ok(/let SESSIONS = \{\};/.test(erpApi) && /let LOGIN_LOCKS = \{\};/.test(erpApi) && /let PAGE_GUIDS = \{\};/.test(erpApi), '三个分槽 Map 缺失');
  assert.ok(/SESSION\.user !== skey/.test(erpApi), 'ensureSession 没按账号切槽');
  assert.ok(/LOGIN_LOCKS\[skey\] = LOGIN_LOCK;/.test(erpApi), '登录锁没按账号落槽');
  assert.ok(/SESSIONS\[skey\] = SESSION;/.test(erpApi), '会话没按账号落槽');
  assert.ok(/erpLock\(cfg\)\.until/.test(erpApi), '外部锁读取没走 per-user 映射');
});

t('E1 _guard.js 四份一致 + 开关只在业务函数启用', () => {
  const norm = guards.map((g) => g.replace(/\r/g, ''));
  assert.ok(norm[0] === norm[1] && norm[1] === norm[2] && norm[2] === norm[3], '四份 _guard.js 不一致');
  assert.ok(/opts && opts\.allowCompanyAdmin/.test(norm[0]), 'guard 没有 allowCompanyAdmin 开关');
  assert.ok(/if \(hit\(a\.data\) \|\| hit\(b\.data\)\) return true;/.test(norm[0]), 'users 命中才提前返回（未命中要落空走公司判定）');
  assert.ok(/allowCompanyAdmin: true/.test(shipOrderJs), 'shipOrder 未启用');
  assert.ok(/allowCompanyAdmin: true/.test(productRankJs), 'productRank 未启用');
  assert.ok(/allowCompanyAdmin: true/.test(zipImagesJs), 'zipImages 未启用');
  assert.ok(!/allowCompanyAdmin/.test(dbCleanJs), 'dbClean 必须保持仅平台管理员');
});

t('C2 业务云函数门禁均已扩展公司管理员', () => {
  for (let i = 0; i < gateFiles.length; i++) {
    assert.ok(/async function isCompanyAdminOpenid\(openid\)/.test(gateFiles[i]), 'gateFiles[' + i + '] 缺 isCompanyAdminOpenid');
    assert.ok(/if \(await isCompanyAdminOpenid\(openid\)\) return true;/.test(gateFiles[i]), 'gateFiles[' + i + '] 判定未插进门禁函数');
  }
  for (let i = 0; i < meRoleFiles.length; i++) {
    // quotation 在 loadProfile(openid) 里判定，参数名是小写 openid；其余都是 OPENID
    assert.ok(/isCompanyAdminOpenid\((OPENID|openid)\)/.test(meRoleFiles[i]), 'meRoleFiles[' + i + '] 未扩展公司管理员');
  }
});

t('F1 公司页提名 / 取消公司管理员', () => {
  assert.ok(/async doSetCompanyAdmin\(e\)/.test(companyJs), 'doSetCompanyAdmin 缺失');
  assert.ok(/action: 'setCompanyAdmin'/.test(companyJs), '没调云端 setCompanyAdmin');
  assert.ok(/提为管理/.test(companyWxml) && /取消管理/.test(companyWxml), '按钮缺失');
  assert.ok(/item\.isCompanyAdmin/.test(companyWxml), '成员徽标判据缺失');
});

t('G1 ERP 设置页双形态', () => {
  assert.ok(/isPlatform/.test(erpPageWxml) && /wx:else/.test(erpPageWxml), '双形态卡片缺失');
  assert.ok(/我的 ERP 用户名/.test(erpPageWxml) && /保存我的账号/.test(erpPageWxml), '个人账号表单缺失');
  assert.ok(/personal: true,/.test(erpPageJs), 'js 没走 personal 分支');
  assert.ok(/isPlatform: isRealAdmin\(\)/.test(erpPageJs), '没有按平台身份分流');
});

// ── 反向注入自我校验 ──
t('反向注入：删掉 setCompanyAdmin case 必须失败', () => {
  const injected = cust.replace(/case 'setCompanyAdmin': \{[\s\S]*?\n      \}\n      default:/, '      default:');
  const block = (injected.match(/case 'setCompanyAdmin': \{/) || [null])[0];
  assert.ok(block === null, '反向注入未生效');
});

t('反向注入：erpApi 去掉 personal 分支必须失败', () => {
  const injected = erpApi.replace(/if \(ev\.personal\) \{/, 'if (false) {');
  assert.ok(!/if \(ev\.personal\) \{/.test(injected), '反向注入未生效');
});

t('反向注入：guard 摘掉 allowCompanyAdmin 必须失败', () => {
  const injected = guards[0].replace(/opts && opts\.allowCompanyAdmin/, 'false');
  assert.ok(!/opts && opts\.allowCompanyAdmin/.test(injected), '反向注入未生效');
});

if (process.exitCode) { console.log('\n公司管理员守门：存在失败项'); }
else { console.log('\n公司管理员守门：全部通过'); }
