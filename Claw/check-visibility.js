// Claw/check-visibility.js
// v1.3.54 商品隐藏 / 按型号删除 守门。
//
// 这两条链路的风险都不是「功能跑不起来」，而是**跑起来了但后果不可逆**：
//   ① productVisibility 一旦多写一个字段（价格/库存/映射），就是静默损坏数据；
//   ② 按型号删除一旦「猜着匹配」，打错一个字就误删别的货，且不可恢复；
//   ③ getProducts 的可见性过滤一旦误伤管理员，就变成「自己藏的货自己也找不回」；
//   ④ 过滤条件一旦不生效而没人知道，管理员会以为隐藏成功，用户却仍能下错单。
// 所以这里守的是**红线**，不是「有没有这个函数」。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const rd = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  ✓ ' + name); pass++; }
  catch (e) { console.log('  ✗ ' + name + '\n      ' + (e && e.message)); fail++; }
}
function a(cond, msg) { if (!cond) throw new Error(msg); }

// 剥注释：注释里为了说明历史问题会原样引用旧写法，直接 grep 全文永远为真
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const visSrc = rd('cloudfunctions/productVisibility/index.js');
const getSrc = rd('cloudfunctions/getProducts/index.js');
const apiSrc = rd('cloudfunctions/adminApi/index.js');
const prodSrc = rd('miniprogram/services/product.js');
const pageSrc = rd('miniprogram/pages/admin/products/products.js');

console.log('v1.3.54 商品隐藏 / 按型号删除 守门\n');

// ── 从 productVisibility 里抠出 update 的 data 对象，验证只写 visHidden ──
function extractUpdateData(src) {
  const i = src.indexOf('data: {');
  a(i > 0, 'productVisibility 里找不到 update 的 data 段');
  let depth = 0, end = i;
  for (let k = i; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}') { depth--; if (depth === 0) { end = k; break; } }
  }
  return src.slice(i, end + 1);
}

console.log('① 写入红线：只许改 visHidden');
t('productVisibility 的 update 只写 visHidden 与 updatedAt', () => {
  const data = extractUpdateData(visSrc);
  const keys = (data.match(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g) || [])
    .map((s) => s.replace(/\s*:/g, '').trim())
    .filter((k) => k !== 'data');
  const ok = keys.every((k) => k === 'visHidden' || k === 'updatedAt');
  a(ok, 'update 的 data 里出现了越界字段：' + keys.join('、') +
    '\n      这条通道只能改可见性，碰价格/库存/映射就是静默损坏数据');
});

t('productVisibility 绝不写价格 / 库存 / 映射字段', () => {
  const bad = ['retailPrice', 'wholesalePrice', 'dealerPrice', 'stock',
    'erpCode', 'ptypeid', 'erpGoodsId', 'erpMissing', 'pinned', 'pinOrder']
    .filter((k) => new RegExp('data\\s*:\\s*\\{[^}]*' + k + '\\s*:').test(visSrc));
  a(!bad.length, '隐藏通道里写了这些字段：' + bad.join('、'));
});

t('隐藏与置顶是两条独立通道，互不越界', () => {
  const pinSrc = rd('cloudfunctions/productPin/index.js');
  const pinData = extractUpdateData(pinSrc);
  a(!/visHidden/.test(pinData), 'productPin 里出现了 visHidden —— 排序通道不允许改可见性');
  a(!/pinned|pinOrder/.test(visSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')),
    'productVisibility 里出现了置顶字段 —— 隐藏通道不允许改排序');
});

// ── 鉴权 ──
console.log('\n② 鉴权红线');
t('写入口必须是管理员，且鉴权失败一律拒绝（不因异常放行）', () => {
  const code = strip(visSrc);
  a(/role\s*===\s*'admin'/.test(code), '缺少管理员判定');
  a(/catch\s*\([^)]*\)\s*\{\s*admin\s*=\s*false\s*;?\s*\}/.test(code),
    '鉴权异常时没有置为 false —— 云函数读库失败会变成「谁都可能是管理员」');
  a(/if\s*\(\s*!admin\s*\)\s*return\s*\{\s*success:\s*false/.test(code),
    '非管理员没有在写库前被拦下');
});

t('adminApi 的隐藏接口挂在鉴权路由表里（不是 open 通道）', () => {
  a(/'products\.visibility':\s*\{\s*fn:\s*apiProductsVisibility\s*\}/.test(apiSrc),
    'products.visibility 没有注册进 ACTIONS');
  const line = apiSrc.slice(apiSrc.indexOf("'products.visibility'"));
  a(!/open:\s*true/.test(line.slice(0, 80)), 'products.visibility 被标成了 open（免鉴权）');
});

// ── 过滤口径 ──
console.log('\n③ 过滤口径：管理员绝不能被自己的隐藏操作伤到');
t('getProducts 对管理员不套可见性过滤', () => {
  const code = strip(getSrc);
  a(/const\s+hideHidden\s*=\s*!isAdmin/.test(code),
    '没有用 !isAdmin 决定是否过滤 —— 管理员若也被过滤，藏起来的货就再也找不回');
});

t('用 neq(1) 而非等值查，绝不能把「从未写过该字段」的历史商品漏掉', () => {
  const code = strip(getSrc);
  a(/visHidden:\s*_\.neq\(1\)/.test(code),
    '可见性条件不是 neq(1)：等值查询会把绝大多数从未被写过该字段的商品全部漏掉，' +
    '等于「一开隐藏功能商品就清空」');
  a(!/where\(\{\s*visHidden:\s*0\s*\}\)/.test(code), '出现了 where({visHidden: 0}) 等值查询');
});

t('过滤失效时必须兜底重跑，绝不把「查不到」说成「没有商品」', () => {
  const code = strip(getSrc);
  a(/visFilterDegraded\s*=\s*true/.test(code), '没有记录过滤降级状态');
  a(/buildQuerySafe\(false\)|buildQuery\(false\)/.test(code),
    '没有去掉可见性条件重跑的兜底 —— 条件一旦不生效，商品会整体消失，' +
    '管理员会以为商品被删了并跑去重建数据（不可逆误操作）');
});

t('🚨 降级判据是「本来有货」，绝不是「rows 为空」', () => {
  // 翻页翻过最后一页（skip > 总数）时 rows 天然为空，这是**正常**的翻页结束。
  // 若把它当降级信号，会凭空拉回 100 条且 hasMore=true，前端据此继续翻 → 死循环拉到底。
  // 这条是 v1.3.54 首版真踩到的坑（getproducts_harness 的 skip=300 用例当场报红）。
  const code = strip(getSrc);
  const s = code.indexOf('visFilterDegraded = true');
  a(s > 0, '找不到降级标记位置');
  const guard = code.slice(code.lastIndexOf('if (hideHidden', s), s);
  a(/count\(\)/.test(guard),
    '降级分支没有先 count 确认「本来有货」—— 翻页越界会被误判成降级，' +
    '凭空拉回一页并把 hasMore 置真，前端会一路翻到底');
  a(/wouldHave\s*>\s*0/.test(guard), '降级分支没有判 wouldHave > 0');
  a(/hasMore\s*=\s*paged\s*\?/.test(guard),
    '兜底重跑没有按分页语义重算 hasMore —— 无条件置 true 会造成死循环拉到底');
});

t('商品缓存读取路径全部过隐藏过滤（冷启动先渲缓存那一路）', () => {
  const code = strip(prodSrc);
  a(/function\s+dropHidden/.test(code), 'services/product.js 里没有 dropHidden');
  const fn = code.slice(code.indexOf('function dropHidden'));
  a(/auth\.isAdmin\(\)/.test(fn.slice(0, 900)),
    'dropHidden 没有对管理员放行 —— 管理员会看不到自己藏的货');
  // getAllProducts / peekProducts / commit 三条出口都不能漏
  ['getAllProducts', 'peekProducts', 'commit'].forEach((name) => {
    const start = code.indexOf('function ' + name);
    a(start > 0, 'services/product.js 里找不到 ' + name);
    const body = code.slice(start, start + 2600);
    const need = name === 'commit' ? 'dropHidden(list)' : 'dropHidden';
    a(body.indexOf(need) >= 0, name + ' 的返回路径没有过 dropHidden —— 冷启动会先渲出已隐藏商品');
  });
  a(/visHidden:\s*p\.visHidden\s*===\s*1\s*\?\s*1\s*:\s*0/.test(code),
    '落盘缓存的瘦身字段里漏了 visHidden —— 冷启动会闪一下再消失');
});

// ── 按型号删除 ──
console.log('\n④ 按型号删除：绝不许猜');
t('匹配顺序是 精确 → 归一化，没有第三层模糊匹配', () => {
  const code = strip(pageSrc);
  const m = code.match(/exact\[k\]\s*\|\|\s*norm\[normKeyLocal\(m\)\]/);
  a(m, '找不到「精确 → 归一化」两级匹配链');
  const fnStart = code.indexOf('matchDelModels()');
  const body = code.slice(fnStart, fnStart + 2000);
  a(!/indexOf\(\s*item\.model\s*\)|\.startsWith\(|\.includes\(/.test(body),
    'matchDelModels 里出现了子串/前缀匹配 —— 删除是不可恢复操作，打错一个字就会误删别的货');
});

t('对不上的型号必须如实列出，绝不静默跳过', () => {
  const code = strip(pageSrc);
  const start = code.indexOf('matchDelModels()');
  const body = code.slice(start, start + 2000);
  a(/miss\.push/.test(body), '没有把对不上的型号收集起来');
  a(/else\s+miss\.push\(m\)/.test(body), '匹配失败时没有进 miss 分支');
});

t('必须先预览、再二次确认，绝不「粘贴即删除」', () => {
  const code = strip(pageSrc);
  a(/delModelPreview/.test(pageSrc), '没有预览态字段');
  a(/if\s*\(!pv\s*\|\|\s*!pv\.hits\.length\)/.test(code),
    '没有「未预览就拦下」的前置校验 —— 直接点删除会误删');
  const s = code.indexOf('confirmDelByModel()');
  const body = code.slice(s, s + 1400);
  a(/await\s+confirm\(/.test(body), '删除前没有二次确认弹窗');
  a(/confirmColor:\s*'#EF4444'/.test(body), '删除确认没有用红色警示色');
});

t('归一化键只去空白 + 大写，不做会误伤的不同字符折叠', () => {
  const code = strip(pageSrc);
  const s = code.indexOf('function normKeyLocal');
  a(s > 0, '找不到 normKeyLocal');
  const body = code.slice(s, s + 300);
  a(/replace\(\/\\s\+\/g,\s*''\)/.test(body), 'normKeyLocal 没有去空白');
  a(/toUpperCase\(\)/.test(body), 'normKeyLocal 没有统一大小写');
  // 折叠 - / _ 的典型写法是 replace(/\W+/g,'') 或 replace(/[-_]/g,'')：
  // 一旦这么写，AP-740 与 AP740 会互相匹配到，属误删风险。
  const folds = ['[-_]', '\\W', '[^a-z0-9]', '[^A-Za-z0-9]'];
  const hit = folds.filter((f) => body.indexOf(f) >= 0);
  a(!hit.length,
    'normKeyLocal 出现了会折叠分隔符的写法 ' + hit.join(' / ') +
    ' —— 会让 AP-740 与 AP740 互相匹配到，属误删风险');
});

// ── 可逆性 ──
console.log('\n⑤ 可逆性：隐藏必须随时能全量撤回');
t('隐藏 ≠ 删除：管理页必须同时提供隐藏与恢复两条路', () => {
  const code = strip(pageSrc);
  ['hideSelected', 'showSelected', 'hideUnmapped', 'showAllHidden'].forEach((m) => {
    a(code.indexOf(m + '(') > 0 || code.indexOf(m + ' ()') > 0, '管理页缺少方法 ' + m);
  });
  a(/删除|不可恢复/.test(pageSrc), '隐藏的确认文案里应说明「数据不会删除」，避免管理员不敢用');
});

t('隐藏成功后必须 invalidateProducts()，否则用户端缓存仍是旧的', () => {
  const code = strip(pageSrc);
  const s = code.indexOf('async _writeVisibility');
  a(s > 0, '找不到 _writeVisibility');
  const body = code.slice(s, s + 2600);
  a(/invalidateProducts\(\)/.test(body),
    '隐藏/恢复后没有作废本地商品缓存 —— 冷启动会先渲旧缓存，用户仍看得到已隐藏商品');
});

t('批量隐藏按 40 分片（云函数单次上限 50），不能一次全塞', () => {
  const code = strip(pageSrc);
  const s = code.indexOf('async hideUnmapped');
  a(s > 0, '找不到 hideUnmapped');
  const body = code.slice(s, s + 2000);
  const m = body.match(/CHUNK\s*=\s*(\d+)/);
  a(m, 'hideUnmapped 没有分片');
  a(Number(m[1]) <= 50, '分片 ' + m[1] + ' 超过云函数单次上限 50，必然整批失败');
  a(/showLoading\(\{\s*title:\s*'隐藏/.test(body),
    '上千件商品的长任务没有进度提示 —— 管理员会以为卡死并重复点击');
});

t('部分失败必须报「部分未生效」，不能报全部成功', () => {
  const code = strip(pageSrc);
  const s = code.indexOf('async _writeVisibility');
  const body = code.slice(s, s + 2600);
  a(/部分未生效/.test(body), '没有区分部分失败，会让人以为隐藏全生效了');
  a(/res\.verified\s*\|\|\s*res\.updated/.test(body),
    '没有用回读校验（verified）判断真实落库条数 —— doc().update() 会静默 0 行');
});

console.log('\n───────────────────────');
console.log(fail === 0 ? `${pass} 断言：${pass} 通过 / 0 失败` : `${pass + fail} 断言：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
