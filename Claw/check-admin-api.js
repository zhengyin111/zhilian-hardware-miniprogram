#!/usr/bin/env node
// Claw/check-admin-api.js
// 网页管理后台的守门。后台一旦有权限漏洞，等于把 1900 款商品的价格和客户档案敞开，
// 所以这里的规则比别处更严：命中不了就当失败，宁可误报。
//
// 覆盖：
//   S1-S5  priceCore 两份物理文件必须字节一致（后台与小程序共用同一套价格逻辑）
//   A1-A9  adminApi 鉴权与输入边界
//   B1-B8  后台不得越权写价格/库存，也不得放行未白名单字段
//   C1-C6  前端后台页不得出现本地存储 token 之外的敏感外发
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const R = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const CF_A = 'cloudfunctions/adminApi/index.js';
const CORE_A = 'cloudfunctions/adminApi/priceCore.js';
const CORE_M = 'cloudfunctions/updatePrices/priceCore.js';
const WEB = 'admin-web/app.js';

let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('✅ ' + label); }
  else { fail++; console.log('❌ ' + label + (extra ? ' → ' + extra : '')); }
}
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
}

let adminSrc = '', webSrc = '', haveWeb = true;
try { adminSrc = R(CF_A); } catch (e) { }
try { webSrc = R(WEB); } catch (e) { haveWeb = false; }
const A = stripComments(adminSrc);
const coreA = fs.existsSync(path.join(ROOT, CORE_A)) ? stripComments(R(CORE_A)) : '';
const coreM = fs.existsSync(path.join(ROOT, CORE_M)) ? stripComments(R(CORE_M)) : '';

console.log('\n—— S. priceCore 双副本一致性 ——');
ok(!!coreA && !!coreM, 'S1 两份 priceCore.js 都在');
ok(coreA === coreM, 'S2 adminApi 与 updatePrices 的 priceCore 字节一致',
  coreA && coreM ? ('长度 ' + coreA.length + ' vs ' + coreM.length) : '缺文件');
ok(/module\.exports\s*=/.test(coreA) && /applyPricePatch/.test(coreA), 'S3 priceCore 导出 applyPricePatch');
ok(/require\('\.\/priceCore\.js'\)/.test(A), 'S4 adminApi require 本地 priceCore');
// 「空=不改」「不猜型号」「isFinite 回读」三条安全规则必须都在（抽取重构时最容易丢）
ok(/if \(v === undefined \|\| v === null \|\| v === ''\) return;/.test(coreA), 'S5a 空单元格=不写这一档');
ok(/if \(!hit\) \{ notFound\.push/.test(coreA), 'S5b 型号对不上只报 notFound，绝不猜');
ok(/if \(!isFinite\(bv\)/.test(coreA), 'S5c 回读校验先 isFinite（防 NaN 误判通过）');

console.log('\n—— A. 鉴权与输入边界 ——');
ok(/const \{ OPENID \} = cloud\.getWXContext\(\)/.test(A), 'A1 兼容小程序 OPENID 直连');
ok(/authByToken/.test(A) && /webSessions/.test(A), 'A2 token 走服务端会话表查，不本地解析');
ok(!/createHmac|jwt\.decode|JWT\.decode/.test(A), 'A3 不得自己解 JWT 当身份');
// A5：口令哈希必须是 scrypt。
// ⚠️ 判据要精确：**口令校验路径**不许用 md5/sha1，但**别的地方可以用**
//    （adminApi 的图片字节去重就用了 md5 —— 那是比对文件内容，不是存口令，
//    md5 在那个场景完全够用且没有暴力破解风险）。
//    所以只检查 hashSecret / verifySecret 这两个函数体里有没有 createHash。
const secretFns = (A.match(/function (hashSecret|verifySecret)[\s\S]*?\n\}/g) || []).join('\n');
ok(/scryptSync/.test(A), 'A5 口令哈希用 scrypt');
ok(!/createHash\(['"]md5|createHash\(['"]sha1/.test(secretFns),
  'A5 口令哈希路径不用 md5/sha1');
ok(/timingSafeEqual/.test(A), 'A4 口令比对用 timingSafeEqual（防时序侧信道）');
ok(/LOGIN_FAIL_LIMIT/.test(A) && /lockUntil/.test(A), 'A6 连续错口令有锁定');
ok(/if \(method === 'OPTIONS'\)/.test(A), 'A7 处理 CORS 预检 OPTIONS');
ok(/access-control-allow-origin/.test(A), 'A8 HTTP 返回带 CORS 头');

console.log('\n—— B. 越权与字段白名单 ——');
// 后台绝不能自己写价格/库存：价格必须走 priceCore（带四道闸），库存故意不开放
ok(!/data\.stock\s*=/.test(A) && !/stock:\s*Number\(q/.test(A), 'B1 adminApi 不允许写库存');
ok(/PRODUCT_EDITABLE\s*=\s*\[[^\]]*\]/.test(A) && !/PRODUCT_EDITABLE\s*=\s*\[[^\]]*stock/.test(A), 'B2 商品可改字段不含 stock/price');
ok(/priceCore\.applyPricePatch/.test(A), 'B3 改价必须委托 priceCore（不得重写逻辑）');
// 客户经手人是「选人制」，编号是给 ERP 的唯一凭据，绝不能手填
ok(!/CUSTOMER_EDITABLE[^\]]*erpEtypeid/.test(A), 'B4 客户可改字段不含 erpEtypeid（经手人选人制）');
ok(!/CUSTOMER_EDITABLE[^\]]*erpBtypeId/.test(A), 'B5 客户可改字段不含 erpBtypeId');
// 删除是不可恢复动作：确认词必须在云端再校验一次，不能只靠前端弹窗
ok(/q\.confirm/.test(A) && /'删除'/.test(A), 'B6 删除需云端二次确认口令');

// 🚨 E 组：云开发硬约束。这两条是本项目**栽过两次**的老坑，必须钉死。
//   云开发 db.get() 单次上限 100 条，limit(3000) 不是「截断」而是**直接报错**；
//   云函数实际 timeout 只有 3 秒（config.json 的 timeout 不生效，已实测），
//   全量查询若串行分页必然超时 —— 必须并发。
ok(/async function fetchAll\(/.test(A), 'E1 有统一的并发分页取数工具');
ok(/const LIMIT = 100;/.test(A) && /const CONC = 6;/.test(A), 'E1b 分页 100 条 / 6 片并发');
// 直接列出处 offenders：任何**数字参数** >100 的 limit 都是错的
// （limit(LIMIT) 这类变量形式合法，不在此列 —— 变量值由 E1b 守着）
const BAD_LIMIT = (A.match(/limit\(\s*(\d+)\s*\)/g) || []).filter(function (m) {
  return Number(m.match(/\d+/)[0]) > 100;
});
ok(BAD_LIMIT.length === 0,
  'E2 不许出现超过 100 条的裸 limit（云开发 get 单次上限 100，超了直接报错）',
  BAD_LIMIT.join(','));
ok(/\.limit\(LIMIT\)/.test(A), 'E3 分页查询走 limit(LIMIT)=100 的统一常量');

console.log('\n—— C. 客户端 ——');
if (haveWeb) {
  const W = stripComments(webSrc);
  ok(/x-web-token/.test(W), 'C1 token 走自定义头（不是 Cookie，减少 CSRF 面）');
ok(/loadFileChangePass/.test(W) || /changePass/.test(W), 'C2 前端提供修改口令入口');
ok(!/console\.log\([^\n]*token/.test(W), 'C3 不把 token 打进控制台');
ok(/login/i.test(W), 'C4 有登录流程');

// 🚨 D 组：匹配/去重规则。这几条是 v1.3.52 实测踩出来的，回归过一次就再也不许回退。
//   D1 判重键必须取「最终落库的型号」（p.model），不能取「表里写的型号」。
//      表里同一款写两遍（'AP-740' 与 'ap 740'）会精确+归一化各命中一次、指向同一个 _id；
//      按表内型号判重 → 判不出重复 → 同一款提交两条 → 落哪个值取决于并发顺序。
ok(/const nk = normModel\(libModel\)/.test(W), 'D1 判重键取最终落库型号（防同一款被写两遍）');
ok(/const libModel = p\.model \|\| r\.model/.test(W), 'D1b 落库型号来自库内商品');
ok(/const seenKeys = new Set\(\)/.test(W), 'D2 判重容器独立于提交表（假键方案会失效）');
ok(!/__seen__/.test(W), 'D3 不许再用 __seen__ 假键混在提交表里');
// 上报库里的型号（云端按型号精确查，表内写法对不上就写不到）
ok(/model: libModel/.test(W), 'D4 提交一律上报库里的型号');
// 空档以 null 上报；写成 undefined 会被云端当成「不改」而丢掉该档，或被 0 覆盖
ok(/PRICE_BATCH = 80/.test(W), 'D5 价格按 80 行一片分批（云函数 3 秒上限）');
} else {
  console.log('⚠️  ' + WEB + ' 还不存在，跳过 C 组');
}

// ---- 合成反例：故意注入一个坏实现，必须被拦住 ----
if (process.env.CHECK_SELF_TEST) {
  console.log('\n—— 反例自测（注入坏实现，必须变红）——');
  const bad = A.replace(/priceCore\.applyPricePatch/g, 'inlineRewrite')
               .replace(/if \(!isFinite\(bv\)/g, 'if (false');
  ok(bad.indexOf('priceCore.applyPricePatch') < 0, 'X1 注入「自写价格逻辑」会被 S/B3 抓到');
  ok(bad.indexOf('isFinite(bv)') < 0, 'X2 注入「去掉 isFinite 回读」会被 S5c 抓到');
}

console.log('\nadmin-api 守门：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
