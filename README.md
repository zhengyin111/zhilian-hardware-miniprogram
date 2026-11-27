# 数通&布线订单报价

微信原生 + 云开发，可直接发布。前端 16 屏（对应设计稿 16，received 合并进订单详情）＋ 15 个云函数（多品牌三档价格 / 按品牌授权 / 订单 / 发货 / 报价单在服务端强制落地）。

## 目录结构
```
zhilian-hardware-miniprogram/        # ← 用开发者工具「导入项目」选这一层（工程根）
├── project.config.json              # 工程配置：appid + miniprogramRoot/cloudfunctionRoot
├── project.private.config.json      # 工具私有配置（libVersion 等，可忽略）
├── README.md
├── miniprogram/                     # 小程序前端（由 miniprogramRoot 指向）
│   ├── app.js / app.json / app.wxss / sitemap.json
│   ├── assets/icons/                # tabBar 图标（产品/购物车/我的 × 常态/选中）
│   ├── pages/                  # 15 屏
│   │   ├── index/              产品首页（左分类 + 三档权限显隐）
│   │   ├── product/detail      产品详情 + 选购弹层
│   │   ├── cart/               购物车（出报价单 / 提交订单双出口 + 拖拽排序）
│   │   ├── mine/               我的（管理员订单入口 + 授权入口）
│   │   ├── admin/grant         授权管理（仅管理员可见，按品牌放通价格权限）
│   │   ├── order/              confirm 确认订单·线下结算 / success 下单成功 / list 我的订单 / ship 管理员发货
│   │   ├── quote/              generate 生成设置 / preview 预览（可勾选导出列） / share 分享
│   │   ├── auth/apply          工程商认证（公司/姓名/电话）
│   │   └── notify/             wecom 企微推送 / wechat 微信通知（预览）
│   ├── components/             product-card / price-tag
│   ├── utils/                  constants(示例数据+BRANDS) / cloud(封装) / auth(角色与价格判断) / cart(购物车读写+装饰)
│   └── services/               product / user(含 admin 接口) / order / quote
└── cloudfunctions/             # 9 个云函数（cloudfunctionRoot，wx-server-sdk）
    ├── login                   静默登录 + 角色与 dealerBrands 下发
    ├── getProducts             按身份 + 按品牌下发商品价（零售公开；成本价认证后返回；经销商价按品牌放通）
    ├── applyPriceAuth          工程商认证申请（后台批准后给成本价权限）
    ├── createOrder             下单（服务端按可见最低价重算，防篡改）
    ├── shipOrder               管理员发货（更新状态 + 发货单 fileID）
    ├── createQuote             生成报价单（服务端锁口径）
    ├── initData                初始化示例商品（部署后调一次，已打 brand）
    ├── adminGetUsers           管理员拉取用户列表与授权（管理员校验）
    └── adminSetPerm            管理员按品牌/角色设置授权（管理员校验）
```

## 部署步骤
0. **导入项目**：开发者工具 →「导入项目」，目录选 `zhilian-hardware-miniprogram/`（工程根，含 `project.config.json` 的那一层），AppID 填 `wxb0dff8a16d7099f4`。
1. **AppID**：已完成。`project.config.json` 的 `appid = wxb0dff8a16d7099f4`；该文件务必留在**工程根**，靠 `miniprogramRoot: "miniprogram/"` 指向前端目录（放错位置会报「未找到 app.json」）。
2. **云开发**：开发者工具 → 云开发 → 环境 `cloudbase-d9gsgg7pqde507163` 已就绪，`miniprogram/app.js` 的 `env` 已填好。
3. **上传云函数**：右键 `cloudfunctions/` 下每个文件夹 → 上传并部署（云端安装依赖）。共 **15 个**。
   > ⚠️ **铁律：每个云函数目录必须同时含 `index.js` 和 `package.json`，且 `package.json` 的 `dependencies` 里要有 `wx-server-sdk`。**
   > 只放 `index.js` 会导致两种故障：上传时提示「上传代码失败」；或侥幸传上去后运行时报 `Error: Cannot find module 'wx-server-sdk'`（errCode **-504002** functions execute fail）。
   > 自检：`cloudfunctions/` 下每个子目录的 `package.json` 都应为 `{"name":"<函数名>","version":"1.0.0","main":"index.js","dependencies":{"wx-server-sdk":"~2.6.3"}}`。
4. **建集合**：云开发控制台 → 数据库，新建集合 `users / products / categories / orders / priceAuth / quoteSheets / config / productRank`。
   - `products` 建议对 `id`、`categoryId` 建索引；`users` 建议对 `role` 建索引。
   - ⚠️ **`productRank` 必须手动建**（代码里 `db.collection('productRank')` 不会自动建集合）：不建的话，`report` 上报计数会 `update`/`set` 双双失败、但外层仍 `return { success: true }` → **上报静默丢失**，首页「常搜/常用」排序也永远走内存兜底（`indexed:false`）。建好后给 `search`、`used` 两个字段各建一条「降序 / 非唯一」索引，等状态变「正常」；云端测试入参 `{"action":"get"}`，返回 `indexed` 应为 `true`。权限选「无权限 / ADMINONLY」（只被云函数读写）。
5. **初始化数据（二选一）**：
   - `initData`：写入 4 款示例商品与分类（早期占位数据）。
   - `seedData`：**先清空再重建**为「锐捷 / 胜为」2 品牌、12 类别、30 款测试产品；传 `{"clearOnly": true}` 仅清空不生成。管理员也可在小程序首页空状态里点「生成测试数据（锐捷 / 胜为）」直接触发。
6. **设初始管理员**：在云开发控制台手动把某个 `users` 记录 `role` 设为 `admin`（首次需手动，后续可在「授权管理」页互转）。管理员才能在「我的 → 授权管理」里给其他人按品牌放通价格权限。
7. **隐私协议**：公众平台 → 设置 → 服务内容声明 → 配置《隐私保护指引》并发布；代码中已在授权申请页调用 `wx.requirePrivacyAuthorize`。
8. **订阅消息（可选）**：申请「订单创建 / 发货」模板，把模板 ID 填入 `order/confirm.js` 的 `tmplIds`。
9. **管理后台 admin-web（可选，但推荐）**：本地 `admin-web/` 是纯前端管理页，通过 HTTP 触发调 `adminApi` 云函数。
   - ⚠️ **本环境（老版微信云开发）控制台 UI 不支持 HTTP 触发**：在「云函数触发器配置」编辑器里手动写 `{"triggers":[{"type":"http",...}]}` 会报「触发器类型，目前仅支持 timer」。不要在控制台配，直接改代码：`cloudfunctions/adminApi/config.json` 的 `triggers` 里加一条 `type:"http"`（与 `erpApi` 定时器同款字符串 `config` 写法，`path:"/admin-api"`、`method:"ANY"`），再用 CLI 部署：
     ```bash
     wechatidecli cloud functions deploy --names adminApi --project <工程根绝对路径> --env cloudbase-d9gsgg7pqde507163
     ```
     CLI 走的是后端部署接口，能绕过控制台 UI 的限制把 HTTP 触发真正建出来（已实测：`adminApi` 部署成功后端点 `https://cloudbase-d9gsgg7pqde507163.service.tcloudbase.com/admin-api` 可正常登录路由、CORS 头已内置）。
   - **设初始化口令**：控制台 → `adminApi` → 配置 → 环境变量，新增 `ADMIN_WEB_INIT_PWD`（自定 ≥10 位强口令），**保存后必须重新部署 adminApi 才生效**。旧版本若数据库 `config/adminWeb` 已存旧口令 hash，环境变量不会生效、旧口令仍能登录 → 最干净的做法是删掉该文档并重启 adminApi，它会用新口令重建。
   - **接前端**：把端点地址填进 `admin-web/config.js` 的 `window.ZL_API_BASE`（或临时用 `index.html?api=...` 先试）。双击打开 `admin-web/index.html`，用 `admin` + 你设的 `ADMIN_WEB_INIT_PWD` 登录，**登录后立刻点右上角「修改口令」换掉它**（环境变量只是初始化用，改完即与它无关）。

## 本地预览（未部署也能看界面）
- `project.config.json` 的 `appid` 可先用 `touristappid`（游客模式），但云能力不可用。
- 前端已内置示例数据兜底：未部署云函数时，首页/详情/购物车/报价单用 `utils/constants.js` 的示例商品；下单与订单列表走本地 Storage，整条链路可点击演示。
- 部署后由 `getProducts` 按账号身份 + 品牌返回真实三档价。

## 价格与授权规则（多品牌 · 三档价 · 服务端强制）

### 三档价
- **零售价 retailPrice**：所有访客可见（公开）。
- **成本价 wholesalePrice（对外叫「成本价」，黄色高亮）**：工程商认证后可见；购物车/订单页显示在购物车与订单确认页，列表卡与详情页也显示。
- **经销商价 dealerPrice**：后台权限，**按品牌放通**；仅对 `users.dealerBrands` 命中商品品牌的经销商本人可见、且只在购物车与订单确认页出现三档价（列表卡/详情页不显示经销商价），用于本人下单结算服务端重算，不写入任何对外单据。

### 角色与授权
- `visitor` 访客：仅零售价。
- `engineer` 工程商：成本价 + 零售价（经「工程商认证」申请，管理员批准后开通成本价）。
- `dealer` 经销商：成本价 + 零售价 + **按品牌放通的经销商价**（由管理员在「授权管理」页按品牌勾选，不同品牌权限可不同）。
- `admin` 管理员：拥有授权管理权限，可在小程序内「授权管理」页给任意用户按品牌放通经销商价 / 成本价、切换角色。

### 下单默认最低价
- 购物车、订单确认页均高亮「下单价 = 当前账号对该商品可见的最低价」。
- `createOrder` 服务端强制重算：取该账号可见档位（含按品牌经销商价）的最低价，防前端篡改。

### 导出列勾选（报价预览页）
- 经销商：可勾「导出经销商价」（默认**不勾**）/「导出成本价」（默认**勾**）；零售价始终导出。
- 工程商：可勾「导出成本价」（默认**勾**）；零售价始终导出。
- 预览表随勾选实时显隐「成本 / 经销商价」列；点「导出 Excel」即由前端 SheetJS 真实生成 `.xlsx` 文件（成本列浅黄底标黄、经销商价列蓝色、表头加粗），按**购物车排序**与勾选列输出，`wx.openDocument` 打开并支持转发给好友 / 保存到手机。默认勾选成本价、不勾选经销商价。

## 提审前置（以微信官方最新规则为准）
- 类目资质：智能硬件 / 电子设备对应类目材料。
- 隐私接口：已声明调用、`requiredPrivateInfos` 按需补充。
- 测试账号：审核备注提供管理员/工程商/经销商可登录账号，能看到对应价目。
- 无诱导分享、无虚拟支付、核心功能不强制登录。

参考：微信小程序运营规范 / 类目资质 / 隐私接口（见微信开放文档）。
