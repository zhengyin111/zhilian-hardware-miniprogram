// cloudfunctions/claimAdmin/index.js
// 自助开通管理员：在小程序「我的」页输入开通码即可成为管理员，无需进入云开发控制台。
// 开通码优先级：config.adminWhitelist.claimCode（可在控制台随时改） > 内置 ADMIN_CLAIM_CODE 常量。
//
// 🚨 2026-11-03 安全修复（审计第 3 条）：内置码原本是「谁都能用的万能钥匙」——
//    它在代码里写死、用户又常常截图/口口相传，知道它的任何人都能把自己变成管理员
//    （全品牌三档价 + 后台全功能）。
//
//    **但不能直接删**：它是「role 被写乱之后把自己捞回来」的唯一自助通道
//    （长按「我的」页角色 → 输入 REDACTED_ADMIN_CLAIM_CODE）。删了就等于把自救能力也一起废掉。
//
//    现在改为**分级放行**，内置码只在两种「本来就该是管理员」的场景有效：
//      ① 该 openid 已在 config.adminWhitelist.openids 里
//         —— 掉档自救：人还是自己人，只是 role 被写坏了。
//      ② 白名单一个都没有，且 users 集合里不存在任何 role='admin'
//         —— 全新环境首次引导（否则装完没法用）。
//    其余情况（尤其「白名单存在、我不在里面」）内置码一律作废，
//    必须用控制台里设置的 claimCode。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 内置默认开通码（仅用于上面两种自救/引导场景，不再是通用口令）
const ADMIN_CLAIM_CODE = 'REDACTED_ADMIN_CLAIM_CODE';

// 读白名单文档（顺带拿自定义开通码）。
// 🚨 doc().get() 返回 { data: {…} } 对象；老代码写 res.data[0] 恒 undefined，
//    于是「后台改过开通码」永远不生效、只能吃内置码。两种形态都兼容。
async function loadWhitelist() {
  try {
    const res = await db.collection('config').doc('adminWhitelist').get();
    const d = res && res.data;
    const doc = Array.isArray(d) ? d[0] : d;
    return doc && typeof doc === 'object' ? doc : null;
  } catch (e) {
    return null;   // 配置缺失（全新环境）
  }
}

// 内置码在这里是否可用（见文件头 ①②）
async function builtinAllowed(wl, openid) {
  const openids = (wl && Array.isArray(wl.openids)) ? wl.openids : [];
  if (openids.indexOf(openid) >= 0) return { ok: true, why: 'whitelist' };
  if (openids.length) return { ok: false, why: 'not-in-whitelist' };
  // 白名单为空：只有「还没有任何管理员」才允许引导
  try {
    const c = await db.collection('users').where({ role: 'admin' }).count();
    if ((c.total || 0) > 0) return { ok: false, why: 'admin-exists' };
    return { ok: true, why: 'bootstrap' };
  } catch (e) {
    return { ok: false, why: 'count-failed' };
  }
}

// 读取全部商品品牌：管理员天然放通全品牌「经销商价」，不能写空数组（否则看不到经销商价）
async function getAllBrands() {
  try {
    const res = await db.collection('products').field({ brand: true }).limit(1000).get();
    const set = {};
    (res.data || []).forEach((p) => { if (p.brand) set[p.brand] = true; });
    return Object.keys(set);
  } catch (e) {
    return [];
  }
}

exports.main = async (event) => {
  // v1.5.105：管理员自助开通已随 adminWhitelist 白名单机制一并退役（前端入口 v1.5.97 已移除）。
  // 管理员只认 users.role==='admin'；掉档恢复直接在云开发控制台改 users.role。
  return { ok: false, msg: '管理员自助开通已下线，请联系平台管理员' };
};

async function mainRetired(event) {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { ok: false, msg: '未登录，请退出小程序重新进入' };

  // 🚨 2026-10-16 加固（与 applyPriceAuth 10-13、getPhone 同一教训）：
  //    任何未预期异常都必须收敛成 { ok:false, msg } 结构化返回，绝不放出去抛成
  //    -504001「云函数执行出错」——前端拿到抛错只能显示「云端代码运行异常」，无从下手。
  try {
    const code = String((event && event.code) || '').trim();
    const wl = await loadWhitelist();
    const customCode = (wl && wl.claimCode) ? String(wl.claimCode).trim() : '';

    // 期望开通码：控制台配了自定义码就**只认它**（内置码立即作废）；
    // 没配才看内置码在本次调用者身上是否可用（白名单自救 / 全新环境引导）。
    let expect = customCode;
    if (!expect) {
      const okBuiltin = await builtinAllowed(wl, OPENID);
      if (!okBuiltin.ok) {
        // 把「为什么不行」说清楚：这三种都是管理员能自己处理的配置问题，
        // 统一糊成「开通码不正确」会让人以为是码打错了，反复试。
        const msg = okBuiltin.why === 'not-in-whitelist'
          ? '管理员自助开通已关闭：你这个微信号不在管理员白名单里。如需开通，请管理员在云开发控制台 config/adminWhitelist 的 openids 里加上你。'
          : (okBuiltin.why === 'admin-exists'
            ? '管理员自助开通已关闭（系统里已有管理员）。请让现有管理员把你加到白名单，或在控制台设置 claimCode 后再用。'
            : '管理员自助开通未配置：请在云开发控制台 config/adminWhitelist 里设置 claimCode 后重试。');
        return { ok: false, msg: msg };
      }
      expect = ADMIN_CLAIM_CODE;
    }
    if (!code || code !== expect) {
      return { ok: false, msg: '开通码不正确' };
    }

    const usersCol = db.collection('users');

    // 取并集（_openid ∪ 业务字段 openid）：历史档案可能只写了 openid。
    // 漏掉老档案就会在下面新建一条，而 login 取「权限最高」的那条 ——
    // 用户会看到自己一会儿管理员、一会儿访客，永远定不下来。
    // 品牌列表与两次查询并行发出：这条链路挂在用户点击上，客户端只有 3 秒预算。
    let docs = [];
    let brands = [];
    try {
      const seen = {};
      const pushAll = (arr) => (arr || []).forEach((d) => {
        if (d && d._id && !seen[d._id]) { seen[d._id] = 1; docs.push(d); }
      });
      const [r1, r2, b] = await Promise.all([
        usersCol.where({ _openid: OPENID }).get(),
        usersCol.where({ openid: OPENID }).get(),
        getAllBrands()
      ]);
      pushAll(r1.data);
      pushAll(r2.data);
      brands = b || [];
    } catch (e) {
      // users 集合不存在 / 查询失败：说人话，不抛（login 对同样场景是降级返回访客态）
      console.error('[claimAdmin] 查询用户失败', e);
      return { ok: false, msg: '读取用户数据失败，请先完成一次登录（手机号快捷登录）后再试' };
    }
    const fullAuth = { wholesale: true, dealer: true, dealerBrands: brands };

    if (!docs.length) {
      await usersCol.add({
        data: {
          _openid: OPENID,
          openid: OPENID,
          role: 'admin',
          pricesAuthorized: fullAuth,
          userInfo: null,
          registered: false,
          hideDealerPrice: false,
          createdAt: db.serverDate(),
          updatedAt: db.serverDate()
        }
      });
    } else {
      // 🚨 改已知文档必须用 doc(_id).update()。
      //    where({ _openid }).update() 在本项目出现过「静默 0 行、不报错」的假失败，
      //    而这里又没校验 stats.updated —— 于是「开通码正确、云函数回 ok:true、页面毫无变化」，
      //    也就是用户说的「填写管理员码后无反应」。改成按 _id 逐条更新 + 写后回读。
      for (let i = 0; i < docs.length; i++) {
        try {
          await usersCol.doc(docs[i]._id).update({
            data: { role: 'admin', pricesAuthorized: fullAuth, updatedAt: db.serverDate() }
          });
        } catch (e) { /* 单条失败继续，最后统一回读校验 */ }
      }
      // 写后回读：以库里真实值为准，不一致就整条 set 兜底，绝不假报成功。
      let okNow = false;
      try {
        const back = await usersCol.where({ _openid: OPENID }).get();
        okNow = (back.data || []).some((x) => x && x.role === 'admin');
      } catch (e) { okNow = false; }
      if (!okNow) {
        const d0 = docs[0];
        const next = Object.assign({}, d0, {
          role: 'admin',
          pricesAuthorized: fullAuth,
          updatedAt: db.serverDate()
        });
        delete next._id;
        await usersCol.doc(d0._id).set({ data: next });
        const back2 = await usersCol.doc(d0._id).get();
        const d2 = Array.isArray(back2.data) ? back2.data[0] : back2.data;
        if (!d2 || d2.role !== 'admin') {
          return { ok: false, msg: '开通码正确，但角色写入未生效，请稍后重试；持续失败请把本页截图发给技术' };
        }
      }
    }
    // 🚨 顺手把 openid 记进白名单：以后 role 被任何路径写乱（或档案被重建），
    //    login 会按白名单自动校准回管理员，不会再一次「管理员变访客」。
    //    白名单补写失败不影响本次开通（role 已经落库了），但**绝不能在文档不存在时用 set 覆盖**，
    //    那会把已有管理员的白名单清空（initData 历史上就干过这件事）。
    try {
      const cfg = db.collection('config');
      let exists = false;
      try {
        const g = await cfg.doc('adminWhitelist').get();
        const gd = Array.isArray(g && g.data) ? g.data[0] : (g && g.data);
        exists = !!(gd && typeof gd === 'object' && Object.keys(gd).length);
      } catch (e) { exists = false; }
      if (exists) {
        await cfg.doc('adminWhitelist').update({ data: { openids: _.addToSet(OPENID) } });
      } else {
        await cfg.doc('adminWhitelist').set({
          data: {
            openids: [OPENID],
            desc: '管理员微信号 openid 白名单：把用户 openid 加入 openids 数组，其登录自动成为管理员。'
          }
        });
      }
    } catch (e) { /* 权限问题等：忽略，role 已落库 */ }

    return { ok: true, msg: '已开通管理员' };
  } catch (e) {
    // 兜底：原始异常进云函数日志（控制台可见），前端只给人话
    console.error('[claimAdmin] 执行失败', e);
    return { ok: false, msg: '开通失败：云端执行异常，请稍后重试；若持续失败请把本页截图发给技术' };
  }
};
