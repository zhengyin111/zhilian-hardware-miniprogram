// Claw/check-cf-deps.js
// 🚨 防「云函数 node_modules 装坏 → 线上 -504002 Cannot find module」：
//    凡云函数目录里存在 node_modules，就在该目录下逐个 require 它 package.json
//    声明的依赖，任一依赖加载失败即判失败。
//    典型症状：多个云函数**并发**跑 npm install，共用 ~/.npm/_cacache 互相写坏产物，
//    文件随机缺失（axios/lib/axios.js、./constant、./binary、dist/index.js …），
//    而 npm install 不会补回磁盘上「它以为已存在」的缺失文件 → 必须整目录删干净重装。
//    运行：node Claw/check-cf-deps.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CF = path.join(ROOT, 'cloudfunctions');

let checkedFns = 0;
let ok = 0;
let bad = 0;
let skipped = 0;
const failures = [];
const skippedList = [];

let dirs = [];
try {
  dirs = fs.readdirSync(CF, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
} catch (e) {
  console.log('读不到 cloudfunctions 目录：' + ((e && e.message) || e));
  process.exit(1);
}

for (const fn of dirs) {
  const dir = path.join(CF, fn);
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) continue;

  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    bad++;
    failures.push(fn + ' → package.json 解析失败');
    continue;
  }

  const deps = Object.keys(pkg.dependencies || {});
  if (!deps.length) continue;

  if (!fs.existsSync(path.join(dir, 'node_modules'))) {
    // 本地没装依赖 → 由云端安装，不在本检查范围内，仅提示
    skipped++;
    skippedList.push(fn);
    continue;
  }

  checkedFns++;
  const probe = [
    'const ds=' + JSON.stringify(deps) + ';',
    'let b=0;',
    'ds.forEach(function(d){try{require(d)}catch(e){b++;' +
      'console.log("FAIL\\t"+d+"\\t"+String(e.message).split("\\n")[0])}});',
    'process.exit(b?1:0);'
  ].join('');

  try {
    execFileSync(process.execPath, ['-e', probe], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000
    });
    ok++;
  } catch (e) {
    bad++;
    const out = ((e && e.stdout && e.stdout.toString()) || '').trim();
    if (!out) {
      failures.push(fn + ' → 依赖加载失败（无详细输出）');
    } else {
      out.split('\n').map((s) => s.trim()).filter(Boolean).forEach((line) => {
        const p = line.split('\t');
        failures.push(fn + ' → ' + (p[1] || line) + (p[2] ? ' :: ' + p[2] : ''));
      });
    }
  }
}

console.log('云函数依赖完整性检查：检查 ' + checkedFns + ' 个（有本地 node_modules），通过 ' + ok + '，失败 ' + bad);
if (skipped) {
  console.log('  ↷ 依赖交由云端安装（无本地 node_modules）：' + skippedList.join('、'));
}
failures.forEach((f) => console.log('  ✖ ' + f));
if (bad === 0) {
  console.log('  ✔ 所有本地依赖均可正常加载');
  process.exit(0);
}
console.log('  ⚠ 修复：逐目录【串行】删净 node_modules 后 npm install --omit=dev；');
console.log('        切勿并发安装（共用 _cacache 会互相写坏），装完立即重跑本检查再部署');
process.exit(1);
