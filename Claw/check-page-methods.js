// Claw/check-page-methods.js
// 🚨 防「页面里调了不存在的方法 → 抛 TypeError → 被 catch 成失败再弹第二个框」。
//
// 事故现场（2026-10-19，v1.3.47）：pages/admin/erp.js 的 syncGoods 结尾调
// this.loadGoods()，而这个页面根本没有这个方法 →
//   ① 「同步完成」弹窗刚出来；
//   ② 紧接着 TypeError 被 catch 抓住，又弹「同步失败」；
//   ③ 两个 wx.showModal 叠在一起，前一个的回调被顶掉 → 界面上卡着一个点不掉的框。
// 这类错误 node --check 查不出来（语法完全合法），只有真机点下去才炸。这里静态钉住。
//
// 规则：
//   R1  所有 pages/**/*.js 里 this.xxx( 的调用，必须有对应的方法定义
//       （Page({...}) 里的 name() / name: function() / name: (...) => 三种写法都认）
//   R2  「同步商品编号」这类长任务流程里不许出现 wx.showLoading —— mask 会把整个
//       小程序锁死（用户连返回都点不了），长任务只能把进度写到页面上。
//
// 运行：node Claw/check-page-methods.js
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MINI = path.join(ROOT, 'miniprogram');

// 框架/语言自带，不是页面方法
const BUILTIN = new Set([
  'setData', 'selectComponent', 'selectAllComponents', 'createSelectorQuery',
  'createIntersectionObserver', 'animate', 'getOpenerEventChannel', 'groupSetData',
  'triggerEvent', 'hasOwnProperty', 'apply', 'call', 'bind', 'toString', 'valueOf',
  // 官方 Page 实例方法：app.json tabBar.custom=true 时用来取自定义 tabBar 组件实例
  'getTabBar'
]);

// 第三方库不算（minified / vendor）
const SKIP = /(^|[\\/])(vendor|node_modules)[\\/]|\.min\.js$/;

let fileCount = 0;
let callCount = 0;
let fails = 0;
const failures = [];

// 把注释抹成等长空格：既不会把注释里的 this.xxx() 误判成调用，
// 又保证报错行号仍然准确（长度不变）。
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
}

function walk(dir) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (SKIP.test(p)) continue;
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      walk(p);
    } else if (e.name.endsWith('.js')) {
      checkFile(p);
    }
  }
}

function definedMethods(src) {
  const names = new Set();
  // name(...) {          / async name(...) {
  // 缩进 0~6 空格都认：Component 的 methods 是 4 空格，个别页面方法写成了顶格
  const r1 = /^[ \t]{0,6}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm;
  // name: function(...)  / name: async function(...)
  const r2 = /^[ \t]{0,6}([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?function\s*\(/gm;
  // name: (...) =>       / name: async (...) =>
  const r3 = /^[ \t]{0,6}([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?\([^)]*\)\s*=>/gm;
  let m;
  for (const re of [r1, r2, r3]) { while ((m = re.exec(src))) names.add(m[1]); }
  return names;
}

function checkFile(file) {
  fileCount++;
  const raw = fs.readFileSync(file, 'utf8');
  const src = stripComments(raw);
  const defined = definedMethods(src);
  const rel = file.replace(ROOT, '');

  // R1：this.xxx( 必须有定义
  //     例外：文件里存在 this.xxx = ... 的动态赋值（如 this.unsub = subscribeProducts(...)），
  //     那就不是「调了不存在的页面方法」，而是运行时挂上去的句柄。
  const dynamic = new Set();
  const dre = /\bthis\.([A-Za-z_$][\w$]*)\s*=(?!=)/g;
  let d;
  while ((d = dre.exec(src))) dynamic.add(d[1]);

  const cre = /\bthis\.([A-Za-z_$][\w$]*)\s*\(/g;
  let c;
  while ((c = cre.exec(src))) {
    const n = c[1];
    callCount++;
    if (BUILTIN.has(n) || defined.has(n) || dynamic.has(n)) continue;
    const line = src.slice(0, c.index).split('\n').length;
    fails++;
    failures.push(rel + ':' + line + ' → this.' + n + '() 未定义');
  }

  // R2：长任务流程禁止 showLoading（mask 锁死界面）
  const LONG_TASKS = ['syncGoods', 'syncErpGoods'];
  for (const fn of LONG_TASKS) {
    const i = src.indexOf(fn + '(');
    if (i < 0) continue;
    const j = src.indexOf('\n  },', i);
    const body = src.slice(i, j > 0 ? j : src.length);
    if (/wx\.showLoading\s*\(/.test(body)) {
      fails++;
      failures.push(rel + ' → ' + fn + ' 里用了 wx.showLoading（长任务会锁死界面，进度要写进页面）');
    }
  }
}

walk(path.join(MINI, 'pages'));

// ── R3（v1.6.32）：Component 的方法必须写在 methods 里 ──
//   WXML 里 bindtap/catchtap 绑定的方法名，必须能从该组件 JS 的 `methods: { ... }` 顶层找到；
//   之前 kb-panel 把 Page 的顶层方法直接搬到 Component 顶层 → 方法没挂到 this 上，按钮全部无反应。
(function checkComponents() {
  function walkDir(dir, out) {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return out; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (SKIP.test(p)) continue;
      if (e.isDirectory()) walkDir(p, out);
      else if (e.name.endsWith('.wxml')) out.push(p);
    }
    return out;
  }
  const wxmls = walkDir(path.join(MINI), []);
  for (const wf of wxmls) {
    const js = wf.replace(/\.wxml$/, '.js');
    if (!fs.existsSync(js)) continue;
    const jsrc = fs.readFileSync(js, 'utf8');
    if (!/\bComponent\s*\(/.test(jsrc)) continue;
    // tab-component（makeTabComponent）动态把 Page 配置转成 methods，方法就在文件顶层，不适用 R3
    if (/makeTabComponent\s*\(/.test(jsrc)) continue;
    const wsrc = fs.readFileSync(wf, 'utf8');
    // 取 methods 块的源码（从 `methods: {` 到与之配对的 `}`）
    const mi = jsrc.search(/\bmethods\s*:\s*\{/);
    let block = '';
    if (mi >= 0) {
      let i = jsrc.indexOf('{', mi), depth = 0;
      for (let k = i; k < jsrc.length; k++) {
        if (jsrc[k] === '{') depth++;
        else if (jsrc[k] === '}') { depth--; if (depth === 0) { block = jsrc.slice(i, k + 1); break; } }
      }
    }
    const defined = definedMethods(stripComments(block));
    const re = /(?:bind|catch)(?:tap|input|change|blur|confirm|longpress|scrolltolower)="([A-Za-z_$][\w$]*)"/g;
    let m;
    const missing = new Set();
    while ((m = re.exec(wsrc))) {
      // 只查静态方法名；动态绑定（{{...}}）跳过
      if (!defined.has(m[1])) {
        // 允许组件 properties / 数据里的名字或 Page 风格没用的
        missing.add(m[1]);
      }
    }
    // 过滤明显是 WXML 表达式误匹配的（正则只匹配字母开头方法名）
    for (const fn of missing) {
      fails++;
      failures.push(wf.replace(ROOT, '') + ' → 绑定的方法 ' + fn + ' 不在组件 methods 里（点击会无反应）');
    }
  }
})();

console.log('页面方法检查：扫描 ' + fileCount + ' 个页面 JS、' + callCount + ' 处 this.xxx() 调用，失败 ' + fails + ' 个');
failures.forEach((f) => console.log('  ✖ ' + f));
if (fails === 0) { console.log('  ✔ 所有页面方法调用都有定义；长任务流程无阻塞 loading'); process.exit(0); }
else process.exit(1);
