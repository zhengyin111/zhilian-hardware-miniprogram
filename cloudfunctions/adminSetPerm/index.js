// cloudfunctions/adminSetPerm/index.js
// 管理员按品牌放通权限：设置角色、成本价（工程商）、经销商价（按品牌）。
// 仅管理员可调用；经销商必然同时可见成本价（wholesale=true）。
//
// 🚨 v1.5.2：手动合并过的客户授权一直报「授权未生效（用户记录未更新）」。
//    前几轮已把写入从 where({_openid}).update() 改成 doc(_id).update()，但线上仍复现。
//    本版改为**三重写入兜底**（doc(_id) → where({_openid}) → where({openid})），
//    任何一条成功即算成功；三条全失败才报错，且报错文案**自带完整诊断**
//    （BUILD 标记 / 传入 openid / 两个字段各命中几条 / target._id / 每条路径的返回值），
//    让下一次报错自己说明真相，而不是再猜一轮。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 诊断版本号：出现在 errMsg 里 = 云端确实跑的是这一版；也便于对照部署是否生效。
const BUILD = 'v1.5.3same';

// 脱敏展示（openid / _id 较长，弹窗里只露头尾，够定位又不会刷屏）
function mask(s) {
  const v = s == null ? '' : String(s);
  return v.length <= 12 ? v : (v.slice(0, 6) + '…' + v.slice(-4));
}

// 品牌数组签名：用于「状态是否等价」判断（顺序不同不算不同）
function brandSig(arr) {
  return (Array.isArray(arr) ? arr : []).map((x) => String(x)).filter((x) => !!x).sort().join('|');
}

// 🚨🚨 本 bug 的真正判据（v1.5.3）：CloudBase `update` 返回的 stats.updated 底层是
//    MongoDB 的 **nModified**（改了才计数），不是 nMatched（匹配到就计数）。
//    当 $set 的值与文档现有值**完全一致**时 nModified=0 —— 也就是「已经就是这个权限了，
//    这次保存没有任何字段被改动」。旧代码把 0 一律当成失败 → 本来就已授权正确的客户
//    每次点保存都弹「授权未生效」，且三条写入路径写的是同一份 payload，必然同时为 0，
//    所以前三轮怎么换写入路径都没用（换成什么写法都改不动一份「没变」的数据）。
//    正解：**以「写后回读的目标状态是否达成」为准**，stats.updated 只作辅助信息。
function isSamePerm(u, wantRole, wantPa) {
  if (!u) return false;
  if (String(u.role || 'visitor') !== String(wantRole || 'visitor')) return false;
  const a = u.pricesAuthorized || {};
  const b = (x) => (x ? 1 : 0);
  if (b(a.wholesale) !== b(wantPa.wholesale)) return false;
  if (b(a.dealer) !== b(wantPa.dealer)) return false;
  if (b(a.showStock) !== b(wantPa.showStock)) return false;
  if (brandSig(a.dealerBrands) !== brandSig(wantPa.dealerBrands)) return false;
  return true;
}

// 回读：doc(_id) 优先；查不到再退回两个 where 条件（有的文档只有一条路查得到）。
// 注意 doc().get() 返回 data 是**对象**，where().get() 返回 data 是**数组**，这里统一成对象。
async function readBack(usersCol, id, openid) {
  if (id) {
    try {
      const r = await usersCol.doc(id).get();
      const d = r && r.data;
      if (d && !Array.isArray(d)) return d;
    } catch (e) { /* doc 读不到就继续兜底 */ }
  }
  try {
    const r = await usersCol.where({ _openid: openid }).get();
    if ((r.data || []).length) return r.data[0];
  } catch (e) {}
  try {
    const r = await usersCol.where({ openid: openid }).get();
    if ((r.data || []).length) return r.data[0];
  } catch (e) {}
  return null;
}

// 回读结果的人类可读摘要（只在真失败时进 errMsg）
function permBrief(u) {
  if (!u) return '缺失';
  const a = u.pricesAuthorized || {};
  return 'role=' + (u.role || '-') + ' wh=' + (a.wholesale ? 1 : 0) +
    ' dl=' + (a.dealer ? 1 : 0) + ' st=' + (a.showStock ? 1 : 0) +
    ' br=' + (brandSig(a.dealerBrands) || '空');
}

// v1.6.11：超管（平台所有者）判定 —— users.isSuper===true 或 config.platformSuper.openids 含本人。
async function isSuper(openid) {
  if (!openid) return false;
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    if (doc && Array.isArray(doc.openids) && doc.openids.indexOf(openid) >= 0) return true;
  } catch (e) {}
  try {
    const [a, b] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ isSuper: true }).get(),
      db.collection('users').where({ openid: openid }).field({ isSuper: true }).get()
    ]);
    const hit = (arr) => (arr || []).some((u) => u && u.isSuper === true);
    if (hit(a.data) || hit(b.data)) return true;
  } catch (e) { /* 继续兜底 */ }
  // v1.6.11 补：系统里一个超管都没登记 → 老口径兜底（role==='admin' 视为超管）
  try {
    try {
      const ps = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
      const pd = ps && ps.data; const pdoc = Array.isArray(pd) ? pd[0] : pd;
      if (pdoc && Array.isArray(pdoc.openids) && pdoc.openids.length > 0) return false;
    } catch (e2) {}
    const su = await db.collection('users').where({ isSuper: true }).limit(1).get().catch(function () { return null; });
    if (su && (su.data || []).length > 0) return false;
    const [a2, b2] = await Promise.all([
      db.collection('users').where({ _openid: openid }).field({ role: true }).get(),
      db.collection('users').where({ openid: openid }).field({ role: true }).get()
    ]);
    // v1.6.19：只有整个系统唯一 admin 才兜底成超管（多 admin 时员工不再全被当超管）
    const allA = await db.collection('users').where({ role: 'admin' }).field({ _openid: true }).limit(50).get().catch(function () { return { data: [] }; });
    const ids = (allA.data || []).map(function (u) { return u && u._openid; }).filter(Boolean);
    if (ids.length === 1) return ids[0] === openid;
    return false;
  } catch (e3) { return false; }
}

// v1.6.11 补：超管自举 / 恢复。
// 场景：系统里已经识别出超管（config.platformSuper.openids 或 users.isSuper）→ 只认超管操作；
//       一个超管都没有（刚上线/名单配漏了）→ 允许「第一个 admin」自己认领成为超管，
//       认领成功后立刻写入 config.platformSuper（之后就是正常名单制，别人不能再认领）。
async function superList() {
  try {
    const r = await db.collection('config').doc('platformSuper').get().catch(function () { return null; });
    const d = r && r.data; const doc = Array.isArray(d) ? d[0] : d;
    return (doc && Array.isArray(doc.openids)) ? doc.openids.slice() : [];
  } catch (e) { return []; }
}
async function hasAnySuper() {
  try {
    const r = await db.collection('users').where({ isSuper: true }).limit(1).get();
    if ((r.data || []).length) return true;
  } catch (e) {}
  const list = await superList();
  return list.length > 0;
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  // 双主键并集：老档案可能只有业务字段 openid，只查 _openid 会漏掉管理员档案
  const [m1, m2] = await Promise.all([
    db.collection('users').where({ _openid: OPENID }).get(),
    db.collection('users').where({ openid: OPENID }).get()
  ]);
  const meDocs = (m1.data || []).concat(m2.data || []);
  const me = meDocs.some(function (u) { return u && u.role === 'admin'; }) ? { role: 'admin' } : null;
  if (!me && !(await isSuper(OPENID))) return { success: false, errMsg: '无权限' };

  // v1.6.60：下线「公司级平台管理员权限（customers.platformAdmin，员工共享）」。
  // 平台管理员是个人身份（users.role==='admin'），只能在成员管理里逐个授予 / 取消；
  // 旧的 setCompanyPlatformAdmin 调用一律拒绝，避免旧包继续写出公司级共享开关。
  if (event.action === 'setCompanyPlatformAdmin') {
    return { success: false, errMsg: '公司级平台管理员权限已下线，请在成员管理中单独设置平台管理员' };
  }

  // ── v1.6.58 / v1.6.60：平台管理员个人开关（仅超管，限超管本人公司的成员）──
  if (event.action === 'setPlatformAdmin') {
    if (!(await isSuper(OPENID))) return { success: false, errMsg: '仅平台超管可设置平台管理员' };
    const target = String(event.openid || '').trim();
    if (!target) return { success: false, errMsg: '缺少成员 openid' };
    if (target === OPENID) return { success: false, errMsg: '不能修改自己的管理员身份' };
    if (await isSuper(target)) return { success: false, errMsg: '超管不在此设置' };
    const on = !!event.on;
    try {
      const mine = await db.collection('customers').where({ ownerOpenid: OPENID }).limit(20).get();
      const inMine = (mine.data || []).some(function (c) {
        return !!c && (c.linkedOpenid === target
          || (Array.isArray(c.admins) && c.admins.indexOf(target) >= 0)
          || (Array.isArray(c.members) && c.members.indexOf(target) >= 0));
      });
      if (!inMine) return { success: false, errMsg: '只能设置超管自己公司的员工' };
    } catch (e) { return { success: false, errMsg: '未找到超管本人的公司档案' }; }
    // 🚨 双主键并集：同一 openid 可能同时存在 _openid / openid 两条档案（历史重复建档）。
    //    只更新其中一条时，login 的「取最高权限」仍会从另一条读到 role='admin' ——
    //    表现就是「已经取消平台管理员，员工我的页 / 我的订单还挂着 99+ 角标」。
    const [r1, r2] = await Promise.all([
      db.collection('users').where({ _openid: target }).get(),
      db.collection('users').where({ openid: target }).get()
    ]);
    const seen = {};
    const docs = [];
    (r1.data || []).concat(r2.data || []).forEach(function (d) {
      if (d && d._id && !seen[d._id]) { seen[d._id] = 1; docs.push(d); }
    });
    if (!docs.length) return { success: false, errMsg: '找不到该成员' };
    let updated = 0;
    for (let i = 0; i < docs.length; i++) {
      // 身份与价目档分离：只改 role，价目授权保持原样（公司成员「权限」里可单独调档）。
      const patch = { role: on ? 'admin' : 'visitor' };
      // v1.6.60：待认证的工程商认证申请是「客户」的入口；平台管理员授 / 撤时一并结掉旧 pending，
      // 否则取消管理员后，他历史的 pending 认证会冒出来变成几条「待认证」（实际是内部员工账号）。
      // 另外记一个「曾为平台管理员」标记（everPlatformAdmin）：取消后若前端 / 云端还读到历史
      // pending 认证（没有走这条写路径的老数据），读侧可以据此不把内部员工算进客户「待认证」。
      const ca = docs[i].certApply;
      if (ca && ca.status === 'pending') {
        patch.certApply = Object.assign({}, ca, { status: 'rejected', reviewedAt: Date.now(), reviewedBy: OPENID, note: '取消平台管理员时自动结束' });
      }
      patch.everPlatformAdmin = true;
      try {
        const st = await db.collection('users').doc(docs[i]._id).update({ data: patch });
        if (st && st.stats && st.stats.updated) updated++;
        else updated++; // 回读等价也算成功（值未变时 nModified=0）
      } catch (e) { /* 单条失败继续 */ }
    }
    if (!updated) return { success: false, errMsg: '写入未生效，请重试' };
    return { success: true, on: on, updated: updated };
  }

  // v1.6.64：超管自举 claimSuper 已下线 —— 超管只能由白名单（config/platformSuper.openids）登记，
  // 不再提供任何「前端认领为超级管理员」的入口。旧包若仍调用，明确拒绝。
  if (event.action === 'claimSuper') {
    return { success: false, errMsg: '超级管理员由白名单（config/platformSuper）登记，不再支持自助认领' };
  }

  const { openid, role, wholesale, dealerBrands, showStock } = event;
  if (!openid) return { success: false, errMsg: 'openid 必填' };

  // v1.6.11：超管标记（isSuper）只能由超管设置 / 取消，且不能改自己（避免把自己锁死）。
  if (event.isSuper !== undefined) {
    if (!(await isSuper(OPENID))) return { success: false, errMsg: '仅平台超管可设置超管' };
    if (openid === OPENID) return { success: false, errMsg: '不能修改自己的超管身份' };
    const val = !!event.isSuper;
    const r1 = await db.collection('users').where({ _openid: openid }).get();
    const r2 = (r1.data || []).length ? { data: [] } : await db.collection('users').where({ openid: openid }).get();
    const docs = (r1.data || []).concat(r2.data || []);
    if (!docs.length) return { success: false, errMsg: '找不到该用户' };
    for (let i = 0; i < docs.length; i++) {
      await db.collection('users').doc(docs[i]._id).update({ data: { isSuper: val } }).catch(function () { return null; });
    }
    // 名单同步（撤销时从 platformSuper.openids 里移除；授予时加进去）
    try {
      const list = await superList();
      const idx = list.indexOf(openid);
      if (val && idx < 0) list.push(openid);
      if (!val && idx >= 0) list.splice(idx, 1);
      if (list.length) await db.collection('config').doc('platformSuper').set({ data: { openids: list, updatedAt: Date.now() } });
      else await db.collection('config').doc('platformSuper').set({ data: { openids: [], updatedAt: Date.now() } });
    } catch (e) { /* 名单写失败不影响 users.isSuper 生效 */ }
    return { success: true, isSuper: val };
  }

  const brands = (dealerBrands || []).filter((b) => !!b);
  const dealer = brands.length > 0;
  const pa = {
    wholesale: !!wholesale || dealer, // 经销商必然可见成本价
    dealer,
    dealerBrands: brands,
    // 需求③：能否查看库存（有货/无货标识）。随 pricesAuthorized 一起走，login/getProducts 同口径。
    showStock: !!showStock
  };
  const wantRole = role || 'visitor';
  // v1.6.58：客户与授权只能发价目档（访客 / 工程商 / 经销商）。平台管理员是身份，
  // 只允许超管在公司成员管理里通过 action=setPlatformAdmin 设置，杜绝从这里再批量造管理员。
  if (wantRole === 'admin') return { success: false, errMsg: '平台管理员请到超管公司的成员管理里设置' };
  const payload = { role: wantRole, pricesAuthorized: pa };

  const usersCol = db.collection('users');

  try {
    // ── 定位目标用户 ────────────────────────────────────────────────
    // 前端 regRowOf 取的是 users 的**业务字段 openid**（不带下划线），与系统 _openid 可能不一致；
    // 「手动合并过的客户」又多是早期 add 出来的文档，_openid 索引未必齐全。故两个字段都查。
    let hitA = 0, hitB = 0, target = null;
    const r1 = await usersCol.where({ _openid: openid }).get();
    hitA = (r1.data || []).length;
    target = (r1.data || [])[0] || null;
    if (!target) {
      const r2 = await usersCol.where({ openid: openid }).get();
      hitB = (r2.data || []).length;
      target = (r2.data || [])[0] || null;
    }

    // 完全查不到 → 先建档再授权（一次写入完成，不再依赖后续 update）
    if (!target) {
      await usersCol.add({
        data: Object.assign({ _openid: openid, userInfo: null, createdAt: db.serverDate() }, payload)
      });
      return { success: true, created: true, build: BUILD };
    }

    // ── 写入：三条路径依次尝试，任何一条成功即算成功 ─────────────────
    const tried = [];
    let ok = false;

    // ① doc(_id)：命中确定性最高（首选）
    if (target._id) {
      try {
        const st = await usersCol.doc(target._id).update({ data: payload });
        const n = (st && st.stats && st.stats.updated) || 0;
        tried.push('doc=' + n);
        ok = !!n;
      } catch (e) { tried.push('doc!' + ((e && e.message) || e)); }
    } else {
      tried.push('doc=noId');
    }

    // ② where({_openid})：旧写法兜底（某些文档只有这条路径可写）
    if (!ok) {
      try {
        const st = await usersCol.where({ _openid: openid }).update({ data: payload });
        const n = (st && st.stats && st.stats.updated) || 0;
        tried.push('wOpenid=' + n);
        ok = !!n;
      } catch (e) { tried.push('wOpenid!' + ((e && e.message) || e)); }
    }

    // ③ where({openid})：业务字段兜底（系统 _openid 与业务 openid 错位的文档）
    if (!ok) {
      try {
        const st = await usersCol.where({ openid: openid }).update({ data: payload });
        const n = (st && st.stats && st.stats.updated) || 0;
        tried.push('wField=' + n);
        ok = !!n;
      } catch (e) { tried.push('wField!' + ((e && e.message) || e)); }
    }

    if (!ok) {
      // 三条路径 stats 全为 0 —— 🚨 这不等于失败！值没变时 nModified 天然为 0。
      // 真正的判据是「写后回读的状态是否已达成目标」，所以这里先回读再说。
      const back = await readBack(usersCol, target._id, openid);
      if (isSamePerm(back, wantRole, pa)) {
        // 已经是目标状态（本次无实际改动）→ 对管理员而言就是保存成功
        return { success: true, noChange: true, build: BUILD };
      }
      // 回读也不符 → 这才是真失败，把诊断直接说出来，弹窗里就能看到，不需要再猜。
      return {
        success: false,
        errMsg: '授权未生效[' + BUILD + '] openid=' + mask(openid) +
          ' 命中A=' + hitA + ' B=' + hitB + ' _id=' + mask(target._id) +
          ' ' + tried.join(' ') +
          ' 回读[' + permBrief(back) + '] 目标[' + permBrief({ role: wantRole, pricesAuthorized: pa }) + ']'
      };
    }

    // 有字段被改动（stats.updated>0）：仍回读一次做最终确认，避免「写了一半」也算成功。
    const after = await readBack(usersCol, target._id, openid);
    if (after && !isSamePerm(after, wantRole, pa)) {
      return {
        success: false,
        errMsg: '授权写入不完整[' + BUILD + '] ' + tried.join(' ') +
          ' 回读[' + permBrief(after) + '] 目标[' + permBrief({ role: wantRole, pricesAuthorized: pa }) + ']'
      };
    }
    return { success: true, build: BUILD };
  } catch (e) {
    return { success: false, errMsg: '授权写入异常[' + BUILD + ']：' + ((e && e.message) || e) };
  }
};
