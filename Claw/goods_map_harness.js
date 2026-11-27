// goods_map_harness.js —— 商品映射（型号 ↔ ERP 商品编号）守门
//
// 用户反复报「一直在改，还是一堆型号映射不上」。真实原因有三层：
//   ① 云端一步只处理 1 个型号 + 每步出网 → 2615 个型号跑一个多小时，压根没跑完；
//   ② 「ERP 里没有」和「没匹配上」混成一个数，界面永远显示一堆「未映射」；
//   ③ 容差匹配对片段太松（抽出 "DC5.5" 会命中一堆电源适配器）。
// 本 harness 用**从源码抽出来的真函数**跑固定样本，把这三层都钉住。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const ERP_API = path.join(ROOT, 'cloudfunctions/erpApi/index.js');
const SRC = fs.readFileSync(ERP_API, 'utf8');

let pass = 0, fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; console.log('✅ ' + msg); } else { fail++; console.log('❌ ' + msg); }
}
function sliceFn(name, nextName) {
  const re = new RegExp('(async\\s+)?function\\s+' + name + '\\s*\\(');
  const m = re.exec(SRC);
  if (!m) throw new Error('找不到函数 ' + name);
  const re2 = new RegExp('(async\\s+)?function\\s+' + nextName + '\\s*\\(');
  const m2 = re2.exec(SRC.slice(m.index + m[0].length));
  if (!m2) throw new Error('找不到下一个函数 ' + nextName);
  return SRC.slice(m.index, m.index + m[0].length + m2.index);
}

// ===== 1. 纯匹配函数（直接跑源码） =====
const code = [
  sliceFn('normModelKey', 'normModelLoose'),
  sliceFn('normModelLoose', 'matchErpHit'),
  sliceFn('matchErpHit', 'pickContained'),
  sliceFn('pickContained', 'modelCandidates'),
  sliceFn('modelCandidates', 'findErpHit'),
  sliceFn('findErpHit', 'loadErpCodeToModel'),
  sliceFn('matchInIndex', 'resolveGoodsHit')
].join('\n');
const M = new Function(code + '\nreturn { matchInIndex, matchErpHit, pickContained };')();

// 夹具：形状取自真实 ERP 商品档案（pusercode / pfullname）
const INDEX = [
  { ptypeid: 'P001', code: 'FSC-101X', name: '胜为3米电信级光纤跳线  FSC-101X' },
  { ptypeid: 'P002', code: 'FSC-1011', name: 'FSC-1011 1米 电信级光纤跳线 SC-SC UPC 单模单芯' },
  { ptypeid: 'P003', code: 'SW-ACC4015J', name: '胜为六类网线 ACC4015J 305米' },
  { ptypeid: 'P004', code: 'FSC-110', name: '胜为电信级LC-FC单模双芯3米  FSC-110' },
  { ptypeid: 'P005', code: 'LC-6030C', name: '胜为3米六类非屏蔽网络跳线 LC-6030C' },
  { ptypeid: 'P006', code: 'XS12-050100L', name: '胜为3C电源适配器 黑色铁壳，1.8M配线*2，配DC5.5 9V/1A 3C电源' },
  { ptypeid: 'P007', code: 'RG-NBS3100-48GT4SFP', name: 'RG-NBS3100-48GT4SFP' },
  { ptypeid: 'P008', code: '（赠品）FSC-101X', name: '（赠品）FSC-101X' }
];

const t = (m) => M.matchInIndex(INDEX, m);

ok((t('FSC-101X') || {}).matchType === 'exact' && t('FSC-101X').hit.ptypeid === 'P001',
  'M1 完全一致优先（FSC-101X → P001，不被「（赠品）FSC-101X」抢走）');
ok((t('fsc-1011') || {}).hit && t('fsc-1011').matchType === 'exact',
  'M2 大小写不敏感（fsc-1011 也能完全一致命中）');
ok((t('ACC4015J') || {}).matchType === 'code' && t('ACC4015J').hit.code === 'SW-ACC4015J',
  'M3 型号是 ERP 编号的一部分 → 容差 code（ACC4015J → SW-ACC4015J，带品牌前缀）');
ok((t('LC-6030C') || {}).matchType === 'exact',
  'M4 名称里带型号也直接精确命中编号（不做无谓的容差）');
ok(t('FSC-9999') === null, 'M5 ERP 里没有的型号 → null（绝不硬凑一个）');
ok(t('RCB') === null, 'M6 实心长度 <4 → null（挡 RCB → RCB-1100 这类过短候选）');
ok(t('FSC-1101') === null,
  'M7 续接误配被边界闸挡掉（FSC-1101 不能配到 FSC-110 —— 那是不同规格）');

// 🚨 曾经的真事故：类型号列其实是参数描述，抽出 "DC5.5" 后被「名称包含」全配到同一个电源上
ok(t('黑色铁壳，1.8M配线*2，配DC5.5 9V/1A 3C电源"') === null,
  'M8 长参数文本（不是型号）不会被名称包含配到电源适配器上');
ok(t('ABS白色外壳，配USB+VGA 1.8M线*4，预留DC5.5 9V/1A供电口"') === null,
  'M9 另一条脏数据同样挡掉（抽出的片段不许走「名称包含」）');

// ===== 2. 云端结构：必须「一次拉全 + 本地比」 =====
ok(/const GIDX_COL\s*=\s*'erpGoodsIndex'/.test(SRC), 'C1 有独立索引集合 erpGoodsIndex（只读缓存，不写 ERP）');
ok(/async function goodsIndexStep\(cfg, chunkNo\)/.test(SRC), 'C2 索引分片拉取 goodsIndexStep');
ok(/async function loadGoodsIndex\(\)/.test(SRC), 'C3 索引读回 loadGoodsIndex');
ok(/function matchInIndex\(hits, model\)/.test(SRC), 'C4 内存匹配 matchInIndex');
ok(/case 'goodsIndexBuild'/.test(SRC), 'C5 前端可调 goodsIndexBuild 建索引');

const stepBody = SRC.slice(SRC.indexOf('async function jobStepGoodsSync'), SRC.indexOf('async function jobStepCancel'));
ok(/const BATCH = idxHits \? 25 : 1;/.test(stepBody),
  'C6 工作步有索引时每步 25 个（旧实现每步 1 个 → 2615 个型号要 2615 步，跑不完）');
ok(/for \(let i = cur; i < end; i\+\+\)/.test(stepBody), 'C7 工作步真的批量循环处理');
ok(stepBody.indexOf('resolveGoodsHit(cfg, idxHits, m)') > 0,
  'C8 有索引走内存、没索引退回搜索（保证不断档）');
ok(/markGoodsMissing\(m\)/.test(stepBody), 'C9 ERP 里没有的型号会打标记（不打就永远收敛不了）');
ok(/missed:\s*Number\(p\.missed\)/.test(stepBody), 'C10 累计「ERP 无此商品」计数');
ok(/missSamples/.test(stepBody), 'C11 回传「ERP 无此商品」样例给界面');

const targetsBody = SRC.slice(SRC.indexOf('async function goodsSyncTargets'), SRC.indexOf('async function jobStepGoodsSync'));
ok(/MISS_TTL/.test(targetsBody) && /erpMissing/.test(targetsBody),
  'C12 目标名单会跳过已确认「ERP 无此商品」的型号（7 天后重试）');
ok(/o\.retryMissing/.test(targetsBody), 'C13 支持 retryMissing 强制重查');

ok(/async function upsertGoodsMap\(m, mm\)/.test(SRC), 'C14 映射写入收敛成一函数（where().update + add 兜底）');
ok(stepBody.indexOf('where({ model: m }).get()') < 0,
  'C15 工作步不再「先 get 再 update」（每型号 2 次往返 → 1 次，批量才跑得动）');

// ===== 3. 前端：先建索引，再驱动映射 =====
const erpPage = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/erp.js'), 'utf8');
const prodPage = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/products/products.js'), 'utf8');
ok(/erpApiGoodsIndexBuild\(chunk\)/.test(erpPage) && erpPage.indexOf('erpApiGoodsIndexBuild') < erpPage.indexOf("type: 'goodsSync'"),
  'F1 ERP 对接页：先建索引，再跑映射');
ok(/erpApiGoodsIndexBuild\(chunk\)/.test(prodPage) && prodPage.indexOf('erpApiGoodsIndexBuild') < prodPage.indexOf("type: 'goodsSync'"),
  'F2 商品管理页：同样先建索引，再跑映射');
ok(/accMissed \+= res\.missed \|\| 0/.test(prodPage), 'F3 商品管理页统计「ERP 无此商品」');
ok(/erpMissingCount/.test(prodPage), 'F4 商品管理页把「ERP 无此商品」单独成一档（未映射数才会真的降下来）');

const prodWxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/products/products.wxml'), 'utf8');
ok(/data-f="missing"/.test(prodWxml) && /erpMissingCount/.test(prodWxml),
  'F5 商品管理页有「ERP 无此商品」筛选入口');

const erpSync = fs.readFileSync(path.join(ROOT, 'cloudfunctions/erpSync/index.js'), 'utf8');
ok(/erpMissing: true/.test(erpSync) && /missing: missing/.test(erpSync),
  'F6 映射列表返回 erpMissing 标记与 missing 计数');

console.log('\n通过 ' + pass + '，失败 ' + fail);
process.exit(fail ? 1 : 0);
