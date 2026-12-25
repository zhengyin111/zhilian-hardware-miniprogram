// cloudfunctions/aiChat/_revoke.js —— v1.8.51 AI 自动增减知识板块
//
// 口径（用户拍板）：所有知识板块 AI 都应能自动增、自动减，
//   唯一保留超管审核的是「沉淀审阅」(aiKbPending)。
// 本模块负责「自动减」：识别撤销/作废/不再类指令，按身份范围停用或撤回对应条目。
//   · aiRules / aiRelations → enabled:false（不物理删，可恢复）
//   · aiLearnMem / aiMemoryLong → status:'ignored' / 'superseded'（撤回，不再注入）
//   · aiSynonyms / aiKnowledge(AI 自动来源) → remove（仅 AI 自写条目，人工资料不动）
//   · aiKbPending 不在此列 —— 沉淀审阅继续由超管决定采用/丢弃
const GROWTH = require('./_growth');

const REVOKE_HEAD_RE = /^(请|帮我|麻烦)?(把|将)?(取消|撤销|作废|删除|移除|停用|关掉|撤掉|去掉|不再|以后不|往后不|今后不|别再|不用再|不要再用|不用按|别按)/;
const REVOKE_TARGET_RE = /(规则|口径|偏好|关联|必配|配套|联动|同数量|数量联动|记忆|同义|叫法|别名|名称|说法|叫做|叫|知识|沉淀|条目|这条)/;
const REVOKE_QUOTE_RE = /(配单|清单|报价|给我配|帮我配|出个|列一下|几台|多少台|推荐.*型号|换个型号)/;
const AI_KB_SOURCE_RE = /(auto|learn|train|chat|correction|沉淀|自动|aiqty)/i;

function parseRevokeIntent(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 220) return null;
  if (!REVOKE_HEAD_RE.test(s) || !REVOKE_TARGET_RE.test(s)) return null;
  if (REVOKE_QUOTE_RE.test(s)) return null;
  return {
    text: s,
    norm: GROWTH.normText(s),
    targets: {
      rules: /规则|口径|偏好|以后不|不再|别再|不用按/.test(s),
      relations: /关联|必配|配套|同数量|联动/.test(s),
      qtyLinks: /数量|联动|同数量|一比一|1:1/.test(s),
      memory: /记忆|偏好|以后|默认|不再|别再/.test(s),
      synonyms: /同义|叫法|别名|也叫/.test(s),
      knowledge: /知识|沉淀|条目|资料|这条/.test(s)
    }
  };
}

function allowScope(d, meta) {
  const m = meta || {};
  const sc = (d && d.scope) || 'global';
  if (sc === 'personal') return !!(m.openid) && d._openid === m.openid;
  if (sc === 'company') return !!(m.companyId) && d.companyId === m.companyId;
  return true;
}

function sim(a, b) { return GROWTH.textSim(String(a || ''), String(b || '')); }

// 执行自动撤回；返回 { revoked:[{kind,id,title,action}], summary }
async function applyRevoke(db, _, text, meta) {
  const intent = typeof text === 'object' && text && text.norm ? text : parseRevokeIntent(text);
  const out = [];
  if (!intent) return { revoked: out, summary: '' };
  const t = intent.targets;
  const now = Date.now();
  const push = function (kind, id, title, action) { out.push({ kind: kind, id: id, title: String(title || '').slice(0, 80), action: action }); };

  // ① 配单规则库（aiRules）—— 停用命中条目
  if (t.rules) {
    try {
      const r = await db.collection('aiRules').where({ enabled: true }).limit(100).get();
      for (let i = 0; i < (r.data || []).length; i++) {
        const d = r.data[i];
        if (!allowScope(d, meta)) continue;
        const title = String(d.title || ''), content = String(d.content || '');
        if (sim(intent.text, title + ' ' + content) >= 0.28 || (title.length >= 4 && intent.norm.indexOf(GROWTH.normText(title)) >= 0)) {
          await db.collection('aiRules').doc(d._id).update({ data: { enabled: false, disabledBy: 'aiAutoRevoke', updatedAt: now } });
          push('rules', d._id, title || content, '停用');
        }
      }
    } catch (e) {}
  }

  // ② 产品关联库（aiRelations）—— 停用命中关系
  if (t.relations) {
    try {
      const r = await db.collection('aiRelations').where({ enabled: true }).limit(100).get();
      for (let i = 0; i < (r.data || []).length; i++) {
        const d = r.data[i];
        if (!allowScope(d, meta)) continue;
        const words = [String(d.parent || '')].concat((Array.isArray(d.required) ? d.required : []).map(function (x) { return String(x && x.role || ''); })).filter(function (w) { return w.length >= 2; });
        const hit = words.some(function (w) { return intent.norm.indexOf(GROWTH.normText(w)) >= 0; });
        if (hit || sim(intent.text, String(d.name || '')) >= 0.5) {
          await db.collection('aiRelations').doc(d._id).update({ data: { enabled: false, disabledBy: 'aiAutoRevoke', updatedAt: now } });
          push('relations', d._id, d.name || d.parent, '停用');
        }
      }
    } catch (e) {}
  }

  // ③ 数量联动记忆（aiLearnMem）—— 撤回同数量约束
  if (t.qtyLinks) {
    try {
      const r = await db.collection('aiLearnMem').where({ kind: 'qtyLink', status: 'approved' }).limit(50).get();
      for (let i = 0; i < (r.data || []).length; i++) {
        const d = r.data[i];
        if (!allowScope(d, meta)) continue;
        const a = GROWTH.normText(d.a || ''), b = GROWTH.normText(d.b || '');
        if (a && b && intent.norm.indexOf(a) >= 0 && intent.norm.indexOf(b) >= 0) {
          await db.collection('aiLearnMem').doc(d._id).update({ data: { status: 'ignored', updatedAt: now } });
          push('qtyLink', d._id, (d.a || '') + ' 与 ' + (d.b || ''), '撤回');
        }
      }
    } catch (e) {}
  }

  // ④ 长期记忆（aiMemoryLong）—— 仅本人，语义相近标 superseded
  if (t.memory && meta && meta.openid) {
    try {
      const r = await db.collection('aiMemoryLong').where({ _openid: String(meta.openid), status: 'approved' }).limit(60).get();
      for (let i = 0; i < (r.data || []).length; i++) {
        const d = r.data[i];
        if (sim(intent.text, d.text || '') >= 0.3) {
          await db.collection('aiMemoryLong').doc(d._id).update({ data: { status: 'superseded', updatedAt: now } });
          push('memory', d._id, d.text, '撤回');
        }
      }
    } catch (e) {}
  }

  // ⑤ 同义词（aiSynonyms）—— 仅 AI 自动来源
  if (t.synonyms) {
    try {
      const r = await db.collection('aiSynonyms').limit(100).get();
      for (let i = 0; i < (r.data || []).length; i++) {
        const d = r.data[i];
        if (d.source && d.source !== 'auto') continue;
        const terms = [String(d.term || '')].concat(Array.isArray(d.group) ? d.group : []).map(GROWTH.normText).filter(Boolean);
        if (terms.some(function (w) { return w.length >= 2 && intent.norm.indexOf(w) >= 0; })) {
          await db.collection('aiSynonyms').doc(d._id).remove();
          push('synonyms', d._id, d.term, '删除');
        }
      }
    } catch (e) {}
  }

  // ⑥ 知识库条目（aiKnowledge）—— 仅 AI 自动来源，人工上传资料不动
  if (t.knowledge) {
    try {
      const r = await db.collection('aiKnowledge').limit(200).get();
      for (let i = 0; i < (r.data || []).length; i++) {
        const d = r.data[i];
        if (!allowScope(d, meta)) continue;
        const src = String(d.source || '');
        const tags = (Array.isArray(d.tags) ? d.tags : []).join(',');
        if (!AI_KB_SOURCE_RE.test(src) && !/训练沉淀|AI 学习|AI自动/.test(tags)) continue;
        if (sim(intent.text, d.title || '') >= 0.55) {
          await db.collection('aiKnowledge').doc(d._id).remove();
          push('knowledge', d._id, d.title, '删除');
        }
      }
    } catch (e) {}
  }

  const summary = out.length ? ('已自动撤回 / 停用 ' + out.length + ' 条：' + out.map(function (x) { return x.kind + '(' + x.title + ')'; }).slice(0, 5).join('、')) : '';
  return { revoked: out, summary: summary };
}

module.exports = {
  parseRevokeIntent: parseRevokeIntent,
  applyRevoke: applyRevoke,
  REVOKE_HEAD_RE: REVOKE_HEAD_RE,
  REVOKE_TARGET_RE: REVOKE_TARGET_RE
};
