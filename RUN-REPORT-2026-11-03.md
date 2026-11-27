# 小程序运行 & 代码比对报告

- 日期：2026-11-03
- 对象：`zhilian-hardware-miniprogram`（微信原生 + 云开发，环境 `cloudbase-d9gsgg7pqde507163`）
- 运行方式：微信开发者工具自动化（`cli auto` + miniprogram-automator），真实登录态、真实云环境
- 代码比对：项目自带 `Claw/` 46 个守门脚本（静态断言 + 假 SDK harness + 反向注入）

> 说明：本环境没有名为「代码比对」的通用技能。这个项目里承担该职责的是 `Claw/check-*.js`、
> `Claw/verify-*.js`、`Claw/*_harness.js` 三套脚本，本次即用它们做比对与回归。

---

## 一、结论速览

| 维度 | 结果 |
|---|---|
| 页面可打开 | **9/9** |
| 关键链路 | **通**：商品详情 → 加购 → 购物车 → 订单列表(50单/14组) → 订单详情 |
| 云函数 | **9/10 正常**（另 1 个是预期的错误入参），`productRank.get` 失败 |
| Claw 守门 | **31 绿 / 15 红**，红的大多不是代码坏了，而是断言没跟上重构 |
| 真问题 | 1 个功能性（热度榜失效）+ 4 个体验/健壮性问题 |
| 性能 | 页面首屏 0.1–14.4s，管理页最慢（3087 条商品） |

**一句话**：功能主干是通的；真正的风险不在业务代码，而在**守门脚本已经和实现脱节**——
它现在既拦不住新回归，又会持续报假警。

---

## 二、代码比对：Claw 46 个脚本

运行结果：**31 通过 / 15 失败**。逐条判定如下（"判定"列是我读代码后的结论）：

| 脚本 | 失败断言 | 判定 | 依据 |
|---|---|---|---|
| `check-prod-read-diag` | G6/G7/G8 等 5 条 | **断言滞后** | `getLastErrorText` 已导出（product.js:799）；分页失败容错已改成 `Promise.all(...).catch(() => null)`（:119-129），断言还在找旧变量名 `const PAGE`、旧 `forEach` 写法 |
| `check-image-viewer` | B1 主图挂了 openViewer | **断言滞后** | `detail.wxml:14` 已 `bindtap="openViewer"`，断言匹配的是旧模板结构 |
| `check-proxy-order-visibility` | T14g list.js 捕获 admin | **断言滞后** | `list.js:189` 已是 `decorateOrders(orders, this.data.admin)` |
| `check-sort-owner-price` | 服务端回落档案 perm | **断言滞后** | `createOrder:128-134` 已读 `cust.perm` 并并入授权 |
| `check-order-no` | 下单只发起 1 次 ERP 调用 | **断言滞后** | 现在有 2 处 `callFunction`：`pushOrder` + `notifyAdmin`（:468/:488），统计口径没更新 |
| `check-import-edit-cats` | 判定走 validCatIds | **待确认** | 需看 `categoryMeta` 是否仍用写死白名单 |
| `check-stock-auto-align` | 4 条时间窗断言 | **待确认** | 读快照的时段判断可能被改成 +8h 时区口径，断言仍是旧时钟 |
| `getproducts_harness` | 抛 `TypeError: ... reading 'stockStatus'` | **脚手架失效** | 假 DB 不支持新的查询链，`list` 返回空导致断言自身崩掉；生产环境同接口正常返回 3087 条 |
| `prices_cloud_harness` | 抛异常（priceCore 栈） | **脚手架失效** | 同上，mock 与 `priceCore` 现状不兼容 |
| `etype_harness` | 1 条 | **待确认** | — |
| `verify-g21` | R10 注入点找不到 | **脚手架失效** | 断言里写死了 `const DIAG_BUIL…`，实现已改名 |
| `verify-g22` | 反向注入 2 条 | **脚手架失效** | 同上 |
| `verify-t14` | 与 check-proxy 同源 | **断言滞后** | 连锁失败 |
| `verify-t15` | 2 条 | **待确认** | — |
| `verify-order-customer-resolve` | 恢复后守门仍红 | **断言滞后** | 已人工核对：`getOrders` 无注入残留，`mine`/`scanCollection` 逻辑完好 |

**重要澄清**：这些 `verify-*` 脚本会临时改源码再恢复。我已检查 `cloudfunctions/getOrders`、
`getOrder`，**没有发现注入残留**（`const mine = false`、`customers.limit(100)` 都不存在）。

### 判定结论

守门体系已经**整体停留在旧实现上**：

- 描述里说「防某个回归」，但断言写的是旧变量名/旧文件结构，实现一重构就永远红；
- 假 SDK harness 不跟进查询链变化，直接抛错，等于这些回归测试**已经停摆**；
- 结果是最坏的一种状态：**真回归漏掉，假警报天天响**，团队会逐渐无视这套脚本。

---

## 三、实跑结果

### 3.1 页面

| 页面 | 结果 | 备注 |
|---|---|---|
| 首页 | OK | 有「高度链路异常」警告（见 4.3） |
| 商品详情 | OK | 5.8s 出数据（含重编译），图片 1 张，价档正常 |
| 购物车 | OK | 写入后 4.98s 渲染，合计 962.00（481×2，管理员经销商价） |
| 订单列表 | OK | 50 单 / 14 个日期组，115ms 渲染 |
| 订单详情 | OK | 1 行，合计 1574，客户「洛阳卓烜电子技术有限公司」，ERP 已开单 |
| 商品管理 | OK | 3087 条、65 个类别，首屏 14.4s（其中 7.4s 等数据） |
| 客户管理 | 部分 | 档案 983 条，`rows` 为 0（待确认是否需切页签才填充） |
| 报价单列表 | OK | 4 张 |
| 公司成员 | OK | 空态正常 |

### 3.2 云函数（自动化内直调，共 10 个）

| 函数 | 结果 | 耗时 |
|---|---|---|
| `login` | OK（role=admin） | 1033ms |
| `getProducts` | OK（hasMore=true，total=3087） | 2647ms |
| `brandMeta` | OK（3 个品牌） | 541ms |
| `categoryMeta` | OK（65 类） | 456ms |
| `popupMeta` | OK（未启用） | 440ms |
| `getOrders` | OK（61 单，hasMore=true） | 3305ms |
| `addresses.list` | OK | 3474ms |
| `quotation.list` | OK（4 张） | 2043ms |
| `productRank.get` | **失败：热度读取失败** | 481ms |
| `getOrder`（错误 id） | 预期失败：订单不存在 | 2123ms |

---

## 四、不通 / 异常点

### 4.1 `productRank.get` 线上失败 → 首页「常搜/常用」排序永远降级（真问题）

- 现象：调用返回 `{success:false, errMsg:'热度读取失败', degraded:true}`；
- 原因：`where({search: _.gt(0)}).orderBy('search','desc')` 需要**复合索引**，集合没有索引时云数据库直接报错，
  被 catch 后静默降级；
- 影响：首页排序里的「常搜 / 常用」拿不到数据，管理员在后台设置的排序方式也跟着失效；
- 修复：
  1. 云开发控制台给 `productRank` 建索引：`search` 降序、`used` 降序（或复合 `search+_id`）；
  2. 或者在 catch 里退回「不带 orderBy 的 where + 内存排序」，保证功能可用；
  3. 顺带把 `errMsg` 里带上 `e.message`，否则线上永远只看到「热度读取失败」。

### 4.2 图片查看器收到非数组（类型警告）

```
[Component] property "images" of "pages/product/components/image-viewer/index"
received type-uncompatible value: expected <Array> but got non-array value.
```
- 位置：`pages/product/detail.wxml:64` `images="{{product.images}}"`；
- 原因：`product.images` 在缓存/异常数据下可能是 `undefined` 或字符串；
- 影响：查看器退化为空数组，点图看大图会「点了没反应」；
- 修复：模板改 `images="{{product.images || []}}"`，并在 `detail.js` 里统一 `normalizeImages()`。

### 4.3 首页高度链路异常（每次 onShow 都告警）

```
[首页] 高度链路异常：.home=627px，应为 688px，已用可视窗高度兜底
```
- 位置：`pages/index/index.js` 的高度计算；
- 影响：目前有兜底不会错版，但会掩盖真实布局问题，且每页都刷警告；
- 修复：把「可视窗高度」作为唯一真源，删掉两套并存的计算；或至少在 devtools 下静音。

### 4.4 订单页的「管理员」判定来自 URL，不是角色

- `onLoad(options)` 用 `options.admin === '1'` 决定标题与列显示，而云端按真实角色返回全部订单；
- 现象：管理员从「我的」进入（不带 `admin=1`）时，页面标题是「我的订单」，列表却是全站订单；
- 修复：`onShow` 里用 `login` 下发的 `role` 覆盖，URL 只做首帧占位。

### 4.5 客户管理 `rows=0 / archiveRows=983`

- 可能是「注册用户」与「档案」两个数据源分开展示，首屏只填了档案；
- 需产品确认预期；若应同时填充，则 `load()` 的合并分支有遗漏。

### 4.6 首屏耗时

| 页面 | 首次渲染 |
|---|---|
| 商品管理 | 14.4s（等数据 7.4s） |
| 客户管理 | 11.7s |
| 商品详情 | 5.8s |
| 购物车 | 5.0s |

开发者工具环境偏慢，但**管理页 7.4s 等数据**是可优化的：
`adminApi`/`getProducts` 全量 3087 条一次性下发 + 前端 65 个类别重建，属于典型「首屏扛全量」。

---

## 五、优化建议

### P0（本周）

1. **修 `productRank` 索引**（4.1）——不修则「常用/常搜」长期静默失效。
2. **重建守门体系**：
   - 把断言从「匹配源码字符串」改成「调用函数 + 断言行为」（`_harness.js` 已有雏形，但 mock 要跟进查询链）；
   - 每个 `check-*.js` 顶部标注它守护的**行为**，而不是某个变量名；
   - 在 CI/本地加一条 `node Claw/run-all.js`，红即阻断；当前 15 个红必须先清零或标记 `skip` 并写原因。
3. **图片组件类型兜底**（4.2）——一行改动，直接修掉「点图没反应」。

### P1（两周内）

4. **管理页首屏减负**：商品管理先渲染前 50 条 + 骨架屏，剩余分页/空闲加载；类别与商品并行请求。
5. **订单页身份判定统一走服务端角色**（4.4）。
6. **首页高度链路收敛成单一真源**（4.3）。
7. **客户管理数据源确认**（4.5），补一条「注册用户 + 档案」合并的断言。

### P2（有空再做）

8. 给 `getProducts` 的 3087 条响应加 **ETag/增量**（现在已有 `since` 增量，但首屏仍是全量）。
9. 管理页的 65 个类别每次全量重建，可缓存到 storage 并做 diff。
10. `verify-*` 注入脚本改为**在临时副本上跑**，避免改动工作区（本次虽无残留，但机制上有风险）。

---

## 六、怎么复跑

```bash
# 1) 代码比对（46 个脚本）
cd zhilian-hardware-miniprogram
for f in Claw/*.js; do node "$f" >/dev/null 2>&1 && echo "OK $f" || echo "FAIL $f"; done

# 2) 小程序自动化
/Applications/wechatwebdevtools.app/Contents/MacOS/cli auto --project "$PWD" --trust-project --auto-port 9420 --port 14545
node /tmp/jd-tools/smoke3.js   # 页面 + 云函数 + 链路
```

> `/tmp/jd-tools/` 是本次临时脚本目录，包含 CDP 与 automator 的封装，可直接复用。

---

## 附：判定口径

- **真问题**：实跑可复现，且影响功能/数据。
- **断言滞后**：代码行为正确，脚本匹配的是旧实现。
- **脚手架失效**：mock/注入点与现状不兼容，脚本自身报错。
