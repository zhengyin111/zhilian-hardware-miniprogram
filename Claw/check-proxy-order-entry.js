// Claw/check-proxy-order-entry.js —— 客户管理「代客开单」入口回归守门（v1.5.146）
//
// 守的是什么（管理员真机反馈「点击带客开单无反应」）：
//   1. 公司卡片（注册客户聚合）的「代客开单」必须按成员注册行 startForReg 开单；
//      不能拿成员的 archiveId 去 startFor 查 archiveRows —— 合并过的档案已被移出该列表，
//      查不到会直接 return，点了毫无反应（不弹 toast、不跳首页、不写 adminFor）。
//   2. startFor 查不到档案时不能静默 return：要回落到注册客户行（按 archiveId 反查）或明确提示。
//   3. startForReg 找不到/缺 openid 不能静默 return：必须给提示。
//   4. 开单成功链路仍在：写 adminFor → tabHost.goTab('index')。
//
// 运行：node Claw/check-proxy-order-entry.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/customers.js'), 'utf8');

// 剥注释（保留字符串）
function stripComments(s) {
  let out = '', i = 0, state = 'code', quote = '';
  while (i < s.length) {
    const c = s[i], d = s[i + 1];
    if (state === 'code') {
      if (c === '/' && d === '/') { state = 'line'; i += 2; continue; }
      if (c === '/' && d === '*') { state = 'block'; i += 2; continue; }
      if (c === '"' || c === "'" || c === '`') { state = 'str'; quote = c; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c; } i++; continue; }
    if (state === 'block') { if (c === '*' && d === '/') { state = 'code'; i += 2; } else i++; continue; }
    if (c === '\\') { out += s[i + 1] || ''; i += 2; continue; }
    if (c === quote) { state = 'code'; quote = ''; }
    out += c; i++;
  }
  return out;
}
const code = stripComments(src);

function bodyOf(name, nextName) {
  const marker = '\n  ' + name + '(';
  const a = code.indexOf(marker);
  if (a < 0) return '';
  const b = code.indexOf('\n  ' + nextName + '(', a + marker.length);
  return code.slice(a, b > 0 ? b : a + 4000);
}

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name); } else { fail++; console.log('  ❌ ' + name); } }

const companyFor = bodyOf('companyFor', 'companyRemove');
const startFor = bodyOf('startFor', 'startForReg');
const startForReg = bodyOf('startForReg', 'goOrderFor');
const goOrderFor = bodyOf('goOrderFor', 'openOrphan');

ok(!!companyFor && !!startFor && !!startForReg && !!goOrderFor, '四个入口方法都能定位（companyFor/startFor/startForReg/goOrderFor）');

// 1) companyFor：按成员注册行 → startForReg；不得再用 archiveId 调 startFor
ok(/this\.startForReg\(\{\s*currentTarget:\s*\{\s*dataset:\s*\{\s*openid:\s*pick\.openid/.test(companyFor),
  'companyFor 以成员注册行的 openid 调 startForReg');
ok(!/this\.startFor\(/.test(companyFor), 'companyFor 不再拿 archiveId 去 startFor 查 archiveRows');
ok(/g\.members/.test(companyFor) && /archiveId/.test(companyFor), 'companyFor 仍优先选合并过档案的成员');
ok(/showToast/.test(companyFor), 'companyFor 无可用账号时明确提示，不静默 return');

// 2) startFor：查不到档案 → 反查 regRows 按 archiveId 回落 startForReg，否则提示
ok(/const id = e\.currentTarget\.dataset\.id/.test(startFor), 'startFor 先取 dataset.id');
ok(/if \(!c\) \{[\s\S]*?regRows\.find\([\s\S]*?archiveId === id[\s\S]*?startForReg\([\s\S]*?return;/.test(startFor),
  'startFor 查不到档案时回落注册客户行（同 archiveId）走 startForReg');
ok(/if \(!c\) \{[\s\S]*?showToast/.test(startFor), 'startFor 仍找不到时明确提示，不静默 return');
ok(!/if \(!c\) return;/.test(startFor), 'startFor 不存在裸 if (!c) return;');

// 3) startForReg：缺 / 查不到 openid 时提示
ok(/const oid = e\.currentTarget\.dataset\.openid/.test(startForReg), 'startForReg 先取 openid');
ok(/if \(!op\) \{[\s\S]*?showToast[\s\S]*?return;/.test(startForReg), 'startForReg 查不到注册行时明确提示');
ok(!/const op = this\.data\.regRows\.find\(x => x\.openid === e\.currentTarget\.dataset\.openid\);\s*if \(!op\) return;/.test(startForReg),
  'startForReg 不再静默 return');

// 4) 成功链路：写 adminFor + 跳宿主页产品栏
ok(/wx\.setStorageSync\('adminFor', payload\)/.test(goOrderFor), 'goOrderFor 写入 adminFor 上下文');
ok(/tabHost\.goTab\('index'/.test(goOrderFor), 'goOrderFor 走 tabHost.goTab(index) 回宿主页');

// 反向注入：旧写法必须被拒（防判据失效）
const oldCompanyFor = "  companyFor(e) {\n    const withArch = (g.members || []).find((x) => x.archiveId);\n    if (withArch) this.startFor({ currentTarget: { dataset: { id: withArch.archiveId } } });\n    else this.startForReg({ currentTarget: { dataset: { openid: g.members[0].openid } } });\n  },\n";
ok(/this\.startFor\(/.test(oldCompanyFor), '反向注入：旧 companyFor（含 this.startFor(）会被判据拒绝');
ok(!/this\.startForReg\(\{\s*currentTarget:\s*\{\s*dataset:\s*\{\s*openid:\s*pick\.openid/.test(oldCompanyFor),
  '反向注入：旧 companyFor 不满足新判据');
ok(!/if \(!c\) \{[\s\S]*?regRows\.find\([\s\S]*?archiveId === id/.test("startFor(e) { if (!c) return; }"),
  '反向注入：旧 startFor 静默 return 会被判据拒绝');
ok(!/if \(!op\) \{[\s\S]*?showToast[\s\S]*?return;/.test("if (!op) return;"),
  '反向注入：旧 startForReg 静默 return 会被判据拒绝');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
