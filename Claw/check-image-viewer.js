// Claw/check-image-viewer.js
// 商品详情「看大图 + 右下角保存到相册」专项守门：
//   A 结构：组件四件套 / 分包内自包含（不得漂到主包）/ 页面正确注册
//   B 入口：主图可点、有「查看大图」角标、浮层挂在页面根层、导航栏配色成对开关
//   C 保存链路：cloud:// 必须先落本地（客户端字段是 tempFilePath）、
//              绝不混用服务端的 fileContent、http 走普通下载、
//              saveImageToPhotosAlbum 只吃本地路径、失败按类别给「能照做」的人话
//   D 组件行为：下载按钮必须 catchtap、防连点闸门在任何 await 之前、
//              swiper 必须显式给高度、失败走 modal 展示人话、loading 必被收掉
//
// 🚨 断言前先剥注释：本文件（以及被测代码）的注释里大量出现 fileContent / bindtap 这类
//    被断言的关键字，不剥就会「自己把自己喂成通过」——本项目已踩过这个坑。
// 运行：node Claw/check-image-viewer.js
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MINI = path.join(ROOT, 'miniprogram');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, name) { if (cond) { pass++; } else { fail++; fails.push(name); } }
function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } }
// 去注释：块注释 + 行注释（用 (^|[^:]) 避开 http:// cloud:// 这类）
function strip(src) {
  if (!src) return '';
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
// 取某个方法体（从 `名(` 起，到下一个同级 `\n  }` 结束），用于「顺序」类断言
function methodBody(src, name) {
  const s = strip(src);
  const i = s.indexOf(name + '(');
  if (i < 0) return '';
  const j = s.indexOf('\n  }', i);
  return s.slice(i, j < 0 ? i + 1200 : j);
}

const CMP = path.join(MINI, 'pages/product/components/image-viewer');
const P_ALBUM = path.join(MINI, 'pages/product/services/album.js');
const cmpJs = read(path.join(CMP, 'index.js'));
const cmpWxml = read(path.join(CMP, 'index.wxml'));
const cmpWxss = read(path.join(CMP, 'index.wxss'));
const cmpJson = read(path.join(CMP, 'index.json'));
const album = read(P_ALBUM);
const pageJs = read(path.join(MINI, 'pages/product/detail.js'));
const pageWxml = read(path.join(MINI, 'pages/product/detail.wxml'));
const pageWxss = read(path.join(MINI, 'pages/product/detail.wxss'));
const pageJson = read(path.join(MINI, 'pages/product/detail.json'));

const albumCode = strip(album);
const cmpCode = strip(cmpJs);
const pageCode = strip(pageJs);

/* ---- A. 结构：分包内自包含 ---- */
ok(!!cmpJs && !!cmpWxml && !!cmpWxss && !!cmpJson, 'A1 组件四件套齐备（js/wxml/wxss/json）');
ok(!!album, 'A2 保存服务 pages/product/services/album.js 存在');
// 🚨 只被 product 分包引用 → 必须留在分包内，否则微信「代码质量扫描」报「主包内不应存在主包未使用的 JS 文件」
ok(P_ALBUM.indexOf(path.join(MINI, 'pages/product') + path.sep) === 0, 'A3 album 服务落在 product 分包内');
ok(CMP.indexOf(path.join(MINI, 'pages/product') + path.sep) === 0, 'A4 组件落在 product 分包内');
ok(!fs.existsSync(path.join(MINI, 'utils/album.js')),
  'A5 主包 utils/ 下没有第二份 album（想「顺手放主包复用」的复制品一律拦下）');
ok(!fs.existsSync(path.join(MINI, 'components/image-viewer/index.js')),
  'A6 主包 components/ 下没有第二份 image-viewer');
(function () {
  const appJson = JSON.parse(read(path.join(MINI, 'app.json')) || '{}');
  const roots = (appJson.subpackages || appJson.subPackages || []).map(function (s) { return s.root; });
  ok(roots.indexOf('pages/product') >= 0, 'A7 app.json 里 pages/product 确实是分包根');
})();
ok(!!pageJson && /"image-viewer"\s*:\s*"\/pages\/product\/components\/image-viewer\/index"/.test(pageJson),
  'A8 detail.json 注册了 image-viewer 组件');
ok(!!cmpJson && JSON.parse(cmpJson).component === true, 'A9 组件 json 声明 component:true');

/* ---- B. 入口：主图可点 + 角标 + 浮层挂页面根层 ---- */
// ⚠️ 判据放宽到「主图区域内能点开」，不再钉死绑定位置：
//    现在的实现把 bindtap 挂在 swiper 里的 <image> 上（外加右下角「查看大图」角标），
//    而不是外层 .gallery —— 外层挂 tap 会和 swiper 的滑动手势抢事件，那样才是错的。
// v1.6.28：主图外面多了一层图片卡片 .gallery-card（承载彩带/雪堆），.gallery 仍包住 bindtap 即可
ok(/class="gallery"[\s\S]{0,900}?bindtap="openViewer"/.test(pageWxml), 'B1 主图可点开大图（openViewer 挂在主图区域内）');
// 2026-12-17 P1：class 上追加了 tap-scale / tap-bg 反馈类，判据按 class 令牌匹配，
// 不再钉死「class=\"gallery-zoom\"」这种整串写法（否则补按压反馈会把守门误判成功能丢失）。
ok(/class="[^"]*\bgallery-zoom\b/.test(pageWxml) && /查看大图/.test(pageWxml), 'B2 主图右下角有「查看大图」角标（否则用户不知道能点）');
ok(/<image-viewer[\s\S]{0,260}?show="\{\{viewerShow\}\}"[\s\S]{0,120}?images="\{\{product\.images\}\}"/.test(pageWxml),
  'B3 浮层拿到 viewerShow + 全量图片数组');
ok(/<image-viewer[\s\S]{0,320}?bind:close="closeViewer"/.test(pageWxml), 'B4 浮层关闭事件绑回页面');
// 浮层必须在根层：放进 scroll-view 里会跟着滚动、并与内部导航栏叠层位置打架
ok(pageWxml.indexOf('</scroll-view>') < pageWxml.indexOf('<image-viewer'),
  'B5 浮层挂在页面根层（在 scroll-view 之外）');
ok(/openViewer\s*\(/.test(pageCode) && /closeViewer\s*\(/.test(pageCode), 'B6 页面有 openViewer / closeViewer');
ok(/setNavigationBarColor\(\s*\{\s*frontColor:\s*'#ffffff',\s*backgroundColor:\s*'#000000'\s*\}/.test(pageCode),
  'B7 打开大图时导航栏刷黑（避免白标题栏 + 纯黑大图的割裂感）');
ok(/restoreNavColor\s*\(/.test(pageCode)
  && /setNavigationBarColor\(\s*\{\s*frontColor:\s*'#000000',\s*backgroundColor:\s*'#ffffff'\s*\}/.test(pageCode),
  'B8 关大图时导航栏还原白底黑字');
// 用户在大图里直接返回/退出时，closeViewer 不会执行 —— onUnload 必须兜一次，否则留个黑导航栏
ok(/onUnload\s*\(\s*\)\s*\{[\s\S]{0,80}?restoreNavColor\s*\(/.test(pageCode), 'B9 onUnload 兜底还原导航栏配色');

/* ---- C. 保存链路 ---- */
ok(/wx\.cloud\.downloadFile\s*\(/.test(albumCode), 'C1 云存储图片走 wx.cloud.downloadFile 落本地');
// 🚨 客户端字段是 tempFilePath（服务端 node-sdk 才是 fileContent）—— 两边混用出过线上事故
ok(/tempFilePath/.test(albumCode), 'C2 读客户端字段 tempFilePath');
ok(albumCode.indexOf('fileContent') < 0, 'C3 不得出现服务端字段 fileContent（客户端根本没有这个字段）');
ok(/wx\.downloadFile\s*\(/.test(albumCode) && /https\?:/.test(albumCode), 'C4 网络图片走 wx.downloadFile');
// saveImageToPhotosAlbum 只认本地路径：必须传「落本地后」的 path，绝不能传原始入参
ok(/saveOnce\s*\(local\.path\)/.test(albumCode) && /filePath:\s*filePath/.test(albumCode),
  'C5 保存只吃本地路径（落本地后的 path，不是原始 cloud:// 地址）');
ok(/function ensureLocal/.test(albumCode), 'C6 落本地独立成 ensureLocal（唯一入口）');
ok(/scope is not declared|privacy agreement/i.test(albumCode), 'C7a 失败分类识别「后台未声明 scope」');
ok(/system\s*deny|system permission/i.test(albumCode), 'C7b 失败分类识别「手机系统级拒绝」（iOS 上最常见）');
ok(/if \(kind === 'scope' \|\| kind === 'system' \|\| kind === 'domain'\)/.test(albumCode),
  'C7c 不可救的类别立刻收手（别让用户白等重试）');
ok(/wx\.openSetting\s*\(/.test(albumCode) && /scope\.writePhotosAlbum|ALBUM_SCOPE/.test(albumCode),
  'C8 小程序层被拒时用 openSetting 引导打开开关');
ok(/mp 后台[\s\S]{0,80}?用户隐私保护指引/.test(album), 'C9 未声明 scope 时给出 mp 后台勾选路径（能照做）');
ok(/合法域名|domain list/.test(album), 'C10 域名未白名单的情况有专门提示（能照做）');
// 🚨 下载阶段失败也必须是「人话」：直接把 url not in domain list 这种英文黑话当文案返回，
//    用户只会看到一句看不懂的报错（harness 场景 7 抓到过这个边界）
ok(/if \(!local\.ok\)\s*\{[\s\S]{0,240}?friendly\(/.test(albumCode),
  'C11 落本地失败也要过 friendly（不得把原生英文报错当文案返回）');

/* ---- D. 组件行为 ---- */
ok(/class="iv-save[\s\S]{0,120}?catchtap="onSave"/.test(cmpWxml),
  'D1 保存按钮必须 catchtap（bindtap 会冒泡到图片上，一点保存就把大图关了）');
ok(/<swiper[\s\S]{0,200}?current="\{\{idx\}\}"/.test(cmpWxml) && /bindchange="onSwiper"/.test(cmpWxml),
  'D2 swiper 页码与 idx 双向绑定（保存的要正好是当前这张）');
ok(/\.iv-swiper\s*\{[^}]*height:\s*100%/.test(cmpWxss), 'D3 swiper 显式给高度（默认 0，不给就是纯黑屏）');
(function () {
  const body = methodBody(cmpJs, 'onSave');
  const gate = body.indexOf('if (this.data.saving) return');
  const firstAwait = body.indexOf('await');
  ok(gate >= 0 && firstAwait > gate, 'D4 防连点闸门落在任何 await 之前（否则会走两轮授权 + 存两张）');
  ok(/wx\.hideLoading\s*\(/.test(body), 'D5 保存流程必定收掉 loading（异常路径也不能卡在「保存中」）');
  ok(/modal\.alert\s*\(/.test(body), 'D6 保存失败弹人话 modal（不能只 toast 一句「失败」）');
})();
ok(/if\s*\(r\.ok\)[\s\S]{0,200}?保存到相册|已保存到相册/.test(cmpCode), 'D7 成功后明确告知「已保存到相册」');
(function () {
  const m = /\.iv-mask\s*\{([^}]*)\}/.exec(cmpWxss);
  const body = m ? m[1] : '';
  // 浮层必须压住页面底部操作栏（加入购物车/立即购买），否则「保存图片」会被footer盖住
  const z = /z-index:\s*(\d+)/.exec(body);
  ok(/position:\s*fixed/.test(body) && z && Number(z[1]) >= 3000,
    'D8 浮层 fixed 且 z-index 足够高（必须压住底部「加入购物车/立即购买」栏）');
  ok(['left', 'top', 'right', 'bottom'].every(function (k) { return body.indexOf(k) >= 0; }),
    'D9 浮层四边铺满（left/top/right/bottom 都写，避免落到内容尺寸）');
})();
// 同上：按压反馈类追加到 class 后，按令牌识别关闭按钮。
ok(/class="[^"]*\biv-close\b/.test(cmpWxml), 'D10 有显式关闭按钮（不依赖「点图关闭」这个隐含手势）');

console.log((fail ? '❌ ' : '✅ ') + 'check-image-viewer: ' + pass + ' 通过 / ' + fail + ' 失败');
fails.forEach(function (f) { console.log('  ✖ ' + f); });
process.exit(fail ? 1 : 0);
