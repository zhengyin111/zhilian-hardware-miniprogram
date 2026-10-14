// cloudfunctions/applyPriceAuth/index.js
// 工程商认证申请：公司名称 / 姓名 / 联系电话。
//
// 记录落两处：
//   ① users 档案（company / realName / phone + certApply 审计对象）—— **主写入、必须成功**。
//      users 集合必然存在（login 建档就在用它），管理员在「客户管理」即可看到认证资料，
//      这条路径保证「用户点了提交就一定留得下东西」。
//   ② priceAuth 集合 —— 历史审计表（兼容保留），**尽力而为，失败不影响提交结果**。
//
// 🚨 2026-10-13 修复（工程商提交认证失败 → 前端只显示「云函数执行出错（云端代码运行异常）」）：
//    旧版把 priceAuth 当唯一且必需的写入，并且写前无条件调 db.createCollection('priceAuth')。
//    该调用一旦抛错（集合已存在 / 建表被拒 / 权限不足），而错误文案又不匹配 /already exist|已存在/，
//    就会被原样重新抛出 → 整个云函数抛错 → 调用方拿到 -504001，前端只能给一句「云端代码运行异常」，
//    用户与我们都无法自查。现在：
//      · 建表前先廉价探活（count），已存在就根本不调 createCollection；
//      · 建表错误一律容忍，交由后续写入给出真实结论；
//      · 主写入改到必然存在的 users，并对写入做**回读校验**（返回成功 ≠ 落库）；
//      · 任何异常都收敛成 { success:false, errMsg:'中文原因' }，绝不把裸异常抛给调用方。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

function msgOf(e) {
  return String((e && (e.errMsg || e.message)) || e || '');
}

// 集合兜底：先廉价探活，不存在才尝试建表。全程不抛异常，只回 { ok, err }。
async function ensureCollection(name) {
  try {
    await db.collection(name).count();
    return { ok: true, existed: true };            // 已存在 → 绝不调用 createCollection
  } catch (e) {
    const m = msgOf(e);
    // 只有「集合不存在」才需要建表；其它错误（权限等）也继续往下试一次，由建表结果说话
    if (!/not exist|不存在|-502005/i.test(m)) { /* 继续尝试建表 */ }
  }
  try {
    await db.createCollection(name);
    return { ok: true, created: true };
  } catch (e) {
    const m = msgOf(e);
    if (/exist|已存在/i.test(m)) return { ok: true, existed: true };  // 竞态下被别处建好，视为成功
    return { ok: false, err: m };
  }
}

exports.main = async (event) => {
  try {
    const { OPENID } = cloud.getWXContext();
    if (!OPENID) return { success: false, errMsg: '未获取到登录态，请退出小程序重进后再试' };

    const ev = event || {};
    const company = String(ev.company || '').trim();
    const name = String(ev.name || '').trim();
    const phone = String(ev.phone || '').trim();
    const remark = String(ev.remark || '').trim();
    if (!company || !name || !phone) return { success: false, errMsg: '公司/姓名/电话必填' };

    // appliedAt 用毫秒时间戳而非 db.serverDate()：这个对象要整体 _.set 进 users，
    // 嵌套 serverDate 命令在部分 SDK 版本下不可靠，时间戳最稳。
    const certApply = { company: company, name: name, phone: phone, remark: remark, status: 'pending', appliedAt: Date.now() };

    // ── ① 主写入：users 档案（必须成功）──────────────────────────────────
    const col = db.collection('users');
    const cur = await col.where({ _openid: OPENID }).get().catch(() => ({ data: [] }));
    const doc = (cur.data && cur.data[0]) || null;

    if (doc) {
      const r = await col.doc(doc._id).update({
        data: {
          company: _.set(company),
          realName: _.set(name),
          phone: _.set(phone),
          certApply: _.set(certApply),   // 整字段替换，避免旧值为 null 时的点号展开报错
          updatedAt: db.serverDate()
        }
      }).catch((e) => ({ stats: {}, err: msgOf(e) }));
      if (!r || !r.stats || r.stats.updated === 0) {
        // update 对不存在的文档是静默 0 行：整条覆盖兜底（保留原字段）
        const next = Object.assign({}, doc, {
          _openid: OPENID, company: company, realName: name, phone: phone,
          certApply: certApply, updatedAt: db.serverDate()
        });
        delete next._id;
        await col.doc(doc._id).set({ data: next }).catch(() => {});
      }
    } else {
      await col.add({
        data: {
          _openid: OPENID, role: 'visitor',
          pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] },
          company: company, realName: name, phone: phone, certApply: certApply,
          createdAt: db.serverDate(), updatedAt: db.serverDate()
        }
      }).catch(() => {});
    }

    // 回读校验：save 返回成功 ≠ 落库，必须回读确认
    const back = await col.where({ _openid: OPENID }).get().catch(() => ({ data: [] }));
    const d2 = (back.data && back.data[0]) || {};
    const landed = String(d2.company || '') === company && String(d2.realName || '') === name;
    if (!landed) {
      return { success: false, errMsg: '认证资料保存失败（写入后回读不一致），请重试；若持续失败请把本页截图发给技术' };
    }

    // ── ② 审计写入：priceAuth（尽力而为，绝不影响提交结果）────────────────
    let audit = true;
    const notes = [];
    const ens = await ensureCollection('priceAuth');
    if (!ens.ok) {
      audit = false;
      notes.push('建表失败：' + ens.err);
    } else {
      try {
        await db.collection('priceAuth').add({
          data: Object.assign({ _openid: OPENID }, certApply, { createdAt: db.serverDate() })
        });
      } catch (e) {
        audit = false;
        notes.push(msgOf(e));
      }
    }

    return { success: true, audit: audit, notes: notes };
  } catch (e) {
    // 兜底：任何未预期异常都收敛成中文原因，绝不把裸异常抛出去（否则前端只会显示「云端代码运行异常」）
    return { success: false, errMsg: '认证提交失败：' + msgOf(e) };
  }
};
