const { themed } = require('../../../utils/theme');
// pages/admin/popup/popup.js
// 首页运营弹窗配置（管理端）
// · 总开关 + 多条弹窗（最多 5 条，按优先级排队，首页每天最多弹 1 次）
// · 图片上传到云存储，配置里只记 fileID；**点「保存」才真正写入** ——
//   避免「图传上去了、配置没存」的半成品（品牌 LOGO 那轮踩过这个坑）。
const { callFunction } = require('../../../utils/cloud');
const { isAdmin } = require('../../../utils/auth');
const fb = require('../../../utils/feedback');

const AUDIENCES = [
  { v: 'all', l: '所有人' },
  { v: 'guest', l: '未登录访客' },
  { v: 'member', l: '已登录用户（含已认证）' },
  { v: 'uncertified', l: '未认证用户（含访客）' },
  { v: 'certified', l: '已认证工程商 / 经销商' },
  { v: 'dealer', l: '仅经销商' },
  { v: 'admin', l: '仅管理员' }
];

// 🚨 v1.5.43 起 audience 是数组（多选，任一命中即弹）。
//    老数据是单字符串 → 按单元素数组兼容；空数组 = 所有人；
//    含 'all' 时其他勾选无意义 → 收敛成 ['all']（与云端 normAudience 同一口径）。
function audListOf(v) {
  const raw = Array.isArray(v) ? v : [v];
  const out = [];
  (raw || []).forEach(function (x) {
    const k = String(x == null ? '' : x).trim();
    if (AUDIENCES.some(function (a) { return a.v === k; }) && out.indexOf(k) < 0) out.push(k);
  });
  if (out.indexOf('all') >= 0) return ['all'];
  return out;
}
function audLabelOf(list) {
  const arr = audListOf(list);
  if (!arr.length) return '所有人';
  return AUDIENCES.filter(function (a) { return arr.indexOf(a.v) >= 0; })
    .map(function (a) { return a.l; }).join('、');
}
// checkbox-group 需要每项带 checked 标记（WXML 表达式不支持 indexOf 调用），在这里预拼好
function audChecksOf(list) {
  const arr = audListOf(list);
  return AUDIENCES.map(function (a) {
    return { v: a.v, l: a.l, checked: arr.indexOf(a.v) >= 0 };
  });
}

// 跳转目标里的「不跳转」：纯海报广告不指向任何页面，点图只关闭。
// 它必须排在 picker 第一位 —— 排在末尾的话运营照样会「随手选第一个」选了认证页。
const NO_TARGET = { path: '', label: '不跳转（纯图片广告：点图关闭）', tab: false };

// 型号归一化：只去空白 + 转大写，**绝不折叠 - 和 _**
// （与云端 popupMeta、前端 utils/popup 逐字一致；折叠了 AB-100 与 AB100 会串货）
function normModel(v) {
  return String(v == null ? '' : v).replace(/\s+/g, '').toUpperCase();
}
// 运营在文本框里怎么敲都行：换行、逗号、顿号、空格都能分
function parseModels(text) {
  const out = [];
  const seen = {};
  String(text || '').split(/[\n,，、;；]+/).forEach(function (x) {
    const k = normModel(x);
    if (!k || seen[k]) return;
    seen[k] = 1;
    if (out.length < 20) out.push(k);
  });
  return out;
}
function modelsToText(arr) {
  return (Array.isArray(arr) ? arr : []).join('\n');
}

function pad2(n) { return n < 10 ? '0' + n : '' + n; }
function ts2date(ts) {
  const n = Number(ts);
  if (!n) return '';
  const d = new Date(n);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}
function date2ts(s) {
  if (!s) return 0;
  const p = String(s).split('-');
  if (p.length !== 3) return 0;
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 0, 0, 0).getTime();
}
function wxP(fn, opt) {
  return new Promise(function (resolve, reject) {
    wx[fn](Object.assign({}, opt, { success: resolve, fail: reject }));
  });
}
// ⚠️ 不能写成 wxP('cloud.uploadFile')：wx['cloud.uploadFile'] 是 undefined，
//    云能力挂在 wx.cloud 对象上，必须单独一层。
function cloudP(method, opt) {
  return new Promise(function (resolve, reject) {
    wx.cloud[method](Object.assign({}, opt, { success: resolve, fail: reject }));
  });
}

Page(themed({
  data: {
    ready: false,
    isAdmin: false,
    loading: true,
    saving: false,
    uploading: false,
    masterOn: true,
    items: [],
    targets: [],
    edit: null,
    // 需要选商品的那个目标路径（由服务端 targets 里的 product:true 标记决定，
    // 不在前端硬编码 '/pages/product/detail' —— 页面改名时只改服务端一处）
    productPath: '',
    // 商品选择层
    selShow: false,
    kw: '',
    results: [],
    searching: false,
    searchErr: '',
    searchHint: '',
    err: ''
  },

  onLoad() {
    const ok = isAdmin();
    this.setData({ isAdmin: ok });
    if (!ok) { this.setData({ loading: false }); return; }
    this.load();
  },

  async load() {
    this.setData({ loading: true, err: '' });
    try {
      const res = await callFunction('popupMeta', { action: 'get' });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '读取失败');
      this.applyConfig(res);
      this.setData({ ready: true, loading: false });
    } catch (e) {
      this.setData({ loading: false, err: e.message || '读取失败' });
    }
  },

  applyConfig(res) {
    // 服务端只下发真实页面；「不跳转」是编辑用途的选项，加在这里。
    // 过滤掉空 path 再拼，避免保存后把上一次的「不跳转」项又拼一遍（越存越多）。
    const targets = ((res && res.targets) || []).filter(function (t) { return t && t.path; });
    const pickTargets = [NO_TARGET].concat(targets);
    const labelOf = {};
    pickTargets.forEach(function (t) { labelOf[t.path] = t.label; });
    const pTarget = pickTargets.filter(function (t) { return t.product; })[0];
    const productPath = pTarget ? pTarget.path : '';

    const items = ((res && res.items) || []).map(function (it) {
      const models = Array.isArray(it.boughtModels) ? it.boughtModels : [];
      // 条件摘要：列表里要能一眼看出「为什么不弹给某些人」，不然排查全靠猜
      let cond = '';
      if (models.length) cond = '买过 ' + models.length + ' 个型号即不弹';
      if (it.stopAfterClick) cond = cond ? (cond + ' · 点过后不再弹') : '点过后不再弹';

      const target = (it.action && it.action.target) || '';
      // 商品详情目标要显示具体是哪一款 —— 只写「指定商品详情」等于什么都没说，
      // 排查「点了进错商品」时根本没法核对。
      let targetLabel = labelOf[target] || (target ? target : NO_TARGET.label);
      if (productPath && target === productPath) {
        const pm = (it.action && it.action.productModel) || '';
        const pn = (it.action && it.action.productName) || '';
        targetLabel = pm ? ('商品：' + pm + (pn ? '（' + pn + '）' : '')) : '商品：未选定具体商品（不会弹）';
      }

      // 三个开关全关 = 纯图片广告。列表里用标题位显示这个状态：
      // 否则一条没标题的弹窗看起来像「漏填了」，其实是故意只放图。
      const bare = it.showText === false && it.showBtn === false && it.showSub === false;

      return Object.assign({}, it, {
        targetLabel: targetLabel,
        audienceLabel: audLabelOf(it.audience),
        condText: cond,
        titleFallback: bare ? '（纯图片广告）' : '（未填标题）',
        startText: ts2date(it.startAt),
        endText: ts2date(it.endAt)
      });
    });
    this.setData({
      masterOn: res.enabled !== false,
      items: items,
      targets: pickTargets,
      productPath: productPath
    });
  },

  // ── 总开关 / 单条开关：改完立刻存，不用再点保存 ──────────
  async onMaster(e) {
    const on = !!e.detail.value;
    this.setData({ masterOn: on });
    await this.save({ quiet: true });
  },

  async onItemToggle(e) {
    const i = Number(e.currentTarget.dataset.i);
    const items = this.data.items.slice();
    if (!items[i]) return;
    items[i] = Object.assign({}, items[i], { enabled: !!e.detail.value });
    this.setData({ items: items });
    await this.save({ quiet: true });
  },

  // ── 保存 ────────────────────────────────────────────────
  async save(opts) {
    const o = opts || {};
    if (this.data.saving) return;
    this.setData({ saving: true });
    try {
      const res = await callFunction('popupMeta', {
        action: 'save',
        enabled: this.data.masterOn,
        items: this.data.items
      });
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      this.applyConfig({ enabled: res.enabled, items: res.items, targets: this.data.targets });
      // 让首页重新判断一次：管理员保存后返回首页应当立刻看到效果，
      // 而不是要杀掉小程序重进（验收时最容易被当成「没生效」）。
      const app = getApp();
      if (app && app.globalData) app.globalData.popupDirty = true;
      // 服务端把「商品已不存在」的弹窗降级成了不跳转：必须说出来。
      // 否则运营看到的是一条保存成功的弹窗，点了却没反应，只能到现场才发现在哪出错。
      // 显式保存用 modal（这是实质结果变化，toast 一闪就看不见是哪一条）；
      // 切换开关那种静默保存只配一句 toast，不要为了一个已知问题反复打断操作。
      if (res.warnings && res.warnings.length) {
        if (o.quiet) {
          fb.error(res.warnings[0]);
        } else {
          wxP('showModal', {
            title: '有弹窗已改为不跳转',
            content: res.warnings.join('\n'),
            showCancel: false,
            confirmText: '知道了'
          }).catch(function () {});
        }
      } else if (!o.quiet) {
        fb.success('已保存');
      }
    } catch (e) {
      fb.error(e.message || '保存失败');
      if (o.quiet) this.load();   // 静默保存失败：把界面拉回服务端真实状态，别留一个假开关
    } finally {
      this.setData({ saving: false });
    }
  },

  // ── 编辑弹层 ────────────────────────────────────────────
  openAdd() {
    if (this.data.items.length >= 5) { fb.toast('最多 5 条弹窗'); return; }
    this.setData({
      edit: {
        mode: 'add', id: '',
        image: '', imageW: 0, imageH: 0,
        // 展示内容三开关：默认全开（常规形态），纯图广告需要运营主动关掉
        showText: true, showBtn: true, showSub: true,
        title: '', desc: '',
        btnText: '免费申请认证', subText: '今天不再提示',
        target: '/pages/auth/apply',
        targetIndex: this.targetIndexOf('/pages/auth/apply'),
        targetLabel: this.targetLabelOf('/pages/auth/apply'),
        productId: '', productModel: '', productName: '',
        audience: ['uncertified'], audienceChecks: audChecksOf(['uncertified']), audienceLabel: '未认证用户（含访客）', priority: 10,
        boughtText: '', stopAfterClick: false,
        startAt: 0, endAt: 0, startText: '', endText: '',
        enabled: true
      }
    });
  },

  openEdit(e) {
    const i = Number(e.currentTarget.dataset.i);
    const it = this.data.items[i];
    if (!it) return;
    const audList = audListOf(it.audience);
    const act = it.action || {};
    this.setData({
      edit: Object.assign({}, it, {
        mode: 'edit',
        target: act.target || '',
        targetIndex: this.targetIndexOf(act.target || ''),
        targetLabel: this.targetLabelOf(act.target || ''),
        // 商品 id 藏在 action 里，必须提到顶层给选择器用
        productId: act.productId || '',
        productModel: act.productModel || '',
        productName: act.productName || '',
        // 老数据没有这三个字段 → 视为显示（与云端默认值一致），
        // 否则打开编辑弹层时开关会呈现「关」，一保存就把文字全隐藏了。
        showText: it.showText !== false,
        showBtn: it.showBtn !== false,
        showSub: it.showSub !== false,
        audience: audList,
        audienceChecks: audChecksOf(audList),
        audienceLabel: audLabelOf(audList),
        // 型号在弹层里用多行文本框编辑，一行一个；保存时再解析成数组
        boughtText: modelsToText(it.boughtModels),
        stopAfterClick: !!it.stopAfterClick,
        startAt: Number(it.startAt) || 0,
        endAt: Number(it.endAt) || 0
      })
    });
  },

  closeEdit() {
    if (this._kwTimer) { clearTimeout(this._kwTimer); this._kwTimer = null; }
    this._kwAt = '';
    // 商品选择层是编辑层的子层，关编辑时必须一起关 —— 否则下次点「编辑」会先闪出一个上次的搜索结果
    this.setData({ edit: null, selShow: false });
  },

  onField(e) {
    const k = e.currentTarget.dataset.k;
    this.setData({ ['edit.' + k]: e.detail.value });
  },

  onFieldSwitch(e) {
    const k = e.currentTarget.dataset.k;
    this.setData({ ['edit.' + k]: !!e.detail.value });
  },

  // 弹层内部的空点击：不能让点击穿透到遮罩，否则点一下表单就把整个弹层关了
  noop() {},

  onPickTarget(e) {
    const i = Number(e.detail.value);
    const t = this.data.targets[i];
    if (!t) return;
    const path = t.path || '';
    const patch = {
      'edit.target': path,
      'edit.targetIndex': i,
      'edit.targetLabel': t.label || path || NO_TARGET.label
    };
    if (t.product) {
      // 切到「指定商品详情」而还没选商品 → 直接把选择器打开。
      // 否则运营选完跳转目标往下翻，看到一行「未选商品」还得自己猜能点。
      if (!(this.data.edit && this.data.edit.productId)) patch.selShow = true;
    } else {
      // 切走时清空商品：留下一个再也用不上的 id 只会让下次排查时误判
      patch['edit.productId'] = '';
      patch['edit.productModel'] = '';
      patch['edit.productName'] = '';
    }
    this.setData(patch);
  },

  /* ── 商品选择器 ────────────────────────────────────────
     商品库几千款，不能整包拉下来在端上筛（管理员的 getProducts 还要带三档价，最重）。
     只能搜索：服务端 popupMeta.searchProducts 按型号/名称正则窄查，最多 20 条。 */
  openProductPick() {
    this.setData({ selShow: true, kw: '', results: [], searchErr: '', searchHint: '' });
  },

  closeProductPick() { this.setData({ selShow: false }); },

  onKw(e) {
    const v = e.detail.value;
    this.setData({ kw: v });
    // 防抖：每敲一个字就发一次云函数，既慢又容易把上一次的回包盖掉
    if (this._kwTimer) clearTimeout(this._kwTimer);
    const self = this;
    this._kwTimer = setTimeout(function () {
      self._kwTimer = null;
      self.searchProducts(v);
    }, 400);
  },

  onKwConfirm() { this.searchProducts(this.data.kw); },

  async searchProducts(kw) {
    const k = String(kw == null ? '' : kw).trim();
    if (k.length < 2) {
      this.setData({ results: [], searching: false, searchErr: '', searchHint: '至少输入 2 个字（型号片段也行）' });
      return;
    }
    // 记下这次的关键词：回包时如果已经换了关键词，就丢掉这批结果（防乱序覆盖）
    this._kwAt = k;
    this.setData({ searching: true, searchErr: '', searchHint: '' });
    try {
      const res = await callFunction('popupMeta', { action: 'searchProducts', keyword: k });
      if (this._kwAt !== k) return;
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '搜索失败');
      this.setData({
        searching: false,
        results: res.list || [],
        searchHint: res.hint || (res.list && res.list.length ? '' : '没有匹配的商品')
      });
    } catch (e) {
      if (this._kwAt !== k) return;
      this.setData({ searching: false, results: [], searchErr: e.message || '搜索失败' });
    }
  },

  pickProduct(e) {
    const i = Number(e.currentTarget.dataset.i);
    const p = this.data.results[i];
    if (!p || !p.id) return;
    this.setData({
      'edit.productId': p.id,
      'edit.productModel': p.model || '',
      'edit.productName': p.name || '',
      selShow: false
    });
  },

  // 当前 target 在 picker 里的下标（0 = 不跳转）
  targetIndexOf(path) {
    const list = this.data.targets || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].path === (path || '')) return i;
    }
    return 0;
  },

  // 路径 → 人话。弹层里显示 '/pages/product/detail' 对运营毫无意义，
  // 更糟的是「我明明选的是商品详情，怎么显示一串英文」会被当成没选中。
  targetLabelOf(path) {
    const list = this.data.targets || [];
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].path === (path || '')) return list[i].label;
    }
    return path || NO_TARGET.label;
  },

  // 人群多选：checkbox-group 回传所有勾选值。勾了「所有人」直接收敛成 ['all']，
  // 让界面立刻反映「其他勾选已无效」，避免运营以为「所有人 + 仅经销商」是交集逻辑。
  onAudienceChange(e) {
    const list = audListOf(e.detail.value);
    this.setData({
      'edit.audience': list,
      'edit.audienceChecks': audChecksOf(list),
      'edit.audienceLabel': audLabelOf(list)
    });
  },

  onPriority(e) {
    const n = Math.max(0, Math.min(999, Number(e.detail.value) || 0));
    this.setData({ 'edit.priority': n });
  },

  onStartDate(e) {
    const ts = date2ts(e.detail.value);
    this.setData({ 'edit.startAt': ts, 'edit.startText': ts2date(ts) });
  },

  onEndDate(e) {
    const ts = date2ts(e.detail.value);
    this.setData({ 'edit.endAt': ts, 'edit.endText': ts2date(ts) });
  },

  clearStart() { this.setData({ 'edit.startAt': 0, 'edit.startText': '' }); },
  clearEnd() { this.setData({ 'edit.endAt': 0, 'edit.endText': '' }); },

  // ── 图片上传 ────────────────────────────────────────────
  async chooseImage() {
    if (this.data.uploading) return;
    let res;
    try {
      res = await wxP('chooseMedia', { count: 1, mediaType: ['image'], sizeType: ['original'], sourceType: ['album', 'camera'] });
    } catch (e) {
      return;   // 用户取消不算错误
    }
    const f = res && res.tempFiles && res.tempFiles[0];
    if (!f || !f.tempFilePath) return;
    // 超过 2MB 直接拦：首页弹窗是首屏资源，图越大越容易被网络拖住（预检 3 秒等不到就不弹了）
    if (f.size && f.size > 2 * 1024 * 1024) { fb.toast('图片超过 2MB，请压缩后再传'); return; }

    this.setData({ uploading: true });
    try {
      // 原始宽高：首页按比例算展示高度，不记宽高就只能按 3:4 硬猜（方图会被裁）
      let w = 0, h = 0;
      try {
        const info = await wxP('getImageInfo', { src: f.tempFilePath });
        w = info.width || 0;
        h = info.height || 0;
      } catch (e2) {}

      const ext = (function (p) {
        const m = /\.([A-Za-z0-9]+)$/.exec(p || '');
        const e3 = m ? m[1].toLowerCase() : 'jpg';
        return (e3 === 'jpeg' ? 'jpg' : e3);
      })(f.tempFilePath);
      const cloudPath = 'popups/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;

      const up = await cloudP('uploadFile', { cloudPath: cloudPath, filePath: f.tempFilePath });
      if (!up || !up.fileID) throw new Error('上传失败');

      this.setData({
        'edit.image': up.fileID,
        'edit.imageW': w,
        'edit.imageH': h
      });
      fb.success('图片已上传');
    } catch (e) {
      fb.error(e.message || '上传失败');
    } finally {
      this.setData({ uploading: false });
    }
  },

  removeImage() {
    this.setData({ 'edit.image': '', 'edit.imageW': 0, 'edit.imageH': 0 });
  },

  async previewImage() {
    const src = this.data.edit && this.data.edit.image;
    if (!src) return;
    // wx.previewImage 不认 cloud:// ，必须先换临时 https 地址
    try {
      if (/^cloud:\/\//.test(src)) {
        const r = await cloudP('getTempFileURL', { fileList: [src] });
        const u = r && r.fileList && r.fileList[0] && r.fileList[0].tempFileURL;
        if (!u) throw new Error('取地址失败');
        wx.previewImage({ urls: [u], current: u });
        return;
      }
      wx.previewImage({ urls: [src], current: src });
    } catch (e) {
      fb.toast('预览失败');
    }
  },

  // ── 提交编辑 ────────────────────────────────────────────
  async submitEdit() {
    const ed = this.data.edit;
    if (!ed) return;
    if (!ed.image) { fb.toast('请先上传弹窗图片'); return; }

    const showText = ed.showText !== false;
    const showBtn = ed.showBtn !== false;
    const showSub = ed.showSub !== false;

    // 「指定商品详情」必须已经选到一款商品：没选 = 点进去提示「商品不存在」。
    // 这里是最后一道前端拦截（服务端还会再校验一次并降级为不跳转）。
    const needProduct = !!(this.data.productPath && (ed.target || '') === this.data.productPath);
    if (needProduct && !ed.productId) {
      fb.toast('请先选择要跳转的商品');
      this.setData({ selShow: true });
      return;
    }

    const item = {
      id: ed.mode === 'edit' ? ed.id : '',
      enabled: ed.enabled !== false,
      image: ed.image,
      imageW: Number(ed.imageW) || 0,
      imageH: Number(ed.imageH) || 0,
      showText: showText,
      showBtn: showBtn,
      showSub: showSub,
      title: ed.title || '',
      desc: ed.desc || '',
      btnText: ed.btnText || '去看看',
      subText: ed.subText || '今天不再提示',
      // target 允许为空 = 纯图片广告（点图只关闭）。
      // 空串是合法值，必须原样存 —— 云端白名单里没有空串时会退化成 ''，两者等价。
      // 商品 id 单独放 productId：绝不用 '?id=xxx' 拼进 target，那会让白名单校验失效。
      action: {
        type: 'page',
        target: ed.target || '',
        productId: needProduct ? (ed.productId || '') : '',
        productModel: needProduct ? (ed.productModel || '') : '',
        productName: needProduct ? (ed.productName || '') : ''
      },
      audience: audListOf(ed.audience),
      boughtModels: parseModels(ed.boughtText),
      stopAfterClick: !!ed.stopAfterClick,
      priority: Number(ed.priority) || 0,
      startAt: Number(ed.startAt) || 0,
      endAt: Number(ed.endAt) || 0
    };

    const items = this.data.items.slice();
    if (ed.mode === 'edit') {
      const idx = items.map(function (x) { return x.id; }).indexOf(ed.id);
      if (idx >= 0) items[idx] = Object.assign({}, items[idx], item);
      else items.push(item);
    } else {
      items.push(item);
    }

    this.setData({ items: items, edit: null });
    await this.save();
  },

  // ── 删除 ────────────────────────────────────────────────
  async delItem(e) {
    const i = Number(e.currentTarget.dataset.i);
    const it = this.data.items[i];
    if (!it) return;
    const conf = await wxP('showModal', {
      title: '删除这个弹窗？',
      content: '删除后首页不再展示它，已上传的图片仍留在云存储。',
      confirmText: '删除',
      confirmColor: '#DC2626'
    });
    if (!conf || !conf.confirm) return;
    const items = this.data.items.slice();
    items.splice(i, 1);
    this.setData({ items: items });
    await this.save();
  },

  goBack() { wx.navigateBack(); }
}));
