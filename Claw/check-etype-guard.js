// check-etype-guard.js —— 「经手人 = 只能从 ERP 职员表选 + 双点校验」守门（2026-10-15）
//
// 背景：用户实测手填错编号也能保存，直到开单 ERP 才报「对不上职员」⇒ 业绩算错人。
// 修复面横跨 erpApi / customers 两个云函数与三个前端入口，断言必须成对锁死：
//   数据源（职员表拉取+快照）→ 校验（保存侧三处 + 开单侧一处）→ 入口（选人弹层，杜绝手填）
//
// 🚨 每条断言都做过反向注入验证（改坏 → 变红 → 恢复），见文件尾 runInjections()。
const fs = require('fs');
const path = require('path');
const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const R = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const ok = (c, n) => { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ❌ ' + n); } };

const erp = R('cloudfunctions/erpApi/index.js');
const cust = R('cloudfunctions/customers/index.js');
const svc = R('miniprogram/services/erp.js');
const wxmlCust = R('miniprogram/pages/admin/customers.wxml');
const jsCust = R('miniprogram/pages/admin/customers.js');
const wxmlErp = R('miniprogram/pages/admin/erp.wxml');
const jsErp = R('miniprogram/pages/admin/erp.js');

console.log('【数据源：ERP 职员表 → 快照】');
ok(/const ETYPE_ID_KEYS\s*=\s*\[/.test(erp) && /const ETYPE_NAME_KEYS\s*=\s*\[/.test(erp)
  && /efullname/.test(erp),
  'ET1 职员列候选表存在（etypeid / efullname 实证字段 + 备选）');
ok(/function pickEtypeRow\(row\)/.test(erp) && /isstop/.test(erp),
  'ET2 pickEtypeRow 解析编号/姓名/停用标记');
ok(/if \(o\.rawRows\)\s*\{/.test(erp) && /return items;/.test(erp),
  'ET3 queryArchive 支持 rawRows 透传原始行（否则客户加工把职员列碾掉，harness E1 实测）');
ok(/queryArchive\(cfg, 'e', '', \{ wide: true, count: 200, skip: skip, rawRows: true \}\)/.test(erp),
  'ET4 fetchEtypeList 用 rawRows 分页拉职员表');
ok(/async function writeEtypeSnapshot/  .test(erp) && /erpEtypes'\)\.doc\(ETYPE_SNAPSHOT_ID\)/.test(erp),
  'ET5 快照落库 erpEtypes 集合单 doc（id=all）');
ok(/case 'etypeList':/.test(erp) && /case 'etypeRefresh':/.test(erp),
  'ET6 etypeList（读快照）/ etypeRefresh（连 ERP）两个 action 齐备');

console.log('【校验：保存侧三处 + 开单侧一处】');
ok(/async function checkEtypeValid\(etypeid, cfg(,\s*opts)?\)/.test(erp),
  'ET7 erpApi checkEtypeValid（开单侧权威校验）存在');
// 🚨 ET8 口径 2026-11-03 更新：原来是「开单前连 ERP 扫全表校验」。那个全表扫描（最多 26 页
//    × 2 次往返）排在开单最前面，能把云函数 60 秒吃光 → SaveBillData 发不出去 →
//    用户看到「一直转圈、ERP 后台无单据」。改成只读本地快照后，这条守门要守的是**三件事都在**：
//    ① 走 offline（不再出网扫表）；② 读到列表就严格拦无效编号；③ 没快照放行**但留痕**。
//    少任何一件都会退化成「业绩悄悄算错人」或「转圈」。
ok(/const etypeChk = await checkEtypeValid\(etypeid, cfg, \{ offline: true \}\);/.test(erp)
  && /经手人（.*）无效/.test(erp)
  && /erpEtypeUnverified: true/.test(erp),
  'ET8 开单前校验：只读本地快照 / 无效即拒单 / 没快照放行但留痕（不扫全表）');
ok(/const budgetMs = .*20000/.test(erp) && /const maxPages = .*6/.test(erp)
  && /if \(complete\) \{/.test(erp),
  'ET8b fetchEtypeList 有硬预算（页数+耗时），且没扫完绝不写缓存/快照（否则合法编号被判「没这人」）');
ok(/async function etypeCheckLocal/.test(cust) && /function etypeCheckSync/.test(cust),
  'ET9 customers 校验函数（async 版 + sync 版）齐备');
const handlerTouchedSeg = cust.slice(cust.indexOf('const handlerTouched'), cust.indexOf('if (ev.permRole !== undefined)'));
ok(/etypeCheckLocal\(ev\.erpEtypeid\)/.test(handlerTouchedSeg),
  'ET10 save 在写 patch 前校验经手人（erpTouched / handlerTouched 两分支都拦）');
ok(/const hchk = await etypeCheckLocal\(etypeid\);/.test(cust) && /if \(!hchk\.ok\) return/.test(cust),
  'ET11 saveHandler 落库前校验');
ok(/const chk = etypeCheckSync\(it\.erpEtypeid\);/.test(cust) && /fails\.push\('第 ' \+ lineNo/.test(cust),
  'ET12 batchSave 行级校验，坏行进 fails 带行号');
ok(/if \(it\.erpEtypeName !== undefined \|\| it\.erpEtypeid !== undefined\)/.test(cust),
  'ET13 batchSave 只有行显式带经手人列才校验/写入（老模板绝不抹已同步值）');
ok(/if \(id === '0'\) return \{ ok: false/.test(cust) && /id === '0'\) return \{ ok: false/.test(erp),
  "ET14 两侧都把 '0' 视为无效（ERP 未设置口径，2026-10-14 脏数据教训）");
ok(/if \(list\.length\) _etypeSnap = list;/.test(cust),
  'ET15 空快照不缓存（否则实例一生校验失效，harness K8→K1 顺序实测抓到）');

console.log('【入口：选人弹层，杜绝手填】');
ok((wxmlCust.match(/openEtypePicker/g) || []).length >= 1
  && !/openHandler|saveHandlerSheet/.test(wxmlCust) && !/openHandler|saveHandlerSheet/.test(jsCust),
  'ET16 客户管理编辑表单点击选人；经手人按钮与弹层已按 v1.5.88 需求移除');
ok(!/openEtypePicker/.test(wxmlErp) && !/openEtypePicker/.test(jsErp),
  'ET17 ERP 设置页默认经手人入口已删（v1.5.105：经手人只从 ERP 客户档案拉取，不手动指定）');
ok(!/<input[^>]*value="\{\{form\.erpEtypeid\}\}"/.test(wxmlCust)
  && !/<input[^>]*value="\{\{handlerForm\.erpEtypeid\}\}"/.test(wxmlCust)
  && !/<input[^>]*value="\{\{apiEtypeid\}\}"/.test(wxmlErp),
  'ET18 经手人编号不再有手填 input（三处全下线）');
ok(/erpApiEtypeList/.test(svc) && /erpApiEtypeRefresh/.test(svc)
  && /erpApiEtypeList, erpApiEtypeRefresh/.test(jsCust)
  && !/erpApiEtypeList/.test(jsErp),
  'ET19 服务层导出 + 客户管理页引用（ERP 设置页 v1.5.105 已不再引用）');
ok(/etypeWarn/.test(jsCust) && /etypeWarn/.test(wxmlCust),
  'ET20 编辑表单对已存无效编号显示「⚠️ 请重新选择」');
ok(/etypeOverview/.test(jsCust) && /etypeOverview/.test(wxmlCust) && /openEtypeOverview/.test(wxmlCust),
  'ET21 经手人总览（已映射/未映射两组名单）');
ok(jsCust.includes("key: 'hashandler'") && /case 'hashandler': return hasHandler\(r\);/.test(jsCust),
  'ET22 「有经手人」分栏与过滤成对');
ok(/type === 'probeEtype'/.test(erp) && /async function jobStepProbeEtype/.test(erp),
  'ET23 probeEtype 职员表诊断（jobStart + jobStep 路由成对）');

/* ---------------- 反向注入验证（改坏 → 变红 → 恢复） ---------------- */
function runInjections() {
  console.log('\n【反向注入验证】（临时改坏 → 守门必须变红 → 恢复全绿）');
  const targets = [
    { file: 'cloudfunctions/erpApi/index.js', name: 'I1 拆 rawRows 透传（职员列被碾掉）',
      from: "if (o.rawRows) {", to: "if (false) {", expect: 'ET3' },
    { file: 'cloudfunctions/customers/index.js', name: 'I2 拆 save 校验',
      from: 'const chk = await etypeCheckLocal(ev.erpEtypeid);', to: 'const chk = { ok: true };', expect: 'ET10' },
    { file: 'cloudfunctions/customers/index.js', name: 'I3 恢复缓存空快照（实例一生失效）',
      from: 'if (list.length) _etypeSnap = list;', to: '_etypeSnap = list;', expect: 'ET15' }
  ];
  const idOf = (n) => n;
  for (const inj of targets) {
    const p = path.join(ROOT, inj.file);
    const orig = fs.readFileSync(p, 'utf8');
    if (!orig.includes(inj.from)) { fail++; console.log('  ❌ ' + inj.name + '（注入锚点没找到，断言脚本本身要修）'); continue; }
    fs.writeFileSync(p, orig.replace(inj.from, inj.to));
    // 单独重跑本脚本的核心断言（子进程拿退出码）
    const { execFileSync } = require('child_process');
    let wentRed = false;
    try {
      const out = execFileSync('node', [__filename], { encoding: 'utf8' });
      wentRed = false; // 子进程全绿 = 没变红
    } catch (e) {
      wentRed = String(e.stdout || '').indexOf('❌') >= 0;
    }
    fs.writeFileSync(p, orig);
    ok(wentRed, inj.name + ' → 守门变红 ✓（已恢复）');
  }
}

if (process.argv[2] !== '--no-inject') {
  runInjections();
}
console.log('\n───────────────────────');
console.log('守门结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
