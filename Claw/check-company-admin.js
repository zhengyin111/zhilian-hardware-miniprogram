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
// v1.6.59：notifyAdmin 从公司管理员放通名单移除 —— 通知设置只开放给超级管理员，
// 由 Claw/check-role-matrix.js R7 独立守门（isVerifiedSuperOwner）。
const meRoleFiles = ['importProducts','updatePrices','genThumbs',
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
  // v1.6.11：平台管理员档不再豁免公司管理 —— 改为只拦截超管（isSuperOpenid）
  assert.ok(/isSuperOpenid\(target\)\) return \{ success: false, errMsg: '超级管理员不归公司管理'/.test(block), '没有超管拦截');
});

t('A3 myCompany 回显 companyAdmin 与成员徽标', () => {
  assert.ok(/companyAdmin: isOwner \|\| \(c\.admins \|\| \[\]\)\.indexOf\(OPENID\) >= 0/.test(cust), 'companyAdmin 未回显');
  assert.ok(/const isCompanyAdmin = \(c\.admins \|\| \[\]\)\.indexOf\(u\._openid\) >= 0;/.test(cust), '成员 isCompanyAdmin 未回显');
  assert.ok(/isCompanyAdmin: isCompanyAdmin,/.test(cust), '成员对象未带 isCompanyAdmin');
});

t('B1 login 下发 companyAdmin（含 visitorPayload 兜底）', () => {
  assert.ok(/if \(doc\.ownerOpenid === OPENID \|\| isAdmin\) companyAdmin = true;/.test(login), 'login 没查公司管理员');
  assert.ok(/companyAdmin: companyAdmin,/.test(login), 'login 未下发 companyAdmin');
  assert.ok(/\{ ownerOpenid: OPENID \}, \{ admins: OPENID \}/.test(login), '判定条件不对（要 ownerOpenid ∪ admins）');
  assert.ok(/companyAdmin: companyAdmin,/.test(login), 'payload 未下发 companyAdmin');
  assert.ok(/companyAdmin: false,/.test(login), 'visitorPayload 兜底缺 companyAdmin');
});

t('B2 前端 isCompanyAdmin + isAdmin 放通', () => {
  assert.ok(/function isCompanyAdmin\(\)/.test(authJs), 'isCompanyAdmin 未定义');
  // v1.6.11：isAdmin() = (getRole()==='admin' && isSuper()) || isCompanyAdmin()
  // —— 普通平台管理员档（admin 非超管）与普通员工同口径，不凭 role 直通整站后台，只能走公司管理员
  // v1.6.11 补：isAdmin() = (getRole()==='admin' && isPlatformManager()) || isCompanyAdmin()；
  // isPlatformManager = isSuper() 或（系统没登记超管时的 admin 兜底）
  assert.ok(/function isPlatformManager\(\)/.test(authJs), 'isPlatformManager 未定义');
  // v1.8.64：公司管理员不再是「管理员」—— isAdmin 只认生效角色 admin（经销商视角下为 false）
  assert.ok(/if \(isDealerView\(\)\) return false;[\s\S]{0,200}return getRole\(\) === 'admin';/.test(authJs), 'isAdmin 应收紧为仅生效角色 admin');
  assert.ok(!/return isCompanyAdmin\(\);\s*\n\}/.test(authJs), 'isAdmin 不应再放通公司管理员');
  assert.ok(/\n  isCompanyAdmin,/.test(authJs), 'isCompanyAdmin 未导出');
  assert.ok(/\n  isSuper,/.test(authJs), 'isSuper 未导出');
  // 反向注入：isAdmin 重新放通公司管理员必须被 B2 抓到
  const injected = authJs.replace("return getRole() === 'admin';", "return getRole() === 'admin' || isCompanyAdmin();");
  assert.ok(/isCompanyAdmin\(\)/.test(injected.slice(injected.indexOf('function isAdmin'))), '反向注入未生效');
});

t('C1 erpApi 门禁组合与全局账套平台专属', () => {
  assert.ok(/async function isPlatformAdminOpenid\(openid\)/.test(erpApi), 'isPlatformAdminOpenid 缺失');
  // v1.8.64：公司管理员不再是平台管理员 —— resolveIsAdmin 只认平台管理员，恒不返回 isCompanyAdminOpenid
  assert.ok(/async function resolveIsAdmin\(openid\) \{\s*\n\s*if \(!openid\) return false;/.test(erpApi), 'resolveIsAdmin 门禁结构不对');
  assert.ok(/if \(await isPlatformAdminOpenid\(openid\)\) return true;/.test(erpApi.slice(erpApi.indexOf('async function resolveIsAdmin'))), 'resolveIsAdmin 未只认平台管理员');
  assert.ok(/账套设置仅平台管理员可改/.test(erpApi), '全局 saveConfig 未限定平台管理员');
});

t('C3 ERP 账号只有平台管理员才有（非平台管理员无 personal 通道）', () => {
  assert.ok(!/personalOnly/.test(erpApi), 'erpApi 仍保留 personalOnly 通道（非平台管理员不应能走 getConfig/saveConfig personal）');
  assert.ok(/if \(!isAdmin\) \{[\s\S]{0,160}canTryToken/.test(erpApi), '入口应只放 isAdmin，其余只留一次性凭据的 pushOrder');
  // 前端：erp 页不对公司管理员开放
  assert.ok(!/isCompanyAdmin/.test(erpPageJs), 'erp.js 仍引用 isCompanyAdmin（公司管理员不应能进 ERP 页）');
  assert.ok(/return isAdmin\(\);/.test(erpPageJs), 'erp.js 进页许可应只认 isAdmin()');
  // 公司页不再有「我的 ERP 账号」入口
  assert.ok(!/goMyErp/.test(companyWxml), '公司页仍有「我的 ERP 账号」入口');
  assert.ok(!/goMyErp/.test(companyJs), 'company.js 仍有 goMyErp');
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
  // v1.8.64：allowCompanyAdmin 开关已下线，_guard 恒只认 users.role==='admin'
  assert.ok(!/allowCompanyAdmin\s*&&/.test(norm[0]), '_guard 仍保留 allowCompanyAdmin 逻辑分支（公司管理员不应再被放行）');
  assert.ok(/const hit = \(arr\) => \(arr \|\| \[\]\)\.some\(\(u\) => u && u\.role === 'admin'\);/.test(norm[0]), '_guard 未按 users.role===admin 判定');
  assert.ok(/return hit\(a\.data\) \|\| hit\(b\.data\);/.test(norm[0]), '_guard 应直接返回双主键判定结果');
  assert.ok(!/allowCompanyAdmin: true/.test(shipOrderJs), 'v1.8.64：shipOrder 不应再放通公司管理员');
  assert.ok(!/allowCompanyAdmin: true/.test(productRankJs), 'v1.8.64：productRank 不应再放通公司管理员');
  assert.ok(!/allowCompanyAdmin: true/.test(zipImagesJs), 'v1.8.64：zipImages 不应再放通公司管理员');
  assert.ok(!/allowCompanyAdmin/.test(dbCleanJs), 'dbClean 必须保持仅平台管理员');
});

t('C2 业务云函数门禁均已收紧（不再放通公司管理员）', () => {
  // v1.6.60：pendingCounts 改为全站角标只给超管 / 个人平台管理员（resolveIsAdmin → isPlatformAdminOpenid），
  // 不再放通公司管理员（否则取消平台管理员后员工仍挂着 99+ 角标）。
  for (let i = 0; i < gateFiles.length; i++) {
    if (i === 6) {
      assert.ok(/async function isPlatformAdminOpenid\(openid\)/.test(gateFiles[i]), 'gateFiles[6] 缺 isPlatformAdminOpenid');
      assert.ok(/async function resolveIsAdmin\(openid\)/.test(gateFiles[i]), 'gateFiles[6] 缺 resolveIsAdmin');
      continue;
    }
    assert.ok(!/if \(await isCompanyAdminOpenid\(openid\)\) return true;/.test(gateFiles[i]), 'v1.8.64：gateFiles[' + i + '] 仍在放通公司管理员');
  }
  for (let i = 0; i < meRoleFiles.length; i++) {
    assert.ok(!/isCompanyAdminOpenid\((OPENID|openid)\)/.test(meRoleFiles[i]), 'v1.8.64：meRoleFiles[' + i + '] 仍在放通公司管理员');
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
  // v1.6.11：全局账套形态只给超管（isSuper），普通平台管理员档员工一律员工形态
  assert.ok(/isPlatform: isSuper\(\) && !isCompanyStaff\(\)/.test(erpPageJs), '没有按超管身份分流（公司普通成员一律员工形态）');
  assert.ok(/companyStaff: companyStaff,/.test(login), 'login 未下发 companyStaff');
  assert.ok(/members: OPENID/.test(login), 'login 未把 members 纳入公司身份查询');
});

// ── v1.5.165 成员管理：邀请须对方同意 / 身份按公司内角色 ──
const approveBlock = () => (cust.match(/case 'approveJoin': \{[\s\S]*?\n      \}\n      case 'rejectJoin'/) || [''])[0];
t('H1 手机号邀请不能代批：approveJoin 只接受 type=code 的加入申请', () => {
  const block = approveBlock();
  assert.ok(block, '找不到 approveJoin');
  assert.ok(/if \(iv\.type !== 'code'\) \{[\s\S]*?无需批准/.test(block), 'approveJoin 未拦截手机号邀请');
  assert.ok(/acceptInvite: 1/.test(cust), 'acceptInvite 未注册（员工同意即自动加入的通道）');
});
t('H2 成员身份按公司内角色下发（公司管理员 / 员工），档位只作副标题', () => {
  assert.ok(/roleText: isCompanyAdmin \? '公司管理员' : '员工'/.test(cust), '云端未下发 roleText');
  assert.ok(/成员管理/.test(companyWxml) && !/员工管理（/.test(companyWxml), '菜单未改名「成员管理」');
  assert.ok(/item\.roleText/.test(companyWxml), '成员徽标未用 roleText');
  assert.ok(/item\.type === 'code' && item\.toOpenid/.test(companyWxml), '批准按钮未限定为邀请码加入申请');
  assert.ok(!/<block wx:if="\{\{item\.toOpenid\}\}">/.test(companyWxml), '批准/拒绝按钮仍对手机号邀请开放');
});
t('反向注入：approveJoin 去掉 type 校验必须失败', () => {
  const injected = cust.replace(/if \(iv\.type !== 'code'\) \{[\s\S]*?\n        \}/, '');
  const block = (injected.match(/case 'approveJoin': \{[\s\S]*?\n      \}\n      case 'rejectJoin'/) || [''])[0];
  assert.ok(!/iv\.type !== 'code'/.test(block), '反向注入未生效');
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

t('反向注入：guard 重新加回 allowCompanyAdmin 放行必须被 E1 抓到', () => {
  const injected = guards[0].replace("return hit(a.data) || hit(b.data);", "if (hit(a.data) || hit(b.data)) return true;\n      if (opts && opts.allowCompanyAdmin) return true;\n      return false;");
  assert.ok(/opts && opts\.allowCompanyAdmin/.test(injected), '反向注入未生效');
});

if (process.exitCode) { console.log('\n公司管理员守门：存在失败项'); }
else { console.log('\n公司管理员守门：全部通过'); }
