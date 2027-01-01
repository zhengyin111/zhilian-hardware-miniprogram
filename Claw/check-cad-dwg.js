// Claw/check-cad-dwg.js —— v1.8.150 DWG/DXF 云端直读守门
// 校验：云端解析入口接线、思考过程内部命令清洗、真实 DWG 解析质量与速度、降级路径。
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const IDX = fs.readFileSync(path.join(ROOT, 'cloudfunctions/aiChat/index.js'), 'utf8');
const TAB = fs.readFileSync(path.join(ROOT, 'miniprogram/components/tab-ai/tab-ai.js'), 'utf8');
const CAD = require(path.join(ROOT, 'cloudfunctions/aiChat/_cadText.js'));

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name); } }

// 1) 接线（含反向注入）
ok(/const CADTEXT = require\('\.\/_cadText'\)/.test(IDX), 'aiChat 引入 _cadText');
const pf = IDX.slice(IDX.indexOf("if (action === 'parseFile')"), IDX.indexOf("if (action === 'parseFileToItems')"));
const DWG_BRANCH = '/^(dwg|dxf)$/i.test(ext)';
ok(pf.includes(DWG_BRANCH) && /kind = 'cad'/.test(pf), '聊天附件 parseFile 支持 dwg/dxf 并返回 kind=cad');
ok(IDX.slice(IDX.indexOf('function fileToText'), IDX.indexOf('async function parseKbFile')).includes(DWG_BRANCH), 'zip 内文件解析支持 dwg/dxf');
ok(IDX.slice(IDX.indexOf("if (action === 'parseFileToItems')"), IDX.indexOf("if (action === 'kbImportStart')")).includes(DWG_BRANCH), '知识导入 parseFileToItems 支持 dwg/dxf');
ok(/【图纸配单说明】/.test(IDX) && /数量待核对/.test(IDX) && /不要凭图名或经验臆测点位/.test(IDX), '配单提示要求只列实读型号、数量待核对、不臆测点位');
ok(/pushStep\(taskId, 'parse', '读取图纸'/.test(IDX) && /CADTEXT\.cadToText\(_dl\.fileContent/.test(IDX), 'runTask 异步读取 CAD 并回填 text（避开客户端 3s 上限）');
ok(/kind === 'cad'/.test(TAB) && TAB.includes(DWG_BRANCH), '客户端识别 dwg/dxf 为 cad 附件');
ok(/filePayload\.push\(\{ name: f\.name, kind: 'cad', text: '', fileID: f\.fileID \}\)/.test(TAB), '客户端对 cad 附件跳过同步 parseFile，只传 fileID');
ok(/20 \* 1024 \* 1024/.test(TAB), '客户端对超 20MB 图纸提前提示');

// 2) 思考过程内部实现清洗
const leakLine = (IDX.match(/const THINK_LEAK_RE = \/.+\/i;/) || [''])[0];
ok(/按照规则/.test(leakLine) && /search_h_products/.test(leakLine) && /dwg2dxf/.test(leakLine) && /cad_takeoff/.test(leakLine), '思考泄漏正则覆盖内部工具名与「按照规则」复述');
const leakRe = eval(leakLine.replace(/^const THINK_LEAK_RE = /, '').replace(/;$/, ''));
ok(leakRe.test('按照规则：DWG 需要 dwg2dxf 或 ODA 转换器；没有就无法解析。'), '反向注入：截图中的规则复述被拦截');
ok(leakRe.test('这里的工具只有 search_h_products 等商品库工具。'), '反向注入：截图中的内部工具名被拦截');
ok(!leakRe.test('图中标注了 4P MCCB 100A/30A 与 4Cx16mm² 电缆。'), '正常技术推理不被误杀');

// 3) 真实 DWG 解析质量与速度
const sample = '/Users/zhengyin/WorkBuddy/胜为、锐捷报价流程/quotes/原始清单/询价_弱电6系统_2026-11-26/elec/x/02_ARFF/CAD/AR-4207-A.dwg';
if (fs.existsSync(sample)) {
  const buf = fs.readFileSync(sample);
  const t0 = Date.now();
  const out = CAD.cadToText(buf, 'AR-4207-A.dwg', 10000);
  const ms = Date.now() - t0;
  ok(ms < 3000, '真实 0.88MB AC1032 DWG 解析耗时 ' + ms + 'ms < 3s');
  ok(/AC1032/.test(out) && /MCCB/.test(out) && /4Cx16mm²/.test(out), '读出图纸空开/电缆标注');
  ok(/解析结果/.test(out) && /数量待核对|必须按原图复核/.test(out), '输出带实读声明与复核提示');
  ok(!/\\L |\\A1;|\\P/.test(out), 'MTEXT 控制码已清洗');
  ok(out.length <= 10000, '输出受 maxChars 约束');
} else {
  console.log('  · 本机无真实 DWG 样本，跳过实测');
}

// 4) 降级路径（不抛错）
ok(/内容为空/.test(CAD.cadToText(Buffer.alloc(0), 'empty.dwg', 10000)), '空文件降级说明');
ok(/超出直接解析上限/.test(CAD.cadToText(Buffer.alloc(21 * 1024 * 1024), 'big.dwg', 10000)), '>20MB 降级说明');
ok(/解析失败/.test(CAD.cadToText(Buffer.from('not a dwg file at all'), 'bad.dwg', 10000)), '非法/加密文件降级说明');

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
