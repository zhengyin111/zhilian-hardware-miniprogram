# 小程序全量代码审查报告

- 项目：`zhilian-hardware-miniprogram`（数通&布线订单报价 · 微信原生 + 云开发）
- 审查时间：2026-11-03
- 范围：`miniprogram/`（约 2.65 万行）、`cloudfunctions/`（41 个云函数）、`admin-web/`、根配置
- 方法：逐文件人工通读 ＋ 7 路并行分模块深读（云函数安全、ERP、前端基础层、首页/购物车/详情、订单/报价/我的、后台商品价格、客户/ERP/网页后台），
  再对每条 P0/P1 回到源码逐行复核。**本报告只列经过代码确认的问题，不含风格建议。**
- 统计：P0 13 条 · P1 33 条 · P2 22 条

---

## 结论速览：先修这 8 件事

| # | 问题 | 一句话后果 |
|---|---|---|
| 1 | 四个云函数**完全不校验调用者**：`erpApi`(`__internal` 可伪造)、`shipOrder`、`dbClean`、`zipImages` | ERP 可被改口令/删单、任意订单可被改状态、**商品库可被一键清空** |
| 2 | `createOrder` 的 `_callerOpenid` 取自前端 event | 任何人可冒用他人身份、按他人价格档下单 |
| 3 | `claimAdmin` 内置固定开通码 | 知道码就能把自己变成管理员（全品牌三档价） |
| 4 | 网页后台默认口令写在代码里、还印在登录页 | 后台（价格/客户/商品）对知道 URL 的人敞开 |
| 5 | 前端展示价、`getProducts` 下发价、`createOrder` 结算价是**三套权限口径** | 客户看到内部价，却被按零售价收款 |
| 6 | 价格可能落成 0，且下单不拦 0 | 一张 0 元订单，直接资损 |
| 7 | 商品编辑页/批量导入会把成本价、经销商价写成 0 | 价格数据不可逆损坏 → 传导成 0 元订单 |
| 8 | 授权保存清空客户档案的电话/地址/备注 | 一次授权丢一条客户资料 |

第 1 条里的 `dbClean` 尤其危险：它**默认动作就是删除**，而删除范围依赖的类别配置一旦缺失，
判定条件会退化成「全库商品都是脏数据」。

---

# 一、P0：安全与资损

## P0-1　`createOrder` 的调用者身份可被前端伪造

**位置**：`cloudfunctions/createOrder/index.js:146`

```js
const callerOpenid = (event && event._callerOpenid) || OPENID || '　';
```

**现象**：`event` 就是 `wx.cloud.callFunction({ data })` 里客户端传的对象，`_callerOpenid` 客户端可随意填写。
它又**优先于**服务端可信的 `OPENID` 被使用。

**后果**（三选一都能成立）：
1. 冒用身份下单：`_callerOpenid = "某经销商 openid"` → `me` 取到该用户档案 → `auth.wholesale/dealer` 跟着生效 →
   用**经销商价**下单，订单 `_openid` 也记成受害者。受害者「我的订单」里凭空多出一张自己没下的单。
2. 冒用管理员 openid → 管理员价档 + 代客开单权限。
3. 反向：真实用户把自己 `_callerOpenid` 填成任意串，可让订单归属落到一个不存在的账号上，逃避对账追溯。

**修复**：可信来源必须优先。云函数间调用（`quotation` → `createOrder`）时 `getWXContext().OPENID` 为空，
所以按下面的顺序即可兼顾两边，且客户端永远覆盖不了：

```js
const ctx = cloud.getWXContext();
const callerOpenid = ctx.OPENID || (event && event._callerOpenid) || '　';
```

更稳的做法：判内部调用用 `ctx.SOURCE`（云函数间调用为 `wx_cloud_call`/空 OPENID），
或给内部调用加一次性签名，而不是依赖 event 里的字段。
**同类问题**：`vfy2/createOrder/index.js:102` 是同一份代码的副本，一并改。

---

## P0-2　`erpApi` 的 `__internal` 可伪造 → 整套 ERP 管理接口对普通用户敞开

**位置**：`cloudfunctions/erpApi/index.js:4908`

```js
const internal = ev.__internal === true;   // ev = event（客户端可控）
...
if (!internal && !scheduled) { /* 管理员校验 */ }
```

**现象**：只要 `wx.cloud.callFunction({ name:'erpApi', data:{ action:'getConfig', __internal:true } })`，
管理员校验整段被跳过。

**后果**（都是实打实的越权）：
- `getConfig`（:4961）→ 明文返回 ERP `company / user / dbName`，等于把 ERP 账号结构送出去；
- `saveConfig`（:4969）→ 改写 ERP 账号口令、账套，把**之后所有开单导到攻击者的 ERP 账号**；
- `cancelOrder` → 走 `DeleteDlyOrderForm` 直接删除 ERP 里的生产单据；
- `pushOrder` / `syncGoods` → 篡改开单、商品同步；
- 还能绕过 `autoPush` 开关（:5677）强推开单。

**修复**：内部标记绝不能来自 event。用运行时可信信号：

```js
const ctx = cloud.getWXContext();
const fromCloudFn = !ctx.OPENID && /cloud/i.test(String(ctx.SOURCE || '')) && ev.__internal === true;
```
（`SOURCE` 的具体取值请以控制台实测为准；核心是「无 OPENID 且不是客户端直调」才算内部调用。）
调用方 `cloudfunctions/createOrder/index.js:330` 同步改造。
**过渡期兜底**：即使判据暂时改不动，也应把 `cancelOrder`、`saveConfig` 从「internal 即可」提升为「必须真管理员」。

---

## P0-3　`shipOrder` 云函数完全没有鉴权

**位置**：`cloudfunctions/shipOrder/index.js:7-19`

```js
exports.main = async (event) => {
  const { orderId, imageFileID, shippingNo } = event;
  if (!orderId) return { success: false, errMsg: '缺 orderId' };
  await db.collection('orders').doc(orderId).update({
    data: { status: 'shipped', shipImage: imageFileID || '', shippingNo: shippingNo || '', shippedAt: db.serverDate() }
  });
  return { success: true };
};
```

**现象**：既不校验 `OPENID`、不校验管理员、不校验订单归属、不校验当前状态，还把 `shipImage` 无条件覆盖
（传空字符串就抹掉别人的发货单照片）。

**后果**：任何登录用户拿到订单号即可：把别人的单改成「已发货」、把已收货单回滚成已发货、
抹掉发货凭证；`shippedAt` 被刷新，ERP/对账时间线跟着错。

**前端也有同一根问题**：`miniprogram/pages/order/ship.js:42` 的管理员身份来自 URL 参数 `options.admin === '1'`，
`:124` 只做本地 `if (!this.data.admin) return`。前端判断只能当 UI 提示，不能当权限。

**修复**（照抄 `cancelShipOrder` / `deleteOrder` 已有的写法）：

```js
const { OPENID } = cloud.getWXContext();
if (!OPENID) return { success: false, errMsg: '未登录' };
if (!(await resolveIsAdmin(OPENID))) return { success: false, errMsg: '无权限（仅管理员）' };
const order = (await db.collection('orders').doc(orderId).get()).data;
if (!order) return { success: false, errMsg: '订单不存在' };
if (!['pending', 'shipped'].includes(order.status)) return { success: false, errMsg: '当前状态不可发货' };
// shipImage 只在传了新 fileID 时才覆盖
```
前端 `ship.js` 的 `admin` 改为读服务端下发的角色（`login` 已返回 `role`）。

---

## P0-4　`claimAdmin` 内置固定开通码 → 任何人都能自助变管理员

**位置**：`cloudfunctions/claimAdmin/index.js:10`

```js
const ADMIN_CLAIM_CODE = 'REDACTED_ADMIN_CLAIM_CODE';
```

**现象**：`config.adminWhitelist.claimCode` 没配时回落到这个硬编码常量；码一旦泄漏（源码、聊天记录、
演示视频），任何人在「我的」页长按角色文字唤出输入框、填入即得 `role='admin'` + 全品牌经销商授权 + 白名单。
`mine.wxml` 的入口只是本地隐藏，云函数本身没有任何限制。

**修复**：
1. 删除内置常量；未配置 `claimCode` 时**拒绝开通**并提示「请在控制台配置开通码」；
2. 只允许在「系统还没有管理员」时开通（`hasAdmin === false`），已有管理员一律走后台授权；
3. 开通码改为一次性、带过期时间，或在控制台手工设置 `users.role`（首版 README 本来就是这么建议的）。

---

## P0-5　网页后台默认口令写在代码里、还印在登录页上

**位置**：`cloudfunctions/adminApi/index.js:76`、`:85`，`admin-web/index.html:31`，`admin-web/README.md:58`

```js
const seed = hashSecret('REDACTED_WEB_INIT_PWD');           // :76
note: '初始口令 REDACTED_WEB_INIT_PWD，登录后请…改掉'        // :85 ← 明文进库
```
```html
<p class="login-tip">初始口令 <code>REDACTED_WEB_INIT_PWD</code>…</p>   <!-- 登录页直接告诉访客 -->
```

**现象**：`getConfig()` 在 `config/adminWeb` 缺 `hash/salt` 时**自动重建**这个口令（用 `set` 整体覆盖，
会连 `users`、`lockUntil` 一起重置）。也就是说：文档被误删/字段被手改/某次写入失败，后台就**静默恢复成公开口令**。

**后果**：后台能改全库价格、导出商品、改客户资料——等于数据库半敞开。而 `admin-web` 的接口地址是
公网 HTTP 触发器，唯一屏障就是这个口令。

**修复**：
1. 删掉 `index.html` / `README.md` / `doc.note` 里的一切口令文本；
2. 首次运行不要「自建口令」，改为 `hash/salt` 缺失时**拒绝登录**并返回明确指引（在控制台注入 `adminWeb.hash/salt`）；
3. 增加「首次登录强制改密」（`config.mustChangePass = true`，改密后清除）；
4. 顺手把 `access-control-allow-origin: '*'`（:943）收窄到后台自身域名。

---

## P0-6　价格可以落成 0，而下单不拦 0 → 0 元订单

**位置**：`cloudfunctions/createOrder/index.js:262-273`

```js
const pushNum = (v) => { const n = Number(v); if (isFinite(n)) cand.push(n); };
pushNum(p.retailPrice);
if (auth.wholesale) pushNum(p.wholesalePrice);
...
if (!cand.length) { /* 报「没有任何可用价目…均缺失或为 0」 */ }
const price = Math.min.apply(null, cand);   // ← 0 会被选成最低价
```

**现象**：报错文案写的是「均缺失或为 0 不能下单」，但代码只判空数组，`0` 是合法候选。
于是只要商品文档里 `wholesalePrice = 0`（见 P0-7 / P0-8，两条路径都会写出 0），
任何有成本价权限的用户下单，`Math.min(零售价, 0) = 0`，整单金额为 0。

**修复**：价格必须是「有限且 > 0」的数字；`0` 与 `null` 同等视为缺失，并给出可定位的报错。

```js
const pushNum = (v) => { const n = Number(v); if (n > 0 && isFinite(n)) cand.push(n); };
```
同时建议：
- 下单前校验 `quantity`：`Number.isFinite(q) && q > 0 && q <= 9999`（现状负数/超大会直接写进 total 与 ERP）；
- `updateOrderItems` 的手工改价也别允许 0 或负数（除非显式传「赠品」标记）。

---

## P0-7　商品编辑页读「瘦身缓存」，保存时把成本价/经销商价清零、图片丢 8 张

**位置**：`miniprogram/services/product.js:741`（`getProductDetail` 先命中 `peekProducts()`）、
`miniprogram/services/product.js:266`（`_slimProduct` 不落盘价格档位）、
`miniprogram/pages/admin/products/edit.js:183`

```js
// services/product.js:266  —— 落盘结构里没有 wholesalePrice / dealerPrice，images 只留第一张
function _slimProduct(p) { return { id, name, model, ..., retailPrice: p.retailPrice, images: [p.images[0]], ... }; }

// pages/admin/products/edit.js:183 —— 缺字段兜底成 0
retailPrice: p.retailPrice || 0, wholesalePrice: p.wholesalePrice || 0, dealerPrice: p.dealerPrice || 0
```

**现象**：`getProductDetail(id)` 命中磁盘缓存（只要打开过一次首页就一定有）时，返回的是瘦身对象。
编辑页拿它当表单数据源 → 成本价/经销商价显示为 0、图册只剩 1 张 →
管理员改个参数点保存，`saveProduct` 就把 0 和单图写回数据库。**不可逆。**

**为什么是 P0**：它同时触发 P0-6。管理员「只是改了个参数」，全库这款商品的成本价变 0 →
工程商/经销商下单直接 0 元。而 `prices.js` 已经用 `force:true` 绕开了这个坑，编辑页没有。

**修复**：可写表单绝不能用瘦身缓存。二选一：

```js
// 方案 A（最小改动）：编辑页强制回源
const p = await getProductDetail(id, { force: true });

// 方案 B（更稳）：getProductDetail 命中缓存时校验完整性，缺关键字段就回源
const needRemote = p.wholesalePrice === undefined || p.dealerPrice === undefined
  || !Array.isArray(p.images) || p.images.length === 0 || p.__slim === true;
```
建议 `_slimProduct` 里加 `__slim: 1` 标记，所有「要写回」的入口据此强制回源，从根上杜绝。

---

## P0-8　批量导入把「空价格」当成 0，覆盖模式直接清零

**位置**：`miniprogram/pages/admin/import.js:437-440`、`cloudfunctions/importProducts/index.js:32-35`、`:50-53`

```js
function toNum(v) { const n = Number(v); return isFinite(n) ? n : 0; }   // Number('') === 0
...
retailPrice: toNum(p.retailPrice), wholesalePrice: toNum(p.wholesalePrice), dealerPrice: toNum(p.dealerPrice),
```

**现象**：Excel 里只填了「型号 + 零售价」，成本价/经销商价单元格为空 → `0`。
覆盖模式（`overwrite`）按型号整条 `update`，把原有的成本价、经销商价**刷成 0**。
而价格页对空值的口径恰好相反（空 = 不改），两处自相矛盾。

**后果**：一次「只改零售价」的导入，全库成本价/经销价归零；再叠加 P0-6，就是全公司按 0 元下单。

**修复**：
1. `toNum` 区分空与 0：`v === '' || v == null ? undefined : Number(v)`，`undefined` 的档位**不写进 doc**；
2. `overwrite` 前对「原值 > 0 且新值 = 0」的行单独二次确认并高亮（这类行 90% 是误操作）；
3. 导入预览里把「未填 → 保持原值」写清楚。

---

## P0-9　「授权」保存会把客户档案的电话、地址、备注清空

**位置**：`cloudfunctions/customers/index.js:768-776`（`case 'save'` 的 patch）、
触发方 `miniprogram/pages/admin/customers.js:1956-1964`

```js
// 云端：无条件写这四个字段，clean(undefined) → ''
const patch = {
  company: company, name: name,
  alias: clean(ev.alias, 40), phone: clean(ev.phone, 20),
  address: clean(ev.address, 200), note: clean(ev.note, 200),
  updatedAt: db.serverDate()
};
```
```js
// 前端「授权」保存只传这些字段，没有 phone/address/alias/note
callFunction('customers', { action:'save', id, company, name, permRole, permWholesale, permDealerBrands, showStock })
```

**现象**：给手动客户（还没注册的那批）授权时，云端把没传的 `phone / address / note / alias` 全部写成空串。
一次授权 = 该客户的手机号、地址、备注被抹掉。地址还会连带影响代客开单的默认收货地址。

**修复**：改成「显式传了才写」，与同文件 ERP 字段的处理保持一致：

```js
['alias','phone','address','note'].forEach(k => {
  if (ev[k] !== undefined) patch[k] = clean(ev[k], LIMITS[k]);
});
```
并把 `company/name` 也改成「传了才写」，避免同样的事再发生在名称上。

---

## P0-10　`dbClean` 无鉴权，且默认动作就是「真删商品」

**位置**：`cloudfunctions/dbClean/index.js:109-111`、`:217-233`、`:247`

```js
exports.main = async (event) => {
  const action = (event && event.action) || 'clean';   // ← 不传 action 就是删除
  ...
  const validCatIds = await loadValidCatIds();          // config/categories 读不到时只有 ['__uncat__']
  await gather(col.where({ categoryId: _.nin(validArr) }));   // ← 所有 categoryId 不在白名单里的
  ...
  const out = await removeByIds(col, dirtyIds);         // doc().remove() 物理删除
```

**现象**：全函数没有一处 `getWXContext()`/管理员校验。而且：
- 不传 `action` 默认走 `clean`；
- `loadValidCatIds()` 在 `config/categories` 文档缺失、或 `items` 为空时，只返回未分类桶
  `['__uncat__']`；此时 `_.nin(['__uncat__'])` 会命中**全库商品**，然后被逐条 `remove()`。

**后果**：任何登录用户一句 `wx.cloud.callFunction({name:'dbClean'})` 就可能清空整个商品库。
这是本报告里**唯一能一次性毁掉全部主数据**的洞。

**修复**：
```js
const { OPENID } = cloud.getWXContext();
if (!(await resolveIsAdmin(OPENID))) return { success: false, errMsg: '无权限（仅管理员）' };
const action = String(event.action || '');
if (['diagnose','clean','purgeSeed','purgeRemovedCats'].indexOf(action) < 0) {
  return { success: false, errMsg: '必须显式指定 action' };
}
if (validArr.length <= 1) return { success: false, errMsg: '有效类别为空，拒绝清理（请先配置类别）' };
```
并强制 `dryRun` 先跑一遍、返回待删清单让人确认。

## P0-11　`zipImages` 无鉴权：可向任意商品追加图片、导出全库型号、删除云存储文件

**位置**：`cloudfunctions/zipImages/index.js:420`（入口 `exports.main` 直接按 `ev.action` 分支）

**现象**：整个文件里没有 `OPENID`、没有 `isAdmin`。它做三件敏感事：
- 按文件名匹配商品并把图片**追加进 `products.images`**（:380-390）→ 可污染/替换商品展示图；
- `action:'diag'` 返回全库型号样本（:437-465）→ 商品目录泄露；
- `plan` 为空时对调用方给的 `fileID` 执行 `cloud.deleteFile`（:504）→ 可删任意云文件。

**修复**：入口统一 `resolveIsAdmin` 校验（与 `deleteProduct` 一致），`diag` 同样受限；
`deleteFile` 前校验 `fileID` 属于本任务。

## P0-12　`notifyAdmin` 的推送类 action 不校验调用者 → 可伪造管理员通知

**位置**：`cloudfunctions/notifyAdmin/index.js:380-383`（只有控制台动作走 `requireAdmin`）、
`:540`、`:584`、`:642`、`:683`（`pushOrder` / `pushOrderCancel` / `pushCustomerOrder` / `pushCert` 直接执行）

**现象**：代码注释写着「pushOrder 由 createOrder 内部调用，不校验调用者」，但云函数对**任何客户端**都可调用，
内容（客户名、订单号、备注、认证信息）全部取自 `event`。于是任何登录用户可以：
- 向管理员企微群推送伪造的「订单已取消」「新认证待审核」markdown，做社会工程（管理员可能真去撤销单据）；
- 每次调用还会遍历 `listAdminOpenids` 扣减 `subs[openid].count`（一次性订阅额度），可被刷空。

**修复**：这四个 action 只接受内部调用（与 P0-2 同一套 `SOURCE`/签名判据），或改为落一张
`notifyQueue` 待发表、由触发器投递；同时给推送加频控。

## P0-13　三套权限口径并存：前台显示内部价，服务端按零售价收款

**位置**：
- 口径 A（展示）：`miniprogram/utils/auth.js:140-152` + `cloudfunctions/login/index.js:178-189`（**只改返回值，不落库**）；
- 口径 B（下发）：`cloudfunctions/getProducts/index.js:42-51`（角色兜底 + `dealerAll`）；
- 口径 C（结算）：`cloudfunctions/createOrder/index.js:244-266`（**只读 `users.pricesAuthorized`，没有角色兜底**）。

**现象**：`login` 对「role 已是 dealer、但 `pricesAuthorized` 没同步」的历史账号做兜底（补齐 `wholesale/dealer/dealerBrands`），
但这个兜底只写在响应里、**没有写回 users**。`getProducts` 有自己的一套兜底，所以列表/详情能显示成本价、经销商价；
而 `createOrder` 直接读库里的 `pricesAuthorized`：

```js
const auth = (authSource && authSource.pricesAuthorized) || { wholesale:false, dealer:false, dealerBrands:[] };
...
if (auth.wholesale) pushNum(p.wholesalePrice);     // 库里的值可能是 false
if (auth.dealer && p.brand && dealerBrands.indexOf(p.brand) >= 0) pushNum(p.dealerPrice);
```

**后果**（项目自己的注释已确认这类历史账号存在）：
- 经销商在页面上看到「经销商价/成本价」，提交订单却按**零售价**结算 —— 多收钱、客户投诉；
- 反向：管理员用「代客」视角时，前端按 `adminFor` 快照取价、服务端按公司 members 并集取价，会出现两个价。
- `dealerBrands` 为空时，`getProducts` 视为「全品牌放通」（`dealerAll`），`createOrder` 视为「一个品牌都不放通」，
  两端口径直接相反。

**修复**（三选一，推荐第 1 个）：
1. 把兜底逻辑抽成共享模块（如 `cloudfunctions/shared/priceAuth.js`），`login`/`getProducts`/`createOrder`/`updateOrderItems`
   统一调用；`login` 时把兜底结果**写回 users**，从根上消除三套口径；
2. `createOrder` 按 `role` 补一次兜底，且 `dealerBrands` 为空时按「全品牌」处理（与 `getProducts` 一致）；
3. 前端不再自算价：新增 `previewOrder` 接口，下单前用服务端算好的价渲染确认页。

**顺带**：`createOrder` 的返回值应带上 `total` 与逐行 `unitPrice`，让前端能比对、让成功页能显示成交额。

---

# 二、P1：功能缺陷（会造成错账、漏单、数据不一致）

## P1-1　订单列表固定 `limit(100)`，第 101 单起永远看不到

`cloudfunctions/getOrders/index.js:106-107` 固定 `.limit(100)`，无 `skip`/游标；前端
`miniprogram/pages/order/list.js:122` 只有一次调用，且搜索/筛选是在这 100 条里**本地**做的。
按日均十几单算，上线一个多月就会踩到：管理员看到的「订单管理」里，老订单静默消失，还会误以为被删了。

**修复**：加 `page/pageSize` 或 `beforeId` 游标，列表页触底加载；在拿到 100 条时至少提示「仅显示最近 100 单」。

## P1-2　批量删除超过 200 个 id 被云端静默截断

`cloudfunctions/deleteProduct/index.js:65` `ids.slice(0, 200)`；前端
`miniprogram/pages/admin/products/products.js:425-436` 把 `selectedMap` 里**全部** id 一次提交，
成功后按「已删除 N 款」提示并清空勾选。全选（1900+ 款）时只删掉前 200 个，其余静默失败，用户以为删完了。

**修复**：前端按 100/批循环提交并累计；或云端返回 `requested/truncated`，前端核对 `removed + notFound === 选中数`。

## P1-3　批量改价：分片异常只记一行，失败的分片被吞，结果页照样显示绿色「已写入」

`miniprogram/pages/admin/prices/prices.js:522-544`：

- `catch` 里只 `push({ row: chunk[0].__row, ... })`，同片另外 79 行既没写、也没记录；
- 判断 `if (res.success === false && ... && !agg.failed.length)` 用的是**累计**数组，
  前面任一分片出过错之后，后面整片失败就再也不进 failed 了；
- `:562` `ok: agg.updated > 0 && !hardError`：只要有一行更新成功，横幅就是绿色「已写入 N 款」，
  下面却同时列着「未能确认写入（N）」。

**修复**：`catch` 时整片入 failed；用局部 `addedFailed` 判断本次响应；`ok` 改为
`failed.length === 0 && mismatched.length === 0 && updated > 0`；再加一条总账
「提交行数 = 成功 + 失败 + 未找到 + 非法」。

## P1-4　购物车/确认页用本地旧价，云端另算一套（建议按 P0 处理）

`miniprogram/pages/order/confirm.js:60-64` 用 `decorateCartItem` 按**购物车里的价格快照**算「应付」，
`cloudfunctions/createOrder/index.js:252-283` 却按**当前商品库 + 当前授权**重算；`createOrder` 只回
`{ orderId, orderNo }`，不回 `total`，成交页（`order/success.wxml`）也不显示金额。

于是：加购后管理员改价 / 客户授权升级 / 代客视角快照与服务端口径不一致时，
**用户看到的金额 ≠ 实际成交金额**，且没有任何提示。

**修复**：`createOrder` 返回 `items`（含服务端单价）与 `total`；前端比对本地合计，差异 > 0.01 元时弹
「价格已更新，是否继续」；成功页展示服务端成交额。

## P1-5　下单、报价单转订单都没有幂等键 → 超时重试就是两张单

`miniprogram/pages/order/confirm.js:386-439`：`submitting` 只挡同一次点击；`createOrder` 内部
逐条查商品 + `claimOrderNo` 的多轮查询，在商品行多、冷启动或数据库繁忙时会超过 3 秒上限
（`utils/cloud.js:41` 把 -504003 翻译成「响应超时」）。而云函数多半**已经建单**，页面却走 catch
报「下单失败」，用户重试 → 两张单。

`quotation` → `createOrder`（`cloudfunctions/quotation/index.js:159-173`）同样问题，且
「建单成功、改状态失败」时会返回失败，重试再落一单。

**修复**：前端生成 `clientToken`（时间戳+随机）随 payload 提交；`createOrder` 先按
`_openid + clientToken` 查重，命中直接返回原单。超时分支改为「先查订单再提示」，不要直接报失败。
报价单转单用 `where({_id, status:'draft'}).update({status:'ordered'})` 的 CAS 先占位，再建单。

## P1-6　发货页不判返回值，失败也提示「发货成功」

`miniprogram/pages/order/ship.js:132-150`：`await shipOrder(...)` 后直接 toast「发货成功」并
`navigateBack`，还把本地 `localOrders` 标成已发货。而 `shipOrder` 业务失败时返回 `{success:false}`、
**不抛异常**，`await` 不会进 catch。`order/detail.js:651` 的「重新发货」同样没判。

**修复**：`const r = await shipOrder(...); if (!r || r.success === false) throw new Error(r.errMsg);`

## P1-7　取消编辑后折扣残留，开单到 ERP 用的是没保存过的折扣

`miniprogram/pages/order/detail.js:399-401` 的 `cancelEdit()` 只清 `editMode/editItems`，
`billDiscount`、`discountInput` 留在 data 里；`:789` `pushToErp` 却带着 `this.data.billDiscount` 提交，
`:742` 确认框显示的还是旧 `total`。结果是：管理员试填了 8 折又取消，之后点「开单」，
ERP 单据按 8 折生成，界面和订单显示的是原价。

**修复**：`cancelEdit` 恢复 `billDiscount/discountInput` 到服务端值；`pushToErp` 以
`order.billDiscount` 为准，确认框用 `subtotal * d` 现算。

## P1-8　报价单链路全盘采信前端价格

- `cloudfunctions/createQuote/index.js:7-24`：`costPrice`、`unitPrice` 直接取前端传值（注释自认「正式环境应重算」），
  且没有 `_openid`、没有 items 条数上限 → 任何人可写入任意成本价的报价单，且查不到是谁写的；
- `cloudfunctions/quotation/index.js:58`：`total` 由前端单价累加；`:121-136` 更新时只锁数量、不校验单价；
  `:112` 对外分享优先展示前端传的 `retailPrice`。

下单时 `createOrder` 会重算，所以不是直接资损，但**客户拿到的报价单金额、管理员列表里的合计都不可信**，
而且成本价可被伪造入库。

**修复**：两个云函数都按 `products` + 用户授权重算 `costPrice/unitPrice/retailPrice` 与 `total`；
前端只允许改数量；`createQuote` 落 `_openid` 并限制 items ≤ 200。

## P1-9　批量改价对「同型号多条文档」只改第一条，仍返回成功

`cloudfunctions/updatePrices/priceCore.js:91-111`：`if (m && !hitByModel[m]) hitByModel[m] = p;` 首个命中即定，
每个 model 只生成一条写入任务；而商品唯一键实际是 `categoryId+model`（`saveProduct/index.js:116`），
同型号可以存在多条文档。回读只核对被改的那条 `_id`，所以照样报 success —— 货架上还留着旧价。
`:93` 的 `.limit(100)` 在重复型号多时还会把部分型号误报 `notFound`。

**修复**：按 model 取回**全部**文档逐条更新；或前端改按 `_id` 提交；重复型号必须在结果里明确列出来。

## P1-10　分页查询没有稳定排序 → 客户/注册用户会「少人」

- `cloudfunctions/customers/index.js:881-886`：批量导入查重时 `col.skip(s).limit(100).get()`，**无 orderBy**；
- `cloudfunctions/customers/index.js:572-576`：客户列表 `orderBy('createdAt','desc')` 分页，而批量写入的
  `createdAt` 是同一批 `serverDate()`，几乎同值 → 排序并列，翻页边界重复/漏行；
- `cloudfunctions/adminGetUsers/index.js:14-15`：`fetchAll` 同样无 orderBy。

这正好对上「客户管理里少人 / 选人弹层缺注册用户」这类现象。

**修复**：所有 `skip` 分页统一 `orderBy('_id','asc')`（同文件 `:583` 的注释已经给出结论，只是没落地）。

## P1-11　网页后台的接口地址可被 URL 参数劫持 → 管理员口令被钓走

`admin-web/app.js:16-22`（`?api=` 覆盖 `API_BASE`，`README.md:48-52` 还推荐这么用）：
攻击者发 `index.html?api=https://evil.example` 给管理员，管理员输入口令后，
`app.js:131-134` 会把**口令和 token** 发到攻击者域名。

**修复**：去掉 URL 覆盖，只认 `config.js`；若要临时切换，用「同一 origin 白名单 + 显式确认」。

## P1-12　网页后台从第三方 CDN 加载 xlsx，无 integrity、无本地兜底

`admin-web/index.html:195`：`<script src="https://cdn.jsdelivr.net/...xlsx...">`。
脚本可同源读取 `sessionStorage` 里的 token（`app.js:32`），CDN 被投毒/被劫持即等于后台被接管。

**修复**：把 xlsx 放到本地 `admin-web/vendor/`，或至少加 SRI + 版本锁定。

## P1-13　后台商品页切品牌后列表变空

`miniprogram/pages/admin/products/products.js:899-904`：`setBrand` → `rebuildCats()` 会把
`activeCat` 回退成 `'all'`（:838-846），但 `categoryFilter` 没同步；`applyFilter`（:860）**两个条件都用**，
于是侧栏高亮「全部类别」、列表却仍按旧类别筛 → 空列表。

**修复**：回退时一并 `categoryFilter: 'all'`；更好的做法是删掉 `categoryFilter`，以 `activeCat` 为唯一真源。

## P1-14　导入的「重复判定」和「未分类」口径与云端不一致

- `miniprogram/pages/admin/import.js:450-451` 前端用 `categoryId|model` 判断冲突，云端
  `importProducts/index.js:129` 按 **model 全局**去重 → 换类别/旧数据 categoryId 为空时前端判「不重复」，
  不弹覆盖确认，云端却整条 update，静默改掉类别、品牌、价格；
- `import.js:428/448/539` 承诺「类别映射不到的行仍会导入、进未分类」，云端 `:121-123`
  `if (!p.model || !p.categoryId) continue` 直接丢弃 → 预览的「有效产品」数大于实际入库数。

**修复**：前端冲突检测改成 model 单键，与云端同口径；类别缺失要么云端落「未分类」桶，要么前端预览即标注「不会导入」。

## P1-15　弹窗设置的三个开关是死开关（改了不生效、重进就回滚）

`miniprogram/pages/admin/popup/popup.wxml:96/104/112` 的「显示标题与正文 / 显示按钮 / 今天不再提示」：
`popup.js:324-341` 的 `submitEdit` 没组装 `showText/showBtn/showSub`，云端
`popupMeta/index.js:248-268` 的字段白名单里也没有这三个键，`openAdd/openEdit` 也不初始化。
运营改完保存，看着成功了，其实一个都没落库。

**修复**：三个开关接入 item（默认 `true`）+ 云端白名单 + 回读校验；短期至少先把界面上的开关撤掉。

## P1-16　ERP 页面用同步调用跑长任务，必然超时，且 loading 遮罩锁死整页

`miniprogram/pages/admin/erp.js:380/424/503`：「测试连接」「出网诊断」「商品档案索引」都同步
`callFunction` 直连 ERP（项目自己在 `customers.js:1043` 写明客户端 3 秒上限），必然 -504003；
`:500-510` 索引分片没有重试，一片失败整轮报废。
`:378/422/605/635` 又用 `showLoading({mask:true})` 配 40~55 秒等待 → 失败时用户连返回都点不了。

**修复**：改走项目已有的「后台接力」模式（`driveJob`/`probe`），每片重试；去掉 `mask`，改页面内进度条。

## P1-17　订阅消息字段不按模板规则裁剪 → 47003 发送失败

`cloudfunctions/notifyAdmin/index.js:126-148`：只按中文名猜值，统一裁到 20/32 字，从不看模板字段的
`k.rule`。微信对 `phrase` 限 5 字（且不能含数字/符号）、`number` 必须纯数字、`character_string` 限 32 字。
模板里只要有 `phrase`（如「订单状态」）或 `number`（金额带小数点）就必失败，`notify.js:203` 只把原始 errMsg 抛给用户。

**修复**：按 `k.rule` 分别格式化（`phrase` 取 ≤5 个字的中文、`number` 去小数取整或改用 `character_string`、
`character_string` 截 32）；保存模板时即校验字段类型。

## P1-18　订单列表云函数失败时静默回退到本机演示单

`miniprogram/pages/order/services/order.js:13-20` 的 `getOrders` `catch` 里 `return []`；
`pages/order/list.js:117-126` 见空就回退 `localOrders`。云函数故障/未部署时，管理员看到的是
「暂无订单」或本机假单，**真实订单消失且没有任何错误提示**。

**修复**：失败时抛错，列表页区分「加载失败（可重试）」与「空列表」；只有 `-501000`（未部署）才允许用本地演示单。

## P1-19　`dbgProducts` 调试函数无鉴权，且缺 `package.json`

`cloudfunctions/dbgProducts/index.js:9-12`：无 openid/管理员校验，直接 `products.limit(1000)` 全表 dump。
目录里只有 `index.js`，没有 `package.json`（全项目 41 个云函数里唯一一个），按 README 的「铁律」
要么传不上去、要么报 `Cannot find module 'wx-server-sdk'`。

**修复**：删掉；若要保留，补 `package.json` + 管理员校验。

---

## P1-20　详情页同样吃瘦身缓存：经销商/管理员只看得到零售价，图只剩一张

这是 P0-7 的「用户侧」版本，影响更广。`pages/product/detail.js:42-53` 调 `getProductDetail`，
命中 `peekProducts()`（`services/product.js:424-430`）就**直接当最终数据**：没有 `wholesalePrice/dealerPrice`、
`images` 只有第一张。从分享卡/扫码冷启动直达详情时，经销商全程只看到零售价，图册只剩一张，
加购也按零售价写进购物车；页面不订阅商品更新，`onShow` 只在 `_needRefresh` 时才重拉（`:59-68`），
所以「退出去再进来」也不一定恢复。

**修复**：命中缓存后仍按 `productId` 异步回源一次（或订阅 products 变更），
价档缺失时先显示「价目加载中」而不是静默按零售价渲染。

## P1-21　购物车补价用的是旧缓存，冷启动必然补不到

`pages/cart/cart.js:192-205` 的 `fillPrices` 用 `getAllProducts()`（非 `force`）建索引；
冷启动时这个调用会先返回磁盘瘦身缓存（`services/product.js:669-690`），里面没有成本价/经销商价 →
回填全部落空，`changed === false`，既不落盘也不重试，本次进购物车只显示零售价、合计偏高。

**修复**：改用 `getAllProducts({ force: true })`，并区分「字段缺失」与「取数失败」两种状态（后者要提示可重试）。

## P1-22　缺价档时拿 `unitPrice` 兜底，把零售价标成「成本价/经销商价」

`miniprogram/utils/cart.js:183-193`：

```js
const cost   = isCost   ? (i.wholesalePrice != null ? i.wholesalePrice : i.unitPrice) : null;
const dealer = showDealer ? (i.dealerPrice != null ? i.dealerPrice : i.unitPrice) : null;
```

`unitPrice` 是「下单默认价」，本身就是三档里的最低价。用它冒充成本价/经销商价，会出现：
零售价 100 的商品，成本价一栏显示 100 并被标成「成本价」；`orderLabel` 还会因此把该行标成「经销商价」。

**修复**：缺档位就返回 `null`，整行不渲染；`orderLabel` 只从真实存在的档位里选；
`retail` 缺失时回源或显示「—」，不要用 `unitPrice` 顶替（对外报价单会把内部价标成零售价）。

## P1-23　首页分类切换有竞态：先发的旧请求会覆盖新分类

`pages/index/index.js:632-649`（`applyFilter` 捕获 `cat` 后 `await fetchByCategory`）与 `:682-694`：
await 回来后不校验 `this.data.activeCat` 是否仍是 `cat`，直接写 `this.renderList` / `setData({ products })`。
快速连点两个空分类时，旧请求后返回 → 左栏高亮 B、列表却是 A 的商品。

**修复**：`const token = ++this._filterSeq;` 在 await 后校验 `token === this._filterSeq && cat === this.data.activeCat`。

## P1-24　购物车 `refresh()` 无序号：连点 +/− 会让数量/合计回跳

`pages/cart/cart.js:169-179`：先读 storage 快照（`:172`），再 `await fillPrices()`（可能走网络），最后才 `setData`。
连点加减时，先发起的那次 refresh 可能最后落地，把界面回写成旧数量（storage 里已是新值）。

**修复**：加请求序号；或 `setData` 前重新同步读一次 storage 再算总价。

## P1-25　数量只有下限、没有上限，全链路不校验库存

`pages/product/detail.js:148-159` 的 `onQtyInput` 只保证 ≥ 1；`pages/cart/cart.js:231/237-246` 同理；
`confirm.js` 与 `createOrder` 全链路**没有任何库存校验**（grep 不到 stock 判断）。可提交 999999 件，
订单、ERP 报文、生产计划全被污染。

**修复**：详情/购物车按 `stock` 夹上限（无库存时给「缺货」提示而非放行）；确认页提交前做一次总量校验；
云端至少校验 `quantity` 为正整数且 ≤ 9999（见 P0-6）。

## P1-26　`updateOrderItems` 遇到缺价商品会把单价算成 0

`cloudfunctions/updateOrderItems/index.js:103-108`：

```js
let price = p.retailPrice;
if (ownerAuth.wholesale) price = Math.min(price, p.wholesalePrice);   // undefined → NaN
if (ownerAuth.dealer && ...) price = Math.min(price, p.dealerPrice);
price = r2(price);                                                    // r2 = Number(n)||0 → 0
```

老数据/手工建档缺 `retailPrice` 或 `wholesalePrice` 时，`Math.min` 得 `NaN`，`r2` 里 `Number(NaN)||0` 变 0，
整行 `unitPrice:0 / subtotal:0 / total:0`，订单白送。

**修复**：逐档判 `Number.isFinite(v) && v > 0` 再进候选；一个可用档都没有时返回失败，绝不静默按 0 处理
（与 `createOrder` 的 P0-6 一并改）。

## P1-27　`productPin` 把「读取」也挡在管理员校验后面 → 普通用户置顶排序失效

`cloudfunctions/productPin/index.js:52-56` 的管理员校验写在 `if (ev.action === 'get')` 之前，
而 `:60` 的注释明确「所有账号可读」；首页 `pages/index/index.js:430` 正是普通用户调 `action:'get'`，
恒收「无权限（仅管理员）」，前端 catch 后静默降级 → 全站用户看到的是未置顶的顺序。

**修复**：把管理员校验移到 `get` 分支之后；`get` 只返回 `id/pinOrder` 两个字段。

## P1-28　`productRank` 对新商品永不落库（`update` 静默 0 行）

`cloudfunctions/productRank/index.js:158-176`：先 `doc(pid).update()`，失败才 `set`。
但 `update` 对不存在的文档是**静默 0 行、不抛错**（本仓库多处注释已把这个坑记为铁律），
所以 catch 里的 `set` 兜底永远不执行：第一次被搜索/加购的新型号永远进不了热度榜，
`:192` reset 之后该 pid 也再统计不回来。

**修复**：判 `stats.updated === 0` 再 `set`（照 `cloudfunctions/customers/index.js:1130` 的写法）；
顺带把 `MAX_COUNT`（:25 声明后从未使用）用起来，并给 `report` 加频控。

## P1-29　新增商品时把 `deletedAt: _.remove()` 带进 `add`，新商品可能被判「已删除」

`cloudfunctions/saveProduct/index.js:137`、`cloudfunctions/importProducts/index.js:144`：
新增分支 `col.add({ data: doc })`，而 `doc` 里带着 `deletedAt: _.remove()`。
`_.remove()` 是**更新**命令，插入路径不认，实测会被序列化成 `{operator:'remove',...}` 真值落库；
而 `getProducts` 用 `deletedAt: _.exists(false)` 过滤（`:109/:209`）→ 新增商品在货架、管理列表里可能直接不出现。

**修复**：`add` 分支先 `delete doc.deletedAt`；只有 `update` 分支保留 `_.remove()`。

## P1-30　下单失败时的「演示单」兜底会制造幽灵订单并清空购物车

`miniprogram/pages/order/confirm.js:427-440`：

```js
const notDeployed = !!e && (e.errCode === -501000 || /未部署|FUNCTION_NOT_FOUND|FunctionName/i.test(msg));
if (!notDeployed) { /* 正常报错 */ return; }
// 造本地演示单，然后继续 removeStorageSync('cart') + 跳成功页
```

判定只看 `-501000`（函数不存在）。只要云函数因为任何原因返回这个码（环境切换、网关异常、
名字写错），用户就会得到一张**只存在于本机**的「成功订单」，购物车被清空，云端什么也没有。
配合 P1-5 的超时问题，这一条会造成「以为下单了、其实没下」。

**修复**：只在开发者工具的测试环境启用演示单，且显著标注「演示单·未上云」并保留购物车；
线上遇到 `-501000` 应直接报「下单服务不可用，请稍后重试」。

## P1-31　登录失败会静默降级成访客，且并发刷新可能用旧回包覆盖新状态

`miniprogram/app.js:85-93`、`:165-182`：`bootstrap` 吞掉 login 异常、`ready` 仍 resolve，
role/pricesAuthorized 停在初值 `visitor`，没有重试；`utils/auth.js:110-116` 的 `waitReady`
直接返回这个已 resolve 的 Promise，购物车/确认页都以为已就绪 → 老客户整场按访客价浏览。
另外 `refreshProfile` 没有请求序号，`bootstrap`、`mine onShow`、下单前 `ensureIdentity` 并发调 login 时，
晚到的旧回包会整体覆盖 `role/pricesAuthorized/hideDealerPrice`。

**修复**：记录 `loginFailed` 做有限重试；`onShow` 时 `openid` 为空再拉一次；
`refreshProfile` 加 epoch token，只接受最新一次回包。

## P1-32　若干「静默失败」的写入与并发

- `cloudfunctions/customers/index.js:208-217`：`forEach(async m => { await doc.remove(); })` 的 async 回调未被 await，
  移出成员/退公司后 ERP 映射删除是浮动 Promise，实例回收即丢；→ 改 `for...of + await`。
- `cloudfunctions/updateOrderItems/index.js:54-55`：`(await ...doc(orderId).get()).data` 对不存在订单**抛异常**，
  而 `main` 没有 try/catch，`:55` 的 `if (!order)` 是死代码，客户端只收到 SDK 原始报错；→ 包 try/catch。
- `cloudfunctions/genThumbs/index.js:98-102`：生成失败仍写 `thumb:''`，记录继续满足 `pendingWhere()`，
  `finished` 永不 true，前端按 `finished` 续跑会无限重试同一批；→ 写失败标记并从 pending 排除。
- `cloudfunctions/importProducts/index.js:104/142-153`：数组里有 `null`/非对象元素直接 TypeError；
  `Promise.all` 任一失败整批抛出，已写入的部分没有汇总 → 管理员看到「调用失败」，库其实写了一半；→ 过滤非对象行 + `allSettled`。

## P1-33　`applyPriceAuth` 用用户手填的手机号覆盖微信已验证号码

`cloudfunctions/applyPriceAuth/index.js:121-128`：`ev.phone` 在 `:62` 没有任何格式校验，
却用 `_.set` 覆盖 `users.phone`。后果：
- 冲掉 `getPhone` 写入的**微信验证号码**；
- 本函数 `:101` 的「`/^1\d{10}$/` 即算已注册」判据变成用户自证；
- `customers.inviteByPhone`（`:352`）按 phone 找用户，可被用来把别人的号码挂到自己名下。

**修复**：校验 11 位；`users.phone` 已有值时不覆盖，认证联系方式另存 `certPhone`。

---

# 三、P2：质量与运维（不紧急，但值得一并处理）

1. **管理员白名单实际失效**：`getOrders/index.js:51-53`、`getOrder/index.js:172-174`、
   `deleteOrder/index.js:21-23` 都写 `const doc = res.data && res.data[0]` —— `doc().get()` 返回的是
   **对象**，`[0]` 恒 `undefined`，白名单永远读成空。`login` 和 `claimAdmin` 已经改成兼容两种形态
   （并有注释），这三个函数漏改。→ 统一抽一个 `readConfigDoc()` 工具。
2. **ERP 单据日期用运行时时区**：`erpApi/index.js:56-59`（用于 `:712/:721/:729/:753`）用 `new Date()`；
   云函数运行时常为 UTC → 北京时间 00:00-08:00 开单会写成前一天。→ 统一 +8h 后取 `getUTC*`。
3. **ERP 账套路径写死**：`erpApi/index.js:272` 的 `/yunerp362557/`，而 `saveConfig` 允许改账套 →
   换账套后所有调用 404。→ 从登录返回的 `RedirecteUrl` 解析账套段。
4. **库存「未知」被写成 0**：`erpApi/index.js:1610` `Number(g.stock) || 0`，前端把「没取到」显示成「缺货」。
5. **经手人校验 fail-open**：`erpApi/index.js:1094` 职员表为空时直接 `ok:true`，而本部署职员表恒 0 行。
6. **改价会清掉软删墓碑**：`priceCore.js:128` 无条件 `deletedAt: _.remove()`，给已删商品改一次价，
   增量同步就把它当正常商品写回客户端缓存。
7. **报价单列表串行翻 10000 条**：`quotation/index.js:75-79`，管理员全量时必撞超时，异常统一 catch
   后返回 `success:false`，前端一条都拿不到。
8. **后台登录锁定是全局计数**：`adminApi/index.js:751-757`，任何人连错 5 次即可把整个后台锁 15 分钟（可反复）。
   另 `:586` `maxRows` 允许请求体覆盖服务端 120 行上限。
9. **`erpSync` 批量更新无分批**：`erpSync/index.js:606/624` `_.in(ids)` 直接塞全量。
10. **压缩包大小口径不一致**：`pages/admin/zip-images/index.js:66` 放行 200MB，而
    `services/zipImages.js:196-198` 明确单卷约 90MB、60s 超时 → 大包白传且报「未能启动」；
    `cloudfunctions/zipImages/index.js:504/521` 只在两条成功路径删临时 zip，中途放弃会永久占存储。
11. **价格识别太窄**：`prices.js:45-47` `normKey` 不去 BOM、不去括号单位，「零售价(元)」不匹配任何别名，
    CSV 带 BOM 时首列「型号」也不匹配 → 整表退化成按列序解析且无提示；`:70-73` 过滤空行后行号错位。
12. **示例行检测规则与模版不一致**：`import.js:37` `SAMPLE_BRAND = /^品牌[A-Za-z]$/`，而模版写的是「示例品牌」
    → `sampleCount` 恒 0，用户不删示例行就会把 `MODEL-DEMO-001` 导进正式库。
13. **新增商品不校验型号唯一**：`edit.js:406-413` + `saveProduct/index.js:118-121`，同型号换类别可造出
    两条 `id` 相同的文档；价格输入空串直接落 0，且绕过 `priceCore` 的 `MAX_PRICE=1e7` 与两位小数规则。
14. **类别排序整包覆盖**：`products.js:1376-1385` 用本地旧 `catList` 调 `categoryMeta.save`（云端 `doc.set` 整体替换），
    弹层期间别人新增的类别会被静默删除。
15. **仓库卫生**：根目录 55 个 `upload-info*.json`（5 套命名并存）已入库；`vfy2/` 是 121MB 的
    `createOrder`/`erpApi` 副本，含与主工程相同的 P0 缺陷，修复时极易漏改。

---

16. **首页「重试加载」失败会清空货架**：`pages/index/index.js:590-601`。
    `getAllProducts` 失败时是「返回空数组」而不是抛错（`services/product.js` 的 `fetchAll` catch → `return []`），
    所以 `:598` 的 catch 永不触发，`this.all = filterVisible([])` 直接把已加载的列表清成空态。
    → 失败时保留原 `this.all`，只提示「刷新失败」。
17. **`applyFilter` 改写 `activeCat` 后不重算**：`pages/index/index.js:684-701`。
    末尾 `catViewFor` 在「浏览模式隐藏空货架」时会把 `activeCat` 改到 `cats[0]`，
    但 `products` 已按旧 `activeCat` 切好且不再重算 → 左栏高亮 A、右侧仍是 B（或空列表）。
    → 若 `view.activeCat !== cat`，用新 cat 重新过滤一次再 `setData`。
18. **详情页没有 loading / 失败态**：`pages/product/detail.js:43-46` + `detail.wxml:1`。
    整页被 `wx:if="{{product}}"` 包住，`product` 为 null 时只有一句 toast + 全白页，无重试入口。
    → 加骨架屏与「加载失败·重试」空态（保留 id）。
19. **商品 id 拼 URL 不 encode**：`pages/index/index.js:1469`、`pages/cart/cart.js:272`、
    `pages/product/detail.js:42/51`、`onShareAppMessage`。商品 id 就是 model，管理员可填任意字符；
    含 `&`/`#`/`%` 时参数被截断，详情页跳「商品不存在」。
    → 跳转处 `encodeURIComponent(id)`，`onLoad` 处 `decodeURIComponent`（失败兜底原值）。
20. **触底加载是「整体重切」而非追加**：`pages/index/index.js:1131-1137`（配合 `:708-722`）。
    每次 `scrolltolower` 都从完整列表重跑 `_sliceForRender`（含全量 `mergeStock` 生成新对象）再整体 `setData`，
    分页越深 payload 越大，且对象身份全变导致已渲染的所有 `product-card` observer 重跑。
    → 只 `setData` 新增区间（`products[${i}]` 路径赋值），复用未变化的商品对象。
21. **价格渲染门槛用 `!p.retailPrice`**：`components/product-card/product-card.js:47-49`、`price-tag.js:15`。
    零售价缺失/为 0 的商品整块价格不渲染，且早退时不清空 `retail/cost/dealer`，卡片可能残留上一个商品的价格。
    → 以「任一可见档位存在」为门槛，无价时显式清空并提示「待补价」。
22. **榜单可被刷、调试函数口径失真**：`cloudfunctions/productRank/index.js:25/131-149` 的 `MAX_COUNT` 从未使用，
    `report` 无鉴权无频控，可把某型号热度刷到任意大（直接影响首页「常搜/常用」排序），
    也可用任意 pid 无限创建文档；`cloudfunctions/dbgProducts/index.js:12` 的 `.limit(1000)` 在云函数端会被静默截断成 100 条，
    调试结论本身不可信（该函数还缺 `package.json`、无鉴权，见 P1-19）。

---

# 四、建议的修复顺序

**第 1 批（当天，止血；改动量都很小）**

1. `dbClean` 加管理员校验 + 禁止默认 `clean` + 有效类别为空时拒绝执行（P0-10）— 最优先，
   它是唯一能一键清空商品库的函数；
2. `zipImages` 入口加管理员校验（P0-11）；
3. `notifyAdmin` 的四个推送 action 只接受内部调用（P0-12）；
4. `createOrder` 身份优先级（P0-1）— 1 行；
5. `shipOrder` 补管理员与状态校验（P0-3）— 15 行；
6. `erpApi` 的 `__internal` 判据（P0-2）— 5 行；
7. `claimAdmin` 删内置码 + 要求「系统无管理员」（P0-4）— 10 行；
8. 下单价格 `> 0` 校验 + `quantity` 校验（P0-6）— 5 行；
9. 登录页/README/`note` 删掉默认口令，`getConfig` 缺 hash 时拒绝服务（P0-5）。

> 这 9 条互不冲突，可以一个人半天改完、一次性上传。改完请务必确认：**云函数全部重传**，
> 因为 `createOrder`/`erpApi` 的调用方和被调用方是成对改的。

**第 2 批（本周，防数据继续损坏）**

10. 统一三套权限口径（P0-13）—— 抽 `priceAuth` 共享模块，`login` 写回 users，`createOrder` 复用；
11. `getProductDetail` 强制回源（P0-7、P1-20）—— 一条 `force` 分支同时修好编辑页和详情页；
12. 导入空价格不落 0（P0-8）、`updateOrderItems` 缺价不落 0（P1-26）；
13. `customers.save` 逐字段写（P0-9）；
14. 订单列表分页（P1-1）、批量删除分批（P1-2）。

**第 3 批（两周内，口径统一）**

15. 报价单/改价链路服务端重算（P1-8、P1-9）；
16. 下单与转单幂等（P1-5）、金额回传与差异确认（P1-4）；
17. 分页排序统一 `_id`（P1-10）、后台结果页的总账校验（P1-3）；
18. 购物车/确认页价格刷新与竞态（P1-21 ~ P1-24）。

**第 4 批（有余力再做）**：P2 列表，建议先做「白名单读取」「ERP 时区」「台账/仓库卫生」三项。

> 每批修完，建议用 `Claw/` 下现成的 harness 脚本回归（项目里已有 `check-*` / `verify-*` 共 40 多个），
> 尤其是 `check-company-auth.js`、`prices_harness.js`、`check-visibility.js` —— 它们直接调云函数主干，
> 改完鉴权和取价逻辑后跑一遍能挡住大部分回归。

---

# 五、确认做得不错的地方（避免只报坏消息）

- **价格展示侧的三档可见性逻辑很扎实**：`utils/auth.js` 的 `priceForRole` / `canSeeDealerPrice`
  对 `undefined/NaN` 的兜底、代客视角与真实身份的分离、同价时档位标签的判定，都考虑到了实际踩过的坑。
- **后台（`adminApi`）的 token 设计是对的**：scrypt + 随机盐、只存哈希、`timingSafeEqual`、
  token 只从库查不本地解析、改密踢会话、写操作有 `webLogs`。问题只在「初始口令」这一个点上。
- **商品同步的编码规范很成熟**：`_slimProduct` 明确不落盘成本价（防换账号越权）、
  增量同步对 `Date`/`Number` 两种 `updatedAt` 分桶、`where` 是替换语义的注释、1MB 响应与 3 秒预算的权衡。
- **ERP 开单的断点处理**（登录熔断、单号查重、写后回读、删单三道门禁、`erpStatus` 回写）是这套系统里
  工程质量最高的部分。
- 未发现 `wx:for` 缺 `wx:key`、`navigateTo` 闯 tabBar、页面文件缺失、云函数缺 `wx-server-sdk` 依赖
  这类「低级但致命」的问题（`dbgProducts` 除外）。

---

## 附：本次审查的验证方式

- 所有 P0 均回到源码逐行复核，并确认「客户端能构造出触发条件」（`wx.cloud.callFunction` 的 `data` 就是 `event`）。
- P1/P2 中标注行号的问题，均由两路独立审查交叉出现或经我本人复读确认。
- 审查期间 `miniprogram/pages/index/index.js` 被外部改动过（1728 → 1736 行），
  该文件的行号以审查当时（约 12:10）的版本为准；其余文件行号与当前工作区一致。
- 未修改任何业务文件；本报告是本次唯一新增文件。

---

# 附录 A：本该在数据库、却写死在代码里的数据

> 2026-11-03 追加。这一节回答「代码里还有哪些残留数据」——判定标准：
> **这份数据是否已经在数据库里有真值、是否会被运营/管理员修改、修改它是否需要发版。**

## A0 速查表

| # | 数据 | 位置 | 现状 | 建议迁往 |
|---|---|---|---|---|
| A1 | 品牌字典（锐捷/胜为 + 配色 + 简介） | `miniprogram/utils/constants.js:18,22` | 与 `config.brands` 双份真值，被迫引入 `deleted` 排除机制 | `config.brands`（已有），删常量 |
| A2 | 旧类别 ID→品牌映射 `cat_ruijie_*` / `cat_shengwei_*` | `index.js:50`、`products.js:34`、`edit.js:17`、`categoryMeta/index.js:19` | 这些类别已被「彻底删除」，映射只对不存在的数据生效 | 直接删；品牌只读 `categoryMeta.items[].brand` |
| A3 | 30 个种子商品型号清单 | `cloudfunctions/dbClean/index.js:48-65` | 历史演示数据被固化进清理工具 | `config.legacySeeds` 或删掉该 action |
| A4 | 后台三个接口写死 `brand: '胜为'` | `cloudfunctions/adminApi/index.js:325,363,433` | 一次性补图工具变成了永久接口 | 品牌改为入参 `q.brand` |
| A5 | ERP 部署参数（账套路径 / 主机 / MAC / 仓库） | `cloudfunctions/erpApi/index.js:27,272,...` | 绑定单一账套，换账套即全链路 404 | 从登录 `RedirecteUrl` 解析 + 配置项 |
| A6 | 后台初始口令、管理员开通码 | `adminApi`（已改为注释说明）、`claimAdmin:25` | 已加「已有管理员则关闭」，但常量仍在 | 删常量，缺失即拒绝 |
| A7 | 订单号前缀 `BJ` 与 9999 上限 | `cloudfunctions/createOrder/index.js:419` | 业务规则硬编码 | `config.orderNo` |
| A8 | Excel 模板示例行 | `import.js:313`、`customers.js:449` | 会被误导入（已知 P2） | 注释行或独立 sheet |
| A9 | 报价单免责声明 | `quote/preview.wxml:67`、`quote/share.wxml:14` | 法务文案写死在两个模板里 | `config.quote.terms` |
| A10 | 仓库历史产物 | 71 个 `upload*.json`、`vfy2/` 121MB、两份 861K xlsx | 与运行无关，纯体积 | 删除 / gitignore / 去重 |

**已经清理干净的部分**（值得肯定）：`CATEGORIES = []`、`MOCK_PRODUCTS = []`（17 款示例已彻底移除），
`brandMeta` / `categoryMeta` / `popupMeta` / `notify` 四套配置都已经是 DB 驱动，代码里没有硬编码 openid，
也没有把公司抬头、开户行、税号写进代码。

---

## A1 品牌字典：最典型的一处，而且已经产生了连锁复杂度

```js
// miniprogram/utils/constants.js:18
const BRANDS = ['锐捷', '胜为'];
const BRAND_META = {
  '锐捷': { color: '#1D4ED8', intro: '网络设备 · 网关/交换机/无线/防火墙' },
  '胜为': { color: '#E8890C', intro: '综合布线 · 跳线/工具/水晶头/线材' }
};
```

**为什么这是问题**：数据库里已经有 `config/brands`（由 `cloudfunctions/brandMeta` 读写，管理员可在
「商品管理 → 品牌」里增删改）。但前端每次都会把常量**合并**进云端列表：

```js
// pages/index/index.js:1186
const names = BRANDS.slice().filter(b => del.indexOf(b) < 0);
```

于是「管理员删掉锐捷」之后，常量又把它加回来，表现为「删了又出现」。为了压制这个行为，
项目被迫引入了一整套 `deleted` 排除机制：

- `brandMeta.get` 要返回 `deleted` 数组（云端记录被删的品牌名）；
- `index.js` / `products.js` / `edit.js` / `customers.js` 四处都要 `filter(del.indexOf(b) < 0)`；
- 删除品牌时还要把它连同 `BRAND_META` 里的名字一起写进排除列表（`products.js:1239` 有专门注释）。

全项目目前有 **100 多处**代码在处理 `deleted`（类别 + 品牌两套），其中相当一部分存在的原因就是
「代码里有一份删不掉的数据」。这是「数据写进代码 → 代码臃肿 → 运维更难」的完整闭环。

**建议的迁移（一次性，约半天）**：
1. 跑一次脚本，把常量里的 `color/intro` 写进 `config.brands`（若库里还没有这两个品牌）；
2. 删掉 `BRANDS`/`BRAND_META`，`buildBrands` 只从「云端 meta ∪ 商品里出现过的 brand ∪ 类别自带 brand」取；
3. `brandMeta.get` 不再返回 `deleted`，前端删掉所有品牌维度的 `del` 过滤；
4. 兜底：云端取不到时显示空品牌条 + 「加载失败，点此重试」，而不是回落到常量。

> 类别维度已经做对了（`CATEGORIES = []`），品牌维度是最后一个没清理干净的。

## A2 旧类别 ID → 品牌的前缀映射

```js
// 同一个函数被复制到了 4 个地方
function catBrandById(id) {
  if (/^cat_ruijie_/.test(id)) return '锐捷';
  if (/^cat_shengwei_/.test(id)) return '胜为';
  return '';
}
```

`index.js:50`、`products.js:34`、`edit.js:17`、`categoryMeta/index.js:19` 各一份。
但 `constants.js` 的注释明确写着：21 个内置类别已「彻底删除、不再找回」，挂着它们的商品也一起删了。
也就是说这段映射**只对不存在的数据生效**，纯粹是历史包袱，还带来「四份实现要同步改」的维护成本。

**建议**：四处统一删除，`catBrand` 一律取 `categoryMeta.items[].brand`；
若担心老商品没有 brand，用商品自带的 `p.brand` 兜底即可（现在 `buildBrands` 本来就是这么做的）。

## A3 种子商品清单

```js
// cloudfunctions/dbClean/index.js:48
const SEED_ID_SET = new Set([...30 个型号...]);
const SEED_ID_RE = /^(RG-NIC|RG-SFP|RG-CAB|SW-RJ45|SW-CABLE)-\d{2}$/;
```

这是「清理早期演示数据」用的一次性工具，但清单被永久固化在云函数里，还占了 20 多行注释解释
`initData`/`seedData` 的历史。这类**只跑一次**的迁移脚本，不该长期留在生产云函数里。

**建议**：把清单挪到 `config.legacySeeds`（跑完保留即可），或直接删掉 `purgeSeed` 这个 action；
后台那个「清理演示商品」按钮同步下线。

## A4 后台接口里写死的品牌「胜为」

```js
// cloudfunctions/adminApi/index.js:325 / 363 / 433
const where = { brand: '胜为' };
```

`products.imgStatus`、`products.imgFiles`、`products.dedupImages` 三个接口都写死了品牌。
从注释看，这是当初为「胜为图片补缺」写的一次性维护工具，现在成了永久 API：
换一个品牌要补图就得改代码重发。

**建议**：`const where = q.brand ? { brand: String(q.brand) } : {};`，前端加一个品牌选择；
或者确认这批图已经补完后，把三个 action 从 `ACTIONS` 表里删掉。

## A5 ERP 部署参数

| 常量 | 位置 | 次数 |
|---|---|---|
| 账套路径 `/yunerp362557/` | `erpApi/index.js:272,275,304,...` | 15 处 |
| 登录地址 `https://erplogin.hhyunerp.com/Account/UserLogin` | `:27` | 1 处（另有 2 处硬编码 GetZtList） |
| 业务主机默认值 `http://hw-bjyhherp-rj002.rwxyun.cn` | `:5054` | 1 处 |
| 客户端 MAC `FA163EDF50C7`（抓包遗留） | `:1307, 4684` | 2 处 |
| 默认仓库 `ktypeid '00001'` | `:361,377,1289,2005,3796,4592,4668` | 7 处 |

这些是**部署配置**，不是代码：换账套、换 ERP 服务商、换仓库，现在都必须改代码发版。
`/yunerp362557/` 尤其危险——`saveConfig` 明明允许改账套，但只要账套变了，所有接口 404
（本报告 P2 已记录）。

**建议**：
- 账套段从登录返回的 `RedirecteUrl` 里解析出来存进 `SESSION`，全链路统一用；
- `ktypeid` / `macaddress` 变成 `config.erpApi` 的必填项，缺失时直接报「未配置」而不是用默认值；
- 登录域名做成配置项（默认值可保留），业务主机已经支持 `cfg.bizBase`，把默认值清掉即可。

## A6 口令与开通码

- `cloudfunctions/claimAdmin/index.js:25` `ADMIN_CLAIM_CODE = 'REDACTED_ADMIN_CLAIM_CODE'` 仍在（已加「系统已有管理员则关闭」的闸，比之前安全，但常量本身还是数据）；
- 后台初始口令已清理干净：`adminApi` 里只剩一段说明为何移除的注释；`admin-web/index.html`、
  `admin-web/README.md`、根 `README.md` 均已无明文口令（本次已复检）。

**建议**：删掉常量，`claimCode` 只从 `config.adminWhitelist` 读；读不到就返回「未配置开通码」。

## A7 订单号规则

`createOrder/index.js:419`：`const prefix = 'BJ' + dateStr;`，`MAX_DAILY_SEQ = 9999`（同文件上方）。
前缀是业务规则（公司缩写），换主体/多主体时就得分叉。

**建议**：`config.orderNo = { prefix: 'BJ', dailyMax: 9999 }`，读不到时用 `BJ` 兜底。

## A8 / A9 模板示例行与免责声明

- `import.js:313` 硬编码了 `['示例品牌', demoCat, 'MODEL-DEMO-001', ...]`；
  `customers.js:449` 硬编码了 `['示例科技有限公司', '张三', ...]`。
  与已知 P2 叠加（`SAMPLE_BRAND` 规则匹配不上「示例品牌」），这些示例行会被真实导入。
- `quote/preview.wxml:67` 与 `quote/share.wxml:14` 各写了一遍
  「备注：报价仅为当前实时报价，时效有限；具体下单价格以实时波动为准。」
  法务/运营文案改一次要发一次版，而且两处容易改漏。

**建议**：示例行改成真正的注释行（首列 `#`）或独立 sheet；免责声明走 `config.quote.terms`，
模板里只留 `<text>{{terms}}</text>`。

## A10 仓库里的历史产物（不是数据，但同样让仓库臃肿）

| 内容 | 体积/数量 | 建议 |
|---|---|---|
| `upload-info*.json`（5 套命名并存） | 71 个文件 | 删除、加进 `.gitignore`，版本号收敛到 `project.config.json` |
| `vfy2/`（createOrder + erpApi 的完整副本，含 node_modules） | 121 MB | 删除；它含与主工程相同的缺陷，修的时候极易漏改 |
| `review-shots/` | 796 KB | 移出仓库或放对象存储 |
| `miniprogram/pages/{quote,admin}/vendor/xlsx.full.min.js` | 各 861 KB | 两份完全相同，合成一份（或挪到云函数/按需下载） |
| `Claw/`（40+ 个 harness 脚本） | 612 KB | 保留可以，但建议单独目录 + 在 README 说明「非生产代码」 |

小程序包体 3.4 MB，其中 1.7 MB 是两份相同的 xlsx —— 虽然分属两个分包、不占主包 2 MB 限额，
但「同一份第三方库在仓库里存两遍」本身就是维护隐患（升级时只改一处就会不一致）。

---

## 迁移顺序建议

1. **先 A1**（品牌）：它是唯一「已经逼出额外机制」的一项，清掉之后能连带删掉品牌维度那一批 `deleted` 逻辑；
2. **再 A2/A3/A4**（纯删除类）：没有风险，删完代码直接变短；
3. **然后 A5/A7**（配置化）：涉及云函数，需要和 ERP 联调，建议单独一批；
4. **最后 A6/A8/A9/A10**（安全与体验）：A6 可并入上一轮安全修复，A8/A9 随下次前端发版，A10 随时可做。

> 判据很简单：**凡是运营/管理员会在界面上改的东西，都不该出现在 `.js` 里**。
> 现在项目里符合这个描述的只有品牌、种子清单、模板示例行、免责声明四处；
> 其余（ERP 参数、订单号前缀）属于「部署配置」，应该走 `config` 集合而不是代码常量。
