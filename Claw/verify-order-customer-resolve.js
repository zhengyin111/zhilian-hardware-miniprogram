// 反向注入验证：每个场景改坏一处代码 → 守门必须变红 → 恢复 → 必须回绿
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const GO = path.join(ROOT, 'cloudfunctions/getOrders/index.js');
const GD = path.join(ROOT, 'cloudfunctions/getOrder/index.js');
const GUARD = 'node Claw/check-proxy-order-visibility.js';

function runGuard() {
  try { execSync(GUARD, { cwd: ROOT, stdio: 'pipe' }); return true; }
  catch (e) { return false; }
}
function inject(file, oldStr, newStr) {
  const src = fs.readFileSync(file, 'utf8');
  if (src.indexOf(oldStr) < 0) throw new Error('注入点找不到：' + file + ' :: ' + oldStr.slice(0, 60));
  fs.writeFileSync(file, src.replace(oldStr, newStr));
}
function restore(file, bak) { fs.writeFileSync(file, bak); }

const goSrc = fs.readFileSync(GO, 'utf8');
const gdSrc = fs.readFileSync(GD, 'utf8');

const scenarios = [
  {
    name: 'R1 getOrders 非管理员解析退化（mine 恒 false → 顾客看自己的单又没客户名）',
    expectRed: 'T8',
    run() {
      inject(GO, 'const mine = !adminView && !fc && o._openid === OPENID;', 'const mine = false;');
    }
  },
  {
    name: 'R2 getOrders 分页退化（改回 customers.limit(100) 一把梭）',
    expectRed: 'T9b/T12',
    run() {
      inject(GO,
        "const cs = await scanCollection(db.collection('customers'), {\n          linkedOpenid: true, company: true, name: true, alias: true, erpName: true, erpBtypeid: true\n        }, 1000);",
        "const cs = (await db.collection('customers').limit(100).get()).data || [];");
    }
  },
  {
    name: 'R3 getOrder 定向查询退化（改回 limit(100) 全表扫）',
    expectRed: 'T11/T12',
    run() {
      inject(GD,
        "const r = await db.collection('customers').where({ linkedOpenid: order._openid }).limit(1).get();\n      doc = (r.data || [])[0] || null;",
        "const cs2 = await db.collection('customers').limit(100).get();\n      const byLinked2 = {};\n      (cs2.data || []).forEach(function (c) { if (c.linkedOpenid) byLinked2[c.linkedOpenid] = c; });\n      doc = byLinked2[order._openid] || null;");
    }
  },
  {
    name: 'R4 getOrder 非管理员分支退化（直接只给快照，不解析本人）',
    expectRed: 'T10',
    run() {
      inject(GD, 'if (!fc && order._openid && order._openid === viewerOpenid) {', 'if (false) {');
    }
  },
  {
    name: 'R5 erpBtypeid 口径退化（两处都去掉编号兜底）',
    expectRed: 'T13',
    run() {
      inject(GO, "(doc && (doc.erpName || (doc.erpBtypeid ? archiveText : '')))", '(doc && doc.erpName)');
      inject(GD, "doc.erpName || (doc.erpBtypeid ? at : '')", 'doc.erpName');
    }
  }
];

let allOk = true;
(async function () {
  for (const sc of scenarios) {
    try {
      sc.run();
    } catch (e) {
      console.log('✗ ' + sc.name + ' —— 注入失败：' + e.message);
      allOk = false;
      fs.writeFileSync(GO, goSrc); fs.writeFileSync(GD, gdSrc);
      continue;
    }
    const green = runGuard();
    if (green) {
      console.log('✗ ' + sc.name + ' —— 改坏了守门仍然全绿（断言无效！）');
      allOk = false;
    } else {
      console.log('✓ ' + sc.name + ' —— 如期变红');
    }
    fs.writeFileSync(GO, goSrc); fs.writeFileSync(GD, gdSrc);
  }
  // 恢复后必须回绿
  const finalGreen = runGuard();
  console.log(finalGreen ? '✓ 全部恢复后守门回绿' : '✗ 恢复后守门仍红（恢复不完整！）');
  process.exit(allOk && finalGreen ? 0 : 1);
})();
