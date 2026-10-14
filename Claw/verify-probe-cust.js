// verify-probe-cust.js —— probeCust 诊断 + G20/G8f/G15 断言的反向注入验证。
// 铁律：每条新断言必须「改坏 → 守门变红 → 恢复 → 回绿」都实测过，否则不算数。
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const ERP = path.join(ROOT, 'cloudfunctions/erpApi/index.js');
const CUST_JS = path.join(ROOT, 'miniprogram/pages/admin/customers.js');
const GUARD = 'node Claw/check-erp-payload.js';
const HARNESS = 'node Claw/probe_cust_harness.js';

function run(cmd) {
  try { execSync(cmd, { cwd: ROOT, stdio: 'pipe' }); return true; }
  catch (e) { return false; }
}
function inject(file, oldStr, newStr) {
  const src = fs.readFileSync(file, 'utf8');
  if (src.indexOf(oldStr) < 0) throw new Error('注入点找不到：' + path.basename(file) + ' :: ' + oldStr.slice(0, 50));
  fs.writeFileSync(file, src.replace(oldStr, newStr));
}

const erpSrc = fs.readFileSync(ERP, 'utf8');
const custSrc = fs.readFileSync(CUST_JS, 'utf8');

const scenarios = [
  {
    name: 'R1 jobStart 路由摘掉 probeCust（按钮点了没反应）',
    expect: 'G20b',
    run() { inject(ERP, "if (ev.type === 'probeCust') {", "if (ev.type === 'probeCustDisabled') {"); }
  },
  {
    name: 'R2 jobStep 路由摘掉 probeCust',
    expect: 'G20b',
    run() { inject(ERP, "if (job.type === 'probeCust') return await jobStepProbeCust(id, job, cfg);", "if (job.type === 'probeCustX') return await jobStepProbeCust(id, job, cfg);"); }
  },
  {
    name: 'R3 诊断里混进写接口引用（生产事故形态）',
    expect: 'G20c',
    run() {
      inject(ERP, 'async function jobStepProbeCust(id, job, cfg) {\n  const p = job.payload || {};',
        'async function jobStepProbeCust(id, job, cfg) {\n  const p = job.payload || {};\n  const DIAG_NOTE = \'SaveBillData 绝不调用\';');
    }
  },
  {
    name: 'R4 宽列缩回 1..17（17 以外问不到 = 没扩）',
    expect: 'G20e',
    run() {
      inject(ERP, '17,\n  18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40];', '17];');
    }
  },
  {
    name: 'R5 dump 退回只报列名（认不出哪个是经手人）',
    expect: 'G20f / G8f',
    run() {
      inject(ERP, "  lines.push('  整行值（' + Object.keys(row).length + ' 列）：'", "  lines.push('  列名清单：'");
    }
  },
  {
    name: 'R6 去掉「空 units」问列姿势',
    expect: 'G20d',
    run() { inject(ERP, 'units: [], raw: true, count: 5', 'units: [4, 1, 2], raw: true, count: 5'); }
  },
  {
    name: 'R7 前端入口改名（按钮 bindtap 找不到方法）',
    expect: 'G20h',
    run() { inject(CUST_JS, 'async probeCustQuery() {', 'async probeCustQueryOld() {'); }
  },
  {
    name: 'R8 queryArchive 的 units 覆盖退化',
    expect: 'G15',
    run() {
      inject(ERP, 'const units = Array.isArray(o.units)\n    ? o.units.slice()\n    : (o.wide && !isGoods',
        'const units = o.wide && !isGoods');
    }
  },
  {
    name: 'R9 bundle 阶段不 grep 前端配置了',
    expect: 'G20g',
    run() {
      inject(ERP, "        hits = grepContext(r.body, '默认经手人|经手人', 4)\n          .concat(grepContext(r.body, 'vchbtype', 2))\n          .concat(grepContext(r.body, 'etypeid|etype_id', 3));",
        '        hits = [];');
    }
  },
  {
    name: 'R10 handlerSync 的 noHandler dump 退回只报列名',
    expect: 'G8f',
    run() {
      inject(ERP, "        const dump = archiveDumpLines(r.hits,\n          'ERP 客户档案实际返回' + (r.wide ? '（宽列查询已摊开）' : '（宽列查询未生效，仅默认列）'), bt);\n        dump.forEach(function (d) { line += '\\n  ↳ ' + d; });",
        "        const keys = (r.hits && r.hits.rawKeys) || [];\n        line += '\\n  ↳ ERP 客户档案实际列名：' + keys.slice(0, 60).join(',');");
    }
  }
];

let allOk = true;
(async function () {
  for (const sc of scenarios) {
    try { sc.run(); }
    catch (e) {
      console.log('✗ ' + sc.name + ' —— 注入失败：' + e.message);
      allOk = false;
      fs.writeFileSync(ERP, erpSrc); fs.writeFileSync(CUST_JS, custSrc);
      continue;
    }
    const green = run(GUARD);
    if (green) {
      console.log('✗ ' + sc.name + ' —— 改坏了守门仍然全绿（断言无效！）');
      allOk = false;
    } else {
      console.log('✓ ' + sc.name + ' —— 如期变红（' + sc.expect + '）');
    }
    fs.writeFileSync(ERP, erpSrc); fs.writeFileSync(CUST_JS, custSrc);
  }
  // 恢复后：守门 + harness 都必须回绿
  const g = run(GUARD);
  const h = run(HARNESS);
  console.log(g ? '✓ 恢复后守门回绿（check-erp-payload）' : '✗ 恢复后守门仍红');
  console.log(h ? '✓ 恢复后 harness 回绿（probe_cust 24 断言）' : '✗ 恢复后 harness 仍红');
  process.exit(allOk && g && h ? 0 : 1);
})();
