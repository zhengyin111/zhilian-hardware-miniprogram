// cloudfunctions/getPhone/index.js
// 微信「手机号快速验证」：用 <button open-type="getPhoneNumber"> 回调拿到的凭证换取真实手机号，
// 落库 users.phone，并顺带完成一键注册（昵称 / 头像选填）。
//
// ⚠️ 能力前提（以微信官方最新规则为准，平台规则可能调整）：
//   1. 小程序主体必须为**非个人主体**（企业 / 组织），且通常需完成微信认证；
//   2. 需在「公众平台 → 设置 → 用户隐私保护指引」中声明收集手机号，否则真机回调拿不到有效凭证。
//
// 🚨 写库红线（本项目血泪教训）：
//   doc().update() 对不存在的文档是**静默 0 行**（不报错），所以必须先 get 判断再决定 add / update，
//   update 后还要校验 stats.updated，为 0 就回退 set()。users.userInfo 初始可能为 null，
//   直接 update 嵌套对象会被 SDK 展开成点号路径，MongoDB 报「Cannot create field in null」，
//   必须用 db.command.set() 整字段替换。
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;

// 角色权重：同一 openid 名下万一有多条档案，只改权限最高的那条。
// 与 login/index.js 的 ROLE_WEIGHT 同口径（改一处要一起改）。
const WEIGHT = { admin: 5, dealer: 4, wholesaler: 3, visitor: 1 };

// 从开放数据 / 云调用的返回里稳健地取出手机号。
// 不同基础库、不同接口，返回结构可能是 dataList[].json(字符串) / phoneInfo / phone_info 等，
// 这里统一遍历候选，避免因为结构差异出现「明明授权成功却取不到号」。
function pickPhone(res) {
  if (!res) return '';
  const cands = [];
  const dl = res.dataList || res.list || [];
  if (Array.isArray(dl)) {
    dl.forEach(function (it) {
      if (!it) return;
      cands.push(it.json, it.data, it.phoneInfo, it);
    });
  }
  cands.push(res.data, res.phoneInfo, res.phone_info, res);
  for (let i = 0; i < cands.length; i++) {
    let o = cands[i];
    if (!o) continue;
    if (typeof o === 'string') {
      try { o = JSON.parse(o); } catch (e) { continue; }
    }
    const p = o.phoneNumber || o.purePhoneNumber || o.phone ||
      (o.phone_info && (o.phone_info.phoneNumber || o.phone_info.purePhoneNumber)) ||
      (o.phoneInfo && (o.phoneInfo.phoneNumber || o.phoneInfo.purePhoneNumber));
    if (p) return String(p);
  }
  return '';
}

// 手机号脱敏：138****8888（WXML 不能调方法，必须服务端 / JS 算好再绑定）
function maskPhone(p) {
  const s = String(p || '');
  if (s.length < 7) return s;
  return s.slice(0, 3) + '****' + s.slice(-4);
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { success: false, errMsg: '未获取到登录态，请退出小程序重进后再试' };

  const ev = event || {};
  const code = ev.code || ev.cloudID || '';
  if (!code) return { success: false, errMsg: '缺少手机号凭证（code），请重新点击授权' };

  const log = [];
  let phone = '';

  // 方式一：云开发开放数据（无需 access_token），优先尝试。
  // ⚠️ 该接口及其返回结构以微信官方文档为准；这里多重解析 + 失败回传原始信息，便于真机定位。
  try {
    if (typeof cloud.getOpenData === 'function') {
      const r = await cloud.getOpenData({ list: [code] });
      phone = pickPhone(r);
      if (!phone) log.push('getOpenData 返回：' + JSON.stringify(r || {}).slice(0, 300));
    }
  } catch (e) {
    log.push('getOpenData 失败：' + String((e && (e.errMsg || e.message)) || e).slice(0, 300));
  }

  // 方式二：云调用兜底（逐层 typeof 判断，接口不存在 / 无权限时静默跳过，绝不硬抛中断主流程）。
  if (!phone) {
    try {
      const ns = cloud.openapi && cloud.openapi.phonenumber;
      const api = ns && ns.getPhoneNumber;
      if (typeof api === 'function') {
        const r = await api({ code: code });
        phone = pickPhone(r);
        if (!phone) log.push('openapi 返回：' + JSON.stringify(r || {}).slice(0, 300));
      }
    } catch (e) {
      log.push('openapi 失败：' + String((e && (e.errMsg || e.message)) || e).slice(0, 300));
    }
  }

  if (!phone) {
    return {
      success: false,
      errMsg: '未能换取手机号。请确认：① 主体已变更为企业并完成微信认证；② 后台已配置手机号隐私指引。',
      log: log
    };
  }

  const nickName = (ev.nickName || '').trim();
  const avatarUrl = ev.avatarUrl || '';
  const col = db.collection('users');
  let doc = null;
  let docs = [];
  try {
    // 🚨 取并集（_openid ∪ 业务字段 openid）：历史档案可能只写了 openid 没有 _openid。
    //    老代码「_openid 查到就不再看 openid」会漏掉老档案，于是要么掉权限、要么白白新建一条。
    const seen = {};
    const pushAll = (arr) => {
      (arr || []).forEach((d) => {
        if (d && d._id && !seen[d._id]) { seen[d._id] = 1; docs.push(d); }
      });
    };
    //    并行发出两次查询：这条链路直接挂在「一键登录」上，客户端只有 3 秒预算。
    const [exist, r2] = await Promise.all([
      col.where({ _openid: OPENID }).get(),
      col.where({ openid: OPENID }).get()
    ]);
    pushAll(exist.data);
    pushAll(r2.data);
    // 同名多条档案（历史重复建档）：改权限最高的那条，绝不新增（只补手机号，不动 role）
    docs.forEach(function (d) {
      if (!doc || WEIGHT[d.role] > WEIGHT[doc.role]) doc = d;
    });
  } catch (e) {
    return { success: false, errMsg: '读取用户档案失败：' + ((e && e.message) || e), log: log };
  }

  const prevUser = (doc && doc.userInfo) || {};
  // 老默认昵称「新用户」不算真实昵称（2026-11-03 起默认值改回「微信用户」），当作空处理，
  // 否则老用户永远停在「新用户」，也拿不到新的默认值。
  const prevNick = ((prevUser.nickName || '') + '').trim();
  const prevNickReal = (prevNick === '新用户') ? '' : prevNick;
  const userInfo = {
    avatarUrl: avatarUrl || prevUser.avatarUrl || '',
    nickName: nickName || prevNickReal || '微信用户'
  };

  try {
    if (!doc) {
      // 正常流程 login 已建档；这里兜底，防止 update 空转（对不存在文档静默 0 行）。
      await col.add({
        data: {
          _openid: OPENID,
          role: 'visitor',
          pricesAuthorized: { wholesale: false, dealer: false, dealerBrands: [] },
          userInfo: userInfo,
          phone: phone,
          phoneAt: db.serverDate(),
          registered: true,
          wxSynced: !!userInfo.avatarUrl,
          createdAt: db.serverDate(),
          updatedAt: db.serverDate()
        }
      });
    } else {
      const patch = {
        userInfo: _.set(userInfo),          // 整字段替换，避免 userInfo 为 null 时点号展开报错
        phone: _.set(phone),
        phoneAt: db.serverDate(),
        registered: true,
        wxSynced: _.set(!!userInfo.avatarUrl),
        updatedAt: db.serverDate()
      };
      const r = await col.doc(doc._id).update({ data: patch });
      if (!r || (r.stats && r.stats.updated === 0)) {
        // 极端兜底：没更新到就整条覆盖
        const next = Object.assign({}, doc, {
          userInfo: userInfo,
          phone: phone,
          phoneAt: db.serverDate(),
          registered: true,
          wxSynced: !!userInfo.avatarUrl,
          updatedAt: db.serverDate()
        });
        delete next._id;
        await col.doc(doc._id).set({ data: next });
      }
    }
  } catch (e) {
    return { success: false, errMsg: '手机号已获取，但写入档案失败：' + ((e && e.message) || e), log: log };
  }

  return { success: true, phone: phone, phoneMask: maskPhone(phone), userInfo: userInfo, log: log };
};
