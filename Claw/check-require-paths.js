// Claw/check-require-paths.js
// 🚨 防「相对 require 层级写错 → 整页纯白」：遍历 miniprogram 下所有 JS，
//    凡 require 了相对路径，都按文件所在目录解析，找不到目标文件就判失败。
//    运行：node Claw/check-require-paths.js
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MINI = path.join(ROOT, 'miniprogram');

let checked = 0;
let fails = 0;
const failures = [];

function walk(dir) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      walk(p);
    } else if (e.name.endsWith('.js')) {
      checkFile(p);
    }
  }
}

function checkFile(file) {
  const src = fs.readFileSync(file, 'utf8');
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    const mod = m[1];
    if (mod.startsWith('.')) {
      checked++;
      const target = path.resolve(path.dirname(file), mod);
      const ok = fs.existsSync(target) ||
        fs.existsSync(target + '.js') ||
        fs.existsSync(target + '.json') ||
        fs.existsSync(path.join(target, 'index.js'));
      if (!ok) {
        fails++;
        failures.push(file.replace(ROOT, '') + ' → 解析不到 ' + mod);
      }
    }
  }
}

walk(MINI);

console.log('require 路径检查：扫描 ' + checked + ' 个相对引用，失败 ' + fails + ' 个');
failures.forEach((f) => console.log('  ✖ ' + f));
if (fails === 0) { console.log('  ✔ 全部相对引用均可解析'); process.exit(0); }
else process.exit(1);
