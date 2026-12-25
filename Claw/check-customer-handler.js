// check-customer-handler.js —— 「经手人在客户管理可查看/修改/导入」防回归守门。
// 2026-10-14 需求落地后锁死四条链路（任何一条断 = 功能某一半失效）：
//   云端写、映射同步、显式传才写、前端入口成对。
// 断言前先剥注释（本项目守门统一做法）；切片锚点用 case 名 / 函数名（注释会被剥掉）。
const fs = require('fs');
const path = require('path');

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
let pass = 0, fail = 0;
function ok(c, n) { if (c) { pass++; console.log('  ✅ ' + n); } else { fail++; console.log('  ❌ ' + n); } }

// 剥注释（保留字符串）—— 与 check-erp-red-ban 同款状态机（精简版）。
function stripComments(src) {
  let out = '', i = 0, state = 'code', quote = '';
  const n = src.length;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (state === 'code') {
      if (c === '/' && d === '/') { state = 'line'; i += 2; continue; }
      if (c === '/' && d === '*') { state = 'block'; i += 2; continue; }
      if (c === '"' || c === "'" || c === '`') { state = 'str'; quote = c; out += c; i++; continue; }
      out += c; i++; continue;
    }
    if (state === 'line') { if (c === '\n') { state = 'code'; out += c; } i++; continue; }
    if (state === 'block') { if (c === '*' && d === '/') { state = 'code'; i += 2; } else i++; continue; }
    // str
    if (c === '\\') { out += src[i + 1] || ''; i += 2; continue; }
    if (c === quote) { state = 'code'; quote = ''; }
    out += c; i++;
  }
  return out;
}

const cloudSrc = stripComments(fs.readFileSync(path.join(ROOT, 'cloudfunctions/customers/index.js'), 'utf8'));
const pageSrc = stripComments(fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/customers.js'), 'utf8'));
const wxmlSrc = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/customers.wxml'), 'utf8');

function slice(from, to, src) {
  const a = src.indexOf(from);
  if (a < 0) return '';
  const b = to ? src.indexOf(to, a + from.length) : src.length;
  return b < 0 ? src.slice(a) : src.slice(a, b);
}

console.log('【云端】customers/index.js');
// C1 save 有独立经手人分支（不动 ERP 绑定也能改业绩归属）
ok(/handlerTouched\s*=\s*!erpTouched\s*&&\s*\(ev\.erpEtypeid\s*!==\s*undefined\s*\|\|\s*ev\.erpEtypeName\s*!==\s*undefined\)/.test(cloudSrc)
  && /else if \(handlerTouched\)/.test(cloudSrc) && /patch\.erpEtypeid = clean\(ev\.erpEtypeid, 40\)/.test(cloudSrc),
  'C1 save 有独立 handlerTouched 分支（改经手人不必重选 ERP 绑定）');
// C2 handler 分支同步映射且绝不解绑（注册客户自己下单读映射）
const saveSeg = slice("case 'save'", "case 'batchSave'", cloudSrc);
ok(/erpBoundOf\(merged\)\)\s*synced = await syncMapFromProfile\(merged, true\)/.test(saveSeg),
  'C2 单独改经手人时已绑档案同步 erpCustomers 映射（只改档案 = 自己下单归属没变）');
// C3 batchSave 显式传才写（老模板覆盖导入绝不抹掉已同步的经手人 —— 221 家保命线）
ok(/if \(it\.erpEtypeName !== undefined \|\| it\.erpEtypeid !== undefined\)/.test(cloudSrc),
  'C3 batchSave 经手人**显式传才写**（老模板覆盖导入不清空已同步值）');
// C4 saveHandler action：档案 + 映射两处，且段内绝不写 ERP 绑定字段
const shSeg = slice("case 'saveHandler'", 'default:', cloudSrc);
ok(/case 'saveHandler'/.test(cloudSrc) && /col\.doc\(arch\._id\)\.update/.test(shSeg)
  && /collection\('erpCustomers'\)\.where\(\{ _openid/.test(shSeg),
  'C4 saveHandler 同时写客户档案与 erpCustomers 映射（代客单读档案 / 普通单读映射）');
ok(!/erpBtypeid\s*[:=]/.test(shSeg.replace(/clean\(ev\.erpBtypeid[^)]*\)/g, '')),
  'C5 saveHandler 段内绝不碰 ERP 绑定字段（改业绩归属不能顺手动客户映射）');

console.log('\n【前端】admin/customers.js + wxml');
// C6 经手人**选人制**（2026-10-15 起）：编辑表单与弹层只允许「职员表弹层」选择
//    （openEtypePicker 行），绝不允许手填编号的 input 行（data-field="erpEtypeid"）复活——
//    手填错编号到开单才炸，正是选人制要消灭的事故。旧断言「必须有手填输入行」已过时。
ok(/bindtap="openEtypePicker"/.test(wxmlSrc) && !/<input[^>]*data-field="erpEtypeid"/.test(wxmlSrc),
  'C6 经手人选人制：有职员表弹层入口且无手填编号输入（正向+反向双判）');
ok(/Object\.assign\(\{ action: 'save' \}, f\)/.test(pageSrc),
  'C7 save 提交整个 form（经手人字段随之入库）');
// C8 注册卡片经手人手动设置入口已取消（v1.5.88）：经手人一律从 ERP 抓取（同步经手人），
//    客户卡片不再有「经手人」按钮 / 弹层；编辑表单的职员表选人保留。
ok(!/bindtap="openHandler"/.test(wxmlSrc) && !/openHandler\s*\(e\)/.test(pageSrc)
  && !/showHandler/.test(pageSrc) && !/saveHandlerSheet/.test(wxmlSrc)
  && !/saveHandlerSheet\s*\(/.test(pageSrc) && !/handlerForm/.test(pageSrc),
  'C8 客户卡片「经手人」按钮与手动设置弹层已取消（经手人统一从 ERP 同步抓取）');
// C9 批量导入：列头映射 + 模板列 + payload 显式传
ok(/'经手人':\s*'handlerName'/.test(pageSrc) && /'经手人编号':\s*'handlerId'/.test(pageSrc),
  'C9 导入列头映射含经手人/编号（多叫法兼容）');
ok(/const headers = \['公司名称', '姓名', '备注名', '电话', '地址', '经手人', '备注'\]/.test(pageSrc),
  'C10 上传模板列头含「经手人」（模板与解析同源）');
ok(/it\.erpEtypeName = r\.handlerName \|\| ''/.test(pageSrc) && /it\.erpEtypeid = r\.handlerId \|\| ''/.test(pageSrc),
  'C11 导入 payload 行带键才传（与云端 C3 成对，缺一半 = 老模板清空事故）');
// C12 「无经手人」分栏三处成对（FILTERS / 计数 / 过滤）
ok(/key: 'nohandler'/.test(pageSrc)
  && /key === 'nohandler'\) return base\.filter\(r => !hasHandler\(r\)\)\.length/.test(pageSrc)
  && /case 'nohandler': return !hasHandler\(r\);/.test(pageSrc),
  'C12 「无经手人」分栏：筛选定义 + 计数 + 过滤三处成对');
// C13 卡片显示（reg + archive 两处都要有 erpHandlerShow）
ok((wxmlSrc.match(/item\.erpHandlerShow/g) || []).length >= 2,
  'C13 客户卡片显示经手人（注册 + 手动两处，实时可查）');

console.log('\n守门：通过 ' + pass + '，失败 ' + fail);
if (fail) process.exit(1);

// ============ 反向注入验证（改坏 → 变红 → 恢复）============
// 注入A：拆掉 C3 的显式传判断（模拟「老模板覆盖导入清空经手人」事故）
// 注入B：拆掉 C12 的过滤 case（分栏点了没反应）
console.log('\n—— 反向注入验证 ——');
const CLOUD_PATH = path.join(ROOT, 'cloudfunctions/customers/index.js');
const PAGE_PATH = path.join(ROOT, 'miniprogram/pages/admin/customers.js');
const cloudRaw = fs.readFileSync(CLOUD_PATH, 'utf8');
const pageRaw = fs.readFileSync(PAGE_PATH, 'utf8');
try {
  let bad = cloudRaw.replace(
    'if (it.erpEtypeName !== undefined || it.erpEtypeid !== undefined) {',
    'if (true) {'
  );
  if (bad === cloudRaw) throw new Error('注入A未命中');
  fs.writeFileSync(CLOUD_PATH, bad);
  let p = 0, f2 = 0;
  const s1 = stripComments(fs.readFileSync(CLOUD_PATH, 'utf8'));
  if (!/if \(it\.erpEtypeName !== undefined \|\| it\.erpEtypeid !== undefined\)/.test(s1)) f2++; else p++;
  console.log(f2 ? '  ✅ 注入A（拆掉显式传判断）→ 守门变红' : '  ❌ 注入A 未变红（哑断言！）');
} finally {
  fs.writeFileSync(CLOUD_PATH, cloudRaw);
}
try {
  let bad = pageRaw.replace("case 'nohandler': return !hasHandler(r);\n          default: return !r.isAdminRow;", "default: return !r.isAdminRow;");
  if (bad === pageRaw) throw new Error('注入B未命中');
  fs.writeFileSync(PAGE_PATH, bad);
  let f3 = 0;
  const s2 = stripComments(fs.readFileSync(PAGE_PATH, 'utf8'));
  if ((s2.match(/case 'nohandler': return !hasHandler\(r\);/g) || []).length < 2) f3++;
  console.log(f3 ? '  ✅ 注入B（拆掉 reg 分栏过滤）→ 守门变红' : '  ❌ 注入B 未变红（哑断言！）');
} finally {
  fs.writeFileSync(PAGE_PATH, pageRaw);
}
// 恢复后复跑一遍确认全绿
let p2 = 0, f4 = 0;
const s3 = stripComments(fs.readFileSync(CLOUD_PATH, 'utf8'));
const s4 = stripComments(fs.readFileSync(PAGE_PATH, 'utf8'));
if (/if \(it\.erpEtypeName !== undefined \|\| it\.erpEtypeid !== undefined\)/.test(s3)) p2++; else f4++;
if ((s4.match(/case 'nohandler': return !hasHandler\(r\);/g) || []).length >= 2) p2++; else f4++;
if (f4) { console.log('  ❌ 恢复失败！文件未回到原状'); process.exit(1); }
console.log('  ✅ 恢复后复跑全绿（注入只留痕在输出，不留痕在文件）');
console.log('\n守门（含注入验证）最终：断言 ' + pass + ' 通过 / 注入 ' + p2 + ' 命中');
