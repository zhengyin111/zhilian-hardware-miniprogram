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

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  const me = (await db.collection('users').where({ _openid: OPENID }).get()).data[0];
  if (!me || me.role !== 'admin') return { success: false, errMsg: '无权限' };

  const { openid, role, wholesale, dealerBrands, showStock } = event;
  if (!openid) return { success: false, errMsg: 'openid 必填' };

  const brands = (dealerBrands || []).filter((b) => !!b);
  const dealer = brands.length > 0;
  const pa = {
    wholesale: !!wholesale || dealer, // 经销商必然可见成本价
    dealer,
    dealerBrands: brands,
    // 需求③：能否查看库存（有货/无货标识）。随 pricesAuthorized 一起走，login/getProducts 同口径。
    showStock: !!showStock
  };
  const payload = { role: role || 'visitor', pricesAuthorized: pa };
  const wantRole = role || 'visitor';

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
