// T14 反向注入验证：把 v1.3.22「顾客端客户名口径」的每处改动打回旧形态，
// 确认 check-proxy-order-visibility.js 的对应断言如期变红；全部恢复后必须回绿。
//
// 背景（2026-10-14 老板定）：用户端订单客户名只显示「本人注册身份」（微信名/公司名），
// 不抓取管理侧匹配的档案名/ERP名；ERP 客户名与经手人仅管理员可见。
//
// 运行：node Claw/verify-t14.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const projectRoot = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const GUARD = path.join(projectRoot, 'Claw/check-proxy-order-visibility.js');
const GO = path.join(projectRoot, 'cloudfunctions/getOrders/index.js');
const GD = path.join(projectRoot, 'cloudfunctions/getOrder/index.js');
const LJ = path.join(projectRoot, 'miniprogram/pages/order/list.js');
const DJ = path.join(projectRoot, 'miniprogram/pages/order/detail.js');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } }

function runGuard() {
  try {
    execFileSync(process.execPath, [GUARD], { stdio: 'pipe' });
    return { red: false };
  } catch (e) {
    const out = ((e.stdout || '') + (e.stderr || '')).toString();
    return { red: true, out: out };
  }
}

// 每个场景：file + from（现状代码）+ to（打回的旧形态）+ 期望变红的断言关键词
const SCENARIOS = [
  {
    name: 'R1 getOrders 顾客端客户名打回「档案名优先」',
    file: GO,
    from: "const custText = adminView\n          ? (archiveText || fcText || (fc ? '客户（资料未填）' : ownerText))\n          : (ownerText || fcText || archiveText);",
    to: "const custText = adminView\n          ? (archiveText || fcText || (fc ? '客户（资料未填）' : ownerText))\n          : (archiveText || fcText || ownerText);",
    expect: ['T8 顾客看自己的普通单显示本人注册名', 'T14a 顾客端代客单列表显示本人注册名']
  },
  {
    name: 'R2 getOrders customerErp 去掉 isAdmin 把守（ERP 名透给顾客）',
    file: GO,
    from: "customerErp: adminView\n            ? ((doc && (doc.erpName || (doc.erpBtypeid ? archiveText : '')))\n              || (fc && fc.erpName) || (mapErp && mapErp.erpName) || '')\n            : '',",
    to: "customerErp: ((doc && (doc.erpName || (doc.erpBtypeid ? archiveText : '')))\n            || (fc && fc.erpName) || (mapErp && mapErp.erpName) || ''),",
    expect: ['T8 顾客端列表绝不出现 ERP 客户名', 'T14a 顾客端代客单列表 ERP 名置空', 'T14c 本人没填资料：ERP 名同样置空']
  },
  {
    name: 'R3 getOrder 普通单分支打回「档案名优先」',
    file: GD,
    from: "        // 本人注册身份优先；没填资料才回落到关联档案名\n        customerText: ownerText || archiveTextOf(doc),",
    to: "        customerText: archiveTextOf(doc) || ownerText,",
    expect: ['T10 顾客看自己的普通单详情显示本人注册名']
  },
  {
    name: 'R4 getOrder 代客单分支 ERP 名打回透出快照 erpName',
    file: GD,
    from: "      // 代客单：快照公司·姓名是订单自身冻结数据；同样本人注册身份优先\n      customerText: ownerText || fcText,\n      customerErp: '',   // ERP 客户名仅管理员核对用，不给顾客端",
    to: "      customerText: fcText,\n      customerErp: (fc && fc.erpName) || '',",
    expect: ['T14b 顾客端代客单详情显示本人注册名', 'T14b 顾客端代客单详情 ERP 名置空']
  },
  {
    name: 'R5 getOrder 代客单分支经手人打回透出快照 erpEtypeid',
    file: GD,
    from: "      // 经手人（业绩归属）仅管理员可见\n      customerEtypeid: '', customerEtypeName: ''\n    };\n  }\n  // ── 管理员：定向查档案 ──",
    to: "      customerEtypeid: (fc && fc.erpEtypeid) || '', customerEtypeName: (fc && fc.erpEtypeName) || ''\n    };\n  }\n  // ── 管理员：定向查档案 ──",
    expect: ['T14b 顾客端代客单详情经手人置空', 'T14f getOrder 非管理员两个分支经手人都置空']
  },
  {
    name: 'R6 list.js customerErp 去掉 admin 分流（本地回落透 ERP 名）',
    file: LJ,
    from: "customerErp: admin ? (o.customerErp || (o.forCustomer && o.forCustomer.erpName) || '') : '',",
    to: "customerErp: o.customerErp || (o.forCustomer && o.forCustomer.erpName) || '',",
    expect: ['T14g list.js customerErp 仅管理员']
  },
  {
    name: 'R7 list.js custMain 打回「ERP 名优先」（顾客端也优先 ERP 名）',
    file: LJ,
    from: "custMain: admin\n          ? (o.customerErp || o.customerText || (o.forCustomer && (o.forCustomer.company + ' · ' + o.forCustomer.name)) || '')\n          : (o.customerText || (o.forCustomer && (o.forCustomer.company + ' · ' + o.forCustomer.name)) || ''),",
    to: "custMain: o.customerErp || o.customerText || (o.forCustomer && (o.forCustomer.company + ' · ' + o.forCustomer.name)) || '',",
    expect: ['T14g list.js custMain 分角色']
  },
  {
    name: 'R8 detail.js customerErp 去掉 admin 分流',
    file: DJ,
    from: "customerErp: isAdmin\n        ? (order.customerErp || (order.forCustomer && order.forCustomer.erpName) || '')\n        : '',",
    to: "customerErp: order.customerErp || (order.forCustomer && order.forCustomer.erpName) || '',",
    expect: ['T14h detail.js customerErp 随身份（isAdmin 三元把守）']
  }
];

(async function () {
  console.log('T14 反向注入验证（' + SCENARIOS.length + ' 场景）\n');

  // 基线：当前代码必须全绿
  const base = runGuard();
  ok(base.red === false, '基线：未注入时守门全绿');
  if (base.red) { console.log(base.out); process.exit(1); }

  for (const sc of SCENARIOS) {
    const orig = fs.readFileSync(sc.file, 'utf8');
    if (orig.indexOf(sc.from) < 0) {
      ok(false, sc.name + ' —— ❌ 注入点没找到（from 串与现状代码不符，场景本身失效）');
      continue;
    }
    fs.writeFileSync(sc.file, orig.replace(sc.from, sc.to));
    const r = runGuard();
    const missed = sc.expect.filter(function (k) { return r.out.indexOf('✗ ' + k) < 0; });
    ok(r.red && missed.length === 0,
      sc.name + (r.red ? ' → 守门如期变红' : ' → ❌ 守门没红（断言失效）')
      + (missed.length ? '；未捕获：' + missed.join(' / ') : ''));
    fs.writeFileSync(sc.file, orig);
    // 恢复后必须回绿（防场景之间互相污染）
    const back = runGuard();
    ok(back.red === false, '恢复后回绿');
  }

  // 终态：再跑一次全量守门确认
  const fin = runGuard();
  ok(fin.red === false, '终态：全部恢复后守门全绿');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
