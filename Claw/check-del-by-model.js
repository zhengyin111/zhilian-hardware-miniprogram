// Claw/check-del-by-model.js
// v1.3.54「按型号批量删除」真实匹配逻辑回归。
//
// 为什么必须**真跑**而不是文本匹配：
//   这里的风险是「打错一个字删错货」，而文本匹配看不出匹配链的真实行为 ——
//   例如「归一化把 - 也折叠了」在源码里只是少一个字符，只有真跑才会暴露
//   AP740 误命中 AP-740。所以这里把页面里的真实实现抠出来直接执行。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/products/products.js'), 'utf-8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const clean = strip(src);

// 取页面里真实的 normKeyLocal
const nm = clean.match(/function normKeyLocal\(m\)\s*\{[\s\S]*?\n\}/)[0];
const normKeyLocal = eval('(' + nm + ')');

// 取页面里真实的 matchDelModels，挂成对象以便 this 生效
const i = clean.indexOf('matchDelModels() {');
const j = clean.indexOf('async confirmDelByModel');
const body = clean.slice(i, j);
const wxMock = { showToast() { throw new Error('__TOAST__'); } };
const impl = new Function('normKeyLocal', 'wx', 'return ({' + body + '\n})')(normKeyLocal, wxMock);

// 🚨 用例数据必须**无歧义**：早先这里放了一条 model='ap 740'，
//    它的归一化键正好是 'AP740'，于是「AP740 不该命中 AP-740」那条断言
//    其实是**自己造的矛盾用例**—— 命中它才是正确行为。
//    教训：匹配类断言必须先确认归一化键不与别的样本撞车，否则测的是数据不是代码。
//    这里让「异形样本」与「连字符样本」的归一化键彻底不同：异形走大小写+空格，
//    连字符型号保持原样，两者键不相等，才能真正验证「连字符不被折叠」。
const PRODUCTS = [
  { id: 'a', model: 'AP-740', name: '锐捷AP' },
  { id: 'b', model: 'sg  308', name: '异形写法（大小写+多空格，无连字符）' },
  { id: 'c', model: 'S2910', name: '交换机' },
  { id: 'd', model: 'RG-S2910', name: '路由' },
  { id: 'e', model: '', name: '无型号' }
];

let out = null;
const ctx = {
  data: { delModelText: '', products: PRODUCTS },
  setData(v) { out = Object.assign({}, out, v); }
};
const inst = Object.assign(impl, ctx);

let pass = 0, fail = 0;
function a(c, m) { if (!c) throw new Error(m); }
function t(name, text, check) {
  out = null;
  ctx.data.delModelText = text;
  let toasted = false;
  try { inst.matchDelModels(); }
  catch (e) { toasted = (e && e.message === '__TOAST__'); }
  try { check(out && out.delModelPreview, toasted); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + e.message); fail++; }
}

console.log('v1.3.54 按型号删除 · 真实匹配逻辑\n');

t('精确匹配只命中一条', 'AP-740', (pv) => {
  a(pv.hits.length === 1, '应只命中 1 条，实际 ' + pv.hits.length);
  a(pv.hits[0].id === 'a', '命中了 ' + pv.hits[0].id);
  a(pv.miss.length === 0, '不该有 miss');
});

t('归一化兜底：大小写 + 多空格仍能匹配同一款', 'SG  308', (pv) => {
  a(pv.hits.length === 1, '应命中 1 条，实际 ' + pv.hits.length);
  a(pv.hits[0].id === 'b', '命中了 ' + pv.hits[0].id);
  a(pv.miss.length === 0, '不该有 miss');
});

t('🚨 连字符不被折叠（AP740 ≠ AP-740）', 'AP740', (pv) => {
  a(pv.hits.length === 0, 'AP740 命中了 ' + pv.hits.length + ' 条 —— 归一化折叠了连字符，属误删风险');
  a(pv.miss.length === 1, 'AP740 应进 miss');
});

t('对不上的型号如实进 miss，绝不静默跳过', 'NOPE-123', (pv) => {
  a(pv.hits.length === 0, '不该命中');
  a(pv.miss.length === 1 && pv.miss[0] === 'NOPE-123', 'miss 应为 NOPE-123');
});

t('混合输入：命中的与对不上的分开列', 'AP-740\nNOPE-1\nS2910', (pv) => {
  a(pv.total === 3, 'total 应为 3，实际 ' + pv.total);
  a(pv.hits.length === 2, '应命中 2 条，实际 ' + pv.hits.length);
  a(pv.miss.length === 1, '应有 1 条 miss');
});

t('重复型号只算一次', 'AP-740\nAP-740\nap-740', (pv) => {
  a(pv.hits.length === 1, '重复未去重，实际 ' + pv.hits.length);
  a(pv.dup.length === 2, 'dup 应为 2，实际 ' + pv.dup.length);
});

t('逗号 / 顿号 / 分号分隔都能吃', 'AP-740，S2910;RG-S2910', (pv) => {
  a(pv.total === 3, 'total 应为 3，实际 ' + pv.total);
  a(pv.miss.length === 0, '不该有 miss');
});

t('空输入被拦下：提示「请先粘贴型号」且不产出预览', '   \n  ', (pv, toasted) => {
  a(toasted, '空输入没有弹提示 —— 用户会面对一个点了没反应的按钮');
  a(pv === null, '空输入不应产出预览 —— 否则用户会以为「删 0 个」也算成功');
});

t('只有分隔符没有内容：同样拦下', '，、;\n', (pv, toasted) => {
  a(toasted, '纯分隔符输入应被拦下');
  a(pv === null, '纯分隔符不应产出预览');
});

console.log('\n───────────────────────');
console.log(fail === 0 ? `${pass} 断言：${pass} 通过 / 0 失败` : `${pass + fail} 断言：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
