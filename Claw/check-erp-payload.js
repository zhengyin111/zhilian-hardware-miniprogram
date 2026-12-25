// check-erp-payload.js —— ERP 开单报文「形状一致性」守门。
//
// 为什么需要它：ERP 保存失败时只回一句笼统话术（HTTP 200 + Error.Code=0「保存失败，请稍后重试。」），
// 没有任何字段级线索。唯一可靠的基准是 ERP 自己 UI 发出的真实报文（2026-09-29 save.har）。
// 一旦代码里的报文形状与那份基准漂移，就会**所有单一律开不出去**且极难定位。
//
// 基准（save.har 实证）：
//   · SaveBillData            明细 = 82 个字段
//   · CheckVchDataNew / PassVch 明细 = 85 个字段（多 pjobmancode / sdate / stablename）
//   · 表头 macaddress 非空、defdiscount 无折扣时为 "0"、vsfdata 是 40 个固定空键
//
// 🚨 历史事故一：那 3 个「校验专用」字段被写进了通用明细模板 → 保存报文多出 3 列 →
//    ERP 抛 Code 0「保存失败，请稍后重试。」→ 所有单（含代客单）全部开不了。
// 🚨 历史事故二：修完上面那条**仍然全站失败**，根因是 etypeid（经手人）**整个键没写**。
//    ERP 报文里这个键永远存在、值可为空串；键不存在 → 服务端取不到 → 同样 Code 0。
//
// 运行：node Claw/check-erp-payload.js
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'cloudfunctions/erpApi/index.js'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, msg) { console.log((cond ? '✅' : '❌') + ' ' + msg); if (cond) pass++; else fail++; }

// 只剥「真注释」：行注释 // 与块注释 /* */。
// 🚨 2026-10-14 实测教训：老实现是两条正则（先 /*.*?*/ 再 //.*），**不识别字符串**——
//   erpApi/index.js 的 request() 里 Accept 头写着 'application/json, text/javascript, */*; q=0.01'，
//   字符串里的「斜杠星」被当成块注释起点，一路吃到几十行后的下一个「星斜杠」，
//   CLEAN 里 request/netErr/parseJson/ensureSession 整段消失 —— 而当时 83 条断言
//   恰好没有一条看那段，**全程假绿**。本轮新写的 fetchWithBudget 又带一个同款序列，
//   直接把 matchBillRow/queryVchcodeByBillNo 也吃掉，G18f/g/h 当场飘红才暴露。
//   所以改成字符串感知的小词法剥离：注释只在「代码态」才算注释，字符串/模板串/正则字面量
//   内容原样保留（F 组 countKeys 等断言本来就要数字面量内容，不能连字符串一起抹；
//   正则字面量里含引号很常见，如 /["']/，不识别就会把后半文件当字符串吞掉）。
function stripComments(s) {
  let out = '';
  let i = 0;
  const n = s.length;
  let state = 'code';   // code | sq | dq | tpl | line | block | regex | regexclass
  // 「斜杠」是正则起点还是除号：看前一个有效字符/词。
  // 这些字符/词后面只可能跟正则（跟它们后面的除号写法不合法或极罕见）。
  const regexOk = function (prevCh, prevWord) {
    if (prevCh === '') return true;
    if ('(,=:[!&|?{;'.indexOf(prevCh) >= 0) return true;
    return ['return', 'typeof', 'case', 'in', 'of', 'do', 'else', 'void', 'delete', 'instanceof'].indexOf(prevWord) >= 0;
  };
  while (i < n) {
    const c = s[i];
    const c2 = s[i + 1];
    if (state === 'code') {
      if (c === "'") { state = 'sq'; out += c; i++; continue; }
      if (c === '"') { state = 'dq'; out += c; i++; continue; }
      if (c === '`') { state = 'tpl'; out += c; i++; continue; }
      if (c === '/' && c2 === '/') { state = 'line'; i += 2; continue; }
      if (c === '/' && c2 === '*') { state = 'block'; i += 2; continue; }
      if (c === '/') {
        const trimmed = out.replace(/\s+$/, '');
        const wm = trimmed.match(/([A-Za-z_$][\w$]*)$/);
        if (regexOk(trimmed.slice(-1), wm ? wm[1] : '')) state = 'regex';
        out += c; i++; continue;
      }
      out += c; i++; continue;
    }
    if (state === 'sq' || state === 'dq' || state === 'tpl') {
      if (c === '\\') { out += c + (c2 || ''); i += 2; continue; }
      if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"') || (state === 'tpl' && c === '`')) state = 'code';
      out += c; i++; continue;
    }
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c; }
      i++; continue;
    }
    if (state === 'block') {
      if (c === '*' && c2 === '/') { state = 'code'; i += 2; continue; }
      i++; continue;
    }
    if (state === 'regex') {
      if (c === '\\') { out += c + (c2 || ''); i += 2; continue; }
      if (c === '[') { state = 'regexclass'; out += c; i++; continue; }
      if (c === '/') { state = 'code'; }
      out += c; i++; continue;
    }
    // regexclass：字符类里的 / 不结束正则
    if (c === '\\') { out += c + (c2 || ''); i += 2; continue; }
    if (c === ']') state = 'regex';
    out += c; i++;
  }
  return out;
}
const CLEAN = stripComments(SRC);

/* ---- X0 剥注释器自检（2026-10-14 新增）----
 * 上面那次事故的共性：剥离器悄悄吃掉代码/泄漏注释，而所有断言都在假绿。
 * 所以给守门自己上两道锁，跑任何断言之前先验证 CLEAN 是完整的：
 *   ① 不泄漏注释内容（🚨 标记按项目约定只出现在注释里，CLEAN 里不该有）；
 *   ② 不吃掉代码（函数定义个数逐个对得上 + 几个被真实吃掉过的函数点名要在）。 */
ok(CLEAN.indexOf('🚨') < 0,
  'X0a 剥注释后不泄漏注释内容（🚨 只出现在注释里；泄漏说明剥离器漏剥，断言会在注释上假绿）');
const fnDefCount = function (s) { return (s.match(/(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(/g) || []).length; };
const nSrcFn = fnDefCount(SRC);
const nCleanFn = fnDefCount(CLEAN);
const missingNamed = ['async function ensureSession(', 'function request(',
  'async function queryVchcodeByBillNo(', 'async function deleteErpOrderForm(',
  'async function erpCancelGate(', 'function extractIdentifiers(']
  .filter(function (k) { return CLEAN.indexOf(k) < 0; });
ok(nSrcFn === nCleanFn && nSrcFn > 50 && !missingNamed.length,
  'X0b 剥注释没吃掉任何函数定义（SRC ' + nSrcFn + ' / CLEAN ' + nCleanFn + ' 个'
  + (missingNamed.length ? '；缺：' + missingNamed.join(', ') : '')
  + '；2026-10-14 字符串里的通配序列曾把成百行代码当块注释吃掉，83 条断言全程假绿）');

// 真实样本的 82 个明细字段（SaveBillData）
const REF_SAVE_DETAIL = ['rowid', 'colrowno', 'modivchcode', 'vchcode', 'atypeid', 'btypeid', 'etypeid', 'ktypeid', 'ktypeid2', 'ptypeid', 'kwtypeid', 'qty', 'discount', 'discountprice', 'costtotal', 'costprice', 'blockno', 'goodsno', 'price', 'total', 'prodate', 'usefulenddate', 'taxprice', 'taxtotal', 'comment', 'date', 'usedtype', 'period', 'tax_total', 'tax', 'discounttotal', 'assqty', 'assprice', 'assdiscountprice', 'asstaxprice', 'unitrate', 'vchtype', 'costmode', 'unit', 'ordercode', 'orderdlycode', 'invocetotal', 'projectid', 'retailprice', 'handinputzero', 'pstatus', 'vipcardid', 'promovchcode', 'feetotal', 'stufftotal', 'mentotal', 'produretotal', 'inprice', 'intotal', 'sideqty', 'pgmancode', 'snmancode', 'pgholqty', 'pgholinqty', 'dlyorder', 'orderuniqueid', 'goodsbatchid', 'upnumber', 'ubarcode', 'olddata', 'sltypeid', 'jhdate', 'goodsorderid', 'proid', 'yearperiod', 'ordervchtype', 'sndetails', 'olddlyorder', 'forceover', 'fctypeid', 'fcrate', 'fctotal', 'lctotal', 'lcprice', 'bomtype', 'bomvchcode', 'customer'];
// 只属于校验/审核接口的 3 个字段
const CHECK_ONLY = ['pjobmancode', 'sdate', 'stablename'];

/* ---- A. 保存用明细模板：字段集必须等于「基准 82 字段 − 条件字段 etypeid」 ---- */
const drStart = CLEAN.indexOf('function detailRow(');
const drEnd = CLEAN.indexOf('function toCheckDetail(');
const drSrc = (drStart >= 0 && drEnd > drStart) ? CLEAN.slice(drStart, drEnd) : '';
ok(!!drSrc, 'A1 找到 detailRow 实现');

const assignStart = drSrc.indexOf('Object.assign({');
const assignEnd = drSrc.indexOf('}, o || {})');
const baseLiteral = (assignStart >= 0 && assignEnd > assignStart) ? drSrc.slice(assignStart, assignEnd) : '';
const baseKeys = (baseLiteral.match(/(?:^|[{,\s])([a-z][a-z0-9_]*)\s*:/g) || [])
  .map(function (s) { return s.replace(/[^a-z0-9_]/g, ''); });
const baseSet = new Set(baseKeys);

// 基准里除 etypeid（在模板之后**无条件单独写入**，见 F5）之外的 81 个字段必须都在模板字面量里
const mustHave = REF_SAVE_DETAIL.filter(function (k) { return k !== 'etypeid'; });
const missing = mustHave.filter(function (k) { return !baseSet.has(k); });
ok(!!baseLiteral && missing.length === 0, 'A2 保存明细模板含基准 81 个固定字段（etypeid 由 F5 单独断言）' + (missing.length ? '；缺：' + missing.join(',') : ''));

const notInRef = [...baseSet].filter(function (k) { return REF_SAVE_DETAIL.indexOf(k) < 0; });
ok(notInRef.length === 0, 'A3 保存明细模板不含基准之外的字段' + (notInRef.length ? '；多：' + notInRef.join(',') : ''));

// 🚨 核心红线：那 3 个字段绝不能出现在保存模板里
const leaked = CHECK_ONLY.filter(function (k) { return baseSet.has(k); });
ok(leaked.length === 0, 'A4 保存明细模板不含校验专用字段（pjobmancode/sdate/stablename）' + (leaked.length ? '；泄漏：' + leaked.join(',') : ''));

// 这 3 个字段必须只出现在 forCheck 分支里
const forCheckBlock = (function () {
  const i = drSrc.indexOf('if (forCheck)');
  if (i < 0) return '';
  const j = drSrc.indexOf('} else {', i);
  return drSrc.slice(i, j > i ? j : i + 300);
})();
const inForCheck = CHECK_ONLY.filter(function (k) { return forCheckBlock.indexOf(k) >= 0; });
ok(inForCheck.length === CHECK_ONLY.length, 'A5 校验专用字段只在 forCheck 分支内出现');

/* ---- B. 保存路径调用 detailRow 时不得传 forCheck ---- */
const coreStart = CLEAN.indexOf('async function actionPushOrderCore(');
const coreEnd = CLEAN.indexOf('async function actionPushOrder(', coreStart);
const coreSrc = (coreStart >= 0 && coreEnd > coreStart) ? CLEAN.slice(coreStart, coreEnd) : CLEAN;
ok(/detailRow\(\s*Object\.assign\(/.test(coreSrc) && !/detailRow\([^)]*,\s*true/.test(coreSrc),
  'B1 保存路径用 detailRow(...,) 单参调用（不带 forCheck）');

/* ---- C. 校验路径必须补齐那 3 个字段 ---- */
ok(/map\(\s*toCheckDetail\s*\)/.test(CLEAN), 'C1 CheckVchDataNew 的明细经 toCheckDetail 补齐');
const tcSrc = CLEAN.slice(CLEAN.indexOf('function toCheckDetail('), CLEAN.indexOf('// 值集数据 vsfdata'));
ok(CHECK_ONLY.every(function (k) { return tcSrc.indexOf(k) >= 0; }), 'C2 toCheckDetail 补齐全部 3 个校验专用字段');

/* ---- D. 表头三处口径 ---- */
ok(/defdiscount:\s*\(\s*billDiscount\s*>=\s*1\s*\?\s*'0'/.test(CLEAN) || /defdiscount:[^,\n]*\?\s*'0'/.test(CLEAN),
  'D1 defdiscount 无折扣时写 "0"（与真实报文一致，不写 "1"）');
ok(/macaddress:\s*String\(cfg\.macaddress\s*\|\|\s*'[0-9A-Fa-f]{8,}'\)/.test(CLEAN),
  'D2 macaddress 用非空默认值（真实报文带客户端 MAC）');
ok(/vsfdata:\s*emptyVsfData\(\)/.test(CLEAN), 'D3 vsfdata 用 40 键固定模板，不用 {}');
ok(/function emptyVsfData\(\)[\s\S]{0,200}?i\s*<=\s*20/.test(CLEAN), 'D4 emptyVsfData 生成 20 组键值');

/* ---- E. 失败时留「报文比对」，便于下次定位 ---- */
ok(/报文比对/.test(SRC), 'E1 保存失败时把报文比对结果写进 erpError（可诊断）');

/* ---- F. 字段级自检 + 经手人（2026-10-13 二次事故） ----
 * 二次事故的真根因：与真实报文逐字段比对后，唯一的差异是**没有带 etypeid**（经手人）——
 * ERP 自己发报文时顶层带、明细每一行也带。少了它 ERP 只回 Code 0 笼统话术，所有单一律失败。
 * 当时我们只知道「明细 81 个字段」，不知道少的是哪一个，白白耗掉一整轮排查 → 以下把这件事钉死。
 *
 * 三次修正（本轮）：关键不是"经手人的值"，而是"这个键在不在"。
 * 依据 ERP 自己的前端源码 Claw/GoodsBasePage.js · InitBillState：
 *   `if (SysCon.EtypeDefault) { Etype.setValue(UserInfo.UserID) } else { FormData["etypeid"]='' }`
 *   ⇒ 空值是合法状态、键永远存在。我们此前的"没配就整个字段不传"才是故障源。 */
const wxmlErp = (function () { try { return fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/erp.wxml'), 'utf8'); } catch (e) { return ''; } })();

// F1 基准字段表必须内嵌，且条数与真实报文一致（顶层 63 / 明细 82）
function countKeys(name) {
  const i = CLEAN.indexOf('const ' + name + ' = [');
  if (i < 0) return -1;
  const j = CLEAN.indexOf('];', i);
  if (j < 0) return -1;
  return (CLEAN.slice(i, j).match(/'[a-z][a-z0-9_]*'/g) || []).length;
}
const nBill = countKeys('BENCH_BILL_KEYS');
const nDetail = countKeys('BENCH_DETAIL_KEYS');
ok(nBill === 63 && nDetail === 82, 'F1 内嵌基准字段表条数正确（顶层 ' + nBill + '/63、明细 ' + nDetail + '/82）');

// F2 🚨 基准明细表**必须含 etypeid** —— 它正是二次事故的判据字段，绝不能被"顺手清理"掉
const benchDetailHit = (function () {
  const i = CLEAN.indexOf('const BENCH_DETAIL_KEYS = [');
  const j = CLEAN.indexOf('];', i);
  return i >= 0 && CLEAN.slice(i, j).indexOf("'etypeid'") >= 0;
})();
ok(benchDetailHit, 'F2 基准明细表含 etypeid（二次事故的判据字段）');

// F3 失败时必须算出「缺哪个字段」，而不是只报一个数量
ok(/function payloadShapeDiff\(/.test(CLEAN) && /payloadShapeDiff\(bill\)/.test(CLEAN),
  'F3 保存失败时按字段名列出差异（缺/多），不只给字段数');
ok(/缺：/.test(CLEAN) && /多：/.test(CLEAN), 'F3b 差异文案含「缺：」「多：」字样（人一眼可读）');

// F4 经手人为空时必须给出可照做的动作（否则用户只能对着一句笼统话术发呆）
ok(/etypeid\s*\?\s*''/.test(CLEAN) && /经手人/.test(CLEAN) && /ERP 设置/.test(CLEAN),
  'F4 经手人为空时提示「去 ERP 设置填经手人编号」的兜底动作');

/* ---- F5~F10 经手人（etypeid）：键必须**始终存在**，值允许为空串 ----
 *
 * 🚨 三次事故的最终结论（依据 ERP 自己的前端源码 Claw/GoodsBasePage.js · InitBillState）：
 *   ERP 自己序列化的报文里 etypeid 永远作为键存在，取值只有
 *     · 「默认当前操作员为经手人」勾选 → 当前操作员编号
 *     · 该配置取消勾选        → 空字符串（源码显式 `FormData["etypeid"]=''`）
 *   ⇒ 空值是合法状态，「键不存在」不是。历史写法「没配就整字段不传」
 *     让顶层与每行明细各少一个键 → 服务端取不到键 → Code 0 通用异常 → 所有单一律失败。
 *   这几条断言钉死：**任何"有条件地不写 etypeid"的写法都不许再出现**。 */
// F5 明细行无条件写入 etypeid（不是 if(et) 才写）
ok(/row\.etypeid\s*=/.test(drSrc) && !/if\s*\(\s*et\s*\)/.test(drSrc),
  'F5 明细行**无条件**写入 etypeid（不得再出现 if(et) row.etypeid= 的条件写法）');

// F6 保存路径每行明细都必须带 etypeid 键（rowExtra 无条件）
ok(/const rowExtra\s*=\s*\{\s*etypeid\s*:\s*etypeid\s*\}/.test(coreSrc),
  'F6 保存路径每行明细无条件带 etypeid（rowExtra = { etypeid }）');

// F7 单据头文本里 etypeid 必须直接出现在 bill 对象字面量中（无条件写入）
ok(/etypeid\s*:\s*etypeid\s*,/.test(coreSrc),
  'F7 单据头无条件写入 etypeid（bill 字面量内 etypeid: etypeid）');
ok(!/if\s*\(\s*etypeid\s*\)\s*bill\.etypeid/.test(coreSrc),
  'F7b 不再出现「只在配了编号时才写表头」的历史写法');

// F8 表头与明细必须同源同值（同一个 etypeid 常量），不得各自取值
ok(/const etypeid\s*=\s*String\(/.test(coreSrc) && /rowExtra\s*=\s*\{\s*etypeid\s*:\s*etypeid\s*\}/.test(coreSrc),
  'F8 表头与明细的经手人同源同值（都取自同一个 etypeid 常量）');

// F9 经手人支持「本次开单指定」与「全局默认」两种人工来源（完整优先级见 G4）
ok(/ev\.etypeid/.test(coreSrc) && /cfg\.etypeid/.test(coreSrc),
  'F9 经手人支持「本次开单指定」与「全局默认」两条人工来源');

// F10（原「ERP 设置页不得标必填」）已并入 G15 —— 那里的口径更完整（经手人跟客户走）。

/* ---- G. 经手人「跟客户走」全链路（老板的业务红线：帮同事开单不能算在自己名下） ----
 *
 * 🚨 口径在 2026-10-13 被**老板的实测**推翻重来过一次，别再走回头路：
 *   老板在管家婆网页端手工开单：「不需要填写经手人，默认就会带出客户指定的经手人」。
 *   带出这件事发生在 ERP 的**前端 JS**（goodpage.js，我们没有那份源码）里 ——
 *   我们走接口，没有那个前端，所以必须**自己把客户档案上的经手人读回来、再提交上去**。
 *
 * 全链路（缺任何一环，代开同事的单就会算错人）：
 *   绑定 ERP 客户 → 从 ERP 档案读回经手人（pickHandler）
 *     → 落库（writeCustomerMap / customers.save / syncMapFromProfile）
 *     → 建单时冻结进订单快照（createOrder）
 *     → 开单时三级解析（resolveCustomerEtypeid：订单快照 → 客户档案 → 映射表）
 *     → 写进 ERP 报文（表头 bill.etypeid + 每行明细 rowExtra.etypeid）
 *   存量客户没有这一列 → handlerSync 回填作业补一遍
 */
function sliceFn(name) {
  const i = CLEAN.indexOf('function ' + name + '(');
  if (i < 0) return '';
  const rest = CLEAN.slice(i + 9);
  const m = rest.search(/\n(async )?function /);
  return m < 0 ? rest : rest.slice(0, m);
}
function readMini(rel) {
  try { return fs.readFileSync(path.join(ROOT, 'miniprogram', rel), 'utf8'); } catch (e) { return ''; }
}
function readCf(name) {
  try { return fs.readFileSync(path.join(ROOT, 'cloudfunctions', name, 'index.js'), 'utf8'); } catch (e) { return ''; }
}
const pickSrc = sliceFn('pickHandler');
const resolveSrc = sliceFn('resolveCustomerEtypeid');
const qaSrc = sliceFn('queryArchive');
const wcmSrc = sliceFn('writeCustomerMap');
const spfSrc = sliceFn('syncProfilesFromMap');
const hsTargetsSrc = sliceFn('handlerSyncTargets');
const hsStepSrc = sliceFn('jobStepHandlerSync');
const svcOrder = readMini('pages/order/services/order.js');
const pageDetailJs = readMini('pages/order/detail.js');
const pageDetailWxml = readMini('pages/order/detail.wxml');
const adminCustJs = readMini('pages/admin/customers.js');
const adminCustWxml = readMini('pages/admin/customers.wxml');
const getOrderSrc = readCf('getOrder');
const createOrderSrc = readCf('createOrder');
const customersSrc = readCf('customers');

// G1 从 ERP 档案行里取经手人：候选列名表必须存在且**按顺序取第一个非空**，值要 trim
ok(/const HANDLER_ID_KEYS\s*=\s*\[/.test(CLEAN) && /const HANDLER_NAME_KEYS\s*=\s*\[/.test(CLEAN)
  && pickSrc.indexOf('HANDLER_ID_KEYS[i]') >= 0 && pickSrc.indexOf('HANDLER_NAME_KEYS[j]') >= 0
  && pickSrc.indexOf('.trim()') >= 0,
  'G1 pickHandler 按候选列名顺序取第一个非空的经手人，并 trim（列名不写死）');

// G1z 🚨 ERP 的「没设经手人」返回 '0'（字符串）不是空串 —— 只判非空会把 '0' 当有效编号
//    记下来：卡片显示「经手人 0」、编辑表单里姓名为空（2026-10-14 用户实测踩到）。
//    pickHandler 源头必须把 '0' 视为「没读到」；resolveCustomerEtypeid 读侧同样要挡
//    （存量脏 '0' 在重跑同步清掉之前，绝不能带进开单报文）。
ok(/v\s*!==\s*''\s*&&\s*v\s*!==\s*'0'/.test(pickSrc),
  'G1z pickHandler 把 \'0\'（ERP 没设）视为「没读到」，绝不落库成假经手人');
ok(/realEtype/.test(CLEAN) && /s\s*!==\s*'0'/.test(sliceFn('resolveCustomerEtypeid')),
  'G1z2 resolveCustomerEtypeid 读侧挡 \'0\'：存量脏值在重跑同步前也不得进开单报文');

// G1b 候选名全落空时还要有一层「按命名习惯扫 *etype*id」的兜底 ——
// 我们拿不到这份档案的真实返回，只靠一张候选表赌不中就会整条链路静默失效。
ok(/if\s*\(\s*!id\s*\)\s*\{/.test(pickSrc) && /\/etype\/i\.test\(key\)/.test(pickSrc) && /\/id\$\/i\.test\(key\)/.test(pickSrc),
  'G1b 候选名都没中时按命名习惯兜底扫 *etype*id 列（只在候选全落空时跑，不覆盖精确命中）');

// G2 三级解析：订单快照 → 客户档案 → 映射表；返回的 from 必须能区分这三者
ok(/from:\s*'order'/.test(resolveSrc) && /from:\s*'customer'/.test(resolveSrc) && /from:\s*'map'/.test(resolveSrc),
  'G2 resolveCustomerEtypeid 三级取经手人（订单快照 order → 客户档案 customer → 映射表 map），并回传来源');
ok(resolveSrc.indexOf('forCustomer') >= 0 && resolveSrc.indexOf("db.collection('customers')") >= 0
  && resolveSrc.indexOf("db.collection('erpCustomers')") >= 0,
  'G2b 三级来源分别读 forCustomer 快照 / customers 档案 / erpCustomers 映射表');
// 🚨 代客单绝不能借用下单人（管理员）的 erpCustomers 映射 —— 那等于把业绩算到代开单的人头上
ok(/if\s*\(\s*!fc\s*&&\s*o\._openid\s*\)/.test(resolveSrc),
  'G2c 代客单（存在 forCustomer）绝不回落到「下单人的映射表」取经手人');

// G3 客户档案查询必须把经手人一起带出来（否则绑定那一刻读不到值）
ok(/pickHandler\(i\)/.test(qaSrc) && /btypeid:\s*i\.btypeid/.test(qaSrc),
  'G3 queryArchive 的客户分支把 pickHandler 的结果并入每个命中项');

// G4 取值优先级：本次手填 → 客户档案 → 全局默认 → 空串
ok(/ev\.etypeid/.test(coreSrc) && /resolveCustomerEtypeid\(o\)/.test(coreSrc) && /cfg\.etypeid/.test(coreSrc),
  'G4 取值优先级 = 本次手填 → 客户档案上的经手人 → 全局默认 → 空');

// G5 失败提示必须能说清「这个编号是怎么来的」（manual/order/customer/map/global/none）
ok(/etypeFrom/.test(coreSrc) && /'manual'/.test(coreSrc) && /'global'/.test(coreSrc) && /'none'/.test(coreSrc),
  'G5 报文指纹带上经手人来源（manual/order/customer/map/global/none），失败时一眼知道去哪儿改');

// G6 开单成功把「实际用的经手人编号 + 姓名」都落库，对账可查
ok(/erpEtypeid:\s*etypeid/.test(coreSrc) && /erpHandlerName/.test(coreSrc),
  'G6 开单成功落库 erpEtypeid（实际用的编号）+ erpHandlerName（姓名）');

// G7 绑定客户时经手人必须跟着一起写进映射表与档案
ok(/erpEtypeid:\s*hit\.erpEtypeid/.test(wcmSrc) && /erpEtypeName:\s*hit\.erpEtypeName/.test(wcmSrc),
  'G7 writeCustomerMap 绑定客户时一并写入 erpEtypeid/erpEtypeName');
ok(/erpEtypeid:\s*''/.test(spfSrc) && /erpEtypeName:\s*''/.test(spfSrc),
  'G7b 解绑时必须把经手人一起清空（否则「已解绑、业绩还算给旧经手人」比没有更糟）');

// G8 存量客户：本次改动之前绑好的客户库里只有 btypeid、没有经手人 → 必须有回填
ok(/function handlerSyncTargets\(/.test(CLEAN) && /function jobStepHandlerSync\(/.test(CLEAN),
  'G8 存在 handlerSync 回填作业（给本次改动之前就绑好的客户补读经手人）');
ok(/if\s*\(\s*c\.erpEtypeid\s*&&\s*String\(c\.erpEtypeid\)\.trim\(\)\s*!==\s*'0'\s*\)\s*return/.test(hsTargetsSrc),
  'G8b 回填只处理「已绑 ERP 但还没记经手人」的客户，已有值的不覆盖；🚨 \'0\'（ERP 没设被旧版误记）视为未记、允许重读自愈');
ok(/String\(h\.btypeid\s*\|\|\s*''\)\.trim\(\)\s*===\s*bt/.test(hsStepSrc),
  'G8c 回填只认 btypeid 完全一致的命中行（绝不按名字近似改映射，防把业绩写到别家）');
ok(/acc\.noHandler\+\+/.test(hsStepSrc) && /没读到经手人/.test(hsStepSrc),
  'G8d 「没读到经手人」单独计入 noHandler，不当失败报（否则管理员会去修一个不存在的问题）');
// 🚨 口径纠正（2026-10-13 实测 50/50 全落在这里）：「没读到」≠「客户没设」。
//    客户档案查询原来只向 ERP 要 6 个列（units [4,1,2,12,13,17]），经手人那一列
//    压根不在请求里，ERP 就不会返回它。所以绝不能再对用户断言「该客户没设经手人」。
ok(/没读到经手人/.test(hsStepSrc) && hsStepSrc.indexOf('该客户在 ERP 里没设经手人') < 0
  && hsStepSrc.indexOf('本来就没') < 0,
  'G8d2 不得把「没读到」表述成「客户本来就没设」（列没问到就断言客户没填 = 误导）');
ok(/handlerSync/.test(CLEAN) && /jobStepHandlerSync\(id, job, cfg\)/.test(CLEAN),
  'G8e handlerSync 已接入 jobStart / jobStep 路由');
// G8f 认不出经手人列时，把 ERP 返回的真实列名 + **整行值**打进日志（一次点击自证，不必猜字段名/不该拿生产账号试错）
//     （2026-10-14 升级：只报列名认不出「哪个是经手人」—— 职员编号是「02」这种短码、
//       姓名是「郑印」这种汉字，得看到值才能认出来。）
ok(/keysLogged/.test(hsStepSrc) && /archiveDumpLines/.test(hsStepSrc) && /整行值/.test(CLEAN),
  'G8f 认不出经手人列时，日志里打出 ERP 的真实列名 + 整行 key=value（自证，无需猜字段名）');

// G9 只读诊断：字段名拿不准时的唯一可靠手段（禁止拿生产账号试错）
ok(/case 'probeCust'/.test(CLEAN) && /rawKeys/.test(qaSrc) && /rawItems/.test(qaSrc),
  'G9 存在只读诊断 probeCust + queryArchive 回传 rawKeys/rawItems（无需猜字段名）');
ok(/case 'probeCust'[\s\S]{0,900}?wide:\s*true/.test(CLEAN),
  'G9b probeCust 必须用宽列查询（units 1..17），否则诊断一个本来就看不到的列 = 白跑）');

// G15 🚨 本轮根因：units 决定 ERP 到底回哪些列。客户档案原来只问 6 列，
//     经手人那一列不在请求里 → 50/50 全判「没读到」。这三条守住「补读」不被改回去。
//     （2026-10-14 增 opts.units 显式覆盖：诊断要能指定任意列集，含**空数组** =
//      不指定、让 ERP 按 modeName 默认列集给。）
ok(/const units\s*=\s*Array\.isArray\(o\.units\)/.test(qaSrc)
  && /\[4, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17\]/.test(qaSrc),
  'G15 queryArchive 支持 wide 宽列（units 1..17 全问，ERP 会忽略无效 unit）+ opts.units 显式列集覆盖');
ok(/async function queryCustomerRich/.test(CLEAN)
  && /Object\.assign\(\{\}, o, \{ wide: true \}\)/.test(CLEAN),
  'G15b 存在 queryCustomerRich：默认列没读到经手人时自动用宽列补读一次');
ok(/queryCustomerRich\(/.test(CLEAN),
  'G15c 绑定/匹配/回填三条路都走 queryCustomerRich（不Then会漏掉补读）');
// 精确版：报文模板 vsfData 里本来就有合法的 btypeholder 键，所以只查**候选表**这两个数组
const idKeysSrc = (CLEAN.match(/const HANDLER_ID_KEYS\s*=\s*\[[\s\S]*?\];/) || [''])[0];
const nameKeysSrc = (CLEAN.match(/const HANDLER_NAME_KEYS\s*=\s*\[[\s\S]*?\];/) || [''])[0];
ok(!!idKeysSrc && idKeysSrc.indexOf('btypeholder') < 0
  && !!nameKeysSrc && nameKeysSrc.indexOf('btypeholder') < 0,
  'G15d 经手人候选表（ID/NAME）里不得含 btypeholder（客户联系人 ≠ 经手人）');
/* ---- G15e 🚨 实证列名必须在候选表里（2026-10-14 probeCust 日志坐实） ----
 * 日志证据链：客户郑小印（ERP 编号 0000300288）档案 38 列中
 *   btypeid_definput=00002（经手人编号） + btypeid_definputname=郑印（姓名）；
 *   ERP 前端页面配置 "dataField":"btypeid_definputname","caption":"默认经手人" 佐证；
 *   职员表 02=郑印，编号/姓名自洽。此前候选表没有这两列 → pickHandler 恒读到空
 *   → 「同步经手人」永远同步不到（用户已在 ERP「基本信息→单位信息」亲眼看到默认经手人）。
 * 顺序即优先级：实证列名必须排在猜测列（etypeid 等）之前。 */
ok(!!idKeysSrc && idKeysSrc.indexOf("'btypeid_definput'") >= 0
  && idKeysSrc.indexOf("'btypeid_definput'") < idKeysSrc.indexOf("'etypeid'"),
  'G15e 候选表 ID 含实证列 btypeid_definput 且排在猜测列之前');
ok(!!nameKeysSrc && nameKeysSrc.indexOf("'btypeid_definputname'") >= 0
  && nameKeysSrc.indexOf("'btypeid_definputname'") < nameKeysSrc.indexOf("'efullname'"),
  'G15e2 候选表 NAME 含实证列 btypeid_definputname 且排在猜测列之前');
// 顶层 definput 与 btypeid_definput 同值但语义是「默认录入（人）」，不许当经手人加进来
ok(!!idKeysSrc && idKeysSrc.indexOf("'definput'") < 0,
  'G15e3 不得把裸列名 definput 加进候选表（默认录入人 ≠ 经手人，页面 dataField 不带此前缀）');
// G15e4（2026-10-19 实测补）：本账套客户档案只回裸 definput（btypeid_definput 压根不返回），
// 「看起来它就是了」——但该列语义是「默认录入（人）」，录单员未必是业绩归属人。
// 业绩算错人是本项目最不可接受的错误，所以这里把边界钉死：**连运行时兜底都不许读它**。
// 客户档案读不到经手人时的正确出口 = ERP 对接页的「默认经手人」（对每张单生效）。
const pickHandlerSrc = (CLEAN.match(/function pickHandler\s*\(row\)\s*\{[\s\S]*?\n\}/) || [''])[0];
ok(!!pickHandlerSrc && pickHandlerSrc.length > 200
  && pickHandlerSrc.indexOf('row.definput') < 0
  && pickHandlerSrc.indexOf("valid('definput')") < 0,
  'G15e4 pickHandler 绝不读裸 definput（默认录入人 ≠ 经手人，运行时兜底也不许）');

/* ---- G22 🚨 诊断「疑似经手人列」不许把客户自己的身份列报出来（2026-10-14 第二份日志） ----
 * 第二份 probeCust 日志（客户长沙引航，ERP 编号 0000300029）里抓到一行噪音：
 *   `疑似经手人列：btypeid=0000300029（长沙引航）`
 * —— btypeid 是**客户自己的编号**、bfullname 是**客户自己的名称**，同根配对把它们凑成
 * 「编号 + 人名」于是被误报成疑似经手人。日志指错方向，下一轮就会照着错方向改代码，
 * 所以**诊断噪音也是 bug**，必须有防回归断言。
 * 正解：guessHandlerColumns 扫 idLike 之前先按 ARCHIVE_IDENTITY_KEYS 排除客户身份/联系方式列
 * + 0/1 标志位（bstatus），只保留真正可能是「业绩归属人」的列。 */
const denySrc = (CLEAN.match(/const ARCHIVE_IDENTITY_KEYS\s*=\s*\[[\s\S]*?\];/) || [''])[0];
ok(!!denySrc && denySrc.length > 100,
  'G22a ARCHIVE_IDENTITY_KEYS 排除表存在（诊断不许把客户身份列当疑似经手人）');
['btypeid', 'bfullname', 'btypeid_bfullname', 'btypeid_bname', 'btypeid_busercode',
  'busercode', 'parid', 'btypeid_person', 'btypeid_personcode', 'definput', 'bstatus'].forEach(function (k, i) {
  ok(!!denySrc && denySrc.indexOf("'" + k + "'") >= 0,
    'G22a' + (i + 1) + ' 排除表含 ' + k + '（客户身份/联系人/标志位，绝非经手人）');
});
const guessSrc = (CLEAN.match(/function guessHandlerColumns\([\s\S]*?function archiveDumpLines\(/) || [''])[0];
ok(!!guessSrc && guessSrc.indexOf('ARCHIVE_IDENTITY_KEYS.indexOf(k) >= 0') >= 0,
  'G22b guessHandlerColumns 扫 idLike 之前真的做了排除（不然排除表是摆设）');
ok(!!guessSrc && guessSrc.indexOf("return;") >= 0,
  'G22b 排除命中后直接 return，不把这个键推进 idLike');
ok(!!guessSrc && guessSrc.indexOf("'etypeid'") < 0 && guessSrc.indexOf('HANDLER_ID_KEYS') < 0,
  'G22c guessHandlerColumns 仍纯启发式，不内联认证列（认证归pickHandler，职责不混）');

/* ---- G23 🚨 诊断版本标记必须随 erpApi 代码一起升版（2026-10-14 踩到的假绿） ----
 * 用户在 12:00 上传的 v1.3.21 前端跑出来的日志，首行写着【诊断版本 v1.3.21】，
 * 但 erpApi 里认证列早就补进了 v1.3.23 —— 于是日志里「pickHandler 读到空」看着像
 * 「ERP 真没设」，实际是**云函数版本不对**。版本标记只跟前端走、跟云函数脱节，
 * 就会持续误导排查方向。DIAG_BUILD 必须在每次动经手人链路时同步升。
 * ⚠️ 这里比**精确值**而不是 `v1.3.2\d` 通配 —— 通配会把打回 v1.3.21 这种「明显落后」
 * 也放过，等于没守（第一版守门就是这么写的，反向注入 R5 没变红才发现）。 */
const diagVer = (SRC.match(/const DIAG_BUILD\s*=\s*'([^']+)'/) || [])[1] || '';
ok(diagVer === 'v1.3.49',
  'G23 DIAG_BUILD 与当前迭代同步（诊断日志能自证云函数版本，不被前端版本冒充）；当前 ' + diagVer);
ok(SRC.indexOf("DIAG_MARK('客户档案列名诊断") >= 0
  && SRC.indexOf("DIAG_MARK('单据反查诊断") >= 0,
  'G23 两个诊断各自带版本标记首行');
/* 首行 + 末行**各一处**，缺一不可：
 * 只查「有没有 DIAG_MARK 调用」是假的 —— 反向注入 R6 拆掉 probeCust 首行后，
 * 末行标记还在，harness 那条 `/【诊断版本 v1\.3\.2\d】/` 照样匹配末行通过 ⇒ 掩盖了退化。
 * 用户可能只截日志中间段（首行被裁），也可能只截到开头（末行被裁），两头都得认得出。 */
ok(SRC.indexOf("DIAG_MARK(v.verdict === 'empty'") >= 0
  && SRC.indexOf("DIAG_MARK(reverseHit") >= 0
  && SRC.indexOf('把上面完整日志发给开发：反查验证未命中') >= 0,
  'G23 两个诊断末行也各带一处版本标记（用户裁掉开头仍认得出版本）');
// 首行标记必须出现在末行标记**之前**（诊断日志是顺序追加的，首行在前）。
// 不用带跨度的正则：首末行在文件里能隔一千多行，`[\s\S]{0,400}` 量不到（踩过一次）。
const custFirst = SRC.indexOf("DIAG_MARK('客户档案列名诊断");
const custLast = SRC.indexOf("DIAG_MARK(v.verdict === 'empty'");
const billFirst = SRC.indexOf("DIAG_MARK('单据反查诊断");
const billLast = SRC.indexOf("DIAG_MARK(reverseHit");
ok(custFirst > 0 && custLast > 0 && custFirst < custLast
  && billFirst > 0 && billLast > 0 && billFirst < billLast,
  'G23 首行与末行成对存在且顺序正确（只留一头 = 半套版本标记，等于没标）');

/* ---- G24 🚨 harness 的版本断言不许硬编码版本号（2026-10-14 假红根因） ----
 * 两个 harness 曾把 `【诊断版本 v1.3.21】` 写死在断言里，而云函数已升到 v1.3.24 ⇒
 * 每次升版都得改 harness，漏改就**假红**。假红比假绿更坑：人会以为代码坏了去乱改。
 * 正解：断言只验形态（v1.3.2x）+ 从源码动态读 DIAG_BUILD 校验一致性，永不失配。 */
const hcSrc = fs.readFileSync('Claw/probe_cust_harness.js', 'utf8');
const hbSrc = fs.readFileSync('Claw/probe_bill_harness.js', 'utf8');
// 只抓**裸**版本号（正则里没反斜杠转义的那种），例如 `【诊断版本 v1.3.21】`。
// ⚠️ 不能写 `/【诊断版本 v1\.3\.\d+】/` —— 它连合规的 `v1\.3\.2\d` 形态断言也一起命中，
//    而那正是我们要允许的写法（只验形态不写死版本）。反向注入就是这么发现的。
const HARDCODED_VER = /【诊断版本\s*v1\.3\.[0-9]{2}】/;
ok(!HARDCODED_VER.test(hcSrc) && !HARDCODED_VER.test(hbSrc),
  'G24 两个 harness 都不硬编码具体版本号（升版不会假红）');
// 动态读取的标志：源码里有 `match(/const DIAG_BUILD` 这样一段「从 erpApi 源码里抠版本号」的代码。
// 用纯文本包含判断（写多层转义正则只会自己坑自己，见 2026-10-14 两次返工）。
const DYNAMIC_READ = [
  "match(/const DIAG_BUILD",
  "indexOf('【诊断版本 ' + DIAG_V + '】')",
  "ck(DIAG_V >= 'v1.3.26',"     // 下限断言：源码+日志一起停旧版时，只有这条能拦住（v1.3.25 = 反查接实证方法名 + reverse 自证）
];
ok(DYNAMIC_READ.every(function (frag) { return hcSrc.indexOf(frag) >= 0; })
  && DYNAMIC_READ.every(function (frag) { return hbSrc.indexOf(frag) >= 0; }),
  'G24 两个 harness 都从源码动态读 DIAG_BUILD 并校验日志版本一致（升版永不失配）');

/* ---- G16 🚨 ERP 单号必须恒等于小程序订单号（2026-10-13 线上事故的根因） ----
 * 事故还原：订单已开单 → 管理员误点「仅清理标记」→ ERP 里的单还在 → 再点开单
 *   → 旧代码给单号加 `-R1` 后缀「避开撞号」→ 查重查的是新号、查不到
 *   → ERP 开出**第二张单**。结果：ERP 两张单、小程序只显示一张，两边单号还对不上。
 *
 * 正解：单号恒定 = billPrefix + orderNo，把防重完全交给 IsExistVchNumber：
 *   查到同号 → 恢复「已开单」标记、绝不开新单；查不到 → 用同一个号重开（两边仍一致）。
 * 任何「换号避开撞号」的写法都不许回来。 */
const billNoSrc = (function () {
  const i = CLEAN.indexOf('const billNumber =');
  return i >= 0 ? CLEAN.slice(i, i + 400) : '';
})();
ok(/const billNumber\s*=\s*\(cfg\.billPrefix\s*\|\|\s*''\)\s*\+\s*\(o\.orderNo\s*\|\|\s*''\);/.test(CLEAN),
  'G16 ERP 单号 = billPrefix + orderNo（恒定，任何路径下都成立）');
ok(CLEAN.indexOf("'-R'") < 0 && CLEAN.indexOf('erpReopenSeq') < 0,
  'G16b 不得再用 -R/-R1 后缀换号，也不得再写 erpReopenSeq（换号正是重复开单的根因）');
ok(/if \(o\.erpBillNo \|\| o\.erpStatus === 'synced'\)/.test(CLEAN),
  'G16c 开单幂等守卫：erpBillNo 或 erpStatus===\'synced\' 任一命中就不再开单');
// 撞号必须「恢复」而不是「另起新号」：恢复分支要写 erpRestoredAt 并明说没有开新单
ok(/erpRestoredAt:\s*db\.serverDate\(\)/.test(CLEAN) && CLEAN.indexOf('没有开新单') >= 0,
  'G16d 撞同号时恢复「已开单」标记并落 erpRestoredAt，文案明说「没有开新单」');
ok(/dupBill:\s*true/.test(CLEAN) && /IsExistVchNumber/.test(CLEAN),
  'G16e 撞同号走 IsExistVchNumber 复核 + dupBill 分支（已有防重基础设施不许被拆）');
// 前端必须把「恢复」与「开新单」区分开，否则没人敢再用这个功能
ok(/r\.restored/.test(pageDetailJs) && /未开新单|没有开新单/.test(pageDetailJs),
  'G16f 订单详情把「恢复到原单据」与「开新单」区分开提示');
ok(/erpRestoredAt/.test(getOrderSrc),
  'G16g getOrder 回传 erpRestoredAt（前端据此判断这次是不是恢复）');

// G10 建单时把客户档案上的经手人**冻结**进订单快照
ok(/erpEtypeid\s*=\s*cust\.erpEtypeid/.test(createOrderSrc) && /erpEtypeid:\s*erpEtypeid/.test(createOrderSrc),
  'G10 createOrder 把客户档案上的经手人冻结进 forCustomer 快照（改绑定不影响老单）');
ok(/erpEtypeid\s*=\s*erpEtypeid\s*\|\|\s*em\.erpEtypeid/.test(createOrderSrc),
  'G10b 档案缺经手人时回落到 erpCustomers 映射（与 btypeid 双源兜底同口径）');

// G11 客户档案保存时，ERP 字段一动就必须连经手人一起写（绑/换绑/解绑是一次动作）
ok(/patch\.erpEtypeid\s*=/.test(customersSrc) && /patch\.erpEtypeName\s*=/.test(customersSrc)
  && /erpTouched/.test(customersSrc),
  'G11 customers.save 在 ERP 字段变更时一并写 erpEtypeid/erpEtypeName');
ok(/erpEtypeid:\s*c\.erpEtypeid/.test(customersSrc),
  'G11b customers 的 syncMapFromProfile 把档案上的经手人同步进 erpCustomers（注册用户自购单要用）');

// G12 订单详情要能区分「应该算谁」（customerEtypeid）与「上次实际用了谁」（erpEtypeid）
ok(/customerEtypeid/.test(getOrderSrc) && /erpEtypeid/.test(getOrderSrc),
  'G12 getOrder 同时返回 customerEtypeid（应该算谁）与 erpEtypeid（上次用了谁）');

// G13 前端：详情页自动带出客户经手人 + 一键恢复 + 说清业绩归属
ok(/etypeFromCustomer/.test(pageDetailJs) && /customerEtypeid/.test(pageDetailJs),
  'G13 订单详情自动带出客户档案上的经手人（不要求人手填）');
ok(/useCustomerEtype/.test(pageDetailJs) && /useCustomerEtype/.test(pageDetailWxml),
  'G13b 手改后有一键恢复「客户档案上的经手人」的入口');
ok(/业绩/.test(pageDetailWxml) && /客户/.test(pageDetailWxml),
  'G13c 详情页讲清「经手人跟客户走 / 业绩归谁」（否则没人看得懂这一栏）');

// G14 前端：绑定 ERP 客户时必须把经手人一起提交（这条链路唯一的入口）
ok(/form\.erpEtypeid|erpEtypeid:/.test(adminCustJs) && /etypeid/.test(adminCustJs),
  'G14 客户管理页绑定 ERP 客户时把 h.etypeid/h.etypeName 带进表单并提交');
ok(/syncHandlers/.test(adminCustJs) && /syncHandlers/.test(adminCustWxml),
  'G14b 客户管理页有「同步经手人（业绩归属）」入口（存量客户一键补齐）');

// G16 前端 service 把详情页填/带出的经手人透传给 erpApi
ok(/etypeid/.test(svcOrder), 'G16 order service 把经手人透传给 erpApi（payload.etypeid）');

// G15 全局默认经手人只能当兜底，不能被写成「必填」
ok(!!wxmlErp && wxmlErp.indexOf('经手人编号（必填）') < 0,
  'G15 ERP 设置页不把经手人标成「必填」（与「留空合法」的事实相反）');
ok(!!wxmlErp && !/业绩不归属|不指定/.test(wxmlErp),
  'G15b ERP 设置页业绩说明文字已删（v1.5.105：经手人/前缀入口全下线，说明随之删除）');
ok(!!wxmlErp && wxmlErp.indexOf('不用填') < 0, 'G15c ERP 设置页不含「不用填」这类误导措辞');

/* ---- G17 🚨 读不到客户经手人时「一律走默认编号」（2026-10-13 老板拍的口径） ----
 * 背景：宽列补读也救不回来（50/50 全读不到），客户档案那条路暂时是死的。
 * 老板的选择：不填 → 走「默认经手人编号」。这条链代码里早就支持
 * （手填 → 客户档案 → 默认编号 → 空），**但界面必须说实话**：
 *   · 详情页要显示「留空将使用默认经手人 X」—— 否则老板看着一个空输入框，
 *     不知道不手填业绩会归谁，那是静默算错人；
 *   · 设置页要写明「所有单统一用这个编号，包括代客单」—— 别让人以为只影响自己的单。 */
ok(/collection\('config'\)\.doc\('erpApi'\)/.test(getOrderSrc) && /defaultEtypeid:\s*defaultEtypeid/.test(getOrderSrc),
  'G17a getOrder 把默认经手人**放进返回对象**（只读不返回 = 前端永远显示不出来）');
ok(/defaultEtypeid/.test(pageDetailJs) && /留空将使用默认经手人/.test(pageDetailWxml),
  'G17b 订单详情明写「留空将使用默认经手人 X」（空输入框旁边必须说清业绩会归谁）');
ok(!!wxmlErp && !/所有单统一用这个编号/.test(wxmlErp),
  'G17c ERP 设置页说明已删（v1.5.105），该口径由订单详情 G17b 承载');

// ── v1.8.55：订单备注落点 —— 摘要(summary)/附加说明(comment)/单据备注(custom15) + 开单后回读 ──
ok(/summary: orderRemark \|\| orderTag/.test(SRC) && /comment: orderTag \+ \(orderRemark \? '｜' \+ orderRemark : ''\)/.test(SRC) && /custom15: orderRemark/.test(SRC),
  'v1.8.55：开单报文带订单备注：summary=备注(无则单号)、comment=来源｜备注、custom15=备注');
ok(/async function readBillRemarkFields\(billNo, cookie, cfg\)/.test(SRC) && /remarkCheck = await readBillRemarkFields\(billNo, s\.cookie, cfg\)/.test(SRC) && /erpRemarkCheck: remarkCheck/.test(SRC),
  'v1.8.55：开单成功后回读 ERP 单据核对备注落点，写入订单 erpRemarkCheck（只读、失败不影响开单）');

/* ---- G18 🚨 按单号反查 vchcode：多形态 + 只读诊断（2026-10-14 线上卡死实例） ----
 * 背景：BJ202610130001 误清标记后重开 → 撞同号 → 自动恢复「已开单」（这段按预期工作）
 *   → 再点「撤销开单」却报「没有 vchcode、按单号也反查不到」→ 删不掉。
 *   用户在管家婆里确认单据还在、单号一致 ⇒ **查询形态不对，不是单据不在**。
 * 两条腿：
 *   ① 反查本身多试几个查询形态 —— 命中仍靠「行内单号全等 + vchcode 纯数字」双重校验，
 *      多认字段名不降低安全性；
 *   ② 加一个**全程只读**的诊断任务：让 ERP 自己交出方法清单 + 原样摊开按单号查询的响应。
 *      一次点击就能定位，而不是继续盲猜 modeName（我们手里没有列表页抓包）。 */
const probeBillSrc = (function () {
  const a = CLEAN.indexOf('async function jobStepProbeBill(');
  const b = CLEAN.indexOf('async function actionCancelOrder(');
  return (a >= 0 && b > a) ? CLEAN.slice(a, b) : '';
})();
ok(!!probeBillSrc, 'G18a 存在诊断任务 jobStepProbeBill');
ok(/ev\.type === 'probeBill'/.test(CLEAN) && /job\.type === 'probeBill'/.test(CLEAN),
  'G18b 诊断任务已接入 jobStart / jobStep 路由（接不进去 = 按钮点了没反应）');
ok(!!probeBillSrc && !/SaveBillData|DeleteVchBill|DeleteBill|DelBill|DeleteBillData|PassVch|CheckVchDataNew/.test(probeBillSrc),
  'G18c 诊断任务**一次写操作都不发**（只 GET 方法清单 + 查一次网格；混进任何写接口 = 生产事故）');
ok(/fetchServiceMethods/.test(probeBillSrc) && /GetPagerData/.test(probeBillSrc),
  'G18d 诊断确实去要方法清单并原样查询单据网格（否则诊断不出东西）');
ok(/DEL_WORD\.test\(n\)/.test(probeBillSrc),
  'G18e 诊断汇总的「疑似方法」过滤掉删除语义（把删除方法列给人看会诱导误点，危险）');
/* G18f/G18h 已随 2026-10-14 反查实证化重写：
 * 旧形态（网格猜 modeName）对确实存在的单返回 0 行，已从反查主链路移除（诊断里保留作对照）。
 * 新形态 = GetNextOrLastVchCode（调出指定单据）→ LoadBill 单号全等核对，
 * 且诊断 reverse 阶段必须跑**同一个封装函数** queryVchcodeByBillNo（诊断自证，不复述）。 */
ok((CLEAN.match(/queryVchcodeByBillNo\(/g) || []).length >= 2
  && /queryVchcodeByBillNo\(/.test(probeBillSrc),
  'G18f 反查与诊断共用同一个封装函数 queryVchcodeByBillNo（诊断必须复现撤销真实发出的调用）');
ok(/lastornext:\s*2/.test(CLEAN) && /vchcode:\s*99999999/.test(CLEAN)
  && /hHGrasp\/areas\/scheme\/bill\/billWeb\/GetNextOrLastVchCode/.test(CLEAN),
  'G18f 反查主形态 = GetNextOrLastVchCode（vchcode:99999999 + lastornext:2 实证报文）');
ok(/backNo === num/.test(CLEAN) && /hHGrasp\/areas\/scheme\/bill\/billWeb\/LoadBill/.test(CLEAN),
  'G18h 反查命中必须过 LoadBill 单号全等核对（backNo === num，核对不过绝不返回 vchcode）');
ok(/BILL_DIAG_SERVICES/.test(CLEAN) && /billWeb/.test(CLEAN) && /passVchBill/.test(CLEAN),
  'G18i 诊断只查确认存在的服务（billWeb / passVchBill），不碰猜名字的服务');
ok(/async probeBillQuery\(\)/.test(pageDetailJs) && /bindtap="probeBillQuery"/.test(pageDetailWxml)
  && /probingBill/.test(pageDetailJs),
  'G18j 订单详情有「诊断单据查询」入口（缺了它，用户只能手工删单、问题永远查不清）');
const svcErp = (function () {
  try { return fs.readFileSync(path.join(ROOT, 'miniprogram/services/erp.js'), 'utf8'); } catch (e) { return ''; }
})();
ok(/erpJobPoll\(pollId \|\| ''\)/.test(svcErp) && /'cancel_' \+ opts\.payload\.orderId/.test(svcErp),
  'G18k 启动被 3 秒掐断时按正确 jobId 查「任务已建好」（以前一律查空，冷启动必失败）');

/* ---- G19 🚨 诊断必须自己长出信息量（2026-10-14 第二版诊断的教训）----
 * 第一版诊断跑完只留下两句话：「服务标识 0 个（一个都没抽到）」+「按单号查单据返回 0 行」——
 * 都没有任何可行动信息：不知道服务清单端点到底返回了什么，也分不清网格查询是
 * 「modeName 错」还是「过滤姿势错」。第二版把六件事钉进诊断 + 兜底：
 *   ① 抽标识必须走「JSON + 原文正则」两条路（只走 JSON 路，端点返回 JS/HTML 时就是 0 个）；
 *   ② 日志必须带响应体实况（类型/长度/开头）；
 *   ③ 必须原样摊开 IsExistVchNumber 的完整响应（已证实可通、按单号查存在性，
 *      响应里可能直接带着内部单据ID —— 有它反查就不用绕网格）；
 *   ④ 必须不带过滤列一次网格（区分 modeName 错 vs 过滤姿势错）；
 *   ⑤ 必须去前端 JS 包里抽真实「服务/方法」引用（包里出现过的方法名真实存在）；
 *   ⑥ 存在性查询兜底取 vchcode 的门禁必须逐条过硬（删错单 = 生产事故）。 */
const emnStart = CLEAN.indexOf('function extractMethodNames(');
const emnEnd = CLEAN.indexOf('function extractFunctionNames(');
const emnSrc = (emnStart >= 0 && emnEnd > emnStart) ? CLEAN.slice(emnStart, emnEnd) : '';
ok(/function extractIdentifiers\(/.test(CLEAN) && /extractIdentifiers\(body\)/.test(emnSrc),
  'G19a 抽标识走公共 extractIdentifiers（JSON + 原文正则两条路；只走 JSON 路 = 端点返回 JS/HTML 时抽到 0 个）');
ok(/function extractFunctionNames\(/.test(CLEAN) && /extractFunctionNames\(/.test(probeBillSrc),
  'G19b 诊断抽「函数定义名」（服务清单端点返回 JS 源码时，全文正则只会捞来几千个噪音标识）');
ok(/contentType/.test(probeBillSrc) && /字节/.test(probeBillSrc) && /snip\(r\.body/.test(probeBillSrc),
  'G19c 诊断日志带服务响应体实况（类型/长度/开头摘录）—— 第一版两个服务 0 标识却没记响应体长什么样，白跑一轮');
ok(/IsExistVchNumber/.test(probeBillSrc) && /findVchcodeFields\(/.test(probeBillSrc),
  'G19d 诊断原样摊开 IsExistVchNumber 响应并扫 vch 字段（已证实可通的按单号查询，响应可能直接带内部单据ID）');
const bgStart = CLEAN.indexOf('function billGridBody(');
// 旧终点 matchBillRow 已删（网格行匹配随旧反查路线退役），改切到 pickVchcodeFromExist
const bgEnd = CLEAN.indexOf('function pickVchcodeFromExist(');
const bgSrc = (bgStart >= 0 && bgEnd > bgStart) ? CLEAN.slice(bgStart, bgEnd) : '';
ok(/noFilter/.test(probeBillSrc) && /noFilter/.test(bgSrc) && /QueryNone/.test(bgSrc),
  'G19e 诊断不带过滤列一次网格（billGridBody 真有 QueryNone 分支 —— 第一版只试了带过滤那一种，0 行时分不清是 modeName 错还是过滤姿势错）');
ok(/extractServiceMethods/.test(CLEAN) && /bundleSrcs: srcs/.test(probeBillSrc) && /fetchWithBudget/.test(probeBillSrc),
  'G19f 诊断把 JS 包清单带进 bundle 阶段抽真实「服务/方法」引用（包里出现过的方法名真实存在，比猜 modeName 靠谱）');
const pkStart = CLEAN.indexOf('function pickVchcodeFromExist(');
const pkEnd = CLEAN.indexOf('async function queryVchcodeByBillNo(');
const pkSrc = (pkStart >= 0 && pkEnd > pkStart) ? CLEAN.slice(pkStart, pkEnd) : '';
ok(/resp\.Result !== true/.test(pkSrc) && /vchcode\|vchid\|billid\|billcode/i.test(pkSrc) && /val !== '0'/.test(pkSrc),
  'G19g 存在性兜底门禁逐条过硬（Result===true + 键名像 ID + 纯数字非 0；放过 vchtype=8 就是删错生产单据）');
ok((CLEAN.match(/pickVchcodeFromExist\(/g) || []).length >= 5,
  'G19h 存在性兜底已接进撤销/恢复链路（定义 + jobStepCancel + actionCancelOrder + 两处 dup 恢复，共 5 处）');
const probeFn = (function () {
  const a = pageDetailJs.indexOf('async probeBillQuery()');
  const b = pageDetailJs.indexOf('setOpMsg(level', a);
  return (a >= 0 && b > a) ? pageDetailJs.slice(a, b) : '';
})();
const msteps = (probeFn.match(/maxSteps:\s*(\d+)/) || [])[1];
ok(!!msteps && Number(msteps) >= 12,
  'G19i 诊断入口 maxSteps 足够走完 10 步阶段链（login→methods×2→exist→pages→bundle×3→pager→pager2；当前 ' + (msteps || '未设') + '）');

/* ---- G20 🚨 客户档案列名诊断（2026-10-14：经手人两轮读不到后的定位动作）----
 * 背景：默认 6 列（units [4,1,2,12,13,17]）与 v1.3.15 宽列（units 1..17）都**不含**
 *   经手人列 —— 50 个已绑客户实测全判「没设经手人」；而用户在管家婆网页里亲眼看到
 *   「基本信息 → 单位信息」列表**有「默认经手人」列**（值就是职员：编号 01~11、
 *   0000000000 + 姓名 兰越/郑印/曹骞…）。⇒ 不是 ERP 没有，是问列的姿势不对。
 * 诊断（全程只读）把三路证据一次拿回来：
 *   ① units 1..40 宽列查询 → 整行 key=value 摊开；
 *   ② units 传**空数组** → 不指定列集，让 ERP 按 modeName 自己的默认列集返回；
 *   ③ 抓 TcBasePage / 根目录前端 JS → grep「经手人 / vchbtype」配置。
 * 人复制日志回来，按真实列名补进 pickHandler 候选表即可 —— 不再瞎猜、不拿生产账号试错。 */
const probeCustSrc = (function () {
  const a = CLEAN.indexOf('async function jobStepProbeCust(');
  const b = CLEAN.indexOf('async function actionCancelOrder(');
  return (a >= 0 && b > a) ? CLEAN.slice(a, b) : '';
})();
ok(!!probeCustSrc, 'G20a 存在诊断任务 jobStepProbeCust');
ok(/ev\.type === 'probeCust'/.test(CLEAN) && /job\.type === 'probeCust'/.test(CLEAN),
  'G20b 诊断任务已接入 jobStart / jobStep 路由（接不进去 = 按钮点了没反应）');
ok(!!probeCustSrc && !/SaveBillData|DeleteVchBill|DeleteBill|DelBill|DeleteBillData|PassVch|CheckVchDataNew/.test(probeCustSrc),
  'G20c 客户诊断**一次写操作都不发**（只查档案 + GET 页面/JS 包；混进写接口 = 生产事故）');
ok(/units: CUST_PROBE_UNITS/.test(probeCustSrc) && /units: \[\]/.test(probeCustSrc),
  'G20d 诊断同时试「宽列 1..40」与「空 units（ERP 默认列集）」两种问列姿势（单一姿势 = 继续瞎猜）');
ok(/CUST_PROBE_UNITS/.test(CLEAN) && /, 40\]/.test(CLEAN),
  'G20e 宽列集覆盖到 17 以外（1..17 实测不含经手人列；问不到 18+ 等于没扩）');
const adlStart = CLEAN.indexOf('function archiveDumpLines(');
const adlEnd = CLEAN.indexOf('function grepContext(');
const adlSrc = (adlStart >= 0 && adlEnd > adlStart) ? CLEAN.slice(adlStart, adlEnd) : '';
ok(/archiveDumpLines/.test(probeCustSrc) && /整行值/.test(adlSrc) && /pickHandler 读到/.test(adlSrc),
  'G20f 诊断摊开的是「列名 + 整行 key=value」（只报列名认不出经手人：职员编号是 02 这种短码、姓名是汉字，得看到值）');
const pcStart = CLEAN.indexOf('async function jobStepProbeCust(');
const bStart = pcStart >= 0 ? CLEAN.indexOf("if (phase === 'bundle') {", pcStart) : -1;
const bEnd = pcStart >= 0 ? CLEAN.indexOf("if (phase === 'summary') {", pcStart) : -1;
const custBundleSrc = (bStart >= 0 && bEnd > bStart) ? CLEAN.slice(bStart, bEnd) : '';
ok(!!custBundleSrc && /fetchWithBudget/.test(custBundleSrc) && /grepContext/.test(custBundleSrc)
  && /vchbtype/.test(custBundleSrc),
  'G20g 诊断的 bundle 阶段读前端 JS 包并 grep 经手人/vchbtype 配置（网格配置在 .js 里，只 grep 页面 HTML 找不到；藏着这一列真正的 dataField 与 units 编号）');
ok(/async probeCustQuery\(\)/.test(adminCustJs) && /bindtap="probeCustQuery"/.test(adminCustWxml),
  'G20h 客户管理页有「诊断客户档案列名（只读）」入口（接不进去 = 用户只能继续干等）');

/* ---- G21 🚨 诊断必须自带版本标记 + 按 3 秒上限拆步（2026-10-14 第三版教训）----
 * 背景：用户 10:12 跑的仍是旧版诊断（新版 10:32 才上传），回传日志格式与新版完全不同，
 *   排查先白花一轮对上传时间线 ⇒ 日志首行/末行都带版本标记，一眼可证跑的是哪版。
 *   同时 pager 一步顺序发 5+ 个请求（guid + 单据页 + 三次网格查询），3 秒硬上限下
 *   随时整步被杀 —— 被杀时 stepJob 还没轮到写，连失败日志都不留 ⇒ 拆成 pager / pager2
 *   两步；诊断内所有请求超时压到 2~2.2 秒（挂住也只损失一条，留得下失败日志）。
 * 🚨 切片警告：probeBillSrc 的终点是 actionCancelOrder，**把 probeCust 也包在里面**
 *   （probeCust 定义在两者之间）。凡「只许 probeBill 有」的断言必须用 billOnlySrc，
 *   否则 probeCust 的同名代码会掩护 probeBill 的退化（2026-10-14 反向注入实测：
 *   G21b/G21h 第一版就吃了这个亏 —— 改坏 probeBill 仍然全绿）。 */
const billOnlySrc = (function () {
  const a = CLEAN.indexOf('async function jobStepProbeBill(');
  const b = CLEAN.indexOf('async function jobStepProbeCust(');
  return (a >= 0 && b > a) ? CLEAN.slice(a, b) : '';
})();
ok(!!billOnlySrc, 'G21a0 billOnlySrc 切片成功（切空 = 后面所有 probeBill 专属断言全部失效）');
ok(/const DIAG_BUILD = '/.test(CLEAN) && /DIAG_MARK\(/.test(CLEAN),
  'G21a 诊断带版本标记常量（DIAG_BUILD + DIAG_MARK；用户回传日志一眼可证跑的是哪版云函数）');
ok(/DIAG_MARK\('单据反查诊断/.test(billOnlySrc)
  && /DIAG_MARK\(reverseHit/.test(billOnlySrc)
  && /反查验证未命中/.test(billOnlySrc),
  'G21b probeBill 日志首行与末行都带版本标记（只带一头，用户裁掉开头就认不出了；末行按反查是否命中分支，不吃 probeCust 的掩护）');
ok(/DIAG_MARK\('客户档案列名诊断/.test(probeCustSrc)
  && /DIAG_MARK\(v\.verdict === 'empty'/.test(probeCustSrc)
  && /诊断结束：ERP 里这家没设默认经手人/.test(probeCustSrc),
  'G21c probeCust 日志首行与末行都带版本标记，且末行按诊断结论分支（不再是一句固定的「把列名发给开发」）');
/* ---- G25 🚨 诊断必须给「结论 + 下一步」，不能永远让人把日志发回来（2026-10-14 长沙引航日志）----
 * 认证列已被两份独立日志坐实，可末行还写着「找到后把列名=值发给开发，补进候选表」——
 * 用户白转一圈，第三次回传的还是同样的话。诊断的价值在于**回答问题**，不是复述问题。 */
ok(/function handlerVerdictFromRow\(/.test(CLEAN) && /HANDLER_VERDICT_ADVICE/.test(CLEAN),
  'G25a 诊断有结论判定助手（从原始行对象反查认证列，三档 has/empty/nocoll）');
/* 🚨 判定必须发生在「还拿得到行对象」的地方，不能挪到 summary 回头解析日志文本。
 * 日志每步只保留最后 30 行，等 summary 时「整行值」早被裁掉 ⇒ 长沙引航这种
 * 「认证列在但值空」会被一律误判成 nocoll，让用户以为程序坏了。这坑踩过一次。
 * ⚠️ 切片终点别用 'return await fail(' —— 那个串在文件更早处就有（别的函数里），
 *    会把 summary 切成负区间。终点一律用紧邻的下一个阶段标记或函数名。 */
const unitsASrc = (function () {
  const a = CLEAN.indexOf("if (phase === 'unitsA')");
  const b = CLEAN.indexOf("if (phase === 'unitsB')", a);
  return (a > 0 && b > a) ? CLEAN.slice(a, b) : '';
})();
const unitsBSrc = (function () {
  const a = CLEAN.indexOf("if (phase === 'unitsB')");
  const b = CLEAN.indexOf("if (phase === 'pages')", a);
  return (a > 0 && b > a) ? CLEAN.slice(a, b) : '';
})();
const summarySrc = (function () {
  const a = CLEAN.indexOf("if (phase === 'summary')");
  const b = CLEAN.indexOf('async function actionCancelOrder(', a);
  return (a > 0 && b > a) ? CLEAN.slice(a, b) : '';
})();
ok(!!unitsASrc && !!unitsBSrc && !!summarySrc,
  'G25f unitsA / unitsB / summary 三段切片都切到（切空 = 下面两条断言全部失效）');
ok(unitsASrc.indexOf('handlerVerdictFromRow(hits') >= 0
  && unitsBSrc.indexOf('handlerVerdictFromRow(hits') >= 0,
  'G25f 两次查询各自在拿到 hits 的当刻判定并写进 payload（不能等 summary 回头翻日志）');
ok(summarySrc.indexOf('handlerVerdictFromLog') < 0
  && summarySrc.indexOf('p.verdict') >= 0,
  '🚨 G25f summary 只读 payload 里的判定，不解析日志文本（每步只留 30 行，整行值早被裁掉）');
ok(unitsBSrc.indexOf('verdict: verdict || p.verdict || null') >= 0,
  'G25f 判定逐阶段往后传，且本阶段查不到行时保留上一阶段的结论（别被抹成 nocoll）');
ok(/nocoll:/.test(CLEAN) && /empty:/.test(CLEAN) && /has:/.test(CLEAN),
  'G25b 三档结论齐备：has（已读到）/ empty（ERP 里真没设）/ nocoll（列没返回，才需继续查）');
// 三档必须是**真的三个分支**都从判定函数里返回过；只写「拿不到行也报已读到」＝假成功，
// 而文案上三档齐全照样能骗过 G25b（ADVICE 里三个 key 都在）。
const hvSrc = (function () {
  const a = CLEAN.indexOf('function handlerVerdictFromRow(');
  const b = CLEAN.indexOf('const HANDLER_VERDICT_ADVICE');
  return (a > 0 && b > a) ? CLEAN.slice(a, b) : '';
})();
ok(!!hvSrc && (hvSrc.match(/verdict: 'nocoll'/g) || []).length >= 2
  && hvSrc.indexOf("verdict: (id || name) ? 'has' : 'empty'") >= 0,
  '🚨 G25b 判定函数真的分三支返回（拿不到行 / 列没返回 / 有值 or 空值），不是三档文案摆设');
ok(/empty[\s\S]{0,400}基本信息 → 单位信息/.test(CLEAN),
  'G25c 读到空时明确告诉用户去哪设（管家婆 基本信息→单位信息→默认经手人），而不是含糊说「没读到」');
ok(CLEAN.indexOf('怎么读这份日志') < 0,
  'G25d 旧的「找出值是职员编号或职员姓名的那一列」引导已移除（列名已坐实，不必再让人做这步）');
// empty 必须与 has 明确区分：把 empty 误写成 has（或反过来）会让用户白折腾。
// 文案单一来源在 HANDLER_VERDICT_ADVICE.empty，summary 那行由它派生（不重复写一遍，
// 两份文案不一致时用户会看到互相矛盾的说法 —— 这个坑踩过）。
ok(/empty:[\s\S]{0,200}属于正确读取，不是程序故障/.test(CLEAN),
  'G25e empty 档明说是「正确读取，不是程序故障」——不能让用户以为程序坏了');
ok(/HANDLER_VERDICT_ADVICE\.empty\.split/.test(CLEAN),
  'G25e 结论行直接取 ADVICE 的文案，不另写一份（避免两处说法打架）');
ok(/if \(phase === 'pager2'\)/.test(probeBillSrc) && /phase: 'pager2'/.test(probeBillSrc),
  'G21d pager 已拆成 pager / pager2 两步（一步 5+ 请求在 3 秒上限下会整步被杀，连失败日志都不留）');
ok(!/timeout: (4000|6000)/.test(probeBillSrc) && !/timeout: (4000|6000)/.test(probeCustSrc),
  'G21e 诊断内的页面/单据页请求超时 ≤2 秒（挂住的请求会让整步被杀；掐断也要留下失败日志）');
const fsmSrc = (function () {
  const a = CLEAN.indexOf('async function fetchServiceMethods(');
  // 终点用函数名而不是注释：注释会被剥离器从 CLEAN 里删掉，拿注释当锚点必然切空
  const b = CLEAN.indexOf('function fetchWithBudget(');
  return (a >= 0 && b > a) ? CLEAN.slice(a, b) : '';
})();
ok(/timeout: 2[0-5]00/.test(fsmSrc),
  'G21f 服务清单请求超时压到 2.2 秒内（这一步整个调用只有 3 秒预算，挂住 = 整步被杀、日志都没有）');
ok(/timeout: timeout \|\| 12000/.test(CLEAN) && (probeBillSrc.match(/cookie, 2200/g) || []).length >= 2,
  'G21g apiPost 支持调用方传超时，且诊断查询都传 2.2 秒（生产链路不传 = 12 秒原行为，不受影响）');
ok(/try \{ await newPageGuid\(s\.cookie\); \} catch/.test(billOnlySrc)
  && /try \{ await newPageGuid\(s\.cookie\); \} catch/.test(probeCustSrc),
  'G21h 登录阶段的 guid 预热包了 try/catch（预热失败不该炸掉整个诊断 —— 原来是裸 await，TcBasePage 抽风就只剩一句「连接 ERP 失败」）');

console.log('\n' + (fail ? '❌ ' : '✅ ') + 'check-erp-payload: ' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
