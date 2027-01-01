// Claw/check-combined-model.js —— v1.8.151 图纸合并标注拆行 + 客户提示清洗守门
// 防回归：库内真型号被 "A + B" 合并写法判「未匹配」；核对建议漏出内部工具名与无关示例。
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
const comboSrc = sliceFn(IDX, 'function splitCombinedModel', '// v1.6.141：模型表现统计');

const CATALOG = { CSIP301H: '模块面板配线架', CMK6003H: '模块面板配线架', XC320606: '机柜' };
let calls = 0;
const stubMatchProducts = async function (models) {
  calls++;
  const out = {};
  (models || []).forEach(function (m) {
    const k = normSrc && String(m || '').trim().toUpperCase();
    if (CATALOG[k]) out[k.toLowerCase()] = { model: k, name: CATALOG[k] };
  });
  return out;
};
const api = new Function('matchProducts', normSrc + '\n' + comboSrc + '\nreturn { normModel, splitCombinedModel, expandCombinedItems, cleanNoticeText };')(stubMatchProducts);
const { normModel, splitCombinedModel, expandCombinedItems, cleanNoticeText } = api;

(async () => {
  // 1) 拆分规则
  ok(JSON.stringify(splitCombinedModel('CSIP301H + CMK6003H')) === JSON.stringify(['CSIP301H', 'CMK6003H']), '「CSIP301H + CMK6003H」拆成两个真型号');
  ok(JSON.stringify(splitCombinedModel('CSIP301H / CMK6003H、XC320606')) === JSON.stringify(['CSIP301H', 'CMK6003H', 'XC320606']), '斜杠/顿号多型号也能拆');
  ok(splitCombinedModel('XC320606').length === 0, '单一型号不拆行');
  ok(normModel('CSIP301H + CMK6003H') !== 'csip301h', '反向注入：合并串精确比对确实会失败');

  // 2) 拆行回填
  calls = 0;
  const rows = await expandCombinedItems(
    [{ model: 'CSIP301H + CMK6003H', qty: 2, note: '图纸标注', origRowNo: 7, origQty: 2, rowIndex: 7 }],
    {}
  );
  ok(rows.length === 2, '合并行拆成 2 行');
  ok(rows[0].model === 'CSIP301H' && rows[1].model === 'CMK6003H', '拆出库内真实型号');
  ok(rows[0].qty === 2 && rows[1].qty === 2, '数量随行保留');
  ok(rows[0].origRowNo === 7 && rows[1].origRowNo === null, '仅首行占原表锚点，避免错位');
  ok(/图纸合并标注拆分/.test(rows[0].note) && /图纸合并标注拆分/.test(rows[1].note), '备注标明来自合并标注');
  ok(calls === 1, '只额外触发 1 次批量查库（守读额度）');

  // 3) 部分命中：已知的入库、未知的保留待确认
  const partial = await expandCombinedItems([{ model: 'CSIP301H + UNKNOWN999', qty: 3, note: '图纸' }], {});
  ok(partial.length === 2 && partial[0].model === 'CSIP301H' && partial[1].model === 'UNKNOWN999', '部分命中时真型号入库、未知型号仍保留待核对');

  // 4) 客户提示清洗（反向注入）
  const oldWarn = '未匹配型号：清单里 CSIP301H + CMK6003H 在商品库里没匹配到（参数/单价为空）→ 该型号可能不在库内或已下架，请用 search_products 确认并换成本库真实型号（如 RG-NBS3100-24GT4SFP-P / RG-ES209GC-P 等）';
  const clean = cleanNoticeText(oldWarn);
  ok(!/search_products|get_product_detail|verify_quote|search_h_products/.test(clean), '反向注入：内部工具名被清掉');
  ok(!/RG-NBS3100|RG-ES209/.test(clean), '反向注入：无关的锐捷示例型号被清掉');
  ok(!/口径/.test(clean), '输出不含「口径」');
  ok(/核对/.test(cleanNoticeText('请用 search_products 核对')), '清洗后仍有可读中文');

  // 5) 接线检查
  const flow = IDX.slice(IDX.indexOf('const _models0 ='), IDX.indexOf('const fullMap = {}'));
  ok(flow.includes('expandCombinedItems(parsed.items, _matched0)') && flow.indexOf('expandCombinedItems') < flow.indexOf('assignMeasureRows'), '主流程在分配原表行之前拆行');
  ok(IDX.includes("cleanNoticeText('💡 核对建议"), '核对建议输出前经 cleanNoticeText');
  ok(!/请用 search_products 确认并换成本库真实型号/.test(IDX), '旧误导文案已移除');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
