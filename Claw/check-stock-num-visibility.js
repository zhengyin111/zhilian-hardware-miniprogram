// Claw/check-stock-num-visibility.js —— v1.8.63 库存数量可见性守门
//
// 需求：除超管和平台管理员，其他所有人只能看到「有货 / 无货」，不能看到详细数量。
//
// 守的是什么：
//   ① getProducts 的 buildItem 不再对所有人下发 stock 数字（只有 canSeeStockNum 才有）；
//   ② canSeeStockNum = 超管(isSuper) 或 平台管理员(users.role==='admin')，声明在 isAdmin 赋值处；
//   ③ stockStatus（有货/无货）对「非数字可见者」下发（不再要求 showStock 授权）；
//   ④ erpApi 的 stockAll / stock 只允许平台管理员（超管 + platform admin），公司管理员等被拒；
//   ⑤ 首页数字库存（loadStock / 状态条 / 商品卡 show-stock / 排序 / 刷新 / 自愈）全部改走 canSeeStockNum；
//   ⑥ aiChat 的 stockHintOf 按身份裁剪：非管理员只返回「有货 / 无货」，不带数字；
//   ⑦ 管理商品页非平台管理员给出「仅超管可见」提示，而不是含糊的「库存未取到」。
//
// 运行：node Claw/check-stock-num-visibility.js
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const getSrc = read('cloudfunctions/getProducts/index.js');
const erpSrc = read('cloudfunctions/erpApi/index.js');
const chatSrc = read('cloudfunctions/aiChat/index.js');
const idxJs = read('miniprogram/pages/index/index.js');
const idxWxml = read('miniprogram/pages/index/index.wxml');
const admJs = read('miniprogram/pages/admin/products/products.js');
const verSrc = read('miniprogram/utils/version.js');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✅ ' + name); } else { fail++; console.log('  ❌ ' + name); } }

console.log('v1.8.63 库存数量可见性守门\n');

// ── ① getProducts：stock 数字只给 canSeeStockNum ──
console.log('① getProducts 库存数字下发');
ok(/stock:\s*canSeeStockNum\s*\?\s*\(p\.stock \|\| 0\)\s*:\s*undefined/.test(getSrc),
  'buildItem 的 stock 只在 canSeeStockNum 时下发数字（否则 undefined）');
// 剥注释后再判（注释里为说明历史问题会原样引用旧写法 stock: p.stock || 0）
const getCode = getSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok(!/stock:\s*p\.stock\s*\|\|\s*0/.test(getCode),
  'buildItem 不再无条件下发 stock 数字');
ok(/let canSeeStockNum = false;/.test(getSrc),
  '声明 canSeeStockNum（默认 false）');
ok(/canSeeStockNum = isSuper \|\| _isPlatformAdmin;/.test(getSrc) && /_isPlatformAdmin = !isSuper && String\(u\.role \|\| ''\) === 'admin'/.test(getSrc),
  'canSeeStockNum = 超管（isSuper）或 平台管理员（users.role=admin）');

// ── ② stockStatus（有货/无货）对所有人下发 ──
console.log('\n② stockStatus 有货/无货 对所有人');
ok(/if \(dbReady && !isAdmin && !canSeeStockNum\) \{/.test(getSrc),
  '库存快照对非数字可见者（含访客/工程商/经销商/公司管理员）也加载');
ok(/if \(!stockMap \|\| canSeeStockNum\) return p;/.test(getSrc),
  'stockStatus 只对「数字可见者」不挂（他们看数字），其他人一律挂 in/out');
ok(/p\.stockStatus = \(rec && Number\(rec\.qty\) > 0\) \? 'in' : 'out';/.test(getSrc),
  'stockStatus 仍是 in/out 两值（不泄露数量）');
ok(/const bandNeedStock = !isAdmin;/.test(getSrc),
  '价档窄带的库存标识（in/out）对所有非超管下发');

// ── ③ erpApi：stockAll / stock 收紧到平台管理员 ──
console.log('\n③ erpApi 库存数字接口收紧');
ok(/if \(ev\.action === 'stockAll' \|\| ev\.action === 'stock'\) \{/.test(erpSrc),
  'erpApi 对 stockAll / stock 做专门鉴权');
ok(/const _plat = scheduled \|\| \(await isPlatformAdminOpenid\(OPENID\)\);/.test(erpSrc),
  'stockAll / stock 只认平台管理员（isPlatformAdminOpenid；超管也在 users.role=admin 口径内）');
ok(/库存详细数量仅超管\/平台管理员可见/.test(erpSrc),
  '被拒时给出明确文案');

// ── ④ 首页：数字库存全走 canSeeStockNum ──
console.log('\n④ 首页数字库存走 canSeeStockNum');
ok(/isPlatformManager/.test(idxJs) && /canSeeStockNum: isPlatformManager\(\)/.test(idxJs),
  '首页 onShow 用 isPlatformManager() 计算 canSeeStockNum');
ok(/canSeeStockNum: false/.test(idxJs),
  'data 声明 canSeeStockNum（默认 false）');
ok(/if \(!this\.data\.canSeeStockNum\) return false;/.test(idxJs),
  'loadStock 只对 canSeeStockNum 拉数字库存');
ok(/if \(!this\.data\.canSeeStockNum\) return;/.test(idxJs) || /if \(!this\.data\.canSeeStockNum\) {/.test(idxJs),
  '状态条自动对齐 / 刷新等只对 canSeeStockNum 生效');
ok(/safe\(\(\) => \{ if \(this\.data\.canSeeStockNum\) return this\.loadStock\(\{ silent: true \}\); \}\);/.test(idxJs),
  '静默对齐 loadStock 也只在 canSeeStockNum 时调用');
ok(/if \(this\.data\.canSeeStockNum\) return true;/.test(idxJs),
  '_canStockSort 只对 canSeeStockNum 直通');
ok(/wx:if="\{\{canSeeStockNum\}\}" class="stock-bar/.test(idxWxml),
  '库存状态条（含数字与刷新）只在 canSeeStockNum 时显示');
ok(/show-stock="\{\{canSeeStockNum\}\}"/.test(idxWxml),
  'product-card 的数字库存 show-stock 只给 canSeeStockNum');
ok(!/show-stock="\{\{isAdmin\}\}"/.test(idxWxml),
  'product-card 不再用 isAdmin 决定数字库存');

// ── ⑤ aiChat：stockHintOf 按身份裁剪 ──
console.log('\n⑤ aiChat 库存提示文本按身份裁剪');
ok(/function stockHintOf\(model, stockMap, canSeeNum\)/.test(chatSrc),
  'stockHintOf 增加 canSeeNum 参数');
ok(/if \(canSeeNum\) \{[\s\S]{0,120}return '有货 ' \+ qty;[\s\S]{0,200}return qty > 0 \? '有货' : '无货';/.test(chatSrc),
  'canSeeNum=true 才带数字；否则只返回「有货 / 无货」');
ok(/const _canSeeStockNum = isAdmin \|\| String\(profile\.role \|\| ''\) === 'admin';/.test(chatSrc),
  'aiChat 的 _canSeeStockNum = 超管(isAdmin) 或 平台管理员(role=admin)');
ok(/stockHintOf\(\(p && p\.model\) \|\| li\.model, stock\.map, _canSeeStockNum\)/.test(chatSrc),
  'regen 对比行的 stockText/hasStock 也传 _canSeeStockNum');

// ── ⑥ 管理商品页：非平台管理员给明确提示 ──
console.log('\n⑥ 管理商品页提示');
ok(/isPlatformManager/.test(admJs) && /const _pm = isPlatformManager\(\);/.test(admJs),
  '管理商品页引入 isPlatformManager');
ok(/库存详细数量仅超管 \/ 平台管理员可见/.test(admJs),
  '非平台管理员看到「仅超管可见」而不是含糊的「库存未取到」');

// ── ⑦ 版本号 ──
console.log('\n⑦ 版本号');
ok(/const FALLBACK = '1\.8\.6[3-9]'/.test(verSrc), 'FALLBACK 已升到 1.8.63+');

console.log('\n───────────────────────');
console.log('通过 ' + pass + ' / 失败 ' + fail + '\n');
process.exitCode = fail ? 1 : 0;
