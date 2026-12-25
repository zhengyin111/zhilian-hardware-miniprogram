// cloudfunctions/aiChat/_relations.js —— 产品关联 / 必配关系（v1.6.158）
//
// 目的：把「谁必配谁」做成结构化关系，供「代码校验」与「模型提示」共用同一份数据。
//   · 云端集合 aiRelations：{ scope:'global', name, parentType:'model'|'category'|'series', parent, required:[{role,min,qtyBy}], enabled, updatedAt }
//   · parentType:
//       model     —— 按具体型号（如 RG-NBF7006M）
//       series    —— 按系列前缀（如 RG-NBF7 → 7006/7008 共用同一套必配）
//       category  —— 按类别（如 分光器：所有分光器通用）
//   · required[].role   —— 必配「角色」（机框/引擎/电源/板卡/OLT侧分光模块…），不写死型号
//   · required[].qtyBy  —— fixed（固定 min 个） / slot（按槽位，至少 min） / port（按端口，至少 min）
//   · 本文件在 aiChat 与 aiConfig 两个云函数目录各放一份（云函数不能跨目录 require）。

const RELATIONS_COL = 'aiRelations';
const RELATIONS_MAX = 100;

// 空的：内容由管理员在「产品关联」入口补；代码只消费这里的数据
const BUILTIN_RELATIONS = [];

function normalizeRelation(d) {
  if (!d) return null;
  const parentType = d.parentType === 'series' ? 'series' : (d.parentType === 'category' ? 'category' : 'model');
  const parent = String(d.parent || '').trim();
  if (!parent) return null;
  const reqRaw = Array.isArray(d.required) ? d.required : [];
  const required = reqRaw.map(function (r) {
    if (!r) return null;
    const role = String(r.role || '').trim();
    if (!role) return null;
    const qtyBy = (r.qtyBy === 'slot' || r.qtyBy === 'port' || r.qtyBy === 'perItem') ? r.qtyBy : 'fixed';
    return {
      role: role.slice(0, 20),
      min: Math.max(1, Math.round(Number(r.min) || 1)),
      qtyBy: qtyBy,
      // v1.8.54：数量联动 —— perItem 时必配项数量 = 父项数量 × factor（1:1 同数 / 1:N 每个父配 N 个）
      factor: qtyBy === 'perItem' ? Math.max(1, Math.round(Number(r.factor) || 1)) : 1,
      hint: String(r.hint || '').slice(0, 60)
    };
  }).filter(Boolean);
  return {
    id: d._id || d.id || '',
    scope: d.scope === 'company' ? 'company' : (d.scope === 'personal' ? 'personal' : 'global'),
    // v1.8.54：来源标识（chatAutoRelation = AI 自动识别写入；空 = 人工维护）
    source: String(d.source || '').slice(0, 30),
    name: String(d.name || '').slice(0, 60) || (parent + ' 必配'),
    parentType: parentType,
    parent: parent.slice(0, 60),
    required: required.slice(0, 12),
    enabled: d.enabled !== false,
    updatedAt: d.updatedAt || 0
  };
}

// 生成给模型看的提示块（只含 enabled 的关系）
// v1.8.54：perItem（数量联动）要说人话给模型 —— 「每个父配 N 个」/「数量 1:1 同数」，
//   否则模型只看到「B ≥1」，会回一个 B 完事，导致「3 个分光模块只配了 1 个分光口」。
function formatRelationsBlock(list) {
  const rows = (Array.isArray(list) ? list : []).filter(function (r) { return r && r.enabled !== false && r.required && r.required.length; });
  if (!rows.length) return '';
  return rows.map(function (r) {
    const parentText = (r.parentType === 'category' ? '类别「' : (r.parentType === 'series' ? '系列「' : '型号「')) + r.parent + '」';
    const need = r.required.map(function (x) {
      const by = x.qtyBy === 'slot' ? '（按槽位）' : (x.qtyBy === 'port' ? '（按端口）' : '');
      if (x.qtyBy === 'perItem') {
        const f = Math.max(1, Number(x.factor) || 1);
        return f > 1
          ? (x.role + ' ≥ ' + f + ' ×「' + r.parent + '」数量（每个「' + r.parent + '」配 ' + f + ' 个「' + x.role + '」）')
          : (x.role + ' 数量与「' + r.parent + '」1:1 同数（每个「' + r.parent + '」配 1 个「' + x.role + '」）');
      }
      return (x.role + ' ≥' + x.min + by);
    }).join('、');
    return '- ' + (r.name || r.parent) + '（' + parentText + '）必配：' + need;
  }).join('\n');
}

// v1.8.54：清单「必配关系 + 数量联动」校验（纯函数，无 db 依赖，Node 可 require 做守门）
//   items: [{ model, name, categoryName, qty }]，relations: normalizeRelation 后的数组
//   pickRelText(it): 返回该清单行用于匹配「父/角色」的文本（由调用方拼：model+name+categoryName）
//   → { ok, missing:[{rel, role}], fixups:[{index, from, to, role, parent}] }
//   两类问题：
//     ① 缺必配项：父项在清单里，但某个必需角色一行都没有 → 记 missing（响应里提示）
//     ② 数量不联动：qtyBy='perItem' 的角色行数量 < 父项数量 × factor → 记 fixup，由调用方把数量抬到下限
function checkQuoteRelations(items, relations, pickRelText) {
  const list = Array.isArray(items) ? items : [];
  const rels = (Array.isArray(relations) ? relations : []).filter(function (r) { return r && r.enabled !== false && r.required && r.required.length; });
  const textOf = pickRelText || function (it) {
    const m = (it && it.model) || '';
    return String((it && (it.name || it.categoryName || '')) || '') + ' ' + m;
  };
  const out = { ok: true, missing: [], fixups: [] };
  if (!list.length || !rels.length) return out;
  const S = function (x) { return String(x || ''); };
  rels.forEach(function (rel) {
    const p = S(rel.parent);
    if (!p) return;
    // 父项命中的行（多个都有就取数量最大的那几行一起抬到同一基准）
    const pRows = list.map(function (it, i) { return { it: it, i: i }; }).filter(function (x) { return S(textOf(x.it)).indexOf(p) >= 0; });
    if (!pRows.length) return;
    const base = Math.max.apply(null, pRows.map(function (x) { return Math.max(1, Number(x.it.qty) || 1); }));
    (rel.required || []).forEach(function (rr) {
      const role = S(rr && rr.role);
      if (!role) return;
      // 必配项行：命中角色名；跳过父项行本身（如「分为」父名里含角色名的边缘情况）
      const rRows = list.map(function (it, i) { return { it: it, i: i }; }).filter(function (x) { return pRows.every(function (y) { return y.i !== x.i; }) && S(textOf(x.it)).indexOf(role) >= 0; });
      if (!rRows.length) {
        out.missing.push({ parent: p, role: role, rel: rel.name || '' });
        out.ok = false;
        return;
      }
      if (rr.qtyBy === 'perItem') {
        const f = Math.max(1, Number(rr.factor) || 1);
        // 取该角色所有行合计：不够下限就补到第一行
        const total = rRows.reduce(function (s, x) { return s + Math.max(0, Number(x.it.qty) || 0); }, 0);
        const need = base * f;
        if (total < need) {
          const first = rRows[0];
          const from = Math.max(0, Number(first.it.qty) || 0);
          out.fixups.push({ index: first.i, from: from, to: from + (need - total), role: role, parent: p, need: need });
        }
      }
    });
  });
  if (out.fixups.length) out.ok = false;
  return out;
}

// 读云端关系（enabled 的）；v1.8.48：按「平台 + 本公司 + 本人私有」隔离，不串租户
//   不传 scope 时保持旧行为（全量），供后台管理端使用。
async function loadRelations(db, colName, scope) {
  const col = colName || RELATIONS_COL;
  const s = scope || {};
  const _ = db.command;
  let where = { enabled: true };
  if (s.companyId || s.openid) {
    const ors = [{ scope: 'global' }];
    if (s.companyId) ors.push({ scope: 'company', companyId: String(s.companyId) });
    if (s.openid) ors.push({ scope: 'personal', _openid: String(s.openid) });
    where = _.and([{ enabled: true }, _.or(ors)]);
  }
  try {
    const r = await db.collection(col).where(where).limit(RELATIONS_MAX).get();
    const rows = (r.data || []).map(normalizeRelation).filter(Boolean);
    if (rows.length) return { relations: rows, fromDb: true, total: rows.length };
  } catch (e) { /* 集合不存在等 → 回退内置 */ }
  return { relations: BUILTIN_RELATIONS.map(normalizeRelation).filter(Boolean), fromDb: false, total: BUILTIN_RELATIONS.length };
}

module.exports = {
  RELATIONS_COL: RELATIONS_COL,
  RELATIONS_MAX: RELATIONS_MAX,
  BUILTIN_RELATIONS: BUILTIN_RELATIONS,
  normalizeRelation: normalizeRelation,
  formatRelationsBlock: formatRelationsBlock,
  checkQuoteRelations: checkQuoteRelations,
  loadRelations: loadRelations
};
