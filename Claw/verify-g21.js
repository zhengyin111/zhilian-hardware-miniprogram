// 反向注入验证（G21 组 + G19i + harness 标记断言）：
// 每个场景改坏一处 → 守门/harness 必须变红 → 恢复 → 最终必须全绿
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const ERP = path.join(ROOT, 'cloudfunctions/erpApi/index.js');
const GUARD = 'node Claw/check-erp-payload.js';

function runGuard() {
  try { execSync(GUARD, { cwd: ROOT, stdio: 'pipe' }); return true; }
  catch (e) { return false; }
}
function runHarness(f) {
  try { execSync('node Claw/' + f, { cwd: ROOT, stdio: 'pipe' }); return true; }
  catch (e) { return false; }
}
function inject(file, oldStr, newStr) {
  const src = fs.readFileSync(file, 'utf8');
  if (src.indexOf(oldStr) < 0) throw new Error('注入点找不到：' + oldStr.slice(0, 60));
  fs.writeFileSync(file, src.replace(oldStr, newStr));
}

const erpSrc = fs.readFileSync(ERP, 'utf8');

const scenarios = [
  {
    name: 'R1 DIAG_BUILD 常量被改名（G21a）',
    expect: 'guard',
    run() {
      inject(ERP,
        "const DIAG_BUILD = 'v1.3.21';\nconst DIAG_MARK = function (text) { return '【诊断版本 ' + DIAG_BUILD + '】' + text; };",
        "const DIAG_VERSION = 'v1.3.21';\nconst DIAG_MARK = function (text) { return '【诊断版本 ' + DIAG_VERSION + '】' + text; };");
    }
  },
  {
    name: 'R2 probeBill 末行标记被拆掉（G21b）',
    expect: 'guard',
    run() {
      inject(ERP,
        "lines.push(DIAG_MARK('把上面完整日志发给开发：按真实方法名接上反查后，「撤销开单」才能自动删除 ERP 单据。'));",
        "lines.push('把上面完整日志发给开发：按真实方法名接上反查后，「撤销开单」才能自动删除 ERP 单据。');");
    }
  },
  {
    name: 'R3 probeCust 首行标记被拆掉（G21c）',
    expect: 'guard',
    run() {
      inject(ERP,
        "log: tail(log.concat([DIAG_MARK('客户档案列名诊断 · 全程只读 · 阶段链 登录→宽列1..40→默认列集→页面/JS包→汇总'),",
        "log: tail(log.concat(['客户档案列名诊断 · 全程只读 · 阶段链 登录→宽列1..40→默认列集→页面/JS包→汇总',");
    }
  },
  {
    name: 'R4 pager2 阶段被改名（拆步被打回，G21d）',
    expect: 'guard',
    run() {
      inject(ERP, "if (phase === 'pager2') {", "if (phase === 'pagerX') {");
    }
  },
  {
    name: 'R5 pages 阶段超时改回 6 秒（G21e）',
    expect: 'guard',
    run() {
      inject(ERP,
        "const r = await request(SESSION.base + '/yunerp362557/' + t.path, {\n          method: 'GET', headers: { Cookie: s.cookie }, timeout: 2000\n        });",
        "const r = await request(SESSION.base + '/yunerp362557/' + t.path, {\n          method: 'GET', headers: { Cookie: s.cookie }, timeout: 6000\n        });");
    }
  },
  {
    name: 'R6 服务清单超时改回 6 秒（G21f）',
    expect: 'guard',
    run() {
      inject(ERP, "    timeout: 2200\n  });", "    timeout: 6000\n  });");
    }
  },
  {
    name: 'R7 apiPost 超时参数被删（G21g）',
    expect: 'guard',
    run() {
      inject(ERP,
        "    // 诊断类调用传更短超时（不传 = 12 秒原行为，生产链路一律不受影响）：\n    // 云函数单步只有 3 秒，请求挂住会让整步被杀、连失败日志都留不下。\n    // 宁可 2.2 秒掐断记一条失败日志，也别整步消失。\n    timeout: timeout || 12000\n  });",
        "  });");
    }
  },
  {
    name: 'R8 预热容错被打回裸 await（G21h）',
    expect: 'guard',
    run() {
      inject(ERP,
        "      try { await newPageGuid(s.cookie); } catch (e) { /* 预热失败无所谓，查询步骤自带重取与兜底 */ }\n    } catch (e) {\n      return await fail('连接 ERP 失败：' + ((e && e.message) || String(e)), { locked: !!(e && e.locked) });\n    }\n    const patch = {\n      log: tail(log.concat([DIAG_MARK('单据反查诊断",
        "      await newPageGuid(s.cookie);\n    } catch (e) {\n      return await fail('连接 ERP 失败：' + ((e && e.message) || String(e)), { locked: !!(e && e.locked) });\n    }\n    const patch = {\n      log: tail(log.concat([DIAG_MARK('单据反查诊断");
    }
  },
  {
    name: 'R9 前端 maxSteps 打回 10（G19i）',
    expect: 'guard',
    run() {
      inject(path.join(ROOT, 'miniprogram/pages/order/detail.js'), 'maxSteps: 16,', 'maxSteps: 10,');
    }
  },
  {
    name: 'R10 DIAG_BUILD 值变了但 harness 还断言旧值（harness 标记断言有效性）',
    expect: 'harness',
    run() {
      inject(ERP, "const DIAG_BUILD = 'v1.3.21';", "const DIAG_BUILD = 'v9.9.9';");
    }
  }
];

let allOk = true;
(async function () {
  for (const sc of scenarios) {
    let injected = true;
    try { sc.run(); } catch (e) {
      console.log('✗ ' + sc.name + ' —— 注入失败：' + e.message);
      allOk = false; injected = false;
    }
    if (injected) {
      let green;
      if (sc.expect === 'harness') {
        green = runHarness('probe_bill_harness.js') && runHarness('probe_cust_harness.js');
      } else {
        green = runGuard();
      }
      if (green) {
        console.log('✗ ' + sc.name + ' —— 改坏了仍然全绿（断言无效！）');
        allOk = false;
      } else {
        console.log('✓ ' + sc.name + ' —— 如期变红');
      }
    }
    // 恢复
    fs.writeFileSync(ERP, erpSrc);
    const det = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/order/detail.js'), 'utf8');
    if (det.indexOf('maxSteps: 10,') >= 0) {
      fs.writeFileSync(path.join(ROOT, 'miniprogram/pages/order/detail.js'), det.replace('maxSteps: 10,', 'maxSteps: 16,'));
    }
  }
  const g = runGuard();
  const h1 = runHarness('probe_bill_harness.js');
  const h2 = runHarness('probe_cust_harness.js');
  console.log((g && h1 && h2) ? '✓ 全部恢复后：守门 + 两个 harness 回绿' : '✗ 恢复后仍有红（恢复不完整！）');
  process.exit(allOk && g && h1 && h2 ? 0 : 1);
})();
