/**
 * 守门：从 ERP 同步客户档案（v1.8.53）
 *
 * 需求：客户管理里的「手动新增客户」本来就是照着 ERP 客户档案录入的 → 改成自动从 ERP 抓取同步：
 *   · ERP 新建客户后，小程序同步就有客户档案，映射成功（带 erpBtypeid）可直接代客开单；
 *   · 已有同名未绑档案自动绑定；已绑其他 ERP 客户的不动（记冲突）；
 *   · 只新增/绑定/更新，不删除、不覆盖已有资料；全字段一致才绑定，绝不模糊对应。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const erp = read('cloudfunctions/erpApi/index.js');
const custJs = read('miniprogram/pages/admin/customers.js');
const custWxml = read('miniprogram/pages/admin/customers.wxml');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✔ ' + msg); }
  else { fail++; console.log('  ✘ ' + msg); }
}

function bodyOf(src, signature) {
  const start = src.indexOf(signature);
  if (start < 0) return '';
  const rest = src.slice(start);
  const m = rest.slice(signature.length).match(/\n(?:async )?function [A-Za-z_]/);
  return m ? rest.slice(0, signature.length + m.index) : rest;
}

console.log('从 ERP 同步客户档案守门');

const applyBody = bodyOf(erp, 'async function applyCustImportPage(');
const stepBody = bodyOf(erp, 'async function jobStepCustImport(');
const indexBody = bodyOf(erp, 'async function buildCustImportIndex(');

console.log('T1 云函数同步链路');
ok(erp.indexOf("if (ev.type === 'custImport')") >= 0 && /id: 'custImport', type: 'custImport'/.test(erp),
  'jobStart 支持 custImport 任务（固定 id custImport）');
ok(/if \(job\.type === 'custImport'\) return await jobStepCustImport/.test(erp),
  'jobStep 分发 custImport 到 jobStepCustImport');
ok(erp.indexOf("case 'custImportMeta'") >= 0 && /readCustSyncMeta\(\)/.test(erp),
  'custImportMeta 返回最近一次同步时间（前端判断自动同步）');
ok(/queryArchive\(cfg, 'b', '', \{ skip: skip, count: CUST_IMPORT_PAGE, units: CUST_PROBE_UNITS \}\)/.test(stepBody),
  '分页抓取 ERP 客户档案（宽列取经手人/联系人/电话/地址）');
ok(/const ended = rows\.length === 0 \|\| \(total > 0 \? nextSkip >= total : rows\.length < CUST_IMPORT_PAGE\)/.test(stepBody),
  '按 itemCount 判断是否取完（不依本页是否满页误判）');
ok(stepBody.indexOf('writeCustSyncMeta(') >= 0, '同步完成写入最近同步时间（erpMeta/custSync）');
ok(/const wrote = acc\.added \+ acc\.bound \+ acc\.updated;\s*\n\s*if \(wrote > 0 \|\| nextSkip === 0\) \{/.test(stepBody),
  '整轮零写入（失败/ERP 无数据）不刷新同步时间，避免自动同步被静默 30 分钟');

console.log('T2 匹配与防错配红线');
ok(indexBody.indexOf("collection('customers')") >= 0 && /normCustKey\(c\.company\)/.test(indexBody) && /erpBtypeid/.test(indexBody),
  '现有档案索引含公司名归一化键与 erpBtypeid');
ok(/const sameB = idx\.filter\(function \(x\) \{ return x\.b === bt; \}\)/.test(applyBody),
  '优先按 btypeid 完全一致找已绑档案');
ok(/const sameK = sameB\.length \? \[\] : idx\.filter\(function \(x\) \{ return x\.k && x\.k === k; \}\)/.test(applyBody),
  '其次只按归一化公司名完全一致匹配（无模糊搜索）');
ok(/const free = sameK\.filter\(function \(x\) \{ return !x\.b; \}\)/.test(applyBody)
  && /const clash = sameK\.filter\(function \(x\) \{ return x\.b && x\.b !== bt; \}\)/.test(applyBody),
  '同名未绑档案→绑定；绑了其他 ERP 客户的→列入冲突不动');
ok(/if \(clash\.length\) \{[\s\S]{0,160}continue;\s*\}/.test(applyBody),
  '冲突档案直接跳过，绝不覆盖已有 ERP 绑定');
ok(applyBody.indexOf(".doc(x.id).remove") < 0 && applyBody.indexOf('.remove(') < 0 && stepBody.indexOf('.remove(') < 0,
  '同步只新增/绑定/更新，不删除任何档案');
ok(/source: 'erp'/.test(applyBody) && /const erpPatch = \{ erpBtypeid: hit\.btypeid, erpName: hit\.erpName, erpCode: hit\.erpCode \}/.test(applyBody),
  '全新客户建档即带 source:erp 与 erpBtypeid/erpName/erpCode（直接可代客开单）');
ok(/name: String\(r\.contact \|\| ''\)\.trim\(\)\.slice\(0, 30\)/.test(applyBody)
  && /phone: String\(r\.phone \|\| ''\)\.trim\(\)\.slice\(0, 20\)/.test(applyBody)
  && /address: String\(r\.address \|\| ''\)\.trim\(\)\.slice\(0, 200\)/.test(applyBody),
  '新档案带出 ERP 联系人/电话/地址');
ok(/if \(hasHandler\) \{\s*patch\.erpEtypeid = hit\.erpEtypeid; patch\.erpEtypeName = hit\.erpEtypeName;/.test(applyBody)
  && /\(hasHandler && \(x\.e !== hit\.erpEtypeid \|\| x\.en !== hit\.erpEtypeName\)\)/.test(applyBody),
  '经手人 ERP 有值才覆盖，空值保留档案现有');
ok(/async function upsertErpMapForOpenid\(openid, hit\) \{[\s\S]{0,80}if \(!openid\) return;/.test(erp)
  && /collection\('erpCustomers'\)/.test(erp),
  '已关联注册用户同步 erpCustomers 映射，但空 openid 绝不写');
ok(/contact: crow|if \(ct\) crow\.contact/.test(erp) && /i\.btypeid_person/.test(erp) && /i\.btypeid_mophone/.test(erp) && /i\.btypeid_detaileaddr/.test(erp),
  'queryArchive 客户宽列带出联系人/电话/地址');

console.log('T3 前端手动触发（v1.8.57 取消自动同步）');
ok(!/maybeAutoSyncCust/.test(custJs) && !/this\.maybeAutoSyncCust\(\);/.test(custJs), 'onShow 不再触发自动同步（maybeAutoSyncCust 已移除）');
ok(!/custImportMeta/.test(custJs) && !/const TTL = 30 \* 60 \* 1000;/.test(custJs), '前端不再自动探测「30 分钟未同步」');
ok(/tapSyncErpImport\(\) \{ this\.syncErpImport\(false\); \}/.test(custJs) && /async syncErpImport\(fromAuto\)/.test(custJs),
  '手动按钮走 syncErpImport(false)（带确认弹窗），是唯一入口');
ok(/不再自动跑|手动触发/.test(custWxml), '客户页说明文案已改为「手动触发，不再自动跑」');
ok(/type: 'custImport'[\s\S]{0,120}pollId: 'custImport'/.test(custJs), '前端通过 driveJob 驱动 custImport 且带固定 pollId');
ok(/source: c\.source \|\| ''/.test(custJs), '档案映射带出 source 字段');
ok(/bindtap="tapSyncErpImport"/.test(custWxml) && /从 ERP 同步客户/.test(custWxml),
  '客户页 ERP 操作条有「从 ERP 同步客户」按钮');
ok(/item\.source === 'erp' \? 'ERP同步' : '手动'/.test(custWxml), '全部列表中 ERP 同步档案带「ERP同步」标识');
ok(/客户档案 \{\{counts\.archive\.all\}\}/.test(custWxml), 'Tab 文案由「手动新增」改为「客户档案」');
ok(/const FALLBACK = '1\.8\.(5[3-9]|6\d)'/.test(read('miniprogram/utils/version.js')), '版本号 FALLBACK 已升 1.8.53');

console.log('\n从 ERP 同步客户守门汇总：通过 ' + pass + ' / 失败 ' + fail);
process.exitCode = fail ? 1 : 0;
