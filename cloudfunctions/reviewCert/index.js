// cloudfunctions/reviewCert/index.js
// 工程商认证审核回写。仅管理员可调用（管理员在「客户管理 → 待认证」点通过/驳回）。
//
// decision:
//   'approve' → certApply.status='approved' + 写入管理员在审核面板里选的**身份**（role / 品牌 / 库存）。
//               身份三档：visitor=访客（零售价）、wholesaler=工程商（成本价）、dealer=经销商（成本价 + 按品牌经销价）。
//               不传 role 时沿用旧口径 wholesaler（兼容老前端 / 老调用）。
//               这是认证的核心价值：用户提交后只有管理员点「通过」才能真正拿到工程商价。
//   'reject'  → certApply.status='rejected'（仅标记，不降级、不开权限）。
//
// 落库铁律（与 adminSetPerm 同源，别各写一套）：
//   1. 用户文档可能只有 `_openid` 或只有业务字段 `openid` —— 两条主键都要查；
//   2. `stats.updated` 是 nModified（值没变就是 0），**不能当失败**；判据是「写后回读的目标状态」；
//   3. 回读用 doc(_id)（确定性最高）；回读不符再退到两种 where 写法；
//   4. 任何异常收敛为中文 errMsg，绝不把裸异常抛给前端。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 诊断版本号：报错文案里带上它，能一眼确认云端跑的是哪一版
const BUILD = 'v1.6.0-cert-sheet';

const CERT_ROLES = ['visitor', 'wholesaler', 'dealer'];

function msgOf(e) {
  return String((e && (e.errMsg || e.message)) || e || '');
}

// 品牌数组签名：顺序不同不算不同（同 adminSetPerm.brandSig 口径）
function brandSig(arr) {
  return (Array.isArray(arr) ? arr : []).map(function (x) { return String(x); }).filter(Boolean).sort().join('|');
}

// 身份 → pricesAuthorized。三档是**互斥**的：选了访客就不该残留品牌，选了经销商就必须有品牌。
function paOf(role, brands, showStock) {
  const st = !!showStock;
  if (role === 'dealer') return { wholesale: true, dealer: true, dealerBrands: brands.slice(), showStock: st };
  if (role === 'wholesaler') return { wholesale: true, dealer: false, dealerBrands: [], showStock: st };
  return { wholesale: false, dealer: false, dealerBrands: [], showStock: st };
}

function permBrief(u) {
  if (!u) return '缺失';
  const a = u.pricesAuthorized || {};
  return 'role=' + (u.role || '-') + ' wh=' + (a.wholesale ? 1 : 0) +
    ' dl=' + (a.dealer ? 1 : 0) + ' st=' + (a.showStock ? 1 : 0) +
    ' br=' + (brandSig(a.dealerBrands) || '空');
}

// 目标状态是否已达成（唯一判据）
function isSamePerm(u, wantRole, wantPa) {
  if (!u) return false;
  if (String(u.role || 'visitor') !== String(wantRole || 'visitor')) return false;
  const a = u.pricesAuthorized || {};
  const b = function (x) { return x ? 1 : 0; };
  if (b(a.wholesale) !== b(wantPa.wholesale)) return false;
  if (b(a.dealer) !== b(wantPa.dealer)) return false;
  if (b(a.showStock) !== b(wantPa.showStock)) return false;
  return brandSig(a.dealerBrands) === brandSig(wantPa.dealerBrands);
}

// 双主键查找：系统 _openid 优先，退业务字段 openid
async function findUser(col, openid) {
  try {
    const r = await col.where({ _openid: openid }).get();
    if ((r.data || []).length) return r.data[0];
  } catch (e) { /* 继续兜底 */ }
  try {
    const r = await col.where({ openid: openid }).get();
    if ((r.data || []).length) return r.data[0];
  } catch (e) { /* 查不到就是查不到 */ }
  return null;
}

async function readBack(col, id, openid) {
  if (id) {
    try {
      const r = await col.doc(id).get();
      const d = r && r.data;
      if (d && !Array.isArray(d)) return d;
    } catch (e) { /* 继续兜底 */ }
  }
  return findUser(col, openid);
}

// 公司管理员（v1.5.99）：本人是某公司创建者，或被创建者列入该公司 admins 名单。
// 只放通管理后台（订单/商品/客户/ERP 对接），不改定价档位；dbClean 等系统级功能不放通。
async function isCompanyAdminOpenid(openid) {
  if (!openid) return false;
  try {
    const a = await db.collection('customers').where({ ownerOpenid: openid }).limit(1).get();
    if ((a.data || []).length > 0) return true;
    const b = await db.collection('customers').where({ admins: openid }).limit(1).get();
    return (b.data || []).length > 0;
  } catch (e) { return false; }
}
exports.main = async (event) => {
  try {
    const { OPENID } = cloud.getWXContext();

    // 仅管理员可审核
    const me = await findUser(db.collection('users'), OPENID);
    if (!me || (me.role !== 'admin' && !(await isCompanyAdminOpenid(OPENID)))) {
      return { success: false, errMsg: '无权限：仅管理员可审核工程商认证' };
    }

    const openid = String((event && event.openid) || '').trim();
    const decision = String((event && event.decision) || '').trim();
    if (!openid) return { success: false, errMsg: '缺少待审核用户的 openid' };
    if (decision !== 'approve' && decision !== 'reject') {
      return { success: false, errMsg: 'decision 必须是 approve 或 reject' };
    }

    // ── 身份参数（仅 approve 有意义）─────────────────────────────────
    // 不传 role = 老口径「工程商 + 成本价」，保证旧前端 / 旧调用行为不变。
    const role = String((event && event.role) || 'wholesaler').trim();
    if (CERT_ROLES.indexOf(role) < 0) {
      return { success: false, errMsg: '角色不合法：只能是 visitor / wholesaler / dealer' };
    }
    const rawBrands = Array.isArray(event && event.dealerBrands) ? event.dealerBrands : [];
    const brands = [];
    rawBrands.forEach(function (b) {
      const s = String(b == null ? '' : b).trim();
      if (s && brands.indexOf(s) < 0 && brands.length < 60) brands.push(s);
    });
    if (role === 'dealer' && !brands.length) {
      // 经销商必须至少放通一个品牌：不给品牌却写成 dealer，login 的角色兜底会补齐**全部品牌**
      // （等于白送全品牌经销价）。这里直接拒绝，而不是静默降级 —— 管理员要看到自己选错了。
      return { success: false, errMsg: '经销商必须至少选择一个品牌；只给成本价请选「工程商」' };
    }
    const showStock = !!(event && event.showStock);

    const col = db.collection('users');
    const doc = await findUser(col, openid);
    if (!doc) return { success: false, errMsg: '找不到该用户的档案（可能尚未注册）' };

    // 先取现有 certApply，避免把 status 之外的字段冲掉
    const prevCert = (doc.certApply && typeof doc.certApply === 'object') ? doc.certApply : {};
    const now = Date.now();
    const reviewedAt = db.serverDate();
    const certApply = Object.assign({}, prevCert, {
      status: decision === 'approve' ? 'approved' : 'rejected',
      reviewedAt: now,
      reviewedBy: OPENID
    });

    // 管理员账号永不被这个接口降级（他本来三档全通）：认证只落 certApply，权限字段一个字都不碰
    const isAdminDoc = doc.role === 'admin';
    const wantRole = isAdminDoc ? 'admin' : role;
    const wantPa = isAdminDoc ? Object.assign({}, doc.pricesAuthorized || {}) : paOf(role, brands, showStock);

    const setData = { certApply: _.set(certApply), updatedAt: reviewedAt };
    if (decision === 'approve' && !isAdminDoc) {
      setData.role = _.set(wantRole);
      setData.pricesAuthorized = _.set(wantPa);
    }

    // ── 写入：doc(_id) 为主，两条 where 兜底 ──────────────────────────
    const tried = [];
    const tryWrite = async function (fn, label) {
      try {
        const st = await fn();
        const n = (st && st.stats && st.stats.updated) || 0;
        tried.push(label + '=' + n);
        return !!n;
      } catch (e) {
        tried.push(label + '!' + msgOf(e));
        return false;
      }
    };

    if (doc._id) {
      await tryWrite(function () { return col.doc(doc._id).update({ data: setData }); }, 'doc');
    } else {
      await tryWrite(function () { return col.where({ _openid: openid }).update({ data: setData }); }, 'wOpenid');
      await tryWrite(function () { return col.where({ openid: openid }).update({ data: setData }); }, 'wField');
    }

    // ── 判据：回读目标状态（不看 stats.updated，nModified=0 只是「值没变」）──
    let back = await readBack(col, doc._id, openid);
    let landedStatus = back && back.certApply && back.certApply.status;
    const permOk = decision !== 'approve' || isSamePerm(back, wantRole, wantPa);

    if (landedStatus !== certApply.status || !permOk) {
      // 第一条路没写成（极少数文档只有另一种主键可写）：补两条 where 再判一次
      if (doc._id) {
        await tryWrite(function () { return col.where({ _openid: openid }).update({ data: setData }); }, 'wOpenid');
        await tryWrite(function () { return col.where({ openid: openid }).update({ data: setData }); }, 'wField');
      }
      back = await readBack(col, doc._id, openid);
      landedStatus = back && back.certApply && back.certApply.status;
    }

    if (landedStatus !== certApply.status) {
      return {
        success: false,
        errMsg: '审核回写失败[' + BUILD + ']：认证状态未落库（' + tried.join(' ') + '）。请重试；持续失败请截图发给技术'
      };
    }
    if (decision === 'approve' && !isSamePerm(back, wantRole, wantPa)) {
      return {
        success: false,
        errMsg: '认证已记录，但身份写入不完整[' + BUILD + '] 回读[' + permBrief(back) + '] 目标[' +
          permBrief({ role: wantRole, pricesAuthorized: wantPa }) + ']。请重试'
      };
    }

    // ── 公司成员提醒：成员权限以公司主账号为准，这里的设置可能被一次对账覆盖 ──
    // 不拦、只告警：认证场景绝大多数是**主账号自己**认证，成员场景要让管理员知情。
    let warn = '';
    try {
      const cs = await db.collection('customers').where({ members: openid }).limit(5).get();
      const comp = (cs.data || []).filter(function (c) {
        return c && (c.ownerOpenid || c.linkedOpenid) && (c.ownerOpenid || c.linkedOpenid) !== openid;
      })[0];
      if (comp) {
        warn = '该账号是「' + (comp.company || comp.alias || '某公司') +
          '」的成员（不是主账号）：成员权限会随公司主账号对齐，主账号档位不同时，本次设置可能在一次对账后被覆盖。';
      }
    } catch (e) { /* 提醒失败不影响审核结果 */ }

    return {
      success: true, build: BUILD, decision: decision,
      role: back.role, dealerBrands: (back.pricesAuthorized && back.pricesAuthorized.dealerBrands) || [],
      showStock: !!(back.pricesAuthorized && back.pricesAuthorized.showStock),
      warn: warn
    };
  } catch (e) {
    return { success: false, errMsg: '审核失败：' + msgOf(e) };
  }
};
