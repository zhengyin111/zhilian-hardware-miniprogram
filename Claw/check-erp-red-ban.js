/**
 * 守门：ERP 红冲禁令（最高级铁律，2026-10-14 用户明令「严禁红冲任何数据」）
 *
 * 锁定 4 条不变量：
 *   R1 全文件（剥注释后）零 CreateRed 引用 —— 任何分支不得接入红冲方法；
 *   R2 全文件（剥注释后）零 redReason / CreateRed 相关调用形态（query 传参红冲）；
 *   R3 撤销开单删单链路必须使用实证接口 DeleteDlyOrderForm（真删未审核单的唯一出口）；
 *   R4 删单必须有门禁（GetAuditState/CanChangeOrder/CanModiOrderBill）+ 单号核对
 *      （GetNextOrLastVchCode + LoadBill），防止删错单。
 *
 * ⚠️ 断言前先剥注释（本项目铁律）：注释里提到 CreateRed 是允许的（禁令说明本身就要写它），
 *    所以必须剥掉注释后再数，否则守门永远假红。
 * ⚠️ 剥注释器必须正确处理：字符串、模板串、**正则字面量**（erp 源码里有 /["']/ 这类
 *    带引号的正则，第一版没识别正则导致字符串状态错乱、全文剥烂 → 假红）。
 *    正则识别用标准启发式：code 态遇到 `/`，且前一个非空白字符是运算符/开头/括号等。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const erpPath = path.join(ROOT, 'cloudfunctions/erpApi/index.js');
const src = fs.readFileSync(erpPath, 'utf8');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✔ ' + msg); }
  else { fail++; console.log('  ❌ ' + msg); }
}

// keepStrings=true：字符串/模板内容保留（供 R3/R4 查接口路径——路径写在字符串里）；
// keepStrings=false：字符串内容一并剥掉（供 R1/R2 查 CreateRed——防止任何字符串夹带蒙混）。
function stripComments(s, keepStrings) {
  let out = '';
  let i = 0;
  const n = s.length;
  let mode = 'code'; // code | line | block | str | tpl | regex
  let quoteChar = '';  // str 态的开启引号字符：只有它自己能关闭
  let prevSig = '';  // 上一个「有意义」字符（用于正则启发式）
  while (i < n) {
    const c = s[i];
    const c2 = s.substr(i, 2);
    if (mode === 'code') {
      if (c2 === '//') { mode = 'line'; i += 2; continue; }
      if (c2 === '/*') { mode = 'block'; i += 2; continue; }
      if (c === '"' || c === "'") { mode = 'str'; quoteChar = c; if (keepStrings) out += c; i++; continue; }
      if (c === '`') { mode = 'tpl'; if (keepStrings) out += c; i++; continue; }
      if (c === '/') {
        // 正则启发式：前一个有意义字符是运算符/开头 → 这是正则字面量开始；否则是除号
        const isRegex = prevSig === '' || /[=(,:[!&|?{};+\-*%^~]/.test(prevSig);
        if (isRegex) { mode = 'regex'; i++; continue; }
        out += c; i++; prevSig = c; continue;
      }
      out += c;
      if (!/\s/.test(c)) prevSig = c;
      i++; continue;
    }
    if (mode === 'line') {
      if (c === '\n') { mode = 'code'; out += c; }
      i++; continue;
    }
    if (mode === 'block') {
      if (c2 === '*/') { mode = 'code'; i += 2; continue; }
      if (c === '\n') out += c;
      i++; continue;
    }
    if (mode === 'str') {
      if (c === '\\') { if (keepStrings) { out += c; out += s[i + 1] || ''; } i += 2; continue; }
      // 🚨 只有「开启引号字符」能关闭字符串：'"' 这种单引号包双引号不能提前关（踩过：双引号
      //    被当关闭符 → 全文引号配对错位 → 大段代码被吞 → 守门假红/假绿）
      if (c === quoteChar) { mode = 'code'; prevSig = c; if (keepStrings) out += c; i++; continue; }
      if (keepStrings) out += c;
      i++; continue;
    }
    if (mode === 'tpl') {
      if (c === '\\') { if (keepStrings) { out += c; out += s[i + 1] || ''; } i += 2; continue; }
      if (c === '`') { mode = 'code'; prevSig = c; if (keepStrings) out += c; i++; continue; }
      if (keepStrings) out += c;
      i++; continue;
    }
    if (mode === 'regex') {
      if (c === '\\') { i += 2; continue; }
      if (c === '[') { /* 字符类里的 / 不结尾；简化：跳到未转义的 ] */ i++; continue; }
      if (c === '/') { mode = 'code'; prevSig = 'r'; }
      i++; continue;
    }
  }
  return out;
}

const code = stripComments(src, false);        // 剥注释 + 字符串：R1/R2 用
const codeStr = stripComments(src, true);      // 只剥注释、保留字符串：R3/R4 用

// 健全性：剥完注释后代码体必须仍然包含关键真实代码（防剥烂导致假绿/假红）
ok(code.indexOf('async function deleteErpOrderForm(') >= 0, '健全性：剥注释后仍保留 deleteErpOrderForm 定义');
ok(code.indexOf('async function jobStepCancel(') >= 0, '健全性：剥注释后仍保留 jobStepCancel 定义');
ok(code.length > 100000, '健全性：剥注释后代码体长度合理（' + code.length + ' 字符）');
ok(codeStr.indexOf("DQ_ORDER_SVC + '/DeleteDlyOrderForm'") >= 0, '健全性：保留字符串的版本含删单路径');

console.log('红冲禁令守门（check-erp-red-ban）：');

// R1/R2：红冲方法零引用。
// 🚨 必须查 codeStr（只剥注释、**保留字符串**）：方法名以字符串形态出现在调用里
//   （apiPost(...'/CreateRed?...')），只查剥掉字符串的 code 会**漏掉它 → 假绿**
//   （反向注入实测踩过）。注释已剥，注释里提到 CreateRed（禁令说明本身）不会误报。
ok(!/CreateRed/.test(codeStr), 'R1 代码体（含字符串字面量）零 CreateRed 引用（红冲禁令）');
ok(!/redReason/i.test(codeStr), 'R2 代码体（含字符串字面量）零 redReason 引用（红冲请求形态）');
// 双保险：纯代码体（连字符串都剥）也查一遍 —— 连接符拼接（'Cre'+'ateRed'）虽然查不到，
// 但纯代码位置的调用一定能被这里抓到。
ok(!/CreateRed/.test(code) && !/redReason/i.test(code), 'R1/R2 纯代码体复核零引用');

// R3：删单唯一出口是实证接口（查 codeStr：接口路径写在字符串里）
ok(codeStr.indexOf("DQ_ORDER_SVC + '/DeleteDlyOrderForm") >= 0,
  "R3 删单走实证接口 DeleteDlyOrderForm（含 DQ_ORDER_SVC + '/DeleteDlyOrderForm' 拼接）");
const sliceFn = function (name, from) {
  const hay = from || code;
  const start = hay.indexOf(name);
  if (start < 0) return '';
  const rest = hay.slice(start);
  const m = rest.match(/\n(?:async )?function [A-Za-z_]/);
  return m ? rest.slice(0, m.index) : rest;
};
const deleteFn = sliceFn('async function deleteErpOrderForm(', codeStr);
ok(!!deleteFn && deleteFn.indexOf('DeleteDlyOrderForm') >= 0,
  'R3 deleteErpOrderForm 是删单唯一封装（query 传参, 空 body）');
ok(!!deleteFn && /unwrapErpValue\(r\)\s*===\s*0/.test(deleteFn),
  'R3 删除成功判据 = 返回值 === 0（不是 Success===true）');

// R4：门禁与单号核对都在
const gateFn = sliceFn('async function erpCancelGate(', codeStr);
ok(!!gateFn
  && gateFn.indexOf('/GetAuditState') >= 0
  && gateFn.indexOf('/CanChangeOrder') >= 0
  && gateFn.indexOf('/CanModiOrderBill') >= 0,
  'R4 三道门禁齐全（审核状态 / 执行状态 / 可删状态）');
ok(/hHGrasp\/areas\/scheme\/bill\/billWeb\/GetNextOrLastVchCode/.test(codeStr),
  'R4 反查走 GetNextOrLastVchCode（调出指定单据）');
ok(/hHGrasp\/areas\/scheme\/bill\/billWeb\/LoadBill/.test(codeStr)
  && /backNo === num/.test(codeStr),
  'R4 反查后必须 LoadBill 单号全等核对（backNo === num）');

// 成对断言：撤销任务里「门禁」与「删除」都要真的被调用（防只剩摆设）
const cancelJob = sliceFn('async function jobStepCancel(', codeStr);
ok(cancelJob.indexOf('erpCancelGate(') >= 0, '撤销任务真的调用门禁 erpCancelGate');
ok(cancelJob.indexOf('deleteErpOrderForm(') >= 0, '撤销任务真的调用 deleteErpOrderForm');
// 删除阶段是 fall-through（gates 各分支都 return，最后落到删除段）。
// 删除段的代码级标志 = 真的调 deleteErpOrderForm（上一条已断言），这里成对断言
// 「gates 分支存在 + deleteErpOrderForm 调用存在」——两者齐备即分步推进成立。
ok(/phase === 'gates'/.test(cancelJob) && cancelJob.indexOf('await deleteErpOrderForm(') >= 0,
  "撤销任务分步推进：gates（门禁）→ 删除段（fall-through 调 deleteErpOrderForm）");

console.log('通过 ' + pass + '，失败 ' + fail);
if (fail > 0) process.exit(1);
console.log('红冲禁令守门全绿。');
