// Claw/cad-probe.mjs —— 真实 DWG 解析探针（耗时 / 图元 / 文本 / 块 / 图层）
import { readFileSync } from 'node:fs';
import { parse } from '../cloudfunctions/aiChat/node_modules/cad-reverse/dist/src/index.js';

const files = process.argv.slice(2);
for (const f of files) {
  const buf = readFileSync(f);
  const ver = buf.subarray(0, 6).toString('ascii');
  const t0 = Date.now();
  try {
    const doc = parse(buf);
    const ms = Date.now() - t0;
    const ents = doc.entities || [];
    const byType = {};
    const byLayer = {};
    const blocks = {};
    const texts = [];
    for (const e of ents) {
      byType[e.type] = (byType[e.type] || 0) + 1;
      if (e.layer) byLayer[e.layer] = (byLayer[e.layer] || 0) + 1;
      if ((e.type === 'TEXT' || e.type === 'MTEXT') && (e.value || e.text)) {
        texts.push(String(e.value || e.text).replace(/\\P|[\r\n]/g, ' ').trim());
      }
      if (e.type === 'INSERT') {
        const bn = e.name || e.blockName || e.block || e.blockName2 || e.blockName0 || e.block_record_name || '(unnamed)';
        blocks[bn] = (blocks[bn] || 0) + 1;
        if (Object.keys(blocks).length <= 1) console.log('INSERT sample:', JSON.stringify(e).slice(0, 400));
        if (e.attribs && Array.isArray(e.attribs)) {
          for (const a of e.attribs) texts.push((a.tag || a.name || '') + '=' + String(a.value || a.text || '').trim());
        }
      }
      if (e.attributes && typeof e.attributes === 'object') {
        for (const [k, v] of Object.entries(e.attributes)) {
          if (v && k !== 'layer') texts.push(k + '=' + String(v).trim());
        }
      }
    }
    const topBlocks = Object.entries(blocks).sort((a, b) => b[1] - a[1]).slice(0, 12);
    const topLayers = Object.entries(byLayer).sort((a, b) => b[1] - a[1]).slice(0, 8);
    console.log('\n=== ' + f.split('/').pop() + ' | ' + (buf.length / 1048576).toFixed(2) + 'MB | ' + ver + ' | ' + ms + 'ms ===');
    console.log('entities:', ents.length, 'types:', JSON.stringify(byType));
    console.log('layers top:', JSON.stringify(topLayers));
    console.log('blocks top:', JSON.stringify(topBlocks));
    console.log('texts(' + texts.length + ') sample:', JSON.stringify(texts.filter(Boolean).slice(0, 25)));
    console.log('warnings:', (doc.warnings || []).slice(0, 5));
  } catch (e) {
    console.log('\n=== ' + f.split('/').pop() + ' | ' + (buf.length / 1048576).toFixed(2) + 'MB | ' + ver + ' | FAILED after ' + (Date.now() - t0) + 'ms ===');
    console.log('ERR:', e && e.message);
  }
}
