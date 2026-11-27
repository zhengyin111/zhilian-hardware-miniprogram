#!/usr/bin/env node
// Claw/admin_web_harness.js
// 网页后台前端的离线回归。用 vm 沙箱加载 admin-web/app.js，mock 掉 DOM 与接口，
// 验证「价格表解析 + 匹配 + 预览」这条链路的正确性。
//
// 🚨 为什么必须单独跑：后台的表格解析是**照着**小程序端 prices.js 重写的，
//    两套实现迟早会漂移。这里直接把两边的解析函数都拉出来做**对拍**：
//    同一批输入喂给小程序端和网页端，输出必须逐字段一致。
//    任何一边改了规则而另一边没跟上，这条立刻红。
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const R = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
function ok(c, label, extra) {
  if (c) { pass++; console.log('✅ ' + label); }
  else { fail++; console.log('❌ ' + label + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); }
}

// ---------------------------------------------------------------- 抠函数
// ⚠️ 不要用 `/function X\([\s\S]*?\n\}/` —— 非贪婪会在函数体里任意一个
//    「行尾是 }」的 if/for 语句处提前收尾，抠出**残缺函数**，
//    症状是 harness 明明加载成功却报「变量未定义」，很容易误判成代码 bug。
//    这里改成数花括号配对，拿到完整的函数体。
function extractFn(src, name) {
  const start = src.indexOf('function ' + name);
  if (start < 0) return null;
  const braceAt = src.indexOf('{', start);
  if (braceAt < 0) return null;
  let depth = 0;
  for (let i = braceAt; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return null;
}

// ---------------------------------------------------------------- 小程序端解析
// 只抠纯函数，**不整体 eval 页面脚本**（它顶层 require xlsx / wx，会抛错）。
// 抠出来的函数在独立 context 里跑，保证与网页端同一套输入同一套输出。
function loadMpParsers() {
  const src = R('miniprogram/pages/admin/prices/prices.js');
  const ctx = {
    Math: Math, Number: Number, String: String, isFinite: isFinite,
    Object: Object, Array: Array, JSON: JSON
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);

  const aliasM = src.match(/const HEAD_ALIAS = \{[\s\S]*?\n\};/m);
  if (aliasM) {
    vm.runInContext(aliasM[0] + '\nthis.HEAD_ALIAS = HEAD_ALIAS;', ctx);
  }
  const out = {};
  const names = ['normKey', 'normModel', 'parsePrice', 'locateHeader'];
  for (let i = 0; i < names.length; i++) {
    const body = extractFn(src, names[i]);
    if (!body) continue;
    vm.runInContext(body + '\nthis.' + names[i] + ' = ' + names[i] + ';', ctx);
    out[names[i]] = ctx[names[i]];
  }
  out.HEAD_ALIAS = ctx.HEAD_ALIAS;
  return out;
}

// ---------------------------------------------------------------- 网页端解析
function loadWebParsers() {
  const src = R('admin-web/app.js');
  const ctx = {
    console: console, Math: Math, Number: Number, String: String, isFinite: isFinite,
    Object: Object, Array: Array, JSON: JSON, location: { search: '' },
    sessionStorage: { getItem: function () { return null; }, setItem: function () {} },
    fetch: function () {}, document: { getElementById: function () { return null; }, addEventListener: function () {} },
    window: {}, setTimeout: setTimeout, Blob: function () {}, URL: { createObjectURL: function () {}, revokeObjectURL: function () {} }
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  // 页面脚本在顶层直接跑 document.getElementById(...).addEventListener，会炸；
  // 所以只抠出需要的纯函数，不整体执行。
  const names = ['normKey', 'normModel', 'parsePrice', 'locateHeader'];
  const out = {};
  for (let i = 0; i < names.length; i++) {
    const re = new RegExp('function ' + names[i] + '\\s*\\([\\s\\S]*?\\n\\}', 'm');
    const m = src.match(re);
    if (!m) continue;
    vm.runInContext(m[0] + '\nthis.' + names[i] + ' = ' + names[i] + ';', ctx);
    out[names[i]] = ctx[names[i]];
  }
  const aliasM = src.match(/const HEAD_ALIAS = \{[\s\S]*?\n\};/m);
  if (aliasM) {
    vm.runInContext(aliasM[0] + '\nthis.HEAD_ALIAS = HEAD_ALIAS;', ctx);
    out.HEAD_ALIAS = ctx.HEAD_ALIAS;
  }
  return out;
}

const mp = loadMpParsers();
const web = loadWebParsers();

console.log('\n—— W. 纯函数对拍（网页端 vs 小程序端）——');
['normKey', 'normModel', 'parsePrice'].forEach(function (n) {
  ok(typeof web[n] === 'function', 'W0.' + n + ' 网页端存在');
  ok(typeof mp[n] === 'function', 'W0m.' + n + ' 小程序端可加载（用于对拍）');
  if (typeof mp[n] === 'function' && typeof web[n] === 'function') {
    const cases = {
      normKey: ['型号', ' 零售价 ', '产品型号（mm）', 'MODEL', ''],
      normModel: ['RG-EG2105 V2', '  ap-740 ', 'ＳＷ－８Ｐ', '', null],
      parsePrice: ['', '1,280', '¥1580', '￥99.50', '-', '—', '/', 'abc', '0', '-5', 1280, null, undefined, '  ']
    }[n] || [];
    let allSame = true;
    const diff = [];
    cases.forEach(function (c) {
      let a, b;
      try { a = mp[n](c); } catch (e) { a = 'ERR'; }
      try { b = web[n](c); } catch (e) { b = 'ERR'; }
      const same = (a === b) || (a !== a && b !== b);   // NaN 相等
      if (!same) { allSame = false; diff.push({ in: c, mp: String(a), web: String(b) }); }
    });
    ok(allSame, 'W1.' + n + ' 两端输出逐例一致', diff.slice(0, 4));
  }
});

// 表头别名必须完全一致（改了一边没改另一边 = 用户表格读不出来）
ok(
  web.HEAD_ALIAS && mp.HEAD_ALIAS &&
  JSON.stringify(web.HEAD_ALIAS) === JSON.stringify(mp.HEAD_ALIAS),
  'W2 HEAD_ALIAS 两端完全一致',
  web.HEAD_ALIAS && mp.HEAD_ALIAS ? '' : '有端没抠到'
);

// ---------------------------------------------------------------- 网页端单独行为
console.log('\n—— W. 网页端行为 ——');

const PRICE_SAMPLES = [
  // [用例名, 矩阵, 期望有效行数, 期望异常行数]
  ['空单元格=不改', [
    ['型号', '零售价', '成本价', '经销商价'],
    ['AP-740', 950, '', '']
  ], 1, 0],
  ['表头乱序也能读', [
    ['经销商价', '型号', '成本价', '零售价'],
    [118, 'AP-740', 700, 900]
  ], 1, 0],
  ['批发价认作经销商价', [
    ['型号', '零售价', '批发价'],
    ['AP-740', 900, 650]
  ], 1, 0],
  ['无表头按顺序读', [
    ['AP-740', 900, 700, 650]
  ], 1, 0],
  ['千分位与货币符号', [
    ['型号', '零售价'],
    ['AP-740', '¥1,280']
  ], 1, 0],
  ['表头前有说明行也能跳过', [
    ['2026年10月价格表', '', ''],
    ['型号', '零售价'],
    ['AP-740', 900]
  ], 1, 0],
  ['型号为空整行拦下', [
    ['型号', '零售价'],
    ['', 100],
    ['AP-740', 900]
  ], 1, 1],
  ['价格非数字整行拦下', [
    ['型号', '零售价'],
    ['AP-740', '面议'],
    ['SW-8P', 320]
  ], 1, 1],
  ['型号不存在也要算有效行（交给匹配阶段判 notFound）', [
    ['型号', '零售价'],
    ['NOT-EXIST-01', 100],
    ['AP-740', 900]
  ], 2, 0]
];

// 网页端的 matrixToRows / matchRows 需要 XLSX 未加载状态，直接抠纯逻辑跑
function webMatrixToRows(matrix) {
  const ctx = {
    Math: Math, Number: Number, String: String, isFinite: isFinite,
    Object: Object, Array: Array, JSON: JSON
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const src = R('admin-web/app.js');
  // ⚠️ 常量的收尾符必须区分：PRICE_COLS 是数组 `];`、HEAD_ALIAS 是对象 `};`。
  //    两者用同一个正则时，数组那条会一路吞到下一个 `};`（也就是把 HEAD_ALIAS 也吃进来），
  //    后面再单独注入一次 HEAD_ALIAS 就撞 "already declared"。
  const consts = [
    ['PRICE_COLS', '\\n\\];'],
    ['HEAD_ALIAS', '\\n\\};']
  ];
  for (let i = 0; i < consts.length; i++) {
    const m = src.match(new RegExp('const ' + consts[i][0] + ' = [\\s\\S]*?' + consts[i][1]));
    if (m) vm.runInContext(m[0], ctx);
  }
  const fns = ['normKey', 'normModel', 'parsePrice', 'locateHeader', 'matrixToRows'];
  for (let i = 0; i < fns.length; i++) {
    const body = extractFn(src, fns[i]);
    if (body) vm.runInContext(body + '\nthis.' + fns[i] + ' = ' + fns[i] + ';', ctx);
  }
  return ctx.matrixToRows(matrix);
}

PRICE_SAMPLES.forEach(function (s) {
  const label = s[0], matrix = s[1], wantOk = s[2], wantInvalid = s[3];
  let out;
  try { out = webMatrixToRows(matrix); }
  catch (e) { ok(false, 'W3 ' + label, e.message); return; }
  const okRows = out.rows ? out.rows.length : 0;
  const badRows = out.invalid ? out.invalid.length : 0;
  ok(okRows === wantOk && badRows === wantInvalid,
    'W3 ' + label + '（有效 ' + okRows + ' / 异常 ' + badRows + '）',
    { got: { ok: okRows, invalid: badRows }, want: { ok: wantOk, invalid: wantInvalid } });
});

// 「空 = 不改」必须在解析结果里表现为 null，而不是 0
(function () {
  const out = webMatrixToRows([['型号', '零售价', '成本价'], ['AP-740', 950, '']]);
  const r = (out.rows || [])[0] || {};
  ok(r.wholesalePrice === null, 'W4 空单元格解析为 null（不是 0，否则会把成本价清零）', r.wholesalePrice);
  ok(r.retailPrice === 950, 'W4b 有值单元格解析为数字', r.retailPrice);
})();

// 非数字必须**整行被拦下**（不能悄悄变成 0 混进有效行）
(function () {
  const out = webMatrixToRows([['型号', '零售价'], ['AP-740', '面议']]);
  ok((out.rows || []).length === 0, 'W5 非数字价格那行不进入有效行', out.rows);
  ok((out.invalid || []).length === 1 && /不是数字/.test(out.invalid[0].reason),
    'W5b 非数字价格进了异常明细并说明原因', out.invalid);
})();

// ---------------------------------------------------------------- 匹配阶段
// 把 matchRows 也拉出来跑，重点验两条：空档不提交、型号对不上只报 notFound
function webMatchRows(rows, invalidRows, index) {
  const ctx = {
    Math: Math, Number: Number, String: String, isFinite: isFinite,
    Object: Object, Array: Array, JSON: JSON
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  const src = R('admin-web/app.js');
  const consts = [['PRICE_COLS', '\\n\\];'], ['HEAD_ALIAS', '\\n\\};']];
  for (let i = 0; i < consts.length; i++) {
    const m = src.match(new RegExp('const ' + consts[i][0] + ' = [\\s\\S]*?' + consts[i][1]));
    if (m) vm.runInContext(m[0], ctx);
  }
  const fns = ['normKey', 'normModel', 'parsePrice', 'locateHeader', 'matrixToRows', 'fmtMoney', 'matchRows'];
  for (let i = 0; i < fns.length; i++) {
    const body = extractFn(src, fns[i]);
    if (body) vm.runInContext(body + '\nthis.' + fns[i] + ' = ' + fns[i] + ';', ctx);
  }
  // matchRows 内部读 priceIndex（模块级变量）→ 塞进 context
  ctx.priceIndex = index;
  return ctx.matchRows(rows, invalidRows || []);
}

(function () {
  const index = {
    exact: { 'AP-740': { model: 'AP-740', retailPrice: 900, wholesalePrice: 700, dealerPrice: 650 } },
    loose: { 'RG-EG2105V2': { model: 'RG-EG2105 V2', retailPrice: 1580, wholesalePrice: 1280, dealerPrice: 1180 } }
  };

  // 1) 精确命中 + 只改一档
  let r = webMatchRows([{ row: 2, model: 'AP-740', retailPrice: 950, wholesalePrice: null, dealerPrice: null }], [], index);
  ok(r.submit.length === 1, 'M1 精确命中生成 1 条待提交', r.submit.length);
  ok(r.submit[0].retailPrice === 950, 'M1b 提交值带上新零售价');
  ok(r.submit[0].wholesalePrice === null, 'M1c 空档以 null 上报（云端=不改这一档）');

  // 2) 型号不存在 → notFound，绝不猜
  r = webMatchRows([{ row: 2, model: 'NOPE-01', retailPrice: 100, wholesalePrice: null, dealerPrice: null }], [], index);
  ok(r.submit.length === 0 && r.notFound.length === 1, 'M2 型号不存在只进 notFound，不提交', { s: r.submit.length, nf: r.notFound.length });

  // 3) 归一化命中（Excel 里少个空格）
  r = webMatchRows([{ row: 2, model: 'RG-EG2105V2', retailPrice: 1600, wholesalePrice: null, dealerPrice: null }], [], index);
  ok(r.submit.length === 1 && r.submit[0].model === 'RG-EG2105 V2', 'M3 归一化命中且上报库里的型号', r.submit[0]);
  ok(r.stat.loose === 1, 'M3b 归一化命中被计数', r.stat.loose);

  // 4) 价格没变 → 不提交（不写库、审计不留噪声）
  r = webMatchRows([{ row: 2, model: 'AP-740', retailPrice: 900, wholesalePrice: null, dealerPrice: null }], [], index);
  ok(r.submit.length === 0, 'M4 价格没变不生成提交行', r.submit);
  ok(r.stat.ok === 1 && r.stat.changed === 0, 'M4b 统计区分「匹配上」与「要改」', r.stat);

  // 5) 三档全空 → 不提交
  r = webMatchRows([{ row: 2, model: 'AP-740', retailPrice: null, wholesalePrice: null, dealerPrice: null }], [], index);
  ok(r.submit.length === 0, 'M5 三档全空不提交', r.submit);

  // 6) 重复型号后行覆盖前行
  //    ⚠️ 第二行写成 'ap 740' 是**故意的**：它精确匹配不到、只能靠归一化命中
  //    （normModel 会去掉空格，'ap 740' 与 'AP-740' 同键）。
  //    所以 loose 索引里必须也有这条，否则第二行会进 notFound 而不是覆盖前行。
  r = webMatchRows([
    { row: 2, model: 'AP-740', retailPrice: 950, wholesalePrice: null, dealerPrice: null },
    { row: 3, model: 'ap 740', retailPrice: 999, wholesalePrice: null, dealerPrice: null }
  ], [], {
    exact: { 'AP-740': { model: 'AP-740', retailPrice: 900, wholesalePrice: 700, dealerPrice: 650 } },
    loose: { AP740: { model: 'AP-740', retailPrice: 900, wholesalePrice: 700, dealerPrice: 650 } }
  });
  ok(r.notFound.length === 0, 'M6 两行都匹配上（第二行走归一化）', r.notFound);
  ok(r.submit.length === 1 && r.submit[0].retailPrice === 999, 'M6b 重复型号后行覆盖前行', r.submit);
  ok(r.dupModels.length === 1 && r.dupModels[0] === 'ap 740', 'M6c 重复型号被告知', r.dupModels);
})();

// ---------------------------------------------------------------- 后台安全
console.log('\n—— W. 后台安全约束 ——');
const appSrc = R('admin-web/app.js');
const apiSrc = R('cloudfunctions/adminApi/index.js');
ok(/sessionStorage\.setItem\(TOKEN_KEY/.test(appSrc), 'W6 token 存 sessionStorage（关标签页即失效）');
ok(!/localStorage\.setItem\(TOKEN_KEY/.test(appSrc), 'W7 token 不落 localStorage');
ok(/if \(!API_BASE\)/.test(appSrc), 'W8 接口未配置时明确报错，不静默失败');
ok(/PRICE_BATCH = 80/.test(appSrc), 'W9 价格按 80 行一片分批（云函数 3 秒上限）');
ok(/confirm\(/.test(appSrc), 'W10 写操作有确认框');
ok(!/api\('products\.update'[\s\S]{0,80}stock/.test(appSrc), 'W11 前端也不走库存写入');
ok(/已取消/.test(appSrc), 'W12 删除取消路径有明确反馈');

console.log('\n网页后台回归：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
