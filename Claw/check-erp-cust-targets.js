/**
 * 守门：一键匹配 ERP 客户 —— 名单来源与全字段命中红线
 *
 * 背景（v1.0.142 修的真实故障）：
 *   custSyncTargets 只扫 `users` 表，而 Excel 批量导入的客户存在 `customers` 表，
 *   导致「一键匹配」永远「比对 0 个 / 成功 0 个」，但手动进客户编辑页能搜到并绑定成功
 *   （手动路径写的是 customers 档案）。
 *   同时导入客户没有微信 openid，writeCustomerMap 若照样写 erpCustomers，
 *   会让所有导入客户共用同一条 `_openid:''` 映射、互相覆盖。
 *
 * 这里锁定 4 条不变量：
 *   1. 名单必须同时覆盖 customers 档案 与 users 注册用户，且带 cid；
 *   2. writeCustomerMap 必须支持按 cid 精确写档案；
 *   3. openid 为空时不得写 erpCustomers（防空 openid 串号）；
 *   4. 客户映射必须「全字段命中」，不得有任何模糊/单条命中兜底。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const erpSrc = fs.readFileSync(path.join(ROOT, 'cloudfunctions/erpApi/index.js'), 'utf8');
const custSrc = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/customers.js'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✔ ' + msg); }
  else { fail++; console.log('  ✘ ' + msg); }
}

// 切出某个函数体（到下一个顶层 function / async function 声明为止）
function bodyOf(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) return '';
  const rest = src.slice(start);
  const m = rest.slice(signature.length).match(/\n(?:async )?function [A-Za-z_]/);
  return m ? rest.slice(0, signature.length + m.index) : rest;
}

console.log('一键匹配 ERP 客户：名单来源与全字段命中守门');

const targetsBody = bodyOf(erpSrc, 'async function custSyncTargets(');
const writeBody = bodyOf(erpSrc, 'async function writeCustomerMap(');
const stepBody = bodyOf(erpSrc, 'async function jobStepCustSync(');

console.log('T1 名单必须覆盖两个数据源（customers 档案 + users 注册用户）');
ok(targetsBody.indexOf("collection('customers')") >= 0, 'custSyncTargets 扫 customers 档案（导入/手动客户）');
ok(targetsBody.indexOf("collection('users')") >= 0, 'custSyncTargets 扫 users 注册用户');
ok(targetsBody.indexOf('cid:') >= 0, '名单条目带 cid（客户档案 _id，用于精确写入）');
ok(targetsBody.indexOf('seen[') >= 0, '按公司名归一化去重（同名只比对一次）');
ok(/c\.erpBtypeid \|\| c\.erpCode/.test(targetsBody), '档案已绑 erpBtypeid/erpCode 时跳过，不覆盖手工映射');

console.log('T2 writeCustomerMap 支持按档案 id 精确写入');
ok(writeBody.indexOf('cid') >= 0, 'writeCustomerMap 接受 cid 参数');
ok(/collection\('customers'\)\.doc\(cid\)\.update/.test(writeBody), '有 cid 时按 _id 精确更新档案');
ok(writeBody.indexOf('erpBtypeid: patch.btypeid') >= 0, '写入档案的 erpBtypeid（开单真正读的字段）');

console.log('T3 openid 为空时不得写 erpCustomers（防空 openid 串号覆盖）');
const openidGuard = writeBody.indexOf('if (openid)');
const erpWrite = writeBody.indexOf("collection('erpCustomers')");
ok(openidGuard >= 0 && erpWrite > openidGuard, 'erpCustomers 写入被 if (openid) 包住');
const beforeGuard = openidGuard >= 0 ? writeBody.slice(0, openidGuard) : '';
ok(beforeGuard.indexOf("collection('erpCustomers').add") < 0, '守卫之前没有裸写 erpCustomers.add');

console.log('T4 客户映射必须全字段命中，不得有模糊兜底（用户红线）');
ok(stepBody.indexOf('normCustKey(h.name) === want') >= 0 || stepBody.indexOf('normCustKey(h.code) === want') >= 0,
  '只认归一化后完全一致');
ok(!/distinct\.length === 1/.test(stepBody), '没有「模糊搜索单条命中即绑定」兜底');
ok(!/pick = distinct\[0\]/.test(stepBody), '不存在 distinct[0] 自动采用');

console.log('T5 前端每批容量与诊断');
ok(/payload:\s*\{\s*limit:\s*50\s*\}/.test(custSrc), 'syncErpCust 每批 50 个');
ok(custSrc.indexOf('没有待匹配的客户') >= 0 || custSrc.indexOf('未填公司名') >= 0, '比对 0 个时给出可诊断的说明');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
