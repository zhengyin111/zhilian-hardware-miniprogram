// check-cert-approve.js —— 认证通过「一次定完身份 + 合并」守门（2026-11-26）
//
// 需求原话：「我在给认证公司开通权限时，有个很麻烦的地方：授权通过时应该可以直接设定身份
//   和合并操作，目前需要分好几步找这个用户」。
// 旧流程：点「通过」只给工程商 → 到卡片里点「授权」改档位 → 再点「合并」找档案，三步，
//   每一步都要重新把这个人在列表里找出来，还容易只做了一半。
//
// 现在：点「通过」开面板 —— 身份（含经销品牌）/ 库存 / 合并目标一次选完，一次提交。
//
// 钉死的行为：
//   T1  不传 role → 老口径工程商（旧前端 / 旧调用不炸）
//   T2  经销商 + 品牌 → role/dealer/dealerBrands 三样都落库
//   T3  经销商不给品牌 → 直接拒，且**一个字都不写**（不能静默降级成工程商）
//   T4  选访客 → 清掉之前残留的 wholesale / 品牌
//   T5  库存开关落库
//   T6  只有业务字段 openid 的老文档（无 _openid）也能审
//   T7  已经是目标状态（nModified=0）→ 仍判成功（不误报「未生效」）
//   T8  非管理员 → 拒绝
//   T9  驳回 → 只标 rejected，权限不动
//   T10 管理员账号走认证 → 不被降级
//   T11 是公司成员（非主账号）→ 返回 warn（成员权限随主账号对齐）
//   T12 前端提交顺序：先 linkUser 合并，再 reviewCert 写身份（反了会被合并兜底刷回工程商）
//   T13 前端：待认证按钮开面板；面板默认「不合并」、每次打开复位
//   T14 服务层透传 role / dealerBrands / showStock（漏一个参数 = 面板白做）
//
// 跑法：node Claw/check-cert-approve.js
const fs = require('fs');
const path = require('path');
const Module = require('module');

let CURRENT_OPENID = 'admin-openid';
// 模拟 CloudBase 的 stats.updated = nModified：值没变就是 0。打开开关让每条 update 都返回 0，
// 用来证明「回读判据」才是唯一标准（adminSetPerm 2026-11 踩过的坑，不能在这里重犯）。
let FORCE_ZERO = false;
let WRITE_FAIL = false;

function makeDb() {
  const stores = {};
  let idc = 1;
  const command = {
    or: (...a) => ({ __op: 'or', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    and: (...a) => ({ __op: 'and', args: a.length === 1 && Array.isArray(a[0]) ? a[0] : a }),
    in: (arr) => ({ __op: 'in', arr: arr }),
    neq: (v) => ({ __op: 'neq', v: v }),
    set: (v) => ({ __op: 'set', v: v })
  };
  function matchDoc(doc, q) {
    if (!q) return true;
    for (const k in q) {
      const cond = q[k];
      if (cond && typeof cond === 'object' && cond.__op) {
        if (cond.__op === 'in') { if (cond.arr.indexOf(doc[k]) < 0) return false; }
        else if (cond.__op === 'neq') { if (doc[k] === cond.v) return false; }
        continue;
      }
      // 数组字段按「包含」匹配（members 那种）
      if (Array.isArray(doc[k])) { if (doc[k].indexOf(cond) < 0) return false; }
      else if (doc[k] !== cond) return false;
    }
    return true;
  }
  // $set 命令对象解包（reviewCert 用 _.set 写 certApply / pricesAuthorized）
  function applyData(d, data) {
    for (const k in data) {
      const v = data[k];
      if (v && typeof v === 'object' && v.__op === 'set') {
        d[k] = (v.v && typeof v.v === 'object') ? JSON.parse(JSON.stringify(v.v)) : v.v;
      } else {
        d[k] = v;
      }
    }
  }
  function coll(name) {
    if (!stores[name]) stores[name] = [];
    const arr = stores[name];
    const chain = {
      _q: null, _skip: 0, _limit: 1000,
      where(q) { this._q = q; return this; },
      orderBy() { return this; }, skip(n) { this._skip = n; return this; },
      limit(n) { this._limit = n; return this; }, field() { return this; },
      async get() {
        const r = arr.filter((d) => matchDoc(d, this._q)).slice(this._skip, this._skip + this._limit);
        return { data: r.map((d) => JSON.parse(JSON.stringify(d))) };
      },
      async count() { return { total: arr.filter((d) => matchDoc(d, this._q)).length }; },
      async add({ data }) { const doc = Object.assign({ _id: 'id' + (idc++) }, data); arr.push(doc); return { _id: doc._id }; },
      async update({ data }) {
        let n = 0;
        arr.forEach((d) => { if (matchDoc(d, this._q)) { applyData(d, data); n++; } });
        return { stats: { updated: FORCE_ZERO ? 0 : n } };
      },
      doc(id) { return docApi(id); }
    };
    function docApi(id) {
      return {
        async get() { const d = arr.find((x) => x._id === id); return { data: d ? JSON.parse(JSON.stringify(d)) : null }; },
        async update({ data }) {
          const d = arr.find((x) => x._id === id);
          if (!d) return { stats: { updated: 0 } };
          if (WRITE_FAIL) throw new Error('mock write fail');
          const before = JSON.stringify(d);
          applyData(d, data);
          const changed = JSON.stringify(d) !== before;
          return { stats: { updated: FORCE_ZERO ? 0 : (changed ? 1 : 0) } };
        },
        async set({ data }) { let d = arr.find((x) => x._id === id); if (!d) { d = { _id: id }; arr.push(d); } applyData(d, data); return { stats: { updated: 1 } }; }
      };
    }
    return chain;
  }
  return { collection: coll, command: command, serverDate: () => Date.now() };
}

const db = makeDb();
const cloud = {
  DYNAMIC_CURRENT_ENV: 'dynamic',
  init() {},
  database() { return db; },
  getWXContext() { return { OPENID: CURRENT_OPENID }; }
};

const orig = Module._load;
Module._load = function (req) {
  if (req === 'wx-server-sdk') return cloud;
  return orig.apply(this, arguments);
};
const reviewCert = require(path.resolve(__dirname, '../cloudfunctions/reviewCert/index.js'));
Module._load = orig;

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; console.log('  ✗ ' + msg + (extra ? '  ' + extra : '')); }
}

const ROOT = path.resolve(__dirname, '..');
const custJs = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/customers.js'), 'utf8');
const custWxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/customers.wxml'), 'utf8');
const userSvc = fs.readFileSync(path.join(ROOT, 'miniprogram/services/user.js'), 'utf8');

async function resetDb() { void 0; }

async function addUser(u) {
  const r = await db.collection('users').add({ data: u });
  return r._id;
}
async function getUser(key, val) {
  const q = {}; q[key] = val;
  const r = await db.collection('users').where(q).get();
  return r.data[0] || null;
}
async function call(ev) { return reviewCert.main(ev); }

async function main() {
  console.log('\n【运行期】reviewCert 身份写入');
  await addUser({ _openid: 'admin-openid', role: 'admin' });

  // T1 不传 role = 老口径工程商
  await addUser({ _openid: 'u1', role: 'visitor', certApply: { status: 'pending', company: '甲方公司' } });
  let r = await call({ openid: 'u1', decision: 'approve' });
  let u = await getUser('_openid', 'u1');
  ok(r.success === true, 'T1 老调用（不传 role）审核成功');
  ok(u.role === 'wholesaler' && u.pricesAuthorized.wholesale === true, 'T1 老口径 = 工程商 + 成本价');
  ok((u.pricesAuthorized.dealerBrands || []).length === 0, 'T1 老口径不带任何经销品牌');

  // T2 经销商 + 品牌
  await addUser({ _openid: 'u2', role: 'visitor', certApply: { status: 'pending', company: '乙方公司' } });
  r = await call({ openid: 'u2', decision: 'approve', role: 'dealer', dealerBrands: ['锐捷', '胜为', '锐捷', ''], showStock: true });
  u = await getUser('_openid', 'u2');
  ok(r.success === true, 'T2 经销商审核成功');
  ok(u.role === 'dealer' && u.pricesAuthorized.dealer === true, 'T2 role=dealer 且 dealer 标记落库');
  ok(u.pricesAuthorized.dealerBrands.length === 2, 'T2 品牌去重去空后落库 2 个', JSON.stringify(u.pricesAuthorized.dealerBrands));
  ok(u.pricesAuthorized.wholesale === true, 'T2 经销商必然兼有成本价');
  ok(u.pricesAuthorized.showStock === true, 'T2 库存开关落库');

  // T3 经销商不给品牌 → 拒且不写库
  await addUser({ _openid: 'u3', role: 'visitor', certApply: { status: 'pending' } });
  r = await call({ openid: 'u3', decision: 'approve', role: 'dealer', dealerBrands: [] });
  u = await getUser('_openid', 'u3');
  ok(r.success === false && /品牌/.test(r.errMsg || ''), 'T3 经销商无品牌被拒', r.errMsg);
  ok(u.certApply.status === 'pending' && u.role === 'visitor', 'T3 被拒后一个字都没写（状态仍 pending、角色仍访客）');

  // T4 选访客：清掉残留权限
  await addUser({ _openid: 'u4', role: 'dealer', pricesAuthorized: { wholesale: true, dealer: true, dealerBrands: ['锐捷'], showStock: true }, certApply: { status: 'pending' } });
  r = await call({ openid: 'u4', decision: 'approve', role: 'visitor', dealerBrands: ['锐捷'], showStock: false });
  u = await getUser('_openid', 'u4');
  ok(u.role === 'visitor' && u.pricesAuthorized.wholesale === false && u.pricesAuthorized.dealer === false, 'T4 选访客 → 成本价/经销价全清');
  ok((u.pricesAuthorized.dealerBrands || []).length === 0, 'T4 选访客 → 残留品牌被清空（否则 login 会按品牌放通）');
  ok(u.pricesAuthorized.showStock === false, 'T4 库存开关可关');

  // T5 stats.updated 恒为 0（nModified 语义）时，仍以「回读目标状态」判成功
  FORCE_ZERO = true;
  r = await call({ openid: 'u4', decision: 'approve', role: 'visitor', showStock: false });
  FORCE_ZERO = false;
  ok(r.success === true, 'T5 update 返回 0（值没变/模拟 nModified）仍判成功 —— 不重犯「写过了却报未生效」');

  // T6 老文档：只有业务字段 openid
  await addUser({ openid: 'legacy-open', role: 'visitor', certApply: { status: 'pending' } });
  r = await call({ openid: 'legacy-open', decision: 'approve', role: 'wholesaler' });
  u = await getUser('openid', 'legacy-open');
  ok(r.success === true && u.certApply.status === 'approved' && u.role === 'wholesaler', 'T6 只有业务字段 openid 的老文档也能审');

  // T7 非管理员
  CURRENT_OPENID = 'u1';
  r = await call({ openid: 'u2', decision: 'approve' });
  ok(r.success === false && /权限/.test(r.errMsg || ''), 'T7 非管理员调用被拒');
  CURRENT_OPENID = 'admin-openid';

  // T8 驳回只标状态
  await addUser({ _openid: 'u5', role: 'visitor', certApply: { status: 'pending' } });
  r = await call({ openid: 'u5', decision: 'reject' });
  u = await getUser('_openid', 'u5');
  ok(u.certApply.status === 'rejected' && u.role === 'visitor', 'T8 驳回只标 rejected，不开权限');

  // T9 管理员账号不被降级
  await addUser({ _openid: 'u6', role: 'admin', certApply: { status: 'pending' } });
  r = await call({ openid: 'u6', decision: 'approve', role: 'visitor' });
  u = await getUser('_openid', 'u6');
  ok(u.role === 'admin', 'T9 管理员账号走认证仍保持 admin（不会被降成访客）');
  ok(u.certApply.status === 'approved', 'T9 管理员的认证状态照样落库');

  // T10 公司成员 warn
  await addUser({ _openid: 'u7', role: 'visitor', certApply: { status: 'pending' } });
  await db.collection('customers').add({ data: { _id: 'c1', company: '某科技公司', ownerOpenid: 'boss', members: ['boss', 'u7'], linkedOpenid: 'boss' } });
  r = await call({ openid: 'u7', decision: 'approve', role: 'wholesaler' });
  ok(r.success === true && /成员/.test(r.warn || ''), 'T10 公司成员通过后返回「权限随主账号对齐」提醒', r.warn);

  console.log('\n【源码】前端提交顺序与入口');
  // ⚠️ 不能用 indexOf("action: 'linkUser'")：文件前面「合并」按钮（doArchiveLink）里也有同一句，
  //    取到的是那一处，顺序写反也照样通过（反向注入时抓到过这个假绿）。
  const iMerge = custJs.indexOf('id: d.certMergeId');
  const iCert = custJs.indexOf('await reviewCert({');
  ok(iMerge > -1 && iCert > -1, 'T11 认证面板里既调合并也调 reviewCert');
  ok(iMerge > -1 && iMerge < iCert, 'T11 先合并在前、写身份在后（顺序反了合并会把人刷回工程商）');
  ok(/certMergeMode === 'archive'/.test(custJs), 'T11 合并只在「合并到已有档案」时执行');
  ok(/certMergeId/.test(custJs) && /needMerge && !d\.certMergeId/.test(custJs), 'T11 选了合并却没挑档案 → 拦下');

  ok(/bindtap="openCertSheet"/.test(custWxml), 'T12 待认证按钮打开设置面板');
  ok(!/bindtap="approveCert"/.test(custWxml), 'T12 不再有「一点就通过」的旧按钮');
  ok(/certMergeMode: 'none'/.test(custJs), 'T13 面板默认「不合并」');
  ok(/certMergeMode: 'none',\s*\n\s*certMergeId: ''/.test(custJs), 'T13 每次打开面板复位合并选择（不带上一次的目标）');
  ok(/certArchList: list/.test(custJs) && /buildCertArchList/.test(custJs), 'T13 合并候选来自手动档案并可搜索');
  ok(/sameCompany/.test(custJs) && !/certMergeId: same/.test(custJs), 'T13 同名档案只提示、不自动选中（错合并会把别人的单挂给他）');
  ok(/certCreateArchive/.test(custWxml) && /openOrphan\(\{ currentTarget/.test(custJs), 'T13 没有匹配档案时可「用申请资料新建并合并」');
  ok(/certRow\.merged/.test(custWxml), 'T13 已合并过的客户不再显示合并选项');
  ok(/sheet-cert/.test(custWxml) && /\.sheet-cert \{ height: 86vh/.test(fs.readFileSync(path.join(ROOT, 'miniprogram/pages/admin/customers.wxss'), 'utf8')), 'T13 面板定高（scroll-view 在 flex 里父容器必须有高度）');

  // ⚠️ 必须钉在 callFunction 那句上：函数签名 `reviewCert({ openid, decision, role… })` 长得一样，
  //    只看签名的话，把透传参数删掉也照样绿（反向注入抓到过的第二种假绿）。
  ok(/callFunction\('reviewCert',\s*\{\s*openid,\s*decision,\s*role,\s*dealerBrands,\s*showStock\s*\}\)/.test(userSvc), 'T14 服务层透传 role / dealerBrands / showStock');
  ok(/role: d\.certRole/.test(custJs) && /showStock: d\.certShowStock/.test(custJs), 'T14 前端把面板里的身份与库存传下去');
  ok(/certRole === 'dealer' && \(!d\.certBrands \|\| !d\.certBrands\.length\)/.test(custJs), 'T14 经销商没选品牌时前端先拦一次（云端还有第二道）');

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  if (fail > 0) process.exit(1);
}

main().catch((e) => { console.error('守门脚本自身异常：', e); process.exit(2); });
