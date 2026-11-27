// Claw/check-cf-node-modules.js
// 🚨 防「部署时云端没装依赖 → 线上函数 require('wx-server-sdk') 直接崩」。
//
// 症状极难自查：新部署的那一批云函数**全部**报「云端代码运行异常」，
// 而同一环境里的老函数一切正常。界面只显示一句人话，谁都看不出是包体缺依赖。
// 真实成因：部署时勾了「云端安装依赖」但 npm 源抖动/超时，函数包里没有 node_modules，
// 线上第一行 require 就抛 -504002 Cannot find module。
//
// 本脚本做两件事：
//   ① 本地体检：凡云函数目录**没有** node_modules 却已在云端存在（= 云端装依赖），
//      列出高危名单 —— 部署前必须先本地 npm install 再传，别指望云端。
//   ② 线上核对：把云端函数包拉下来（cli cloud functions download），
//      检查线上包里到底有没有 node_modules，缺了就当场点名。
//
// 运行：node Claw/check-cf-node-modules.js            （仅本地体检）
//      node Claw/check-cf-node-modules.js --remote   （含线上核对，需 IDE 已启动）
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CF = path.join(ROOT, 'cloudfunctions');
const CLI = '/Applications/wechatwebdevtools.app/Contents/MacOS/cli';
const PROJECT = ROOT;
const ENV = 'cloudbase-d9gsgg7pqde507163';
const TMP = path.join(require('os').tmpdir(), 'cf_nm_check_' + process.pid);

// 云端存在的函数（= 已经部署过、依赖当时是靠云端装的）
const CLOUD_FNS = [
  'productRank', 'productPin', 'productVisibility', 'updatePrices',
  'updateProduct', 'deleteProduct', 'productRank'
].filter((v, i, a) => a.indexOf(v) === i);

function listFns() {
  return fs.readdirSync(CF, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((n) => fs.existsSync(path.join(CF, n, 'package.json')))
    .sort();
}

const fns = listFns();
let bad = 0;

// ── ① 本地体检 ──
const risky = [];
for (const fn of fns) {
  if (CLOUD_FNS.indexOf(fn) < 0) continue;
  if (!fs.existsSync(path.join(CF, fn, 'node_modules'))) risky.push(fn);
}
console.log('【本地】已在云端、但本地无 node_modules 的函数（依赖靠云端装，最易翻车）：');
if (!risky.length) console.log('  ✔ 无');
else {
  risky.forEach((f) => console.log('  ✖ ' + f + ' → 部署前先在该目录执行 npm install --omit=dev'));
  bad += risky.length;
}

// ── ② 线上核对 ──
if (process.argv.indexOf('--remote') >= 0) {
  if (!fs.existsSync(CLI)) {
    console.log('【线上】未找到微信开发者工具 CLI，跳过');
  } else {
    fs.mkdirSync(TMP, { recursive: true });
    console.log('【线上】拉取云函数包并检查 node_modules：');
    for (const fn of CLOUD_FNS) {
      const dest = path.join(TMP, fn);
      try {
        execFileSync(CLI, [
          'cloud', 'functions', 'download', '--name', fn, '--path', dest,
          '--project', PROJECT, '--env', ENV
        ], { stdio: 'ignore', timeout: 120000 });
      } catch (e) {
        console.log('  ? ' + fn + ' → 拉取失败（云端可能不存在），跳过');
        continue;
      }
      const has = fs.existsSync(path.join(dest, 'node_modules'));
      const sdk = path.join(dest, 'node_modules', 'wx-server-sdk');
      const hasSdk = fs.existsSync(sdk);
      if (has && hasSdk) {
        console.log('  ✔ ' + fn + ' → 线上带 node_modules + wx-server-sdk');
      } else {
        console.log('  ✖ ' + fn + ' → 线上缺 wx-server-sdk，调用必报 -504002；'
          + '本地 npm install 后重新部署（deploy 时不要勾云端安装依赖）');
        bad++;
      }
    }
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 临时目录，留着也无妨 */ }
  }
}

if (bad) {
  console.log('\n⚠ 共 ' + bad + ' 项需要处理。修复：进入对应云函数目录【串行】npm install --omit=dev，');
  console.log('  再 cli cloud functions deploy --names <名字> --project <绝对路径> --env ' + ENV);
  process.exit(1);
}
console.log('\n✔ 依赖体检全部通过');
process.exit(0);
