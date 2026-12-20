const { themed } = require('../../../utils/theme');
// pages/admin/products/edit.js
// 商品新增 / 编辑（仅管理员）。
//  · 图片：wx.chooseMedia → 云存储，fileID 存 products.images（对外展示用，不入 ERP）。
//  · 价格三档 / 库存 / 参数（summary，卡片显示一行）/ 详细参数（params，详情页）：走 saveProduct 全量落库。
//  · ERP 映射：型号维度的 erpGoods 映射（下单开单读它），复用 erpApiVerifyGoods + erpSync.saveGoods，
//    不写进 products 文档——与「订单 → ERP 开单」链路保持同一数据源。
const { getProductDetail, invalidateProducts } = require('../../../services/product');
const { callFunction } = require('../../../utils/cloud');
const { isAdmin } = require('../../../utils/auth');
const { CATEGORIES, writeCatNameMap } = require('../../../utils/constants');
const { confirm } = require('../../../utils/modal');

// 类别 → 品牌归属：优先用类别自有 brand 字段，缺失时按 id 前缀兜底（与商品管理列表同口径）
function catBrandOf(cat) {
  if (cat && cat.brand) return cat.brand;
  const id = (cat && cat.id) || '';
  if (/^cat_ruijie_/.test(id)) return '锐捷';
  if (/^cat_shengwei_/.test(id)) return '胜为';
  return '';
}

// 读取端归一化：确保每条类别都带品牌字段（兜底用 id 前缀推算），
// 避免云端类别丢失 brand 时，编辑页按品牌过滤类别整组落空、下拉空白。
function normCats(list) {
  return (list || []).map(function (c) {
    return Object.assign({}, c, { brand: (c && c.brand) || catBrandOf(c) });
  });
}

// 🚨 类别必须「云端 ∪ 内置常量（∪ 传入的补充项）」合并，不能整包替换。
//    v1.1.6 起内置常量已彻底清空（用户要求删除 21 个内置类别），类别体系完全云端化；
//    首页与商品管理列表都是这个口径，这里保持一致。
function mergeCats(cloudCats, extra, deleted) {
  // 🚨 deleted：管理员已删除的类别 id，常量层与云端层一律排除（否则编辑页类别下拉里
  //    已删类别会持久复活——不只是首帧闪一下）。extra 层不过滤：它是「商品当前所挂类别」
  //    的补位（商品还挂在已删类别上时，下拉里要能显示当前值），属有意保留。
  const del = {};
  (deleted || []).forEach(function (d) { if (d) del[d] = 1; });
  const byId = {};
  CATEGORIES.forEach(function (c) { if (!del[c.id]) byId[c.id] = c; });
  (cloudCats || []).forEach(function (c) { if (c && c.id && !del[c.id]) byId[c.id] = c; });
  (extra || []).forEach(function (c) { if (c && c.id) byId[c.id] = c; });
  return normCats(Object.keys(byId).map(function (k) { return byId[k]; }));
}

function emptyProduct() {
  return {
    brand: '', categoryId: '', categoryName: '', model: '', unit: '',
    summary: '', params: [], images: [],
    // 🚨 价格初值是空串而不是 0：输入框显示「空」= 这一档没设，显示 0 = 真的 0 元。
    //    两者混在一起时，管理员没法判断自己看到的是「没填」还是「填了 0」（审计 P0-7）。
    retailPrice: '', wholesalePrice: '', dealerPrice: ''
  };
}

const { shareCard, timelineCard } = require('../../../utils/share');
Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 产品', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 产品' });
  },

  data: {
    isAdmin: false,
    id: '',
    isNew: true,
    loading: true,
    product: emptyProduct(),
    // 首帧为空：品牌/类别都等 loadMeta 从云端取回再填。
    // 🚨 这里以前预填的是 BRAND_META 常量 —— 那是「代码里有一份删不掉的数据」的入口之一，
    //    管理员在「品牌管理」删掉锐捷，编辑页下拉里它照样在。现在只认云端配置。
    brands: [],
    // 首帧为空：预填 CATEGORIES 会让已删除的类别在下拉里先闪一帧；loadMeta 合并（含 deleted 过滤）后填充
    categories: [],
    catOptions: [],         // 类别下拉展示项（按所选品牌过滤）
    catEmpty: false,          // 选了品牌但该品牌下无类别时为 true（提示先去商品管理加类别）
    brandIndex: 0,
    categoryIndex: 0,
    // 参数录入暂存
    paramLabel: '',
    paramValue: '',
    // ERP 映射
    erp: { erpCode: '', ptypeid: '', mapped: false, name: '', unit: '', stock: 0, verifying: false, matchType: '' },
    saving: false,
    deleting: false
  },

  async onLoad(query) {
    const admin = isAdmin();
    this.setData({ isAdmin: admin });
    if (!admin) { wx.showToast({ title: '仅管理员可操作', icon: 'none' }); return; }
    const id = (query && query.id) || '';
    this.setData({ id, isNew: !id });
    // 先拉品牌 / 类别下拉数据（云端优先），loadProduct 要靠它们算 brandIndex / categoryIndex
    await this.loadMeta();
    if (id) this.loadProduct(id);
    else this.setData({ loading: false });
  },

  // 品牌 / 类别下拉数据：**只认云端**（brandMeta / categoryMeta），代码里没有品牌/类别常量。
  // 品牌在这里不过滤 deleted：某个品牌被「删除」只是从首页横列与筛选里隐藏，
  // 它名下的商品还得能在编辑页里保留/改回这个品牌，否则一保存就把品牌抹了。
  async loadMeta() {
    try {
      const [brandRes, catRes] = await Promise.all([
        callFunction('brandMeta', { action: 'get' }),
        callFunction('categoryMeta', { action: 'get' })
      ]);
      const cloudBrandNames = (brandRes && brandRes.items ? brandRes.items : []).map(function (m) { return m.name; });
      const brandNames = [];
      cloudBrandNames.forEach(function (n) { if (n && brandNames.indexOf(n) < 0) brandNames.push(n); });

      const cloudCats = (catRes && catRes.items ? catRes.items : []);
      // deleted 取「云端 ∪ 本地」并集：与首页/管理页同口径，云端偶发返回空时本地兜底，
      // 保证已删类别不在类别下拉里复活。
      let deletedCats = (catRes && Array.isArray(catRes.deleted)) ? catRes.deleted.filter(Boolean) : [];
      try {
        const local = wx.getStorageSync('catDeletedLocal') || [];
        if (Array.isArray(local) && local.length) {
          const all = {};
          deletedCats.forEach(function (d) { if (d) all[d] = 1; });
          local.forEach(function (d) { if (d) all[d] = 1; });
          deletedCats = Object.keys(all);
        }
      } catch (e) { /* 读不到本地记录就只按云端 */ }
      const categories = mergeCats(cloudCats, [], deletedCats);
      // 记住已删清单：loadProduct 补位「商品当前所挂类别」时也要过滤常量/云端层，
      // 防止已删类别从这条路复活进编辑页下拉（当前类别自身由 extra 层保留）。
      this._deletedCats = deletedCats;

      this.setData({ brands: brandNames, categories: categories }, () => this.rebuildCatOptions());
      writeCatNameMap(categories);
    } catch (e) {
      // 云函数不可用时退回空下拉（仍按本地 deleted 记录过滤类别），不阻断编辑。
      // 🚨 品牌下拉留空而不是「假装有几个品牌」：以前这里塞的是 BRAND_META 常量，
      //    等于在云端读不到时凭空造出一份名单。现在保留商品自己的品牌（下面 loadProduct 会补），
      //    其余为空 —— 明确「没读到」，管理员可以退出重进，而不是对着假数据存一份错的。
      let localDel = [];
      try { localDel = wx.getStorageSync('catDeletedLocal') || []; } catch (e2) { localDel = []; }
      this._deletedCats = localDel;
      const fallbackCats = mergeCats([], [], localDel);
      this.setData({ brands: [], categories: fallbackCats }, () => this.rebuildCatOptions());
      writeCatNameMap(fallbackCats);
    }
  },

  // 类别下拉随所选品牌联动：brand 为空显示全部；选中品牌后只列该品牌下的类别。
  // 若已选类别不在新品牌范围内，自动清空，避免「品牌与类别不对应」。
  // 选了品牌但该品牌下没有任何类别时，置 catEmpty 提示先去商品管理添加。
  rebuildCatOptions() {
    const { categories, product, categoryIndex } = this.data;
    const brand = product.brand;
    const cur = product.categoryId;
    // 🚨 当前所挂类别必须永远留在选项里：早期导入数据/自定义类别的 brand 可能与商品 brand
    //    不一致（或类别 brand 字段丢失），只按品牌过滤会把它滤掉 → 回填被判定「不属于当前品牌」
    //    而清空 → 表现为「打开编辑页，已有类别的商品默认类别是空的」。
    const catOptions = brand
      ? categories.filter((c) => catBrandOf(c) === brand || c.id === cur)
      : categories.slice();
    let nextIndex = 0;
    if (cur) {
      const idx = catOptions.findIndex((c) => c.id === cur);
      if (idx < 0) {
        // 已选类别不属于当前品牌 → 清空，强制重新选择
        this.setData({ 'product.categoryId': '', 'product.categoryName': '' });
      } else {
        nextIndex = idx;
        // 🚨 picker 显示文本取的是 product.categoryName，历史商品文档常缺这个字段
        //    （早期导入只写了 categoryId）→ 即使索引回填正确，显示仍是空白。
        //    这里用选中项的名字回填，保证「已有类别的商品」打开就有值。
        const optName = catOptions[idx] && catOptions[idx].name;
        if (optName && product.categoryName !== optName) {
          this.setData({ 'product.categoryName': optName });
        }
      }
    }
    this.setData({ catOptions, categoryIndex: nextIndex, catEmpty: !!(brand && catOptions.length === 0) });
  },

  async loadProduct(id) {
    this.setData({ loading: true });
    try {
      // 🚨 必须 force：这里是**写回表单**的初值来源，绝不能吃首页那份瘦身缓存
      //    （缓存里没有成本价/经销商价、图册只有第一张）。吃到它 = 保存时把两档价刷成 0、
      //    把多图砍成一张，而且不可逆（审计 P0-7）。
      const p = await getProductDetail(id, { force: true });
      if (!p) { wx.showModal({ title: '商品不存在', content: '可能已被删除', showCancel: false }); this.setData({ loading: false }); return; }
      const product = Object.assign(emptyProduct(), {
        brand: p.brand || '', categoryId: p.categoryId || '', categoryName: p.categoryName || '',
        model: p.model || '', unit: p.unit || '',
        summary: p.summary || '', params: p.params || [], images: p.images || [],
        // 🚨 价格兜底改成 null 而不是 0：`p.wholesalePrice || 0` 会在「本来就没这一档价」时
        //    先显示 0，管理员一眼看去以为成本价是 0，保存就把 0 写回库。缺字段就留空，
        //    让人看见「没填」，而不是「填了 0」。
        retailPrice: p.retailPrice == null ? '' : p.retailPrice,
        wholesalePrice: p.wholesalePrice == null ? '' : p.wholesalePrice,
        dealerPrice: p.dealerPrice == null ? '' : p.dealerPrice
      });
      // 商品上挂了类别表里没有的类目（历史 / 测试数据 / 已被删除的类别）→ 补进下拉，
      // 否则重建 catOptions 时会判定「已选类别不属于该品牌」把 categoryId 清掉，
      // 表现为「打开编辑页类别变空白，保存后类目丢失」。
      // 🚨 补位合并必须带上 deleted：不传的话常量层 21 个已删类别会整组复活进下拉
      //    （v1.1.3 只堵了 loadMeta 的首帧，这里是第二条漏网路径）。当前类别靠 extra 层保留。
      let categories = this.data.categories;
      if (product.categoryId && !categories.some((c) => c.id === product.categoryId)) {
        categories = mergeCats([], categories.concat([{
          id: product.categoryId, name: product.categoryName || product.categoryId,
          icon: '📦', brand: product.brand || ''
        }]), this._deletedCats || []);
      }
      // 商品挂了「品牌配置里没有」的品牌（配置被删/改过名、导入数据自带）→ 先补进下拉。
      // 🚨 不补的话 brandIndex 会落到 0，界面上显示成别的品牌（用户以为商品被改了品牌），
      //    一旦动了这个 picker 就把错误的品牌存回去。品牌名单在代码里没有了，这条补位是必需的。
      let brands = this.data.brands || [];
      if (product.brand && brands.indexOf(product.brand) < 0) brands = brands.concat([product.brand]);
      const brandIndex = Math.max(0, brands.indexOf(product.brand));
      this.setData({ product, brands, brandIndex, categories, loading: false }, () => this.rebuildCatOptions());
      // 同步 ERP 映射
      this.loadErp(product.model);
    } catch (e) {
      this.setData({ loading: false });
      wx.showModal({ title: '读取失败', content: String((e && e.message) || e), showCancel: false });
    }
  },

  async loadErp(model) {
    if (!model) return;
    try {
      // 🚨 v1.4.4：改走 listGoodsMap，res.maps[model] 直接 O(1) 命中，不再为单型号拉全表。
      const res = await callFunction('erpSync', { action: 'listGoodsMap' });
      const hit = (res && res.maps && res.maps[model]) || null;
      if (hit) {
        this.setData({
          erp: {
            erpCode: hit.erpCode || '', ptypeid: hit.ptypeid || '',
            mapped: !!(hit.erpCode || hit.ptypeid), name: hit.erpName || '', unit: hit.unit || '', stock: hit.stock || 0,
            verifying: false
          }
        });
      }
    } catch (e) { /* ERP 映射读取失败不影响商品编辑 */ }
  },

  // ---------------- 字段 ----------------
  onBrand(e) {
    const i = Number(e.detail.value);
    this.setData({ brandIndex: i, 'product.brand': this.data.brands[i] }, () => this.rebuildCatOptions());
  },
  onCategory(e) {
    const i = Number(e.detail.value);
    const opts = this.data.catOptions;
    if (!opts[i]) return;
    this.setData({ categoryIndex: i, 'product.categoryId': opts[i].id, 'product.categoryName': opts[i].name });
  },
  onModel(e) { this.setData({ 'product.model': e.detail.value }); },
  onUnit(e) { this.setData({ 'product.unit': e.detail.value }); },
  onSummary(e) { this.setData({ 'product.summary': e.detail.value }); },
  onPrice(e) {
    const k = e.currentTarget.dataset.k;
    this.setData({ ['product.' + k]: e.detail.value });
  },

  // ---------------- 图片 ----------------
  chooseImage() {
    wx.chooseMedia({
      count: 9, mediaType: ['image'], sizeType: ['compressed'], sourceType: ['album', 'camera'],
      success: (res) => {
        const temps = (res.tempFiles || []).map((f) => f.tempFilePath);
        if (!temps.length) return;
        wx.showLoading({ title: '上传图片…' });
        Promise.all(temps.map((p) => this.uploadOne(p)))
          .then((ids) => {
            const images = this.data.product.images.concat(ids.filter(Boolean));
            this.setData({ 'product.images': images.slice(0, 9) });
            wx.hideLoading();
          })
          .catch(() => { wx.hideLoading(); wx.showToast({ title: '图片上传失败', icon: 'none' }); });
      }
    });
  },
  uploadOne(filePath) {
    const ext = (filePath.split('.').pop() || 'png').toLowerCase();
    const cloudPath = 'products/' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.' + ext;
    return new Promise((resolve, reject) => {
      wx.cloud.uploadFile({
        cloudPath, filePath,
        success: (r) => resolve(r.fileID),
        fail: (e) => reject(e)
      });
    });
  },
  removeImage(e) {
    const i = Number(e.currentTarget.dataset.i);
    const images = this.data.product.images.slice();
    images.splice(i, 1);
    this.setData({ 'product.images': images });
  },
  // 设为封面 = 把这张图移到第一位。封面就是 images[0]（列表卡片、首页货架、报价单取的都是它），
  // 保存时 saveProduct 发现 images[0] 变了会重算 300px 缩略图，不用手删旧图再加新图。
  setCover(e) {
    const i = Number(e.currentTarget.dataset.i);
    if (!(i > 0)) return;
    const images = this.data.product.images.slice();
    const pick = images.splice(i, 1)[0];
    if (!pick) return;
    images.unshift(pick);
    this.setData({ 'product.images': images });
  },

  // ---------------- 参数 ----------------
  onParamLabel(e) { this.setData({ paramLabel: e.detail.value }); },
  onParamValue(e) { this.setData({ paramValue: e.detail.value }); },
  addParam() {
    const label = (this.data.paramLabel || '').trim();
    const value = (this.data.paramValue || '').trim();
    if (!label || !value) { wx.showToast({ title: '请填参数名和值', icon: 'none' }); return; }
    const params = this.data.product.params.concat([{ label, value }]);
    this.setData({ product: Object.assign({}, this.data.product, { params }), paramLabel: '', paramValue: '' });
  },
  removeParam(e) {
    const i = Number(e.currentTarget.dataset.i);
    const params = this.data.product.params.slice();
    params.splice(i, 1);
    this.setData({ 'product.params': params });
  },

  // ---------------- ERP 映射 ----------------
  onErpCode(e) { this.setData({ 'erp.erpCode': e.detail.value }); },
  // ERP 编号是「可选的手工修正」而不是必填项：
  // 没填编号时不再拦下，直接拿型号去 ERP 里查（erpApi.verifyGoods 本来就是按型号查档案的），
  // 校验通过会把 ERP 真实编号回填到 erp.erpCode，之后保存映射照常可用。
  // 只有管理员**手动填了**编号，才做「编号与 ERP 实际编号是否一致」的比对。
  async verifyErp() {
    const model = (this.data.product.model || '').trim();
    const erpCode = (this.data.erp.erpCode || '').trim();
    if (!model) { wx.showToast({ title: '请先填型号', icon: 'none' }); return; }
    this.setData({ 'erp.verifying': true });
    wx.showLoading({ title: erpCode ? '校验ERP…' : '按型号校验…' });
    try {
      const v = await callFunction('erpApi', { action: 'verifyGoods', model: model, code: erpCode, ptypeid: this.data.erp.ptypeid });
      wx.hideLoading();
      this.setData({ 'erp.verifying': false });
      if (!v || v.success === false) {
        const reason = (v && (v.reason || v.errMsg)) || 'ERP 中未匹配到该型号';
        wx.showModal({
          title: '验证不通过',
          content: reason + (erpCode ? '\n\n不确定编号就把它清空再校验一次，会直接按型号到 ERP 里查。' : ''),
          showCancel: false
        });
        return;
      }
      const m = v.matched || {};
      // 容差命中（编号/名称包含）要显式提示人工核对：映射错一次，以后每张单都开错货
      const loose = m.matchType && m.matchType !== 'exact';
      this.setData({
        erp: Object.assign({}, this.data.erp, {
          ptypeid: m.ptypeid || this.data.erp.ptypeid,
          erpCode: m.erpCode || erpCode, name: m.name || '', unit: m.unit || '', stock: m.stock || 0,
          matchType: m.matchType || ''
        })
      });
      if (loose) {
        wx.showModal({
          title: '已匹配（容差）',
          content: '该型号与 ERP 商品的' + (m.matchType === 'code' ? '编号' : '名称') + '对得上（'
            + (m.name || m.erpCode || '') + '）。请核对是同一款商品后再保存映射。',
          showCancel: false
        });
      } else {
        wx.showToast({ title: '已匹配', icon: 'success' });
      }
    } catch (e) {
      wx.hideLoading();
      this.setData({ 'erp.verifying': false });
      wx.showModal({ title: '校验失败', content: String((e && e.message) || e), showCancel: false });
    }
  },
  async saveErp() {
    const model = this.data.product.model;
    const erpCode = (this.data.erp.erpCode || '').trim();
    const ptypeid = (this.data.erp.ptypeid || '').trim();
    if (!model) { wx.showToast({ title: '请先填型号', icon: 'none' }); return; }
    if (!erpCode && !ptypeid) { wx.showToast({ title: '请填ERP编号', icon: 'none' }); return; }
    wx.showLoading({ title: '保存映射…' });
    try {
      const res = await callFunction('erpSync', { action: 'saveGoods', model: model, erpCode: erpCode, ptypeid: ptypeid, unit: this.data.erp.unit || '' });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      this.setData({ 'erp.mapped': true });
      wx.showToast({ title: '映射已保存', icon: 'success' });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '保存失败', content: String((e && e.message) || e), showCancel: false });
    }
  },

  // 取消 ERP 映射：整条 erpGoods 记录删掉（与 erpSync.clearCustomer 同口径），
  // 而不是把字段清空 —— 留一条全空记录会让「已映射计数」与「表里条数」对不上，排查更乱。
  // 之前这里没有取消入口，管理员只能把编号清空再保存，而 saveErp 会因「请填ERP编号」拦下，
  // 结果就是「删不掉、卡片标识还是已映射」。
  async clearErp() {
    if (!this.data.erp.mapped) return;
    const model = this.data.product.model;
    const code = this.data.erp.erpCode || this.data.erp.ptypeid || '';
    const r = await confirm({
      title: '取消映射',
      content: '将删除「' + (model || '该型号') + '」的 ERP 映射' + (code ? '（' + code + '）' : '')
        + '。之后该型号不再从 ERP 取库存，开单也不再关联。确定？',
      confirmText: '取消映射',
      confirmColor: '#EF4444'
    });
    if (!r.ok) { if (r.raw) wx.showToast({ title: '弹窗失败：' + r.raw, icon: 'none' }); return; }
    wx.showLoading({ title: '取消中…' });
    try {
      const res = await callFunction('erpSync', { action: 'clearGoods', model: model });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '取消失败');
      // 状态就地复位：不刷新页面也能立刻看到「未映射」，避免管理员以为没生效
      this.setData({ erp: { erpCode: '', ptypeid: '', mapped: false, name: '', unit: '', stock: 0, verifying: false, matchType: '' } });
      wx.showToast({ title: '已取消映射', icon: 'success' });
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '取消失败', content: String((e && e.message) || e), showCancel: false });
    }
  },

  // ---------------- 保存 / 删除 ----------------
  async save() {
    if (this.data.saving) return;
    const p = this.data.product;
    if (!p.model || !p.model.trim()) { wx.showToast({ title: '型号不能为空', icon: 'none' }); return; }
    if (!p.categoryId) { wx.showToast({ title: '请选择类别', icon: 'none' }); return; }
    // 空价 = 不设置该档，**绝不发 0**：云端 buildDoc 会把「没传」识别成「沿用旧值」，
    // 而 0 会被当成真实价格写进库（成本价 0 → 下单 0 元）。这两个语义必须分开。
    const priceOr = (v) => {
      if (v === '' || v === null || v === undefined) return undefined;
      const n = Number(v);
      return isFinite(n) ? n : undefined;
    };
    const retail = priceOr(p.retailPrice);
    if (!(retail > 0)) { wx.showToast({ title: '零售价必须大于 0', icon: 'none' }); return; }
    this.setData({ saving: true });
    wx.showLoading({ title: '保存中…' });
    try {
      const res = await callFunction('saveProduct', {
        id: this.data.id || '',
        product: {
          brand: p.brand, categoryId: p.categoryId, categoryName: p.categoryName,
          model: p.model.trim(), unit: p.unit,
          summary: p.summary, params: p.params, images: p.images,
          // ⚠️ undefined 会在 JSON 序列化时被丢掉 → 云端按「没填」处理并沿用旧值
          retailPrice: retail,
          wholesalePrice: priceOr(p.wholesalePrice),
          dealerPrice: priceOr(p.dealerPrice)
        }
      });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '保存失败');
      invalidateProducts();
      // 🚨 saveProduct 是「同类别+同型号 upsert」：没带 id 但库里已有同型号时，
      //    会更新旧文档而不是新建（res.updated=true）。不区分提示的话，管理员会
      //    以为新增了一条，回列表却找不到「新行」——其实就是合并进了原有那条。
      if (res.updated) {
        wx.showToast({ title: '已合并更新同型号商品', icon: 'none', duration: 2500 });
      } else {
        wx.showToast({ title: '已保存', icon: 'success' });
      }
      setTimeout(() => wx.navigateBack(), res.updated ? 1200 : 500);
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '保存失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ saving: false });
    }
  },

  async remove() {
    if (this.data.deleting) return;
    const r = await confirm({ title: '删除商品', content: '删除后「' + (this.data.product.model || '该商品') + '」将从商品库移除，且不可恢复。确定？', confirmText: '删除', confirmColor: '#EF4444' });
    if (!r.ok) { if (r.raw) wx.showToast({ title: '弹窗失败：' + r.raw, icon: 'none' }); return; }
    this.setData({ deleting: true });
    wx.showLoading({ title: '删除中…' });
    try {
      const res = await callFunction('deleteProduct', { id: this.data.id });
      wx.hideLoading();
      if (!res || res.success === false) throw new Error((res && res.errMsg) || '删除失败');
      invalidateProducts();
      wx.showToast({ title: '已删除', icon: 'success' });
      setTimeout(() => wx.navigateBack(), 500);
    } catch (e) {
      wx.hideLoading();
      wx.showModal({ title: '删除失败', content: String((e && e.message) || e), showCancel: false });
    } finally {
      this.setData({ deleting: false });
    }
  }
}));
