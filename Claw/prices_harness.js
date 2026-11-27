// Claw/prices_harness.js
// 价格维护页离线回归：把页面 JS 塞进 vm 沙箱，验证「表格解析 → 型号匹配 → 提交范围」这条链。
//
// 为什么值得单独测：批量改价是本项目唯一一处「一次手滑就能把 1900 款成本价清零」的入口。
// 这里盯死的四件事：
//   ① 空单元格必须=不改（不是 0）；
//   ② 型号大小写/空格差异要能对上，但「对不上」绝不许猜；
//   ③ 价格没变化的行不进提交队列（避免审计日志被噪声淹没）；
//   ④ 非法价格整行拦下，不许半截写入。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'miniprogram/pages/admin/prices/prices.js');

let captured = null;
const requireMock = function (p) {
  if (p.indexOf('vendor') >= 0) throw new Error('xlsx not in sandbox'); // 走 libError 分支，解析函数本身不依赖它
  if (p.indexOf('utils/auth') >= 0) return { isAdmin: function () { return true; } };
  if (p.indexOf('utils/cloud') >= 0) return { callFunction: async function () { return {}; } };
  if (p.indexOf('services/product') >= 0) {
    return {
      getRealProducts: async function () { return { list: [], source: 'db' }; },
      invalidateProducts: function () {}
    };
  }
  return {};
};

const sandbox = {
  console: console,
  Page: function (o) { captured = o; },
  require: requireMock,
  setTimeout: setTimeout,
  Promise: Promise,
  wx: {
    showToast: function () {},
    showModal: function () {},
    showLoading: function () {},
    hideLoading: function () {},
    pageScrollTo: function () {},
    setClipboardData: function () {},
    chooseMessageFile: function () {},
    getFileSystemManager: function () { return {}; },
    env: { USER_DATA_PATH: '/tmp' }
  }
};

vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(SRC, 'utf8'), sandbox);

if (!captured) {
  console.error('❌ 页面 JS 没有调用 Page()，沙箱加载失败');
  process.exit(1);
}

function newPage() {
  const p = {};
  Object.keys(captured).forEach(function (k) { p[k] = captured[k]; });
  p.data = JSON.parse(JSON.stringify(captured.data));
  p.setData = function (patch) {
    const self = this;
    Object.keys(patch || {}).forEach(function (k) { self.data[k] = patch[k]; });
  };
  return p;
}

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('✅ ' + label); }
  else { fail++; console.log('❌ ' + label + (extra ? '  → ' + JSON.stringify(extra) : '')); }
}

// 商品库索引：故意混入大小写/空格差异，模拟 ERP 与 Excel 不同来源
function makeIdx() {
  const list = [
    { _id: 'a1', model: 'RG-EG2105 V2', retailPrice: 1580, wholesalePrice: 1280, dealerPrice: 1180, stock: 10 },
    { _id: 'a2', model: 'AP-740', retailPrice: 900, wholesalePrice: 700, dealerPrice: 650, stock: 3 },
    { _id: 'a3', model: 'SW-8P', retailPrice: 320, wholesalePrice: 240, dealerPrice: 220, stock: 0 },
    { _id: 'a4', model: 'CAB-3M', retailPrice: 12, wholesalePrice: 8, dealerPrice: 7, stock: 200 }
  ];
  const exact = {};
  const loose = {};
  list.forEach(function (p) {
    exact[p.model] = p;
    loose[String(p.model).replace(/\s+/g, '').toUpperCase()] = p;
  });
  return { exact: exact, loose: loose, list: list };
}

function run(matrix, idx) {
  const p = newPage();
  p._idx = idx || makeIdx();
  p.applyMatrix(matrix, 'test.xlsx');
  return p;
}

// ---------- 1. 表头乱序 + 别名（批发价 = 经销商价） ----------
let p = run([
  ['产品型号', '经销商价', '零售价', '成本价'],
  ['RG-EG2105V2', '1180', '1580', '1280']
]);
ok(p.data.step === 'preview', 'C1 解析后进入预览态');
ok(p.data.stat.ok === 1 && p.data.stat.notFound === 0, 'C2 表头乱序也能对上型号', p.data.stat);
ok(p.data.stat.loose === 1, 'C3 去空格后命中记为「归一化匹配」');
ok(p.data.previewList[0].changes.length === 3, 'C4 三档价都解析到');
ok(p.data.stat.changed === 0, 'C5 价格全都一致 → 无变化');

// ---------- 2. 空单元格 = 不改这一档 ----------
p = run([
  ['型号', '零售价', '成本价', '经销商价'],
  ['AP-740', '999', '', '']
]);
ok(p.data.stat.changed === 1, 'C6 只改零售价也算有变化');
ok(p.data.previewList[0].changes.length === 1, 'C7 空价格格不产生 changes 项', p.data.previewList[0].changes);
const row = p._submitRows[0];
ok(row.retailPrice === 999 && row.wholesalePrice === null && row.dealerPrice === null,
  'C8 提交行里空格位是 null（云端=不改），不是 0', row);

// ---------- 3. 明确写 0 才是改成 0 ----------
p = run([
  ['型号', '零售价'],
  ['AP-740', '0']
]);
ok(p._submitRows[0].retailPrice === 0, 'C9 写 0 会被当成「改成 0」原样提交');

// ---------- 4. 型号对不上：绝不猜 ----------
p = run([
  ['型号', '零售价'],
  ['RG-EG2105-V3', '1500']
]);
ok(p.data.stat.notFound === 1 && p.data.stat.ok === 0, 'C10 库中没有的型号进 notFound，不硬配');
ok((p._submitRows || []).length === 0, 'C11 未匹配行不进提交队列');

// ---------- 5. 非法价格整行拦下 ----------
p = run([
  ['型号', '零售价', '成本价'],
  ['AP-740', '面议', '700']
]);
ok(p.data.stat.invalid === 1 && p.data.stat.ok === 0, 'C12 非数字价格整行拦下（不做半截写入）');
ok(/不是数字/.test(p.data.invalid[0].reason), 'C13 非法原因说清是哪一档', p.data.invalid[0]);

p = run([
  ['型号', '零售价'],
  ['AP-740', '-5']
]);
ok(p.data.stat.invalid === 1, 'C14 负数拦下');

p = run([
  ['型号', '零售价', '成本价', '经销商价'],
  ['AP-740', '', '', '']
]);
ok(p.data.stat.invalid === 1 && /全为空/.test(p.data.invalid[0].reason), 'C15 三档全空的行报「没有要改的内容」');

// ---------- 6. 千分位 / 货币符号 ----------
p = run([
  ['型号', '零售价'],
  ['CAB-3M', '¥1,280.00']
]);
ok(p._submitRows[0].retailPrice === 1280, 'C16 "¥1,280.00" 解析为 1280', p._submitRows[0]);

// ---------- 7. 无表头：按 型号/零售/成本/经销 顺序 ----------
p = run([
  ['SW-8P', '300', '230', '210']
]);
ok(p.data.stat.ok === 1 && p.data.stat.changed === 1, 'C17 无表头时按默认列序解析');
ok(p._submitRows[0].dealerPrice === 210, 'C18 第 4 列落到经销商价');

// ---------- 8. 重复型号：以最后一行为准并提示 ----------
p = run([
  ['型号', '零售价'],
  ['AP-740', '910'],
  ['AP-740', '920']
]);
ok(p.data.dupModels.length === 1, 'C19 重复型号被标记', p.data.dupModels);
ok(p._submitRows.length === 1 && p._submitRows[0].retailPrice === 920, 'C20 重复时以最后一行为准');

// ---------- 9. 提交行用「库里的型号」上报 ----------
p = run([
  ['型号', '零售价'],
  ['rg-eg2105v2', '1680']
]);
ok(p._submitRows[0].model === 'RG-EG2105 V2', 'C21 上报用库里型号（避免写入时对不上）', p._submitRows[0]);

// ---------- 10. 粘贴文本：制表符（Excel 复制）/ CSV ----------
if (typeof sandbox.textToMatrix === 'function') {
  p = run(sandbox.textToMatrix('型号\t零售价\nCAB-3M\t15'));
  ok(p.data.stat.ok === 1 && p._submitRows[0].retailPrice === 15, 'C22 制表符分隔（Excel 直接复制）可解析');

  p = run(sandbox.textToMatrix('型号,零售价\nCAB-3M,16'));
  ok(p.data.stat.ok === 1 && p._submitRows[0].retailPrice === 16, 'C23 逗号 CSV 可解析');

  const m = sandbox.textToMatrix('"型号","零售价"\n"CAB-3M","17"');
  ok(m.length === 2 && m[1][1] === '17', 'C24 CSV 双引号包裹可解析', m);
} else {
  console.log('（跳过 C22~C24：沙箱未暴露 textToMatrix）');
}

console.log('\n价格维护回归：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
