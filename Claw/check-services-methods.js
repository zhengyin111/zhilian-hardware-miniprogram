#!/usr/bin/env node
// 客户端检查：页面调用的 services.<方法> 是否都在 services/*.js 导出里（v1.8.143 同类 bug 客户端版）
// 用法：node Claw/check-services-methods.js
const fs = require('fs');
const path = require('path');
const ROOT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, '..');
const MP = path.join(ROOT, 'miniprogram');

let bad = 0;
function walk(d, cb) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    const st = fs.statSync(p);
    if (st.isDirectory()) { if (f !== 'node_modules') walk(p, cb); }
    else if (f.endsWith('.js')) cb(p);
  }
}
function moduleExportKeys(src) {
  const set = new Set();
  const m = src.match(/module\.exports\s*=\s*\{([\s\S]*?)\};/);
  if (m) m[1].split(',').forEach(function (s) { const k = s.trim().split(':')[0].trim(); if (/^\w+$/.test(k)) set.add(k); });
  for (const mm of src.matchAll(/(?:^|\n)\s*(?:module\.)?exports\.(\w+)\s*=/g)) set.add(mm[1]);
  return set;
}

const svcExports = {};
walk(path.join(MP, 'services'), function (p) {
  svcExports[path.basename(p, '.js')] = moduleExportKeys(fs.readFileSync(p, 'utf8'));
});

walk(path.join(MP, 'pages'), function (p) {
  const src = fs.readFileSync(p, 'utf8');
  const aliases = {};
  for (const m of src.matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*require\(\s*['"][^'"]*services\/(\w+)(?:\.js)?['"]\s*\)/g)) aliases[m[1]] = m[2];
  Object.keys(aliases).forEach(function (alias) {
    const target = aliases[alias];
    const set = svcExports[target];
    if (!set || !set.size) return;
    const rel = path.relative(MP, p);
    for (const u of src.match(new RegExp('\\b' + alias + '\\.(\\w+)', 'g')) || []) {
      const key = u.slice(alias.length + 1);
      // 过滤① 字符串字面量里的「别名.键」（如存储键 wx.getStorageSync('ai.editItems')）
      // 过滤② 注释里的引用（如 // 数据来源：ai.editItems）
      const at = src.indexOf(u);
      const lineStart = src.lastIndexOf('\n', at) + 1;
      const lineBefore = src.slice(lineStart, at);
      const cm = lineBefore.lastIndexOf('//');
      let skip = false;
      if (cm >= 0 && !/['"]/.test(lineBefore.slice(cm))) skip = true; // 行内 // 且中间无引号 → 注释
      if (at > 0 && (src[at - 1] === '"' || src[at - 1] === "'" || src[at - 1] === '/' || src[at - 1] === '.')) skip = true;
      if (skip) continue;
      if (!set.has(key)) { console.log('✗ [' + rel + '] ' + alias + '.' + key + ' 不在 services/' + target + '.js 导出里'); bad++; }
    }
  });
});

console.log(bad ? ('发现 ' + bad + ' 处客户端方法缺失') : '✓ 页面调用的 services 方法全部存在');
process.exitCode = bad ? 1 : 0;
