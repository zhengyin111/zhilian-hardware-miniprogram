// 守门：商品读取链路必须「坏得看得见」——失败原因必须能上屏，且云函数必须不裸抛。
//
// 🚨 为什么必须有这个守门（2026-10-15 真实事故）：
//   线上首页与商品管理页同时显示「云端调用失败 / 云函数没通」，但页面只给这一句话。
//   「云函数超时(-504003) / 未部署(-501000) / 返回体超 1MB / 代码异常」四种完全不同的故障
//   长得一模一样，只能靠猜（这次就白白多花了两个往返）。教训有两条：
//     ① **失败原因必须显示出来**：services/product 记 lastError，首页与商品管理页都绑上去；
//     ② **云函数绝不允许异常裸抛**：裸抛时客户端只拿到一个 errCode，正文什么都没有，
//        必须兜成正常返回体 + diag（ms / err），把真相交给页面。
//   顺带修掉一个同根 bug：身份(users)读失败原先会把 dbReady 置 false，
//   于是 users 一抖动 → 商品列表整片空白，页面还显示「库里暂无商品」——把"没读到"说成了"没有数据"。
//
// 断言前先剥注释：否则「注释里写着 dbReady=false」会被当成真代码，断言全程假绿/假红。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }
function stripComments(s) {
  // 剥 /* */ 与 //（避开 http:// 这类协议头），逐行处理保证不跨行误吃
  return s.replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(function (l) { return l.replace(/(^|[^:])\/\/.*$/, '$1'); })
    .join('\n');
}

const FILES = {
  gp: 'cloudfunctions/getProducts/index.js',
  prod: 'miniprogram/services/product.js',
  idxJs: 'miniprogram/pages/index/index.js',
  idxWxml: 'miniprogram/pages/index/index.wxml',
  prdJs: 'miniprogram/pages/admin/products/products.js',
  prdWxml: 'miniprogram/pages/admin/products/products.wxml'
};

// 每条断言：给定（已剥注释的）文件内容，返回 true=通过。
// mutate 用来自证断言有牙齿：把代码改坏后必须变红，否则说明断言是哑的。
const CHECKS = [
  {
    id: 'G1', file: 'gp', desc: 'getProducts 必须有异常兜底（exports.main 包 try/catch，不再裸抛）',
    test: function (c) { return /exports\.main\s*=\s*async[\s\S]*?try\s*\{[\s\S]*?await\s+handle\s*\([\s\S]*?\}\s*catch\s*\(/.test(c.gp); },
    mutate: function (c) { c.gp = c.gp.replace(/exports\.main = async \(event\) => \{[\s\S]*$/, 'exports.main = handle;\n'); return c; }
  },
  {
    id: 'G2', file: 'gp', desc: '两条返回路径都要带 diag（ms / err），否则页面无从定位',
    test: function (c) { return (c.gp.match(/diag:\s*\{/g) || []).length >= 2 && /ms:\s*Date\.now\(\)\s*-\s*t0/.test(c.gp) && /err:\s*dbErr/.test(c.gp); },
    mutate: function (c) { c.gp = c.gp.split('ms: Date.now() - t0').join('ms: 0'); return c; }
  },
  {
    id: 'G3', file: 'gp', desc: '身份(users)读失败不得把商品一起判死（catch 内不许出现 dbReady = false）',
    test: function (c) {
      const i = c.gp.indexOf('usersErr = String');
      if (i < 0) return false;
      return !/dbReady\s*=\s*false/.test(c.gp.slice(Math.max(0, i - 400), i));
    },
    mutate: function (c) { c.gp = c.gp.replace('usersErr = String', 'dbReady = false;\n    usersErr = String'); return c; }
  },
  {
    id: 'G4', file: 'gp', desc: '分页模式必须带稳定排序 orderBy(_id)，否则翻页会重复/漏文档',
    test: function (c) { return /if\s*\(paged\)\s*\{[\s\S]{0,400}?orderBy\('_id',\s*'asc'\)/.test(c.gp); },
    mutate: function (c) { c.gp = c.gp.replace(/if \(paged\) \{/, 'if (false) {'); return c; }
  },
  {
    id: 'G5', file: 'prod', desc: 'services/product 捕获到失败后必须记 lastError（失败原因的唯一来源）',
    test: function (c) { return /catch\s*\(e\)\s*\{[\s\S]{0,900}?lastError\s*=\s*\{/.test(c.prod); },
    // 注入必须把**所有** lastError 赋值都改坏：只改第一处时，后面还有一处 catch 仍满足正则 →
    // 断言照样绿，等于没测（2026-11-26 发现的原「注入后仍为绿」）。
    mutate: function (c) { c.prod = c.prod.split('lastError = {').join('lastError = null && {'); return c; }
  },
  {
    id: 'G6', file: 'prod', desc: '失败原因文案只有一个出口（getLastErrorText 必须定义且从 module.exports 导出）',
    // ⚠️ 旧判据钉的是「getLastErrorText 紧贴导出块结尾」，导出列表一长（后面加了
    //    getProductsHealth / isLoadIncomplete）就恒定变红。真正要守的是「定义存在 + 在导出对象里」。
    test: function (c) {
      return /function getLastErrorText\s*\(/.test(c.prod)
        && /module\.exports\s*=\s*\{[\s\S]*?\bgetLastErrorText\b[\s\S]*?\n\};/.test(c.prod);
    },
    mutate: function (c) { c.prod = c.prod.replace(/\n  getLastErrorText,/, ''); return c; }
  },
  {
    id: 'G7', file: 'prod', desc: '主路径失败必须回落到分页重取；前端每页 ≤500（服务端 wantLimit 上限，见 G7b）',
    // ⚠️ 旧判据写「每页 ≤100」是云函数**单次 get**的硬上限，不是接口上限：
    //    服务端已经内部按 100 分片并发取（wantLimit = min(500, limit)），前端 400/页是设计值。
    //    判据因此改为「≤500」+「服务端确实分片」（G7b）两条一起守。
    test: function (c) {
      const m = c.prod.match(/const PAGE = (\d+)/);
      if (!m || Number(m[1]) > 500) return false;
      return /await fetchPaged\(/.test(c.prod) && /function fetchPaged/.test(c.prod);
    },
    mutate: function (c) { c.prod = c.prod.replace('await fetchPaged(', 'await Promise.resolve([] || '); return c; }
  },
  {
    id: 'G7b', file: 'gp', desc: '单页 limit 必须由服务端按 100 分片取（直接 limit(400) 会被静默截断到 100）',
    test: function (c) {
      return /const wantLimit = Math\.min\(500,/.test(c.gp)
        && /skip\(startSkip \+ i \* LIMIT\)\.limit\(lim\)\.get\(\)/.test(c.gp);
    },
    mutate: function (c) { c.gp = c.gp.replace('const wantLimit = Math.min(500,', 'const wantLimit = Math.min(5000,'); return c; }
  },
  {
    id: 'G8', file: 'prod', desc: '分页每页独立容错（单页失败不当成已拉完，也不拖垮整批）',
    // ⚠️ 旧判据要求 `.catch(...)=>null` 直接挂在 map 链上、失败就 stop。
    //    v1.5.4 之后改成更强的写法：fetchOneSkip 内部 catch + 一次重试，
    //    失败页收进 missed 本轮末尾补拉，补拉仍失败才置 lastFetchComplete=false 并停止后翻。
    //    「一页失败不拖垮整体」的本质没变，所以判据跟着实现走，并额外钉住「失败页不能宣告到底」。
    test: function (c) {
      return /function fetchOneSkip\([\s\S]{0,400}?\.catch\(function \(\) \{ return null; \}\);/.test(c.prod)
        && /results\.forEach\(function \(r, i\) \{[\s\S]{0,220}?missed\.push/.test(c.prod)
        && /if \(!lastFetchComplete\) break;/.test(c.prod)
        && /if \(r\.hasMore !== true\) stop = true;/.test(c.prod);
    },
    mutate: function (c) { c.prod = c.prod.replace('if (!lastFetchComplete) break;', ''); return c; }
  },
  {
    id: 'G9', file: 'idxWxml', desc: '首页空状态必须显示失败原因（loadErr）',
    test: function (c) { return /\{\{loadErr\}\}/.test(c.idxWxml) && /loadErr:\s*getLastErrorText\(\)/.test(c.idxJs); },
    mutate: function (c) { c.idxJs = c.idxJs.replace('loadErr: getLastErrorText()', 'loadErr: ""'); return c; }
  },
  {
    id: 'G10', file: 'prdWxml', desc: '商品管理页失败横幅必须显示失败原因（readErr）',
    test: function (c) { return /\{\{readErr\}\}/.test(c.prdWxml) && /readErr:\s*readErr/.test(c.prdJs) && /readErr:\s*''/.test(c.prdJs); },
    mutate: function (c) { c.prdJs = c.prdJs.replace('readErr: readErr', 'readErr: ""'); return c; }
  }
];

const raw = {};
Object.keys(FILES).forEach(function (k) { raw[k] = read(FILES[k]); });

let pass = 0, fail = 0;
console.log('商品读取链路诊断守门（' + CHECKS.length + ' 断言）\n');
CHECKS.forEach(function (ch) {
  const clean = {};
  Object.keys(raw).forEach(function (k) { clean[k] = stripComments(raw[k]); });
  const got = ch.test(clean);
  if (got) { pass++; console.log('✔ ' + ch.id + ' ' + ch.desc); }
  else { fail++; console.log('❌ ' + ch.id + ' ' + ch.desc + '  [' + ch.file + ']'); }
});

console.log('\n—— 反向注入自检（改坏 → 必须变红，否则断言是哑的）');
CHECKS.forEach(function (ch) {
  const clean = {};
  Object.keys(raw).forEach(function (k) { clean[k] = stripComments(raw[k]); });
  const broken = ch.mutate(JSON.parse(JSON.stringify(clean)));
  const changed = Object.keys(clean).some(function (k) { return clean[k] !== broken[k]; });
  const stillGreen = ch.test(broken);
  if (changed && !stillGreen) { pass++; console.log('✔ ' + ch.id + ' 注入后变红（断言有效）'); }
  else { fail++; console.log('❌ ' + ch.id + ' 注入' + (changed ? '后仍为绿 → 断言无效' : '未生效（脚本自身要修）')); }
});

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
