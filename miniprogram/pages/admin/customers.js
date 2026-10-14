// pages/admin/customers.js
const { copySimple } = require('../../utils/clipboard');
// 客户与授权管理（管理员）：授权已合并进客户档案（见卡片「权限」徽章 + 内联编辑）。
//  ⚠️ 客户档案与用户端 users 资料完全隔离：这里怎么改都不影响客户自己登录看到的资料，
//     但「权限」读的是关联登录用户的 role / 经销商价，编辑会直接改 users。
//  ⚠️ 显示模型：建档并关联注册用户后，卡片主信息显示「用户注册信息」（管理员不可改），
//     管理员填的归档字段降级为「备注」；未关联的客户仍由管理员全权编辑。
//
//  本版大改（v1.0.85）：建档客户 与 注册登录客户 分两个 Tab 分列显示，各自带「客户标签」筛选；
//  两类客户都能做品牌授权、ERP 对应、互相合并、由管理员代客开单。合并（建档↔注册关联）
//  走 linkUser，后端会把建档客户的公司名写入注册用户的 remarks（需求：手动新增客户公司名 → 注册用户备注）。
const { callFunction } = require('../../utils/cloud');
const { isAdmin } = require('../../utils/auth');
const { adminSetPerm } = require('../../services/user');
const { getAllProducts } = require('../../services/product');
const { BRANDS } = require('../../utils/constants');
// 从「ERP 对接」页合并过来的客户映射能力：批量按公司名精确匹配管家婆客户档案
// 🚨 连 ERP 的动作一律走 driveJob（后台接力），不能同步直调 —— 见 services/erp.js 顶部注释
const { driveJob } = require('../../services/erp');

// XLSX 解析库与「上传商品」共用同一份（pages/admin/vendor/）。
// 🚨 必须 try/catch：require 抛错会让本文件整个加载失败、Page() 不注册 → 页面纯白且不报错
//    （这个坑在商品管理页出过一次，排查成本极高）。兜住后页面照常渲染，只是导入不可用。
let XLSX = null;
try {
  XLSX = require('./vendor/xlsx.full.min.js');
} catch (e) {
  XLSX = null;
  console.error('[customers] xlsx 解析库加载失败', e);
}

// ── 批量上传：《客户上传模版》列头 → 字段 ──────────────────────────────
// 一个字段允许多个叫法（公司/单位名称、手机/电话…），解析时按列顺序取第一个命中的。
const CUST_HEADER_MAP = {
  '公司名称': 'company', '公司': 'company', '单位名称': 'company', '客户名称': 'company',
  '姓名': 'name', '联系人': 'name', '联系人姓名': 'name',
  '备注名': 'alias', '简称': 'alias', '客户简称': 'alias',
  '电话': 'phone', '手机': 'phone', '手机号': 'phone', '联系电话': 'phone',
  '地址': 'address', '收货地址': 'address', '客户地址': 'address',
  '备注': 'note', '客户备注': 'note'
};
// 模版自带的示例行（示例公司A…），导入前要删掉
const CUST_SAMPLE = /^示例|^公司[A-Za-z]?$/;

function custTextToMatrix(text) {
  return String(text || '').replace(/\r\n?/g, '\n').split('\n')
    .filter(function (l) { return l.trim() !== ''; })
    .map(function (l) { return l.split('\t'); });
}

function custHeaderIndex(row) {
  const idx = {};
  (row || []).forEach(function (h, i) {
    const key = CUST_HEADER_MAP[String(h).trim()];
    if (key && !(key in idx)) idx[key] = i;
  });
  return idx;
}

// 定位表头行：模版第 1 行是标题说明、第 2 行才是表头，所以按「命中列头数量」打分取最高行。
function custLocateTable(rowsList) {
  let best = null;
  (rowsList || []).forEach(function (rows) {
    if (!rows || !rows.length) return;
    const limit = Math.min(rows.length, 12);
    for (let i = 0; i < limit; i++) {
      const idx = custHeaderIndex(rows[i]);
      if (!('company' in idx)) continue;
      const score = Object.keys(idx).length;
      if (score < 2) continue; // 只认「公司」一列太容易误判说明文字
      if (!best || score > best.score) best = { rows: rows, headerRow: i, idx: idx, score: score };
    }
  });
  return best;
}

// erpEtypeid / erpEtypeName = 该 ERP 客户档案上指定的**经手人**（业绩归属）。
// 🚨 它跟 erpBtypeid 是同一笔绑定动作的两半，必须一起提交给 customers.save：
//    绑定/换绑/解绑时留着旧经手人 =「客户已换绑、开单却把业绩算给上一个业务员」，比没有更糟。
const EMPTY_FORM = { id: '', company: '', name: '', alias: '', phone: '', address: '', note: '', erpBtypeid: '', erpName: '', erpCode: '', erpEtypeid: '', erpEtypeName: '', linkOpenid: '' };

const ROLE_OPTIONS = [
  { value: 'visitor', label: '访客' },
  { value: 'wholesaler', label: '工程商' },
  { value: 'dealer', label: '经销商' },
  { value: 'admin', label: '管理员' }
];
const ROLE_LABEL = { visitor: '访客', wholesaler: '工程商', dealer: '经销商', admin: '管理员' };

// ── 两类客户的口径（需求口径，务必按这个来，不要再自行发挥）────────────────
//   ① 注册客户 = 自己注册过小程序的登录用户（users 集合）。
//   ② 手动客户 = 管理员在后台手动新增的档案（customers 集合）。
//   手动客户一旦被「合并」到某个注册用户，就从手动列表里**消失**，只留在注册客户列表，
//   手动填的信息转成该注册用户的备注（备注由云端 applyArchiveRemarks 写入）。
//   所以：手动列表里永远只有「未合并」的档案；合并过的只看注册列表。
//
// 注册客户分栏：全部 / 已映射 / 未映射 / 已合并 / 已授权 / 未授权
//   ⚠️「已合并」必然已授权：合并时云端 ensureAuthorizedOnMerge 会兜底授权，
//      所以「已合并」是「已授权」的子集，两个分栏都要能筛出来。
const REG_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'mapped', label: '已映射' },
  { key: 'unmapped', label: '未映射' },
  { key: 'merged', label: '已合并' },
  { key: 'auth', label: '已授权' },
  { key: 'unauth', label: '未授权' }
];
// 手动客户分栏：全部 / 已映射 / 未映射 / 已授权 / 未授权
//   没有「已合并」——合并过的已经挪到注册客户那边去了，这里不该再出现。
const ARCH_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'mapped', label: '已映射' },
  { key: 'unmapped', label: '未映射' },
  { key: 'auth', label: '已授权' },
  { key: 'unauth', label: '未授权' }
];

function isAuthorized(u) {
  if (!u) return false;
  const pa = u.pricesAuthorized || {};
  return u.role === 'wholesaler' || u.role === 'dealer' || u.role === 'admin' ||
    !!pa.wholesale || (pa.dealerBrands || []).length > 0;
}

// 权限徽章文本 + 配色（按角色）
function permInfo(u) {
  const role = (u && u.role) || 'visitor';
  const label = ROLE_LABEL[role] || role;
  let text = label;
  if (role === 'dealer' && (u.dealerBrands || []).length) {
    text = label + '（' + u.dealerBrands.length + '品牌）';
  } else if (role !== 'dealer' && u && u.wholesale) {
    text = label + ' · 成本价';
  }
  return { text: text, cls: 'perm-' + role };
}

// 注册客户行：把云端 users 记录铺成卡片用的显示模型。
// ⚠️ meta 一行摘要（手机 + ERP）在 JS 里拼好 —— WXML 里不能调方法。
// ⚠️ noOpenid：users 文档缺 _openid（早期云端 add 出来的老数据），
//    这类记录原来是直接被过滤掉的，人在列表里凭空消失。现在照样列出来并标黄。
function regRowOf(u, extra) {
  const ri = { role: u.role || 'visitor', wholesale: !!u.wholesale, dealerBrands: u.dealerBrands || [] };
  const erpBound = !!u.erpBound;
  const row = {
    kind: 'reg',
    openid: u.openid || '',
    docId: u.docId || '',
    noOpenid: !!u.noOpenid,
    cloudOnly: false,
    company: u.company || '', name: u.name || '', nick: u.nick || '', phone: u.phone || '',
    role: ri.role, wholesale: ri.wholesale, dealerBrands: ri.dealerBrands,
    merged: !!u.merged,
    archiveId: u.archiveId || '',
    erpBtypeid: u.erpBtypeid || '', erpName: u.erpName || '', erpCode: u.erpCode || '',
    // 业绩归属：云端把「档案上的经手人」与「erpCustomers 映射里的经手人」取了个有值优先
    erpEtypeid: u.erpEtypeid || '', erpEtypeName: u.erpEtypeName || '',
    erpBound: erpBound,
    erpShowName: u.erpName || u.erpCode || '',
    // 卡片上要能直接看出「这张单开了，业绩算谁」——不显示的话，
    // 管理员只能到开单时才从经手人输入框里发现，等于没有核对手段。
    erpHandlerShow: u.erpEtypeName || u.erpEtypeid || '',
    remarks: u.remarks || '',
    authorized: !!u.authorized || isAuthorized({ role: ri.role, pricesAuthorized: { wholesale: ri.wholesale, dealerBrands: ri.dealerBrands } }),
    perm: permInfo(ri),
    // ⚠️ 兜底要一路退到手机号：不少注册用户只登录过、没填公司也没同步微信昵称
    //    （userInfo 要用户单独授权），卡片上会显示成「（未填公司）」，管理员根本认不出是谁
    //    —— 这也是「人明明注册了，在客户管理里就是找不到」的表现之一。
    displayName: u.company || u.nick || u.name || (u.phone ? u.phone : ''),
    meta: '手机 ' + (u.phone || '未填') + ' · ERP ' + (erpBound ? (u.erpName || u.erpCode || '已映射') : '未映射 · 不可开单'),
    _open: false
  };
  return Object.assign(row, extra || {});
}

// 被排除在客户列表外的账号（role=admin）：**照样要显示出来**。
// 管理员看到「共 8 个只列出 6 个」时，必须能一眼确认少的那两个是谁 ——
// 否则只能靠猜（是不是数据丢了？是不是曹骞被误设成管理员了？）。
function adminRowOf(x) {
  return {
    kind: 'reg', isAdminRow: true,
    openid: x.openid || '', docId: 'admin_' + (x.openid || x.name || 'x'),
    noOpenid: !x.openid, cloudOnly: false,
    company: x.name || '', name: '', nick: '', phone: x.phone || '',
    role: 'admin', wholesale: true, dealerBrands: [],
    merged: false, archiveId: '',
    erpBtypeid: '', erpName: '', erpCode: '', erpBound: false, erpShowName: '',
    erpEtypeid: '', erpEtypeName: '', erpHandlerShow: '',
    remarks: '', authorized: true,
    perm: { text: '管理员', cls: 'perm-admin' },
    displayName: x.name || '（未填资料）',
    meta: '手机 ' + (x.phone || '未填') + ' · 管理员账号不列入客户',
    _open: false
  };
}

const { shareCard, timelineCard } = require('../../utils/share');
Page({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  },

  data: {
    isAdmin: false,

    /* ===== Tab ===== */
    tab: 'reg', // 'reg' = 注册客户（自己注册的）；'archive' = 手动新增客户（管理员建档）

    /* ===== ERP 客户映射（一键匹配） ===== */
    custImporting: false,
    custImportLog: '',

    /* ===== 列表 ===== */
    loading: true,
    keyword: '',
    archiveRows: [],   // 建档客户（全部）
    regRows: [],       // 注册登录客户（全部，含已关联 / 未建档）
    archiveFiltered: [],
    regFiltered: [],
    counts: { archive: {}, reg: {} },
    diag: null, // 云端诊断：库里多少 / 列出多少 / 未列入的是谁
    diagText: '', diagWarn: false, excluded: [],

    /* ===== 建档客户筛选 ===== */
    archFilters: ARCH_FILTERS,
    archSegment: 'all',
    /* ===== 注册客户筛选 ===== */
    regFilters: REG_FILTERS,
    regSegment: 'all',

    /* ===== 编辑弹层（建档客户新增 / 编辑 / 注册用户建档并合并） ===== */
    showForm: false,
    editingLinked: false, // 正在编辑的是否「已关联注册用户」：公司/姓名/手机只读（注册信息不可改）
    form: EMPTY_FORM,
    saving: false,

    /* ===== 关联注册用户弹层（建档客户 → 选注册用户合并） ===== */
    showUsers: false,
    users: [],
    shownUsers: [],
    userKeyword: '',
    linkingId: '',
    loadingUsers: false,

    /* ===== 选建档客户弹层（注册用户 → 合并到已有建档客户） ===== */
    showArchives: false,
    archPickList: [],
    archPickShown: [],
    archPickKeyword: '',
    archPickOpenid: '',
    loadingArchives: false,

    /* ===== 批量上传客户（Excel） ===== */
    impOpen: false,      // 上传面板
    impPaste: false,     // 粘贴录入子面板（开发者工具里唯一能跑通的导入方式）
    impText: '',
    impRows: [],         // 预览行
    impDup: 0,           // 与现有档案重复的行数
    impBad: 0,           // 公司名称缺失的行数
    impMode: 'add',      // add=追加（跳过重复） / overwrite=覆盖（更新重复）
    impBusy: false,
    impResult: '',       // 导入结果（常驻可复制，别只用 toast）
    impFileName: '',

    /* ===== 授权内联编辑（复用原授权管理面板） ===== */
    brands: BRANDS,
    brandOptions: [],
    editing: null,
    editRole: 'visitor',
    roleIndex: 0,
    editWholesale: false,
    editBrands: [],
    editBrandsText: '',
    editHint: '',
    roleLabels: ROLE_OPTIONS.map((o) => o.label),
    roles: ROLE_OPTIONS.map((o) => o.value)
  },

  onShow() {
    this.setData({ isAdmin: isAdmin() });
    this.refresh();
  },

  /* ================= 数据加载 ================= */
  // 两类客户各自成表：
  //   · 注册客户 = users 全集（云端已排好，含「已合并」标记）
  //   · 手动客户 = customers 里**未合并**的档案（合并过的已被云端挪走，这里不再出现）
  // ⚠️ 以前注册客户是「孤儿用户 + 档案上挂的 linkedUser」拼出来的，只要其中一条链断
  //    （用户不在返回集合里 / 档案指向的用户查不到），该用户就两边都不显示 ——
  //    这就是「部分注册用户在管理员页面找不到」的原因。现在一律以 users 全集为准。
  /* ================= 批量上传客户（Excel） ================= */
  // 入口放在「手动新增客户」Tab 的顶栏（新增客户旁边）。流程与「上传商品」一致：
  //   下载模板 → 填 → 选文件（真机）/ 粘贴录入（开发者工具）→ 预览 → 追加或覆盖 → 导入。
  // 🚨 导入只写档案基本信息，**不写 ERP 客户**：ERP 绑定必须走「一键匹配 ERP 客户」或逐条绑定，
  //    否则表格里的名字会被当成已绑定 ERP，绕过代客开单的红线。
  openImport() {
    if (!XLSX) {
      wx.showModal({
        title: '解析库未加载',
        content: '表格解析库缺失，暂时无法批量上传。请联系开发同学确认代码里包含 pages/admin/vendor/xlsx.full.min.js。',
        showCancel: false
      });
      return;
    }
    this.setData({ impOpen: true, impResult: '' });
  },

  closeImport() {
    this.setData({ impOpen: false, impPaste: false, impText: '' });
  },

  // ---------- 下载模板 ----------
  // 模板在前端用 SheetJS 现生成，列头与解析用的 CUST_HEADER_MAP 完全同源，
  // 不会出现「模板列头和解析器对不上」的坑。PC 微信直接存盘，其它环境用文档预览打开（可转发保存）。
  downloadCustTemplate() {
    if (!XLSX) { wx.showToast({ title: '解析库未加载', icon: 'none' }); return; }
    wx.showLoading({ title: '生成模板…' });
    try {
      const wb = this.buildCustWorkbook();
      const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      const buf = out instanceof ArrayBuffer ? out : (out && out.buffer ? out.buffer : out);
      const fs = wx.getFileSystemManager();
      const filePath = wx.env.USER_DATA_PATH + '/客户上传模板.xlsx';
      fs.writeFile({
        filePath: filePath, data: buf,
        success: () => this.saveCustTemplate(filePath),
        fail: () => { wx.hideLoading(); wx.showToast({ title: '生成失败，请重试', icon: 'none' }); }
      });
    } catch (e) {
      wx.hideLoading();
      wx.showToast({ title: '生成失败，请重试', icon: 'none' });
    }
  },

  saveCustTemplate(filePath) {
    wx.hideLoading();
    const openDoc = () => {
      wx.openDocument({
        filePath: filePath, fileType: 'xlsx', showMenu: true,
        fail: () => wx.showToast({ title: '打开失败，请换真机 / PC 微信重试', icon: 'none' })
      });
    };
    if (typeof wx.saveFileToDisk === 'function') {
      wx.saveFileToDisk({
        filePath: filePath,
        success: () => wx.showToast({ title: '模板已保存到本地', icon: 'success' }),
        fail: () => openDoc()
      });
    } else {
      openDoc();
    }
  },

  buildCustWorkbook() {
    const headers = ['公司名称', '姓名', '备注名', '电话', '地址', '备注'];
    const aoa = [
      ['客户上传模板（按第 2 行表头填写；上传前请删除下方示例行）'],
      headers,
      ['示例科技有限公司', '张三', '示例科技', '13800000000', '示例市示例区示例路 1 号', '上传前请删除此行']
    ];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 26 }, { wch: 12 }, { wch: 16 }, { wch: 16 }, { wch: 30 }, { wch: 24 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '客户上传模板');
    const tips = [
      ['填写说明'],
      ['1. 公司名称必填（订单与 ERP 开单都要显示），姓名选填；公司名称为空的整行会被跳过'],
      ['2. 备注名选填：填了以后订单列表优先显示它'],
      ['3. 地址选填：填了以后代客开单默认带出这个地址'],
      ['4. 导入只建客户档案，不绑 ERP 客户；ERP 绑定请用「一键匹配 ERP 客户」或逐条绑定'],
      ['5. 重复判定按「公司名称 + 姓名」：追加模式跳过，覆盖模式更新整条'],
      ['6. 不限条数：大表格一次选入即可，系统自动分批导入，无需拆表']
    ];
    const ws2 = XLSX.utils.aoa_to_sheet(tips);
    ws2['!cols'] = [{ wch: 70 }];
    XLSX.utils.book_append_sheet(wb, ws2, '填写说明');
    return wb;
  },

  // ---------- 选文件 / 粘贴 ----------
  pickCustFile() {
    const that = this;
    wx.chooseMessageFile({
      count: 1, type: 'file', extension: ['xlsx', 'xls'],
      success: function (res) {
        const f = res.tempFiles && res.tempFiles[0];
        if (!f) return;
        that.parseCustFile(f.path, f.name);
      },
      fail: function (err) {
        const msg = (err && err.errMsg) || '';
        if (msg.indexOf('cancel') < 0) wx.showToast({ title: '未选择文件', icon: 'none' });
      }
    });
  },

  parseCustFile(path, name) {
    const that = this;
    wx.showLoading({ title: '解析中…' });
    const fs = wx.getFileSystemManager();
    fs.readFile({
      filePath: path,
      success: function (r) {
        let located = null;
        try {
          const wb = XLSX.read(r.data, { type: 'array' });
          const tables = wb.SheetNames.map(function (n) {
            try { return XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '' }); } catch (e) { return []; }
          });
          located = custLocateTable(tables);
        } catch (e) {
          wx.hideLoading();
          wx.showToast({ title: '解析失败，请检查文件', icon: 'none' });
          return;
        }
        wx.hideLoading();
        if (!located) { wx.showToast({ title: '未找到客户表，请使用《客户上传模板》', icon: 'none' }); return; }
        that.buildCustPreview(located, name);
      },
      fail: function () { wx.hideLoading(); wx.showToast({ title: '读取文件失败', icon: 'none' }); }
    });
  },

  openCustPaste() { this.setData({ impPaste: true }); },
  closeCustPaste() { this.setData({ impPaste: false, impText: '' }); },
  onImpText(e) { this.setData({ impText: e.detail.value }); },

  confirmCustPaste() {
    const text = (this.data.impText || '').trim();
    if (!text) { wx.showToast({ title: '请先粘贴表格数据', icon: 'none' }); return; }
    const located = custLocateTable([custTextToMatrix(text)]);
    if (!located) { wx.showToast({ title: '未找到表头，请连同表头一起复制', icon: 'none' }); return; }
    this.buildCustPreview(located, '粘贴的数据');
  },

  // ---------- 预览 ----------
  buildCustPreview(located, fileName) {
    const matrix = located.rows || [];
    const idx = located.idx || {};
    const start = (located.headerRow || 0) + 1;
    if (matrix.length <= start) { wx.showToast({ title: '表格里没有数据行', icon: 'none' }); return; }

    // 与现有档案查重（「公司名称 + 姓名」，和云端 batchSave 同一口径）
    const exist = {};
    (this.data.archiveRows || []).forEach(function (c) {
      exist[String(c.company || '').trim() + '|' + String(c.name || '').trim()] = true;
    });

    const rows = [];
    const inFile = {};
    let dup = 0, bad = 0, sample = 0;
    for (let r = start; r < matrix.length; r++) {
      const line = matrix[r] || [];
      const pick = function (k) { return String(line[idx[k]] == null ? '' : line[idx[k]]).trim(); };
      const company = pick('company');
      const name = pick('name');
      if (!company && !name) continue; // 空行
      const row = {
        _k: 'r' + rows.length,
        company: company,
        name: name,
        alias: pick('alias'),
        phone: pick('phone'),
        address: pick('address'),
        note: pick('note'),
        _bad: false, _dup: false, _sample: false
      };
      if (CUST_SAMPLE.test(company)) { row._sample = true; sample++; }
      if (!company) { row._bad = true; bad++; }
      else {
        const k = company + '|' + name;
        if (exist[k] || inFile[k]) { row._dup = true; dup++; }
        inFile[k] = 1;
      }
      rows.push(row);
    }
    if (!rows.length) { wx.showToast({ title: '未解析到有效客户：「公司名称」列不能为空', icon: 'none' }); return; }
    this.setData({
      impRows: rows, impDup: dup, impBad: bad, impFileName: fileName || '',
      impPaste: false, impText: '', impResult: ''
    });
    if (sample) wx.showToast({ title: '含模板示例行，记得删掉', icon: 'none' });
  },

  onImpMode(e) { this.setData({ impMode: e.currentTarget.dataset.m }); },

  copyImpResult() {
    const t = this.data.impResult || '';
    if (!t) return;
    copySimple(t, '结果已复制');
  },

  // ⚠️ 不再限制 300 条：大表格（上千条）前端自动按 CHUNK 分批顺序提交，
  //    每批 ≤ 云端 batchSave 上限，单批都在 30s 预算内；管理员无需手动拆表。
  //    多批顺序执行：前一批写入后，后一批查重能正确命中（云端每批重新从库拉全量 existing）。
  async startCustImport() {
    const that = this;
    const rows = this.data.impRows || [];
    if (!rows.length) return;
    // 缺「公司 / 姓名」的行云端也会跳过：先说清楚，别让管理员以为全都导进去了
    if (this.data.impBad > 0) {
      const go = await new Promise(function (resolve) {
        wx.showModal({
          title: '有 ' + that.data.impBad + ' 行不完整',
          content: '公司名称为空的行无法建档，会被跳过。是否只导入其余 ' + (rows.length - that.data.impBad) + ' 条？',
          confirmText: '导入', cancelText: '取消',
          success: function (r) { resolve(!!r.confirm); }
        });
      });
      if (!go) return;
    }

    this.setData({ impBusy: true });
    const CHUNK = 200;           // 每批条数（< 云端 500 上限，留足余量）
    const mode = this.data.impMode;
    const total = rows.length;
    let added = 0, updated = 0, skipped = 0;
    const fails = [];
    try {
      for (let i = 0; i < total; i += CHUNK) {
        const sliceRows = rows.slice(i, i + CHUNK);
        const items = sliceRows.map(function (r) {
          return { company: r.company, name: r.name, alias: r.alias, phone: r.phone, address: r.address, note: r.note };
        });
        wx.showLoading({ title: '导入 ' + Math.min(i + CHUNK, total) + ' / ' + total });
        const res = await callFunction('customers', { action: 'batchSave', mode: mode, items: items });
        if (!res || res.success === false) throw new Error((res && res.errMsg) || '导入失败');
        added += (res.added || 0);
        updated += (res.updated || 0);
        skipped += (res.skipped || 0);
        (res.fails || []).forEach(function (f) { fails.push(f); });
      }
      const lines = ['新增 ' + added + ' 个 · 更新 ' + updated + ' 个 · 跳过重复 ' + skipped + ' 个（共 ' + total + ' 条）'];
      if (fails.length) {
        lines.push('未导入 ' + fails.length + ' 条：' + fails.slice(0, 8).join('；') + (fails.length > 8 ? ' …' : ''));
      }
      lines.push('ERP 客户需另行匹配：导入只建档案，不会绑 ERP');
      this.setData({ impResult: lines.join('\n'), impRows: [], impBusy: false });
      wx.showToast({ title: '导入完成', icon: 'success' });
      this.refresh(); // 列表要立刻反映新增的客户
    } catch (e) {
      this.setData({ impBusy: false, impResult: '导入中断（已导入部分）：' + String((e && e.message) || e) + '\n' + (fails.length ? '未导入 ' + fails.length + ' 条' : '') });
      wx.showModal({ title: '导入中断', content: '已导入部分客户，稍后可重新导入剩余（重复行会自动跳过）。\n' + String((e && e.message) || e), showCancel: false });
    } finally {
      wx.hideLoading();
    }
  },

  refresh(kw) {
    const that = this;
    this.setData({ loading: true });
    callFunction('customers', { action: 'list', kw: kw || '' }).then(function (res) {
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '读取失败');

      // ── 手动新增客户 ──
      // ⚠️ 口径：未关联的档案 +「它关联的那个注册账号已经不在了」的档案。
      //    删除注册用户时保留 linkedOpenid（openid 不变、重新注册能自动接回），
      //    若这里仍按「有 linkedOpenid 就隐藏」，那份档案会两边都看不见。
      const archives = (res.list || []).filter(function (c) { return !c.linkedOpenid || !c.linkedAlive; }).map(function (c) {
        const pr = c.perm || null;
        const role = (pr && pr.role) || 'visitor';
        return {
          kind: 'archive',
          _id: c._id,
          // linkedMissing：账号已被删除，档案替他保留着关联（重新注册后自动接回）
          linkedOpenid: c.linkedOpenid || '', linkedMissing: !!c.linkedMissing,
          company: c.company || '', name: c.name || '', alias: c.alias || '',
          phone: c.phone || '', address: c.address || '', note: c.note || '',
          erpBtypeid: c.erpBtypeid || '', erpName: c.erpName || '', erpCode: c.erpCode || '',
          erpEtypeid: c.erpEtypeid || '', erpEtypeName: c.erpEtypeName || '',
          erpHandlerShow: c.erpEtypeName || c.erpEtypeid || '',
          erpShowName: c.erpShowName || '', erpBound: !!c.erpBound,
          // 档案自带的价目预设（客户还没注册时也能先给价，合并后落到用户身上）
          permRole: role,
          permWholesale: !!(pr && pr.wholesale),
          permBrands: (pr && pr.dealerBrands) || [],
          authorized: !!c.authorized,
          perm: permInfo({ role: role, wholesale: !!(pr && pr.wholesale), dealerBrands: (pr && pr.dealerBrands) || [] }),
          mapped: !!c.erpBound,
          _open: false
        };
      });

      // ── 注册客户（云端返回的 users 全集）──
      const users = res.users || res.orphanUsers || [];
      const regRows = users.map(function (u) { return regRowOf(u); });

      // 被排除的账号（绝大多数是 role=admin）：并入列表但打标记，
      // 「管理员」分栏单独看，其余分栏与 Tab 计数都不含它们（管理员不是客户）。
      const diag = res.diag || null;
      const excluded = (diag && diag.excluded) || [];
      const adminRows = excluded.filter(function (x) { return x.reason === 'admin' && x.openid; })
        .map(function (x) { return adminRowOf(x); });
      const allRegRows = regRows.concat(adminRows);

      const archCounts = {};
      ARCH_FILTERS.forEach(function (f) { archCounts[f.key] = that.countArch(archives, f.key); });
      // 有管理员账号才显示「管理员」分栏，避免每次都多一个空筛选项
      const regFilters = adminRows.length ? REG_FILTERS.concat([{ key: 'admin', label: '管理员' }]) : REG_FILTERS;
      const regCounts = {};
      regFilters.forEach(function (f) { regCounts[f.key] = that.countReg(allRegRows, f.key); });

      that.setData({
        archiveRows: archives, regRows: allRegRows, excluded: excluded,
        regFilters: regFilters,
        counts: { archive: archCounts, reg: regCounts }, loading: false,
        // 诊断：库里多少 / 拉到多少 / 列出多少 / 未列入的是谁
        diag: diag,
        diagText: that.buildDiagText(diag, adminRows.length),
        diagWarn: that.buildDiagText(diag, adminRows.length, true)
      });
      that.applyFilter();
    }).catch(function (e) {
      that.setData({ loading: false });
      wx.showModal({ title: '读取失败', content: String((e && e.message) || e), showCancel: false });
    });
  },

  countArch(rows, key) {
    if (key === 'all') return rows.length;
    if (key === 'mapped') return rows.filter(r => r.erpBound).length;
    if (key === 'unmapped') return rows.filter(r => !r.erpBound).length;
    if (key === 'auth') return rows.filter(r => r.authorized).length;
    if (key === 'unauth') return rows.filter(r => !r.authorized).length;
    return 0;
  },
  countReg(rows, key) {
    if (key === 'admin') return rows.filter(r => r.isAdminRow).length;
    // 管理员不是客户：其余分栏一律不含管理员行，否则 Tab 上的客户数会被算多
    const base = rows.filter(r => !r.isAdminRow);
    if (key === 'all') return base.length;
    if (key === 'mapped') return base.filter(r => r.erpBound).length;
    if (key === 'unmapped') return base.filter(r => !r.erpBound).length;
    if (key === 'merged') return base.filter(r => r.merged).length;
    if (key === 'auth') return base.filter(r => r.authorized).length;
    if (key === 'unauth') return base.filter(r => !r.authorized).length;
    return 0;
  },
  // 诊断条文案：说清「少的那几个是谁、为什么不在列表里」，而不是只报一个数字差
  buildDiagText(diag, adminCount, warnOnly) {
    if (!diag || !diag.usersTotal) return '';
    const total = diag.usersTotal, shown = diag.usersShown;
    const names = ((diag.excluded) || []).filter(function (x) { return x.reason === 'admin'; })
      .map(function (x) { return x.name; }).join('、');
    const gap = total - shown - adminCount;
    if (gap > 0) {
      return '注册账号共 ' + total + ' 个：客户 ' + shown + ' 个' +
        (adminCount ? '，管理员 ' + adminCount + ' 个（' + (names || '未填资料') + '）' : '') +
        '，还有 ' + gap + ' 个查不到来源。在上方搜索框输入姓名 / 手机，可从云端补查出来。';
    }
    if (warnOnly) return '';
    return '注册账号共 ' + total + ' 个：客户 ' + shown + ' 个，管理员 ' + adminCount +
      ' 个（' + (names || '未填资料') + '）—— 管理员是操作员不是客户，默认不列入客户列表，可在「管理员」分栏查看。';
  },
  // 点诊断条：把未列入的账号名单完整列出来，可一键复制
  showExcluded() {
    const ex = this.data.excluded || [];
    if (!ex.length) { wx.showToast({ title: '没有被排除的账号', icon: 'none' }); return; }
    const lines = ex.map(function (x, i) {
      return (i + 1) + '. ' + x.name + (x.phone ? '（' + x.phone + '）' : '') +
        ' —— ' + (x.reason === 'admin' ? '管理员账号' : '记录缺 openid');
    });
    const text = lines.join('\n');
    wx.showModal({
      title: '未列入客户列表的账号',
      content: text,
      confirmText: '复制名单',
      cancelText: '关闭',
      success(r) { if (r.confirm) copySimple(text, '名单已复制'); }
    });
  },

  /* ================= Tab / 筛选 ================= */
  switchTab(e) {
    const t = e.currentTarget.dataset.tab;
    if (t === this.data.tab) return;
    this.setData({ tab: t }, () => {
      this.applyFilter();
      const kw = (this.data.keyword || '').trim();
      const n = t === 'reg' ? this.data.regFiltered.length : this.data.archiveFiltered.length;
      if (kw && n === 0) this.cloudSearch(kw);
    });
  },
  onKeyword(e) {
    const v = e.detail.value || '';
    this.setData({ keyword: v }, () => {
      this.applyFilter();
      const kw = v.trim();
      if (this._kwTimer) clearTimeout(this._kwTimer);
      if (!kw) return;
      // 本地翻不到才去云端查：避免每次输入都打一次云函数。
      // 本地列表本来就是 users 全集，本地没有 = 这一环漏了人（分页 / 缺字段），
      // 服务端按关键词正则兜底，把漏掉的那个人捞回来。
      this._kwTimer = setTimeout(() => {
        const n = this.data.tab === 'reg' ? this.data.regFiltered.length : this.data.archiveFiltered.length;
        if (n === 0) this.cloudSearch(kw);
      }, 600);
    });
  },
  // 服务端补查：本地列表漏人时的兜底通道（「曹骞这类注册用户在客户管理里看不见」）
  async cloudSearch(kw) {
    try {
      const res = await callFunction('customers', { action: 'list', kw: kw });
      if (!res || res.success === false) return;
      const users = res.users || res.orphanUsers || [];
      const have = {};
      this.data.regRows.forEach(function (r) { if (r.openid) have[r.openid] = 1; if (r.docId) have[r.docId] = 1; });
      const add = users.filter(function (u) { return !have[u.openid || ''] && !have[u.docId || '']; })
        .map(function (u) { return regRowOf(u, { cloudOnly: true }); });
      if (!add.length) return;
      const regRows = this.data.regRows.concat(add);
      const regCounts = {};
      const that = this;
      REG_FILTERS.forEach(function (f) { regCounts[f.key] = that.countReg(regRows, f.key); });
      this.setData({ regRows: regRows, counts: { archive: this.data.counts.archive, reg: regCounts } });
      this.applyFilter();
      wx.showToast({ title: '云端补到 ' + add.length + ' 位', icon: 'none' });
    } catch (e) { /* 补查失败不打断搜索 */ }
  },
  toggleNote(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const isReg = e.currentTarget.dataset.tab === 'reg';
    const arr = isReg ? this.data.regFiltered : this.data.archiveFiltered;
    const cur = arr[idx] || {};
    this.setData({ [(isReg ? 'regFiltered[' : 'archiveFiltered[') + idx + ']._open']: !cur._open });
  },
  // 删除注册客户（users 记录）：他下次打开小程序会重新注册成新访客。
  // 🚨 警示要写足：登录账号、授权、备注一起没，且不可撤销。
  async removeReg(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    if (op.noOpenid) { wx.showToast({ title: '该记录缺 openid，无法删除', icon: 'none' }); return; }
    const who = op.displayName || op.company || op.nick || '该客户';
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({
      title: '删除注册客户',
      content: '⚠️ 删除「' + who + '」后不可恢复：\n' +
        '· 他的登录账号、价目授权、客户备注会一起清除\n' +
        '· 下次打开小程序会重新注册成新访客，需要重新授权才能看价\n' +
        '· 已下的订单、报价单不受影响（按 openid 独立保存）\n' +
        (op.merged ? '· 他的客户档案与 ERP 客户绑定会保留，重新注册后自动接回（只需重新授权价目）\n' : '') +
        '\n确定删除？',
      confirmText: '确认删除'
    });
    if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
    wx.showLoading({ title: '删除中' });
    try {
      const res = await callFunction('customers', { action: 'deleteUser', openid: op.openid });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '删除失败');
      wx.showToast({ title: res.archivesKept ? '已删除 · 档案保留' : '已删除', icon: 'success' });
      this.refresh();
    } catch (err) {
      wx.hideLoading();
      wx.showModal({ title: '删除失败', content: String((err && err.message) || err), showCancel: false });
    }
  },
  onArchSegment(e) {
    const seg = e.currentTarget.dataset.seg;
    this.setData({ archSegment: seg });
    this.applyFilter();
  },
  onRegSegment(e) {
    const seg = e.currentTarget.dataset.seg;
    this.setData({ regSegment: seg });
    this.applyFilter();
  },
  applyFilter() {
    const kw = (this.data.keyword || '').trim().toLowerCase();
    const kwMatch = function (r) {
      if (!kw) return true;
      const hay = ((r.company || '') + (r.name || '') + (r.phone || '') + (r.nick || '') +
        (r.erpName || '') + (r.remarks || '') + (r.displayName || '')).toLowerCase();
      return hay.indexOf(kw) >= 0;
    };
    if (this.data.tab === 'archive') {
      const seg = this.data.archSegment || 'all';
      const match = function (r) {
        switch (seg) {
          case 'mapped': return r.erpBound;
          case 'unmapped': return !r.erpBound;
          case 'auth': return r.authorized;
          case 'unauth': return !r.authorized;
          default: return true;
        }
      };
      this.setData({ archiveFiltered: this.data.archiveRows.filter(function (r) { return match(r) && kwMatch(r); }) });
    } else {
      const seg = this.data.regSegment || 'all';
      const match = function (r) {
        switch (seg) {
          case 'mapped': return r.erpBound;
          case 'unmapped': return !r.erpBound;
          case 'merged': return r.merged;
          case 'auth': return r.authorized;
          case 'unauth': return !r.authorized;
          case 'admin': return !!r.isAdminRow;
          default: return !r.isAdminRow;
        }
      };
      this.setData({ regFiltered: this.data.regRows.filter(function (r) { return match(r) && kwMatch(r); }) });
    }
  },

  /* ================= 手动新增客户：新增 / 编辑 ================= */
  // 手动列表里只剩「未合并」的档案，全部字段都由管理员维护（没有注册用户资料来覆盖它）。
  openAdd() { this.setData({ showForm: true, editingLinked: false, form: Object.assign({}, EMPTY_FORM) }); },
  openEdit(e) {
    const c = this.data.archiveRows.find(x => x._id === e.currentTarget.dataset.id);
    if (!c) return;
    this.setData({ showForm: true, editingLinked: false, form: {
      id: c._id,
      company: c.company || '',
      name: c.name || '',
      alias: c.alias || '',
      phone: c.phone || '',
      address: c.address || '', note: c.note || '',
      erpBtypeid: c.erpBtypeid || '', erpName: c.erpName || '', erpCode: c.erpCode || '',
      // 经手人一并带进表单：管理员**不改绑定**直接保存时，这份值会原样提交回去，
      // 不会被 customers.save 的「未传则不动」逻辑误清，也不会平白丢失业绩归属。
      erpEtypeid: c.erpEtypeid || '', erpEtypeName: c.erpEtypeName || '',
      linkOpenid: ''
    } });
  },
  closeForm() { this.setData({ showForm: false }); },
  noop() {},
  onField(e) { this.setData({ ['form.' + e.currentTarget.dataset.field]: e.detail.value }); },

  // 搜索管家婆客户档案：erpApi queryCustomer（管理员）
  //
  // 公司名与 ERP 档案名常常对不上（「深圳市XX科技有限公司」↔「XX科技」），
  // 所以点进来先弹一个**可编辑的输入框**：默认带出公司名称，管理员可以改成 ERP 里的叫法再搜；
  // 清空不填就退回用公司名称（需求：不填默认为公司名称）。
  async pickErp() {
    const f = this.data.form;
    const that = this;
    if (f.erpBtypeid) {
      const items = [
        '当前已绑定：' + (f.erpName || f.erpBtypeid) + (f.erpCode ? '（' + f.erpCode + '）' : '')
          + (f.erpEtypeid ? ' · 经手人 ' + (f.erpEtypeName || f.erpEtypeid) : ' · 无经手人'),
        '重新搜索（可改关键词）',
        '手动清除绑定'
      ];
      wx.showActionSheet({
        itemList: items,
        success(r) {
          if (r.tapIndex === 0) return;
          // 清除绑定必须把经手人一起清掉：只清 btypeid/name/code 会留下一个
          // 指向「上一个 ERP 客户」的经手人，接着换绑新客户就串了业绩。
          if (r.tapIndex === 2) { that.setData({ 'form.erpBtypeid': '', 'form.erpName': '', 'form.erpCode': '', 'form.erpEtypeid': '', 'form.erpEtypeName': '' }); return; }
          that.askErpKeyword(f.erpName || f.company);
        },
        fail() {}
      });
      return;
    }
    this.askErpKeyword(f.company);
  },

  // 弹出可编辑的搜索框：content 预填默认关键词，placeholder 说明「留空用公司名」。
  askErpKeyword(defaultKw) {
    const that = this;
    wx.showModal({
      title: '搜索管家婆客户',
      content: String(defaultKw || ''),
      editable: true,
      placeholderText: 'ERP 客户名 / 编号，留空用公司名称',
      confirmText: '搜索',
      cancelText: '取消',
      success(r) {
        if (!r.confirm) return;
        let kw = String((r && r.content) || '').trim();
        if (!kw) kw = String((that.data.form.company || '')).trim(); // 不填 → 默认公司名
        if (!kw) { wx.showToast({ title: '请填公司名', icon: 'none' }); return; }
        that.searchErp(kw);
      },
      fail() {}
    });
  },
  async searchErp(kw) {
    const that = this;
    kw = (kw || '').trim();
    if (!kw) { wx.showToast({ title: '先填公司名再搜索', icon: 'none' }); return; }
    // 🚨 不能同步直调 erpApi（建会话 + 查档案必然撞 wx.cloud.callFunction 的 3 秒上限 -504003），
    //    走 driveJob 后台接力：建会话一步、查询一步，每步都远小于 3 秒。
    // 🚨 也不用 showLoading({mask:true})：会锁死整页，用户以为卡死（项目铁律）。
    let hits = [];
    let errMsg = '';
    let locked = false;
    try {
      const out = await driveJob({
        type: 'custQuery',
        payload: { keyword: kw },
        maxSteps: 8,
        stepDelay: 150,
        onProgress(p) {
          wx.showLoading({ title: String(p.progress || '搜索中…').slice(0, 14) });
        }
      });
      if (!out || !out.ok) {
        errMsg = (out && out.errMsg) || (((out && out.log) || []).join('\n')) || '搜索失败';
        locked = !!(out && out.result && out.result.locked);
      } else {
        hits = (out.result && out.result.list) || [];
      }
    } catch (e) { errMsg = String((e && e.message) || e); }
    wx.hideLoading();
    if (errMsg) {
      // 失败原因必须说得清：ERP 没配好 / 登不上 与「真的没这个客户」是两回事，不能都叫「没搜到」
      wx.showModal({
        title: locked ? 'ERP 账号已锁定' : '搜索 ERP 失败',
        content: errMsg + (locked ? '\n\n请在管家婆网页端确认账号解锁后再试。' : '\n\n请到「ERP 对接」检查账号配置与网络；配置正常仍失败请截图发技术。'),
        showCancel: false
      });
      return;
    }
    if (!hits.length) {
      // 红线：未绑定 ERP 客户的档案**禁止开单**，所以不能再提示「开单时会按公司名自动搜索」
      wx.showModal({
        title: '没搜到',
        content: 'ERP 里没有搜到「' + kw + '」相关的客户。\n\n公司名与 ERP 档案名常常不完全一致，可以换个叫法（简称 / 编号）再试。\n\n可以先保存档案（暂不绑定），但没有绑定 ERP 客户的档案不能开单到 ERP。',
        cancelText: '关闭',
        confirmText: '换关键词',
        success(r) { if (r && r.confirm) that.askErpKeyword(kw); },
        fail() {}
      });
      return;
    }
    // ⚠️ wx.showActionSheet 的 itemList 最多 6 项：命中项最多取 4 条，
    //    剩下两个位置留给「换个关键词」和「清除绑定」（超过 6 项会直接进 fail、一片空白）。
    const max = Math.min(hits.length, 4);
    // 候选里把「该 ERP 客户档案指定的经手人」一并标出来：管理员选的就是「这单的业绩算谁」，
    // 光看客户名选完再回表单看经手人是两步，容易选错。
    const items = hits.slice(0, max).map(h => (h.code ? h.code + ' · ' : '') + (h.name || '')
      + (h.etypeid ? '（经手人 ' + (h.etypeName || h.etypeid) + '）' : ''));
    items.push('换个关键词搜索');
    items.push('手动清除绑定');
    wx.showActionSheet({
      itemList: items,
      success(r) {
        if (r.tapIndex === max) { that.askErpKeyword(kw); return; }
        if (r.tapIndex > max) {
          that.setData({ 'form.erpBtypeid': '', 'form.erpName': '', 'form.erpCode': '', 'form.erpEtypeid': '', 'form.erpEtypeName': '' });
          return;
        }
        const h = hits[r.tapIndex];
        // 绑定 ERP 客户 = 同时把「这家客户的经手人」读回来存下。
        // 🚨 这是整条「业绩跟客户走」链路的**唯一入口**：ERP 的自动带出发生在前端 JS 里
        //    （goodpage.js，我们拿不到那份源码），走接口开单必须自己把经手人提交上去，
        //    所以只能在绑定时从 ERP 档案读回来、落到客户档案/映射表上。
        that.setData({
          'form.erpBtypeid': h.btypeid || '',
          'form.erpName': h.name || '',
          'form.erpCode': h.code || '',
          'form.erpEtypeid': h.etypeid || '',
          'form.erpEtypeName': h.etypeName || ''
        });
        wx.showToast({
          title: h.etypeid
            ? '已选，经手人 ' + (h.etypeName || h.etypeid)
            : '已选（该客户在 ERP 里没设经手人）',
          icon: 'none'
        });
      },
      fail() {}
    });
  },

  async save() {
    if (this.data.saving) return;
    const f = this.data.form;
    if (!f.company.trim()) { wx.showToast({ title: '请填写公司名称', icon: 'none' }); return; }
    this.setData({ saving: true });
    try {
      const res = await callFunction('customers', Object.assign({ action: 'save' }, f));
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      this.setData({ showForm: false });
      // 来自「未建档用户」的建档：保存后自动关联登录用户（关联会触发建档信息→备注同步）
      if (f.linkOpenid && res.id) {
        try { await callFunction('customers', { action: 'linkUser', id: res.id, openid: f.linkOpenid }); } catch (e) {}
      }
      wx.showToast({ title: '已保存', icon: 'success' });
      this.refresh();
    } catch (e) {
      wx.showModal({ title: '保存失败', content: String((e && e.message) || e), showCancel: false });
    } finally { this.setData({ saving: false }); }
  },

  async remove(e) {
    const id = e.currentTarget.dataset.id;
    const c = this.data.archiveRows.find(x => x._id === id);
    if (!c) return;
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({ title: '删除客户', content: '删除「' + c.company + ' · ' + c.name + '」？不影响其订单记录。', confirmText: '删除' });
    if (!cr.ok) return;
    try {
      const res = await callFunction('customers', { action: 'remove', id: id });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '删除失败');
      wx.showToast({ title: '已删除', icon: 'success' });
      this.refresh();
    } catch (err) { wx.showToast({ title: String((err && err.message) || err), icon: 'none' }); }
  },

  /* ================= 合并：建档客户 → 选注册用户 ================= */
  async openLink(e) {
    const id = e.currentTarget.dataset.id;
    this.setData({ showUsers: true, linkingId: id, users: [], shownUsers: [], userKeyword: '', loadingUsers: true });
    try {
      const res = await callFunction('adminGetUsers', {});
      const list = ((res && res.list) || []).map(u => ({
        openid: u.openid,
        label: (u.company || '无公司') + ' · ' + (u.name || u.nickName || '未填姓名') + (u.phone ? ' · ' + u.phone : '')
      }));
      this.setData({ users: list, shownUsers: list, loadingUsers: false });
    } catch (err) {
      this.setData({ loadingUsers: false });
      wx.showModal({ title: '读取用户失败', content: String((err && err.message) || err), showCancel: false });
    }
  },
  closeLink() { this.setData({ showUsers: false }); },
  onUserKeyword(e) {
    const kw = (e.detail.value || '').trim().toLowerCase();
    this.setData({ userKeyword: e.detail.value, shownUsers: this.data.users.filter(function (u) {
      return !kw || u.label.toLowerCase().indexOf(kw) >= 0;
    }) });
  },
  // 手动客户 → 合并进注册用户。合并后：
  //   · 这条档案从「手动新增客户」列表消失（只留在注册客户列表）
  //   · 手动填的公司 / 姓名 / 手机 / 地址 / 备注 / ERP 客户 转成该注册用户的备注
  //   · 该注册用户自动获得价目授权（已合并 ⇒ 已授权；档案预设了价目就用预设值）
  async doLink(e) {
    const openid = e.currentTarget.dataset.openid;
    if (!openid || !this.data.linkingId) return;
    const arch = this.data.archiveRows.find(x => x._id === this.data.linkingId);
    const target = this.data.regRows.find(x => x.openid === openid);
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({
      title: '合并到注册客户',
      content: '把「' + ((arch && arch.company) || '该客户') + '」合并到「'
        + ((target && target.displayName) || '该注册用户') + '」。\\n\\n合并后：手动列表里不再显示这条档案，手动填的信息转成该注册客户的备注，并自动为其开通价目授权。',
      confirmText: '合并'
    });
    if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
    try {
      const res = await callFunction('customers', { action: 'linkUser', id: this.data.linkingId, openid: openid });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '关联失败');
      this.setData({ showUsers: false });
      const auth = res.autoAuth && res.autoAuth.applied ? '，已自动开通「' + (res.autoAuth.role === 'dealer' ? '经销商' : '工程商') + '」价目' : '';
      wx.showToast({ title: '已合并' + auth, icon: 'success', duration: 2500 });
      this.refresh();
    } catch (err) {
      wx.showModal({ title: '合并失败', content: String((err && err.message) || err), showCancel: false });
    }
  },
  async unbind(e) {
    const id = e.currentTarget.dataset.id;
    try {
      const res = await callFunction('customers', { action: 'unbindUser', id: id });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '操作失败');
      wx.showToast({ title: '已解除关联', icon: 'success' });
      this.refresh();
    } catch (err) { wx.showToast({ title: String((err && err.message) || err), icon: 'none' }); }
  },

  /* ================= 合并：注册用户 → 选已有建档客户 / 新建建档客户 ================= */
  startMergeReg(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    const that = this;
    // 已合并过的注册客户不需要再合并，给「取消合并」把它退回手动列表
    if (op.merged) {
      wx.showActionSheet({
        itemList: ['取消合并（退回手动客户）'],
        success() { that.unmerge(e); },
        fail() {}
      });
      return;
    }
    wx.showActionSheet({
      itemList: ['合并到已有手动客户', '新建手动客户并合并'],
      success(r) {
        if (r.tapIndex === 0) that.openArchivePick(op.openid);
        else that.openOrphan(e); // 新建建档客户并关联（建档公司名会写入注册用户备注）
      },
      fail() {}
    });
  },
  openArchivePick(openid) {
    const list = this.data.archiveRows.map(function (a) {
      // 账号已注销的档案（linkedMissing）照样能合并给别人：合并会覆盖 linkedOpenid
      return { _id: a._id, company: a.company, name: a.name, linked: !!a.linkedOpenid && !a.linkedMissing, linkedOpenid: a.linkedOpenid };
    });
    this.setData({ showArchives: true, archPickOpenid: openid, archPickList: list, archPickShown: list, archPickKeyword: '', loadingArchives: false });
  },
  closeArchivePick() { this.setData({ showArchives: false }); },
  onArchPickKeyword(e) {
    const kw = (e.detail.value || '').trim().toLowerCase();
    this.setData({ archPickKeyword: e.detail.value, archPickShown: this.data.archPickList.filter(function (a) {
      return !kw || ((a.company + a.name).toLowerCase().indexOf(kw) >= 0);
    }) });
  },
  async doArchiveLink(e) {
    const archiveId = e.currentTarget.dataset.id;
    const openid = this.data.archPickOpenid;
    if (!archiveId || !openid) return;
    try {
      const res = await callFunction('customers', { action: 'linkUser', id: archiveId, openid: openid });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '合并失败');
      this.setData({ showArchives: false });
      wx.showToast({ title: '已合并', icon: 'success' });
      this.refresh();
    } catch (err) {
      wx.showModal({ title: '合并失败', content: String((err && err.message) || err), showCancel: false });
    }
  },

  /* ================= 代客开单 ================= */
  // 红线不变：只有「ERP 映射成功」的客户才能在 ERP 开单（未映射开单会走模糊搜索、开错人）。
  // 手动客户与注册客户两条入口，判据各自读自己那条数据，不再互相绕。
  startFor(e) {
    const c = this.data.archiveRows.find(x => x._id === e.currentTarget.dataset.id);
    if (!c) return;
    if (!c.erpBound) {
      wx.showModal({
        title: '不能开单到 ERP',
        content: '该客户还没绑定 ERP 客户。\n只有映射成功的客户才能在 ERP 开单（否则只能模糊搜索，容易开错人）。\n请先在「编辑客户」里绑定 ERP 客户，再开单。',
        showCancel: false
      });
      return;
    }
    this.goOrderFor({
      customerId: c._id, company: c.company || '', name: c.name || '',
      phone: c.phone || '', address: c.address || '', erpBtypeid: c.erpBtypeid || '',
      // ERP 名优先显示：管理员在首页/购物车横幅上要一眼确认「这张单开到 ERP 的哪个人」，
      // 档案里的公司名和 ERP 档案名不一致时，看公司名是核对不出来的。
      erpName: c.erpName || c.erpShowName || '', erpCode: c.erpCode || '',
      // 该档案若已关联注册用户，带上 openid：客户没在档案里填地址时，
      // 下单页可以回落到「他自己维护的地址簿」里的默认地址。
      openid: c.linkedOpenid || ''
    });
  },
  startForReg(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    if (!op.erpBound) {
      wx.showModal({
        title: '不能开单到 ERP',
        content: '该注册客户还没绑定 ERP 客户。\n只有映射成功的客户才能在 ERP 开单（否则只能模糊搜索，容易开错人）。\n请先到「编辑 / 合并建档」里绑定 ERP 客户，再开单。',
        showCancel: false
      });
      return;
    }
    this.goOrderFor({
      customerId: op.archiveId || '', company: op.company || '', name: op.name || '',
      nick: op.nick || '', phone: op.phone || '', address: '', erpBtypeid: op.erpBtypeid || '',
      // ERP 名优先显示（同 startFor）：注册客户常常只有微信昵称，看昵称无法核对 ERP 开给谁
      erpName: op.erpName || op.erpShowName || '', erpCode: op.erpCode || '',
      openid: op.openid || ''
    });
  },
  // 代客开单 = 记住「现在替谁下单」，然后去首页选货。
  // 🚨 以前只 setStorage + switchTab，首页**没有任何提示**，管理员看到的只是「跳到了产品列表」，
  //    根本不知道有没有生效（还会以为报错了）。现在：先弹一句明确反馈，首页顶部再常驻一条横幅。
  goOrderFor(info) {
    // 🚨 显示名优先级：**ERP 客户名 > 公司 > 微信昵称 > 姓名 > 手机号**。
    //    ① 注册客户（只登录过、没填公司名）以前 company / name 都是空 → 横幅显示成「· 」；
    //    ② 更关键的是：ERP 开单是按 ERP 档案名开出去的，档案名与公司名不一致时，
    //       横幅显示公司名，管理员核对不出「这张单到底开给了 ERP 的谁」→ 必须优先显示 ERP 名。
    //    两者不一致时把档案名降级为副标题（sub），既能核对又不会丢信息。
    const erpName = info.erpName || info.erpShowName || '';
    const localName = info.company || info.nick || info.name || info.phone || '该客户';
    const title = erpName || localName;
    const sub = (erpName && localName && localName !== erpName) ? localName : '';
    const payload = Object.assign({}, info, {
      title: title, sub: sub, erpName: erpName, titleFromErp: !!erpName
    });
    wx.setStorageSync('adminFor', payload);
    const who = title;
    wx.showToast({ title: '代客开单：' + who, icon: 'none', duration: 2500 });
    wx.switchTab({
      url: '/pages/index/index',
      fail() { wx.showToast({ title: '跳转首页失败，请从底部「产品」进入', icon: 'none' }); }
    });
  },

  /* ================= 注册用户建档并合并（手动档案并到注册客户身上） ================= */
  // 从这里建的档案保存后会立刻 linkUser → 档案从手动列表消失，信息转成注册客户备注。
  openOrphan(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    this.setData({ showForm: true, editingLinked: false, form: Object.assign({}, EMPTY_FORM, {
      company: op.company || op.nick || '', name: op.name || '', phone: op.phone || '', linkOpenid: op.openid
    }) });
  },
  // 取消合并：把档案从注册用户身上摘下来，档案重新回到「手动新增客户」列表。
  async unmerge(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op || !op.archiveId) return;
    const { confirm } = require('../../utils/modal');
    const cr = await confirm({
      title: '取消合并',
      content: '取消后「' + (op.displayName || op.company || op.name || '该客户') + '」回到「手动新增客户」列表，注册客户这边的备注会保留但不再同步。确定？',
      confirmText: '取消合并'
    });
    if (!cr.ok) { if (cr.raw) wx.showToast({ title: '弹窗失败：' + cr.raw, icon: 'none' }); return; }
    try {
      const res = await callFunction('customers', { action: 'unbindUser', id: op.archiveId });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '操作失败');
      wx.showToast({ title: '已取消合并', icon: 'success' });
      this.refresh();
    } catch (err) { wx.showToast({ title: String((err && err.message) || err), icon: 'none' }); }
  },

  /* ================= ERP 客户映射（一键匹配） ================= */
  async syncErpCust() {
    if (this.data.custImporting) return;
    const ok = await new Promise((resolve) => {
      wx.showModal({
        title: '一键匹配 ERP 客户',
        content: '将按每个客户的公司名去管家婆模糊查询客户档案：\n· 档案名完全一致 或 只搜到 1 条 → 自动写入映射；\n· 搜到多条（名字对不上）→ 保持未映射，列出候选等你逐条确认。\n\n点一次会一直跑到全部匹配完，无需重复点击。开始匹配？',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false)
      });
    });
    if (!ok) { wx.showToast({ title: '已取消，没改动', icon: 'none' }); return; }
    const that = this;
    this.setData({ custImporting: true, custImportLog: '正在连管家婆查询客户档案…' });
    try {
      // 🚨 同样不能同步直调：批量匹配要查 N 个客户（N 次 ERP 往返），必撞 3 秒上限。
      //    改走 custSync 任务，每个客户一步，进度实时可见。
      // 🚨 一次点完自动跑到底：每批最多 20 个，批与批之间自动衔接，不再弹「再点一次」；
      //    custImporting 全程为 true，杜绝重复点击。
      let done = 0, failed = 0, profiles = 0;
      let fails = [], okNames = [];
      let round = 0;
      let lastTodo = 0, lastBatch = 0, lastTotal = 0;
      while (round < 30) {
        round++;
        const out = await driveJob({
          type: 'custSync',
          payload: { limit: 50 },
          maxSteps: 70,
          stepDelay: 120,
          onProgress(p) { that.setData({ custImportLog: (round > 1 ? '（第 ' + round + ' 批）' : '') + String(p.progress || '') }); }
        });
        if (!out || out.ok === false) {
          throw new Error((out && out.errMsg) || (((out && out.log) || []).join('\n')) || '匹配失败');
        }
        if (out.soft) { // 单批超时：后台仍在继续，如实告知，不再空转
          that.setData({ custImportLog: '匹配较慢，后台仍在继续；稍后刷新页面查看结果（已匹配 ' + done + ' 个）' });
          break;
        }
        const res = out.result || {};
        done += res.done || 0;
        failed += res.failed || 0;
        profiles += res.profiles || 0;
        if (res.fails) fails = fails.concat(res.fails);
        if (res.okNames) okNames = okNames.concat(res.okNames);
        lastTodo = res.todo || 0; lastBatch = (lastBatch || 0) + (res.batch || 0);
        if (res.total) lastTotal = res.total;
        // 还有没处理完 → 自动进入下一批（不弹「再点一次」，不让管理员重复点）
        if (res.todo > res.batch && (res.done || 0) + (res.failed || 0) >= (res.batch || 0)) {
          continue;
        }
        break;
      }
      const log = [];
      log.push('共比对 ' + lastBatch + ' 个，匹配成功 ' + done + ' 个，需人工确认 ' + failed + ' 个');
      // 比对 0 个时说清是哪一种「没有」，别让管理员以为功能坏了
      if (!lastBatch) {
        log.push(lastTotal
          ? '（客户记录共 ' + lastTotal + ' 条：都已映射，或未填公司名 —— 公司名为空无法比对）'
          : '（客户档案为空，或全部未填公司名）');
      }
      if (profiles) log.push('同步更新客户档案 ' + profiles + ' 条');
      if (fails.length) log.push('需人工确认（保持未映射）：' + fails.slice(0, 10).join('、'));
      if (lastTodo > lastBatch) log.push('（后台已处理 ' + lastBatch + ' 个，剩余 ' + (lastTodo - lastBatch) + ' 个稍后刷新再点一次）');
      this.setData({ custImportLog: log.join('\n') });
      this.refresh();
      wx.showModal({
        title: done ? '匹配完成' : (failed ? '部分匹配完成' : '没有可匹配的映射'),
        content: log.join('\n'),
        showCancel: false
      });
    } catch (e) {
      this.setData({ custImportLog: '匹配失败：' + String((e && e.message) || e) });
      wx.showModal({ title: '匹配失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ custImporting: false });
    }
  },
  // ERP 客户映射的「经手人」回填。
  //
  // 业务背景（老板原话）：经常要帮同事开单，如果经手人填成自己，同事的客户开单就结算在自己名下。
  // 正解是「业绩跟着客户走」——而这要求在**绑定客户**那一刻就把该客户的经手人从 ERP 读回来。
  // 以前绑好的客户库里没有这个值，不补一遍，「跟客户走」对存量客户等于没生效。
  //
  // 🚨 只读 ERP 档案，不写任何单据；只认 btypeid 完全一致的命中，绝不按名字近似改映射。
  async syncHandlers() {
    if (this.data.custImporting) return;
    const ok = await new Promise((resolve) => {
      wx.showModal({
        title: '同步经手人',
        content: '按每家客户已绑定的 ERP 客户编号，去管家婆读取该客户指定的**经手人**（业绩归属）并记下来。\n\n'
          + '记下之后，给这家客户开单时会自动带上这位经手人 —— 帮同事开单也不会把业绩算到你自己头上。\n\n'
          + '只读取、不改任何单据。开始？',
        success: (r) => resolve(!!r.confirm),
        fail: () => resolve(false)
      });
    });
    if (!ok) { wx.showToast({ title: '已取消，没改动', icon: 'none' }); return; }
    const that = this;
    this.setData({ custImporting: true, custImportLog: '正在连管家婆读取客户经手人…' });
    try {
      let done = 0, noHandler = 0, failed = 0, lastTodo = 0, lastBatch = 0, lastTotal = 0;
      let fails = [], okNames = [];
      let round = 0;
      while (round < 30) {
        round++;
        const out = await driveJob({
          type: 'handlerSync',
          payload: { limit: 50 },
          maxSteps: 70,
          stepDelay: 120,
          onProgress(p) { that.setData({ custImportLog: (round > 1 ? '（第 ' + round + ' 批）' : '') + String(p.progress || '') }); }
        });
        if (!out || out.ok === false) {
          throw new Error((out && out.errMsg) || (((out && out.log) || []).join('\n')) || '同步失败');
        }
        if (out.soft) {
          that.setData({ custImportLog: '同步较慢，后台仍在继续；稍后刷新页面查看结果（已记下 ' + done + ' 个）' });
          break;
        }
        const res = out.result || {};
        done += res.done || 0;
        noHandler += res.noHandler || 0;
        failed += res.failed || 0;
        if (res.fails) fails = fails.concat(res.fails);
        if (res.okNames) okNames = okNames.concat(res.okNames);
        lastTodo = res.todo || 0; lastBatch = (lastBatch || 0) + (res.batch || 0);
        if (res.total) lastTotal = res.total;
        if (res.todo > res.batch && (res.done || 0) + (res.noHandler || 0) + (res.failed || 0) >= (res.batch || 0)) {
          continue;
        }
        break;
      }
      const log = [];
      log.push('共读取 ' + lastBatch + ' 家：记下经手人 ' + done + ' 家，该客户没设经手人 ' + noHandler + ' 家，查不到 ' + failed + ' 家');
      if (!lastBatch) {
        log.push(lastTotal
          ? '（共 ' + lastTotal + ' 条客户记录：都还没绑 ERP 客户，或都已有经手人）'
          : '（客户档案为空）');
      }
      if (okNames.length) log.push('已记下：' + okNames.slice(0, 10).join('、'));
      if (fails.length) log.push('查不到（建议重新绑定这几家）：' + fails.slice(0, 10).join('、'));
      if (lastTodo > lastBatch) log.push('（后台已处理 ' + lastBatch + ' 家，剩余 ' + (lastTodo - lastBatch) + ' 家稍后刷新再点一次）');
      this.setData({ custImportLog: log.join('\n') });
      this.refresh();
      wx.showModal({ title: done ? '同步完成' : '没有可同步的客户', content: log.join('\n'), showCancel: false });
    } catch (e) {
      this.setData({ custImportLog: '同步失败：' + String((e && e.message) || e) });
      wx.showModal({ title: '同步失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ custImporting: false });
    }
  },

  // 诊断「客户档案列名」（**全程只读**，一次写操作都不发）。
  //
  // 场景：同步经手人读不到，但人在管家婆里亲眼看到「基本信息 → 单位信息」列表
  //   **有「默认经手人」列**（值就是职员：郑印/兰越/张凯林…）⇒ 不是 ERP 没有，
  //   是我们问列的姿势不对（units 问错了，或这一列压根不由 units 决定）。
  //   继续盲猜 unit 编号没有意义：让 ERP 把宽列（units 1..40）与默认列集的
  //   实际返回**整行摊开**，再抓前端 JS 找这一列的真实配置。
  //   一次点击，日志里直接有答案，人复制回来就能按真实列名补上。
  async probeCustQuery() {
    if (this.data.custImporting) return;
    const that = this;
    this.setData({ custImporting: true, custImportLog: '正在诊断客户档案列名（只读，不会改动任何数据）…' });
    let out = null;
    try {
      out = await driveJob({
        type: 'probeCust',
        payload: {},
        // 阶段链：login → unitsA → unitsB → pages → bundle×2 → summary 共 7 步。
        // 单步被 3 秒上限掐断时驱动循环会多耗几步重试，7 步不够走完。
        maxSteps: 14,
        stepDelay: 250,
        pollId: 'probeCust',
        onProgress(p) { that.setData({ custImportLog: '诊断中…' + String(p.progress || '') }); }
      });
    } catch (e) {
      out = { ok: false, errMsg: String((e && e.message) || e || '未知错误'), log: [] };
    }
    this.setData({ custImporting: false });
    const log = (out && out.log) || [];
    if (out && out.ok) {
      this.setData({ custImportLog: log.join('\n') });
      wx.showModal({
        title: '诊断完成',
        content: '已把 ERP 客户档案实际返回的列名和值整行摊开（未改动任何数据）。\n\n'
          + '请点「复制」把完整日志发给开发：按真实列名补进候选表后，再点一次「同步经手人」即可。',
        showCancel: false
      });
      return;
    }
    const msg = (out && out.errMsg) || '诊断失败';
    this.setData({ custImportLog: '诊断失败：' + msg });
    wx.showModal({ title: '诊断失败', content: msg, showCancel: false });
  },

  copyCustLog() {
    const t = this.data.custImportLog || '';
    if (!t) return;
    copySimple(t, '日志已复制');
  },

  /* ================= 授权内联编辑 ================= */
  // 手动新增客户（还没注册 / 未合并）→ 预设价目权限**存在档案上**（customers.perm）。
  // 这样客户还没注册也能先给价；等他注册并合并时，这套权限会自动落到他的账号上。
  startPerm(e) {
    const c = this.data.archiveRows.find(x => x._id === e.currentTarget.dataset.id);
    if (!c) return;
    const roleIndex = this.data.roles.indexOf(c.permRole || 'visitor');
    this.setData({
      editing: { kind: 'archive', id: c._id, company: c.company, name: c.name },
      editRole: c.permRole || 'visitor',
      roleIndex: roleIndex < 0 ? 0 : roleIndex,
      editWholesale: !!c.permWholesale,
      editBrands: (c.permBrands || []).slice(),
      editHint: '这是手动客户的**预设价目**：客户还没注册小程序，权限先存在档案上；等他注册后由你合并，这套权限会自动落到他的账号。'
    }, () => this.loadBrands());
  },
  // 注册登录客户 → 编辑其权限（按 openid 授权，注册用户无需建档）
  startRegPerm(e) {
    const op = this.data.regRows.find(x => x.openid === e.currentTarget.dataset.openid);
    if (!op) return;
    const roleIndex = this.data.roles.indexOf(op.role);
    this.setData({
      editing: { kind: 'user', openid: op.openid, company: op.company, name: op.name },
      editRole: op.role || 'visitor',
      roleIndex: roleIndex < 0 ? 0 : roleIndex,
      editWholesale: !!op.wholesale,
      editBrands: (op.dealerBrands || []).slice(),
      editHint: op.merged ? '该注册客户已合并过手动档案，权限由你在这里直接调整。' : ''
    }, () => this.loadBrands());
  },

  cancelEdit() { this.setData({ editing: null }); },

  async loadBrands() {
    // 🚨 品牌选项必须与「品牌管理」页同源：优先取云端 brandMeta（含尚未录入商品的品牌），
    //    排除已删品牌（deleted），再以内置常量 + 商品实际用到的品牌兜底，最后保留当前已选。
    //    此前只认 BRANDS 常量 + 商品品牌 → 新增的品牌（还没录商品）永远不出现在放通列表里。
    let cloudNames = [];
    let cloudDeleted = [];
    try {
      const res = await callFunction('brandMeta', { action: 'get' });
      cloudNames = (res && res.items ? res.items : []).map((m) => m.name).filter(Boolean);
      cloudDeleted = (res && res.deleted ? res.deleted : []).filter(Boolean);
    } catch (e) { /* 云品牌读不到就退化为静态品牌 + 商品实际品牌，不阻断页面 */ }

    let dyn = [];
    try {
      const list = (await getAllProducts()) || [];
      const seen = {};
      list.forEach((p) => {
        const b = (p && p.brand) || '';
        if (b && !seen[b]) { seen[b] = true; dyn.push(b); }
      });
    } catch (e) { /* 取不到就退化为静态品牌，不阻断页面 */ }

    const all = [];
    // 1) 云端品牌配置优先（与品牌管理页同源）
    cloudNames.forEach((b) => { if (b && all.indexOf(b) < 0 && cloudDeleted.indexOf(b) < 0) all.push(b); });
    // 2) 内置常量品牌（锐捷/胜为）兜底
    BRANDS.forEach((b) => { if (b && all.indexOf(b) < 0 && cloudDeleted.indexOf(b) < 0) all.push(b); });
    // 3) 商品实际用到的品牌（库里有但云端/常量没列的）
    dyn.forEach((b) => { if (b && all.indexOf(b) < 0 && cloudDeleted.indexOf(b) < 0) all.push(b); });
    // 4) 当前已选品牌（即便被排除也要保留，否则编辑态会丢勾选）
    (this.data.editBrands || []).forEach((b) => { if (b && all.indexOf(b) < 0) all.push(b); });

    this.setData({ brands: all }, () => this.syncBrandOptions());
  },

  applyBrandSelection(sel) {
    const list = sel || [];
    const options = (this.data.brands || []).map((name) => ({
      name: name,
      on: list.indexOf(name) >= 0
    }));
    this.setData({
      brandOptions: options,
      editBrands: list,
      editBrandsText: list.join('、')
    });
  },

  syncBrandOptions() {
    this.applyBrandSelection(this.data.editBrands || []);
  },

  onRoleChange(e) {
    const idx = Number(e.detail.value);
    this.setData({ editRole: this.data.roles[idx], roleIndex: idx });
  },
  onWholesale(e) {
    this.setData({ editWholesale: e.detail.value });
  },
  onBrandToggle(e) {
    const idx = Number(e.currentTarget.dataset.index);
    const opts = (this.data.brandOptions || []).slice();
    if (!opts[idx]) return;
    opts[idx] = { name: opts[idx].name, on: !opts[idx].on };
    this.applyBrandSelection(opts.filter((o) => o.on).map((o) => o.name));
  },
  selectAllBrands() {
    this.applyBrandSelection((this.data.brands || []).slice());
  },
  clearBrands() {
    this.applyBrandSelection([]);
  },

  async saveEdit() {
    if (!this.data.editing) return;
    const { editing, editRole, editWholesale, editBrands } = this.data;

    if (editRole === 'dealer' && (!editBrands || editBrands.length === 0)) {
      wx.showModal({
        title: '未选择品牌',
        content: '经销商必须至少放通一个品牌；不选品牌的话，保存后仍然看不到经销商价。',
        showCancel: false
      });
      return;
    }

    wx.showLoading({ title: '保存中' });
    try {
      let res;
      if (editing.kind === 'archive') {
        // 手动客户：权限存在档案上（客户还没注册，users 里没有他）
        const arch = this.data.archiveRows.find(x => x._id === editing.id) || {};
        res = await callFunction('customers', {
          action: 'save',
          id: editing.id,
          company: arch.company || '', name: arch.name || '',
          permRole: editRole,
          permWholesale: editWholesale,
          permDealerBrands: editBrands
        });
      } else {
        res = await adminSetPerm({
          openid: editing.openid,
          role: editRole,
          wholesale: editWholesale,
          dealerBrands: editBrands
        });
      }
      if (!res || res.success === false) {
        throw new Error((res && res.errMsg) || '保存失败');
      }
      wx.hideLoading();
      wx.showToast({ title: '已保存', icon: 'success' });
      this.setData({ editing: null });
      this.refresh();
    } catch (e) {
      wx.hideLoading();
      wx.showModal({
        title: '保存失败',
        content: String((e && e.message) || e || '未知错误'),
        showCancel: false
      });
    }
  }
});
