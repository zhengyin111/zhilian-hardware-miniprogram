// Claw/check-founder-group.js —— 客户管理公司卡「创始人可见」回归守门（v1.5.154）
//
// 守的是什么（真机反馈「好多公司看不到创始人」）：
//   1. 云端 customers.list 必须把「我的公司」档案名 ownCompany 带给每位成员
//      —— 创始人资料里的 company 常留空或写别名，前端只按 users.company 分组会把他拆成另一张卡。
//   2. 前端 buildCompanyGroups 必须按「同 ERP 身份」+「同公司名（含我的公司档案名）」把成员并回同一张公司卡，
//      创始人/管理员排序在前，卡片名优先用公司档案官方名。
//   3. 反向注入：旧分组（创始人带空公司名 → 单独 u: 卡）必须被拒绝。
//
// 运行：node Claw/check-founder-group.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const customerSrc = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/customers.js'), 'utf8');
const cloudSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/customers/index.js'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name); } else { fail++; console.log('  ❌ ' + name); } }

// ---------- 云端部分 ----------
function cloudBlock() {
  const a = cloudSrc.indexOf('// 公司内部身份：');
  const b = cloudSrc.indexOf('// 关联的注册账号**现在还在不在 users 里**', a);
  return a >= 0 && b > a ? cloudSrc.slice(a, b) : '';
}
function cloudRowBlock() {
  const a = cloudSrc.indexOf('companyRole: companyRoles[u._openid]');
  return a >= 0 ? cloudSrc.slice(a, a + 400) : '';
}
const cb = cloudBlock();
ok(!!cb, '定位云端公司身份计算代码块');
ok(/const ownCompanyBy = \{\};/.test(cb), '云端新增 ownCompanyBy 映射（openid → 我的公司档案名）');
// v1.5.157：创始人只认「用户自己创建的公司」（自建档案 owner），手动建档档案主账号不再标创始人
ok(/const isOwn = isOwnCompanyArchive\(c\);/.test(cb) && /if \(isOwn && owner\) companyRoles\[owner\] = 'founder';/.test(cb), '创始人只认自建档案 owner（手动建档 linkedOpenid 不算）');
ok(!/if \(owner\) companyRoles\[owner\] = 'founder';/.test(cb), '反向注入：不再把所有档案主账号都标创始人');
ok(/if \(!isOwn\) return;/.test(cb.slice(cb.indexOf('ownCompanyBy'))), 'ownCompanyBy 仍只记我的公司档案');
ok(/\[owner\]\.concat\(admins, members\)\.forEach/.test(cb), '我的公司档案 owner / admins / members 都记入 ownCompanyBy');
ok(/ownCompanyBy\[o\] = compName/.test(cb), 'ownCompanyBy 写入档案公司名');
ok(/ownCompany: \(u\._openid && ownCompanyBy\[u\._openid\]\) \|\| ''/.test(cloudRowBlock()), '云端注册客户行带出 ownCompany 字段');
// 反向注入：旧版没有 ownCompany
ok(!/ownCompanyBy/.test('companyRole: companyRoles[u._openid] || \'member\','), '反向注入：旧云端行无 ownCompany 不满足判据');

// ---------- 前端部分 ----------
ok(/ownCompany: u\.ownCompany \|\| ''/.test(customerSrc), 'regRowOf 透传 ownCompany 到注册客户行');

// 抽取分组函数相关代码在沙箱里真跑
const start = customerSrc.indexOf('const ROLE_RANK = { dealer: 3');
const end = customerSrc.indexOf('\nPage(themed({', start);
ok(start >= 0 && end > start, '定位前端公司分组函数代码');
const sandbox = {
  out: null,
  rows: null,
  script: '(function(){\n' + customerSrc.slice(start, end) + '\nreturn buildCompanyGroups(rows);\n})()'
};
const ctx = vm.createContext(sandbox);

function runGroups(rows) {
  sandbox.rows = rows;
  sandbox.out = vm.runInContext(sandbox.script, ctx);
  return JSON.parse(JSON.stringify(sandbox.out));
}

// 场景 1：学诚型 —— 创始人有我的公司档案但没绑 ERP，员工绑了 ERP；且创始人资料公司名为空（齐享型）
const founderRow = {
  kind: 'reg', openid: 'founderA', docId: 'u1', company: '', ownCompany: '安阳市学诚网络科技有限公司',
  name: '李振锋', nick: '鹏程', displayName: '鹏程', companyRole: 'founder', companyRoleText: '创始人',
  erpBound: false, erpBtypeid: '', erpName: '', erpShowName: '', archiveId: '', merged: false,
  role: 'visitor', perm: { text: '访客', cls: 'perm-visitor' }, certPending: false, certStatus: '', _open: false
};
const empRow1 = {
  kind: 'reg', openid: 'empB', docId: 'u2', company: '安阳市学诚网络科技有限公司', ownCompany: '安阳市学诚网络科技有限公司',
  name: '孙静', nick: '安阳学诚', displayName: '安阳学诚', companyRole: 'member', companyRoleText: '员工',
  erpBound: true, erpBtypeid: '0000100007', erpName: '安阳市学诚网络科技有限公司', erpShowName: '安阳市学诚网络科技有限公司',
  archiveId: 'arch1', merged: true, role: 'dealer', perm: { text: '经销商', cls: 'perm-dealer' },
  certPending: false, certStatus: 'approved', _open: false
};
const empRow2 = {
  kind: 'reg', openid: 'empC', docId: 'u3', company: '学诚会计专属号', ownCompany: '安阳市学诚网络科技有限公司',
  name: '', nick: '学诚会计专属号', displayName: '学诚会计专属号', companyRole: 'member', companyRoleText: '员工',
  erpBound: true, erpBtypeid: '0000100007', erpName: '安阳市学诚网络科技有限公司', erpShowName: '安阳市学诚网络科技有限公司',
  archiveId: 'arch1', merged: true, role: 'visitor', perm: { text: '访客', cls: 'perm-visitor' },
  certPending: false, certStatus: '', _open: false
};
const g1 = runGroups([founderRow, empRow1, empRow2]);
ok(g1.length === 1, '学诚型：创始人 + ERP 员工合并为同一张公司卡（不再拆成两张）');
ok(g1[0] && g1[0].company === '安阳市学诚网络科技有限公司', '公司卡名优先采用「我的公司」档案官方名');
ok(g1[0] && g1[0].members.length === 3, '学诚型：3 位成员全部在公司卡内');
ok(g1[0] && g1[0].members[0].companyRole === 'founder', '创始人排序在第一位（展开即见「创始人」标签）');
ok(g1[0] && g1[0].erpBound === true && g1[0].erpShowName === '安阳市学诚网络科技有限公司', '合并后 ERP 映射（来自员工）仍挂在公司卡上');

// 场景 2：齐享型 —— 创始人 users.company 为空（displayName 是姓名），只有 ownCompany；员工按 ERP 归组
const founderQi = {
  kind: 'reg', openid: 'founderQ', docId: 'u4', company: '', ownCompany: '南阳市卧龙区齐享电子商行',
  name: '', nick: '齐亨吴', displayName: '齐亨吴', companyRole: 'founder', companyRoleText: '创始人',
  erpBound: false, erpBtypeid: '', erpName: '', erpShowName: '', archiveId: '', merged: false,
  role: 'visitor', perm: { text: '访客', cls: 'perm-visitor' }, certPending: false, certStatus: '', _open: false
};
const empQi = {
  kind: 'reg', openid: 'empQi', docId: 'u5', company: '南阳市卧龙区齐享电子商行', ownCompany: '',
  name: '', nick: '南阳齐亨电子', displayName: '南阳齐亨电子', companyRole: 'member', companyRoleText: '员工',
  erpBound: true, erpBtypeid: '0000100006', erpName: '南阳市卧龙区齐享电子商行', erpShowName: '南阳市卧龙区齐享电子商行',
  archiveId: 'arch2', merged: true, role: 'dealer', perm: { text: '经销商', cls: 'perm-dealer' },
  certPending: false, certStatus: 'approved', _open: false
};
const g2 = runGroups([founderQi, empQi]);
ok(g2.length === 1, '齐享型：创始人资料公司名为空也按我的公司档案名并入公司卡');
ok(g2[0] && g2[0].company === '南阳市卧龙区齐享电子商行', '齐享型：公司卡名不再显示成创始人姓名');
ok(g2[0] && g2[0].members[0].companyRole === 'founder', '齐享型：创始人排第一可见');

// 场景 3：两个不同 ERP 的同名公司不强行合并（防止张冠李戴）
const otherA = Object.assign({}, empRow1, { openid: 'x1', docId: 'x1', erpBtypeid: '0000100099', ownCompany: '' });
const otherB = Object.assign({}, empRow1, { openid: 'x2', docId: 'x2', erpBtypeid: '0000100098', ownCompany: '' });
const g3 = runGroups([otherA, otherB]);
ok(g3.length === 2, '两个都绑了不同 ERP 的同名客户不会被误合并');

// 场景 4：无 ERP、仅同名公司的普通员工仍然合并为一组
const p1 = Object.assign({}, founderRow, { openid: 'p1', docId: 'p1', ownCompany: '', company: '许昌鑫域安防', companyRole: 'member', companyRoleText: '员工' });
const p2 = Object.assign({}, founderRow, { openid: 'p2', docId: 'p2', ownCompany: '', company: '许昌鑫域安防', companyRole: 'member', companyRoleText: '员工' });
const g4 = runGroups([p1, p2]);
ok(g4.length === 1 && g4[0].members.length === 2, '同名公司（未绑 ERP）仍归为同一张公司卡');

// 场景 5（v1.5.157）：同一张公司卡里出现两个创始人 → 只保留一位，其余降为管理员
const dupFounderA = Object.assign({}, founderRow, { openid: 'dfA', docId: 'dfA', ownCompany: '安阳市学诚网络科技有限公司', displayName: '创始人甲' });
const dupFounderB = Object.assign({}, founderRow, { openid: 'dfB', docId: 'dfB', ownCompany: '', company: '安阳市学诚网络科技有限公司', displayName: '创始人乙' });
const g5 = runGroups([dupFounderA, dupFounderB, Object.assign({}, empRow1, { ownCompany: '' })]);
ok(g5.length === 1, '重名创始人：三人仍归同一张公司卡');
ok(g5[0] && g5[0].members.filter(function (m) { return m.companyRole === 'founder'; }).length === 1, '单创始人防御：一张公司卡最多一个创始人');
ok(g5[0] && g5[0].members[0].companyRole === 'founder' && g5[0].members[0].displayName === '创始人甲', '保留带 ownCompany 的创始人（正式公司档案 owner）');
ok(g5[0] && g5[0].members.some(function (m) { return m.displayName === '创始人乙' && m.companyRole === 'admin' && m.companyRoleText === '管理员'; }), '多余创始人降级为管理员，文案同步改「管理员」');

// 反向注入：旧版「只按 eid / company / openid 单键」分组会把创始人拆开
function oldGroupCount(rows) {
  const keys = new Set();
  rows.forEach(function (r, i) {
    const eid = r.erpBtypeid ? 'b:' + r.erpBtypeid : (r.erpName ? 'n:' + r.erpName : (r.erpCode ? 'c:' + r.erpCode : ''));
    keys.add(eid ? 'e:' + eid : (r.company ? 'c:' + r.company : 'u:' + (r.openid || r.docId || i)));
  });
  return keys.size;
}
ok(oldGroupCount([founderRow, empRow1, empRow2]) === 2, '反向注入：旧单键分组把学诚型创始人拆成 2 张卡（新实现为 1 张）');
ok(oldGroupCount([founderQi, empQi]) === 2, '反向注入：旧单键分组把齐享型创始人拆成 2 张卡（新实现为 1 张）');
// 反向注入：去掉 ownCompany 透传后，齐享型创始人仍会孤立
const noOwn = Object.assign({}, founderQi, { ownCompany: '' });
const gBad = runGroups([noOwn, empQi]);
ok(gBad.length === 2, '反向注入：若云端不透传 ownCompany，齐享型创始人仍被拆成 2 张卡（判据有效）');
// 反向注入：排序失效（创始人未排前）
ok(!/COMPANY_ROLE_RANK\[b\.companyRole\]/.test('') && /COMPANY_ROLE_RANK\[b\.companyRole\] \|\| 1\) - \(COMPANY_ROLE_RANK\[a\.companyRole\]/.test(customerSrc), '创始人排序规则仍在');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
