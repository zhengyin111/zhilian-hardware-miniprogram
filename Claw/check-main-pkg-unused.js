// Claw/check-main-pkg-unused.js
// 「主包未使用文件」守门 —— 对齐微信开发者工具「代码质量扫描」的
//   「主包内不应存在主包未使用的 JS 文件」这一项（未通过会显示在提审/上传报告里）。
//
// 判定口径（与工具一致的大意）：从主包入口做「可达性」BFS，凡是主包内、但主包
// 自己永远走不到的 JS 文件，就是未使用文件。典型来源：某个 service / util 只被
// 分包页面 require（分包页面在 pages/**/，属分包），主包却留着它。
//   ▶ 修法不是删文件，而是把它挪进引用它的那个分包内（对齐 pages/order/services 的既有约定）。
//
// 入口：app.js + app.json 的 pages（主包页面）+ 各级 .json 的 usingComponents。
// 边：.js 里的 require('相对路径')；.json 里的 usingComponents。
// 运行：node Claw/check-main-pkg-unused.js     （失败退出 1）
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MINI = path.join(ROOT, 'miniprogram');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, name) { if (cond) { pass++; } else { fail++; fails.push(name); } }
function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } }
function isFile(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }

const appJson = JSON.parse(read(path.join(MINI, 'app.json')) || '{}');
const mainPages = appJson.pages || [];
const subs = appJson.subpackages || appJson.subPackages || [];
const subRoots = subs.map(function (s) { return path.join(MINI, s.root); });

function inSub(p) {
  return subRoots.some(function (r) { return p === r || p.indexOf(r + path.sep) === 0; });
}

// 相对/绝对(以 miniprogram 为根)请求 → 真实文件
function resolveReq(fromFile, req) {
  if (!req) return null;
  if (req.charAt(0) !== '.' && req.charAt(0) !== '/') return null; // npm 包 / plugin://
  const base = req.charAt(0) === '/'
    ? path.join(MINI, req)
    : path.resolve(path.dirname(fromFile), req);
  const cands = [base, base + '.js', base + '.json',
    path.join(base, 'index.js'), path.join(base, 'index.json')];
  for (let i = 0; i < cands.length; i++) if (isFile(cands[i])) return cands[i];
  return null;
}

// ---- 1. 从主包入口做可达性 BFS ----
const seen = Object.create(null);
const queue = [];
function push(f) {
  if (!f || seen[f] || !isFile(f)) return;
  seen[f] = true;
  queue.push(f);
}

push(path.join(MINI, 'app.js'));
push(path.join(MINI, 'app.json'));
mainPages.forEach(function (p) {
  push(path.join(MINI, p + '.js'));
  push(path.join(MINI, p + '.json'));
});

const REQ_RE = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
while (queue.length) {
  const f = queue.shift();
  const ext = path.extname(f);
  if (ext === '.js') {
    const src = read(f) || '';
    REQ_RE.lastIndex = 0;
    let m;
    while ((m = REQ_RE.exec(src))) push(resolveReq(f, m[1]));
  } else if (ext === '.json') {
    let j = null;
    try { j = JSON.parse(read(f) || '{}'); } catch (e) { j = null; }
    const uc = (j && j.usingComponents) || {};
    Object.keys(uc).forEach(function (k) {
      const v = uc[k];
      if (typeof v !== 'string' || v.indexOf('plugin://') === 0 || v.charAt(0) === '@') return;
      const base = v.charAt(0) === '/'
        ? path.join(MINI, v)
        : path.resolve(path.dirname(f), v);
      ['.js', '.json', ''].forEach(function (sfx) { push(base + sfx); });
    });
  }
}

// ---- 2. 枚举主包内 JS，找不可达的 ----
function walk(dir, out) {
  fs.readdirSync(dir).forEach(function (n) {
    const p = path.join(dir, n);
    if (fs.statSync(p).isDirectory()) walk(p, out); else out.push(p);
  });
}
const allFiles = [];
walk(MINI, allFiles);

// 自定义组件（同级 .json 里 component:true）不算「JS 文件」范畴 —— 微信那边它们走
// 「主包内不应存在主包未使用的组件」这一项单独判定，这里单列提示、不判失败。
function isComponentJs(p) {
  if (!p.endsWith('.js')) return false;
  const j = read(p.slice(0, -3) + '.json');
  if (!j) return false;
  try { return JSON.parse(j).component === true; } catch (e) { return false; }
}

const mainJs = allFiles.filter(function (p) {
  return p.endsWith('.js') && !inSub(p) && !isComponentJs(p);
});
const unused = mainJs.filter(function (p) { return !seen[p]; });

// 组件类的「仅被分包引用」只做提示
const mainCompJs = allFiles.filter(function (p) {
  return p.endsWith('.js') && !inSub(p) && isComponentJs(p) && !seen[p];
});

ok(unused.length === 0, '主包内无「主包未使用」的 JS 文件');

// 给出来源提示：谁（分包/主包）在引用它（含 .json 的 usingComponents）
const rel = function (p) { return path.relative(ROOT, p); };
const refs = Object.create(null);
function addRef(target, from) {
  if (!target) return;
  if (!refs[target]) refs[target] = [];
  refs[target].push(from);
}
allFiles.forEach(function (f) {
  if (f.endsWith('.js')) {
    const src = read(f) || '';
    REQ_RE.lastIndex = 0;
    let m;
    while ((m = REQ_RE.exec(src))) addRef(resolveReq(f, m[1]), f);
  } else if (f.endsWith('.json')) {
    let j = null;
    try { j = JSON.parse(read(f) || '{}'); } catch (e) { j = null; }
    const uc = (j && j.usingComponents) || {};
    Object.keys(uc).forEach(function (k) {
      const v = uc[k];
      if (typeof v !== 'string' || v.indexOf('plugin://') === 0 || v.charAt(0) === '@') return;
      const base = v.charAt(0) === '/' ? path.join(MINI, v) : path.resolve(path.dirname(f), v);
      addRef(isFile(base + '.js') ? base + '.js' : null, f);
    });
  }
});
function ownersOf(p) {
  const list = refs[p] || [];
  if (!list.length) return '无人引用';
  return '仅被 ' + list.map(function (f) {
    return rel(f) + (inSub(f) ? '（分包）' : '（主包）');
  }).join('、') + ' 引用';
}

if (unused.length) {
  console.log('主包内未使用的 JS 文件（主包入口走不到）：');
  unused.forEach(function (p) { console.log('  ✖ ' + rel(p) + '   ← ' + ownersOf(p)); });
  console.log('  ▶ 修法：把这些文件挪进引用它的分包目录内（分包可引用主包，主包不能引用分包）。');
}

if (mainCompJs.length) {
  console.log('提示（非失败）——主包自定义组件只被分包引用，微信归「组件」项单独判定：');
  mainCompJs.forEach(function (p) { console.log('  · ' + rel(p) + '   ← ' + ownersOf(p)); });
}

console.log('主包未使用文件守门：通过 ' + pass + '，失败 ' + fail);
fails.forEach(function (f) { console.log('  ✖ ' + f); });
process.exit(fail ? 1 : 0);
