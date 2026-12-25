// Claw/check-version-display.js —— 通用设置页底部版本号守门（v1.5.162）
//
// 守的是什么：
//   1. utils/version.js 存在：优先取 wx.getAccountInfoSync().miniProgram.version，
//      开发版/读取失败回落 FALLBACK 常量，getVersionLabel 统一带 v 前缀；
//   2. settings.js 引入 version 并在 data + onLoad 里写入 appVersion；
//   3. settings.wxml 版本号放在最底部（.tail 之前），绑定 {{appVersion}}；
//   4. settings.wxss 有 .ver-line 居中灰字样式；
//   5. 反向注入：去掉任一线索判据必须失败。
//
// 运行：node Claw/check-version-display.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const versionSrc = fs.readFileSync(path.join(ROOT, 'miniprogram/utils/version.js'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/settings/settings.js'), 'utf8');
const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/settings/settings.wxml'), 'utf8');
const wxss = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/settings/settings.wxss'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name); } else { fail++; console.log('  ❌ ' + name); } }

// ---------- 真跑 version.js ----------
function loadVersion(wxStub) {
  const sandbox = { wx: wxStub, module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(versionSrc, sandbox);
  return sandbox.module.exports;
}
const withOfficial = loadVersion({ getAccountInfoSync: () => ({ miniProgram: { version: '1.5.162' } }) });
const withEmpty = loadVersion({ getAccountInfoSync: () => ({ miniProgram: {} }) });
const withNoApi = loadVersion({});
ok(withOfficial.getVersion() === '1.5.162', '体验版/线上版取微信上传版本号');
ok(withEmpty.getVersion() === require('../miniprogram/utils/version.js').FALLBACK, '开发版（miniProgram.version 为空）回落兜底常量');
ok(withNoApi.getVersion() === require('../miniprogram/utils/version.js').FALLBACK, '老基础库无 getAccountInfoSync 时回落兜底不报错');
ok(withOfficial.getVersionLabel() === 'v1.5.162', 'getVersionLabel 统一带 v 前缀');
ok(/const FALLBACK = '\d+\.\d+\.\d+'/.test(versionSrc), 'version.js 含 FALLBACK 常量（发版只改这一处）');

// ---------- settings.js 接线 ----------
ok(/require\('\.\.\/\.\.\/utils\/version'\)/.test(js), 'settings.js 引入 version 工具');
ok(/appVersion:\s*version\.getVersionLabel\(\)/.test(js), 'settings.js data 写入 appVersion');
ok(/onLoad\(\)/.test(js) && /appVersion: version\.getVersionLabel\(\)/.test(js.slice(js.indexOf('onLoad()'), js.indexOf('onLoad()') + 300)), 'settings.js onLoad 刷新 appVersion');

// ---------- settings.wxml 底部 ----------
const verIdx = wxml.indexOf('小程序版本 {{appVersion}}');
const tailIdx = wxml.indexOf('<view class="tail">');
ok(verIdx >= 0, 'settings.wxml 显示「小程序版本 {{appVersion}}」');
ok(tailIdx > verIdx, '版本号位于页面最底部（.tail 之前）');
ok(/class="ver-line"/.test(wxml), '版本号用 ver-line 样式类');

// ---------- settings.wxss 样式 ----------
const verCss = (wxss.match(/\.ver-line\s*\{[^}]*\}/) || [''])[0];
ok(/text-align:\s*center/.test(verCss), 'ver-line 居中');
ok(/font-size:\s*22rpx/.test(verCss), 'ver-line 小字不抢焦点');
ok(/color:\s*var\(--t3/.test(verCss), 'ver-line 用主题三级文字色（跟随夜间模式）');

// ---------- 反向注入 ----------
ok(!/appVersion/.test(wxml.replace('小程序版本 {{appVersion}}', '')), '反向注入：删掉版本号绑定 → 判据失败');
ok(!(loadVersion({ getAccountInfoSync: () => ({ miniProgram: { version: '' } }) }).getVersionLabel() === 'v'), '反向注入：版本号为空兜底不会显示光秃秃的 v');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
