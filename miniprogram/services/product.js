// services/product.js
// 商品数据层：一次取回「当前身份可见的全量商品」并做内存缓存，
// 分类切换 / 搜索全部走本地过滤 —— 避免每点一次分类就等一次云函数网络往返。
const { callFunction } = require('../utils/cloud');
const auth = require('../utils/auth');

// 缓存新鲜期：3 分钟内直接命中；超期也先用旧数据渲染，后台静默刷新（用户无感）
const TTL = 3 * 60 * 1000;

const cache = { key: '', list: null, ts: 0 };
const listeners = [];
let inflight = null; // { key, promise } 同一身份的并发请求去重
// 最近一次回源的真实来源：cloud=云端返回了商品 / mock=云端无数据走了本地示例 / error=云函数调用失败。
// 首页空状态会把它显示出来，用于快速区分「代码问题」和「数据问题」。
let lastSource = '';
// 最近一次回源失败的**原因**（errCode + 人话 message）。
// 🚨 必须记下来：只有它能把「云函数超时(-504003) / 未部署(-501000) / 返回体超限」分开，
//    否则页面上永远只有一句「云端调用失败」，排查只能靠猜（这次就是吃了这个亏）。
let lastError = null;

// ── 增量同步基线（v1.4.7）──：记下服务端返回的 syncAt（服务端时钟），
// 下次冷启动/回到首页只拉「since=syncAt 之后的 delta」，不再全量回源（~8s → 几KB）。
const SYNC_KEY = 'productsSyncAt';
const SYNC_MAX_AGE = 24 * 60 * 60 * 1000;   // 超过 24h 强制全量重建基线
const INCR_THROTTLE = 30 * 1000;            // 同会话内 30s 内不重复增量拉取
let lastSyncAt = 0;
let lastIncAt = 0;
// 本次加载实际走了哪条路：'incr'（增量）/ 'full'（全量）/ ''（还没加载过）。
// 仅用于首屏埋点与真机验收 —— 用户要确认「日常冷启动只拉今天改过的那几款」，
// 光看毫秒数分不清是缓存命中还是真的走了增量，必须把这个模式直接摆出来。
let lastMode = '';
function _loadSyncAt() {
  if (!lastSyncAt) { try { lastSyncAt = wx.getStorageSync(SYNC_KEY) || 0; } catch (e) {} }
  return lastSyncAt;
}
function _saveSyncAt(v) {
  // 旧版云函数不返回 syncAt → 不覆盖，降级走全量（部署顺序安全）
  if (!v || typeof v !== 'number' || v <= 0) return;
  lastSyncAt = v;
  try { wx.setStorageSync(SYNC_KEY, v); } catch (e) {}
}

// ── 上次已知的「服务端商品总数」（v1.5.5）──
// 用途：冷启动时判断磁盘这份基线是不是残缺的。残缺就直接走全量，
// 不必先白跑一趟增量（对管理员而言那趟要扫全表补价档窄带，是最贵的一次调用）。
const TOTAL_KEY = 'productsServerTotal';
function _loadKnownTotal() {
  try { return Number(wx.getStorageSync(TOTAL_KEY)) || 0; } catch (e) { return 0; }
}
function _saveKnownTotal(v) {
  const n = Number(v) || 0;
  if (n <= 0) return;   // 0 = 没取到标尺，不写（否则下次会误判成「服务端没有商品」）
  try { wx.setStorageSync(TOTAL_KEY, n); } catch (e) {}
}

// 身份指纹：角色 / 价目授权 / 放通品牌 任一变化都会让缓存自动失效，
// 不会出现「刚认证成经销商却还看到访客的价」这类串号问题。
function identityKey() {
  let role = 'visitor';
  let a = { wholesale: false, dealer: false, dealerBrands: [] };
  try {
    // 🚨 v1.5.125：指纹必须用「真实身份」而不是生效视角（getRole）。
    //    「管理员切经销商视角」只改管理入口显隐，价目权限与云端 getProducts 的下发口径都不变；
    //    用 getRole 会让每次切视角整包商品缓存（3000+ 款）失效重拉 —— 回源期间首页/购物车
    //    依赖商品列表补齐的项拿不到数据，表现为「原购物车/货架的商品看不到了」。
    role = auth.getRealRole() || 'visitor';
    // v1.8.64：公司管理员不再是管理员 —— 身份指纹只按真实 role（平台管理员才是 admin）
    a = auth.getPricesAuthorized();
  } catch (e) { /* 启动早期 getApp 未就绪，按访客算 */ }
  return [role, a.wholesale ? 1 : 0, a.dealer ? 1 : 0, (a.dealerBrands || []).join(','), a.showStock ? 1 : 0].join('|');
}

// 🚨 内置示例兜底已移除：真实商品只来自云端 getProducts。
//   库空（products 集合为空 / 云函数不可用）时直接返回空数组，前台显示空状态，
//   由用户到「商品管理 → 上传商品」导入真实数据。这样避免「看着有数据其实不在库里」的假象。
// 分页取（每页 100 款，5 页并行）。**只在主路径已经失败后才会被调用**，
// 所以正常路径一个字节都不变。它能同时救两类线上故障：
//   ① 云函数一次性扫全表逼近函数超时（每页只有一次查询，稳在 1 秒内）；
//   ② 返回体超过小程序 1MB 上限（每页 ≈120KB）。
// 每页独立容错：某一页失败只丢那一页的数据，绝不会让整体报错。
const PAGE = 400;
// 🚨 续拉并发与页大小（v1.5.5）：调用次数本身就是失败率的主因。
//    3086 款 = 31 次云函数调用（旧 PAGE=100），每次都要走一遍「查身份 + 读库存快照 + 分页查询」，
//    并发 8 时极易撞限流/3 秒超时 —— 只要有一页彻底失败，整条续拉就停在那儿。
//    改成 PAGE=400（单次返回体约 190KB，远低于 1MB 上限）+ 服务端首屏 1000 条：
//    3086 款只需 1 次首屏 + 1 轮续拉（约 6~9 次调用），失败面从 31 个点缩到 6 个点。
const PAGE_BATCH = 6;
const PAGE_MAX_ROUNDS = 200;   // 安全阀：最多 200 轮

// ── 完整性标尺（v1.5.4）──────────────────────────────────────────────
// 服务端回传的商品总数（0 = 没取到 / 详情查询 → 一律**不做**完整性校验）
let lastServerTotal = 0;
// 最近一次全量拉取是否完整（续拉中断 / 单页失败 → false）
let lastFetchComplete = true;

// 这份列表是不是「明显不完整」？
// 🚨 留 20% 余量吸收口径误差：管理员隐藏几十个商品、或服务端 total 与前端可见口径
//    有细微差异时，不该被判成「缺货」而每次冷启动都白跑一遍全量。
//    但「500 / 3086」这种量级差异必须命中 —— 那正是「只能出来 500 款」的真实形态。
function looksIncomplete(n, total) {
  const t = Number(total) || 0;
  if (t <= 0) return false;        // 没有标尺就不判断（宁可不动，也不能误清空）
  if (n >= t) return false;
  return n < t * 0.8;
}

// 单页拉取（内置一次重试）：返回 null = 这一页彻底没拿到。
// 🚨🚨 单页失败**绝不能当成「已拉完」**（v1.5.4 起）：旧写法 `.catch(()=>null)` + 「null 就停」
//    会让 8 个并发里任意一个抖动就把整条续拉掐断，停在首屏那 500 条上，且**看不出任何异常**。
function fetchOneSkip(s) {
  return callFunction('getProducts', { categoryId: '', skip: s, limit: PAGE })
    .catch(function () {
      return callFunction('getProducts', { categoryId: '', skip: s, limit: PAGE })
        .catch(function () { return null; });
    });
}

// 🚨 v1.5.41：每轮续拉拼完就 `onPartial` 一次，让页面「到一批渲染一批」。
//    以前只在**全部**续拉结束后才返回，3000 款要等 6~9 次调用全部落地才上屏；
//    现在 1000 → 3400 分两三次就能看到后面的货，中间批次失败也不影响已上屏的部分。
async function fetchPagesFrom(skipStart, list, onPartial) {
  let skip = skipStart;
  lastFetchComplete = true;
  for (let round = 0; round < PAGE_MAX_ROUNDS; round++) {
    const reqs = [];
    for (let i = 0; i < PAGE_BATCH; i++) reqs.push(skip + i * PAGE);
    const results = await Promise.all(reqs.map(fetchOneSkip));
    const ok = [];        // 拿到的页：{ s, r }
    const missed = [];    // 彻底失败的页
    results.forEach(function (r, i) {
      if (r) ok.push({ s: reqs[i], r: r });
      else missed.push(reqs[i]);
    });
    // 🚨 失败的页在**本轮末尾补拉一次**，而不是立刻放弃整条链：
    //    同批其余页的数据本身是好的，直接丢掉等于白跑一轮，还把小概率抖动坐实成「不完整」。
    if (missed.length) {
      const retry = await Promise.all(missed.map(fetchOneSkip));
      retry.forEach(function (r, i) {
        if (r) ok.push({ s: missed[i], r: r });
        else lastFetchComplete = false;
      });
    }
    // 按 skip 升序拼接：补拉页会乱序回来，不排回原位会让默认货架出现局部跳段。
    ok.sort(function (a, b) { return a.s - b.s; });
    let stop = false;
    ok.forEach(function (x) {
      const r = x.r;
      const part = (r && r.list) || [];
      if (part.length) list = list.concat(part);
      if (typeof r.total === 'number' && r.total > 0) lastServerTotal = r.total;
      if (r.hasMore !== true) stop = true;   // 只有**成功页**才能宣告「到底了」
    });
    // 本轮确实拿到了新数据 → 立刻交给调用方上屏（渲染异常绝不阻断续拉）
    if (onPartial && ok.length) {
      try { onPartial(list); } catch (e) { /* 渲染方异常不阻断续拉 */ }
    }
    // 补拉后仍有缺页：不再往后翻（后面接不上会留空洞），本次按不完整上报，交给下次重试。
    if (!lastFetchComplete) break;
    if (stop) break;
    skip += PAGE * PAGE_BATCH;
  }
  return list;
}

async function fetchPaged(onPartial) {
  const first = await callFunction('getProducts', { categoryId: '', skip: 0, limit: PAGE });
  _saveSyncAt(first && first.syncAt);
  lastServerTotal = Number(first && first.total) || 0;
  const list = (first && first.list) || [];
  if (!(first && first.hasMore === true)) { lastFetchComplete = true; return list; }
  if (onPartial && list.length) {
    try { onPartial(list); } catch (e) { /* 同上 */ }
  }
  const out = await fetchPagesFrom(PAGE, list, onPartial);
  if (looksIncomplete(out.length, lastServerTotal)) lastFetchComplete = false;
  return out;
}

async function fetchAll(onPartial) {
  try {
    // supportHasMore=true：告知服务端本版前端会处理 hasMore 续拉，允许对大目录
    // 全量限流（>500 款只回前 500 条 + hasMore）——避免返回体超 1MB 整次失败。
    // 旧版前端不带此标记，服务端对它们保持全量原样（部署顺序安全的版本开关）。
    const res = await callFunction('getProducts', { categoryId: '', supportHasMore: true });
    _saveSyncAt(res && res.syncAt);
    let list = (res && res.list) || [];
    // 云函数正常返回、但它自己报了「读库失败」（dbReady:false）：
    // 要按**读取失败**显示，绝不能当成「库里没有商品」——否则用户会以为数据被清空了。
    if (res && res.dbReady === false && !list.length) {
      lastSource = 'error';
      lastError = { code: 'SERVER_DB', message: (res.diag && res.diag.err) || '云函数读库失败' };
      return [];
    }
    lastError = null;
    if (!list.length) { lastSource = 'empty'; return []; }
    lastSource = 'cloud';
    // 服务端总数（完整性标尺，见 looksIncomplete）
    lastServerTotal = Number(res && res.total) || 0;
    // 🚨 首屏先渲染（v1.4.2）：主调用带回的前 500 条先通过 onPartial 上屏，
    //    余量在后台续拉——冷启动从「等全量 ~1900 条」变成「等 500 条」。
    //    onPartial 内部走 commit(…, notify)，首页订阅会在此时拿到第一屏数据。
    const more = !!(res && res.hasMore === true && list.length);
    lastFetchComplete = !more;   // 没有更多 = 这批就是全部；有更多 = 等续拉结果再说
    if (more && typeof onPartial === 'function') {
      try { onPartial(list); } catch (e) { /* 渲染方异常不阻断续拉 */ }
    }
    if (more) {
      // 服务端按 _id asc 稳定排序，从 list.length 续拉拼接，不重不漏。
      // 每轮续拉都会回调 onPartial —— 中间批次到了就先上屏，不等最后的尾巴。
      list = await fetchPagesFrom(list.length, list, onPartial);
      // 续拉跑完再核一次：长度仍明显少于服务端总数 → 中途有页失败，记不完整
      if (looksIncomplete(list.length, lastServerTotal)) lastFetchComplete = false;
    }
    return list;
  } catch (e) {
    // 主路径失败：换分页再试一次（超时 / 返回体超限都能救），成功就当没失败过。
    try {
      const list = await fetchPaged(onPartial);
      if (list.length) { lastError = null; lastSource = 'cloud'; return list; }
    } catch (e2) { /* 分页也失败：保留主路径的失败原因，绝不把它盖掉 */ }
    lastSource = 'error';
    lastError = {
      code: (e && e.errCode) || '',
      message: (e && e.message) || String(e || '')
    };
    return [];
  }
}

// 供页面展示数据来源（首页空状态诊断用）
function getDataSource() {
  return lastSource || 'cloud';
}

// 失败原因一行文案。**只此一份**：首页与管理页共用，避免两处说法不一致
//（历史上「一处自己拼一句、另一处又拼一句」导致同一故障出现两种说法）。
function getLastErrorText() {
  if (!lastError) return '';
  const code = lastError.code ? (' [errCode ' + lastError.code + ']') : '';
  return '失败原因：' + (lastError.message || '未知') + code;
}

// 🚨 严格取「数据库里的真实商品」——不回落到内置示例。**管理类页面必须用它。**
//    mockList 兜底是给「首页防空白」用的演示货，压根不在数据库里。一旦被当成真实商品管理：
//      ① 管理员看到 17 款假货，勾选/单删永远 notFound（"每个类别各留一个"，查了三遍的真凶）；
//      ② 拿它的库存 / 三档价做判断全是错的。
//    返回 { list, source }：source==='mock' 表示「云端库里没有商品，示例已被挡在门外」，
//    页面据此显示「数据库暂无商品」而不是把示例摆出来。
async function getRealProducts(options) {
  const force = !(options && options.force === false);
  const list = await getAllProducts({ force: force });
  const src = getDataSource();
  return { list: src === 'mock' ? [] : list, source: src };
}

// 🚨 冷启动落盘缓存（2026-10-19「每次打开小程序都要等很久」）：
//    内存缓存只在本次运行有效，**每次冷启动都要重新拉全量商品**（1900 款 = 云端 19 次
//    分页查询），首屏只能先看骨架屏 —— 这就是「很久」的来源。
//    这里把列表瘦身后写进 storage：下次启动先拿旧数据把货架铺出来（0 等待），
//    同时后台照常回源刷新（getAllProducts 的 TTL 逻辑不变，ts 置 0 = 立刻回源）。
//    🚨 只存**公开字段**：成本价 / 经销商价一律不落盘（那是按身份下发的，落盘等于
//       换账号也能从 storage 里翻出来）。命中缓存时先只显示零售价，回源后补齐三档。
const DISK_KEY = 'productsCacheV2';        // 元信息：{ key, ts, n(片数), total }
const CHUNK_PREFIX = 'productsCacheV2_c';  // 分片：productsCacheV2_c0 / c1 / …
// 🚨 v1.5.15 根治「参数显示比上传少一截」：旧 productsCacheV1 系列是 summary 被砍到 60 字
//   的年代写入的。即便 _slimProduct 已放宽到 1000 字，旧缓存不会被自动覆盖——
//   增量合并会沿用旧缓存里 60 字的 summary 再瘦身一遍，于是永远停在 60 字。
//   升版本号弃用旧 key，强制冷启动重新全量回源；并清掉 v1 残留片，避免两份缓存叠加占满
//   10MB storage 导致新缓存写失败（setStorageSync 抛异常 → catch 里整包作废 → 又回到每次冷启动全量回源）。
(function purgeLegacyV1() {
  try {
    wx.removeStorageSync('productsCacheV1');
    for (let i = 0; i < 32; i++) { try { wx.removeStorageSync('productsCacheV1_c' + i); } catch (e) { /* 忽略 */ } }
  } catch (e) { /* 忽略 */ }
})();
// 🚨🚨 storage 单 key 上限 1MB。商品涨到 3000+ 款后，整包瘦身 JSON 必然超 1MB：
//    旧实现把整包写进一个 key → setStorageSync 抛异常 → catch 里 removeStorageSync 把缓存删掉
//    → 每次冷启动都「未命中」，首屏永远在等全量回源（2026-10-26 真机实测 7038ms，回源占 4654ms）。
//    改成**分片存**，每片按字符预算保守切分（中文 1 字符≈3 字节，30 万字符最坏 ~900KB < 1MB）。
const CHUNK_MAX_CHARS = 300000;

function _slimProduct(p) {
  return {
    id: p.id, name: p.name, model: p.model,
    categoryId: p.categoryId || '', brand: p.brand || '',
    // 🚨 2026-11-03（审计 P0-7）：磁盘缓存是**给展示用的瘦身对象**，
    //    没有 wholesalePrice / dealerPrice，images 也只留第一张。
    //    打上 __slim 标记后，任何「要写回数据库」的入口（商品编辑页、批量改价）
    //    都能据此强制回源 —— 否则会拿一份缺字段的对象当表单初值，
    //    保存时把成本价/经销商价写成 0、图册砍成 1 张，且不可逆。
    __slim: 1,
    // 🚨 参数（summary）原被砍到 60 字 → 冷启动先渲的缓存只有 60 字，卡片显示「比上传少一截」。
    //    现与 saveProduct 落库上限(1000)对齐：磁盘缓存保留完整参数，冷启动显示即与上传一致。
    //    分片落盘按字符预算自动切片，1000 字/款 × 数千款仍在 10MB storage 预算内，不会导致写失败。
    summary: String(p.summary || '').slice(0, 1000),
    // 🚨 params 必须透传：详情页「详细参数」直接读缓存（getProductDetail 优先命中 peekProducts 缓存），
    //    若被砍掉则详情页该项整块为空 → 用户看到「产品详情中参数也不全」。卡片无 summary 时回退到 params 小标签也依赖它。
    params: Array.isArray(p.params) ? p.params : [],
    unit: p.unit || '', retailPrice: p.retailPrice, stock: p.stock,
    // 置顶状态要落盘：否则冷启动时先渲缓存（默认顺序）、回源后才跳到置顶顺序，货架会闪一下重排。
    pinned: p.pinned === 1 ? 1 : 0, pinOrder: Number(p.pinOrder) || 0,
    // v1.3.54 隐藏标记同样要落盘：管理员藏了商品，先渲缓存时不带上，会先看到一屏已隐藏商品、
    // 再突然消失 —— 比没隐藏更像故障。
    visHidden: p.visHidden === 1 ? 1 : 0,
    images: (p.images && p.images.length) ? [p.images[0]] : [],
    thumb: p.thumb || ''
  };
}

// 清掉全部缓存片 + 元信息。读 meta.n 才知道要清几片。
function _clearDisk() {
  try {
    const meta = wx.getStorageSync(DISK_KEY);
    if (meta && meta.n > 0) {
      for (let i = 0; i < meta.n; i++) { try { wx.removeStorageSync(CHUNK_PREFIX + i); } catch (e) { /* 忽略 */ } }
    }
  } catch (e) { /* 忽略 */ }
  try { wx.removeStorageSync(DISK_KEY); } catch (e) { /* 忽略 */ }
}

// 落盘防抖：一次冷启动 commit 会被调用 2~3 次（onPartial 的 500 条 → 全量 → commitProducts 重写）。
// 每次都是「_clearDisk + 同步写 4 片 × 360KB」，纯重复劳动，而且同步写会卡住主线程。
// 合并成「同一次数据只落一次盘」：内存 cache 仍同步更新（peekProducts 依赖它），只有磁盘写延后。
// 300ms 足够让 partial→全量的连续 commit 合并。
let _diskTimer = null;
function diskSaveDeferred(key, list) {
  if (_diskTimer) { clearTimeout(_diskTimer); _diskTimer = null; }
  _diskTimer = setTimeout(function () {
    _diskTimer = null;
    try { diskSave(key, list); } catch (e) { /* 落盘失败绝不影响业务主流程 */ }
  }, 300);
}

function diskSave(key, list) {
  if (!list || !list.length) return;
  // 受总存储 10MB 约束：货太多就宁可不缓存，也不能把别的数据挤掉
  if (list.length > 4000) return;
  const slim = list.map(_slimProduct);
  // 按字符预算切片
  const chunks = [];
  let cur = [], curLen = 2;
  for (let i = 0; i < slim.length; i++) {
    let s;
    try { s = JSON.stringify(slim[i]); } catch (e) { s = '{}'; }
    if (cur.length && curLen + s.length > CHUNK_MAX_CHARS) { chunks.push(cur); cur = []; curLen = 2; }
    cur.push(slim[i]);
    curLen += s.length + 1;
  }
  if (cur.length) chunks.push(cur);
  try {
    _clearDisk();   // 先清旧片：片数可能变少，残留旧片会让 diskLoad 读出错位数据
    for (let i = 0; i < chunks.length; i++) wx.setStorageSync(CHUNK_PREFIX + i, chunks[i]);
    wx.setStorageSync(DISK_KEY, { key: key, ts: Date.now(), n: chunks.length, total: slim.length });
  } catch (e) {
    // 任一片写失败：整包作废，绝不留半个缓存（半个 = 商品少一半，比没有更糟）
    _clearDisk();
  }
}

function _readChunks() {
  const meta = wx.getStorageSync(DISK_KEY);
  if (!meta || !meta.n) return null;
  const out = [];
  for (let i = 0; i < meta.n; i++) {
    const part = wx.getStorageSync(CHUNK_PREFIX + i);
    if (!Array.isArray(part) || !part.length) return null;  // 缺片 = 不完整，按没有处理
    for (let j = 0; j < part.length; j++) out.push(part[j]);
  }
  return out.length ? { meta: meta, list: out } : null;
}

function diskLoad(key) {
  try {
    const r = _readChunks();
    if (!r || r.meta.key !== key) return null;
    return r.list;
  } catch (e) { return null; }
}

// 🚀 冷启动「先铺货架」专用：**不校验身份指纹**，磁盘上有缓存就直接给。
//    安全性：落盘只有公开字段（零售价，无成本价/经销商价），先渲染不泄露任何权限数据；
//    登录完成后 applyFilter 会按真实身份重裁价档/隐藏商品 —— 最多闪一下，绝不会错价。
function peekProductsLoose() {
  try {
    const r = _readChunks();
    if (!r) return null;
    return dropHidden(r.list);
  } catch (e) { return null; }
}

// v1.3.54：把「用户端已隐藏」的商品从**本地缓存**里剔掉。
// 服务端 getProducts 已经过滤过一次，但冷启动先渲缓存的那一路走的是本地数据，
// 不过滤的话用户会先看到一屏本该消失的商品、再突然不见 —— 那比没隐藏更像故障。
// 🚨 管理员自己不受影响：他要看到自己藏了哪些货，并且随时能恢复。
// 🚨 登录态是否已落地。冷启动第一帧必然是 false：globalData.openid 只在 login 成功后才写入，
//    globalData.role 初值是 'visitor'（不是空），**不能**拿 role 当判据。
function _identityReady() {
  try {
    const g = (getApp() && getApp().globalData) || {};
    return !!g.openid;
  } catch (e) { return false; }
}

function dropHidden(list) {
  const arr = Array.isArray(list) ? list : [];
  // 🚨🚨 身份未落地时**一律不过滤**：此刻 isAdmin() 恒 false，会把管理员的隐藏商品
  //    当成「该藏起来」剔掉 → 自己藏的货自己看不见；更糟的是首页随后会
  //    commitProducts(this.all) 把这个残缺列表写回磁盘，形成「商品越用越少」的假象
  //    （直到某次登录后完整回源才补回）。
  //    为什么敢不过滤：磁盘缓存里的数据本来就是**上一次身份**筛过的，且只含公开字段；
  //    访客最多多看几毫秒，管理员则绝不会丢货。登录完成后 index.js 会用
  //    filterVisible() 按真实身份再裁一次，口径最终一致。
  if (!_identityReady()) return arr;
  // 🚨 v1.5.125：同 identityKey —— 用真实身份判管理员。管理员切经销商视角时后端仍按真实身份
  //    下发隐藏商品，若这里按生效视角（isAdmin()=false）剔除，会把隐藏商品从内存/磁盘缓存里删掉
  //    （还会以视角指纹落盘污染基线），导致管理员藏过的商品在货架上彻底「消失」。
  let admin = false;
  try { admin = !!auth.isRealAdmin(); } catch (e) { admin = false; }   // v1.8.64：公司管理员不再放通管理员可见性
  if (admin) return arr;
  return arr.filter(function (p) { return Number(p && p.visHidden) !== 1; });
}

// opts.noDisk    —— 只更新内存/通知，**不落盘**（首屏 500 条半成品绝不能成为基线）
// opts.partial   —— 数据不完整：**不刷新 cache.ts**，否则 TTL 内不再回源，
//                   半成品会被当成完整缓存一直用（「只能出来 500 款」就是这么锁死的）
function commit(key, list, notify, opts) {
  const o = opts || {};
  cache.key = key;
  cache.list = list;
  if (!o.partial) cache.ts = Date.now();
  if (!o.noDisk) {
    diskSaveDeferred(key, list);   // 内存同步、磁盘合并（见 diskSaveDeferred）
    // 顺手记下这次的服务端总数：下次冷启动据此判断磁盘基线是不是残缺的
    _saveKnownTotal(lastServerTotal);
  }
  if (notify) {
    // 🚨 同样过 dropHidden：静默回源是「后台刷新」，若不挡，用户会看到
    //    刚被隐藏的商品闪一下又出现（服务端口径与本地缓存口径必须一致）。
    const out = dropHidden(list);
    listeners.forEach(function (fn) { try { fn(out); } catch (e) { /* 页面已卸载 */ } });
  }
}

// 同步读缓存（身份一致且已加载）：页面用它判断「能否立即渲染、要不要显示骨架屏」
function peekProducts() {
  const key = identityKey();
  if (cache.list && cache.key === key) return dropHidden(cache.list);
  // 内存没有 → 试上次冷启动落盘的瘦身列表
  const disk = diskLoad(key);
  if (disk) {
    cache.key = key;
    cache.list = disk;
    cache.ts = 0;   // 视为已过期：getAllProducts 会先把旧数据给页面，同时后台回源刷新
    return dropHidden(disk);
  }
  return null;
}

// ── 增量合并（v1.4.7）──：把服务端返回的 delta 合进当前全量缓存。
//  · 普通商品（无 deletedAt）→ 按 id 覆盖（命中）或追加（新增）；
//  · 删除标记（deletedAt 真）→ 按 id 从缓存剔除（软删在云端已置位，这里只是本地同步）。
// 命中键统一用 id（与 getProducts 下发、磁盘缓存一致：p.id || p._id）。
function mergeDelta(base, delta) {
  const arr = Array.isArray(base) ? base.slice() : [];
  const del = Array.isArray(delta) ? delta : [];
  del.forEach(function (item) {
    if (!item || !item.id) return;
    const i = arr.findIndex(function (p) { return p && p.id === item.id; });
    if (item.deletedAt) {
      if (i >= 0) arr.splice(i, 1);
    } else if (i >= 0) {
      arr[i] = item;
    } else {
      arr.push(item);
    }
  });
  return arr;
}

// ── 价档窄带回填（v1.4.7）──
// 服务端在增量响应里附带一条「价档窄带」：每行 [主键, 成本价|null, 经销商价|null, 库存标识]。
// 为什么需要它：磁盘缓存**不落盘成本价/经销商价**（铁律：换账号也能从 storage 翻出来 = 越权），
// 所以冷启动后内存里没有价档基线。若只回「今天改过的那几款」，合并后其余 3000 款只剩零售价
// → 授权用户看到的价档全错，还会一路传导到购物车与报价单（utils/cart.js 取 auth.priceForRole）。
// ⚠️ 只在**内存**里回填；落盘仍走 _slimProduct（只留零售价）—— 铁律不破。
// ⚠️ 服务端只会下发**本账号该看的档位**：null = 无权/无值，不写。
// 🚨 v1.8.146 价档版本号：band 应用是**原地改对象**，而首页渲染层（_syncCache + diffPages
//    引用比较）感知不到同引用对象的字段变化 → 「进主页看不到成本/经销价，点别的类目才出来」。
//    这里每次真的写入了新值就 _tierVer++，首页把它拼进渲染缓存 key，band 一变缓存必失效。
let _tierVer = 0;
function applyTierBand(list, band) {
  if (!Array.isArray(list) || !list.length) return list;
  if (!Array.isArray(band) || !band.length) return list;
  const map = {};
  for (let i = 0; i < band.length; i++) {
    const row = band[i];
    if (!row || !row.length || !row[0]) continue;
    map[row[0]] = row;
  }
  let changed = false;
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || !p.id) continue;
    const row = map[p.id];
    if (!row) continue;
    if (row[1] != null && row[1] !== p.wholesalePrice) { p.wholesalePrice = row[1]; changed = true; }   // 成本价
    if (row[2] != null && row[2] !== p.dealerPrice) { p.dealerPrice = row[2]; changed = true; }       // 经销商价
    if (row[3] && row[3] !== p.stockStatus) { p.stockStatus = row[3]; changed = true; }               // 库存标识 '' = 无快照，不覆盖
  }
  if (changed) _tierVer++;
  return list;
}

// v1.8.146：价档版本号（applyTierBand 实际写入新值时递增）。
// 首页渲染缓存 key 必须带上它：band 是原地改对象，渲染层靠引用比较察觉不到字段变化，
// 不带版本号就会出现「进主页看不到成本/经销价，点别的类目才刷出来」。
function getTierVersion() { return _tierVer; }

// 当前身份是否需要价档/库存档位。
// ⚠️ 这个函数**只用于诊断/兜底**，不作为「能不能用增量」的判据 ——
//    冷启动时 loadProductsInc 与登录是并行的，此刻本地身份可能还是「访客」，
//    若拿它当判据，管理员会被误判成「不需要价档」→ 拿到空窄带 → 只剩零售价。
//    真正的判据是服务端回的 tierNeeded（服务端按库里真实的 pricesAuthorized 判定）。
function needsTier() {
  try {
    const a = auth.getPricesAuthorized() || {};
    if (a.wholesale || a.dealer || a.showStock) return true;
  } catch (e) { /* 启动早期取不到，按访客算 */ }
  try { if (auth.isAdmin()) return true; } catch (e) { /* ignore */ }
  return false;
}

// 拉取 since 之后的 delta 并合并进当前缓存（cache.list 必须已存在 = 有基线可合并）。
// 返回 { needFull } 让调用方决定是否降级全量；成功时直接写入缓存 + 落盘 + 更新基线。
async function fetchIncremental(since, key) {
  try {
    const res = await callFunction('getProducts', { since: since });
    if (!res || res.forceFullSync) return { needFull: true };
    const list = (res.list || []);
    if (!cache.list || !cache.list.length) return { needFull: true };  // 没有基线可合并 → 全量
    // 🚨🚨 窄带必须到位才敢用增量（判据**只认服务端**的 tierNeeded）：
    //   ① res.tierBand === undefined → 服务端是旧版本（没这能力）→ 一律降级全量（保守，绝不赌）；
    //   ② res.tierNeeded === true 但窄带为空 → 服务端说「这个账号有权档」却没给出来
    //      → 说明窄带取失败 → 降级全量。
    //    为什么不用客户端身份来判：冷启动时本页与登录并行，本地身份可能还没落地，
    //    拿它当判据会让**管理员**拿到空价档（只剩零售价），还会传导到购物车与报价单。
    const bandAbsent = (res.tierBand === undefined)
      || (res.tierNeeded === true && (!Array.isArray(res.tierBand) || !res.tierBand.length));
    if (bandAbsent) return { needFull: true };
    // 先用窄带回填价档（内存），再让 delta 覆盖（delta 更新，且带墓碑）。
    const base = applyTierBand(cache.list, res.tierBand);
    const merged = mergeDelta(base, list);
    const total = Number(res.total) || 0;
    if (total > 0) lastServerTotal = total;
    // 🚨🚨 完整性自愈（v1.5.4，这是「只能出来 500 款」的根治点）：
    //    增量**只在本地基线上打补丁**，基线缺多少就永远缺多少。而历史上「首屏 500 条
    //    被误落盘」恰好制造了一个只有 500 条的半成品基线，于是每次增量都在 500 上合并，
    //    永远回不到 3086 —— 而且它自己完全看不出来（没有「应该有多少」的参照）。
    //    现在拿服务端总数核一次：明显缺货就降级全量，一次修好；
    //    **并且不落盘**，绝不把这份残缺数据再固化一次。
    if (looksIncomplete(merged.length, total)) {
      return { needFull: true, incomplete: true, total: total };
    }
    cache.list = merged;
    cache.ts = Date.now();
    // 增量成功 = 本地基线本身就是完整的（上面已用 total 校验过），把「不完整」标记清掉，
    // 否则上一次全量留下的 false 会一直挂在那儿，让首页永远显示「未加载完整」。
    lastFetchComplete = true;
    _saveSyncAt(res.syncAt || since);
    lastIncAt = Date.now();
    diskSaveDeferred(key, merged);
    return { list: merged, needFull: false, total: total };
  } catch (e) {
    return { needFull: true };
  }
}

// 首页商品加载入口（v1.4.7）：优先增量，否则全量。
//  · 有磁盘基线 + 近 24h 内同步过 + 距上次增量 >30s → 拉 delta 合并（冷启动只补几KB）；
//  · 否则全量回源（首次/超期/无缓存），并重建 syncAt 基线。
async function loadProductsInc() {
  const key = identityKey();
  let base = peekProducts();              // 先把磁盘缓存读进内存（增量需要基线）
  // 🚨🚨 **冷启动必须走宽松基线**（v1.4.8 修正，否则增量永远不会触发）：
  //    本函数在首页 onLoad 里**与登录并行**调用，此刻 globalData.openid 还没回来，
  //    identityKey() 只能是「访客指纹」；而磁盘信封是上次**登录之后** commitProducts
  //    写的（例如 admin|1|1||1）。diskLoad 严格比对 key → 必然不匹配 → 返回 null
  //    → 判定「没有基线」→ 每次冷启动都全量回源，v1.4.7 的增量等于没接上。
  //    磁盘内容与身份无关（只含公开零售价 + 名称/型号/类别/首图），
  //    直接读原始分片当基线，安全性等同 peekProductsLoose（首屏铺货架用的就是它）。
  if (!base) {
    const r = _readChunks();
    if (r && r.list && r.list.length) {
      cache.list = r.list;
      cache.key = key;
      cache.ts = 0;      // 视为过期：全量路径仍会按 TTL 决定是否后台刷新
      base = r.list;
    }
  }
  const since = _loadSyncAt();
  // 🚨🚨 磁盘基线明显残缺 → **直接全量，连增量都不试**（v1.5.5）：
  //    上一次会话已经知道服务端有 3086 款，磁盘却只落了 500 条 —— 此时走增量是纯浪费：
  //    增量只会在这 500 条上打补丁，跑完必然被 total 判成不完整再降级全量，
  //    而那次增量对管理员来说是最贵的一趟（要扫全表补价档窄带，极易撞 3 秒超时）。
  //    记住了上次的服务端总条数，就能在发请求之前做出正确选择。
  const knownTotal = _loadKnownTotal();
  if (base && knownTotal > 0 && looksIncomplete(base.length, knownTotal)) {
    lastMode = 'full';
    return await getAllProducts({ force: true });
  }
  const fresh = base && since && (Date.now() - since) < SYNC_MAX_AGE;
  const throttled = (Date.now() - lastIncAt) < INCR_THROTTLE;
  let inc = null;
  if (fresh && !throttled) {
    inc = await fetchIncremental(since, key);
    if (!inc.needFull) { lastMode = 'incr'; return dropHidden(inc.list); }
    // 增量不可用：旧服务端 / 窄带缺失 / 变更溢出 / 网络失败 —— 一律如实记为 full，
    // 验货时「显示全量」就是真的重新拉了一遍，不能拿缓存命中冒充增量。
    lastMode = 'full';
  } else {
    lastMode = 'full';
  }
  // 🚨 基线残缺（本地只有 500 条、服务端却有 3000+）：必须**真的**回源一遍。
  //    这里带 force —— 否则内存里那份半成品缓存还在 TTL 内，getAllProducts 会直接把它
  //    返回给页面，自愈就等于没发生（下次进来还是 500 款）。
  return await getAllProducts(inc && inc.incomplete ? { force: true } : undefined);
}

// 本次加载实际走的路径（'incr' | 'full' | ''），供首屏埋点与真机验收使用。
function getLastLoadMode() { return lastMode; }

// 按**当前**真实身份裁掉「用户端已隐藏」的商品。
// 首页在 await waitReady() 之后、commitProducts 之前调用一次 —— 那时 openid 已落地，
// dropHidden 才会真正生效（见其内部的身份未落地分支）。
// 单独导出是因为 loadProductsInc 可能在登录完成前就 return，此时它只能返回未裁的原始列表。
function filterVisible(list) {
  return dropHidden(list);
}

// 主动失效：管理员导入/更新商品后调用，保证下次进列表拿到最新数据
function invalidateProducts() {
  cache.key = '';
  cache.list = null;
  cache.ts = 0;
  inflight = null;
  // 🚨 先取消待落盘任务：否则清盘 300ms 后，之前排队的旧数据又会被写回来，
  //    「改了价格/删了商品 → 下次进页面还是旧货架」这种幽灵 bug 极难查。
  if (_diskTimer) { clearTimeout(_diskTimer); _diskTimer = null; }
  _clearDisk();   // 分片缓存：必须连片一起清，只删元信息会留下孤儿分片占存储
}

// 并行预取（登录态落地前就发出商品请求）拿到的列表，需要按「登录后」的真实身份指纹
// 重新落库：否则冷启动时按访客指纹落了库，下次进入（身份已变）会因 key 不匹配而重复回源。
// 列表内容本身与身份无关（getProducts 一次返回全部价档，显示裁剪在 applyFilter 里做），
// 所以只重写信封、不动数据。
//
// 🚨🚨 这里是「只能出来 500 款」的最后一道漏闸（v1.5.5 修正）：
//    上一版在 getAllProducts 内部已经对不完整数据做了 noDisk，但首页拿到返回值后又
//    无条件调了本函数 —— **半成品被重新写回磁盘，还刷新了 cache.ts**：
//      ① 磁盘基线变成 500 条 → 下次冷启动走增量，在 500 条上打补丁；
//      ② cache.ts 被刷新 → TTL 内不再回源，用户当场也看不到修复；
//      ③ 自愈逻辑明明跑了，结果被这一行覆盖掉 → 每次都是 500，永不自愈。
//    所以完整性判断必须放在**落盘唯一出口**上，而不是散落在各个调用方。
// 返回 true = 已按完整数据落盘；false = 只是更新了内存（磁盘保住上一份完整基线）。
function commitProducts(list) {
  const arr = Array.isArray(list) ? list : [];
  const incomplete = isLoadIncomplete(arr.length);
  commit(identityKey(), arr, false, incomplete ? { noDisk: true, partial: true } : undefined);
  return !incomplete;
}

// 这份数据是不是「明显不完整」（只有一个数据源能回答：服务端 total）。
// 同时给页面用：首页据此显示「少了一部分，点击重试」，而不是让用户对着 500 款发呆。
function isLoadIncomplete(n) {
  const cnt = Number(n) || 0;
  if (!lastFetchComplete) return true;
  return looksIncomplete(cnt, lastServerTotal);
}

// 商品数据健康度（页面提示 + 真机排查用）。
function getProductsHealth() {
  const n = (cache.list && cache.list.length) || 0;
  return {
    count: n,
    total: lastServerTotal,
    complete: !isLoadIncomplete(n),
    mode: lastMode
  };
}

// 订阅静默刷新：后台回源拿到新数据后通知页面更新，全程不出现 loading
function subscribeProducts(fn) {
  listeners.push(fn);
  return function () {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

// 取当前身份可见的全量商品（优先命中缓存）。options.force = true 时强制回源。
async function getAllProducts(options) {
  const force = !!(options && options.force);
  const key = identityKey();

  if (!force && cache.list && cache.key === key) {
    // 已过期：先把旧数据给页面（0 等待），同时后台回源，回来后静默通知更新
    if (Date.now() - cache.ts >= TTL && (!inflight || inflight.key !== key)) {
      // onPartial：主调用带回的前 500 条先上屏（notify=true 走订阅通知），
      // 余量续拉完成后再以全量通知一次 —— 冷启动首屏不等全量。
      // 🚨 但**绝不落盘**（v1.5.4）：这是半成品。一旦落盘，它就成了下次的增量基线，
      //    之后每次冷启动都在 500 条上打补丁 → 永远只有 500 款，且没有任何异常可察觉。
      const p = fetchAll(function (partial) { commit(key, partial, true, { noDisk: true, partial: true }); });
      inflight = { key: key, promise: p };
      p.then(function (list) {
        if (inflight && inflight.promise === p) inflight = null;
        // 续拉不完整（有页失败 / 长度明显少于服务端总数）：内存仍可用，
        // 但不落盘、不刷新 ts —— 保住上一次的**完整**基线，并让下次冷启动立刻重试。
        const incomplete = !lastFetchComplete || looksIncomplete(list.length, lastServerTotal);
        commit(key, list, true, incomplete ? { noDisk: true, partial: true } : undefined);
      }).catch(function () {
        if (inflight && inflight.promise === p) inflight = null;
        cache.ts = Date.now(); // 回源失败也顺延一次，避免每次进页面都重试
      });
    }
    // 🚨 走 dropHidden：服务端已过滤过，但**旧缓存**里可能留着隐藏商品。
    return dropHidden(cache.list);
  }

  // 同一个身份的请求已经在飞：搭车复用，不重复发请求
  if (inflight && inflight.key === key) {
    const list = await inflight.promise;
    const incomplete = !lastFetchComplete || looksIncomplete(list.length, lastServerTotal);
    commit(key, list, false, incomplete ? { noDisk: true, partial: true } : undefined);
    return dropHidden(list);
  }

  // onPartial：同上——前 500 条先经订阅通知上屏，await 到的全量随后再渲染一次。
  // 首页 loadProducts 在 await 前就已 subscribeProducts，所以 partial 一定有人接。
  // 🚨 同样**不落盘**：半成品绝不能成为下次的增量基线（见上方 commit 的 opts 说明）。
  const p = fetchAll(function (partial) { commit(key, partial, true, { noDisk: true, partial: true }); });
  inflight = { key: key, promise: p };
  let list;
  try {
    list = await p;
  } finally {
    if (inflight && inflight.promise === p) inflight = null;
  }
  const incomplete = !lastFetchComplete || looksIncomplete(list.length, lastServerTotal);
  commit(key, list, false, incomplete ? { noDisk: true, partial: true } : undefined);
  return dropHidden(list);
}

// 按类目向「服务端」补拉商品（仅在本地数据缺少 categoryId 时使用）。
// 场景：线上部署的 getProducts 可能还是旧版本（响应里不返回 categoryId），
// 此时前端「本地按类目过滤」会全部落空；改由服务端按数据库字段过滤，
// 不依赖响应是否带 categoryId —— 结果统一补上本次查询的 categoryId 后并入本地列表。
async function fetchByCategory(categoryId) {
  if (!categoryId) return [];
  try {
    const res = await callFunction('getProducts', { categoryId });
    const list = (res && res.list) || [];
    return list.map(function (p) {
      return p.categoryId ? p : Object.assign({}, p, { categoryId: categoryId });
    });
  } catch (e) {
    return [];
  }
}

// 兼容旧调用：按分类取（现在从全量缓存里本地筛，不再单独请求）
async function getProducts(categoryId) {
  const list = await getAllProducts();
  if (!categoryId) return list;
  return list.filter(function (p) { return p.categoryId === categoryId; });
}

// 取单个商品。
// opts.force = true → 跳过本地缓存，强制回源（**任何要写回数据库的地方都必须用它**）。
// 🚨 为什么必须有这个开关（审计 P0-7）：缓存里存的是 _slimProduct 的瘦身对象，
//    没有成本价/经销商价、图册只留一张。拿它当「商品编辑」的表单初值，
//    管理员只是改了个参数点保存，就会把这两档价写成 0、把 8 张图写成 1 张 —— 不可逆。
// ⚠️ 但**不要**把「缺字段就自动回源」写成默认行为：缓存里每一个对象都是瘦身产物，
//    那样等于详情页每次打开都多一次云函数往返，把「秒开」换成「等网络」。
//    展示用允许瘦身，写回用必须完整 —— 由调用方显式声明。
async function getProductDetail(id, opts) {
  const force = !!(opts && opts.force);
  // 首页已加载过：直接命中缓存，详情页秒开（不再等一次网络）
  if (!force) {
    const cached = peekProducts();
    if (cached) {
      const hit = cached.find(function (p) { return p.id === id; });
      if (hit) return hit;
    }
  }
  try {
    const res = await callFunction('getProducts', { productId: id });
    if (res && res.list && res.list.length) return res.list[0];
  } catch (e) { /* 云函数不可用：同上，返回 null */ }
  // 云端查不到：返回 null（内置示例已移除，不再用 MOCK 兜底，避免详情页出现库里不存在的假商品）。
  return null;
}

// 管理员批量导入产品。products 已在前端按模板解析并映射好 categoryId。
// mode: 'overwrite'（覆盖重复项）| 'add'（跳过重复项，仅新增）
async function importProducts({ mode, products }) {
  const res = await callFunction('importProducts', { mode, products });
  // 导入成功即让缓存失效，返回首页立刻能看到新商品
  if (res && res.success) invalidateProducts();
  return res;
}

module.exports = {
  getProducts,
  getAllProducts,
  loadProductsInc,
  getLastLoadMode,
  mergeDelta,
  getRealProducts,
  getProductDetail,
  importProducts,
  peekProducts,
  peekProductsLoose,
  filterVisible,
  invalidateProducts,
  commitProducts,
  subscribeProducts,
  fetchByCategory,
  getDataSource,
  getLastErrorText,
  getProductsHealth,
  getTierVersion,
  isLoadIncomplete
};
