// _cadText.js —— DWG / DXF 图纸直接解析成配单可读文本（v1.8.150）
// 纯 JS（cad-reverse 0.2.0 / MIT，打包为 _cad.js，70KB），云端原地解析：
//   · 图纸不上传第三方、不依赖 LibreDWG / ODA / Python；
//   · 支持 DWG R2000–R2018（AC1015–AC1032）与 ASCII/二进制 DXF；
//   · 提取文字标注（TEXT/MTEXT）、块引用统计（INSERT）、图层分布；
//   · 只输出「图内实读信息」，数量/点位需人工复核，绝不臆测。
const CAD = require('./_cad.js');

const CAD_MAX_BYTES = 20 * 1024 * 1024;   // 20MB：云函数内存/超时安全线
const CAD_PARSE_MS = 20000;                 // 单图解析预算：靠库自带 onProgress 每 1% 检查，超时立即中断

function cleanCadText(s) {
  return String(s || '')
    // AutoCAD MTEXT 控制码：\A1; \P \L \l \O \o \K \f...; \H..x; \W..; \Q..; \C..; \S..;
    .replace(/\\A\d+;/gi, ' ')
    .replace(/\\f[^;]*;/gi, ' ')
    .replace(/\\(?:H\d+(?:\.\d+)?x?|W\d+(?:\.\d+)?|Q\d+(?:\.\d+)?|C\d+|T\d+(?:\.\d+)?);/gi, ' ')
    .replace(/\\S[^;]*;/gi, ' ')
    .replace(/\\[PpLlOoKk]/g, ' ')
    .replace(/[{}]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function topEntries(map, limit) {
  return Object.keys(map)
    .sort(function (a, b) { return map[b] - map[a]; })
    .slice(0, limit)
    .map(function (k) { return k + '(' + map[k] + ')'; })
    .join('、');
}

/**
 * 把 DWG / DXF 二进制转成配单可用的结构化摘要文本。
 * 解析失败或文件过大时不抛错，返回明确的降级说明文本，保证对话不中断。
 * @param {Buffer} buf
 * @param {string} name
 * @param {number} maxChars
 * @returns {string}
 */
function cadToText(buf, name, maxChars) {
  const limit = Math.max(1000, Number(maxChars) || 10000);
  const fileName = String(name || '图纸.dwg');
  if (!buf || !buf.length) return '【图纸解析失败】文件内容为空，请重新上传。';
  if (buf.length > CAD_MAX_BYTES) {
    return '【图纸超出直接解析上限】' + fileName + '（' + (buf.length / 1048576).toFixed(1) + 'MB）超过 20MB，'
      + '云端无法直接解析。请在 CAD 中按楼层/系统拆分另存，或导出设备材料表（Excel）后上传，AI 即可按材料表配单。';
  }
  const t0 = Date.now();
  try {
    const ver = buf.length >= 6 ? buf.subarray(0, 6).toString('ascii') : '';
    const doc = CAD.parse(buf, {
      onProgress: function () {
        if (Date.now() - t0 > CAD_PARSE_MS) throw new Error('CAD_PARSE_TIMEOUT');
      }
    });
    const ms = Date.now() - t0;
    const ents = Array.isArray(doc && doc.entities) ? doc.entities : [];
    if (!ents.length) {
      return '【图纸未读出图元】' + fileName + '（' + ver + '）未解析到可用图元，可能是空图、加密或不受支持的版本。请提供另存的 DXF / PDF / 设备材料表。';
    }
    const textHits = Object.create(null);
    const blockHits = Object.create(null);
    const layerHits = Object.create(null);
    const typeHits = Object.create(null);
    let textTotal = 0;

    for (let i = 0; i < ents.length; i++) {
      const e = ents[i] || {};
      const tp = String(e.type || '');
      typeHits[tp] = (typeHits[tp] || 0) + 1;
      if (e.layer) layerHits[String(e.layer)] = (layerHits[String(e.layer)] || 0) + 1;

      if (tp === 'TEXT' || tp === 'MTEXT') {
        const v = cleanCadText(e.value || e.text);
        if (v && v.length >= 2 && v.length <= 400 && !/^[\s\d.,;\-]+$/.test(v)) {
          textHits[v] = (textHits[v] || 0) + 1;
          textTotal++;
        }
      }
      if (tp === 'INSERT') {
        const bn = String(e.name || e.blockName || e.block || '').trim();
        // *D / *A 为 AutoCAD 自动生成的匿名标注/阵列块，不是设备块
        if (bn && !/^\*(?:D|A|U|X)/i.test(bn)) blockHits[bn] = (blockHits[bn] || 0) + 1;
        if (e.attribs && typeof e.attribs === 'object') {
          const av = cleanCadText(e.attribs.value || e.attribs.text || (e.attribs.tag + '=' + e.attribs.value));
          if (av && av.length <= 400) { textHits[av] = (textHits[av] || 0) + 1; textTotal++; }
        }
      }
    }

    const lines = [];
    lines.push('【CAD 图纸解析结果：' + fileName + '｜' + ver + '｜' + (buf.length / 1048576).toFixed(2) + 'MB｜解析 ' + ms + 'ms】');
    lines.push('图元 ' + ents.length + ' 个（' + topEntries(typeHits, 8) + '）');
    const layerTop = topEntries(layerHits, 10);
    if (layerTop) lines.push('图层分布：' + layerTop);
    const textList = Object.keys(textHits).sort(function (a, b) { return textHits[b] - textHits[a]; });
    const blockTop = topEntries(blockHits, 30);
    if (blockTop) lines.push('设备/图块统计：' + blockTop);
    lines.push('图内文字标注（共 ' + textTotal + ' 条、去重 ' + textList.length + ' 条；重复次数仅供数量参考，必须按原图复核）：');

    let used = lines.join('\n').length + 2;
    let picked = 0;
    for (let j = 0; j < textList.length && picked < 200; j++) {
      const k = textList[j];
      const row = (textHits[k] > 1 ? ('×' + textHits[k] + '  ') : '- ') + k;
      if (used + row.length + 1 > limit) break;
      lines.push(row);
      used += row.length + 1;
      picked++;
    }
    if (textList.length > picked) lines.push('（其余 ' + (textList.length - picked) + ' 条标注因篇幅省略）');
    lines.push('注意：以上为图纸内实读的文字与图块，不含图纸未写明的设备/点位；配单只列明确出现的型号与规格，数量未明写时标「待核对」，不得凭图名臆测。');
    return lines.join('\n').slice(0, limit);
  } catch (e) {
    const em = String((e && e.message) || e || '未知错误').slice(0, 100);
    if (em === 'CAD_PARSE_TIMEOUT') {
      return '【图纸解析超时】' + fileName + ' 体量较大，云端限时内未能读完；请按楼层/系统拆分另存，或导出设备材料表（Excel）后上传，AI 即可按材料表配单。';
    }
    return '【图纸解析失败】' + fileName + ' 无法直接读取（' + em + '）。可能是加密图纸、旧版或特殊格式；请另存为 DXF、导出 PDF/设备材料表后上传，AI 再据此配单。';
  }
}

module.exports = { cadToText: cadToText, CAD_MAX_BYTES: CAD_MAX_BYTES };
