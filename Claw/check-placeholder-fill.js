// Claw/check-placeholder-fill.js —— v1.8.152 占位型号（型号待确认）自动回填库内真实型号守门
// 防回归：库里明明有货的综合布线产品，AI 写成「品类（型号待确认）」被标未匹配、没有价格。
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const IDX = fs.readFileSync(path.join(ROOT, 'cloudfunctions/aiChat/index.js'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name); } }

function sliceFn(src, start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw new Error('找不到片段：' + start);
  return src.slice(a, b);
}
const normSrc = sliceFn(IDX, 'function normModel', 'function jsonBody');
const fillSrc = sliceFn(IDX, 'function placeholderNeedOf', '// v1.8.151：客户可见');
const api = new Function(normSrc + '\n' + fillSrc + '\nreturn { placeholderNeedOf, splitNeedSegments, resolveNeedProduct, fillPlaceholderItems };')();
const { placeholderNeedOf, resolveNeedProduct, fillPlaceholderItems } = api;

// 取自云端真实商品（摘要/价格原样）
const CATALOG = [
  { model: 'CSIP301H', categoryName: '模块面板配线架', brand: '胜为', summary: '胜为单口网络面板，通用86型 单口 网络/电话 空板 ABS 白色', retailPrice: 5.5, wholesalePrice: 4, dealerPrice: 3.6, unit: '条' },
  { model: 'CSIP302H', categoryName: '模块面板配线架', brand: '胜为', summary: '胜为双口网络面板，通用86型 双口 网络/电话 空板 ABS 白色', retailPrice: 5.5, wholesalePrice: 4, dealerPrice: 3.6, unit: '条' },
  { model: 'CSIP304H', categoryName: '模块面板配线架', brand: '胜为', summary: '胜为四口网络面板，通用86型 四口 网络/电话 空板 ABS 白色', retailPrice: 7.2, wholesalePrice: 5, dealerPrice: 4, unit: '条' },
  { model: 'CMBSC01H', categoryName: '模块面板配线架', brand: '胜为', summary: '胜为单口SC单模光纤面板 含模块，通用86型 单口 SC单模 ABS 白色 含模块', retailPrice: 8.9, wholesalePrice: 7, dealerPrice: 5, unit: '条' },
  { model: 'CMK6003H', categoryName: '模块面板配线架', brand: '胜为', summary: '胜为免打网络模块六类千兆，RJ45型8P8C六类千兆免打模块非屏蔽PC 白色90度3U', retailPrice: 7.9, wholesalePrice: 6, dealerPrice: 4, unit: '条' },
  { model: 'CMK6004H', categoryName: '模块面板配线架', brand: '胜为', summary: '胜为网络模块 六类千兆，RJ45型 8P8C 六类 千兆 180度打线模块 非屏蔽 PC 白色', retailPrice: 10.5, wholesalePrice: 8.5, dealerPrice: 6, unit: '条' },
  { model: 'CMK5003H', categoryName: '模块面板配线架', brand: '胜为', summary: '胜为免打网络模块超五类百兆，RJ45型8P8C超五类百兆免打模块非屏蔽PC白色90度3U', retailPrice: 6.5, wholesalePrice: 5, dealerPrice: 4, unit: '条' },
  { model: 'WNDF6001', categoryName: '模块面板配线架', brand: '胜为', summary: '胜为六类免打网络模块，RJ45型 8P8C 六类 千兆 免打模块 屏蔽 锌合金 银色', retailPrice: 20, wholesalePrice: 16, dealerPrice: 12, unit: '条' },
  { model: 'CSC6305E', categoryName: '网线', brand: '胜为', summary: '胜为 UTP CAT6 安防专用网线 UTP CAT6 24AWG 0.51mm线芯 4P 灰色 305米/箱', retailPrice: 690, wholesalePrice: 690, dealerPrice: 680, unit: '箱' },
  { model: 'CXC6305D', categoryName: '网线', brand: '胜为', summary: '胜为 UTP CAT6 室内非屏蔽六类网络工程线 UTP CAT6 23AWG 4P 0.53蓝色 305米/箱', retailPrice: 715, wholesalePrice: 715, dealerPrice: 700, unit: '箱' },
  { model: 'CXC6305C', categoryName: '网线', brand: '胜为', summary: '胜为 UTP CAT6 室内非屏蔽六类网络工程线 UTP CAT6 23AWG 4P 0.55 蓝色 305米/箱', retailPrice: 783, wholesalePrice: 783, dealerPrice: 760, unit: '箱' },
  { model: 'CL6305FP', categoryName: '网线', brand: '胜为', summary: '胜为 FTP CAT6 六类单屏蔽 FTP CAT6 23AWG 4P PVC外被 麦拉+地线+铝箔 0.57mm 305/箱 蓝色', retailPrice: 1005, wholesalePrice: 1005, dealerPrice: 980, unit: '卷' },
  { model: 'CRJ6050U', categoryName: '水晶头', brand: '胜为', summary: '胜为六类网络水晶头3μ，RJ45型 8P8C 六类 千兆 非屏蔽 三叉镀金3U 透明PC料 孔径：1.10±0.02mm 50个/袋', retailPrice: 17.9, wholesalePrice: 9, dealerPrice: 8, unit: '台' },
  { model: 'RC-5100', categoryName: '水晶头', brand: '胜为', summary: '胜为六类网络水晶头15μ 100个，RJ45型 8P8C 六类 千兆 非屏蔽 三叉镀金15U 透明PC料 孔径：1.10±0.02mm 100个/盒', retailPrice: 47, wholesalePrice: 43, dealerPrice: 40, unit: '台' },
  { model: 'RC-6050', categoryName: '水晶头', brand: '胜为', summary: '胜为六类屏蔽水晶头，RJ45型 8P8C 六类 千兆 铜镀镍屏蔽 三叉镀金15U 透明PC料 孔径：1.10±0.02mm', retailPrice: 65, wholesalePrice: 60, dealerPrice: 55, unit: '台' }
];

// 1) 占位识别与需求提取
ok(placeholderNeedOf('单孔信息插座面板 + 六类免打模块（型号待确认）') === '单孔信息插座面板 + 六类免打模块', '「面板 + 模块（型号待确认）」提取出两段需求');
ok(placeholderNeedOf('六类非屏蔽网线（铜缆动态价，型号待确认）') === '六类非屏蔽网线', '「网线（铜缆动态价，型号待确认）」去掉括号取到品类规格');
ok(placeholderNeedOf('六类水晶头（型号待确认）') === '六类水晶头', '「六类水晶头（型号待确认）」提取成功');
ok(placeholderNeedOf('半球彩色摄像机（库外采购·规格待询）') === '', '库外采购行不参与自动回填');
ok(placeholderNeedOf('RG-EAP272(MG)') === '', '真实型号不会被当成占位行');

// 2) 确定性选型
const pick = (need) => { const p = resolveNeedProduct(need, CATALOG); return p ? p.model : null; };
ok(pick('单孔信息插座面板') === 'CSIP301H', '单孔信息插座面板 → CSIP301H（不误选双口/四口/光纤/HDMI 面板）');
ok(pick('双口信息面板') === 'CSIP302H', '双口信息面板 → CSIP302H');
ok(pick('六类免打模块') === 'CMK6003H', '六类免打模块 → CMK6003H（不选超五/打线/屏蔽款）');
ok(pick('六类非屏蔽网线') === 'CXC6305D', '六类非屏蔽网线 → CXC6305D（不选安防专供/屏蔽/超六类）');
ok(pick('六类水晶头') === 'CRJ6050U', '六类水晶头 → CRJ6050U（非屏蔽款里最便宜）');
ok(pick('六类屏蔽水晶头') === 'RC-6050', '指明了屏蔽 → 选屏蔽款 RC-6050');
ok(pick('半球彩色摄像机') === null, '库里没有的品类不猜、返回 null');

// 3) 整表回填（截图同款 4 行输入）
const input = [
  { model: '单孔信息插座面板 + 六类免打模块（型号待确认）', qty: 30, note: '', origRowNo: 12, origQty: 30, rowIndex: 3 },
  { model: '六类非屏蔽网线（铜缆动态价，型号待确认）', qty: 6, note: '', origRowNo: 13, origQty: 610, rowIndex: 4 },
  { model: '六类水晶头（型号待确认）', qty: 60, note: '', origRowNo: 14, origQty: 60, rowIndex: 5 },
  { model: '半球彩色摄像机（库外采购·规格待询）', qty: 8, note: '库外采购·暂无货，价格待询' }
];
const res = fillPlaceholderItems(input, {}, CATALOG);
const models = res.items.map(x => x.model);
ok(res.changed === true, '存在占位行 → changed=true');
ok(models.length === 5 && models[0] === 'CSIP301H' && models[1] === 'CMK6003H', '合并占位行拆成两条库内真型号');
ok(models[2] === 'CXC6305D' && models[3] === 'CRJ6050U', '网线/水晶头回填成库内真型号');
ok(models[4] === input[3].model, '摄像机（库外采购）原样保留，不被误填');
ok(res.items[0].qty === 30 && res.items[1].qty === 30, '拆分后两行数量随原行保留');
ok(res.items[0].origRowNo === 12 && res.items[1].origRowNo === null, '仅首行占原表锚点，避免原表错位');
ok(/已按图纸描述匹配库内型号/.test(res.items[0].note), '回填行备注提示用户核对');

// 4) 接线与提示规则
ok(/fillPlaceholderItems\(parsed\.items, _matched0, _allProdsForRun\)/.test(IDX), '主流程接入占位行回填（复用全量商品，零新增读库）');
ok(IDX.indexOf('fillPlaceholderItems(parsed.items') < IDX.indexOf('assignMeasureRows(parsed.items'), '回填在分配原表行之前执行');
ok(/库外采购\|规格待询\|暂无货/.test(IDX.slice(IDX.indexOf('const _unmatched ='), IDX.indexOf('const _unmatched =') + 400)), '核对建议不再把库外采购行算作未匹配错误');
ok(/9\.3 【布线品类必须给库内真实型号/.test(IDX) && /严禁把 model 写成「品类名（型号待确认）」/.test(IDX), '干净基线提示已明确禁止「型号待确认」占位写法');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
