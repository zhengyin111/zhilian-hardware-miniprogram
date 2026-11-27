// Claw/check-zip-images.js
// 批量传图（按型号匹配 + 微信聊天 zip）专项守门：
//   A 结构：页面/服务/云函数文件齐备、require 可解析、云函数依赖含 jszip
//   B 入口：app.json 注册页面、商品管理页有「批量传图」按钮与跳转
//   C 文案：界面只用 humanError，不得把 e.message 直显；分享 path 中性（admin 页固定 /pages/index/index）
//   D 接力：被 3 秒上限掐断可续跑（服务循环按 jobId 推进，前端 catch 后重试）
//   E 防回归：plan 不得携带图片二进制、续跑可重新取图、soft 必须带 total、启动失败须有上限、
//             服务端下载读 fileContent（不得错用客户端的 tempFilePath）、启动必须复用实例缓存
//   F 防回归（上传环节）：上传前探活/复制进沙箱、副本用完即删、file not found 换路径重试、
//             失败文案必须是整句人话（不得用「前缀 + errMsg」拼接）、失败带技术详情（报错+路径+大小）、
//             选择文件兜底 path/tempFilePath、错误卡展示「技术详情」
// 运行：node Claw/check-zip-images.js
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MINI = path.join(ROOT, 'miniprogram');
const CF = path.join(ROOT, 'cloudfunctions');

let pass = 0, fail = 0;
const fails = [];
function ok(cond, name) { if (cond) { pass++; } else { fail++; fails.push(name); } }
function read(p) { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } }

// ---- A 结构 ----
const svc = read(path.join(MINI, 'pages/admin/services/zipImages.js'));
const pageJs = read(path.join(MINI, 'pages/admin/zip-images/index.js'));
const pageWxml = read(path.join(MINI, 'pages/admin/zip-images/index.wxml'));
const pageWxss = read(path.join(MINI, 'pages/admin/zip-images/index.wxss'));
const pageJson = read(path.join(MINI, 'pages/admin/zip-images/index.json'));
const cfIdx = read(path.join(CF, 'zipImages/index.js'));
const cfPkg = read(path.join(CF, 'zipImages/package.json'));
const cfCfg = read(path.join(CF, 'zipImages/config.json'));

ok(!!svc, 'A1 前端服务 pages/admin/services/zipImages.js 存在（分包内，避免主包未使用文件）');
ok(!!pageJs, 'A2 页面 index.js 存在');
ok(!!pageWxml, 'A3 页面 index.wxml 存在');
ok(!!pageWxss, 'A4 页面 index.wxss 存在');
ok(!!pageJson, 'A5 页面 index.json 存在');
ok(!!cfIdx, 'A6 云函数 zipImages/index.js 存在');
ok(!!cfPkg && /jszip/.test(cfPkg), 'A7 云函数依赖含 jszip');
ok(!!cfCfg && /"timeout"/.test(cfCfg), 'A8 云函数 config.json 含 timeout');

// ---- B 入口 ----
const appJson = read(path.join(MINI, 'app.json'));
ok(!!appJson && appJson.includes('zip-images/index'), 'B1 app.json 注册页面 zip-images/index');
const productsWxml = read(path.join(MINI, 'pages/admin/products/products.wxml'));
ok(!!productsWxml && productsWxml.includes('goBatchImages'), 'B2 商品管理页有批量传图按钮 goBatchImages');
const productsJs = read(path.join(MINI, 'pages/admin/products/products.js'));
ok(!!productsJs && productsJs.includes("goBatchImages()") && productsJs.includes("pages/admin/zip-images/index"), 'B3 商品管理页有 goBatchImages 跳转到 zip-images');

// ---- C 文案 ----
ok(!!pageJs && pageJs.includes("require('../../../utils/errtext')"), 'C1 页面引入 errtext');
ok(!!pageJs && /(humanError|bizError)\(/.test(pageJs), 'C2 页面错误走人话通道（humanError / bizError）');
// 界面不得直接 setData 原始 e.message（允许在 catch 里先 humanError 再 setData）
ok(!!pageJs && !/setData\(\{[^}]*errMsg:\s*\(e && e\.message\)/.test(pageJs), 'C3 页面未把 e.message 直显到界面');
ok(!!pageWxml && !/errCode|errMsg|callid|trace/.test(pageWxml), 'C4 wxml 不含技术原文(errCode/callid/trace)');
ok(!!pageJs && pageJs.includes("path: '/pages/index/index'"), 'C5 分享 path 中性（admin 页固定 /pages/index/index）');
ok(!!cfIdx && !/console\.(log|error)\(/.test(cfIdx.replace(/\/\/.*$/gm, '')), 'C6 云函数未把原始报错 console 出去（避免污染日志）');

// ---- D 接力可续跑 ----
ok(!!svc && /callFunction\('zipImages'/.test(svc), 'D1 前端调用 zipImages 云函数');
ok(!!svc && /res\.missing/.test(svc) && /jobId = null/.test(svc), 'D2 前端任务丢失可带 fileID 重启');
ok(!!cfIdx && /ev\.jobId/.test(cfIdx) && /processBatch/.test(cfIdx), 'D3 云函数按 jobId 续跑并分批处理');
ok(!!cfIdx && /JOB_TTL/.test(cfIdx), 'D4 云函数有任务超时清理');

// ---- E 防回归（历史事故：批量传图恒显示「0 张 / 后台仍在同步」）----
// E1 plan 绝不能携带图片二进制：曾把 JSZip entry 写进任务文档 → 序列化膨胀约 3.5 倍
//    （实测 1.5MB zip → 5.2MB），几十上百张图撑爆云数据库单文档上限并把首调拖过服务端超时被强杀。
ok(!!cfIdx && !/\bentry\s*:/.test(cfIdx), 'E1 plan 只存元数据（不得携带 JSZip entry/图片二进制）');
// E2 续跑时能按 fileID 重新解压取图（实例缓存），否则冷启动无法取到某张图的二进制
ok(!!cfIdx && /getZip\(/.test(cfIdx) && /JSZip\.loadAsync/.test(cfIdx), 'E2 续跑可按 fileID 重新解压取图');
// E3 soft 分支必须带回 total/report，界面不得把「没拿到」显示成「0 张」
ok(!!svc && /soft:\s*true,\s*total:/.test(svc), 'E3 前端 soft 返回携带 total/report');
// E4 还没拿到 jobId 就连续失败必须有上限，禁止无限重试耗到 20 分钟
ok(!!svc && /MAX_START_FAIL/.test(svc), 'E4 启动连续失败有上限（防无 jobId 死循环）');
// E5/E6/E7 断言的是**代码**，必须先把注释剥掉：本次事故的成因就写在注释里，
// 若不剥注释，「读了 tempFilePath」这种反面写法反而会被注释里的解释性文字喂出假通过。
const cfCode = (cfIdx || '').replace(/\/\/.*$/gm, '');
// E5 服务端下载必须读 fileContent。历史事故（2026-10-13）：写成 dl.tempFilePath ——
//    服务端 cloud.downloadFile 不传 tempFilePath 入参时只返回 { fileContent }，压根没有该字段，
//    于是永远判「下载失败」+ 白等 0.8s/1.6s 退避 → 必破云函数超时被强杀 → 前端只报「后台处理未能启动」。
ok(/\.fileContent/.test(cfCode), 'E5 云函数读 downloadFile 的 fileContent（服务端返回字段）');
ok(!/\.tempFilePath/.test(cfCode), 'E6 云函数不得读 downloadFile 的 tempFilePath（那是客户端字段）');
// E7 启动分支必须复用实例缓存（getZip），否则超时被掐断后的重试仍要重下+重解压，永远起不来
ok(/ev\.fileID && !ev\.jobId[\s\S]{0,400}?getZip\(/.test(cfCode), 'E7 启动分支走 getZip（超时重试命中实例缓存，零下载成本）');
// E8 前端必须区分「超时掐断（常态，可重试）」与「真错误（立刻报）」——否则非超时故障要白等 6 轮
ok(!!svc && /isSoftTimeout/.test(svc) && /!isSoftTimeout\(callErr\)/.test(svc), 'E8 前端区分软超时与真错误（真错误立即上报）');

// ---- F 防回归（2026-10-13 事故：上传 zip 报「压缩包上传失败：cloud.uploadFile:fail undefined . uploa…」）----
// 真实完整签名 = cloud.uploadFile:fail undefined . uploadFile:fail createUploadTask:fail file not found，
// 界面被 humanError 的 48 字上限截掉后半句 → 排查者只拿到一句没信息量的话。
// 成因不是网络/限额，而是上传任务打不开交给它的 filePath（开发者工具/PC 微信的 http://tmp/... 虚拟路径、
// 或临时文件已被回收）。以下 5 条把「规整路径 + 翻成人话 + 留技术详情」钉死。
// ⚠️ 与 E5~E7 同理：断言前先剥注释，否则注释里写清的成因会喂出假通过。
const svcCode = (svc || '').replace(/\/\/.*$/gm, '');
// F1 上传前必须探活；读不到要把文件复制进沙箱（USER_DATA_PATH）后再传
ok(/accessSync/.test(svcCode) && /copyFileSync/.test(svcCode) && /USER_DATA_PATH/.test(svcCode),
  'F1 上传前探活并可复制进沙箱（应对虚拟路径/临时文件失效）');
// F2 沙箱副本用完必须删（不许在用户目录里堆 zip）
ok(/if \(cand\.copy\) rmQuiet\(cand\.path\)/.test(svcCode) && /function rmQuiet[\s\S]{0,120}?unlinkSync/.test(svcCode),
  'F2 沙箱副本用完即删（copy 的副本在 finally 中删除）');
// F3 「打不开文件」必须换一条路径重试一次
ok(/file not found/.test(svcCode) && /toReadable\(tempPath,\s*name,\s*true\)/.test(svcCode),
  'F3 「file not found」换沙箱路径重试一次');
// F4 🚨 「打不开文件」必须翻成中文人话；且失败的 message 绝不能是「'…失败：' + errMsg」那种拼接
//    （那正是被 humanError 48 字上限截成「…uploa…」、排查时毫无信息量的写法）
ok(/file not found[\s\S]{0,160}?读不到选中的压缩包/.test(svcCode), 'F4a 「file not found」翻成中文人话');
ok(!/'压缩包上传失败：'\s*\+/.test(svcCode), 'F4b 失败文案不得用「前缀 + errMsg」拼接（必须整句人话）');
// F5 🚨 权限错误必须先于超限判断（2026-11-05 事故：STORAGE_EXCEED_AUTHORITY 字面含 "EXCEED"，
//    被超限正则误命中 → 1.8MB 的 zip 被报成「超过云存储单文件上限」，误导排查方向）
ok(/EXCEED_AUTHORITY[\s\S]{0,200}?云存储拒绝了本次上传[\s\S]{0,200}?exceed\|too large/.test(svcCode),
  'F5 权限错误（EXCEED_AUTHORITY）分流在超限判断之前，文案指路存储权限设置');
// F5 技术详情（原始 errMsg + 路径 + 大小）要挂在错误上，进页面「技术详情」供复制
ok(/e\.raw\s*=/.test(svcCode) && /本地路径=/.test(svcCode) && /大小=/.test(svcCode),
  'F5 上传失败携带技术详情（原始报错 + 本地路径 + 大小）');
// F6 路径字段必须兜底 + 明确报错，绝不把 undefined 喂给 uploadFile（否则就是没头没尾的 file not found）
ok(/f\.path\s*\|\|\s*f\.tempFilePath/.test(pageJs || ''), 'F6 选择文件时兜底 path/tempFilePath 字段');
ok(!!pageWxml && pageWxml.includes('errorRaw'), 'F7 错误卡展示「技术详情」原文（可一键复制反馈）');
ok(!!pageJs && /errorRaw/.test(pageJs) && /e\.raw/.test(pageJs), 'F8 页面把 e.raw 落进 errorRaw 供复制');

console.log('zip-images 专项守门：通过 ' + pass + '，失败 ' + fail);
fails.forEach((f) => console.log('  ✖ ' + f));
process.exit(fail === 0 ? 0 : 1);
