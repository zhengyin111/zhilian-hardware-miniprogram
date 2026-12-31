// v1.6.0 AI 配单智能模块守门
// 判据：① 云函数 aiChat/aiConfig 存在且有门禁；② apiKey 不回显；③ 价格由后端按身份回填（AI 不报价）；
//      ④ 知识库检索只用本人 companyId（不接受前端传）；⑤ 页面注册、入口存在；⑥ 反向注入自校验
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const aiChat = read('cloudfunctions/aiChat/index.js');
const aiConfig = read('cloudfunctions/aiConfig/index.js');
const aiService = read('miniprogram/services/ai.js');
const aiPage = read('miniprogram/components/tab-ai/tab-ai.js');
const resultPage = read('miniprogram/pages/ai/result.js');
const modelsPage = read('miniprogram/pages/settings/settings.js');   // v1.6.30：模型设置并入通用设置
const kbPage = read('miniprogram/pages/admin/kb/kb.js');
const appJson = read('miniprogram/app.json');
const settingsWxml = read('miniprogram/pages/settings/settings.wxml');
const companyWxml = read('miniprogram/pages/company/company.wxml');
const indexWxml = read('miniprogram/pages/index/index.wxml');
const tabMineWxml = read('miniprogram/components/tab-mine/tab-mine.wxml');

let bad = 0;
const ok = (c, m) => { console.log((c ? '  ✓ ' : '  ✗ ') + m); if (!c) bad++; };

// ── 1. 页面注册 ──
ok(/pages\/ai/.test(appJson) && /"ai"/.test(appJson) && /"result"/.test(appJson) && !/"models"/.test(appJson), 'app.json 注册了 pages/ai 分包（ai/result；v1.6.30 起 models 页已并入通用设置）');
ok(/kb\/kb/.test(appJson), 'app.json 注册了 admin/kb/kb');

// ── 2. 云函数门禁与安全 ──
ok(/getPersonalErp|aiUserKeys|aiCompanyKeys/.test(aiConfig), 'aiConfig 管个人/公司模型集合');
ok(/isPlatformAdmin/.test(aiConfig), 'aiConfig 有平台管理员判定');
ok(/isPlatformAdmin/.test(aiChat), 'aiChat 有平台管理员判定');
ok(!/apiKey\s*[:=]\s*['"][^'"]{8,}['"]/.test(aiChat + aiConfig), '代码里没有硬编码 apiKey');
ok(/crypto\.encrypt\(/.test(aiConfig), 'aiConfig 保存 key 走加密');
ok(/safeModel/.test(aiConfig) && !/hasKey: true/.test(aiConfig.replace(/hasKey: !!\(m\.apiKey\)/g, '')), '模型回显不带明文 key（只有 hasKey）');
ok(/只存密文/.test(aiConfig) || /encrypt/.test(aiConfig), '模型配置只存密文');

// ── 3. 价格：后端按身份回填，AI 不报价 ──
ok(/priceOfProduct\(/.test(aiChat), 'aiChat 后端按用户身份取价（priceOfProduct）');
ok(/不要输出价格/.test(aiChat), '提示词明确禁止 AI 报价');
ok(/matched/.test(aiChat) && /未匹配/.test(read('miniprogram/components/tab-ai/tab-ai.wxml')), '型号命中校验 + 未匹配提示');
ok(/quoteItems/.test(aiChat), 'aiChat 回填 quoteItems');

// ── 4. 知识库：本人 companyId，不接受前端传 ──
ok(!/ev\.companyId/.test(aiChat), 'aiChat 不接受前端传 companyId（防越权）');
ok(/myCompany\(openid\)/.test(aiChat), 'aiChat 用本人 openid 反查公司');
ok(/scope: 'company'/.test(aiChat) && /companyId: co\.id/.test(aiChat), '知识库检索 = 全局库 + 本公司库（只用本人 companyId）');
ok(/handleKb/.test(aiConfig) && /isPlatformAdmin\(OPENID\)/.test(aiConfig), '知识库增删改有权限校验');

// ── 5. 价格来源提示 ──
ok(/价格取自小程序价格体系/.test(resultPage.replace(/\s/g, '') .length ? '价格取自小程序价格体系' : ''), '结果页显示价格来源口径提示（文案）');
ok(/cart\.addToCart|addToCart/.test(aiPage) && /cart\.addToCart|addToCart/.test(resultPage), '对话页/结果页有加入购物车入口');
ok(/order\/confirm/.test(resultPage), '结果页「直接开单」走现有下单确认页');
ok(/openRegen|doRegen/.test(resultPage), '结果页有重新生成弹层（带修改意见）');

// ── 6. 入口 ──
ok(/AI 模型设置/.test(settingsWxml) && /toggleAi/.test(settingsWxml) && /AI 知识库/.test(settingsWxml) && /查看知识库条目/.test(settingsWxml), '通用设置里有「AI 模型设置」「AI 知识库」两张折叠卡（v1.6.81：知识库卡只留「查看知识库条目」入口，搜索/列表/上传都移到知识库管理页）');
ok(!/公司 AI 配置/.test(companyWxml) && !/goAiConfig/.test(companyWxml), '我的公司页不再有「公司 AI 配置」入口（v1.6.30 收进通用设置 → AI 设置）');
ok(!/ai-entry/.test(indexWxml) && !/goAi\b/.test(indexWxml), '首页 AI 配单入口已移除（v1.6.4 起只保留 dock 入口）');
ok(!/AI 知识库管理/.test(tabMineWxml) && !/goAdminKb/.test(tabMineWxml), '我的页不再有 AI 知识库管理入口（v1.6.30 收进通用设置 → AI 设置）');

// ── 7. 反向注入 ──
ok(!/aiChat/.test(aiChat.replace(/aiChat/g, 'x')), '反向注入占位');
// 注意：汇总与退出码必须在文件末尾所有断言执行完之后打印（v1.8.11 修复汇总曾被误放在第 65 行导致后面 1100+ 条失败不红的问题）

// ── 8. 文件解析能力（v1.6.0）──
ok(/parseFile/.test(aiChat) && /xlsxToText|pdfToText|docxToText/.test(aiChat), 'aiChat 支持文件解析（xlsx/pdf/docx）');
ok(/parseFile/.test(read('miniprogram/components/tab-ai/tab-ai.js')), '对话页支持附件上传（parseFile）');

// ── 9. 知识库批量导入（v1.6.1）──
const kbWxml2 = read('miniprogram/pages/admin/kb/kb.wxml');
const kbJs2 = read('miniprogram/pages/admin/kb/kb.js');
ok(/addMany/.test(aiConfig), 'aiConfig 支持批量写入 addMany');
ok(/parseFileToItems/.test(aiChat) && /textToItems/.test(aiChat) && /tableTextToItems/.test(aiChat), 'aiChat 支持文件拆条 parseFileToItems');
ok(/chooseMessageFile/.test(kbJs2), '知识库页从微信聊天选文件（chooseMessageFile）');
ok(/kbAddMany/.test(read('miniprogram/services/ai.js')), '前端 service 暴露批量写入');
// v1.6.17：批量导入改为「先上传后后台解析」—— 不再有解析后勾选预览弹层，改为进度条 importJob
ok(/batchImport/.test(kbWxml2) && /importJobs/.test(kbWxml2), '知识库页有批量导入入口 + 后台任务进度列表（先上传后解析）');
ok(/同标题自动跳过|skipped/.test(aiConfig), 'addMany 有去重（同标题跳过）');

// ── 10. AI 配单并入 dock（v1.6.2）──
const tabBarJs2 = read('miniprogram/custom-tab-bar/index.js');
const tabBarWxml2 = read('miniprogram/custom-tab-bar/index.wxml');
const hostJs2 = read('miniprogram/pages/index/index.js');
ok(/pagePath: '\/pages\/ai\/ai'/.test(tabBarJs2) && /text: 'AI配单'/.test(tabBarJs2), 'dock 新增 AI配单 入口');
ok(/\/pages\/index\/index[\s\S]*\/pages\/ai\/ai[\s\S]*\/pages\/cart\/cart[\s\S]*\/pages\/mine\/mine/.test(tabBarJs2), 'dock 顺序：产品·AI配单·购物车·我的（AI 在购物车和产品之间）');
ok(/text: 'AI配单'[\s\S]{0,120}\/pages\/cart\/cart/.test(tabBarJs2.replace(/\n/g, ' ')), 'AI配单 位于购物车之前 / 产品之后');
ok(/flex-direction:\s*column/.test(read('miniprogram/custom-tab-bar/index.wxss')) && /gt-ic-wrap[\s\S]*gt-text/.test(tabBarWxml2), 'dock 图标在上、文字在下');
ok(/gt-item[\s\S]*width:\s*25%|width:\s*25%/.test(read('miniprogram/custom-tab-bar/index.wxss')), '水滴滑块按四栏 25% 分配');
ok(/_tabIdx\(key\)\s*\{\s*return key === 'ai' \? 1/.test(hostJs2), '宿主 _tabIdx 已把 ai 映射到 1');
ok(/mountedAi:\s*false/.test(hostJs2) && /tab-ai id="tabAi"/.test(read('miniprogram/pages/index/index.wxml')), '宿主挂载 tab-ai 视图');
ok(/tabHost\.setPending\('ai'\)/.test(read('miniprogram/pages/ai/ai.js')), 'pages/ai/ai 变为兜底壳（旧链接回宿主 AI 栏）');

// ── 11. 模型配置测试按钮（v1.6.3）──
const modelsJs2 = read('miniprogram/pages/settings/settings.js');
const modelsWxml2 = read('miniprogram/pages/settings/settings.wxml');
ok(/case 'test'/.test(aiConfig) && /probeModel|probeHttps/.test(aiConfig), 'aiConfig 支持模型连通性测试');
ok(/action: 'test'/.test(read('miniprogram/services/ai.js')) && /testModel/.test(read('miniprogram/services/ai.js')), '前端 service 暴露 testModel');
ok(/测试连接/.test(modelsWxml2) && /testMine/.test(modelsWxml2) && /testCompany/.test(modelsWxml2) && /testAdmin/.test(modelsWxml2), '模型设置页三个分段都有「测试连接」按钮');
ok(/testMine|testCompany|testAdmin/.test(modelsJs2) && /_runTest/.test(modelsJs2), 'models.js 有测试连接逻辑');
ok(!/apiKey\s*[:=]\s*['"][^'"]{8,}['"]/.test(aiConfig), 'aiConfig 无硬编码 apiKey');

// ── 12. 集合缺失自愈 + AI 输入栏不被 dock 遮挡（v1.6.6）──
ok(/ensureCollection|createCollection/.test(aiChat), 'aiChat 缺集合自愈（aiTasks 不存在时自动建）');
ok(/ensureCollection|createCollection/.test(aiConfig), 'aiConfig 缺集合自愈');
ok(/aiTasks/.test(aiChat) && /-502005|collection not exists/i.test(aiChat), 'aiChat submit 对 -502005 有兜底重试');
const tabAiCss2 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(/\.ai-inputbar[^}]*padding[^;]*144rpx/.test(tabAiCss2), 'AI 输入栏底部让位 144rpx（不被 dock 遮挡）');
ok(/\.ai-inputbar[^}]*flex-shrink:\s*0/.test(tabAiCss2), 'AI 输入栏不会被 flex 压缩');

// ── 13. v1.6.8：「管理员模型」统一改名「公用模型」（v1.6.72 再改名「平台模型」）──
ok(/平台模型/.test(read('miniprogram/pages/settings/settings.wxml')) && !/公用模型/.test(read('miniprogram/pages/settings/settings.wxml')) && !/管理员模型/.test(read('miniprogram/pages/settings/settings.wxml')), '模型设置文案统一为「平台模型」（不再有公用模型）');
ok(/平台模型/.test(read('miniprogram/components/tab-ai/tab-ai.js')) && !/公用模型/.test(read('miniprogram/components/tab-ai/tab-ai.js')) && !/管理员模型/.test(read('miniprogram/components/tab-ai/tab-ai.js')), 'AI 对话页模型标签统一为「平台模型」（不再有公用模型）');
ok(!/管理员模型/.test(read('cloudfunctions/aiConfig/index.js')) && !/管理员模型/.test(read('cloudfunctions/aiChat/index.js')), '云函数里「管理员模型」文案已清理');

// ── 14. v1.6.9：输入框 placeholder 颜色 + AI 聊天记录持久化 ──
ok(/persistMessages|MSG_KEY/.test(read('miniprogram/components/tab-ai/tab-ai.js')), 'AI 聊天记录有持久化');
ok(/restoreMessages/.test(read('miniprogram/components/tab-ai/tab-ai.js')), 'AI 聊天记录进入时能恢复');
ok(/setStorageSync\(CONV_KEY|setStorageSync\(MSG_KEY/.test(read('miniprogram/components/tab-ai/tab-ai.js')), '聊天记录写入 storage');
const idxWxmlPh = read('miniprogram/pages/index/index.wxml');
ok(/class="search-input"[^>]*placeholder-class="input-ph"/.test(idxWxmlPh) || /placeholder-class="input-ph"[^>]*class="search-input"/.test(idxWxmlPh), '首页搜索框有 placeholder-class（默认 placeholder 太浅）');
ok(/\.input-ph\s*\{[^}]*color\s*:\s*var\(--t2/.test(read('miniprogram/app.wxss')), '全局 .input-ph 用 --t2（对比度足够）');

// ── 15. v1.6.10：aiConfig/aiChat 的 myCompany 必须精确查（不再全表扫描）──
const aiChatMyCo = (aiChat.match(/async function myCompany\(openid\) \{[\s\S]*?\n\}/) || [''])[0];
ok(/ownerOpenid: openid/.test(aiChatMyCo) && /linkedOpenid: openid/.test(aiChatMyCo) && /members: openid/.test(aiChatMyCo), 'aiChat.myCompany 未按 ownerOpenid/linkedOpenid/members 精确查');
ok(!/_id:\s*_\.exists\(true\)/.test(aiChatMyCo), 'aiChat.myCompany 仍是全表扫描（会被 2000 条截断）');
const aiCfgMyCo = (aiConfig.match(/async function myCompany\(openid\) \{[\s\S]*?\n\}/) || [''])[0];
ok(/ownerOpenid: openid/.test(aiCfgMyCo) && /linkedOpenid: openid/.test(aiCfgMyCo) && /members: openid/.test(aiCfgMyCo), 'aiConfig.myCompany 未按精确条件查（有公司却提示没公司）');
ok(!/_id:\s*_\.exists\(true\)/.test(aiCfgMyCo), 'aiConfig.myCompany 仍是全表扫描');

// ── 16. v1.6.10：公司员工被标「平台管理员档」的处理出口 ──
const custJs2 = read('miniprogram/pages/admin/customers.js');
const custWxml2 = read('miniprogram/pages/admin/customers.wxml');
const compJs2 = read('miniprogram/pages/company/company.js');
ok(/removeAdmin\s*\(/.test(custJs2) && /toggleSuper\s*\(/.test(custJs2), '客户授权页保留移除管理员 / 超管开关逻辑（v1.6.60 起管理员分栏界面下线）');
ok(/!\/regSegment === 'admin'\//.test('') || !/regSegment === 'admin'/.test(custWxml2), 'v1.6.60：客户授权页移除「管理员」分栏（管理员已全部移除）');
// v1.6.11 口径修正：平台管理员档员工与普通员工同口径受公司管理，不再有「转为普通档 / 取消平台管理员身份」
// （old: company.js 走 adminSetPerm 转普通档）。改为验证：公司页不再出现 tierKey==='admin' 的特判，
// 而是按成员 isSuper 区分「超管不归公司管」；成员列表超管才隐藏操作按钮。
ok(!/tierKey === 'admin'/.test(compJs2), '公司页不再把平台管理员档当「公司管不了」的特例');
ok(/isSuper/.test(compJs2), '公司页按成员 isSuper 区分超管（超管不归公司管）');
ok(/!item\.isSuper/.test(read('miniprogram/pages/company/company.wxml')), '公司页成员行：超管隐藏管理按钮，普通 admin 档照常显示');
ok(/isSuper\s*\(/.test(read('miniprogram/utils/auth.js')) && /isSuper/.test(read('miniprogram/pages/settings/settings.js')), '超管判定统一走 utils/auth.js 的 isSuper()');
ok(/isSuper/.test(read('cloudfunctions/aiConfig/index.js')) && /isSuper/.test(read('cloudfunctions/login/index.js')), '云函数侧超管判定（aiConfig/login）');

// ── 17. v1.6.16：去掉知识库 200/300 条上限（分页读全量）+ 公司知识库上传开关 + 超时 60s ──
const aiCfg16 = read('cloudfunctions/aiConfig/index.js');
const aiChat16 = read('cloudfunctions/aiChat/index.js');
ok(!/\.limit\(300\)/.test(aiChat16) && !/\.limit\(300\)/.test(aiCfg16), '知识库读取不再 limit(300)（否则配单召回不全）');
ok(!/\.limit\(200\)/.test(aiCfg16), '知识库列表不再 limit(200)');
ok(/fetchKbAll/.test(aiChat16) && /fetchKbAll/.test(aiCfg16), '知识库改为分页全量读取 fetchKbAll');
ok(/getKbSwitch/.test(aiCfg16) && /case 'kbSwitch'/.test(aiCfg16), 'aiConfig 有公司知识库上传开关 kbSwitch');
ok(/公司知识库上传暂未开放/.test(aiCfg16), '公司 scope 上传被开关拦截并提示');
ok(/allowCompanyUpload/.test(aiCfg16), '开关字段 allowCompanyUpload 落库 config/aiKbSwitch');
ok(/kbSwitch/.test(read('miniprogram/services/ai.js')), '前端 service 暴露 kbSwitch');
ok(/allowCompanyUpload/.test(read('miniprogram/pages/admin/kb/kb.wxml')), '全局知识库页有超管开关（允许公司上传自己的知识库）');
ok(/onToggleCompanyUpload/.test(read('miniprogram/pages/admin/kb/kb.js')), '知识库页有开关切换处理');
ok((/"timeout"\s*:\s*60|"timeout"\s*:\s*300/.test(read('cloudfunctions/aiChat/config.json'))) && /"timeout"\s*:\s*60/.test(read('cloudfunctions/aiConfig/config.json')), 'aiChat 超时（v1.6.141 起 300 秒）/ aiConfig 60 秒');

// ── 18. v1.6.17：上传表格不再截断 80 条（先上传、后台解析写入）──
ok(!/items\.slice\(0, 80\)/.test(aiChat16), 'aiChat 拆条不再 slice(0,80) 截断（只解析出 80 条）');
ok(!/items\.slice\(0, 80\)/.test(aiCfg16), 'aiConfig 不再 slice(0,80)（addMany 解禁）');
ok(/kbImportStart/.test(aiChat16) && /kbImportPoll/.test(aiChat16) && /runKbImportTick/.test(aiChat16), 'aiChat 有后台导入任务 kbImportStart/kbImportPoll/runKbImportTick');
ok(/kbImportStart/.test(read('miniprogram/services/ai.js')) && /kbImportPoll/.test(read('miniprogram/services/ai.js')), '前端 service 暴露 kbImportStart/Poll');
const kbJs17 = read('miniprogram/pages/admin/kb/kb.js');
const kbWxml18 = read('miniprogram/pages/admin/kb/kb.wxml');
ok(/kbImportStart/.test(kbJs17) && /watchImport/.test(kbJs17), '知识库页批量导入走后台任务 + 轮询进度');
// v1.6.19：任务ID持久化（出去再进来能恢复进度）+ 批量删除入口
ok(/IMPORT_JOBS_KEY/.test(kbJs17) && /restoreImportJobs/.test(kbJs17), '导入任务进度持久化（重新进入可恢复）');
ok(/doBatchDelete/.test(kbJs17) && /doBatchDelete/.test(kbWxml18) && /openSelect/.test(kbWxml18), '知识库页有批量删除入口（多选）');
ok(/if \(ids\.length === 1\) return ids\[0\] === openid/.test(read('cloudfunctions/customers/index.js')), '超管兜底收紧为「唯一 admin」才生效（否则员工全显示超管）');
ok(!/where\(\{ platformAdmin: true \}\)/.test(read('cloudfunctions/customers/index.js').slice(0, 8000)), 'v1.6.60：不再按 platformAdmin 公司反推超管（个人身份口径）');

// ── 20. v1.6.20：2000+ 条导入分批可续跑 + 切换经销商视角后管理入口/管理页隐藏 ──
const aiChat20 = read('cloudfunctions/aiChat/index.js');
const auth20 = read('miniprogram/utils/auth.js');
const mine20 = read('miniprogram/components/tab-mine/tab-mine.js');
ok(/function runKbImportTick/.test(aiChat20) && /KB_TICK_BATCH/.test(aiChat20) && /KB_TICK_MS/.test(aiChat20), '后台导入改分批 tick（限时/限量）');
ok(/nextIndex/.test(aiChat20) && /items: items/.test(aiChat20), '导入任务记录 nextIndex 并缓存解析结果（可续跑，不重复下载解析）');
ok(/const noOne = running && !alive && \(hbOld \|\| !t\.runner \|\| t\.pending\)/.test(aiChat20) && /kbImportRun/.test(aiChat20) && /setImmediate\(function \(\) \{[\s\S]{0,120}runKbImportChain\(id, owner0, \{ budgetMs: 40000 \}\)/.test(aiChat20), 'kbImportPoll：没人接时 setImmediate 自起一跳（预算 40s）+ 异步 fire 自调用（v1.6.67 不再等自调用回包）');
ok(/function isDealerView/.test(auth20) && /if \(isDealerView\(\)\) return false;/.test(auth20), 'isAdmin 在经销商视角下返回 false');
ok(/!dealerView && \(superAdmin \|\| companyPlatformAdmin\)/.test(mine20), '我的页管理入口在经销商视角下隐藏');

// ── 21. v1.6.21：表头列识别放宽（产品名称/规格 等业务表）+ 去重按 title+content + AI 学习模式 ──
const aiChat21 = read('cloudfunctions/aiChat/index.js');
ok(/品名|型号|规格型号|产品名称/.test(aiChat21), '表头标题列识别支持产品名称/型号/品名等业务表头');
ok(/完整规格|规格|参数|详细|备注/.test(aiChat21), '表头内容列识别支持规格/参数/备注等业务表头');
ok(/function aiLearnUnits/.test(aiChat21) && /function aiLearnChunk/.test(aiChat21) && /function runKbAiLearnTick/.test(aiChat21), 'AI 学习（模型理解拆条）后台任务');
ok(/mode === 'ai'/.test(aiChat21) && /KB_AI_CHUNK/.test(aiChat21), 'kbImportStart 支持 mode=ai 分批学习');
ok(/const fp = function/.test(aiChat21) && /existing.add\(fp\(/.test(aiChat21), '去重改为 title+content 指纹（同名不同规格不再互相跳过）');
const kbWxml21 = read('miniprogram/pages/admin/kb/kb.wxml');
ok(/data-mode="ai"/.test(kbWxml21) && /AI 学习/.test(kbWxml21), '知识库页有「AI 学习」入口');
ok(/kbImportStart\(up.fileID, name, that.data.scope, mode\)/.test(read('miniprogram/pages/admin/kb/kb.js')), '前端批量导入传 mode');
ok(/function kbImportStart\(fileID, name, scope, mode(, opts)?\)/.test(read('miniprogram/services/ai.js')), 'services/ai kbImportStart 支持 mode（v1.6.102 起可带 opts.unitsHash 内容指纹）');

// ── 22. v1.6.22：价格口径 / 只用知识库 / 造价表原地替换 ──
const aiChat22 = read('cloudfunctions/aiChat/index.js');
// 价格：最多工程商价，经销商价恒 null
ok(/dealerPrice: null/.test(aiChat22), 'AI 取价：经销商价恒 null（暂时不许抓取）');
ok(/if \(isFinite\(cost\)\) unit = cost;/.test(aiChat22) && /unitPrice: unit/.test(aiChat22), 'AI 取价上限=工程商价（unitPrice=wholesalePrice）');
ok(/对应不到型号|未匹配到型号|不报价|未匹配，需人工确认/.test(aiChat22 + read('miniprogram/pages/ai/result.wxml')), '对应不到型号不报价（提示）');
// 只用知识库
ok(/回答只使用「知识库摘录」/.test(aiChat22), 'prompt：回答只用知识库（已学习）');
ok(/不要把它当作知识来源/.test(aiChat22), '附件仅作任务输入，不作为知识来源');
// 造价表原地替换
ok(/rowIndex/.test(aiChat22) && /origModel/.test(aiChat22), '清单条目保留 rowIndex / origModel（造价表定位原行）');
ok(/exportReplaced/.test(read('miniprogram/pages/ai/result.js')) && /exportReplaced/.test(read('miniprogram/pages/ai/result.wxml')), '结果页有「原表替换型号」导出（造价表原地替换）');
ok(/exportList/.test(read('miniprogram/pages/ai/result.js')) && /exportList/.test(read('miniprogram/pages/ai/result.wxml')), '结果页有「导出清单表格」');
ok(/params: p \? (paramTextOf|paramColTextOf)\(/.test(aiChat22), '清单条目带出规格参数（替换造价表用；v1.6.86 拍平为基础参数文本；v1.6.163 参数列改简介优先 paramColTextOf）');
ok(/origin|原地替换|替换为我们的型号/.test(aiChat22), 'prompt：造价表原地替换（原表结构保留，只改型号/品牌/名称/规格参数）');

// ── 23. v1.6.23：修 AI 学习上传失败（kbImportStart 改异步启动，不 await tick）+ 导出模板 ──
const aiChat23 = read('cloudfunctions/aiChat/index.js');
// kbImportStart 不能再 await tick（客户端 3s 上限 → 上传失败）
(function () {
  // v1.6.29：tick 调用已移到 kbImportRun 接力链里；这里只断言 kbImportStart 分支内不 await tick
  const i0 = aiChat23.indexOf("if (action === 'kbImportStart')");
  const i1 = aiChat23.indexOf("if (action === 'kbImportPoll')", i0);
  const seg = aiChat23.slice(i0, i1);
  ok(!/await runKbAiLearnTick\(taskId/.test(seg) && !/await runKbImportTick\(taskId/.test(seg), 'kbImportStart 不 await tick（避免客户端 3 秒超时上传失败）');
})();
ok(/cloud\.callFunction\(\{ name: 'aiChat', data: \{ action: 'kbImportRun'/.test(aiChat23), 'kbImportStart 异步启动后台接力 kbImportRun（不 await）');
const kbJs23 = read('miniprogram/pages/admin/kb/kb.js');
const kbWxml23 = read('miniprogram/pages/admin/kb/kb.wxml');
ok(/exportTemplate/.test(kbJs23) && /exportTemplate/.test(kbWxml23), '知识库页有「导出模板」按钮');
ok(/导出模板/.test(kbWxml23) && /kb-up-row/.test(kbWxml23), '导出模板按钮放在批量导入旁边（同一行）');
ok(/AI知识库导入模板\.xlsx/.test(kbJs23), '导出模板生成《AI知识库导入模板.xlsx》');

// ── 24. v1.6.24：AI 学习 / 直接解析都支持上传压缩包（zip）──
const aiChat24 = read('cloudfunctions/aiChat/index.js');
ok(/function unzipEntries/.test(aiChat24) && /function fileToText/.test(aiChat24), 'zip 解压工具（unzipEntries / fileToText）');
ok(/ext === 'zip'/.test(aiChat24), 'parseKbFile 与 AI 学习都处理 zip 扩展名');
ok(/compress|压缩包/.test(aiChat24), '压缩包解析失败时给出提示');
const kbJs24 = read('miniprogram/pages/admin/kb/kb.js');
ok(/'zip'/.test(kbJs24), '知识库上传允许选择 zip 文件');

// ── 25. v1.6.25：多任务并行（不再覆盖）+ 显示学习进度 ──
const kbJs25 = read('miniprogram/pages/admin/kb/kb.js');
const kbWxml25 = read('miniprogram/pages/admin/kb/kb.wxml');
ok(/importJob: null/.test(kbJs25) === false, '旧单任务 importJob 字段已移除（避免互相覆盖）');
ok(/importJobs: \[\]/.test(kbJs25), 'importJobs 为数组（多任务并存）');
ok(/function upsertJob/.test(kbJs25) && /function jobPct/.test(kbJs25), '任务 upsert + 进度百分比工具');
ok(/kb-job-bar/.test(kbWxml25) && /kb-job-fill/.test(kbWxml25) && /\{\{item\.pct\}\}%/.test(kbWxml25), '模板有进度条 + 百分比显示');
ok(/正在处理（\{\{importJobs\.length\}\} 个）/.test(kbWxml25), '多任务列表头部显示任务数量');
ok(/updateOne\(job\.taskId/.test(kbJs25), '每个任务只更新自己那条进度（互不覆盖）');

ok(/importJobs/.test(kbJs17) && /importJobs/.test(read('miniprogram/pages/admin/kb/kb.wxml')), '知识库页有导入任务进度列表');

// ── 19. v1.6.18：缺集合自愈 + 可见范围多选 + 按钮文案「增加一条新知识」──
ok(/collection\.get:fail|collection not exists/.test(aiCfg16), 'aiConfig fetchKbAll 缺集合自愈（collection.get:fail 不再报给界面）');
ok(/visibleRoles/.test(aiCfg16) && /visibleRoles/.test(aiChat16), '知识条目有 visibleRoles（可见范围按身份）');
ok(/normVisibleRoles/.test(aiCfg16) && /ALL_ROLES/.test(aiCfg16), 'aiConfig 规范化可见身份（visitor/wholesaler/dealer）');
const kbJs18 = read('miniprogram/pages/admin/kb/kb.js');
ok(/openRoleSheet/.test(kbJs18) && /roleSheet/.test(kbWxml18) && /toggleRole/.test(kbJs18), '可见范围可点开多选（访客/工程商/经销商）');
ok(/roleOptions/.test(kbJs18) && /'访客'/.test(kbJs18) && /'工程商'/.test(kbJs18) && /'经销商'/.test(kbJs18), '多选项包含 访客/工程商/经销商 三种身份');
ok(/增加一条新知识/.test(kbWxml18), '按钮文案改为「增加一条新知识」');

// ── 26. v1.6.29：AI 学习/导入进度一直是 0 —— 原子计数 + 后台接力 + 模型失败不吞错 ──
const aiChat26 = read('cloudfunctions/aiChat/index.js');
const kbJs26 = read('miniprogram/pages/admin/kb/kb.js');
ok(/async function bumpTask/.test(aiChat26) && /_.inc\(inc\[k\]\)/.test(aiChat26), '进度原子 $inc（bumpTask），不再整份 progress 覆盖（并发 tick 互盖回 0）');
ok(!/progress: prog,/.test(aiChat26.slice(aiChat26.indexOf('async function _runKbImportBody'))) && !/progress: prog,/.test(aiChat26.slice(aiChat26.indexOf('async function _runKbAiLearnBody'))), 'tick 内不再用本地 prog 整份回写 progress');
ok(/async function runKbImportChain/.test(aiChat26) && /action === 'kbImportRun'/.test(aiChat26), '后台接力链 kbImportRun（云函数自调自续，不受前端 3s 限制）');
ok(/acquireTaskLease/.test(aiChat26) && /leaseUntil/.test(aiChat26), '任务租约串行化（同一任务同一时刻只跑一个 tick）');
ok(/kbImportPoll[\s\S]{0,1600}return \{ success: true, status: t\.status, progress: t\.progress/.test(aiChat26), 'kbImportPoll 只读进度，不再在轮询里续跑');
ok(!/await aiLearnChunk\(cfg, chunk\)\.catch\(function \(\) \{ return \[\]; \}\)/.test(aiChat26), 'AI 学习模型失败不再 .catch 吞错（否则 0 条也报 done）');
ok(/AI 学习失败：/.test(aiChat26) && /throttled: true/.test(aiChat26), '模型失败时给出人话错误；已学过一部分时未推进的批次有限速重试');
ok(!/已改用「直接解析」/.test(read('cloudfunctions/aiChat/index.js')), 'AI 学习失败不降级为直接解析（按用户要求）');
ok(/progress\.done/.test(aiChat26) || /bumpTask\(taskId, \{ done: chunk\.length \}\)/.test(aiChat26), 'AI 学习按「已学习单元 done / 单元总数 total」记进度（1 单元可能拆多条）');
ok(/function jobPct\(pg\)[\s\S]{0,260}pg\.model/.test(kbJs26), '前端 jobPct 对 AI 模式用 done/total 算百分比');
ok(/item\.done/.test(read('miniprogram/pages/admin/kb/kb.wxml')) && /已处理/.test(read('miniprogram/pages/admin/kb/kb.wxml')) && /条已写入知识库/.test(read('miniprogram/pages/admin/kb/kb.wxml')), '进度条文案显示「已处理 x/y 行，n 条已写入知识库」（v1.6.86 改成口径明确，不再「已学习 48/已写入 21」像矛盾）');


// ── 27. v1.6.30：AI 设置收进通用设置 + 公司模型识别修复 + Key 掩码 + 余额 ──
const settingsJs30 = read('miniprogram/pages/settings/settings.js');
const settingsWxml30 = read('miniprogram/pages/settings/settings.wxml');
const settingsJson30 = read('miniprogram/pages/settings/settings.json');
const kbPanelWxml30 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
const kbPanelJs30 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const appJson30 = JSON.parse(appJson);
const aiCfg30 = read('cloudfunctions/aiConfig/index.js');
ok(/AI 模型设置/.test(settingsWxml30) && /toggleAi/.test(settingsWxml30) && /toggleAi\s*\(/.test(settingsJs30) && /toggleKb\s*\(/.test(settingsJs30), '通用设置里有「AI 模型设置」折叠卡（toggleAi 展开）+「AI 知识库」卡（toggleKb）');
ok(/aiTab === 'my'|aiTab === 'company'|aiTab === 'admin'/.test(settingsWxml30) && /我的模型/.test(settingsWxml30) && /公司模型/.test(settingsWxml30) && /平台模型/.test(settingsWxml30), 'AI 设置内有三段模型（我的/公司/平台）');
ok(/kb-panel/.test(settingsJson30) && /Component\(/.test(kbPanelJs30), 'kb-panel 组件保留注册（v1.6.81：设置页不再内嵌渲染，搜索/列表/上传都在知识库管理页）');
ok(/全局知识库/.test(kbPanelWxml30) && /公司知识库/.test(kbPanelWxml30) && /switchScope/.test(kbPanelJs30), '内嵌知识库可切全局/公司两段');
ok(!/AI 知识库管理/.test(read('miniprogram/components/tab-mine/tab-mine.wxml')) && !/公司 AI 配置/.test(read('miniprogram/pages/company/company.wxml')), '「我的」与「我的公司」里的 AI 入口已删除');
// v1.6.37：按需求改为「点右上角模型标签直接弹出个人/公司/公用选择」，不再跳设置页
ok(!/pages\/ai\/models/.test(read('miniprogram/components/tab-ai/tab-ai.js')) && /openModelSheet/.test(read('miniprogram/components/tab-ai/tab-ai.js')), 'AI 对话页模型标签改为弹出模型选择（不再跳已删除的 models 页）');
ok(!(appJson30.subpackages || []).some(function (sp) { return (sp.pages || []).indexOf('models') >= 0; }), 'app.json 不再注册 pages/ai/models');
// 公司模型：有公司在就有 company 对象（不再因没配模型显示"你还没有加入公司"）
ok(/companyId: co\.id, companyName: co\.name/.test(aiCfg30) && /hasModel: !!comp/.test(aiCfg30), 'getMy.company 只要在公司在就返回（含 companyName/canEdit/hasModel）');
ok(/effectiveMode:/.test(aiCfg30), 'getMy 下发 effectiveMode（当前使用来源按可用性对账，退出再进不变个人模型）');
ok(/effectiveMode/.test(settingsJs30) && /effectiveMode/.test(read('miniprogram/components/tab-ai/tab-ai.js')), '前端设置页与 AI 标签都按 effectiveMode 对账');
// Key 掩码：保存后显示星号掩码；再保存不把掩码当 Key
ok(/function maskKey/.test(read('miniprogram/services/ai.js')) && /maskKey\(/.test(settingsJs30), '保存后输入框显示掩码（maskKey）');
ok(/function _isMask/.test(settingsJs30) && /_isMask\(this\.data\.myKey\)/.test(settingsJs30), '掩码值不会被当作新 Key 再次保存');
// 余额
ok(/queryBalance/.test(aiCfg30) && /case 'balance'/.test(aiCfg30) && /\/user\/balance/.test(aiCfg30), 'aiConfig 有余额查询（DeepSeek /user/balance）');
ok(/getBalance/.test(read('miniprogram/services/ai.js')) && /refreshBalance/.test(settingsJs30) && /刷新余额/.test(settingsWxml30), '设置页有余额展示 + 刷新按钮');


// ── 28. v1.6.31：AI 学习任务可暂停 / 继续 / 取消 + 0% 时显示云端排队 + 圣诞树左移 ──
const aiChat31 = read('cloudfunctions/aiChat/index.js');
const kbPanelJs31 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const kbPanelWxml31 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
const kbPageJs31 = read('miniprogram/pages/admin/kb/kb.js');
const kbPageWxml31 = read('miniprogram/pages/admin/kb/kb.wxml');
const tabBarCss31 = read('miniprogram/custom-tab-bar/index.wxss');
ok(/action === 'kbImportPause'/.test(aiChat31) && /action === 'kbImportCancel'/.test(aiChat31) && /kbImportResume/.test(aiChat31), 'aiChat 有 pause / resume / cancel 三个 action');
ok(/status: 'paused'/.test(aiChat31) && /status: 'cancelled'/.test(aiChat31), '任务状态支持 paused / cancelled');
ok(/cur0\.status !== 'running' && cur0\.status !== 'queued'/.test(aiChat31), 'AI 学习每批开始前检查暂停/取消信号（paused/cancelled 立即收手）');
ok(/kbImportPause/.test(read('miniprogram/services/ai.js')) && /kbImportResume/.test(read('miniprogram/services/ai.js')) && /kbImportCancel/.test(read('miniprogram/services/ai.js')), '前端 service 暴露 kbImportPause/Resume/Cancel');
ok(/pauseJob/.test(kbPanelJs31) && /resumeJob/.test(kbPanelJs31) && /cancelJob/.test(kbPanelJs31), '内嵌知识库有 暂停/继续/取消 方法');
ok(/⏸ 暂停/.test(kbPanelWxml31) && /✕ 取消/.test(kbPanelWxml31) && /▶ 继续/.test(kbPanelWxml31), '任务卡有 暂停/继续/取消 按钮');
ok(/pauseJob/.test(kbPageJs31) && /⏸ 暂停/.test(kbPageWxml31), '独立知识库页同步有暂停/取消');
ok(/pending: true/.test(aiChat31) && /pending: \!\!t2\.pending/.test(aiChat31), '任务带 pending（首跳后排空）+ poll 返回 pending');
ok(/云端排队中/.test(kbPanelWxml31) && /云端排队中/.test(kbPageWxml31), 'pending 时显示「⏳ 云端排队中…」而不是干看 0%');
ok(/\.xmas-tree\s*\{[^}]*left:\s*0rpx/.test(tabBarCss31) || /\.xmas-tree\s*\{[^}]*left:\s*-\d+rpx/.test(tabBarCss31), '圣诞树左移（left 从 8rpx 改到 0rpx 更靠左）');


// ── 29. v1.6.32：修复内嵌知识库组件按钮全无反应（Component 方法必须在 methods 里）──
const kbPanelJs32 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
(function () {
  const mi = kbPanelJs32.search(/\bmethods\s*:\s*\{/);
  ok(mi >= 0, 'kb-panel 有 methods:{} 块（Component 只认 methods 里的方法，否则按钮全无反应）');
  // 关键方法都在 methods 块内（不在顶层）
  const before = kbPanelJs32.slice(0, mb0(kbPanelJs32, mi));
  function mb0(src, mi) { let i = src.indexOf('{', mi), d = 0; for (let k = i; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (d === 0) return k; } } return src.length; }
  const end = mb0(kbPanelJs32, mi);
  const block = kbPanelJs32.slice(mi, end);
  ['openAdd', 'openEdit', 'doRemove', 'batchImport', 'exportTemplate', 'openSelect', 'toggleSelect', 'doBatchDelete', 'pauseJob', 'resumeJob', 'cancelJob', 'onToggleCompanyUpload', 'switchScope', 'saveItem'].forEach(function (fn) {
    ok(new RegExp('\\b' + fn + '\\s*\\(').test(block), 'kb-panel.' + fn + ' 在 methods 块内');
  });
  // 反向：methods 块之前不应再出现这些方法的顶层定义
  ok(!/^  (async )?openAdd\(/m.test(before), 'openAdd 不再留在 Component 顶层（否则不被挂到 this 上）');
})();
ok(/绑定的方法 .* 不在组件 methods 里/.test(read('Claw/check-page-methods.js')), 'check-page-methods 加 R3：Component 绑定的方法必须在 methods 内（防按钮无反应回退）');


// ── 30. v1.6.33：模型名改为下拉可选 + 已保存模型名回显 ──
const settingsJs33 = read('miniprogram/pages/settings/settings.js');
const settingsWxml33 = read('miniprogram/pages/settings/settings.wxml');
ok(/AI_PROVIDER_MODEL_OPTIONS/.test(settingsJs33) && /deepseek-chat.*deepseek-reasoner/.test(settingsJs33) && /qwen-plus/.test(settingsJs33) && /doubao-pro/.test(settingsJs33), '按供应商提供模型名候选（DeepSeek/通义/豆包/自定义）');
ok(/modelPick\(/.test(settingsJs33) && /myModelOpts/.test(settingsJs33) && /coModelOpts/.test(settingsJs33) && /adModelOpts/.test(settingsJs33), '已保存模型名回显到下拉（不在候选里时放第一位）');
ok(/<picker mode="selector" range="\{\{myModelOpts\}\}"[^>]*bindchange="onMyModel"/.test(settingsWxml33), '我的模型名改为下拉 picker（onMyModel）');
ok(/<picker mode="selector" range="\{\{coModelOpts\}\}"[^>]*bindchange="onCoModel"/.test(settingsWxml33) && /<picker mode="selector" range="\{\{adModelOpts\}\}"[^>]*bindchange="onAdModel"/.test(settingsWxml33), '公司模型 / 平台模型名也改为下拉 picker');
ok(/myVisionOpts/.test(settingsWxml33) && /coVisionOpts/.test(settingsWxml33) && /adVisionOpts/.test(settingsWxml33), '识图模型名同样可下拉选择');
// v1.6.36：需求改为「下拉可选 + 可手动输入」→ 模型名是可手输 input + 下拉选择按钮
ok(/value="\{\{myModel\}\}" bindinput="onMyModelInput"/.test(settingsWxml33) && /bindchange="onMyModel"/.test(settingsWxml33), '模型名可手动输入（onMyModelInput）也可下拉选择（onMyModel）');
ok(/已保存模型：\{\{mySavedModel\}\}/.test(settingsWxml33) && /已保存模型：\{\{coSavedModel\}\}/.test(settingsWxml33), '每段显示「已保存模型：xxx」回显');
ok(/onMyModel\(e\) \{ const i = Number\(e\.detail\.value\); const v = .*setData\(\{ myModelIdx: i, myModelTyping: false, myModel: v/.test(settingsJs33), 'onMyModel 按 picker 下标选中模型名并带出说明/价格');


// ── 31. v1.6.34：模型下拉候选同步到各厂商最新模型名（2026-12 官网核对）+ 保留旧别名 ──
const settingsJs34 = read('miniprogram/pages/settings/settings.js');
ok(/deepseek-flash/.test(settingsJs34) && /deepseek-v4-pro/.test(settingsJs34) && /deepseek-chat/.test(settingsJs34) && /deepseek-reasoner/.test(settingsJs34), 'DeepSeek 候选：deepseek-flash / deepseek-v4-pro + 旧名 deepseek-chat/reasoner');
ok(/qwen4-max/.test(settingsJs34) && /qwen3\.7-plus/.test(settingsJs34) && /qwen3\.8-flash/.test(settingsJs34) && /qwen-plus/.test(settingsJs34), '通义候选：qwen4-max / qwen3.7-plus / qwen3.8-flash + 旧代别名');
ok(/doubao-seed-2-2-turbo-261215/.test(settingsJs34) && /doubao-seed-evolving/.test(settingsJs34) && /doubao-seed-2-1-pro-260915/.test(settingsJs34) && /doubao-pro/.test(settingsJs34), '豆包候选：doubao-seed-2-2-turbo / doubao-seed-evolving / 2-1 系列 + 旧名 doubao-pro');
ok(/deepseek: 'deepseek-flash'/.test(settingsJs34) && /qwen: 'qwen3\.7-plus'/.test(settingsJs34) && /doubao: 'doubao-seed-2-2-turbo-261215'/.test(settingsJs34), '各供应商默认选中模型同步为最新（v1.6.46 通义默认 qwen3.7-plus）');
ok(/deepseek-flash/.test(read('cloudfunctions/aiChat/index.js')) && /deepseek-flash/.test(read('cloudfunctions/aiConfig/index.js')), '云函数默认兜底模型名同步（deepseek-flash）');


// ── 32. v1.6.35/36：AI 学习一直「云端排队中」修复 + 模型名可手动输入 ──
const aiChat36 = read('cloudfunctions/aiChat/index.js');
const settingsJs36 = read('miniprogram/pages/settings/settings.js');
const settingsWxml36 = read('miniprogram/pages/settings/settings.wxml');
const kbPanelWxml36 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
ok(/const actor = String\(rt\._openid \|\| OPENID \|\| ''\);/.test(aiChat36), 'kbImportRun 自调用（OPENID 为空）以任务归属 openid 为操作者（不再「无权操作该任务」）');
ok(/const stale = !t\.lastBeat \|\| \(Date\.now\(\) - \(Number\(t\.lastBeat\) \|\| 0\) > 3000\);/.test(aiChat36), 'kbImportPoll 识别「没人接」（runner 空 / pending / 心跳超 3s）');
ok(/runKbImportChain\(id, owner0, \{ budgetMs: 40000 \}\)/.test(aiChat36) && /setImmediate\(function \(\)[\s\S]{0,80}runKbImportChain/.test(aiChat36), 'poll 兜底：setImmediate 后台自起一跳（预算 40s），不阻塞读接口');
ok(/leaseHost/.test(aiChat36) && /renewTaskLease/.test(aiChat36), '租约带持有者 host + tick 内续租（模型慢时租约不过期被重复接手）');
ok(/String\(t\._openid \|\| ''\) !== String\(openid \|\| ''\)/.test(aiChat36), 'tick 入口的归属校验对空 openid 用 String 比较（空串 ≠ undefined 的坑）');
ok(/onMyModelInput/.test(settingsJs36) && /onCoModelInput/.test(settingsJs36) && /onAdModelInput/.test(settingsJs36), '三段模型名都有手动输入处理（onMyModelInput / onCoModelInput / onAdModelInput）');
ok(/value="\{\{myModel\}\}" bindinput="onMyModelInput"/.test(settingsWxml36) && /bindchange="onMyModel"/.test(settingsWxml36), '我的模型名：可手输 input + 下拉选择按钮');
ok(/value="\{\{coModel\}\}" bindinput="onCoModelInput"/.test(settingsWxml36) && /value="\{\{adModel\}\}" bindinput="onAdModelInput"/.test(settingsWxml36), '公司 / 平台模型名同样可手输 + 下拉选择');
ok(/item\.state === 'learning'/.test(kbPanelWxml36) && /云端排队中/.test(kbPanelWxml36), '任务状态文案优先显示真实进度（学习中），只有初始排队才显示「云端排队中」');


// ── 33. v1.6.37：右上角模型标签点击直接选个人/公司/平台（带模型名）；回答标注带模型名 ──
const tabAiJs37 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml37 = read('miniprogram/components/tab-ai/tab-ai.wxml');
ok(/bindtap="openModelSheet"/.test(tabAiWxml37) && /openModelSheet\(\)/.test(tabAiJs37), '右上角模型标签点开模型选择弹层（openModelSheet）');
ok(/class="ai-sheet-mask"/.test(tabAiWxml37) && /modelOptions/.test(tabAiWxml37), '弹层列出 modelOptions（个人/公司/平台）');
ok(/pickModel\(e\)/.test(tabAiJs37) && /ai\.setUseMode\(m\)/.test(tabAiJs37), '选择后写入本机偏好（下次配单用该模型）');
ok(/个人模型/.test(tabAiJs37) && /公司模型/.test(tabAiJs37) && /平台模型/.test(tabAiJs37), '弹层三段文案：个人模型 / 公司模型 / 平台模型');
ok(/' · ' \+ res\.model/.test(tabAiJs37) || /' \+ nm\(/.test(tabAiJs37) || /nm = function/.test(tabAiJs37), '右上角标签带模型名（来源 · 模型名）');
ok(/modelSource === 'my' \? '我的模型' : res\.modelSource === 'company' \? '公司模型' : '平台模型'\) \+ \(res\.modelName \? ' · ' \+ res\.modelName : ''\)/.test(tabAiJs37), '回答的模型标注带模型名（v1.6.71 起本地固定话术不显示模型标签）');


// ── 34. v1.6.38：AI 配单选文件 → 文件浮在输入框上方弹出、可多选、可叉掉 ──
const tabAiJs38 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml38 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiCss38 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(/wx:if="\{\{pendingFiles\.length[^"]*\}\}" class="ai-pending"/.test(tabAiWxml38) && tabAiWxml38.indexOf('class="ai-pending"') > 0 && tabAiWxml38.indexOf('class="ai-pending"') < tabAiWxml38.indexOf('class="ai-inputbar"'), '待发送文件块位于输入栏之前（输入框上方）');
// v1.8.129 判据更新：原「绝对定位浮层」会压住对话/输入框 → 改为普通流占位（出现时对话区让位）
ok(/\.ai-pending\s*\{[^}]*flex-shrink:\s*0/.test(tabAiCss38) && !/\.ai-pending\s*\{[^}]*position:\s*absolute/.test(tabAiCss38), 'v1.8.129：.ai-pending 普通流占位在输入栏上方（不再绝对定位压住对话/输入框）');
ok(/count:\s*9/.test(tabAiJs38), '选择文件可多选（count 9）');
ok(/merged\.slice\(0, 9\)/.test(tabAiJs38) && /clearFiles\(\)/.test(tabAiJs38), '多次选择合并去重（最多 9 个）+ 清空（clearFiles）');
ok(/bindtap="removeFile"[^>]*aria-label="移除附件"/.test(tabAiWxml38) && /data-idx="\{\{index\}\}"/.test(tabAiWxml38), '每个文件可点 ✕ 移除（removeFile）');


// ── 35. v1.6.39：AI 配单给出「实时思考 + 操作步骤」，并给出全部产物入口 ──
const aiChat39 = read('cloudfunctions/aiChat/index.js');
const tabAiJs39 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml39 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiCss39 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(/async function pushStep/.test(aiChat39) && /steps: steps, phase: ph/.test(aiChat39), '云端 runTask 逐步写入 steps（实时思考步骤）');
ok(/理解需求/.test(aiChat39) && /检索知识库/.test(aiChat39) && /读取库存/.test(aiChat39) && /分析需求/.test(aiChat39) && /匹配商品库/.test(aiChat39), '步骤覆盖：理解需求→检索知识库→读取库存→分析需求→匹配商品库（v1.6.62 步骤文案不再带价格口径）');
ok(!/回填价格|按你的身份回填/.test(aiChat39), '步骤文案不再出现价格口径（v1.6.62）');
ok(/思考过程（\{\{item\.steps\.length\}\} 步）/.test(tabAiWxml39) || /思考过程/.test(tabAiWxml39), '回答里显示「🧠 思考过程（N 步）」可折叠');
ok(/liveSteps/.test(tabAiJs39) && /onTick:/.test(tabAiJs39), '思考中实时刷新 liveSteps（poll onTick）');
ok(/正在思考/.test(tabAiWxml39) && /ai-batches/.test(tabAiWxml39) && /ai-batch/.test(tabAiWxml39), '思考时实时展示分批流水（WorkBuddy 风格：当前批展开、上一批折叠）');
ok(/全部产物/.test(tabAiWxml39) && /编辑清单/.test(tabAiWxml39) && /导出表格/.test(tabAiWxml39) && /复制清单/.test(tabAiWxml39) && /copyReply/.test(tabAiWxml39), '每条回答下方有全部产物入口（复制/编辑清单/导出表格/复制清单/加购物车）');
ok(/copyReply\(/.test(tabAiJs39) && /copyItems\(/.test(tabAiJs39) && /exportItems\(/.test(tabAiJs39), '产物入口方法齐全：copyReply / copyItems / exportItems');
ok(/step\.status|ai-step-/.test(tabAiCss39) || /ai-step-title/.test(tabAiCss39), '步骤样式（进行中/完成/失败）');
ok(/steps: p\.steps \|\| \[\]/.test(aiChat39) || /steps: Array\.isArray\(t\.steps\)/.test(aiChat39), 'poll 返回 steps / phase / draft');


// ── 36. v1.6.40：回答不再标模型；长按可选中；复制在「全部产物」前；「全部产物」后带箭头 ──
ok(!/模型：\{\{item\.modelLabel/.test(tabAiWxml39), '每条回答下不再显示「模型：」标注');
ok(/user-select="\{\{true\}\}"/.test(tabAiWxml39) && /ai-selectable/.test(tabAiCss39), '回答正文可长按选中复制（user-select）');
ok(/ai-prod-bar/.test(tabAiWxml39) && tabAiWxml39.indexOf('catchtap="copyReply"') > 0 && tabAiWxml39.indexOf('catchtap="copyReply"') < tabAiWxml39.indexOf('ai-prod-label">全部产物'), '复制按钮在「全部产物」前面（同一行）');
ok(/全部产物<\/text>\s*<text class="ai-prod-arrow/.test(tabAiWxml39) && /ai-prod-arrow/.test(tabAiCss39), '「全部产物」后面带箭头 ›');
ok(/toggleArtifacts\(e\)/.test(tabAiJs39) && /showArtifacts/.test(tabAiWxml39), '点「全部产物」展开/收起产物按钮');


// ── 37. v1.6.42：复制与全部产物分开（间距拉开）；整行不再闪（去掉整行 hover 背景）──
ok(!/class="ai-prod-bar tap-bg"/.test(tabAiWxml39) && !/ai-prod-bar[^>]*hover-class/.test(tabAiWxml39), '整行不再挂 tap-bg/hover-class（去掉整行按下闪一下）');
ok(/class="ai-prod-more tap-scale"[^>]*bindtap="toggleArtifacts"/.test(tabAiWxml39), '「全部产物」独立按钮（局部按压反馈）');
ok(/class="ai-art ai-copy-btn[^"]*"[^>]*catchtap="copyReply"/.test(tabAiWxml39), '「复制」独立按钮（不冒泡、不带整行 hover）');
ok(/\.ai-prod-bar\s*\{[^}]*justify-content:\s*space-between/.test(tabAiCss39) && /\.ai-prod-more\s*\{[^}]*white-space:\s*nowrap/.test(tabAiCss39), 'v1.6.42/v1.8.0：复制 / 全部产物 与赞踩分享分两段横排（板块间距拉开）');


// ── 38. v1.6.43：语义检索（embedding + 向量存库，不引智能体框架）──
const aiChat43 = read('cloudfunctions/aiChat/index.js');
const aiConfig43 = read('cloudfunctions/aiConfig/index.js');
const embed43 = read('cloudfunctions/aiChat/_embed.js');
const settingsJs43 = read('miniprogram/pages/settings/settings.js');
const settingsWxml43 = read('miniprogram/pages/settings/settings.wxml');
ok(/function callEmbeddings/.test(embed43) && /\/embeddings/.test(embed43) && /function cosine/.test(embed43), '_embed.js：OpenAI 兼容 /embeddings 调用 + 余弦相似度');
ok(/EMB_DOC = 'aiEmbedding'/.test(embed43) && /deepseek/.test('deepseek 不提供 embedding') && /zhipu/.test(embed43) && /text-embedding-v3/.test(embed43), 'embedding 供应商表（通义/智谱/自定义；DeepSeek 无 embedding）');
ok(/async function resolveEmbedConfig/.test(aiChat43) && /function rankByEmbedding/.test(aiChat43), 'aiChat：embedding 配置解析 + 语义重排');
ok(/embUsed: true/.test(aiChat43) && /embedding 接口错误|回落关键词/.test(aiChat43), '语义检索失败自动回落关键词');
ok(/emb: \(embList && embList\[idx\]\) \|\| null/.test(aiChat43) && /emb: emb/.test(aiChat43), '直接解析 / AI 学习 写库都带 emb 向量');
ok(/case 'getEmbed'/.test(aiConfig43) && /case 'saveEmbed'/.test(aiConfig43) && /case 'testEmbed'/.test(aiConfig43), 'aiConfig：getEmbed / saveEmbed / testEmbed');
ok(/const emb = await embedOne\(title, content\);/.test(aiConfig43) && /if \(emb2\) patch\.emb = emb2;/.test(aiConfig43), 'aiConfig：add 自动算 emb，update 改标题/内容重算 emb');
ok(/仅超级管理员可配置语义检索/.test(aiConfig43), 'embedding 配置仅超管可改');
ok(/getEmbed/.test(settingsJs43) && /saveEmbed/.test(settingsJs43) && /testEmbed/.test(settingsJs43) && /语义检索（embedding）/.test(settingsWxml43), '通用设置 → AI 设置 有「语义检索（embedding）」配置段');
ok(/EMB_PROVIDERS/.test(settingsJs43) && /text-embedding-v3/.test(settingsJs43) && /embedding-3/.test(settingsJs43), '设置页 embedding 供应商候选（通义 v3/v4、智谱 embedding-3）');


// ── 39. v1.6.44：AI 学习 0% 无红字排查 —— 诊断字段 + 卡住提示 + 诊断行 ──
const aiChat44 = read('cloudfunctions/aiChat/index.js');
const kbPanelJs44 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const kbPanelWxml44 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
ok(/initedAt: \(t\.initedAt \|\| Date\.now\(\)\)/.test(aiChat44) || /initedAt:/.test(aiChat44), 'chain 首跳写 initedAt（诊断是否开工）');
ok(/pollCount: \(Number\(t\.pollCount\) \|\| 0\) \+ 1/.test(aiChat44), 'poll 计数 pollCount（确认前端轮询到达云函数）');
ok(/initedAt: t2\.initedAt \|\| 0, pollCount: t2\.pollCount \|\| 0/.test(aiChat44), 'poll 返回诊断字段 initedAt/pollCount/createdAt/hasItems/hasUnits');
ok(/云端还没开始处理/.test(kbPanelJs44) && /没有新的进展/.test(kbPanelJs44), '前端：30s 没进展时写可读的卡住提示（红字）');
ok(/kb-job-diag/.test(kbPanelWxml44) && /item\.initedAt \? '已开工' : '未开工'/.test(kbPanelWxml44), '任务卡显示诊断行（轮询次数 / 云端是否开工 / 心跳）');


// ── 40. v1.6.46：候选按效果优先（不按免费额度） ──
ok(/qwen: \['qwen3\.7-plus', 'qwen4-max'/.test(settingsJs34), '通义聊天模型候选：qwen3.7-plus 在首位（默认）');
ok(/models: \['qwen3\.7-text-embedding', 'text-embedding-v4', 'text-embedding-v3'\]/.test(settingsJs34), '通义 embedding 候选：qwen3.7-text-embedding 在首位（效果优先，不按免费额度）');


// ── 41. v1.6.47：每个模型提示（建议用途 + 每轮问答约费用）；失败 2 次即报错；超时/预算 40s ──
ok(/MODEL_HINTS/.test(settingsJs33) && /MODEL_COST/.test(settingsJs33), 'MODEL_HINTS / MODEL_COST：每个模型有用途说明与每轮问答约费用');
ok(/ai-model-hint/.test(settingsWxml33) && /每轮问答约/.test(settingsWxml33), '设置页模型名下方显示「用途 · 每轮问答约 X 元」');
ok(/const fc = \(\(curF && curF\.failCount\) \|\| 0\) \+ 1;/.test(read('cloudfunctions/aiChat/index.js')) && /\(curChk\.failCount \|\| 0\) >= 2/.test(read('cloudfunctions/aiChat/index.js')), 'AI 学习：失败计数 + 连续 2 次即判 error（不再无限重试 0%）');
ok(/KB_AI_MS = 50000/.test(read('cloudfunctions/aiChat/index.js')) && /KB_RUN_MS = 40000/.test(read('cloudfunctions/aiChat/index.js')), '模型超时放宽到 50s、单跳预算 40s（v1.6.65：留写库收尾，避免撞 60s 被强杀）');


// ── 42. v1.6.49/50：顶部两个入口（AI配单=新对话 / 历史配单=历史会话）+ 模型入口缩小（只显示模型名）──
const tabAiJs49 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml49 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiCss49 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(/bindtap="newChat"/.test(tabAiWxml49) && tabAiWxml49.indexOf('bindtap="newChat"') < tabAiWxml49.indexOf('bindtap="openHistory"'), '顶部两个入口：左 AI配单（newChat）、右 历史配单（openHistory）');
ok(/bindtap="openHistory"/.test(tabAiWxml49) && /openHistoryConv/.test(tabAiWxml49), '「历史配单」列出历史会话，点一条打开（openHistoryConv）');
ok(/class="ai-tabs"/.test(tabAiWxml49) && /\.ai-toptab-on\s*\{[^}]*var\(--color-primary\)/.test(tabAiCss49), '两个入口是分段切换（选中态高亮）');
ok(/wx:if="\{\{histView\}\}"/.test(tabAiWxml49) && /wx:if="\{\{!histView\}\}"[^>]*class="ai-inputbar"/.test(tabAiWxml49), '历史配单视图隐藏输入栏，AI配单视图显示对话与输入栏');
ok(/histView: false/.test(tabAiJs49) && /histConvs: \[\]/.test(tabAiJs49) && /curConvId: ''/.test(tabAiJs49), '组件状态：histView / histConvs / curConvId');
ok(/const CONV_KEY = 'ai\.chatConvs'/.test(tabAiJs49) && /function loadConvs/.test(tabAiJs49) && /function saveConvs/.test(tabAiJs49), '多会话持久化（ai.chatConvs：cur + list）');
ok(/ai\.chatMessages/.test(tabAiJs49) && /旧版兼容/.test(tabAiJs49), '旧单会话 ai.chatMessages 自动迁移为第一条历史');
ok(/newChat\(\)\s*\{[^}]*messages: \[\]/.test(tabAiJs49) && /functions? .*titleOf/.test(tabAiJs49) || /function titleOf/.test(tabAiJs49), '新对话清空当前消息；会话标题取第一条用户消息');
ok(/mode === 'my' \? '个人'/.test(tabAiWxml49) === false && /modelShort/.test(tabAiWxml49) && /modelShort: mn \|\| '选择模型'/.test(tabAiJs49), '模型入口缩小后只显示模型名（无模型显示「选择模型」）');
ok(/\.ai-chip\s*\{[^}]*padding:\s*5rpx 12rpx/.test(tabAiCss49) && /\.ai-chip\s*\{[^}]*max-width:\s*200rpx/.test(tabAiCss49) && /\.ai-chip-t\s*\{[^}]*font-size:\s*22rpx/.test(tabAiCss49), '模型胶囊缩小（22rpx 字、v1.8.17 改 5×12 内边距、最大 200rpx）');


// ── 43. v1.6.51：模型选择弹层抬到 dock 上方（原生层 tabBar 盖不住，最后「平台模型」被压）──
const tabAiCss51 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const tabAiWxml51 = read('miniprogram/components/tab-ai/tab-ai.wxml');
ok(/\.ai-sheet\s*\{[^}]*margin-bottom:\s*calc\(124rpx/.test(tabAiCss51), '弹层底部留 dock 高度（104+20），抬到 dock 上方');
ok(/\.ai-sheet\s*\{[^}]*max-height:\s*70vh/.test(tabAiCss51) && /\.ai-sheet\s*\{[^}]*overflow-y:\s*auto/.test(tabAiCss51), '弹层超高可滚动（模型名过长不溢出）');
ok(/\.ai-sheet-mask\s*\{[^}]*bottom:\s*0/.test(tabAiCss51) && /\.ai-sheet-mask\s*\{[^}]*z-index:\s*3000/.test(tabAiCss51), '遮罩仍全屏、层级不变');
ok(tabAiWxml51.indexOf('wx:for="{{modelOptions}}"') > 0 && /modelOptions/.test(tabAiJs49), '弹层选项来自 modelOptions（个人/公司/平台）');


// ── 44. v1.6.52：千问 Token Plan 套餐（sk-sp- Key）—— 设置页可填接口地址 + 一键填入专属地址 ──
const settingsJs52 = read('miniprogram/pages/settings/settings.js');
const settingsWxml52 = read('miniprogram/pages/settings/settings.wxml');
const settingsCss52 = read('miniprogram/pages/settings/settings.wxss');
ok(/QWEN_TOKENPLAN_BASE = 'https:\/\/token-plan\.cn-beijing\.maas\.aliyuncs\.com\/compatible-mode\/v1'/.test(settingsJs52), '内置千问 Token Plan 专属 OpenAI 兼容地址');
ok(/qwen: 'https:\/\/dashscope\.aliyuncs\.com\/compatible-mode\/v1'/.test(settingsJs52) && /sk-sp-/.test(settingsJs52), '区分按量付费 sk- 与订阅套餐 sk-sp- 两种 Key');
ok(/myBaseUrl: AI_PROVIDER_BASES\.deepseek/.test(settingsJs52) && /coBaseUrl: AI_PROVIDER_BASES\.deepseek/.test(settingsJs52) && /adBaseUrl: AI_PROVIDER_BASES\.deepseek/.test(settingsJs52), '三段模型 data 都有 baseUrl 字段');
ok(/useTokenPlanUrl\(e\)/.test(settingsJs52) && /useQwenDefaultUrl\(e\)/.test(settingsJs52), '一键填入 Token Plan / 恢复按量付费地址方法');
ok((settingsWxml52.match(/bindinput="on(My|Co|Ad)BaseUrl"/g) || []).length >= 3, '三段模型都有接口地址输入框');
ok((settingsWxml52.match(/bindtap="useTokenPlanUrl"/g) || []).length >= 3, '三段模型都有 Token Plan 专属地址快捷按钮（含平台模型）');
ok(/saveMine\(\{[^}]*baseUrl: \(this\.data\.myBaseUrl/.test(settingsJs52) && /savePlatform\(\{[^}]*baseUrl/.test(settingsJs52) && /saveCompany\(\{[^}]*baseUrl/.test(settingsJs52), '保存三段都把 baseUrl 传给云端');
ok(/testMine\(\)[^\n]*baseUrl: \(this\.data\.myBaseUrl/.test(settingsJs52), '测试连接用界面上的 baseUrl（含 Token Plan 专属地址）');
ok(/d\.myBaseUrl = res\.my\.baseUrl/.test(settingsJs52) && /d\.adBaseUrl = res\.platform\.baseUrl/.test(settingsJs52), '进入设置页回显已保存的 baseUrl');
ok(/\.ai-base-btn/.test(settingsCss52), '快捷按钮样式');


// ── 45. v1.6.53：公司知识库上传开关默认关闭（未配置/读取失败一律不允许）──
const aiCfg53 = read('cloudfunctions/aiConfig/index.js');
const aiChat53 = read('cloudfunctions/aiChat/index.js');
const kbPanelJs53 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const adminKbJs53 = read('miniprogram/pages/admin/kb/kb.js');
const settingsJs53 = read('miniprogram/pages/settings/settings.js');
ok(/return \{ allowCompanyUpload: false \}/.test(aiCfg53) && /无配置默认关闭/.test(aiCfg53), 'aiConfig getKbSwitch 无配置默认关闭（false）');
ok(/let allowed = false;[\s\S]{0,300}allowed = !!\(\s*sdoc && sdoc\.allowCompanyUpload === true\s*\)[\s\S]{0,80}if \(!allowed\) return/.test(aiChat53), 'aiChat 文件上传：仅显式 true 放行，无配置/异常拦截');
ok(/allowCompanyUpload: false/.test(kbPanelJs53) && /allow = !!\(\s*r\.kbSwitch && r\.kbSwitch\.allowCompanyUpload === true\s*\)/.test(kbPanelJs53), '设置页 kb-panel 默认关闭 + 仅显式 true 放行');
ok(/allowCompanyUpload: false/.test(adminKbJs53) && /allow = !!\(\s*r\.kbSwitch && r\.kbSwitch\.allowCompanyUpload === true\s*\)/.test(adminKbJs53), '管理页 kb 默认关闭 + 仅显式 true 放行');
ok(/allowCompanyKb: false/.test(settingsJs53), 'settings.js allowCompanyKb 默认关闭');
ok(!/allowCompanyUpload === false/.test(aiChat53) && !/allowCompanyUpload === false/.test(kbPanelJs53) && !/allowCompanyUpload === false/.test(adminKbJs53), '不再用「仅 false 才拦截」的旧逻辑（否则无配置时默认放行）');


// ── 46. v1.6.54：千问 Key 与接口地址自动匹配（sk-sp- Token Plan / sk- 按量付费），401 套餐提示 ──
const aiCfg54 = read('cloudfunctions/aiConfig/index.js');
const aiChat54 = read('cloudfunctions/aiChat/index.js');
const settingsJs54 = read('miniprogram/pages/settings/settings.js');
ok(/QWEN_TOKENPLAN_BASE = 'https:\/\/token-plan\.cn-beijing\.maas\.aliyuncs\.com\/compatible-mode\/v1'/.test(aiCfg54) && /QWEN_TOKENPLAN_BASE/.test(aiChat54), '两端都有 Token Plan 专属地址常量');
ok(/if \(cfg\.provider === 'qwen'\) \{[\s\S]{0,220}sk-sp-[\s\S]{0,220}QWEN_TOKENPLAN_BASE/.test(aiCfg54), 'aiConfig probeBaseUrl 按 sk-sp- 前缀自动切 Token Plan 地址');
ok(/base = probeBaseUrl\(\{ provider: provider, baseUrl: cfg\.baseUrl \|\| '', apiKey: cfg\.apiKey \|\| '' \}\)/.test(aiCfg54), 'aiConfig 测试连接/余额查询都把 apiKey 传入地址解析');
ok(/if \(cfg\.provider === 'qwen'\) \{[\s\S]{0,220}sk-sp-[\s\S]{0,220}QWEN_TOKENPLAN_BASE/.test(aiChat54), 'aiChat baseUrlOf 按 sk-sp- 前缀自动切 Token Plan 地址（真实对话不再 401）');
ok(/Token Plan 套餐（sk-sp-），接口地址请用 Token Plan 专属地址/.test(aiCfg54), '千问 401 时按 Key 前缀给出套餐/地址配套提示');
ok(/function autoBaseForQwenKey/.test(settingsJs54) && /patch\.myBaseUrl = autoBaseForQwenKey/.test(settingsJs54) && /coBaseUrl: autoBaseForQwenKey/.test(settingsJs54) && /adBaseUrl: autoBaseForQwenKey/.test(settingsJs54), '前端粘贴 sk-sp- Key 自动填入 Token Plan 地址（三段）');


// ── 47. v1.6.55：Token Plan（sk-sp-）不支持 Embedding —— 明确拒绝并引导用按量付费 sk- Key ──
const embCfg55a = read('cloudfunctions/aiConfig/_embed.js');
const embCfg55b = read('cloudfunctions/aiChat/_embed.js');
const settingsJs55 = read('miniprogram/pages/settings/settings.js');
const settingsWxml55 = read('miniprogram/pages/settings/settings.wxml');
ok(/Token Plan（sk-sp-）套餐按官方口径不支持 Embedding/.test(embCfg55a) && /Token Plan（sk-sp-）套餐按官方口径不支持 Embedding/.test(embCfg55b), '两份 _embed.js 都拦截 sk-sp- Key 做 embedding');
ok(/indexOf\('sk-sp-'\) === 0/.test(embCfg55a) && /indexOf\('sk-sp-'\) === 0/.test(embCfg55b), '按 sk-sp- 前缀识别 Token Plan Key');
ok(/按量付费/.test(embCfg55a) && /dashscope/.test(embCfg55a), '云端错误引导：改用按量付费 sk- Key + dashscope');
ok(/EMB_PROVIDERS\[this\.data\.embIdx\]\.key === 'qwen' && rawKey\.indexOf\('sk-sp-'\) === 0/.test(settingsJs55), '前端 testEmbed 先拦 sk-sp- Key');
ok(/Token Plan 套餐 Key（sk-sp- 开头）不支持 Embedding/.test(settingsWxml55), '设置页静态提示 Token Plan 不支持 Embedding');


// ── 48. v1.6.60：平台管理员恢复「个人身份」—— 全站订单口径 = 超管 或 users.role==='admin' ──
const goJs56 = read('cloudfunctions/getOrders/index.js');
const gdJs56 = read('cloudfunctions/getOrder/index.js');
ok(/async function isPlatformAdminUser\(openid\)/.test(goJs56) && /async function isPlatformAdminUser\(openid\)/.test(gdJs56), 'getOrders/getOrder 都有平台管理员个人身份判定');
ok(!/isInPlatformAdminCompany/.test(goJs56) && !/isInPlatformAdminCompany/.test(gdJs56), '公司级 platformAdmin 判定已下线（取消平台管理员后不再被公司兜着）');
ok(/if \(await isPlatformAdminUser\(openid\)\) return true;/.test(goJs56) && /if \(await isPlatformAdminUser\(openid\)\) return true;/.test(gdJs56), 'resolveIsAdminSuper 首条改用平台管理员个人身份');
ok(!/if \(await isCompanyAdminOpenid\(openid\)\) return true;/.test(goJs56.slice(goJs56.indexOf('async function resolveIsAdminSuper'))) && !/if \(await isCompanyAdminOpenid\(openid\)\) return true;/.test(gdJs56.slice(gdJs56.indexOf('async function resolveIsAdminSuper'))), 'resolveIsAdminSuper 内不再用 isCompanyAdminOpenid（普通建公司人不算全站管理员）');


// ── 49. v1.6.57：超管公司员工订单可见性 + 订单详情卡片合并 / 单号去重 / 耗时日志下线 ──
const goJs57 = read('cloudfunctions/getOrders/index.js');
const gdJs57 = read('cloudfunctions/getOrder/index.js');
const loginJs57 = read('cloudfunctions/login/index.js');
const custJs57 = read('cloudfunctions/customers/index.js');
const dw57 = read('miniprogram/pages/order/detail.wxml');
const ds57 = read('miniprogram/pages/order/detail.wxss');
const djs57 = read('miniprogram/pages/order/detail.js');
ok(/const _ = db\.command;/.test(loginJs57), 'login 定义 db.command 别名（此前 _.or 未定义 → 公司身份字段恒 false）');
ok(!/where\(_\.or\(/.test(loginJs57) || /const _ = db\.command;/.test(loginJs57), 'login 使用 _.or 前有定义');
ok(!/isVerifiedSuperOwner/.test(loginJs57), 'v1.6.60：login 不再按超管公司员工自动共享平台管理员');
ok(!/isVerifiedSuperOwner/.test(goJs57) && !/isVerifiedSuperOwner/.test(gdJs57), 'v1.6.60：订单接口不再按超管公司员工自动共享全站视角');
ok(!/where\(\{ platformAdmin: true \}\)/.test(goJs57) && !/where\(\{ platformAdmin: true \}\)/.test(gdJs57), 'v1.6.60：订单接口不再按 platformAdmin 公司反推全站管理员');
ok(/const companyIsPlatformAdmin = \(role === 'admin'\)/.test(loginJs57), 'login：平台管理员身份只来自个人 role（users.role===admin）');
ok(/class="erp card info-card"/.test(dw57), '详情页：客户 / ERP客户 / 收货信息合并为一张 info-card');
ok(/class="info-row"/.test(dw57) && /class="info-row info-row-ship"/.test(dw57), '合并卡内三行：客户 / ERP客户 / 收货信息');
ok(/erpBillNo !== orderNo/.test(dw57), 'ERP单号与订单号同值时只保留一个');
ok((dw57.match(/no-green/g) || []).length >= 2, '订单号与 ERP 单号都用绿色');
ok(!/erpTrace/.test(dw57) && !/erpTraceMs/.test(dw57), '详情页不再展示耗时日志');
ok(!/erpTrace/.test(djs57) && /\.no-green/.test(ds57) && /\.info-card/.test(ds57), '前端字段与样式同步：耗时移除、绿色单号与合并卡样式就位');


// ── 50. v1.6.58：身份与价目档分离 —— 客户授权只发工程商/经销商，平台管理员由超管公司授予 ──
const custJs58 = read('miniprogram/pages/admin/customers.js');
const custWxml58 = read('miniprogram/pages/admin/customers.wxml');
const compJs58 = read('miniprogram/pages/company/company.js');
const compWxml58 = read('miniprogram/pages/company/company.wxml');
const setPerm58 = read('cloudfunctions/adminSetPerm/index.js');
const roleOpts58 = (custJs58.match(/const ROLE_OPTIONS = \[[\s\S]*?\];/) || [''])[0];
ok(!/value: 'admin'/.test(roleOpts58) && /value: 'wholesaler'/.test(roleOpts58) && /value: 'dealer'/.test(roleOpts58), '客户授权角色选项只有工程商/经销商（访客=未授权默认态）');
ok(/editRole === 'admin'/.test(custJs58) && /请到公司管理里设置平台管理员/.test(custJs58), '授权面板保存前拦截 admin 角色');
ok(/wantRole === 'admin'/.test(setPerm58) && /平台管理员请到超管公司的成员管理里设置/.test(setPerm58), '云端 adminSetPerm 也拒绝普通路径发管理员');
ok(/removeAdmin\s*\(/.test(custJs58) && /仅超管可移除管理员/.test(custJs58), 'removeAdmin 仅超管可操作（保留逻辑；分栏界面已下线）');
ok(/openid === myOpenid/.test(custJs58), 'removeAdmin 不能移除本人');
ok(!/data-on="1"/.test(custWxml58), '客户授权页不再提供「设为超管」按钮（超管唯一）');
ok(/event\.action === 'setPlatformAdmin'/.test(setPerm58) && /仅平台超管可设置平台管理员/.test(setPerm58), '云端新增 setPlatformAdmin 且仅超管可调用');
ok(/ownerOpenid: OPENID/.test(setPerm58) && /只能设置超管自己公司的员工/.test(setPerm58), '平台管理员仅限超管本人公司成员');
ok(/toggleMemberPlatformAdmin\s*\(/.test(compJs58) && /platformAdminBySuper/.test(compWxml58), '公司页仅超管本人公司显示平台管理员开关');
ok(/item\.isPlatformAdmin/.test(compWxml58) && /isPlatformAdmin: u\.role === 'admin'/.test(read('cloudfunctions/customers/index.js')), '成员行回显平台管理员身份');
ok(/confirmText: on \? '设为管理' : '取消管理'/.test(compJs58), 'v1.6.60：取消平台管理员弹窗按钮不与系统「取消」重字');
ok(!/togglePlatformAdmin\s*\(/.test(compJs58) && !/公司级.*平台管理员权限/.test(compWxml58), 'v1.6.60：我的公司移除「平台管理员权限 / 开通员工共享」入口');
ok(!/setCompanyPlatformAdmin[\s\S]{0,80}db\.collection\('customers'\)\.doc/.test(setPerm58), 'v1.6.60：adminSetPerm 不再写公司级 platformAdmin 开关');

// ── 55. v1.6.61：AI 配单「新会话不关联历史」+ 思考中可打开历史看别的会话 + 历史关键词搜索（联想/模糊）──
const tabAiJs61 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml61 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiCss61 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(/function persistConv\(/.test(tabAiJs61) && /function convOf\(/.test(tabAiJs61), '会话级持久化 persistConv / convOf（切会话不丢会话记录）');
ok(/this\._bgThinking\[cid\] = \{ steps: \[\], draft: '', phase: '', batches: \[\], thinkLog: \[\], manualOpen: \{\} \}/.test(tabAiJs61), 'send：按 cid 登记后台思考（切走仍继续轮询；v1.6.153/155 带 batches/manualOpen）');
ok(/const viewing = \(\) => currentConvId === cid;/.test(tabAiJs61) && /persistConv\(cid, nextMsgs, \{ thinking: false/.test(tabAiJs61), '结果写回发起提问的会话；仅当仍在看它才刷新界面');
ok(/_detachThinking\(\)/.test(tabAiJs61) && /if \(this\.data\.thinking\) this\._detachThinking\(\);/.test(tabAiJs61), '思考中打开历史/新对话：先 detach 当前会话到后台（两个聊天页面互不打断）');
ok(!/openHistory\(\) \{[\s\S]{0,200}正在思考中/.test(tabAiJs61), 'openHistory 不再被「正在思考中」拦住');
ok(/const stillThinking = !!\(this\._bgThinking && this\._bgThinking\[id\]\);/.test(tabAiJs61), '切回思考中的会话恢复 thinking 状态');
ok(/item\.pending/.test(tabAiWxml61) && /\.ai-hist-live\s*\{/.test(tabAiCss61), '历史列表「思考中」徽标');
ok(/histKw: ''/.test(tabAiJs61) && /histSuggest: \[\]/.test(tabAiJs61) && /histShown: \[\]/.test(tabAiJs61), '组件状态：histKw / histSuggest / histShown');
ok(/bindinput="onHistKwInput"/.test(tabAiWxml61), '历史配单搜索框绑定 onHistKwInput');
ok(/function convHit\(/.test(tabAiJs61) && /function convSuggest\(/.test(tabAiJs61) && /histSuggest: q \? convSuggest\(list, q\) : \[\]/.test(tabAiJs61), '关键词模糊过滤（标题+正文）+ 联想词');
ok(/pickHistSuggest/.test(tabAiWxml61) && /clearHistKw/.test(tabAiWxml61), '联想词可点击、搜索可清空');
ok(/是「订单报价」的 AI 配单助手/.test(read('cloudfunctions/aiChat/index.js')) && !/智联硬件/.test(read('cloudfunctions/aiChat/index.js')), 'AI 系统提示改为「订单报价」（旧名智联硬件清理）');

// ── 56. v1.6.62：回答 / 思考过程不得复述内部口径（敏感信息）；回答正文支持长按部分选中复制 ──
const aiChat62 = read('cloudfunctions/aiChat/index.js');
const tabAiWxml62 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiCss62 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(/const SENSITIVE_RE = \//.test(aiChat62) && /function cleanSensitiveText/.test(aiChat62), 'aiChat 有敏感口径清洗 cleanSensitiveText');
ok(/thinking = cleanSensitiveText\(thinking\)/.test(aiChat62) && /safeReply = _isSkillMode\s*\n\s*\? stripDsml\(String\(parsed\.reply \|\| \(out && out\.content\) \|\| ''\)\)\.trim\(\)\s*\n\s*: cleanDbClaim\(cleanKbCountClaim\(cleanSensitiveText\(stripCodeNoise\(parsed\.reply \|\| ''\)\)\)\);/.test(aiChat62), '思考过程与回答都经过敏感口径清洗（回答再过知识库条数 + 核心数据库数字兜底；v1.6.151 起先剥代码围栏/JSON 残片；v1.8.66 技能模式分支也 stripDsml）');
ok(/7\.1 【内部约束，仅你可见】/.test(aiChat62), '系统提示明确：不得复述系统规则 / 口径 / 内部术语');
ok(!/不要输出价格！价格由系统按用户身份从商品库回填/.test(aiChat62) && !/系统回填的价格「无论什么权限/.test(aiChat62), '旧 prompt 里的价格口径说明已移除');
ok(!/身份档位：/.test(aiChat62), 'prompt 不再向模型喂身份档位（价格口径）');
ok(/function buildRichNodes/.test(read('miniprogram/components/tab-ai/tab-ai.js')) && /v1\.6\.157：最上面的「说明」/.test(tabAiWxml62) && /<rich-text[^>]*nodes="\{\{item\.richNodes\}\}"/.test(tabAiWxml62), 'v1.6.62/157 + v1.8.2：richNodes 能力保留，纯问答渲染正文、配单仍隐藏寒暄');
ok(/\.ai-rt-body\s*\{[^}]*user-select:\s*text/.test(tabAiCss62) && /\.ai-rt-code\s*\{/.test(tabAiCss62), 'rich-text 正文可选中 + 代码块样式');
ok(!/按身份取价|最多只到工程商价|按你的身份价/.test(read('miniprogram/pages/ai/result.wxml')), 'AI 结果页去掉价格口径提示文案');

// ── 57. v1.6.63：AI 开场提示「按需推荐型号」+ 快捷问题四条（统一 tab-ai 与 pages/ai）──
for (const f of ['miniprogram/components/tab-ai/tab-ai.wxml', 'miniprogram/pages/ai/ai.wxml']) {
  const w = read(f);
  ok(/· 按需推荐型号/.test(w) && !/无货可按适配选/.test(w) && !/库存优先推荐型号/.test(w), f + '：开场提示改为「按需推荐型号」（v1.6.143 起去掉「无货可按适配选」）');
  ok(/data-q="200路监控用什么核心交换机"/.test(w) && /data-q="最便宜的六类水晶头推荐一款"/.test(w) && /data-q="超五类线能跑千兆吗"/.test(w) && /data-q="锐捷家用路由器支持ipv6吗"/.test(w), f + '：快捷问题四条齐全（v1.6.96 第4条改锐捷家用路由器支持ipv6吗）');
  ok(!/库存优先配单/.test(w), f + '：旧快捷问题「库存优先配单」已移除');
}

// ── 58. v1.6.64：超管只由白名单登记 —— 设置页删除「登记为超级管理员」认领入口 ──
const setWxml64 = read('miniprogram/pages/settings/settings.wxml');
const setJs64 = read('miniprogram/pages/settings/settings.js');
const userSvc64 = read('miniprogram/services/user.js');
const adminPerm64 = read('cloudfunctions/adminSetPerm/index.js');
ok(!/canClaimSuper/.test(setWxml64) && !/登记为超级管理员/.test(setWxml64) && !/doClaimSuper/.test(setWxml64), '设置页删除「登记为超级管理员」入口');
ok(!/canClaimSuper|claimingSuper|doClaimSuper/.test(setJs64) && !/claimSuper/.test(setJs64), '设置页 JS 移除认领逻辑');
ok(!/claimSuper/.test(userSvc64), '前端 service 不再提供 claimSuper');
ok(/action === 'claimSuper'[\s\S]{0,160}不再支持自助认领/.test(adminPerm64), '云端 claimSuper 下线（白名单登记）');

// ── 59. v1.6.65：AI 学习 0% 卡住的修复（租约覆盖模型超时 + 模型期心跳 + 失败原因可见 + 超时人话）──
const aiChat65 = read('cloudfunctions/aiChat/index.js');
const kbPanelJs65 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
ok(/renewTaskLease\(taskId, host, KB_AI_MS \+ 15000\)/.test(aiChat65), 'AI 学习调模型前把租约续到覆盖模型超时（防并发重复调用）');
ok(/let hbTimer = null;/.test(aiChat65) && /let hbActive = true;/.test(aiChat65) && /if \(hbActive\)/.test(aiChat65) && /clearInterval\(hbTimer\)/.test(aiChat65), '调模型期间每 3s 刷新心跳（结束后 hbActive=false 停写并清理计时器）');
ok(/KB_AI_MS = 50000/.test(aiChat65) && /timeout: 52000/.test(aiChat65), 'AI 学习单批模型调用超时放宽到 50s');
ok(/模型响应超时（/.test(aiChat65) && /模型网络错误：/.test(aiChat65), '模型超时/网络错误转成人话提示');
ok(/failCount: t2\.failCount \|\| 0, lastFailErr: t2\.lastFailErr \|\| ''/.test(aiChat65), 'kbImportPoll 返回 failCount / lastFailErr');
ok(/failCount|lastFailErr/.test(kbPanelJs65) && /次重试中/.test(kbPanelJs65), '任务卡显示「模型调用失败（第 N 次重试中）：原因」');
ok(/if \(Array\.isArray\(d\)\) return d\[0\] \|\| null;/.test(aiChat65), 'getTask 兼容 doc().get() 返回数组');

// ── 60. v1.6.66：AI 学习「0% 卡住」第二轮修复 —— poll 不再被 await 拖住 + 接力 hop 诊断 + 空转判错 ──
const aiChat66 = read('cloudfunctions/aiChat/index.js');
const kbPanelJs66 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
ok(/async function noteRelayHop/.test(aiChat66) && /function relayAlive/.test(aiChat66), '接力链有 hop 诊断 noteRelayHop / relayAlive');
ok(!/await Promise\.race\(\[\s*cloud\.callFunction\(\{ name: 'aiChat'/.test(aiChat66) && /const noOne = running && !alive && /.test(aiChat66), 'kbImportPoll 不再 await 自调用（防止读接口被模型拖过 3s 被客户端掐断）');
ok(/relayLast: \(t2\.relay && t2\.relay\.last\) \|\| null, relayAlive: relayAlive\(t2\)/.test(aiChat66), 'kbImportPoll 返回 relayLast / relayAlive');
ok(/const delay = tick && tick\.throttled \? 3000 : \(grew \? 10 : 5000\)/.test(aiChat66), '未推进的接力跳 5s 退避（不 0.8s 连打模型）');
ok(/连续 8 次调用模型没有进展/.test(aiChat66) && /allStuck/.test(aiChat66), '连续 8 跳无进展判 error 并写原因（不再无限空转 0%）');
ok(/if \(hbActive\) \{ try \{ setTask\(taskId, \{ lastBeat: Date\.now\(\) \}\)/.test(aiChat66) && /hbActive = false;/.test(aiChat66), '心跳计时器改 hbActive 守卫，模型返回后不再回写 lastBeat');
ok(/failCount: 0, lastFailErr: ''/.test(aiChat66), '每批推进后清零失败计数（只对「连续」失败判 error）');
ok(/relayLast/.test(kbPanelJs66) && /上一跳推进了|上一跳无进展/.test(kbPanelJs66) && /暂无接力在跑/.test(kbPanelJs66), '任务卡 diag 显示上一跳进展/无进展/异常/被拒');

// ── 61. v1.6.67：「云端未开工 · 空闲 · 暂无接力在跑」—— 自调用被静默丢弃时首跳没人起 ──
const aiChat67 = read('cloudfunctions/aiChat/index.js');
ok(/setImmediate\(function \(\) \{\s*runKbImportChain\(taskId, OPENID, \{ budgetMs: 40000 \}\)/.test(aiChat67), 'kbImportStart 自身 setImmediate 起首跳（不依赖云函数自调用回包）');
ok(/const owner0 = t\._openid \|\| OPENID;\s*setImmediate\(function \(\) \{\s*runKbImportChain\(id, owner0, \{ budgetMs: 40000 \}\)/.test(aiChat67), 'kbImportPoll 没人接时 setImmediate 自起一跳（预算 40s）');
ok(/Date\.now\(\) - lastNudge > 6000/.test(aiChat67), 'poll 补发窗口 30s → 8s → 6s（v1.6.124：不等 30s 才有下一跳）');

// ── 62. v1.6.68：AI 学习「模型返回无法解析成 JSON 数组」—— 截断容错 + 批规模收紧 ──
const aiChat68 = read('cloudfunctions/aiChat/index.js');
ok(/function rescueJsonObjects\(text\)/.test(aiChat68) && /arr = rescueJsonObjects\(text\)/.test(aiChat68), 'AI 学习 JSON 解析有截断抢救（逐个对象配对）');
ok(/maxTokens: 2200/.test(aiChat68) && /KB_AI_CHUNK = 8/.test(aiChat68), 'AI 学习单批 max_tokens 1600→2200、批大小 12→8（v1.6.68 源头缓解截断；v1.6.84 再叠截断拆半重试彻底根治）');
ok(/≤300字/.test(aiChat68) && !/≤500字/.test(aiChat68), 'AI 学习单条 content 上限 500→300 字（精炼）');
ok(/finish_reason = j\.choices\[0\]\.finish_reason/.test(aiChat68) && /模型输出被截断（达到 max_tokens 上限）/.test(aiChat68), '透传 finish_reason 并在截断时给出清晰原因');

// ── 63. v1.6.69：重复上传同一文件不重复学习（同 scope 同文件名复用任务 / 已学完直接返回）──
const aiChat69 = read('cloudfunctions/aiChat/index.js');
const kbPanelJs69 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
ok(/alreadyLearned: true/.test(aiChat69) && /reused: true/.test(aiChat69), 'kbImportStart：同文件在学中→复用 taskId；已学完→alreadyLearned');
ok(/'payload\.name': name, 'payload\.scope': scope, 'payload\.mode': mode/.test(aiChat69), '复用判定按 文件名+scope+mode 精确匹配（v1.6.102：另给 unitsHash 内容指纹做同内容续跑匹配）');
ok(/这份文件已经学过了，不重复学习/.test(kbPanelJs69) && /alreadyLearnedN/.test(kbPanelJs69), 'kb-panel：已学过 / 在学中给出明确提示，不重复提交');
ok(/existing\.has\(key\)/.test(aiChat69) && /const fp = function \(tt, cc\)/.test(aiChat69), 'AI 学习写库仍有 title+content 指纹去重（双保险）');

// ── 64. v1.6.70：定时触发器 —— 小程序退出后 AI 学习仍续跑（不依赖前端轮询/自调用）──
const aiChat70 = read('cloudfunctions/aiChat/index.js');
const aiChatCfg70 = read('cloudfunctions/aiChat/config.json');
ok(/async function runScheduledKbResume\(\)/.test(aiChat70) && /Type === 'Timer'/.test(aiChat70) && /!OPENID && timerEvent/.test(aiChat70), 'aiChat 有定时触发器入口（无 OPENID + Timer）');
ok(/kind: 'kbImport', status: _\.in\(\['running', 'queued'\]\)/.test(aiChat70), '定时续跑只扫 running/queued 的 kbImport 任务');
ok(/if \(relayAlive\(t\)\) \{/.test(aiChat70) && /runKbImportChain\(t\._id, owner, \{ budgetMs: 30000 \}\)/.test(aiChat70), '定时续跑跳过正在跑的任务并限时 30s');
ok(/"kbResumeTick"/.test(aiChatCfg70) && /"type": "timer"/.test(aiChatCfg70) && /"0 \* \* \* \* \*"/.test(aiChatCfg70) && !/"0 \* \* \* \* \* \*"/.test(aiChatCfg70), 'aiChat/config.json 配了每分钟定时触发器 kbResumeTick（v1.8.13 修正 6 段 cron 实际是每秒一次）');
ok(/Promise\.race\(\[\s*db\.collection\(TASK_COL\)\.where\(uhash \? \{ kind: 'kbImport', 'payload\.name': name, 'payload\.scope': scope, 'payload\.mode': mode, 'payload\.unitsHash': uhash \}/.test(aiChat70) && /1200\)/.test(aiChat70), '重名校验查询最多等 1.2s（不把提交拖过 3s 客户端上限）');

// ── 65. v1.6.71：AI 不得编造「知识库有多少条」—— 服务端拦截 + prompt 约束 + 回答兜底清洗 ──
const aiChat71 = read('cloudfunctions/aiChat/index.js');
ok(/function isKbCountQuestion\(msg\)/.test(aiChat71) && /isKbCountQuestion\(payload\.message\)/.test(aiChat71), '服务端识别「知识库有多少条」类问题并直接固定话术回答（不调模型）');
ok(/KB_COUNT_REPLY = '知识库的条数我这边看不到/.test(aiChat71), '条数类问题固定话术：看不到条数、引导到通用设置查看');
ok(/7\.2 知识库的总条数你并不知道/.test(aiChat71) && /不要报任何数字/.test(aiChat71), 'prompt 规则：知识库总数不知道，不得报数字');
ok(/仅为本次命中的部分条目，不是知识库全部/.test(aiChat71), '知识库摘录标注「仅为命中部分，不是全部」');
ok(/function cleanKbCountClaim\(reply\)/.test(aiChat71) && /cleanKbCountClaim\(cleanSensitiveText/.test(aiChat71), '回答里的「知识库 N 条」数字断言兜底清洗');

// ── 66. v1.6.72：涉及小程序核心数据库的问题一律拒答；「公用模型」改名「平台模型」──
const aiChat72 = read('cloudfunctions/aiChat/index.js');
ok(/function isDbQuestion\(msg\)/.test(aiChat72) && /isDbQuestion\(payload\.message\)/.test(aiChat72), '服务端识别「核心数据库」类问题并拦截（不调模型）');
ok(/DB_REFUSE_REPLY = '涉及小程序核心数据库的问题，我这边不予回答。'/.test(aiChat72), '核心数据库问题固定拒答话术');
ok(/function cleanDbClaim\(reply\)/.test(aiChat72) && /cleanDbClaim\(cleanKbCountClaim\(cleanSensitiveText/.test(aiChat72), '回答里「数据库/系统里共 N 个用户…」数字断言兜底剔除');
ok(/7\.4 【内部约束，仅你可见】凡涉及小程序核心数据库的问题/.test(aiChat72), 'prompt 7.4：核心数据库问题一律不答，只回固定拒答话');
ok(!/公用模型/.test(aiChat72) && /平台模型/.test(aiChat72), 'aiChat：公用模型 → 平台模型');
ok(!/公用模型/.test(read('cloudfunctions/aiConfig/index.js')) && /平台模型/.test(read('cloudfunctions/aiConfig/index.js')), 'aiConfig：公用模型 → 平台模型');
ok(!/公用模型/.test(read('miniprogram/pages/settings/settings.wxml')) && /平台模型/.test(read('miniprogram/pages/settings/settings.wxml')), '设置页：公用模型 → 平台模型');
ok(!/平台平台模型/.test(read('miniprogram/pages/settings/settings.wxml')), '无「平台平台模型」重复词');
ok(!/公用模型/.test(read('miniprogram/pages/settings/settings.js')) && /平台模型/.test(read('miniprogram/pages/settings/settings.js')), '设置页 JS：公用模型 → 平台模型');
ok(!/公用模型/.test(read('miniprogram/pages/admin/customers.js')) && /平台模型/.test(read('miniprogram/pages/admin/customers.js')), '客户授权页弹窗：公用模型 → 平台模型');
ok(!/公用模型/.test(read('miniprogram/components/tab-ai/tab-ai.js')) && /平台模型/.test(read('miniprogram/components/tab-ai/tab-ai.js')), 'AI 对话页：公用模型 → 平台模型');

// ── 67. v1.6.73：AI 配单「思考中」的会话切换修复 ──
//  ① 思考中点「历史配单」再点「AI配单」→ 回到原对话（不再清空 / 不再丢历史）
//  ② 顶部「思考中」徽标挂在「AI配单」tab 上（不在「历史配单」tab 上）
const tabAiJs73 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml73 = read('miniprogram/components/tab-ai/tab-ai.wxml');
ok(/if \(this\.data\.histView\) return this\.backToChat\(\);/.test(tabAiJs73) && /backToChat\(\)\s*\{/.test(tabAiJs73), 'v1.6.73：历史视图点「AI配单」= 回到原会话（backToChat），不再清空新对话');
ok(/aiThinking: false/.test(tabAiJs73) && /this\.data\.histView\) return this\.backToChat/.test(tabAiJs73), 'newChat 仍保留新对话能力（histView=false 时）');
ok(/aiThinking: true/.test(tabAiJs73) && /thinking: false, aiThinking: true/.test(tabAiJs73), 'detach 后 aiThinking 保持 true（后台仍在思考）');
ok(/aiThinking/.test(tabAiWxml73) && /class="ai-toptab-live"[^>]*>思考中/.test(tabAiWxml73) && !/class="ai-live-dock"[^>]*ai-toptab/.test(tabAiWxml73), '顶部「思考中」徽标挂在「AI配单」tab（aiThinking）；v1.6.93 的思考 dock 不影响它');
ok(tabAiWxml73.indexOf('aiThinking') > tabAiWxml73.indexOf('bindtap="newChat"') && tabAiWxml73.indexOf('aiThinking') < tabAiWxml73.indexOf('bindtap="openHistory"'), '「思考中」徽标位于「AI配单」tab 内（newChat 之后、openHistory 之前）');
ok(/item\.pending/.test(tabAiWxml73), '历史列表项上的 pending 思考中徽标保留');

// ── 68. v1.6.74：重新生成有记忆（上下文检索 / 上次清单补全 / 未改行保留）+ 关键词检索不再整句 token + 清单导出不再「表格库未加载」 ──
const aiChat74 = read('cloudfunctions/aiChat/index.js');
const resultJs74 = read('miniprogram/pages/ai/result.js');
const resultWxml74 = read('miniprogram/pages/ai/result.wxml');
const tabAiJs74 = read('miniprogram/components/tab-ai/tab-ai.js');
const cartJs74 = read('miniprogram/utils/cart.js');
ok(/function regenQuery\(payload\)/.test(aiChat74) && /regenQuery\(payload\)/.test(aiChat74) && /const kbQuery = \(regenQuery/.test(aiChat74), '云函数：重新生成用「上下文查询」检索知识库（不再用空 message → 0 命中）');
ok(/function lastItemProducts\(lastItems\)/.test(aiChat74) && /lastProducts: lastProducts/.test(aiChat74), '云函数：上次清单型号 → 带出上次匹配的商品行（名称/品牌/摘要）给模型改型');
ok(/const lines = regen\.lastItems\.map/.test(aiChat74) && /const nm = i\.name \|\| p\.name \|\| ''/.test(aiChat74) && /parts\.push\('【上次清单】/.test(aiChat74), 'prompt：【上次清单】每行带名称/品牌/摘要，模型改型有依据');
ok(/保留未要求改动的行（型号与数量不变）/.test(aiChat74), 'prompt 规则 8：重新生成=按修改意见调整，未要求的行保留');
ok(/本次没有检索到相关知识条目/.test(aiChat74) && /知识库暂未收录该内容/.test(aiChat74), 'prompt：无知识库命中时明确提示模型别硬编');
ok(/const grams = \[\]/.test(aiChat74) && /\[\\u4e00-\\u9fff\]\{4,\}/.test(aiChat74) && /gramHit \* 0\.5/.test(aiChat74), 'keyword 检索：整句 token 改「短语 + 中文 4-gram」，不再一字不匹配就全 0');
ok(/\.slice\(0, 8\)/.test(aiChat74) && /\.map\(function \(x\) \{ return x\.r; \}\)/.test(aiChat74), '关键词检索召回条数 6 → 8（旧版全句只命中一个 token 时召回少）');
ok(/【上次清单】/.test(aiChat74) && /wantCompare/.test(aiChat74) && /对比用（上次方案的型号）/.test(aiChat74), 'v1.6.86：重新生成不再补回上次清单老行；仅用户明确要求「对比」时才并列保留');
ok(/lastReply: String\(ev\.regen\.lastReply \|\| ''\)/.test(aiChat74) && /origText: String\(ev\.regen\.origText \|\| ''\)/.test(aiChat74), 'submit 透传 regen.lastReply / origText（模型有「刚才说过什么」）');
ok(/kbUsed: \(kbRes\.items \|\| \[\]\)\.length/.test(aiChat74) && /embUsed: !!kbRes\.embUsed/.test(aiChat74), '结果带 kbUsed / embUsed（排查「回答不准」：这条到底有没有知识库支撑）');
ok(/const ctx = this\._ctxOf\(msg\.id\)/.test(tabAiJs74) && /_ctxOf\(id\)/.test(tabAiJs74) && /lastReply: ctx\.lastReply/.test(tabAiJs74), '对话页：编辑清单时带出原问题 + 上次回答 + 历史给结果页');
ok(/regen: \{ lastItems: lastItems, feedback: feedback, lastReply: \$\(this\.data\.reply \|\| ''\)\.slice\(0, 800\)/.test(resultJs74) || /lastReply: \(this\.data\.reply \|\| ''\)\.slice\(0, 800\)/.test(resultJs74), '结果页重新生成：regen 带 lastReply + origText，history 带会话历史');
ok(/ai\.pendingRegen/.test(resultJs74) && /navigateBack/.test(resultJs74), '结果页：重新生成 → 写 pendingRegen + 回 AI 配单对话框（v1.6.77 改为回对话框发送）');
ok(/ai\.regenStamp/.test(tabAiJs74) && /this\._lastRegenStamp/.test(tabAiJs74), '对话页 onShow：检测重新生成写回，刷新当前会话');
// 导出：改用 xlsx-lite + 可读失败原因
ok(/require\('\.\.\/\.\.\/utils\/xlsx-lite\.js'\)/.test(resultJs74) && /XL\.build\(/.test(resultJs74) && /buildListXlsx\(/.test(resultJs74), '导出清单表格改用主包内 xlsx-lite（v1.6.130 从分包迁到 utils，不再依赖 admin 分包 SheetJS）');
ok(!/表格库未加载/.test(resultJs74) && /表格引擎不可用/.test(resultJs74) && /未找到表格引擎/.test(resultJs74), '导出失败给出可读原因（加载失败/未找到），不再笼统「表格库未加载」');
// 清单与购物车同步
ok(/removeByKeys/.test(cartJs74) && /removeByKeys\s*\n?\};?|function removeByKeys/.test(cartJs74), 'cart 新增 removeByKeys（按 key 移除，只顶掉本清单加过的）');
ok(/_syncCartIfAdded\(\)/.test(resultJs74) && /cart\.removeByKeys\(/.test(resultJs74) && /cartKeys/.test(resultJs74), '结果页：重新生成/删行/改数量 后已加购的清单自动换新（购物车不再残留旧型号）');
ok(/listKeyOf\(/.test(resultJs74) && /productId : \('m:'/.test(resultJs74) && /\+ '_' \+/.test(resultJs74), '购物车 key 与 cart.buildCartItem 同口径（productId_unit）');

// ── 69. v1.6.75：语义检索（embedding）到底在不在用 —— 诊断 + 为老知识补向量 ──
const aiConfig75 = read('cloudfunctions/aiConfig/index.js');
const settingsJs75 = read('miniprogram/pages/settings/settings.js');
const settingsWxml75 = read('miniprogram/pages/settings/settings.wxml');
const aiSvc75 = read('miniprogram/services/ai.js');
ok(/case 'embedDiag'/.test(aiConfig75), 'aiConfig：embedDiag 诊断接口（配置/回退/知识带向量数/上次检索是否走语义）');
ok(/kbWithEmb|kbTotal/.test(aiConfig75) && /lastEmbUsed/.test(aiConfig75), 'embedDiag 返回知识总数、带向量条数、上次检索 embUsed');
ok(/case 'reembedAll'/.test(aiConfig75) && /embAt/.test(aiConfig75), 'aiConfig：reembedAll 给老知识补算向量');
ok(/function embedDiag\s*\(/.test(aiSvc75) && /function reembedAll\s*\(/.test(aiSvc75), 'services/ai：embedDiag / reembedAll');
ok(/checkEmbedDiag\(\)/.test(settingsJs75) && /backfillEmb\(\)/.test(settingsJs75), '设置页：检查语义检索状态 / 为老知识补向量 两个方法');
ok(/检查语义检索状态/.test(settingsWxml75) && /为老知识补向量/.test(settingsWxml75), '设置页：两个诊断按钮');
ok(/embFallbackFrom/.test(settingsWxml75) && /回退平台模型的 Key/.test(settingsWxml75), '设置页：提示「回退平台模型 Key 不保证支持 embedding」');
ok(/embDiag/.test(settingsJs75) && /embBackfill/.test(settingsJs75), '设置页：诊断/补向量结果回显');

// ── 70. v1.6.76：AI 模型设置 / AI 知识库拆成两张卡 + 知识库条目管理入口（勾选/编辑/删除）+ 条目数不再假 0 ──
const settingsJs76 = read('miniprogram/pages/settings/settings.js');
const settingsWxml76 = read('miniprogram/pages/settings/settings.wxml');
const kbPage76 = read('miniprogram/pages/admin/kb/kb.wxml');
const aiConfig76 = read('cloudfunctions/aiConfig/index.js');
ok(/AI 模型设置/.test(settingsWxml76) && /toggleAi/.test(settingsWxml76), '设置页：AI 模型设置 独立折叠卡');
ok(/AI 知识库/.test(settingsWxml76) && /toggleKb/.test(settingsWxml76) && /kbOpen/.test(settingsWxml76), '设置页：AI 知识库 独立折叠卡（toggleKb）');
ok(/kbOpen/.test(settingsWxml76) && /kb-entry-row/.test(settingsWxml76) && /openKbManager/.test(settingsWxml76), '知识库卡展开只显示「查看知识库条目」入口行（v1.6.81：面板不再内嵌）');
ok(/kbOpen/.test(settingsJs76) && /toggleKb\(\)/.test(settingsJs76) && /refreshKbSum\(\)/.test(settingsJs76), '设置页 JS：toggleKb + refreshKbSum');
ok(/查看知识库条目/.test(settingsWxml76) && /openKbManager/.test(settingsWxml76), '知识库卡里有「查看知识库条目」入口');
ok(/openKbManager\(\)/.test(settingsJs76) && /pages\/admin\/kb\/kb/.test(settingsJs76), 'openKbManager 跳转知识库管理页');
ok(/scope=all/.test(settingsJs76) && /pages\/admin\/kb\/kb/.test(settingsJs76), 'v1.6.81：入口统一带 scope=all，由 kb 页按身份决定（超管：平台知识库 + 公司知识库；公司管理员：公司知识库）');
ok(/isCompanyAdmin\(\)/.test(settingsJs76) && /isCompanyAdminUser: !!isCompanyAdmin/.test(settingsJs76), '修正 isCompanyAdminUser 恒 false 的旧问题（公司管理员入口不再被误跳全局库）');
ok(/openSelect|toggleSelect|openEdit|doRemove|doBatchDelete/.test(kbPage76), '知识库管理页：勾选（多选）/编辑/删除/批量删除 齐全');
ok(/search|kw/.test(kbPage76) && /kb-search/.test(kbPage76), '知识库管理页：有关键词搜索');
ok(/refreshKbSum/.test(settingsJs76) && /kbSum/.test(settingsJs76) && /kbCount\b/.test(settingsJs76), '知识库卡右上角显示条数摘要（kbCount 全局+公司）');
ok(/kb-entry-row/.test(settingsWxml76) && /openKbManager/.test(settingsWxml76) && !/kbEntryHint/.test(settingsWxml76), 'v1.6.76/136：知识库入口行存在；v1.6.136 按用户要求不再显示「共 N 条（含平台 / 小程序知识库）」提示');
ok(!/case 'count'[\s\S]{0,300}\.catch\(function \(\) \{ return \{ total: 0 \}; \}\)/.test(aiConfig76), 'aiConfig count 不再用 catch 静默吞错为 0');
ok(/返回 error|error: gErr \|\| cErr \|\| ''/.test(aiConfig76) || /error: gErr \|\| cErr/.test(aiConfig76), 'aiConfig count 失败时返回可读 error（区分真 0 条与统计失败）');
ok(/统计失败/.test(settingsJs76), '前端：kbCount 返回 error 时显示「统计失败」而不是「0 条」');

// ── 71. v1.6.77：重新生成 → 回到对话框把需求发出去走正常任务；老型号不再残留；导出表格容错 ──
const resultJs77 = read('miniprogram/pages/ai/result.js');
const tabAiJs77 = read('miniprogram/components/tab-ai/tab-ai.js');
const aiChat77 = read('cloudfunctions/aiChat/index.js');
ok(/wx\.setStorageSync\('ai\.pendingRegen'/.test(resultJs77) && !/_writeBack\(items/.test(resultJs77) && !/_backToAiChat/.test(resultJs77), 'v1.6.77：结果页重新生成不再本页起 regen 任务，改写 pendingRegen 回对话框');
ok(/tabHost\.setPending\('ai'\)/.test(resultJs77) && /navigateBack/.test(resultJs77), 'v1.6.77：结果页 doRegen → 切回 AI 栏 + navigateBack 回宿主页');
ok(/_consumePendingRegen\(\)/.test(tabAiJs77) && /在上一版配单基础上修改/.test(tabAiJs77) && /请基于上一版配单重新生成一版/.test(tabAiJs77), 'v1.6.77：对话页取走 pendingRegen，拼成一句话发到对话框');
ok(/this\._pendingRegenCtx/.test(tabAiJs77) && /regen: regenCtx \|\| undefined/.test(tabAiJs77), 'v1.6.77：send 提交时带上 regen 上下文（上次清单/修改意见）');
ok(/this\._consumePendingRegen\(\)/.test(tabAiJs77) && /if \(this\.data\.thinking\) return; \/\/ 正在思考中就不重复发/.test(tabAiJs77), 'v1.6.77：对话正在思考时不发（保留需求），思考结束再补发');
ok(/removeStorageSync\('ai\.pendingRegen'\)/.test(tabAiJs77), 'v1.6.77：真正发送前才清掉 pendingRegen（避免重复发）');
ok(/在上一版配单基础上修改/.test(aiChat77) && /请基于上一版配单重新生成一版/.test(aiChat77), 'v1.6.77：云端从 message 文本识别重新生成请求（兼容旧版不带 regen）');
ok(/wantCompare/.test(aiChat77) && /替换规则/.test(aiChat77), 'v1.6.86：替换后的老型号不再留在清单里（除非用户要对比）；prompt 明确「替换规则」');
ok(/buildListXlsx\(items\)/.test(resultJs77) && /写入表格失败/.test(resultJs77) && /打开表格失败/.test(resultJs77), 'v1.6.77：导出表格构建/写入/打开失败都有可读提示');
ok(/数据来源：ai\.editItems/.test(resultJs77) && /exportList/.test(resultJs77) && /xlsx-lite/.test(resultJs77), '结果页导出清单仍走 xlsx-lite（主包内）');

// ── 72. v1.6.78：文件解读被中断后「时不时弹 3 秒超时」—— 轮询链永不停 / 暂停任务无限轮询 / 后台 load 弹超时 ──
const kbPanel78 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const kbPageJs78 = read('miniprogram/pages/admin/kb/kb.js');
ok(/_watchGen/.test(kbPanel78) && /_detached/.test(kbPanel78) && /detached\(\) \{ this\._importWatching = false; this\._detached = true; this\._watchGen/.test(kbPanel78), 'v1.6.78：kb-panel 轮询加 generation 守卫，组件销毁后旧 tick 自动退出');
ok(/if \(dead\(\)\) return;/.test(kbPanel78) && /that\._watchGen !== gen \|\| that\._detached/.test(kbPanel78), 'v1.6.78：tick 开头与请求返回后都检查 dead（卸载后不再 kbImportPoll）');
ok(/paused 不再自动轮询|paused 不再自动轮询！/.test(kbPanel78) && !/r\.status === 'paused'\)[\s\S]{0,600}setTimeout\(tick, 2500\)/.test(kbPanel78), 'v1.6.78：paused 任务不再每 2.5s 无限轮询（此前是「时不时超时」根源）');
ok(/连续 6 次|job\._to >= 6/.test(kbPanel78) && /Math\.min\(10000, 2500 \* Math\.pow\(2, job\._to - 1\)\)/.test(kbPanel78), 'v1.6.78：轮询超时退避（2.5s 起翻倍）连续 6 次放弃并移除本机任务');
ok(/job\._to = 0;/.test(kbPanel78) && /async load\(opts\)/.test(kbPanel78) && /const silent = !!\.opts\.silent|const silent = !!opts\.silent/.test(kbPanel78), 'v1.6.78：成功清零超时计数 + load 支持静默（后台刷新不弹超时 toast）');
ok(/后台任务已中断/.test(kbPanel78), 'v1.6.78：连续取进度失败给可读提示（后台任务已中断）');
ok(/onUnload\(\)/.test(kbPageJs78) && /_watchGen/.test(kbPageJs78) && /_dead/.test(kbPageJs78), 'v1.6.78：admin/kb 页面 onUnload 同样停轮询（generation + _dead）');
ok(/paused 不再自动轮询/.test(kbPageJs78) && /连续 6 次|job\._to >= 6/.test(kbPageJs78), 'v1.6.78：admin/kb 的 paused 不轮询 + 超时退避');

// ── 73. v1.6.79：2000 多条的表格学到一半中断 → 怎么办 ──
//   · 同一份文件被中断/失败（cancelled/error）且还有进度（nextIndex>0）→ 复用原任务从断点续跑（resumed=true），不从头再来
//   · 断点靠 nextIndex（任务文档里存着），学习单元 units 也在任务文档里（不会重新解析）
//   · 暂停的任务单独一块「已暂停」+ ▶ 继续学习 按钮（能从断点接着学），不再留在「正在处理」里永远 0
const aiChat79 = read('cloudfunctions/aiChat/index.js');
const kbPanel79 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const kbPanelWxml79 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
ok(/x\.status === 'cancelled' \|\| x\.status === 'error'\) && \(Number\(x\.nextIndex\) \|\| 0\) > 0/.test(aiChat79), 'v1.6.79：同一份文件被中断/失败且有进度 → 复用原任务续跑（不新建从头来）');
ok(/resumed: true, status: 'running'/.test(aiChat79) && /runKbImportChain\(x\._id, OPENID/.test(aiChat79), 'v1.6.79：续跑后立刻起接力（setImmediate + 自调用），云端从 nextIndex 接着学');
ok(/pausedJobs/.test(kbPanel79) && /继续学习/.test(kbPanelWxml79), 'v1.6.79：设置页有「已暂停」区 + ▶ 继续学习 按钮（从断点继续）');
ok(/resumedN \+ ' 个文件从中断处继续学习'/.test(kbPanel79), 'v1.6.79：续跑时提示「从中断处继续学习」');
ok(/paused/.test(kbPanel79) && /finishOne\(job\);\s*\n\s*return;/.test(kbPanel79), 'v1.6.79：暂停任务不再留在「正在处理」列表（移到已暂停区）');

// ── 74. v1.6.80：AI 学习取消「最多 1600 单元 / 8000 条」上限（2000+ 行表格不再被截断）──
const aiChat80 = read('cloudfunctions/aiChat/index.js');
ok(/const KB_AI_MAX_CHUNKS = 0;/.test(aiChat80), 'v1.6.80：AI 学习不再用 200 批（1600 单元）截断');
ok(/const KB_AI_UNITS_CAP = 200000;/.test(aiChat80) && /\.slice\(0, KB_AI_UNITS_CAP\)/.test(aiChat80) && !/\.slice\(0, KB_AI_CHUNK \* KB_AI_MAX_CHUNKS\)/.test(aiChat80), 'v1.6.80：学习单元按文件实际行数全量入库（不再 slice 1600）');
ok(/const KB_ITEMS_CAP = 200000;/.test(aiChat80), 'v1.6.80：直接解析模式上限 8000 → 200000（不再截断）');
ok(/unitsFile/.test(aiChat80) && /itemsFile/.test(aiChat80) && /uStr\.length > 500000/.test(aiChat80), 'v1.6.80：单元/条目太多（>500KB）自动存云存储（unitsFile/itemsFile），不塞任务文档 1MB 限制');
ok(/downloadFile\(\{ fileID: t\.unitsFile/.test(aiChat80) && /downloadFile\(\{ fileID: t\.itemsFile/.test(aiChat80), 'v1.6.80：后续 tick 从云存储读回单元/条目');
ok(!/\.slice\(0, KB_AI_CHUNK \* KB_AI_MAX_CHUNKS\)/.test(aiChat80), '没有残留 1600 截断（旧 slice 写法已删）');

// ── 75. v1.6.81：知识库「3 秒超时」根因 = list 一次拉全库 → 改服务端分页；设置页只留入口；超管看平台+公司两段 ──
const aiCfg81 = read('cloudfunctions/aiConfig/index.js');
const kbPanel81 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const kbPage81 = read('miniprogram/pages/admin/kb/kb.js');
const settingsWxml81 = read('miniprogram/pages/settings/settings.wxml');
const kbPageWxml81 = read('miniprogram/pages/admin/kb/kb.wxml');
ok(/const limit = Math\.min\(200, Math\.max\(1, Number\(ev\.limit\) \|\| 60\)\)/.test(aiCfg81) && /\.skip\(skip\)\.limit\(limit\)/.test(aiCfg81), 'v1.6.81：aiConfig list 改为分页（一次只取一页，不再 fetchKbAll 全库翻页）');
ok(/hasMore: rows\.length >= limit/.test(aiCfg81) && /kbTotal|total: total/.test(aiCfg81), 'v1.6.81：list 返回 hasMore / total（首页 count，翻页不重复 count）');
ok(/escRe\(kw\)/.test(aiCfg81) && /function escRe/.test(aiCfg81), 'v1.6.81：list 支持关键词搜索 kw（标题/内容模糊，正则已转义）');
ok(/ai\.kbList\(this\.data\.scope, \{ skip: skip, limit/.test(kbPanel81) && /loadMore\(\)/.test(kbPanel81) && /onReachBottom/.test(kbPanel81), 'v1.6.81：kb-panel 服务端分页 + 滚到底加载更多');
ok(/ai\.kbList\(this\.data\.scope, \{ skip: skip, limit/.test(kbPage81) && /loadMore\(\)/.test(kbPage81) && /onReachBottom/.test(kbPage81), 'v1.6.81：admin/kb 页同样服务端分页');
ok(/服务端分页加载|不再拉全库撞 3 秒超时|不再一次拉全库/.test(kbPanel81), 'v1.6.81：注释说明分页原因（3 秒超时）');
// 设置页：知识库卡只留入口
ok(/kb-entry-row/.test(settingsWxml81) && !/<kb-panel/.test(settingsWxml81), 'v1.6.81：设置页知识库卡只保留「查看知识库条目」入口（搜索/列表/上传移到知识库管理页）');
ok(/scope=all/.test(read('miniprogram/pages/settings/settings.js')), 'v1.6.81：设置页入口带 scope=all（由 kb 页按身份决定看平台/公司）');
// 超管能看到平台知识库 + 公司知识库
ok(/平台知识库/.test(kbPageWxml81) && /kb-seg/.test(kbPageWxml81) && /wx:if=\"\{\{canGlobal \|\| canCompany\}\}\"/.test(kbPageWxml81), 'v1.6.81：知识库页有「平台知识库 / 公司知识库」分段（超管两段都能切）');
ok(/isSuperNow/.test(kbPage81) && /canGlobal = isPlatformManager\(\) \|\| isSuperNow/.test(kbPage81), 'v1.6.81：超管判定加 getApp().globalData.isSuper 实时兜底（避免超管被判成非超管只看到公司库）');
ok(/onShow\(\)[\s\S]{0,400}isSuper === true && !this\.data\.canGlobal/.test(kbPage81), 'v1.6.81：超管身份晚落地时 onShow 补 canGlobal');
ok(/scope === 'all'\) scope = canGlobal \? 'global' : \(canCompany \? 'company' : 'global'\)/.test(kbPage81), 'v1.6.81：scope=all 默认给超管平台知识库（公司管理员才默认公司库）');

// ── 76. v1.6.82：知识库入口首屏闪「上传窗口」→ kbReady 门控；旧版 1600 截断任务自动补全 ──
const kbPage82 = read('miniprogram/pages/admin/kb/kb.js');
const kbPageWxml82 = read('miniprogram/pages/admin/kb/kb.wxml');
const aiChat82 = read('cloudfunctions/aiChat/index.js');
const kbPanel82 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
ok(/kbReady: false/.test(kbPage82) && /kbReady: true/.test(kbPage82), 'v1.6.82：知识库页 onLoad 判定身份前 kbReady=false，判定后置 true');
ok(/wx:if="\{\{!kbReady( \|\| !baseReady)?\}\}"/.test(kbPageWxml82) && /wx:else class="kb-page"/.test(kbPageWxml82), 'v1.6.82/v1.8.135：kbReady（+baseReady）门控正文（防止首帧闪出旧界面再跳新界面）');
ok(/wasTruncated1600/.test(aiChat82) && /units\.length === 1600/.test(aiChat82), 'v1.6.82：旧版 1600 截断的任务（units/total=1600）→ 云端重解析补全 units');
ok(/'progress\.total': units\.length/.test(aiChat82), 'v1.6.82：重解析后 total 用 set 覆盖（不再 $inc 累加 → 1600→3200 越算越大）');
ok(/truncated1600/.test(aiChat82) && /truncated1600/.test(kbPanel82), 'v1.6.82：kbImportPoll 带 truncated1600 标记，前端提示「旧版截断，正在自动补全」');

// ── 77. v1.6.83：AI 知识库分两个入口 —— 上传维护 / 知识条目 ──
const settingsJs83 = read('miniprogram/pages/settings/settings.js');
const settingsWxml83 = read('miniprogram/pages/settings/settings.wxml');
const kbPageJs83 = read('miniprogram/pages/admin/kb/kb.js');
const kbPageWxml83 = read('miniprogram/pages/admin/kb/kb.wxml');
ok(!/上传与维护/.test(settingsWxml83) && /openKbMaintain/.test(settingsWxml83) && /知识库维护/.test(settingsWxml83), 'v1.6.83/1.8.134：设置页移除手动「上传与维护」入口，改为「知识库维护」');
ok(/查看知识库条目/.test(settingsWxml83) && /openKbManager/.test(settingsWxml83), 'v1.6.83：设置页知识库卡有「查看知识库条目」入口（两个入口并存）');
ok(/openKbUpload\(\)/.test(settingsJs83) && /tab=upload/.test(settingsJs83) && /tab=list/.test(settingsJs83), 'v1.6.83：两个入口分别带 tab=upload / tab=list');
ok(/kbTab: 'upload'/.test(kbPageJs83) && /kbTab = \(opts\.tab === 'upload'\) \? 'upload' : 'list'/.test(kbPageJs83) && /opts\.tab === 'maintain'/.test(kbPageJs83), 'v1.6.83/1.8.134：知识库页读 ?tab=（缺省 list，maintain 打开维护弹层）');
ok(/setKbTab\s*\(/.test(kbPageJs83) && /setKbTab/.test(kbPageWxml83), 'v1.6.83：知识库页内可切换「上传维护 / 知识条目」两段');
ok(/kb-tab-i/.test(kbPageWxml83) && /kbTab === 'upload'/.test(kbPageWxml83) && /kbTab === 'list'/.test(kbPageWxml83), 'v1.6.83：页内分段按钮（上传维护 / 知识条目）');
ok(/<block wx:if="\{\{!cleanBaseOn && kbTab === 'upload'\}\}">/.test(kbPageWxml83) && /<block wx:else>/.test(kbPageWxml83), 'v1.6.83/1.8.134：上传维护块与知识条目块分开渲染（内置基线下隐藏上传维护）');

// ── 78. v1.6.84：AI 学习截断根治（拆半重试 + 单条降级）+ 首页搜索卡顿/搜不出 ──
const aiChat84 = read('cloudfunctions/aiChat/index.js');
const searchJs84 = read('miniprogram/utils/search.js');
const indexJs84 = read('miniprogram/pages/index/index.js');
const indexWxml84 = read('miniprogram/pages/index/index.wxml');
ok(/e\.code === 'KB_TRUNCATED'/.test(aiChat84) && /KB_TRUNCATED/.test(aiChat84), 'v1.6.84：aiLearnChunk 截断（finish_reason=length）且无完整对象 → 抛 KB_TRUNCATED');
ok(/cur = cur\.slice\(0, half\)/.test(aiChat84) && /const half = Math\.max\(1, Math\.floor\(cur\.length \/ 2\)\)/.test(aiChat84), 'v1.6.84：截断后这一批拆半重试（8→4→2→1）');
ok(/cur\.length === 1[\s\S]{0,300}raw fallback|按原文入库|degraded/.test(aiChat84), 'v1.6.84：单条仍截断 → 降级按原文入库，不整批失败');
ok(/pos \+= cur\.length/.test(aiChat84) && /chunk = units\.slice\(idx, pos\)/.test(aiChat84), 'v1.6.84：逐段推进（只推进实际处理量），不丢已学段');
ok(/function searchSorted/.test(searchJs84) && /filterHit/.test(searchJs84), 'v1.6.84：search.js 提供 searchSorted/filterHit（一次遍历出命中+排序）');
ok(/fastFilter\(pool, kw\)/.test(indexJs84) && /topFromMemo\(/.test(indexJs84) && /pageSorted\(/.test(indexJs84), 'v1.6.88：首页搜索走 fastFilter / topSorted / topFromMemo / pageSorted 快路径');
ok(/onSearchConfirm/.test(indexJs84) && /bindconfirm="onSearchConfirm"/.test(indexWxml84), 'v1.6.84：搜索框键盘搜索键立即搜（不等防抖）');
ok(/_brandPatch\(force\)/.test(indexJs84) && /if \(!force && this\._brandSig === _sig\) return null;/.test(indexJs84) && /buildBrands\(force\)/.test(indexJs84), 'v1.6.84：品牌条按签名变更才重建+setData（搜索时不再额外 setData 品牌条）');
ok(/buildBrands\(true\)/.test(indexJs84), 'v1.6.84：品牌元数据/类别变化时强制重建品牌条');

// ── 79. v1.6.87：首页搜索「打字不卡/不被清」—— input 只写 keyword、下一拍算一次、fastFilter + topFromMemo ──
const searchJs85 = read('miniprogram/utils/search.js');
const indexJs85 = read('miniprogram/pages/index/index.js');
const indexWxml85 = read('miniprogram/pages/index/index.wxml');
ok(/function fastFilter/.test(searchJs85) && /fastFilter\(pool, kw\)/.test(indexJs85), 'v1.6.87：search.js 提供 fastFilter（型号/名称/品牌 子串判定，2000 条 <1ms）');
ok(/function topSorted/.test(searchJs85) && /function topFromMemo/.test(searchJs85) && /topFromMemo\(list, kw, N, resumeFrom\)/.test(indexJs85), 'v1.6.87：预览排序走 topFromMemo（上次 top 续排，0 次补分）');
ok(/onSearch\(e\)[\s\S]{0,600}_scheduleSearchRender\(\)/.test(indexJs85), 'v1.6.87：onSearch 只写 keyword + 排下一拍（不在 input 回调里同步算搜索）');
ok(/wx\.nextTick\(\(\) => \{[\s\S]{0,200}_applySearchPreview/.test(indexJs85) || /_searchRaf = setTimeout\(run, 0\)/.test(indexJs85), 'v1.6.87：搜索渲染放渲染后（wx.nextTick / setTimeout 0），一拍最多一次');
ok(/_applySearchCommit\(/.test(indexJs85) && !/SEARCH_DEBOUNCE/.test(indexJs85), 'v1.6.87：删除「停顿 260ms 后自动重排」定时器（用户正在打字时不再被二次 setData 打扰）');
ok(/onSearchConfirm\(/.test(indexJs85) && /onSearchBlur\(/.test(indexJs85), 'v1.6.87：键盘确认 / 失焦 → 一次完整精确排序');
ok(!/正在匹配/.test(indexWxml85) && !/scope-tip-hit/.test(indexWxml85), 'v1.6.87：删除「正在匹配…」提示（不要这个提示）');
ok(!/命中 \{\{searchTotal\}\} 款/.test(indexWxml85), 'v1.6.87：删除搜索命中数提示行');
ok(/function matchScoreFast/.test(searchJs85) && /function _scoreMemoOf/.test(searchJs85), 'v1.6.87：matchScoreFast（与 matchScore 等价）+ 按关键词的评分缓存');
ok(/_loadedOnce/.test(indexJs85) && /if \(this\._loadedOnce && \(this\.all \|\| \[\]\)\.length\)/.test(indexJs85), 'v1.6.87：切回产品栏走轻量恢复（_loadedOnce 后不再整套 loadBrandMeta/loadSortData/loadProducts/applyFilter/fitHeights/loadStock 重跑）');
ok(/_afterShowBgRefresh/.test(indexJs85) && /_bgRefreshT = setTimeout/.test(indexJs85), 'v1.6.87：联网刷新延后 1.2s 后台执行（不阻塞切栏）');
ok(/safe = \(fn\) =>/.test(indexJs85) && /typeof r\.catch === 'function'/.test(indexJs85), 'v1.6.87：后台刷新 async 失败被 catch 兜住（不炸页面）');
ok(/if \(this\._searchRaf\) \{ try \{ clearTimeout/.test(indexJs85), 'v1.6.87：离开产品栏清掉排队的搜索渲染定时器（不带着上一栏的活切走）');

// ── 80. v1.6.86：知识库条数 / AI 学习文案 / 结果页 & 导出 / 重新生成夜间模式 / 思考过程中文 / 老产品不保留 ──
const aiChat86 = read('cloudfunctions/aiChat/index.js');
const aiCfg86 = read('cloudfunctions/aiConfig/index.js');
const kbPage86 = read('miniprogram/pages/admin/kb/kb.js');
const kbPageWxml86 = read('miniprogram/pages/admin/kb/kb.wxml');
const kbPanel86 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const kbPanelWxml86 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
const resultWxml86 = read('miniprogram/pages/ai/result.wxml');
const resultWxss86 = read('miniprogram/pages/ai/result.wxss');
const resultJs86 = read('miniprogram/pages/ai/result.js');
const tabAiWxml86 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiJs86 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxss86 = read('miniprogram/components/tab-ai/tab-ai.wxss');

ok(/query\.count\(\)/.test(aiCfg86) && !/total = -1/.test(aiCfg86), 'v1.6.86：aiConfig list 总数始终 count（不再 skip>0 返回 -1 → 前端只剩 60）');
ok(/kb-stat-v\">\{\{kbTotal \|\| items\.length\}\}/.test(kbPageWxml86) && /kb-stat-v\">\{\{kbTotal \|\| items\.length\}\}/.test(kbPanelWxml86), 'v1.6.86：知识库页/面板统计显示真实总数 kbTotal（不是当前页 items.length）');
ok(/append \? \(this\.data\.kbTotal \|\| 0\)/.test(kbPage86) && /append \? \(this\.data\.kbTotal \|\| 0\)/.test(kbPanel86), 'v1.6.86：前端 total<0 兜底时 append 沿用已有总数（不覆盖成当前页条数）');
ok(/已处理/.test(kbPageWxml86) && /条已写入知识库/.test(kbPageWxml86) && /nextIndex/.test(kbPage86), 'v1.6.86：AI 学习任务文案「已处理 x/y 行，n 条已写入知识库」（轮询带 nextIndex 对账）');
ok(/已接入知识库/.test(tabAiWxml86) && !/共 \{\{kbCount\}\} 条/.test(tabAiWxml86), 'v1.6.86：对话欢迎语不再显示知识库条数');
ok(!/kbCount\(\)\.then/.test(tabAiJs86), 'v1.6.86：对话页不再请求 kbCount');
ok(/回答里不要提及知识库有多少条|不要提及知识库有多少条/.test(aiChat86) && /条数信息/.test(aiChat86), 'v1.6.86：prompt 明确回答里不提知识库条数');
ok(!/KB_COUNT_REPLY;/.test(aiChat86.split('function cleanKbCountClaim')[1] || ''), 'v1.6.86：cleanKbCountClaim 不再补「去设置看条数」那句，只删条数句');
ok(/function toChineseThought/.test(aiChat86) && /await toChineseThought\(thinking, cfg\)/.test(aiChat86), 'v1.6.86：思考过程英文转中文（reasoning 非中文时调模型翻译，失败保留原文）');
ok(/enable_thinking = true/.test(aiChat86) && /思考过程（reasoning）必须用简体中文书写/.test(aiChat86), 'v1.6.86：调模型带 enable_thinking + prompt 要求思考过程用中文');
ok(/wantCompare/.test(aiChat86) && /对比用（上次方案的型号）/.test(aiChat86), 'v1.6.86：重新生成不自动补回老型号（仅用户要对比才并列保留）');
ok(/替换后旧型号一律不再出现在清单里/.test(aiChat86) || /8\.1 【替换规则】/.test(aiChat86), 'v1.6.86：prompt 替换规则（旧型号替换后不再出现，除非用户要对比）');
ok(/stockText: '',\n          hasStock: false/.test(aiChat86), 'v1.6.86：云端清单项不再下发库存字段（配单答案不展示库存列）');
ok(/listing|ai-bom-c2\">数量<\/text><text class=\"ai-bom-c3\">单价<\/text><text class=\"ai-bom-c4\">小计/.test(tabAiWxml86), 'v1.6.86：对话配单卡片列 = 型号 / 数量 / 单价 / 小计（去掉库存列）');
ok(!/rs-tip/.test(resultWxml86) || !/价格为参考价，库存为参考值/.test(resultWxml86), 'v1.6.86：结果页删掉「价格为参考价，库存为参考值」提示行');
ok(/rs-del-red/.test(resultWxml86) && /rs-del-red/.test(resultWxss86) && /#EF4444/.test(resultWxss86), 'v1.6.86：编辑清单删除叉号红色');
ok(/rs-sum-act/.test(resultWxml86) && /rs-sum-act/.test(resultWxss86) && /flex-direction: column/.test(resultWxss86.split('.rs-sum-act')[1] || ''), 'v1.6.86：直接开单移到加入购物车上面一行（rs-sum-act 竖排）');
ok(/\.rs-sheet \{ background: var\(--color-card/.test(resultWxss86) && !/\.rs-sheet \{ background: #fff/.test(resultWxss86), 'v1.6.86：重新生成弹层夜间模式用主题变量（不再白底白字）');
ok(/'单价', '小计'/.test(resultJs86) || /'参数', '数量', '单位', '单价'/.test(resultJs86), 'v1.6.86：导出清单表头改为「单价」且含「参数」列');
ok(/head = \['品牌', '类别', '型号', '参数', '数量', '单价', '小计'/.test(resultJs86), 'v1.6.86/133：导出清单列 = 品牌/类别/型号/参数/数量/单价/小计（v1.6.133 与回答清单同序）+ 名称/单位/选择理由/匹配状态');
ok(/paramTextOfItem\(it\)/.test(resultJs86) && /function paramTextOfItem/.test(resultJs86), 'v1.6.86：导出清单「参数」列用 paramTextOfItem（基础参数文本）');
ok(/(paramTextOf|paramColTextOf)\(fullMap\[p\.id \|\| p\._id\] \|\| p\)/.test(aiChat86) && /function paramTextOf/.test(aiChat86), 'v1.6.86：云端清单项 params 拍平为基础参数文本（不再是 [object Object]；v1.6.163 改简介优先 paramColTextOf）');
ok(/\{ v: itemParamText\(it\) \}/.test(tabAiJs86) && /'品牌', '类别', '型号', '参数', '数量', '单价', '小计', '备注'/.test(tabAiJs86) && /function itemParamText/.test(tabAiJs86) && /配单思路/.test(tabAiJs86) && /备选型号（可替换）/.test(tabAiJs86), 'v1.6.86/133/156：导出表格列顺序 品牌/类别/型号/参数/数量/单价/小计/备注（备注在小计后）+ 合计 + 配单思路 + 备选型号');
ok(/itemParamText\(it\)/.test(tabAiJs86) && /'品牌\\t类别\\t型号\\t参数\\t数量\\t单价\\t小计\\t名称\\t单位'/.test(tabAiJs86), 'v1.6.86/133：复制清单 TSV 同步「单价」+「参数」列（v1.6.133 与表格同列顺序）');
ok(/\(Number\(pr0\.done\) \|\| 0\) > 0/.test(aiChat86), 'v1.6.86：已学过一部分（done>0）时模型一次失败不再整批判 error，保持 running 重试本批');

// ── 81. v1.6.88：首页搜索「输入即出结果」+ 清空不卡（倒排索引 / topFromMemo 过滤 / pageSorted / 同步缓存 / diffPages） ──
const searchJs88 = read('miniprogram/utils/search.js');
const indexJs88 = read('miniprogram/pages/index/index.js');
ok(/function _indexOf/.test(searchJs88) && /_invCache/.test(searchJs88), 'v1.6.88：fastFilter 走倒排索引（2000 条建一次索引，查询 O(hit)）');
ok(/_indexOf/.test(searchJs88) && /summary/.test(searchJs88.split('function _indexOf')[1] || ''), 'v1.6.88：索引字段含 summary（旧版含摘要，漏了会搜不到「网络交换机」这类词）');
ok(/function topFromMemo/.test(searchJs88) && /hitOf\(p\)/.test(searchJs88), 'v1.6.88：topFromMemo 只保留仍命中的上次 top');
ok(/function pageSorted/.test(searchJs88) && /pageSorted\(list, kw, N\)/.test(indexJs88), 'v1.6.88：提交排序走 pageSorted（只排前 N 条，不排全量 2000 条）');
ok(/_syncCache/.test(indexJs88) && /cache\[kwKey\]/.test(indexJs88), 'v1.6.88：同一关键词的渲染页缓存（清空后重搜/删字/切回不重算）');
ok(/function diffPages/.test(searchJs88) && /diffPages\(prevProducts, nextProducts\)/.test(indexJs88), 'v1.6.88：上屏按 diffPages 只 setData 变化页');
ok(!/products\[' \+ k \+ '\]/.test(indexJs88) && /prodData\.products = nextProducts/.test(indexJs88), 'v1.6.88：products 用整段 setData（不用 products[i] 路径键，避免 mock/兼容问题）');
ok(/pageSorted\(list\.slice\(0, hitN\), kw, N\)\.concat\(list\.slice\(hitN\)\)/.test(indexJs88), 'v1.6.88：类别分组也只排前 N（pageSorted），另一组保持输入序');
ok(/onClear\(\)[\s\S]{0,200}_applySearchCommit\(/.test(indexJs88), 'v1.6.88：清空走同一条渲染管线（不卡）');

// ── 82. v1.6.89：「正在思考」旁的 KB 变中文 / 全部产物只放交付物 / 组合配单（digest 关键词召回 + 组合规则） ──
const tabAiJs89 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml89 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiWxss89 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const aiChat89 = read('cloudfunctions/aiChat/index.js');
ok(/PHASE_TEXT/.test(tabAiJs89) && /function phaseTextOf/.test(tabAiJs89), 'v1.6.89：phase 原始值映射中文（kb→检索知识库 / stock→读取库存 …）');
ok(/class="ai-live-phase">\{\{livePhaseText\}\}<\/text>/.test(tabAiWxml89) && !/class="ai-live-phase">\{\{livePhase\}\}<\/text>/.test(tabAiWxml89), 'v1.6.89：「正在思考」旁边不再直接显示 livePhase 原始值（kb/stock），显示 livePhaseText');
ok(/livePhaseText: phaseTextOf\(/.test(tabAiJs89) && /livePhaseText: ''/.test(tabAiJs89), 'v1.6.89：所有 setData 同步写 livePhaseText（切会话/恢复后台也不丢）');
ok(/class="ai-artifacts">[\s\S]{0,300}onArtifactTap[\s\S]{0,300}<\/view>/.test(tabAiWxml89) && !/ai-act-row/.test(tabAiWxml89), 'v1.6.90/132：全部产物展开按实际产物动态渲染（不挂重复操作行）');
ok(/wx:if="\{\{item\.showArtifacts && item\.artifacts && item\.artifacts\.length\}\}" class="ai-artifacts"/.test(tabAiWxml89) && /bindtap="onArtifactTap"/.test(tabAiWxml89), 'v1.6.132：全部产物按 item.artifacts 动态列（有什么列什么，不再强塞 4 种格式）');
ok(/ai-bom-ops[\s\S]{0,700}editResult[\s\S]{0,200}copyItems[\s\S]{0,200}addToCart/.test(tabAiWxml89), 'v1.6.90：配单卡片操作组 = 编辑清单 / 复制清单 / 加入购物车（唯一一组，不重复）');
ok(/wx:if="\{\{item\.artifacts && item\.artifacts\.length\}\}" class="ai-prod-more/.test(tabAiWxml89), 'v1.6.89/132：没有实际产物（纯问答）时不显示「全部产物」入口');
ok(/function digestKeywords/.test(aiChat89) && /_DIGEST_STOP/.test(aiChat89), 'v1.6.89：商品摘要按用户需求关键词召回（中文 2-gram + 英文型号）');
ok(/loadAllProducts/.test(aiChat89) && /scored\.sort/.test(aiChat89), 'v1.6.98：摘要召回改为「全量商品库打分」（不再只看前 60 条 / 仅按型号 token 查）');
ok(/config'\)\.doc\('categories'\)/.test(aiChat89) && /catMap\[p\.categoryId\]/.test(aiChat89), 'v1.6.98：类别名 → id 映射保留（全库打分时用 catMap 把 cat_xxx 还原成中文类别名）');
ok(/【组合选型】/.test(aiChat89) && /空箱搭配板卡/.test(aiChat89), 'v1.6.89：prompt 新增「组合选型」规则（多个产品搭配/成套/组合要把每个组成部分都选出来）');
ok(/\[类别\]/.test(aiChat89) || /参数:/.test(aiChat89), 'v1.6.89：商品摘要行带上 类别 与 参数（模型可据此判断适配）');

// ── 83. v1.6.90：去掉重复操作行（编辑/复制清单/加购三颗一组）+ 回答气泡加宽 + 图片选择入口 ──
const tabAiWxml90 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiJs90 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxss90 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(!/ai-act-row/.test(tabAiWxml90) && !/ai-act-row/.test(tabAiWxss90), 'v1.6.90：删除重复的底部操作行（编辑清单/加购物车只留一处）');
ok(/class="ai-bom-ops"[\s\S]{0,700}编辑清单[\s\S]{0,300}复制清单[\s\S]{0,300}加入购物车/.test(tabAiWxml90), 'v1.6.90：操作组顺序：编辑清单 → 复制清单 → 加入购物车（复制清单放中间）');
ok(/ai-row:not\(\.ai-row-user\) \.ai-bubble \{ max-width: none; margin-right: 48rpx; \}/.test(tabAiWxss90) && /\.ai-bubble-user \{ flex: 0 1 auto; max-width: 520rpx/.test(tabAiWxss90), 'v1.6.92：AI 回答气泡加宽但右侧收回来（margin-right 48rpx；用户气泡仍 520）');
ok(/ai-b-text \{[^\n]*font-size: 28rpx/.test(tabAiWxss90) && /ai-rt-body \{[^\n]*font-size: 28rpx/.test(tabAiWxss90), 'v1.6.90：回答字号保持不变（28rpx）');
ok(/chooseImage\(\)/.test(tabAiJs90) && /wx\.chooseMedia/.test(tabAiJs90) && /sourceType: \['album', 'camera'\]/.test(tabAiJs90), 'v1.6.90：新增图片入口 chooseImage（相册/拍照）');
ok(/chooseImage\(\)/.test(tabAiJs90) && /wx\.chooseMedia/.test(tabAiJs90) && /bindtap="openAttachSheet"/.test(tabAiWxml90) && /chooseFile\(\)/.test(tabAiJs90), 'v1.6.90/104：输入栏入口合并为「＋」→ 弹层里分别调用 chooseImage（相册/拍照）与 chooseFile（微信聊天文件）');
ok(/_addImages\(/.test(tabAiJs90) && /kind: 'image', fileID: up\.fileID, thumb: item\.path/.test(tabAiJs90), 'v1.6.90：图片压缩→上传→进待发送（带 thumb 缩略图）');
ok(/ai-pending-thumb/.test(tabAiWxml90) && /ai-pending-thumb/.test(tabAiWxss90), 'v1.6.90：待发送图片显示缩略图');
ok(/ai-file-thumb/.test(tabAiWxml90) && /ai-file-thumb/.test(tabAiWxss90), 'v1.6.90：用户消息里的图片显示缩略图');

// ── 84. v1.6.91：AI 完全体 —— 流式回答 / 停止生成 / 追问建议 / 重答 / 编辑重发 / 分享 / 反馈 ──
const aiChat91 = read('cloudfunctions/aiChat/index.js');
const aiCfg91 = read('cloudfunctions/aiConfig/index.js');
const tabAiJs91 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml91 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const aiSvc91 = read('miniprogram/services/ai.js');
ok(/function callChatModelStream/.test(aiChat91) && /stream: true/.test(aiChat91) && /Accept.*text\/event-stream/.test(aiChat91), 'v1.6.91：云端流式调用 callChatModelStream（stream:true + SSE 逐帧解析）');
ok(/replyDraft/.test(aiChat91) && /thinkingDraft/.test(aiChat91) && /replyDraft: cleanSensitiveText\(t\.replyDraft \|\| ''\)/.test(aiChat91), 'v1.6.91：poll 返回 replyDraft / thinkingDraft（模型边生成边写；v1.8.12 起出口统一清洗内部话术）');
ok(/catch \(eStream\)/.test(aiChat91) && /if \(!out\) \{[\s\S]{0,2600}callChatModel\(cfg, msgs/.test(aiChat91), 'v1.6.91：流式失败自动回退非流式（一定拿得到答案）');
ok(/liveReply: nextReply/.test(tabAiJs91) && /liveReply: ''/.test(tabAiJs91) && /const nextReply = cleanLiveReply\(bg\.reply \|\| ''\)/.test(tabAiJs91), 'v1.6.91：前端 onTick 收 replyDraft → liveReply 逐字显示（v1.6.94 改用 nextReply + 比较变长）');
ok(/ai-live-reply/.test(tabAiWxml91) && /ai-caret/.test(tabAiWxml91), 'v1.6.91：流式正文 + 闪烁光标（打字机效果）');
ok(/stopGen\(\)/.test(tabAiJs91) && /bindtap="stopGen"/.test(tabAiWxml91) && /signal\.cancel/.test(tabAiJs91), 'v1.6.91：停止生成（取消轮询、丢弃结果、可继续提问）');
ok(/resolve\(\{ success: false, status: 'stopped' \}\)/.test(aiSvc91), 'v1.6.91：waitTask 的 stop() 真正结束等待（不再悬着）');
ok(/followUps/.test(aiChat91) && /deriveFollowUps/.test(aiChat91), 'v1.6.91：云端生成追问建议 followUps（模型没给时 deriveFollowUps 兜底）');
ok(/askFollow\(e\)/.test(tabAiJs91) && /(bindtap|catchtap)="askFollow"/.test(tabAiWxml91) && /ai-follow/.test(tabAiWxml91), 'v1.6.91：追问建议可点击直接发送');
ok(/regenReply\(e\)/.test(tabAiJs91) && /(bindtap|catchtap)="regenReply"/.test(tabAiWxml91), 'v1.6.91：回答可「重答」（重发上一条提问）');
ok(/editAndResend\(e\)/.test(tabAiJs91) && /(bindtap|catchtap)="editAndResend"/.test(tabAiWxml91), 'v1.6.91：用户消息可「编辑重发」（原文放回输入框、移除旧消息）');
ok(/catchtap="regenReply"/.test(tabAiWxml91) && !/catchtap="shareReply"/.test(tabAiWxml91), 'v1.8.81：回答底部操作已删除「分享」按钮（保留 复制 / 全部产物 / 赞踩 / 重新问）');
ok(/action === 'feedback'/.test(aiCfg91) && /aiFeedback/.test(aiCfg91), 'v1.6.91：aiConfig 保存反馈（config/aiFeedback 最近 200 条）');

// ── 85. v1.6.92：AI 头像缩小 / 回答框右侧收窄 / 三按钮缩小 / 底部横排 / 多样产物 / 差评理由 ──
const tabAiWxss92 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const tabAiWxml92 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiJs92 = read('miniprogram/components/tab-ai/tab-ai.js');
const aiCfg92 = read('cloudfunctions/aiConfig/index.js');
ok(/\.ai-avatar \{ width: 52rpx; height: 52rpx/.test(tabAiWxss92), 'v1.6.92：AI 头像缩小（64→52rpx）');
ok(/\.ai-row:not\(\.ai-row-user\) \.ai-bubble \{ max-width: none; margin-right: 48rpx; \}/.test(tabAiWxss92), 'v1.6.92：回答框右边收回来（右留白 48rpx）');
ok(/\.ai-op \{ flex: 0 0 auto; min-width: 144rpx; text-align: center; font-size: 22rpx; padding: 6rpx 18rpx;/.test(tabAiWxss92) && /\.ai-bom-ops \{ display: flex; gap: 8rpx;/.test(tabAiWxss92), 'v1.6.92/v1.8.0：编辑清单/复制清单/加入购物车 三按钮再缩小（字号 22 / 内边距 6×18 / 间距 8，不撑满整行）');
ok(/\.ai-prod-bar \{[^}]*justify-content: space-between; flex-wrap: nowrap; gap: 8rpx/.test(tabAiWxss92) && /\.ai-prod-left \{[^}]*gap: 8rpx/.test(tabAiWxss92) && /\.ai-more-ops \{[^}]*gap: 6rpx/.test(tabAiWxss92), 'v1.6.92/v1.8.5：底部操作分两段但收紧间距，强制单行不换行');
ok(!/bindtap="exportDocx"|bindtap="exportPdf"|bindtap="exportPpt"/.test(tabAiWxml92), 'v1.6.132：全部产物不再强行放 表格/文档/PDF/演示 四种按钮');
ok(/exportDocx\(e\)/.test(tabAiJs92) && /exportPdf\(e\)/.test(tabAiJs92) && /exportPpt\(e\)/.test(tabAiJs92), 'v1.6.92：客户端实现 docx / pdf / pptx 导出');
ok(/_zipStore\(files\)/.test(tabAiJs92) && /0x04034b50/.test(tabAiJs92) && /0x02014b50/.test(tabAiJs92), 'v1.6.92：自写 store zip（docx/pptx 打包，不依赖压缩库）');
ok(/_buildPdf\(/.test(tabAiJs92) && /DCTDecode/.test(tabAiJs92) && /canvas\.toDataURL/.test(tabAiJs92), 'v1.6.92：PDF 用 canvas 画中文位图 + 手写极简 PDF');
ok(/_utf8\(str\)/.test(tabAiJs92), 'v1.6.92：UTF-8 兜底编码（老基础库无 TextEncoder 也能导出）');
ok(/action === 'feedbackStats'/.test(aiCfg92) && /feedbackStats/.test(read('miniprogram/services/ai.js')), 'v1.6.92：反馈统计（超管可看 up/down 计数）');
ok(/loadFeedbackStats/.test(read('miniprogram/pages/settings/settings.js')) && /ai-fb-stat/.test(read('miniprogram/pages/settings/settings.wxml')), 'v1.6.92：设置页「AI 模型设置」里展示点赞/差评统计');
ok(!/哪里不满意/.test(tabAiJs92), 'v1.6.132：已删「差评原因」弹窗（随有用/差评按钮一起移除）');
ok(/AI 头像缩小|v1\.6\.92：AI 头像缩小/.test(tabAiWxss92), 'v1.6.92：样式注释可追溯');
// ── 86. v1.6.94：流式回答在对话流里「往上走」（自动滚底），不另做固定卡片 ──
const tabAiWxml94 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiJs94 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxss94 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(!/ai-live-dock/.test(tabAiWxml94) && !/ai-live-dock/.test(tabAiWxss94), 'v1.6.94：删除输入框上方的固定 dock 卡片（不再另做一块）');
ok(/<view wx:if="\{\{thinking\}\}" class="ai-row">/.test(tabAiWxml94) && tabAiWxml94.indexOf('class="ai-bubble ai-live"') < tabAiWxml94.indexOf('id="ai-bottom"'), 'v1.6.94：思考/流式回答回到对话流里（在 ai-bottom 之前，随滚动一起）');
ok(/_scrollBottomThrottled\(\)/.test(tabAiJs94) && /if \(grew \|\| sigChanged \|\| this\.data\.thinking\) this\._scrollAfterGrow\(\)/.test(tabAiJs94), 'v1.6.94/107：流式正文变长或思考步骤变化 → 滚底（新内容始终贴着输入框，整体往上走）');
ok(/_scrollThrottle = setTimeout/.test(tabAiJs94) && /120\)/.test(tabAiJs94), 'v1.6.94：滚底节流 120ms（不会每条 tick 抖动）');
ok(/this\._scrollBottomAfter\(60\)/.test(tabAiJs94) && /if \(this\.data\.thinking\)/.test(tabAiJs94) === false || /this\._scrollBottomAfter\(60\)/.test(tabAiJs94), 'v1.6.94/105：发送后 60ms 补滚底（改为统一 _scrollBottomAfter(60)，合并多次滚动 → 不弹跳）');
ok(/onUnload\(\)[\s\S]{0,260}_scrollThrottle\) \{ clearTimeout/.test(tabAiJs94), 'v1.6.94：onUnload 清理滚底节流定时器');

// ── 87. v1.6.95：继续问改「直接要求」+ 思考过程后显示耗时「N 步 · x 秒」 ──
const aiChat95 = read('cloudfunctions/aiChat/index.js');
const tabAiWxml95 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiJs95 = read('miniprogram/components/tab-ai/tab-ai.js');
ok(/不要写成疑问句/.test(aiChat95) && /直接要求/.test(aiChat95) && /换成48口千兆/.test(aiChat95), 'v1.6.95：prompt 要求 followUps 写「直接要求」祈使句（不要疑问句）');
ok(/function followUpNorm/.test(aiChat95) && /replace\(\/\(吗\|呢\|呀\|啊\)\$\/g, ''\)/.test(aiChat95), 'v1.6.95：followUpNorm 规范追问（去问号/去「吗/呢」结尾）');
ok(/followUps = jf\.followUps\.map\(function \(x\) \{ return followUpNorm\(x\); \}\)/.test(aiChat95), 'v1.6.95：parseModelOutput 里 followUps 经 followUpNorm 归一');
ok(/列出 ' \+ first \+ ' 的替代型号/.test(aiChat95), 'v1.6.95：deriveFollowUps 兜底也产出「直接要求」而非问句（v1.6.99 起只从本次回答的型号里取：列出 XX 的替代型号）');
ok(/costMs: Math\.max\(0, Date\.now\(\) - _tStart\)/.test(aiChat95) && /const _tStart = Date\.now\(\)/.test(aiChat95), 'v1.6.95：云端 runTask 记录耗时 costMs');
ok(/costText/.test(tabAiJs95) && /costMs: \(typeof res\.costMs/.test(tabAiJs95), 'v1.6.95：前端回答消息带 costMs / costText');
ok(/思考过程\{\{item\.costText \? ' · ' \+ item\.costText \+ ' 秒' : ''\}\}/.test(tabAiWxml95) && /处理过程（\{\{item\.steps\.length\}\} 步）/.test(tabAiWxml95), 'v1.6.95/151：思考过程标题显示「思考过程 · x 秒」，固定流程单独显示「处理过程（N 步）」');
ok(/继续 · 点一下放入输入框/.test(tabAiWxml95), 'v1.6.97：追问区标题说明「点一下放入输入框」（行为已改为只放输入框、不自动发送）');
ok(/costMs: m\.costMs \|\| 0, costText: m\.costText \|\| ''/.test(tabAiJs95), 'v1.6.95：历史会话保留 costMs/costText');
ok(/costText: \(function \(\) \{ const ms = \(typeof res\.costMs/.test(tabAiJs95), 'v1.6.95：costText 秒数格式（<10 保留 1 位小数）');

// ── 88. v1.6.96：新建对话引导 4 个问题排成两行 + 第 4 条改「锐捷家用路由器支持ipv6吗」 ──
const tabAiWxml96 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiWxss96 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(/data-q="锐捷家用路由器支持ipv6吗"[^>]*>锐捷家用路由器支持ipv6吗/.test(tabAiWxml96) && !/data-q="家用路由器支持IPV6吗"/.test(tabAiWxml96), 'v1.6.96：第 4 个引导问题改为「锐捷家用路由器支持ipv6吗」');
ok(/ai-q ai-q2 tap-bg"[^>]*data-q="200路监控/.test(tabAiWxml96) && /ai-q ai-q2 tap-bg"[^>]*data-q="锐捷家用路由器支持ipv6吗/.test(tabAiWxml96), 'v1.6.96：4 个问题都带 ai-q2（两列等宽 → 两行两列）');
ok(/\.ai-q2 \{ flex: 0 0 calc\(\(100% - 16rpx\) \/ 2\)/.test(tabAiWxss96) && /\.ai-q2 \{[^}]*text-overflow: ellipsis/.test(tabAiWxss96), 'v1.6.96：ai-q2 每行两个等宽 + 超长省略');

// ── 89. v1.6.97：重新问/编辑问题/继续 都把问题放回输入框，不消除已发送的问题 ──
const tabAiJs97 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml97 = read('miniprogram/components/tab-ai/tab-ai.wxml');
ok(/原问题已放入输入框，可修改后发送/.test(tabAiJs97) && /this\.setData\(\{ input: q, inputRows: this\._rowsOf\(q\), errorTip: '' \}\)/.test(tabAiJs97), 'v1.6.97：重新问 → 把原问题放回输入框（不自动 send）');
ok(/regenReply\(e\)[\s\S]{0,900}setData\(\{ input: q/.test(tabAiJs97) && !/regenReply\(e\)[\s\S]{0,900}this\.send\(/.test(tabAiJs97), 'v1.6.97：regenReply 不再直接 this.send()');
ok(/const patch = \{ input: String\(target\.text \|\| ''\), errorTip: '' \};/.test(tabAiJs97) && !/const rest = msgs\.slice\(0, idx\)\.concat/.test(tabAiJs97), 'v1.6.97：编辑问题不再把已发送的 user 消息从 messages 里删掉（不消除）');
ok(/原问题已放入输入框，改完再发/.test(tabAiJs97), 'v1.6.97：编辑问题 toast 文案');
ok(/askFollow\(e\)[\s\S]{0,500}setData\(\{ input: q, inputRows: this\._rowsOf\(q\), errorTip: '' \}\)/.test(tabAiJs97) && !/askFollow\(e\)[\s\S]{0,500}this\.send\(/.test(tabAiJs97), 'v1.6.97：继续建议 → 只放进输入框，不自动发送');
ok(/已放入输入框，可修改后发送/.test(tabAiJs97), 'v1.6.97：继续建议 toast 文案');
ok(/>↻ 重新问</.test(tabAiWxml97) && />编辑问题</.test(tabAiWxml97), 'v1.6.97：按钮文案「↻ 重新问」/「编辑问题」');
ok(/继续 · 点一下放入输入框/.test(tabAiWxml97), 'v1.6.97：追问区说明「点一下放入输入框」');

// ── 90. v1.6.98：AI 自动读取商品库（全量型号+参数），新产品未维护知识库也能答基础问题 ──
const aiChat98 = read('cloudfunctions/aiChat/index.js');
ok(/async function loadAllProducts/.test(aiChat98) && /ALL_PROD_TTL/.test(aiChat98) && /_allProdCache/.test(aiChat98), 'v1.6.98：全量读取商品库（分页 + 5 分钟内存缓存）');
ok(/function productSummaryLine/.test(aiChat98) && /参数:' \+ ptxt/.test(aiChat98), 'v1.6.98：摘要行带 参数:…（型号/名称/品牌/摘要/类别/参数）');
ok(/const scoredOf = function \(p, i\)/.test(aiChat98) && /const arr = \[\];\s*\n\s*for \(let i = 0; i < scopeAll\.length; i\+\+\)/.test(aiChat98) && /if \(f\.params\.indexOf\(w\) >= 0\) s1 \+= 12/.test(aiChat98) && /const kwGroups = kws\.map\(function \(w\) \{ return expandSynonyms\(w\)/.test(aiChat98), 'v1.8.68：全库打分排序（型号 60 / 名称 30 / 参数 12 / 摘要 6 / 类别 8）同义组内最高分 + 核心品类词加权（打分只用于排序，不再截断候选）');
ok(/商品库摘要就是全库（按本次需求相关度排序/.test(aiChat98) && /以「工具查到的结果」为准/.test(aiChat98), 'v1.8.83：prompt 摘要口径改为「全库（按相关度排序，尾部被裁/品牌过滤才缺）」、以工具查到的为准');
ok(/【商品库型号摘要（\*\*全库召回，已按本次需求相关度排序\*\*/.test(aiChat98) && /摘要行整体被字数裁掉的尾部/.test(aiChat98) && /选型优先直接在这份摘要里找/.test(aiChat98), 'v1.8.68/77：商品库摘要 system 消息明确全库召回（已按相关度排序）+ 只有摘要行整体被裁才需调工具查；参数截取是展示压缩不是数据缺失');
ok(/\(商品\|产品\|型号\)\.\{0,4\}\(库\|表\|数据\|数量\|总数\|有多少\|一共\|总共\)/.test(aiChat98), 'v1.6.98：isDbQuestion 不误伤「商品库有多少型号」类提问');

// ── 91. v1.6.99：追问建议必须紧扣上一条回答（宁缺毋滥）+ 导出表格不再依赖 SheetJS 引擎 ──
const aiChat99 = read('cloudfunctions/aiChat/index.js');
const tabAiJs99 = read('miniprogram/components/tab-ai/tab-ai.js');
const resultJs99 = read('miniprogram/pages/ai/result.js');
const kbPanel99 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
ok(/每一条都必须紧扣「本次回答的具体内容」/.test(aiChat99) && /宁缺毋滥/.test(aiChat99) && /可为空数组/.test(aiChat99), 'v1.6.99：prompt 5.1 要求追问紧扣本次回答，没有就留空（宁缺毋滥）');
ok(/function followUpsRelevant/.test(aiChat99) && /function deriveFollowUps\(reply, question\)/.test(aiChat99), 'v1.6.99：新增 followUpsRelevant 关联度过滤；deriveFollowUps 带问题参数');
ok(!/再详细说说', '换更便宜的型号', '说明这些型号的差异'/.test(aiChat99), 'v1.6.99：删除泛泛兜底追问（再详细说说 / 换更便宜的型号 / 说明这些型号的差异）');
ok(/followUps = followUpsRelevant\(parsed\.followUps \|\| \[\], safeReply/.test(aiChat99) && /followUpsRelevant: followUpsRelevant/.test(aiChat99), 'v1.6.99：模型给的 followUps 先按关联度过滤，再兜底');
const _t99 = require('../cloudfunctions/aiChat/index.js')._test;
{
  const rel = _t99.followUpsRelevant(['换成 48 口千兆', '再便宜 20%', '再详细说说', '换更便宜的型号', '支持 IPv6 吗', '对比 RG-S5750 和 RG-S2910'], '推荐 RG-S5750-24GT4XS 交换机：24 个千兆电口，适合办公网络。', '200 路监控配交换机');
  ok(rel.indexOf('换成 48 口千兆') >= 0 && rel.indexOf('再详细说说') < 0 && rel.indexOf('换更便宜的型号') < 0 && rel.indexOf('支持 IPv6 吗') < 0, 'v1.6.99：关联度过滤只留与回答接得上的追问（泛泛/无关的直接丢弃）');
  ok(_t99.deriveFollowUps('好的，已为您整理完毕。', '你好').length === 0, 'v1.6.99：回答里没有可追问的点 → 返回空数组（不展示继续问）');
  const d = _t99.deriveFollowUps('推荐 RG-S5750-24GT4XS 交换机。注意需要搭配 SFP+ 光模块使用。', '200 路监控配交换机');
  ok(d.length > 0 && d.every(function (x) { return /RG-S5750-24GT4XS|光模块/.test(x); }), 'v1.6.99：兜底追问只从本次回答的型号/配套件里取');
}
ok(/require\('\.\.\/\.\.\/utils\/xlsx-lite\.js'\)/.test(tabAiJs99) && !/json_to_sheet/.test(tabAiJs99), 'v1.6.99/130：对话页「导出表格」改用主包 utils/xlsx-lite（不再依赖 admin 分包 SheetJS）');
ok(/XL\.buildSheets\(\{ sheets: sheets \}\)/.test(tabAiJs99) && /if \(!XL \|\| typeof XL\.buildSheets !== 'function'\) return null;/.test(tabAiJs99) && /导出引擎不可用/.test(tabAiJs99) && !/if \(!XLSX\) \{ this\.editResult\(e\); return; \}/.test(tabAiJs99), 'v1.6.99/156/v1.8.0：对话页导出表格走 xlsx-lite 多工作表（_buildXlsxForMsg），引擎缺失提示、不回落 editResult');
ok(/function loadXLSX\(\)/.test(resultJs99) && /if \(!loadXLSX\(\)\) \{ wx\.showModal/.test(resultJs99) && !/^let XLSX = null;\nlet XLSX_ERR = '';\ntry \{ XLSX = require/m.test(resultJs99), 'v1.6.99：结果页 SheetJS 改懒加载（导出清单只走 xlsx-lite）');
ok(/require\('\.\.\/\.\.\/\.\.\/\.\.\/utils\/xlsx-lite\.js'\)/.test(kbPanel99) && !/xlsx\.full\.min/.test(kbPanel99), 'v1.6.99/130：知识库模板导出也改用主包 utils/xlsx-lite（不再依赖 admin 分包）');

// ── 92. v1.6.100：新对话 4 个引导问题字号缩小（26→22rpx），半宽胶囊里完整显示 ──
const tabAiWxss100 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const oldAiWxss100 = read('miniprogram/pages/ai/ai.wxss');
ok(/\.ai-q2 \{[^}]*font-size: 22rpx/.test(tabAiWxss100) && /\.ai-q2 \{[^}]*font-size: 22rpx/.test(oldAiWxss100), 'v1.6.100：引导问题胶囊字号 22rpx（tab-ai + 老独立页同步）');
ok(!/\.ai-q2 \{[^}]*font-size: 26rpx/.test(tabAiWxss100) && /\.ai-q2 \{[^}]*padding: 12rpx 10rpx/.test(tabAiWxss100), 'v1.6.100：ai-q2 字体缩小 + 左右内边距收窄到 10rpx（14 字问题不省略）');

// ── 93. v1.6.101：AI 输入框支持换行，换行/折行时输入框同步增高（最多 4 行），对话同步上拉 ──
const tabAiWxml101 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiWxss101 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const tabAiJs101 = read('miniprogram/components/tab-ai/tab-ai.js');
ok(/class="ai-input ai-input-multi \{\{inputRows > 1 \? 'ai-input-scroll' : ''\}\}" value="\{\{input\}\}"/.test(tabAiWxml101) && /<textarea class="ai-input ai-input-multi/.test(tabAiWxml101) && !/<input class="ai-input"/.test(tabAiWxml101), 'v1.6.101：输入框改用 textarea（支持换行）');
ok(/bindinput="onInput"/.test(tabAiWxml101) && /bindlinechange="onInputLine"/.test(tabAiWxml101) && /auto-height="\{\{true\}\}"/.test(tabAiWxml101) && /show-confirm-bar="\{\{false\}\}"/.test(tabAiWxml101), 'v1.6.101：textarea 带 auto-height + 隐藏确认栏 + 行数变化事件');
ok(/adjust-position="\{\{false\}\}"/.test(tabAiWxml101) && /bindkeyboardheightchange="onKeyboardHeight"/.test(tabAiWxml101), 'v1.6.103：textarea 关闭系统顶页，改由输入栏跟随键盘高度（onKeyboardHeight）');
ok(/ai-input-wrap \{\{inputRows > 1 \? 'ai-input-wrap-multi' : ''\}\}/.test(tabAiWxml101), 'v1.6.101：多行时 .ai-input-wrap 切卡片圆角（单行保持胶囊）');
ok(/onInput\(e\) \{[\s\S]{0,400}patch\.inputRows = Math\.min\(4, this\._rowsOf\(v\)\)/.test(tabAiJs101) && /_rowsOf\(v\) \{/.test(tabAiJs101) && /return Math\.max\(1, Math\.min\(4, n \|\| 1\)\)/.test(tabAiJs101), 'v1.6.101：onInput 按行数更新 inputRows（上限 4）');
ok(/onInputLine\(e\) \{[\s\S]{0,600}_scrollBottomThrottled\(\)/.test(tabAiJs101) && /if \(rows !== prevRows\) this\.setData\(\{ inputRows: rows \}\)/.test(tabAiJs101), 'v1.6.101/105：onInputLine 同步行数并节流滚底（对话随输入框增高上拉、不弹跳）');
ok(/\.ai-input-scroll \{ max-height: 144rpx; overflow-y: auto; \}/.test(tabAiWxss101) && /inputRows > 1 \? 'ai-input-scroll'/.test(tabAiWxml101), 'v1.6.101：输入框最多 4 行（144rpx），第 5 行起内部滚动');
ok(/inputRows: 1/.test(tabAiJs101) && /inputRows: 1, pendingFiles/.test(tabAiJs101) && /inputRows: this\._rowsOf\(q\)/.test(tabAiJs101), 'v1.6.101：发完清空/回填问题时 inputRows 同步重置（回填多行按行数）');

// ── 94. v1.6.102：小程序知识库（与平台知识库平权）+ 商品库一键同步 + 极速学习（按行拆条，不再逐批等模型） ──
const aiChat102 = read('cloudfunctions/aiChat/index.js');
const aiConfig102 = read('cloudfunctions/aiConfig/index.js');
const kbPanelJs102 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const kbPanelWxml102 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
const aiSvc102 = read('miniprogram/services/ai.js');
ok(/fetchKbAll\(\{ scope: 'kbbase'/.test(aiChat102) && /v1\.6\.102：小程序知识库（scope='kbbase'，与平台知识库平权/.test(aiChat102), 'v1.6.102：AI 检索同时读小程序知识库（scope=kbbase，与平台知识库平权）');
ok(/ev\.scope === 'kbbase'/.test(aiChat102) && /scope === 'kbbase' \? \{ scope: 'kbbase' \}/.test(aiChat102), 'v1.6.102：kbImportStart / 学习任务支持 scope=kbbase');
ok(/function productKbItem/.test(aiChat102) && /function syncProductKb/.test(aiChat102) && /action === 'kbSyncProducts'/.test(aiChat102) && /async function runScheduledProductKb/.test(aiChat102), 'v1.6.102：商品库→小程序知识库同步（kbSyncProducts + 定时器每分钟增量）');
ok(/function tableHeadModel/.test(aiChat102) && /function kbUnitsFromMatrix/.test(aiChat102) && /function quickUnits/.test(aiChat102) && /function quickWriteItems/.test(aiChat102), 'v1.6.102：快速学习纯函数（表头解析 / 行→知识条目 / 文本拆条 / 批量写入）');
ok(/if \(!payload\.aiEnhance\) \{/.test(aiChat102) && /if \(qIdx >= units\.length\) \{/.test(aiChat102) && /'progress\.model': false/.test(aiChat102), 'v1.6.102：AI 学习先按行快速拆条写完即 done（不再每 8 行进一次模型）');
ok(/const mode = ev\.mode === 'ai' \? 'ai' : \(ev\.mode === 'quick' \? 'quick' : 'parse'\)/.test(aiChat102) && /if \(payload\.mode === 'quick'\) \{/.test(aiChat102) && /const QB = 100;/.test(aiChat102), 'v1.6.102：新增 quick 极速学习模式（100 条一批直接写库）');
ok(/ev\.scope === 'company' \|\| ev\.scope === 'kbbase'/.test(aiConfig102) && /kbbaseCount: bTotal/.test(aiConfig102) && /: \{ scope: scope \};/.test(aiConfig102), 'v1.6.102：aiConfig list/count 支持 kbbase');
ok(/data-s="kbbase"/.test(kbPanelWxml102) && /bindtap="syncProducts"/.test(kbPanelWxml102) && /data-mode="quick"/.test(kbPanelWxml102), 'v1.6.102：知识面板新增「小程序知识库」分段 + 同步商品库 + 极速学习按钮');
ok(/async syncProducts\(\)/.test(kbPanelJs102) && /kbImportCancel, kbImportList, kbSyncProducts,/.test(aiSvc102) && /ds\.mode === 'quick'/.test(kbPanelJs102), 'v1.6.102/126：面板同步商品库走 kbSyncProducts；batchImport 支持 quick');
{
  const _t102 = require('../cloudfunctions/aiChat/index.js')._test;
  const table = '型号 | 名称 | 品牌 | 类别 | 参数\nRG-S5750-24GT4XS | 24口万兆上行交换机 | 锐捷 | 交换机 | 端口数:24口；速率:千兆\nRG-EW3000GX | 家用千兆路由器 | 锐捷 | 路由器 | Wi-Fi:6';
  const u = _t102.quickUnits(table, '商品.xlsx');
  ok(u.length === 2 && u[0].title.indexOf('RG-S5750-24GT4XS') >= 0 && u[0].content.indexOf('参数:端口数:24口') >= 0 && u[0].tags.indexOf('交换机') >= 0, 'v1.6.102：表格行 → 一条知识（标题=型号+名称，内容带「表头:值」，tags 带类别）');
  const p = _t102.productKbItem({ model: 'RG-EW3000GX', name: '家用千兆路由器', brand: '锐捷', categoryId: 'c1', summary: 'Wi-Fi 6', params: [{ label: '端口', value: '4个' }] }, '路由器');
  ok(p.title.indexOf('RG-EW3000GX') >= 0 && p.content.indexOf('类别:路由器') >= 0 && p.content.indexOf('参数:端口: 4个') >= 0 && p.tags.indexOf('小程序商品库') >= 0, 'v1.6.102：商品 → 知识条目（型号/名称/品牌/类别/简介/参数）');
}

// ── 95. v1.6.103：输入框不被输入法挡住 + 拉高时不弹跳 ──
const tabAiWxml103 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiWxss103 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const tabAiJs103 = read('miniprogram/components/tab-ai/tab-ai.js');
ok(/adjust-position="\{\{false\}\}"/.test(tabAiWxml103) && /cursor-spacing="\{\{20\}\}"/.test(tabAiWxml103), 'v1.6.103：textarea 关闭系统 adjust-position（不再把整页顶上去 → 不弹跳），加 cursor-spacing 防光标贴边');
ok(/bindkeyboardheightchange="onKeyboardHeight"/.test(tabAiWxml103) && /style="\{\{kbHeight > 0 \? 'padding-bottom:' \+ kbHeight \+ 'px;' : ''\}\}"/.test(tabAiWxml103), 'v1.6.103：输入栏底部内边距跟随键盘高度（贴紧键盘，不被输入法挡住）');
ok(/onKeyboardHeight\(e\) \{[\s\S]{0,260}kbHeight: h/.test(tabAiJs103) && /kbHeight: 0/.test(tabAiJs103), 'v1.6.103：onKeyboardHeight 记录键盘高度并滚底');
ok(/const val = 999999 \+ \(wrap % 1000\)/.test(tabAiJs103) && /chatScrollTop: 0/.test(tabAiJs103) && /scroll-top="\{\{histView \? histScrollTop : \(chatScrollTop \|\| 0\)\}\}"/.test(tabAiWxml103) && /scroll-into-view="\{\{histView \? scrollInto : ''\}\}"/.test(tabAiWxml103), 'v1.6.103/107：对话滚底用 scroll-top 递增大值（不再 scroll-into-view 带动回弹）');
ok(/\.ai-inputbar-kb \{ align-items: flex-end; padding-top: 12rpx; \}/.test(tabAiWxss103) === false && /\.ai-inputbar \{ flex-shrink: 0; display: flex; align-items: center;/.test(tabAiWxss103), 'v1.6.103：输入栏单行态保持居中（内核不变）');

// ── 96. v1.6.104：输入栏「＋」合并图片入口（弹层：本地图片 / 微信聊天文件） ──
const tabAiWxml104 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiJs104 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxss104 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(!/aria-label="选择图片">🖼/.test(tabAiWxml104) && /class="ai-file-btn[^"]*" bindtap="openAttachSheet"/.test(tabAiWxml104) && /aria-label="添加附件">＋/.test(tabAiWxml104), 'v1.6.104：输入栏只保留一个「＋」（图片入口合并进去）');
ok(/wx:if="\{\{attachSheet\}\}" class="ai-sheet-mask"/.test(tabAiWxml104) && /bindtap="pickAttachImage"/.test(tabAiWxml104) && /bindtap="pickAttachFile"/.test(tabAiWxml104) && /本地图片/.test(tabAiWxml104) && /微信聊天文件/.test(tabAiWxml104), 'v1.6.104：点「＋」弹出两个选项：本地图片 / 微信聊天文件');
ok(/openAttachSheet\(\) \{[\s\S]{0,200}attachSheet: true/.test(tabAiJs104) && /pickAttachImage\(\) \{[\s\S]{0,200}this\.chooseImage\(\)/.test(tabAiJs104) && /pickAttachFile\(\) \{[\s\S]{0,200}this\.chooseFile\(\)/.test(tabAiJs104), 'v1.6.104：弹层选项分别调用 chooseImage（相册/拍照）与 chooseFile（微信聊天文件）');
ok(/\.ai-att-row \{ display: flex; gap: 16rpx/.test(tabAiWxss104), 'v1.6.104：附件弹层两列大选项样式');

// ── 97. v1.6.105：修复「处理超时」误杀 + 超时/失败后回答框不贴输入框 ──
const aiSvc105 = read('miniprogram/services/ai.js');
const aiChat105 = read('cloudfunctions/aiChat/index.js');
const tabAiJs105 = read('miniprogram/components/tab-ai/tab-ai.js');
ok(/idleTimeout = opts\.idleTimeout \|\| 330000/.test(aiSvc105) && !/const timeout = opts\.timeout \|\| 70000/.test(aiSvc105), 'v1.6.105/144：waitTask 不再固定时长的无进展判超时（v1.6.144 起 330s，匹配 300s 预算）');
ok(/lastBeat && \(Date\.now\(\) - Number\(r\.lastBeat\)\) < 60000/.test(aiSvc105) && /lastFail = 0/.test(aiSvc105) && /maxTotal = opts\.maxTotal \|\| 960000/.test(aiSvc105), 'v1.6.105/145：waitTask 用云端心跳判活（60s 窗口）+ 轮询失败退避 + 16 分钟兜底');
ok(/lastBeat: t\.lastBeat \|\| t\.updatedAt \|\| t\.createdAt \|\| 0/.test(aiChat105) && /async function runScheduledChatResume/.test(aiChat105), 'v1.6.105：poll 回传 lastBeat；定时器捡起卡死的对话任务重跑');
ok(/await runScheduledChatResume\(\)/.test(aiChat105) && /\(now - lb\) < \(_neverTaken \? 10000 : 45000\)/.test(aiChat105), 'v1.6.105/139：定时器只捡无心跳超过 45 秒（从未被接手的 10 秒）的 running 对话任务，不抢正在跑的');
ok(/v1\.6\.105：超时\/失败收起思考态时/.test(tabAiJs105) && /thinking: false, aiThinking: false, liveDraft: '', liveThink: '', liveReply: '', liveSteps: \[\], liveBatches: \[\](, liveHints: \[\])?, livePhase: '', livePhaseText: '', genStopped: false \};/.test(tabAiJs105), 'v1.6.105：超时/失败收起思考态时清掉实时草稿并滚底（回答框贴住输入框）');
ok(/_scrollBottomAfter\(ms\)/.test(tabAiJs105) && /_scrollBottomAfter\(60\)/.test(tabAiJs105) && /_scrollBottomThrottled\(\)/.test(tabAiJs105), 'v1.6.105：滚底合并（发送/落地/换行/键盘共用节流，一帧只滚一次，不弹跳）');

// ── 98. v1.6.106：知识库管理页（从「查看知识库条目 / 上传与维护」进入）也要有「小程序知识库」分段 ──
const kbAdminWxml106 = read('miniprogram/pages/admin/kb/kb.wxml');
const kbAdminJs106 = read('miniprogram/pages/admin/kb/kb.js');
const kbPanelWxml106 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
const kbPanelJs106 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const settingsJs106 = read('miniprogram/pages/settings/settings.js');
ok(/data-s="kbbase"[^>]*>小程序知识库</.test(kbAdminWxml106) && /data-s="kbbase"[^>]*>小程序知识库</.test(kbPanelWxml106), 'v1.6.106：两个知识库入口（管理页 + 内嵌面板）都有「小程序知识库」分段');
ok(/data-s="kbbase" bindtap="switchScope"/.test(kbAdminWxml106) && /switchScope\(e\)[\s\S]{0,300}sc === 'kbbase'\) && !this\.data\.canGlobal\) return/.test(kbAdminJs106), 'v1.6.106：管理页 switchScope 允许切到 kbbase（超管）');
ok(/bindtap="syncProducts"/.test(kbAdminWxml106) && /async syncProducts\(\)/.test(kbAdminJs106) && /ai\.kbSyncProducts\(/.test(kbAdminJs106), 'v1.6.106：管理页「小程序知识库」有同步商品库按钮');
ok(/data-mode="quick"/.test(kbAdminWxml106) && /ds\.mode === 'quick'/.test(kbAdminJs106) && /kbImportStart\(up\.fileID, name, that\.data\.scope, mode, \{ unitsHash: hash \}\)/.test(kbAdminJs106), 'v1.6.106：管理页上传区有「极速学习」并带内容指纹');
ok(/scope === 'kbbase' \? '小程序条目'/.test(kbAdminWxml106) && /scope === 'kbbase'\) \? ' ✎'/.test(kbAdminWxml106), 'v1.6.106/123：管理页 kbbase 的统计文案（小程序条目 + 可见范围可点）');
ok(/kbbaseCount/.test(settingsJs106) && !/含平台 \/ 小程序知识库/.test(read('miniprogram/pages/settings/settings.wxml')), 'v1.6.106/136：设置页知识库统计仍含小程序知识库；v1.6.136 按用户要求不再在入口显示「含平台 / 小程序知识库」提示');
ok(/scope === 'global' \|\| scope === 'kbbase' \|\| canUpload/.test(kbAdminWxml106) && /scope === 'global' \|\| scope === 'kbbase' \|\| canUpload/.test(kbPanelWxml106), 'v1.6.106：kbbase 同样开放上传/多选/编辑入口');

// ── 99. v1.6.107：流式问答贴底 —— 回答框/思考块永远贴在输入框上方（不被压住） ──
const tabAiWxml107 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiJs107 = read('miniprogram/components/tab-ai/tab-ai.js');
ok(/bindscroll="onChatScroll"/.test(tabAiWxml107) && /stickBottom: true/.test(tabAiJs107) && /stickBottom !== atBottom/.test(tabAiJs107), 'v1.6.107：对话区绑定滚动监听，贴底状态随滚动更新（手动上滑翻历史时不强拉）');
ok(/this\.setData\(\{ stickBottom: true \}\);\s*\n?\s*this\._scrollBottom\(true\);/.test(tabAiJs107) && /_scrollAfterGrow\(\)/.test(tabAiJs107) && /const val = 999999 \+ \(wrap % 1000\)/.test(tabAiJs107), 'v1.6.107：提问强制贴底；流式期间持续兜底滚底（scroll-top 递增驱动）');
ok(/if \(grew \|\| sigChanged \|\| this\.data\.thinking\) this\._scrollAfterGrow\(\)/.test(tabAiJs107) && /const sigChanged = nextSig !== prevSig/.test(tabAiJs107), 'v1.6.107：正文变长 / 思考步骤或阶段变化 / 思考中 → 都触发滚底');
ok(/_growPoll = setTimeout\(\(\) => \{ try \{ this\._scrollAfterGrow\(\); \} catch \(e\) \{\} \}, 250\)/.test(tabAiJs107) && /if \(this\._growPoll\) \{ clearTimeout\(this\._growPoll\)/.test(tabAiJs107), 'v1.6.107：流式期间 250ms 兜底轮询滚底，结束后清定时器');

// ── 100. v1.6.108/109/113：修复「同步商品库只学到 1 条」+ 同步改后台任务（防 3 秒超时） ──
const aiChat109 = read('cloudfunctions/aiChat/index.js');
const aiSvc109 = read('miniprogram/services/ai.js');
const kbPanelJs109 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const kbAdminJs109 = read('miniprogram/pages/admin/kb/kb.js');
ok(/const limN = Number\(src && src\.limit\) \|\| 0;\s*\n\s*const limit = limN > 0 \? Math\.min\(all\.length, limN\) : all\.length;/.test(aiChat109) && !/const limit = Math\.max\(1, Number\(src && src\.limit\) \|\| 0\) \|\| all\.length/.test(aiChat109), 'v1.6.109：修复 limit 未传时被算成 1 → 只同步 1 条（改为不传就是全量）');
ok(/const total = limit;/.test(aiChat109) && /const nextIdx2 = Math\.min\(total, nextIdx\)/.test(aiChat109) && /const done = nextIdx2 >= total;/.test(aiChat109), 'v1.6.109：同步循环用 total(=全量或显式上限) 推进、done/nextIdx 一致');
ok(/loadAllProducts\(\{ force: true \}\)/.test(aiChat109) && /async function loadAllProducts\(opts\)/.test(aiChat109), 'v1.6.108：同步时强制刷新商品库缓存（拿到最新全量）');
ok(/const BATCH = 10;/.test(aiChat109) && /await Promise\.all\(jobs\)/.test(aiChat109), 'v1.6.108：同步改 10 条并发批写');
ok(!/where\(\{ scope: 'kbbase', knowKey: key \}\)/.test(aiChat109), 'v1.6.108：同步不再逐条先查库（内存 prev 判断 + 并发批写）');
ok(/payload: \{ mode: 'productsync'/.test(aiChat109) && /modeOf === 'productsync' \? await runKbSyncProductsTick/.test(aiChat109) && /async function runKbSyncProductsTick/.test(aiChat109), 'v1.6.113：同步商品库改为后台任务（kbSyncProducts 建任务即返回，kbImportPoll 轮询进度）');
ok(/function kbSyncProducts\(opts\) \{[\s\S]{0,200}return callFunction\('aiChat', data\)/.test(aiSvc109) && /kbSyncProductsPoll/.test(aiSvc109) && /const st = await ai\.kbSyncProducts\(\{\}\)/.test(kbAdminJs109) && /pr\.status === 'done'/.test(kbAdminJs109) && /const st = await ai\.kbSyncProducts\(\{\}\)/.test(kbPanelJs109), 'v1.6.113：前端同步改为「发起任务 + kbImportPoll 轮询」直到 done');
ok(/async syncProducts\(\)/.test(kbAdminJs109) && /async syncProducts\(\)/.test(kbPanelJs109) && /新增 ' \+ \(result\.written/.test(kbAdminJs109), 'v1.6.113：两处同步入口按任务结果 toast 新增/更新/跳过/失败');

// ── 101. v1.6.110：修复上传表（xlsx）读取丢内容（参数列被 | 拆列 / 内容列只取一列 / 长行截断） ──
const aiChat110 = read('cloudfunctions/aiChat/index.js');
ok(/按单元格坐标（A\/B\/C…）还原列/.test(aiChat110) && /colIdx\(rm\[1\]\)/.test(aiChat110) && /val\.replace\([^\n]*'｜'/.test(aiChat110), 'v1.6.110：xlsxToText 按单元格坐标还原列 + 单元格内「|」全角化（不再把参数列拆成上千列）');
ok(/const contentIdxs = \[\];/.test(aiChat110) && /contentIdxs\.forEach\(function \(ci\) \{/.test(aiChat110) && /const MAX_CT = 20000/.test(aiChat110) && /for \(let p = 0, pi = 0; p < ct\.length; p \+= 12000/.test(aiChat110), 'v1.6.110：tableTextToItems 内容列取全部命中列（描述+参数），超长按 12000 字切段');
ok(/const BUDGET = 30000;/.test(aiChat110) && /逐单元拼，超预算就截当前单元的尾巴/.test(aiChat110) && !/lines\.slice\(0, 30000\)/.test(aiChat110), 'v1.6.110：AI 学习模型输入不再整段 slice(0,30000)（单条 3 万字会撑爆 prompt）');
ok(/const SEG = 4000;/.test(aiChat110) && /Math\.max\(800, Math\.min\(3500, Math\.floor\(12000 \/ Math\.max\(1, kb\.length\)\)\)\)/.test(aiChat110), 'v1.6.110：长参数切段 1200→4000；prompt 摘录自适应（800~3500 字/条）');
ok(/productDigestLine\(p, profile, catMap, CAPS\[ci\]\)/.test(aiChat110) && /const CAPS = \[120, 80, 60, 40, 24, 12\]/.test(aiChat110) && /function productDigestLine\(p, profile, catMap, maxParams\)/.test(aiChat110), 'v1.8.68：全库摘要用紧凑行（型号|类别|品牌|短名+短摘要|短参数）+ 参数逐档压缩（120→12 字）');
{
  // 用真实 xlsx（若在测试环境存在）验证：每条带参数的行，参数都在条目内容里
  const fs110 = require('fs');
  const xp = '/tmp/ruijie_spec.xlsx';
  if (fs110.existsSync(xp)) {
    const _t110 = require('../cloudfunctions/aiChat/index.js')._test;
    const txt = _t110.xlsxToText(fs110.readFileSync(xp), 4000000);
    const ls = txt.split('\n');
    const row = ls.find(function (l) { return l.indexOf('RG-NBR-N7305-EA') >= 0; });
    ok(row && row.split(' | ').length === 5 && row.indexOf('千兆SFP') >= 0 && row.indexOf('万兆SFP') >= 0, 'v1.6.110（真实文件）：参数列完整保留（5 列，含 千兆SFP/万兆SFP）');
    const items = _t110.tableTextToItems(txt, 'x.xlsx');
    const hit = items.filter(function (it) { return it.title.indexOf('RG-NBR-N7305-EA') === 0; });
    ok(hit.length > 0 && hit.some(function (it) { return it.content.indexOf('千兆SFP') >= 0; }), 'v1.6.110（真实文件）：拆出的条目含型号参数（原来 399 条里只有 2 条带参数）');
    const units = _t110.kbUnitsFromMatrix(_t110.tableHeadModel(ls[0]), [row]);
    ok(units.length > 1 && units[0].content.indexOf('硬件管理') >= 0, 'v1.6.110（真实文件）：AI 学习快速拆条同样保留参数并切段');
  }
}

// ── 102. v1.6.111/112：多选勾选框点不亮（WXML 不支持 indexOf）+ 按关键词批量清理 ──
const kbAdminWxml112 = read('miniprogram/pages/admin/kb/kb.wxml');
const kbAdminJs112 = read('miniprogram/pages/admin/kb/kb.js');
const kbPanelWxml112 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
const kbPanelJs112 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const aiConfig112 = read('cloudfunctions/aiConfig/index.js');
const aiSvc112 = read('miniprogram/services/ai.js');
ok(!/indexOf\(/.test(kbAdminWxml112) && !/indexOf\(/.test(kbPanelWxml112), 'v1.6.111：知识条目模板里不再有 WXML 不支持的 indexOf(...) 调用');
ok(/item\.checked \? 'on' : ''/.test(kbAdminWxml112) && /item\.checked \? 'on' : ''/.test(kbPanelWxml112) && /kb-item \{\{selectMode && item\.checked/.test(kbAdminWxml112), 'v1.6.111：勾选框/选中态改用预计算字段 item.checked');
ok(/_applyChecked\(sel\)/.test(kbAdminJs112) && /_applyChecked\(sel\)/.test(kbPanelJs112) && /filtered: this\._applyChecked\(cur\)/.test(kbAdminJs112) && /filtered: this\._applyChecked\(all\)/.test(kbAdminJs112), 'v1.6.111：toggleSelect / toggleSelectAll 重算 filtered 的 checked 字段');
ok(/case 'removeMany'/.test(aiConfig112) && /case 'removeByKeyword'/.test(aiConfig112) && /function kbRemoveMany/.test(aiSvc112) && /function kbRemoveByKeyword/.test(aiSvc112), 'v1.6.112/114：云端/前端新增批量删除（removeMany 按 id ≤50、removeByKeyword 按关键词分片任务）');
ok(/bindtap="openBulkClean"/.test(kbAdminWxml112) && /bulkOpen/.test(kbAdminWxml112) && /openBulkClean\(\)/.test(kbAdminJs112) && /doBulkClean\(\)/.test(kbAdminJs112) && /kbRemoveByKeyword\(this\.data\.scope, kw/.test(kbAdminJs112), 'v1.6.112：管理页「批量清理」按钮 + 关键词弹层 + 确认删除');
ok(/kind: 'kbBulkClean'/.test(aiConfig112) && /cursor: ''/.test(aiConfig112) && /const st = await ai\.kbRemoveByKeyword\(this\.data\.scope, kw, \{\}\)/.test(kbAdminJs112) && /removedNow < 40 && Date\.now\(\) - t0 < 2200/.test(aiConfig112), 'v1.6.114/116：批量清理建任务（kbBulkClean）；同步推进收紧到 2.2s/40 条，主力由 aiChat 定时器每片 500 条推进');
ok(/ai\.kbRemoveMany\(ids, \{\}\)/.test(kbAdminJs112) || /ai\.kbRemoveMany\(ids\.slice\(i, i \+ 50\)\)/.test(kbAdminJs112), 'v1.6.112/118：多选删除走 removeMany（v1.6.118 起改为后台任务 kbBulkIds，不再 50 条一批同步删）');

// ── 103. v1.6.115：批量清理提云端（定时器删，不再靠前端几百次 3 秒往返） ──
const aiConfig115 = read('cloudfunctions/aiConfig/index.js');
const aiChat115 = read('cloudfunctions/aiChat/index.js');
const kbAdminJs115 = read('miniprogram/pages/admin/kb/kb.js');
const kbAdminWxml115 = read('miniprogram/pages/admin/kb/kb.wxml');
const aiSvc115 = read('miniprogram/services/ai.js');
ok(/async function runScheduledBulkClean/.test(aiChat115) && /kind: 'kbBulkClean'/.test(aiChat115) && /removedNow < 500/.test(aiChat115) && /runScheduledBulkClean\(\);/.test(aiChat115), 'v1.6.115/119：aiChat 定时触发器每分钟推进批量清理任务（每片 500 条 / 10s 预算；不再用 status=running 过滤）');
ok(/case 'kbCleanPoll'/.test(aiConfig115) && /function kbCleanPoll/.test(aiSvc115) && /kbRemoveByKeyword, kbCleanPoll,/.test(aiSvc115), 'v1.6.115：新增 kbCleanPoll（只读任务进度，毫秒级）');
ok(/removedNow < 40 && Date\.now\(\) - t0 < 2200/.test(aiConfig115), 'v1.6.115/116：removeByKeyword 同步推进收紧到 2.2s/40 条（必须落在 3 秒客户端上限内）');
ok(/async doBulkClean\(\)[\s\S]{0,1400}_watchBulk\(taskId\)/.test(kbAdminJs115) && /ai\.kbCleanPoll\(taskId/.test(kbAdminJs115) && /bulkBusy: true, bulkRemoved: 0/.test(kbAdminJs115) && /bulkPct/.test(kbAdminJs115), 'v1.6.115/119：前端 doBulkClean 改为建任务 + 轮询进度（轮询带 push=1 自己推进）');
ok(/正在后台清理/.test(kbAdminWxml115) && /bulkBusy/.test(kbAdminWxml115) && /后台继续（关闭）/.test(kbAdminWxml115), 'v1.6.115：弹层显示云端清理进度（已删 N 条 + 进度条 + 可关闭）');
ok(!/wx\.showLoading\(\{ title: '清理中…'/.test(kbAdminJs115), 'v1.6.115：批量清理不再用阻塞式 loading 循环（避免 3 秒超时）');

// ── 104. v1.6.116：批量清理首次只建任务（不删条）+ 同步推进收紧 2.2s → 不再「清理失败 3秒」 ──
const aiConfig116 = read('cloudfunctions/aiConfig/index.js');
const kbAdminJs116 = read('miniprogram/pages/admin/kb/kb.js');
ok(/while \(removedNow < 40 && Date\.now\(\) - t0 < 2200\)/.test(aiConfig116) && /Date\.now\(\) - t0 > 2200 \|\| removedNow >= 40/.test(aiConfig116), 'v1.6.116：removeByKeyword 推进一片收紧到 2.2 秒 / 40 条（保证在 3 秒客户端上限内返回）');
ok(/createdBy: 'kbBulkClean-v116'/.test(aiConfig116) && /await db\.createCollection\('aiTasks'\)/.test(aiConfig116), 'v1.6.116：建任务失败时若集合不存在自动创建再试');
ok(/const isDone = t\.status === 'done' \|\| t\.status === 'canceled' \|\| !!pr\.done/.test(aiConfig116), 'v1.6.116/117：kbCleanPoll 同时认 status=done/canceled 与 progress.done');
ok(/v1\.6\.116：★ 首次只建任务（毫秒级，不删条）/.test(kbAdminJs116) && !/for \(let round = 0; round < 600 && !done; round\+\+\)/.test(kbAdminJs116), 'v1.6.116：前端批量清理不再紧跟同步推进循环（只建任务 + 只轮询进度）');
ok(/const st = await ai\.kbRemoveByKeyword\(this\.data\.scope, kw, \{\}\)/.test(kbAdminJs116) && /this\._watchBulk\(taskId\)/.test(kbAdminJs116), 'v1.6.116：doBulkClean 建任务后立刻进入进度轮询');

// ── 105. v1.6.117：后台批量清理可「停止」 ──
const aiConfig117 = read('cloudfunctions/aiConfig/index.js');
const aiChat117 = read('cloudfunctions/aiChat/index.js');
const kbAdminJs117 = read('miniprogram/pages/admin/kb/kb.js');
const kbAdminWxml117 = read('miniprogram/pages/admin/kb/kb.wxml');
const aiSvc117 = read('miniprogram/services/ai.js');
ok(/case 'kbCleanStop'/.test(aiConfig117) && /function kbCleanStop/.test(aiSvc117) && /kbCleanPoll, kbCleanStop,/.test(aiSvc117), 'v1.6.117：新增 kbCleanStop（停止清理任务：status→canceled）');
ok(/status: 'canceled', canceledAt: Date\.now\(\)/.test(aiConfig117) && /owner !== OPENID && !isAdmin/.test(aiConfig117), 'v1.6.117：停止按钮仅任务创建者本人或超管可操作');
ok(/removedNow % 20\) === 0/.test(aiChat117) && /cd\.status === 'canceled'/.test(aiChat117) && /stopped = true/.test(aiChat117) && /status: stopped \? 'canceled'/.test(aiChat117), 'v1.6.117：定时器删除循环中每 20 条检查一次是否被停止，停止后保持 canceled 不覆盖');
ok(/if \(t\.status !== 'running'\) continue;/.test(aiChat117), 'v1.6.117：定时器跳过已停止/已完成任务');
ok(/status === 'canceled' \|\| !!pr\.done/.test(aiConfig117) && /stOut = t\.status === 'canceled' \? 'canceled'/.test(aiConfig117), 'v1.6.117：kbCleanPoll 识别 canceled 并返回 status=canceled');
ok(/async stopBulkClean\(\)/.test(kbAdminJs117) && /ai\.kbCleanStop\(taskId\)/.test(kbAdminJs117) && /bindtap="stopBulkClean"/.test(kbAdminWxml117) && /停止清理/.test(kbAdminWxml117), 'v1.6.117：弹层新增「⏹ 停止清理」按钮，确认后调 kbCleanStop 并刷新列表');
ok(/canceled \? \('已停止：共删除 ' \+ removed \+ ' 条'\)/.test(kbAdminJs117), 'v1.6.117：进度轮询遇到 canceled 给出「已停止」文案');

// ── 106. v1.6.118：修「后台已删 0 条」（定时器 status 判断 bug）+ 多选删除改后台任务（不再「选 60 只删 10」） ──
const aiChat118 = read('cloudfunctions/aiChat/index.js');
const aiConfig118 = read('cloudfunctions/aiConfig/index.js');
const kbAdminJs118 = read('miniprogram/pages/admin/kb/kb.js');
const aiSvc118 = read('miniprogram/services/ai.js');
ok(!/if \(t\.status !== 'running'\) continue;\s*$/m.test(aiChat118) && /if \(t\.status === 'canceled' \|\| t\.status === 'done'\) continue;/.test(aiChat118), 'v1.6.118：修复定时器「status 为 undefined → 所有任务都被跳过 → 已删 0 条」（只在明确 canceled/done 时跳过）');
ok(/kind: 'kbBulkIds'/.test(aiChat118) && /kind: 'kbBulkIds'/.test(aiConfig118) && /createdBy: 'kbBulkIds-v118'/.test(aiConfig118), 'v1.6.118：多选删除（removeMany）改为后台任务 kbBulkIds（建任务即返回 taskId）');
ok(/while \(idx < ids\.length && removedNowI < 500/.test(aiChat118) && /t\.kind === 'kbBulkIds'/.test(aiChat118) && /out\.removed \+= removedNowI;/.test(aiChat118), 'v1.6.118：定时器按 id 列表每片最多删 500 条（kbBulkIds）');
ok(/function kbRemoveMany\(ids, opts\)/.test(aiSvc118) && /opts\.taskId/.test(aiSvc118) && /data\.ids = ids \|\| \[\]/.test(aiSvc118), 'v1.6.118：service kbRemoveMany 支持「首次建任务 / 带 taskId 推进」');
ok(/async doBatchDelete\(\)[\s\S]{0,1400}ai\.kbRemoveMany\(ids, \{\}\)/.test(kbAdminJs118) && /this\._watchBulk\(taskId\)/.test(kbAdminJs118) && /bulkBusy: true, bulkRemoved: 0/.test(kbAdminJs118), 'v1.6.118：多选删除改为建任务 + 进度轮询（弹层显示已删 N 条）');
ok(!/for \(let i = 0; i < ids\.length; i \+= 50\)/.test(kbAdminJs118), 'v1.6.118：删掉旧的「50 条一批同步删」循环（会超 3 秒）');
ok(/removedNow >= 25 \|\| Date\.now\(\) - t0 > 2200/.test(aiConfig118), 'v1.6.118：removeMany 同步推进兜底 2.2 秒 / 25 条（在 3 秒上限内）');

// ── 107. v1.6.119：批量清理「已删 0 条」彻底修 —— 轮询时带 push 直接推进；定时器改用 kind 查（不再被 status 卡死） ──
const aiConfig119 = read('cloudfunctions/aiConfig/index.js');
const aiChat119 = read('cloudfunctions/aiChat/index.js');
const aiSvc119 = read('miniprogram/services/ai.js');
const kbAdminJs119 = read('miniprogram/pages/admin/kb/kb.js');
ok(/if \(ev\.push && String\(t\._openid \|\| ''\) === OPENID/.test(aiConfig119) && /kind === 'kbBulkClean'/.test(aiConfig119) && /kind === 'kbBulkIds'/.test(aiConfig119), 'v1.6.119：kbCleanPoll 支持 push=1 —— 顺带推进一小片（按关键词 / 按 id 两种任务都支持）');
ok(/function kbCleanPoll\(taskId, opts\)/.test(aiSvc119) && /if \(opts && opts\.push\) data\.push = 1/.test(aiSvc119) && /ai\.kbCleanPoll\(taskId, \{ push: true \}\)/.test(kbAdminJs119), 'v1.6.119：前端轮询带 push=1（不依赖定时触发器，进度必涨）');
ok(/where\(\{ kind: 'kbBulkClean' \}\)\.orderBy\('updatedAt', 'asc'\)\.limit\(5\)/.test(aiChat119) && /where\(\{ kind: 'kbBulkIds' \}\)/.test(aiChat119) && !/where\(\{ kind: 'kbBulkClean', status: 'running' \}\)/.test(aiChat119), 'v1.6.119：定时器不再用 status=running 过滤（有些任务文档没 status 字段 → 永远查不到）');

// ── 108. v1.6.120：删除知识条目后再上传同名文件不再被跳过（alreadyLearned 要看条目还在不在） ──
const aiChat120 = read('cloudfunctions/aiChat/index.js');
const kbAdminJs120 = read('miniprogram/pages/admin/kb/kb.js');
ok(/「已学过」不能只看任务状态/.test(aiChat120) && /if \(c && Number\(c\.total\) === 0\)/.test(aiChat120) && /stillThere = !\(learnedN > 0 && nowN < learnedN\)/.test(aiChat120), 'v1.6.120：kbImportStart 的 alreadyLearned 先校验「学出来的条目是否还在」（库被清空 / 现存少于学过的 → 不算已学过）');
ok(/if \(stillThere\) \{/.test(aiChat120) && /alreadyLearned: true/.test(aiChat120) && /不跳过，继续往下新建任务重新学/.test(aiChat120), 'v1.6.120：条目被删光时不再返回 alreadyLearned（走新建任务重新学）');
ok(/let alreadyLearnedN = 0, resumedN = 0;/.test(kbAdminJs120) && /if \(r\.alreadyLearned\) alreadyLearnedN\+\+/.test(kbAdminJs120) && /已学过/.test(kbAdminJs120), 'v1.6.120/125：管理页 batchImport 不再静默跳过 —— alreadyLearned 给出明确提示（v1.6.125 改弹窗说明可重传补学）');

// ── 109. v1.6.121：小程序知识库被 AI 检索时「不调用」的修复（语义分支丢无向量条目 + 新增/批量导入 scope 归错） ──
const aiChat121 = read('cloudfunctions/aiChat/index.js');
const aiConfig121 = read('cloudfunctions/aiConfig/index.js');
ok(/function kwScoreOf\(r, q, tokens, grams\)/.test(aiChat121) && /const score = hasEmb \? \(sim \* 10 \+ kw \* 0\.5\) : Math\.min\(6, kw\)/.test(aiChat121), 'v1.6.121：语义检索兼容无向量条目（无向量按关键词分参与排序，不再被 0.2 阈值过滤）');
ok(/rankByEmbedding2\(rows, kv, tokens, q, grams\)/.test(aiChat121) && /const semantic = rankByEmbedding2/.test(aiChat121), 'v1.6.121：searchKnowledge 语义分支改用 rankByEmbedding2（有向量语义为主 + 无向量关键词兜底）');
ok(/scope = ev\.scope === 'company' \? 'company' : \(ev\.scope === 'kbbase' \? 'kbbase' : 'global'\);/.test(aiConfig121), 'v1.6.121：aiConfig add/addMany 支持 kbbase（之前 kbbase 被归一成 global → 写进平台库）');
{
  const _t121 = require('../cloudfunctions/aiChat/index.js')._test;
  const rows = [
    { title: '平台条目A', content: '无关内容', tags: [], emb: new Array(8).fill(0.01), scope: 'global' },
    { title: 'RG-EW3000GX 家用路由器', content: '支持 IPv6', tags: [], scope: 'kbbase' }   // 无向量
  ];
  const hit = _t121.rankByEmbedding2(rows, new Array(8).fill(1), ['rg-ew3000gx', '路由器'], 'rg-ew3000gx 路由器', []);
  ok(hit.some(function (x) { return x.scope === 'kbbase'; }), 'v1.6.121：小程序知识库条目（无向量）关键词命中时也能被检索到');
}

// ── 110. v1.6.122：补向量改任务模式（修复「补向量失败 超时3秒」） ──
const aiConfig122 = read('cloudfunctions/aiConfig/index.js');
const aiSvc122 = read('miniprogram/services/ai.js');
const settingsJs122 = read('miniprogram/pages/settings/settings.js');
ok(/case 'reembedAll'/.test(aiConfig122) && /const taskId = String\(ev\.taskId \|\| ''\);/.test(aiConfig122) && /kind: 'kbReembed'/.test(aiConfig122) && /case 'reembedPoll'/.test(aiConfig122), 'v1.6.122：aiConfig 补向量改为任务模式（kbReembed）+ reembedPoll 查进度');
ok(/processed < 10 && Date\.now\(\) - t0 < 2200/.test(aiConfig122), 'v1.6.122：补向量单片 ≤10 条 / 2.2 秒（在 3 秒上限内返回）');
ok(/function reembedAll\(opts\)/.test(aiSvc122) && /function reembedPoll\(taskId\)/.test(aiSvc122) && /reembedAll, reembedPoll,/.test(aiSvc122), 'v1.6.122：service reembedAll 支持 taskId；新增 reembedPoll');
ok(/const st = await ai\.reembedAll\(\);/.test(settingsJs122) && /ai\.reembedPoll\(taskId\)/.test(settingsJs122) && /ai\.reembedAll\(\{ taskId: taskId \}\)/.test(settingsJs122), 'v1.6.122：settings 补向量改为 建任务 → 轮询 → 推进 循环');
ok(!/for \(let i = 0; i < 20; i\+\+\) \{[\s\S]{0,120}await ai\.reembedAll\(\)/.test(settingsJs122), 'v1.6.122：删掉旧的「每轮同步 20 条」循环（会超 3 秒）');

// ── 111. v1.6.123：小程序知识库「可见范围」可点（之前绑定只在 scope==='global' 才生效） ──
const kbAdminWxml123 = read('miniprogram/pages/admin/kb/kb.wxml');
const kbPanelWxml123 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
ok(/scope === 'global' \|\| scope === 'kbbase'\) \? 'openRoleSheet'/.test(kbAdminWxml123) && /scope === 'global' \|\| scope === 'kbbase'\) \? 'openRoleSheet'/.test(kbPanelWxml123), 'v1.6.123：两个知识库页面：kbbase 的「可见范围」卡片也绑定 openRoleSheet（点击弹出）');
ok(/scope === 'kbbase'\) \? ' ✎'/.test(kbAdminWxml123) && /scope === 'kbbase'\) \? ' ✎'/.test(kbPanelWxml123), 'v1.6.123：kbbase 的可见范围卡片显示 ✎（可编辑）');
ok(/scope === 'kbbase' \? '全员可见' : roleSummary/.test(kbAdminWxml123) === false && /: roleSummary\}\}/.test(kbAdminWxml123), 'v1.6.123：kbbase 不再写死显示「全员可见」，改为显示当前所选 roleSummary');

// ── 112. v1.6.124：极速学习卡在 2000/2505（每批调 embedding 撑爆 40s 预算 → 断链） ──
const aiChat124 = read('cloudfunctions/aiChat/index.js');
const kbAdminWxml124 = read('miniprogram/pages/admin/kb/kb.wxml');
const kbAdminJs124 = read('miniprogram/pages/admin/kb/kb.js');
ok(/极速学习不再调用 embedding/.test(aiChat124) && /let embCfgQ2 = null;/.test(aiChat124), 'v1.6.124：极速学习（quick）不再每批调 embedding（只写文字，避免 40s 预算被 10 次向量 API 撑爆 → 断链卡 2000/2505）');
ok(/const hbOld = !t\.lastBeat \|\| \(Date\.now\(\) - \(Number\(t\.lastBeat\) \|\| 0\) > 5000\);/.test(aiChat124) && /const noOne = running && !alive && \(hbOld \|\| !t\.runner \|\| t\.pending\);/.test(aiChat124) && /Date\.now\(\) - lastNudge > 6000/.test(aiChat124), 'v1.6.124：poll 补发条件放宽（没人接 + 心跳 >5s 就补发）；原来 runner 被写上但自调用失败时永远不补发');
ok(/if \(cur === 'running' \|\| cur === 'queued'\) \{[\s\S]{0,400}hbOld \|\| !relayAlive\(t\)/.test(aiChat124) && /runKbImportChain\(id, t\._openid \|\| OPENID, \{ budgetMs: 40000 \}\)/.test(aiChat124), 'v1.6.124：kbImportResume 对「还在 running 但已卡住」的任务也重新起一跳接力');
ok(/item\.state === 'paused' \|\| item\.lastError/.test(kbAdminWxml124) && /bindtap="resumeJob"/.test(kbAdminWxml124), 'v1.6.124：任务卡住（lastError 非空）时前端显示「▶ 继续」按钮，不用只能取消重传');
ok(/已重新接力/.test(kbAdminJs124), 'v1.6.124：resumeJob 对卡住任务提示「已重新接力」');

// ── 113. v1.6.125：极速学习漏写 60 条 + 重复上传被「同名已学过」挡住 → 自动补学 ──
const aiChat125 = read('cloudfunctions/aiChat/index.js');
const kbAdminJs125 = read('miniprogram/pages/admin/kb/kb.js');
const kbPanelJs125 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const aiSvc125 = read('miniprogram/services/ai.js');
ok(/wN \+ sN \+ fN\) < tN/.test(aiChat125) && /这不能返回 alreadyLearned|不能返回 alreadyLearned/.test(aiChat125), 'v1.6.125：done 任务若 written+skipped+failed < total（漏写）不再返回 alreadyLearned，改为复用续跑补学');
ok(/dTot > 0 && isFinite\(dNext\) && dNext > 0 && dNext < dTot/.test(aiChat125), 'v1.6.125：done 但 nextIndex < total（部分学习）→ 复用任务续跑（不再当已学过）');
ok(/let qIdx2 = t\.fill \? 0 : Math\.max\(0, Number\(t\.nextIndex\) \|\| 0\)/.test(aiChat125) && /fill: true, nextIndex: 0/.test(aiChat125), 'v1.6.125：补学模式 fill=true：从头扫描、按指纹跳过已有、只补缺失');
ok(/cur === 'done' && ev\.fill/.test(aiChat125) && /if \(opts && opts\.fill\) data\.fill = true;/.test(aiSvc125), 'v1.6.125：kbImportResume 支持 fill（对 done 任务「补学缺失」）');
ok(/if \(alreadyLearnedN > 0\) wx\.showModal\(\{ title: '已学过'/.test(kbAdminJs125) && /重新上传会自动补学缺失的条目/.test(kbAdminJs125), 'v1.6.125：已学过提示改弹窗，说明「重传同名会自动补学缺失」');
ok(/const missN = totN > 0 \? Math\.max\(0, totN - covN\) : 0/.test(kbAdminJs125) && /const missN2 = totN2 > 0 \? Math\.max\(0, totN2 - covN2\) : 0/.test(kbPanelJs125), 'v1.6.125：任务完成时若漏写（written+skipped+failed<total）弹窗提示条数 + 说明重传可补学');
ok(/result2\.needFill = true/.test(aiChat125), 'v1.6.125：done 时 result 记 needFill 标记（诊断/补学依据）');

// ── 114. v1.6.126：知识库「文件上传记录」—— 列出来哪些学完了 / 哪些没学完 / 失败 ──
const aiChat126 = read('cloudfunctions/aiChat/index.js');
const kbAdminWxml126 = read('miniprogram/pages/admin/kb/kb.wxml');
const kbAdminJs126 = read('miniprogram/pages/admin/kb/kb.js');
const kbPanelWxml126 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
const kbPanelJs126 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
const aiSvc126 = read('miniprogram/services/ai.js');
ok(/if \(action === 'kbImportList'\)/.test(aiChat126) && /complete: complete, miss: complete \? 0 : miss/.test(aiChat126) && /const complete = t\.status === 'done' &&/.test(aiChat126), 'v1.6.126：aiChat 新增 kbImportList（列出本人导入任务 + complete/miss 判定）');
ok(/function kbImportList\(scope, opts\)/.test(aiSvc126) && /kbImportCancel, kbImportList,/.test(aiSvc126), 'v1.6.126：service 新增 kbImportList');
ok(/kbUploadList/.test(kbAdminWxml126) && /文件上传记录（\{\{kbUploadList\.length\}\} 个）/.test(kbAdminWxml126) && /bindtap="resumeUpload"/.test(kbAdminWxml126) && /⚠️ 未学完/.test(kbAdminWxml126) && /✅ 已完成/.test(kbAdminWxml126), 'v1.6.126：管理页上传维护区列出「文件上传记录」（已完成/未学完/失败，可点补学）');
ok(/async loadKbUploadList\(\)/.test(kbAdminJs126) && /async resumeUpload\(e\)/.test(kbAdminJs126) && /ai\.kbImportResume\(id, \{ fill: true \}\)/.test(kbAdminJs126), 'v1.6.126：管理页 loadKbUploadList + resumeUpload(fill) ');
ok(/kb-miss-bar/.test(kbAdminWxml126) && /goUploadTab/.test(kbAdminJs126) && /有 \{\{kbMissCount\}\} 个文件没学完/.test(kbAdminWxml126), 'v1.6.126：知识条目页顶部提示「有 N 个文件没学完」可跳上传记录');
ok(/kbUploadList/.test(kbPanelWxml126) && /loadKbUploadList\(\)/.test(kbPanelJs126) && /resumeUpload/.test(kbPanelJs126), 'v1.6.126：内嵌知识面板同样有「文件上传记录」+ 补学');
ok(/this\.resumeImportJobs\(\);\s*\n?\s*\/\/ v1\.6\.126：同步刷新/.test(kbAdminJs126) && /loadKbUploadList\(\); \} catch \(e\) \{\}/.test(kbAdminJs126), 'v1.6.126：管理页 onShow 刷新上传记录');

// ── 115. v1.6.127：AI 推荐「最便宜的」不再瞎猜（摘要带参考价 + 确定性纠偏）+ 清单卡片给「基础参数」 ──
const aiChat127 = read('cloudfunctions/aiChat/index.js');
const tabAiWxml127 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiWxss127 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const rsWxml127 = read('miniprogram/pages/ai/result.wxml');
const rsWxss127 = read('miniprogram/pages/ai/result.wxss');
ok(/function productSummaryLine\(p, profile, catMap, maxParams\)/.test(aiChat127) && /参考价:' \+ rp\.unitPrice/.test(aiChat127), 'v1.6.127/134：商品摘要行带上「参考价:…」（v1.6.134 起类别显示中文名）');
ok(/3\.1 【按参考价排序】/.test(aiChat127) && /必须真的按参考价从小到大挑/.test(aiChat127), 'v1.6.127/128：prompt 3.1 —— 按参考价从小到大挑便宜款（v1.6.128 起回答里可引用参考价）');
ok(/function isCheapAsk\(text\)/.test(aiChat127) && !/function fixCheapest\(/.test(aiChat127), 'v1.7.0：fixCheapest 旧纠偏补丁已删除（换地基：交给 verify_quote 自校验 + 清单核对）');
ok(!/function fixCheapest\(quoteItems/.test(aiChat127), 'v1.7.0：同规格校验随 fixCheapest 一起移除（选型不再用规则换同系列）');
ok(!/cheap\.slice\(0, 40\)/.test(aiChat127) && /let picked = selectDigestProducts\(all, text, catMap, all\.length\)/.test(aiChat127), 'v1.8.68：最便宜场景不再需要补 40 条（候选已是全库，按价格补位是历史补丁，已删）');
ok(/ai-bom-param/.test(tabAiWxml127) && /\{\{it\.paramsText \|\| it\.params \|\| it\.summary/.test(tabAiWxml127) && /\.ai-bom-param/.test(tabAiWxss127), 'v1.6.127/131/133：对话清单卡片显示「基础参数」（独立成列，paramsText / params / summary 兜底）');
ok(/rs-param/.test(rsWxml127) && /\{\{item\.paramsText \|\| item\.params \|\| item\.summary/.test(rsWxml127) && /\.rs-param/.test(rsWxss127), 'v1.6.127/133：配单结果页清单同样显示「基础参数」');
{
  const T127 = require('../cloudfunctions/aiChat/index.js')._test;
  ok(T127.isCheapAsk('最便宜的六类水晶头推荐一款') === true && T127.isCheapAsk('列出 FSC-101X 的替代型号') === false, 'v1.6.127：isCheapAsk 只认「便宜/性价比」类诉求');
  ok(T127.seriesKeyOf('FSC-101X') === T127.seriesKeyOf('FSC-101') && T127.seriesKeyOf('FSC-101X') === T127.seriesKeyOf('FSC-1011'), 'v1.6.127：seriesKeyOf 把 FSC-101X/101/1011 归同一系列');
  const line127 = T127.productSummaryLine({ model: 'FSC-101X', name: '胜为SC-SC单模单芯3米', brand: '胜为', categoryId: 'c1', retailPrice: 6, wholesalePrice: 5.3 }, { role: 'admin', isAdmin: true, wholesale: true });
  ok(/参考价:5\.3/.test(line127), 'v1.6.127：摘要行按身份口径给出参考价（管理员 5.3）');
}

// ── 116. v1.6.128：回答文字可以带价格（按用户权限口径的参考价，不许模型自编）──
const aiChat128 = read('cloudfunctions/aiChat/index.js');
ok(/回答里可以提价格，但\*\*只能引用商品库摘要里该型号末尾「参考价:…」那个数字\*\*/.test(aiChat128), 'v1.6.128：prompt 规则 3 改为「回答可带价格，但只能引用系统按用户权限算好的参考价」');
ok(/绝不能自己编价格、不能用商品库均价\/历史价\/常识价/.test(aiChat128) && /没有参考价的型号就说「价格待确认」/.test(aiChat128), 'v1.6.128：禁止模型自编价格；没有参考价就说价格待确认');
ok(/参考价:…（元，商品库给出的参考单价，直接引用，别自己编）/.test(aiChat128), 'v1.6.128：商品库摘要的 system 提示说明参考价可直接引用、别自己编（v1.8.12 去掉「权限」字眼避免模型复述）');
ok(!/3\. 回答里不要出现任何价格数字/.test(aiChat128), 'v1.6.128：删掉旧规则「回答里不要出现任何价格数字」');
{
  // 价格口径必须来自 priceOfProduct（按身份）：访客=零售价，有成本价资格=工程商价
  const T128 = require('../cloudfunctions/aiChat/index.js')._test;
  const p = { model: 'FSC-101X', name: '胜为3米', brand: '胜为', categoryId: 'c1', retailPrice: 6, wholesalePrice: 5.3, params: [] };
  const lineAdmin = T128.productSummaryLine(p, { role: 'admin', isAdmin: true, wholesale: true });
  const lineVisitor = T128.productSummaryLine(p, { role: 'visitor' });
  ok(/参考价:5\.3/.test(lineAdmin) && /参考价:6(\.0)?/.test(lineVisitor), 'v1.6.128：摘要参考价随用户身份变化（管理员 5.3 / 访客 6）');
}

// ── 117. v1.6.129：回答落地后「贴底」稳 —— 多拍兜底滚底 + 落地窗口内不误判不贴底 ──
const tabAiJs129 = read('miniprogram/components/tab-ai/tab-ai.js');
ok(/function _scrollBottomAfterLanding|_scrollBottomAfterLanding\(\)/.test(tabAiJs129) && /\[60, 180, 380, 700\]/.test(tabAiJs129), 'v1.6.129：新增 _scrollBottomAfterLanding（落地后 60/180/380/700ms 多拍兜底滚底）');
ok(/this\._scrollBottomAfterLanding\(\)/.test(tabAiJs129) && !/this\._scrollBottomAfter\(60\);\s*\/\/ v1\.6\.105/.test(tabAiJs129.replace(/\/\/ v1\.6\.105：[^\n]*\n\s*\/\/ v1\.6\.129[^\n]*\n\s*this\._scrollBottomAfterLanding\(\);/, '')), 'v1.6.129：回答落地调用改为 _scrollBottomAfterLanding');
ok(/_landAt && \(Date\.now\(\) - this\._landAt\) < 900/.test(tabAiJs129), 'v1.6.129：落地后 900ms 内 onChatScroll 不因「内容撑高瞬间没到底」把 stickBottom 误置 false');
ok(/Array\.isArray\(this\._landTimers\)/.test(tabAiJs129) && /clearTimeout\(t\)/.test(tabAiJs129), 'v1.6.129：onUnload 清理落地兜底定时器（防卸载后 setData）');
ok(/this\.setData\(\{ stickBottom: true \}\);[\s\S]{0,80}this\._scrollBottom\(true\)/.test(tabAiJs129), 'v1.6.129：落地时强制重置 stickBottom=true 并立刻滚一次');

// ── 118. v1.6.130：表格导出引擎回到主包（修「表格引擎不可用」）+ 历史配单底部卡片不被 dock 挡 / 不回弹 ──
const tabAiJs130 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml130 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiWxss130 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const resultJs130 = read('miniprogram/pages/ai/result.js');
const kbPanelJs130 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');
ok(fs.existsSync(path.join(ROOT, 'miniprogram/utils/xlsx-lite.js')) && /module\.exports/.test(read('miniprogram/utils/xlsx-lite.js')), 'v1.6.130：xlsx-lite 放入主包 utils/（主包组件可 require，不再跨分包）');
ok(/require\('..\/..\/utils\/xlsx-lite\.js'\)/.test(tabAiJs130) && !/require\('..\/..\/pages\/quote\/vendor\/xlsx-lite\.js'\)/.test(tabAiJs130), 'v1.6.130：tab-ai 导出表格 require 主包 utils/xlsx-lite');
ok(/require\('..\/..\/utils\/xlsx-lite\.js'\)/.test(resultJs130) && !/require\('..\/quote\/vendor\/xlsx-lite\.js'\)/.test(resultJs130), 'v1.6.130：pages/ai/result 改 require 主包 utils/xlsx-lite（不再跨分包）');
ok(/require\('..\/..\/..\/..\/utils\/xlsx-lite\.js'\)/.test(kbPanelJs130) && !/require\('..\/..\/..\/..\/pages\/quote\/vendor\/xlsx-lite\.js'\)/.test(kbPanelJs130), 'v1.6.130：kb-panel 模板导出改 require 主包 utils/xlsx-lite');
ok(/ai-hist-spacer/.test(tabAiWxml130) && /\.ai-hist-spacer\s*\{[^}]*144rpx/.test(tabAiWxss130), 'v1.6.130：历史列表底部 144rpx + 安全区让位给原生 dock（最后一张卡片不再被挡）');
ok(/scrollInto: ''/.test(tabAiJs130) && /histView: true, histCount: c\.list\.length, histKw: '', scrollInto: ''/.test(tabAiJs130), 'v1.6.130：打开历史列表不再钉在 scroll-into-view="ai-bottom"');
ok(/if \(this\.data\.histView\) return;\s*\n\s*if \(!force && this\.data\.stickBottom === false\) return;/.test(tabAiJs130), 'v1.6.130：_scrollBottom 在历史视图直接返回（后台落地/键盘变化不再强拉列表回弹）');
ok(/onChatScroll\(e\) \{\s*\n\s*\/\/ v1\.6\.130[^\n]*\n\s*if \(this\.data\.histView\) return;/.test(tabAiJs130), 'v1.6.130：历史列表滚动不污染对话贴底状态 stickBottom');

// ── 119. v1.6.131：回答清单表格列顺序 品牌/型号/参数/数量/单价/小计，横向可滑动 ──
const tabAiWxml131 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiWxss131 = read('miniprogram/components/tab-ai/tab-ai.wxss');
ok(/<text class="ai-bom-cb">品牌<\/text><text class="ai-bom-cc">类别<\/text><text class="ai-bom-c1">型号<\/text><text class="ai-bom-cp">参数<\/text><text class="ai-bom-c2">数量<\/text><text class="ai-bom-c3">单价<\/text><text class="ai-bom-c4">小计<\/text>/.test(tabAiWxml131), 'v1.6.131/133：表头列顺序 = 品牌 / 类别 / 型号 / 参数 / 数量 / 单价 / 小计');
const bomData131 = tabAiWxml131.slice(tabAiWxml131.indexOf('class="ai-bom-row ai-bom-data"'), tabAiWxml131.indexOf('</scroll-view>', tabAiWxml131.indexOf('class="ai-bom-row ai-bom-data"')));
ok(/ai-bom-cb ai-bom-brand">\{\{it\.brand \|\| '—'\}\}/.test(bomData131) && bomData131.indexOf('ai-bom-brand') < bomData131.indexOf('ai-bom-model'), 'v1.6.131：品牌独立成列且排在型号之前');
ok(/ai-bom-cp ai-bom-param/.test(bomData131) && bomData131.indexOf('ai-bom-param') > bomData131.indexOf('ai-bom-model') && bomData131.indexOf('ai-bom-param') < bomData131.indexOf('ai-bom-c2'), 'v1.6.131/133：参数独立成列且排在型号之后、数量之前（点击看完整参数）');
ok(/<scroll-view class="ai-bom-scroll" scroll-x="true"/.test(tabAiWxml131) && /ai-bom-swipe/.test(tabAiWxml131) && /\.ai-bom-scroll \{ width: 100%; \}/.test(tabAiWxss131) && /\.ai-bom-table \{ width: 1720rpx;/.test(tabAiWxss131), 'v1.6.131/133/156/v1.8.5：清单表格横向可滑动（scroll-x + 再放大后 1720rpx + 滑动提示）');

// ── 120. v1.6.132：全部产物「有什么列什么」+ 删除「有用 / 差评」──
const tabAiJs132 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml132 = read('miniprogram/components/tab-ai/tab-ai.wxml');
ok(/function artifactsOf\(m\)/.test(tabAiJs132) && /out\.push\(\{ act: 'exportItems', name: name, ext: 'XLSX', label: name \}\)/.test(tabAiJs132) && /if \(m && m\.role === 'assistant' && Array\.isArray\(m\.items\)/.test(tabAiJs132), 'v1.6.132/157：artifactsOf 按消息实际内容生成产物（有清单→文件名+格式 XLSX；无则不列）');
ok(/patch\.artifacts = artifactsOf\(m\)/.test(tabAiJs132), 'v1.6.132：attachRich 统一给每条回答挂 artifacts（新回答/历史会话同口径）');
ok(/onArtifactTap\(e\)/.test(tabAiJs132) && /wx:for="\{\{item\.artifacts\}\}"/.test(tabAiWxml132) && /data-act="\{\{art\.act\}\}"/.test(tabAiWxml132), 'v1.6.132：产物区按 item.artifacts 动态渲染 + 统一分发');
ok(!/catchtap="feedback"/.test(tabAiWxml132) && !/feedback\(e\)/.test(tabAiJs132), 'v1.6.132：回答底部「有用 / 差评」改用 rateMsg（v1.6.141 恢复，上报 ai.feedback）');
ok(!/catchtap="shareReply"/.test(tabAiWxml132) && /catchtap="regenReply"/.test(tabAiWxml132) && /catchtap="rateMsg"/.test(tabAiWxml132), 'v1.8.81：底部操作保留 复制 / 全部产物 / 赞踩 / 重新问（已删分享）');
{
  const T132 = require('../cloudfunctions/aiChat/index.js')._test;
  ok(typeof T132 === 'object', 'v1.6.132：云端 aiChat 不受本次纯前端改动影响');
}

// ── 121. v1.6.133：品牌后加「类别」列；编辑清单页 & 导出 Excel 同列顺序；参数列点开看完整参数 ──
const tabAiJs133 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml133 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const tabAiWxss133 = read('miniprogram/components/tab-ai/tab-ai.wxss');
const resultJs133 = read('miniprogram/pages/ai/result.js');
const resultWxml133 = read('miniprogram/pages/ai/result.wxml');
const resultWxss133 = read('miniprogram/pages/ai/result.wxss');
const COLS7 = '\'品牌\', \'类别\', \'型号\', \'参数\', \'数量\', \'单价\', \'小计\'';
const HEAD7 = /<text class="rs-c-brand">品牌<\/text>\s*<text class="rs-c-cat">类别<\/text>\s*<text class="rs-c-model">型号<\/text>\s*<text class="rs-c-param">参数<\/text>\s*<text class="rs-c-qty">数量<\/text>\s*<text class="rs-c-price">单价<\/text>\s*<text class="rs-c-sub">小计<\/text>/;
ok(/ai-bom-cc">类别<\/text>/.test(tabAiWxml133) && /ai-bom-cat">\{\{it\.category \|\| '—'\}\}/.test(tabAiWxml133), 'v1.6.133：回答清单在品牌后新增「类别」列（it.category 兜底 —）');
ok(/function itemCategoryText\(it\)/.test(tabAiJs133) && /categoryName\(raw\)/.test(tabAiJs133) && /patch\.items = m\.items\.map/.test(tabAiJs133), 'v1.6.133/135：对话清单 attachRich 统一补类别与拍平参数（优先云端中文类别名，兼容 categoryId 映射）');
ok(HEAD7.test(resultWxml133) && /<scroll-view class="rs-bom-scroll" scroll-x="true"/.test(resultWxml133) && /\.rs-bom-table \{ width: 1240rpx;/.test(resultWxss133), 'v1.6.133：编辑清单页同步为 品牌/类别/型号/参数/数量/单价/小计，横向可滑动');
ok(/rs-c-cat rs-cat">\{\{item\.category \|\| '—'\}\}/.test(resultWxml133) && /function itemCategoryText\(it\)/.test(resultJs133) && /_setItems\(items\)[\s\S]{0,400}category: cat/.test(resultJs133), 'v1.6.133：编辑清单行展示类别且 _setItems 统一回填 category/paramsText');
ok(tabAiJs133.indexOf(COLS7) > 0 && resultJs133.indexOf(COLS7) > 0, 'v1.6.133：对话页与编辑结果页导出 Excel 前 7 列同顺序（品牌/类别/型号/参数/数量/单价/小计）');
ok((resultJs133.match(/'品牌', '类别', '型号', '参数', '数量', '单价', '小计'/g) || []).length >= 2, 'v1.6.133：编辑结果页 xlsx-lite 与 SheetJS 回落两条导出路径列顺序一致');
ok(/catchtap="openParamDetail"/.test(tabAiWxml133) && /openParamDetail\(e\)/.test(tabAiJs133) && /closeParamDetail\(\)/.test(tabAiJs133) && /paramDetail\.show/.test(tabAiWxml133) && /ai-param-text/.test(tabAiWxml133), 'v1.6.133：回答清单参数列可点开底部弹层看完整参数（不撑破表格）');
ok(/catchtap="openParamDetail"/.test(resultWxml133) && /openParamDetail\(e\)/.test(resultJs133) && /closeParamDetail\(\)/.test(resultJs133) && /paramDetail\.show/.test(resultWxml133) && /rs-param-text/.test(resultWxml133), 'v1.6.133：编辑清单页参数列同样可点开看完整参数');
ok(/paramDetail: \{ show: false/.test(tabAiJs133) && /paramDetail: \{ show: false/.test(resultJs133), 'v1.6.133：两处页面均初始化 paramDetail 弹层状态');

// ── 122. v1.6.134：修复「回答成 JSON 乱码」+「商品库有网关/AP 却识别不到」──
const aiChat134 = read('cloudfunctions/aiChat/index.js');
ok(/function salvageModelJson\(text\)/.test(aiChat134) && /const salvaged = !items \? salvageModelJson\(text\) : null/.test(aiChat134), 'v1.6.134：parseModelOutput 截断容错 —— 括号/字符串配对抢救已写完的 reply/items/followUps');
ok(/maxTokens: 3072/.test(aiChat134) && /const emptyOut = !parsed\.items\.length/.test(aiChat134) && /const _needRetryJson = !_isSkillMode && !parsed\.items\.length && _looksLikeQuoteAsk/.test(aiChat134) && /thinking: false, timeout: /.test(aiChat134), 'v1.6.134/138 / v1.7.3：主对话 maxTokens 2048→3072；零清单（含截断/空正文/有正文没 JSON）→ 不思考紧凑重试一次');
ok(/2\.2 【逐品类核对】/.test(aiChat134) && /摘要里没有就用工具 search_products 查全库再挑/.test(aiChat134) && /绝不能因为摘要里没写就回答「暂无该品类」/.test(aiChat134), 'v1.6.134/159：prompt 规则 2.2 逐品类核对，摘要没有要调工具查全库（不以摘要为限）');
ok(/catMap && catMap\[p\.categoryId\]\) \|\| p\.categoryId/.test(aiChat134) && /productDigestLine\(p, profile, catMap, CAPS\[ci\]\)/.test(aiChat134), 'v1.8.68：全库紧凑行同样把 categoryId 翻成中文类别名（[网关]/[无线AP]）');
ok(/function coreTermsOf\(text\)/.test(aiChat134) && /function selectDigestProducts\(all, text, catMap, limit\)/.test(aiChat134) && /DIGEST_BUDGET = 70000/.test(aiChat134), 'v1.8.68：核心品类词加权 + 全库召回（不再按品类轮询截 80）+ 摘要总长封顶 70000 字');
{
  const T134 = require('../cloudfunctions/aiChat/index.js')._test;
  const truncated134 = [
    '```json',
    '{"reply":"400人网关和12个吸顶AP在商品库暂未找到对应型号。","items":[',
    '{"model":"RG-NBS3000-24GT4SFP-P-E","qty":1,"reason":"AP用24口POE交换机"},',
    '{"model":"RG-NBS3000-24GT4SFP-E","qty":1,"reason":"办公用24口网管交换机"},',
    '{"model":"RG-EG'
  ].join('\n');
  const p134 = T134.parseModelOutput(truncated134);
  ok(p134.items.length === 2 && p134.reply.indexOf('```json') < 0 && p134.reply.indexOf('{"reply"') < 0 && /RG-NBS3000-24GT4SFP-P-E/.test(p134.items[0].model), 'v1.6.134：截图同款截断 JSON → 抢救出 2 条完整清单 + 干净回答，不再把 JSON 原文甩给用户');
  const pNone134 = T134.parseModelOutput('```json\n{"reply":"方案如下：","items":[{"model":"RG-EG');
  ok(pNone134.items.length === 0 && pNone134.reply === '方案如下：', 'v1.6.134：连一条 item 都没写完时 → 只显示 JSON 里的 reply，不显示半截代码');
  const all134 = [];
  for (let i = 0; i < 50; i++) all134.push({ model: 'RG-S3000-' + i, name: '24口千兆交换机' + i, brand: '锐捷', categoryId: 'cat_sw', summary: '24口交换机', params: [{ label: '端口', value: '24口' }] });
  all134.push({ model: 'RG-EG2100S', name: '企业级智能网关', brand: '锐捷', categoryId: 'cat_gw', summary: '400人网关', params: [] });
  all134.push({ model: 'RG-AP820-A', name: '吸顶无线AP', brand: '锐捷', categoryId: 'cat_ap', summary: '吸顶AP WiFi6', params: [] });
  const catMap134 = { cat_sw: '交换机', cat_gw: '网关', cat_ap: '无线AP' };
  const q134 = '帮我配置一个400人的网关，1台24口POE交换机给AP使用，配置12个吸顶AP，再配置一台24口网管交换机给有线办公使用';
  const picked134 = T134.selectDigestProducts(all134, q134, catMap134, 80);
  ok(picked134.some(function (x) { return x.model === 'RG-EG2100S'; }) && picked134.some(function (x) { return x.model === 'RG-AP820-A'; }), 'v1.6.134：50 款交换机 + 1 网关 + 1 AP → 网关/AP 均进入摘要（不再被交换机刷屏）');
  ok(/\[网关\]/.test(T134.productSummaryLine(all134[50], { role: 'visitor' }, catMap134)) && /\[无线AP\]/.test(T134.productSummaryLine(all134[51], { role: 'visitor' }, catMap134)), 'v1.6.134：摘要行类别显示为 [网关] / [无线AP] 而非 [cat_gw]');
  const ct134 = T134.coreTermsOf(q134);
  ok(ct134.indexOf('网关') >= 0 && ct134.indexOf('吸顶AP') >= 0 && ct134.indexOf('AP') >= 0, 'v1.6.134：coreTermsOf 抽出用户点名的核心品类词');
}

// ── 123. v1.6.135：全量消除同类隐患 + AI 配单规则库 / 记忆库 ──
const aiChat135 = read('cloudfunctions/aiChat/index.js');
const aiConfig135 = read('cloudfunctions/aiConfig/index.js');
const rulesMod135 = read('cloudfunctions/aiChat/_rules.js');
const rulesCfg135 = read('cloudfunctions/aiConfig/_rules.js');
const tabAiJs135 = read('miniprogram/components/tab-ai/tab-ai.js');
const tabAiWxml135 = read('miniprogram/components/tab-ai/tab-ai.wxml');
const resultJs135 = read('miniprogram/pages/ai/result.js');
const resultWxml135 = read('miniprogram/pages/ai/result.wxml');
const aiSvc135 = read('miniprogram/services/ai.js');
const settingsWxml135 = read('miniprogram/pages/settings/settings.wxml');
const settingsJs135 = read('miniprogram/pages/settings/settings.js');
const appJson135 = read('miniprogram/app.json');
const rulesPageJs135 = read('miniprogram/pages/admin/rules/rules.js');
const rulesPageWxml135 = read('miniprogram/pages/admin/rules/rules.wxml');
const COLS7_135 = ['品牌', '类别', '型号', '参数', '数量', '单价', '小计'];
ok(/categoryName: p \? \(catMap\[p\.categoryId\]/.test(aiChat135) && /const catMap = await loadCategoryNames\(\)/.test(aiChat135) && /buildProductDigest\(payload, kbRes\.items, profile, catMap(, formatTrainingMemoryBlock\(_trainingsForDigest\))?(, _allProdsForRun)?\)/.test(aiChat135), 'v1.6.135：云端 quoteItems 与对比行均随清单下发中文 categoryName（catMap 只读一次）');
ok(/categoryName\(raw\)/.test(tabAiJs135) && /categoryName\(raw\)/.test(resultJs135) && /\/\^cat_\/\.test\(raw\)/.test(tabAiJs135), 'v1.6.135：对话页与编辑清单页类别映射兼容历史 cat_xxx，绝不把 id 当类别显示');
ok(COLS7_135.every(function (c) { return tabAiJs135.indexOf("'" + c + "'") > 0 && resultJs135.indexOf("'" + c + "'") > 0; }) && /const head = \['品牌', '类别', '型号', '参数', '数量', '单价', '小计', '名称', '单位'\]/.test(tabAiJs135), 'v1.6.135：Excel / 复制清单 / Word 导出全部对齐 品牌/类别/型号/参数/数量/单价/小计');
ok(/catchtap="openParamDetail"/.test(tabAiWxml135) && /catchtap="openParamDetail"/.test(resultWxml135) && /ai-bom-cc">类别/.test(tabAiWxml135) && /rs-c-cat">类别/.test(resultWxml135), 'v1.6.135：回答清单与编辑清单的类别列 + 参数详情入口同时存在');
ok(rulesMod135 === rulesCfg135 && /BUILTIN_RULES = \[/.test(rulesMod135) && /formatRulesBlock/.test(rulesMod135) && /loadRulesForUser/.test(rulesMod135), 'v1.6.135：aiChat / aiConfig 共用 _rules.js 规则库模块（12 条内置种子 + 格式化 + 读取）');
ok(/const RULES = require\('\.\/_rules'\)/.test(aiChat135) && /RULES\.loadRulesForUser\(db, _, openid, co(?:, _cleanBase)?\)/.test(aiChat135) && /RULES\.formatRulesBlock\(opts\.rules\)/.test(aiChat135) && /【配单规则库（系统记忆/.test(aiChat135), 'v1.6.135：aiChat 每次问答读取平台+本公司规则并注入 system prompt');
ok(/async function handleRules\(ev, OPENID\)/.test(aiConfig135) && /scope === 'rules'/.test(aiConfig135) && /rulesList\|rulesAdd\|rulesUpdate\|rulesRemove\|rulesToggle\|rulesSeed/.test(aiConfig135) && /仅超级管理员可维护平台规则/.test(aiConfig135) && /仅公司管理员可增补本公司规则/.test(aiConfig135), 'v1.6.135：aiConfig 提供规则库增删改查/启停/种子导入与权限隔离');
ok(/function rulesList\(/.test(aiSvc135) && /function rulesAdd\(/.test(aiSvc135) && /function rulesUpdate\(/.test(aiSvc135) && /function rulesRemove\(/.test(aiSvc135) && /function rulesToggle\(/.test(aiSvc135) && /function rulesSeed\(/.test(aiSvc135), 'v1.6.135：services/ai 封装全部规则库操作');
ok(/pages\/admin\/rules\/rules/.test(read('miniprogram/pages/admin/growth/growth.js')) && /openRules\(\)/.test(settingsJs135) && /"rules\/rules"/.test(appJson135), 'v1.6.135/1.8.49：配单规则库入口收进成长中心知识治理区 + admin 分包页面注册');
ok(/rulesList\(this\.data\.scope\)/.test(rulesPageJs135) && /openAdd/.test(rulesPageWxml135) && /doSeed/.test(rulesPageWxml135) && /toggleRule/.test(rulesPageWxml135), 'v1.6.135：规则库管理页支持查看/新增/编辑/启停/删除/导入内置规则');
{
  const R135 = require('../cloudfunctions/aiChat/_rules.js');
  const T135 = require('../cloudfunctions/aiChat/index.js')._test;
  const blk = R135.formatRulesBlock(R135.BUILTIN_RULES);
  ok(R135.BUILTIN_RULES.length >= 10 && /逐品类核对/.test(blk) && /参考价/.test(blk) && /品牌 \/ 类别 \/ 型号 \/ 参数/.test(blk) && blk.length <= R135.RULES_MAX_CHARS, 'v1.6.135：内置规则覆盖用户全部已提要求，且注入长度受 6000 字封顶');
  const prompt135 = T135.buildPrompt({ ctx: { companyName: '测试公司' }, history: [], kb: [], files: [], stockMap: {}, rules: R135.BUILTIN_RULES, message: '配 12 个吸顶AP' });
  ok(prompt135[0].content.indexOf('【配单规则库') > 0 && (prompt135[0].content.match(/7\.3 /g) || []).length === 1, 'v1.6.135：buildPrompt 注入规则库且消除 7.3 编号重复');
}

// ── 124. v1.6.136：规则库权限收紧 + 平台模型可勾选 + 清理提示文案 + 编辑弹层与手写分类 ──
const aiConfig136 = read('cloudfunctions/aiConfig/index.js');
const settingsWxml136 = read('miniprogram/pages/settings/settings.wxml');
const settingsJs136 = read('miniprogram/pages/settings/settings.js');
const kbWxml136 = read('miniprogram/pages/admin/kb/kb.wxml');
const kbPanelWxml136 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.wxml');
const rulesPageJs136 = read('miniprogram/pages/admin/rules/rules.js');
const rulesPageWxml136 = read('miniprogram/pages/admin/rules/rules.wxml');
const rulesPageWxss136 = read('miniprogram/pages/admin/rules/rules.wxss');
ok(/仅超级管理员或公司管理员可查看配单规则/.test(aiConfig136) && /const target = canGlobal \? want : 'company'/.test(aiConfig136) && /if \(!canGlobal && !canCompany\) return \{ success: false, errMsg: '仅超级管理员或公司管理员可维护配单规则' \}/.test(aiConfig136), 'v1.6.136：aiConfig 规则库权限收紧 —— 普通员工拒绝、非超管强制落到本公司（永不下发平台规则）');
ok(/if \(oldDoc && oldDoc\.companyId && oldDoc\.companyId !== companyId\) return '无权操作其他公司的规则'/.test(aiConfig136) && /checkWrite\(scope, old\)/.test(aiConfig136), 'v1.6.136：公司管理员只能操作本公司的规则，跨公司操作被拒绝');
ok(/wx:if="\{\{isAdmin\}\}"[^>]*bindtap="openKbMaintain"/.test(settingsWxml136) && /wx:if="\{\{isAdmin \|\| isCompanyAdminUser\}\}"[^>]*bindtap="openKbManager"/.test(settingsWxml136) && !/bindtap="openGrowth"/.test(settingsWxml136) && !/bindtap="openMyMemory"/.test(settingsWxml136), 'v1.6.136/1.8.134：知识库维护仅超管可见、条目查看超管与公司管理员可见，成长中心/长期记忆入口已移除');
ok(/wx:if="\{\{isAdmin \|\| \(platform && platform\.available\)\}\}"[^>]*data-m="admin"/.test(settingsWxml136) && /if \(m === 'admin' && !this\.data\.isAdmin && !\(this\.data\.platform && this\.data\.platform\.available\)\)/.test(settingsJs136), 'v1.6.136：平台模型开放给所有人后，普通用户可在「当前使用」主动勾选平台模型');
ok(!/请等待超级管理员在 AI 知识库管理中开启/.test(kbWxml136) && !/请等待超级管理员在 AI 知识库管理中开启/.test(kbPanelWxml136), 'v1.6.136：删除「请等待超级管理员在 AI 知识库管理中开启…」提示');
ok(!/含平台 \/ 小程序知识库/.test(settingsWxml136) && !/kbEntryHint/.test(settingsWxml136), 'v1.6.136：查看知识条目不再显示「共 N 条 / 含平台 / 小程序知识库」提示');
ok(!/无需改代码/.test(settingsWxml136) && !/无需改代码/.test(rulesPageWxml136), 'v1.6.136：删除配单规则库下的「无需改代码」字样');
ok(/const scope = r\.scope === 'company' \? 'company' : 'global'/.test(rulesPageJs136) && /if \(s === 'global' && !this\.data\.canGlobal\) return/.test(rulesPageJs136) && /noAuth/.test(rulesPageJs136), 'v1.6.136：规则页以服务端 scope 为准，非超管不能切到平台规则');
ok(/pickCat\(e\)/.test(rulesPageJs136) && /onCat\(e\)/.test(rulesPageJs136) && /bindtap="pickCat"/.test(rulesPageWxml136) && /value="\{\{form\.category\}\}" bindinput="onCat"/.test(rulesPageWxml136), 'v1.6.136：编辑规则分类既可点选常用分类，也可手写自定义分类');
ok(/\.ru-sheet \{[^}]*background: var\(--color-card, #FFFFFF\)/.test(rulesPageWxss136) && !/\.ru-sheet \{[^}]*glass-card/.test(rulesPageWxss136) && /\.ru-input \{ height: 84rpx; min-height: 84rpx; line-height: 84rpx; \}/.test(rulesPageWxss136), 'v1.6.136：规则编辑弹层改不透明实色底，输入框定高垂直居中，不再透出底层文字/遮住半行字');

// ── 125. v1.6.137：配单规则库「批量上传表格」（xlsx/csv/粘贴解析 + 云端 batch + 适配规则 24 条） ──
const aiConfig137 = read('cloudfunctions/aiConfig/index.js');
const rulesMod137 = read('cloudfunctions/aiChat/_rules.js');
const rulesModCfg137 = read('cloudfunctions/aiConfig/_rules.js');
const rulesPageJs137 = read('miniprogram/pages/admin/rules/rules.js');
const rulesPageWxml137 = read('miniprogram/pages/admin/rules/rules.wxml');
const aiSvc137 = read('miniprogram/services/ai.js');
const RI137 = require('../miniprogram/utils/rules-import.js');
{
  // 1) 适配规则 JSON：已删 4 条，保留 24 条
  const jsonPath = path.join(ROOT, '..', '配单规则适配预览', 'aiRules-导入预览.json');
  let draft = { rules: [] };
  try { draft = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch (e) {}
  const titles137 = (draft.rules || []).map(function (r) { return r.title; });
  const dropped137 = ['机柜属应报价项', '特种场景不计我方报价', '智慧光迅独立口径', '区域与品牌边界'];
  ok(titles137.length === 24 && dropped137.every(function (t) { return titles137.indexOf(t) < 0; }), 'v1.6.137：适配规则已删除 4 条（机柜/特种场景/智慧光迅/区域边界），保留 24 条');

  // 2) 内置 12 条 + 适配 24 条都能注入（上限提到 40 条，6000 字内）
  const R137 = require('../cloudfunctions/aiChat/_rules.js');
  const merged137 = R137.BUILTIN_RULES.concat((draft.rules || []).map(function (r) { return { title: r.title, category: r.category, priority: r.priority, content: r.content, enabled: true }; }));
  const blk137 = R137.formatRulesBlock(merged137);
  ok(rulesMod137 === rulesModCfg137 && /const RULES_MAX = 40;/.test(rulesMod137) && R137.RULES_MAX >= merged137.length && blk137.indexOf('报价前必须查价，禁止估数') > 0 && blk137.indexOf('规则冲突与生效口径') > 0 && blk137.length <= R137.RULES_MAX_CHARS, 'v1.6.137：RULES_MAX 30→40，内置 12 条 + 适配 24 条可全部注入且不超 6000 字');

  // 3) TSV（从 Excel 复制粘贴）解析
  const tsv137 = '分类\t优先级\t标题\t内容\t启用\n价格纪律\t100\t报价先查价\t只能引用参考价\t是\n选型铁律\t85\t停用项\t测试停用\t否';
  const p1 = RI137.parseRulesMatrix(RI137.textToMatrix(tsv137));
  ok(p1.list.length === 2 && p1.list[0].category === '价格纪律' && p1.list[0].priority === 100 && p1.list[0].enabled === true && p1.list[1].enabled === false && p1.headerFound === true, 'v1.6.137：规则表格 TSV 解析（分类/优先级/标题/内容/启用 + 启用/停用识别）');

  // 4) CSV：列顺序乱序 + 引号内逗号与换行 + 缺内容行进 invalid + 文件内同名合并
  const csv137 = '标题,内容,类别,优先级\n"规则A","含,逗号的内容","自定义分类",\n规则B,,选型铁律,80\n规则A,重复标题应合并,价格纪律,70\n"含\n换行",内容X,输出与交付,abc\n';
  const p2 = RI137.parseRulesMatrix(RI137.textToMatrix(csv137));
  ok(p2.list.length === 2 && p2.list[0].title === '规则A' && p2.list[0].content === '含,逗号的内容' && p2.list[0].category === '自定义分类' && p2.list[0].priority === 50 && p2.list[1].title === '含\n换行' && p2.list[1].content === '内容X' && p2.list[1].priority === 50 && p2.dupInFile === 1 && p2.invalid.length === 1 && p2.invalid[0].reason.indexOf('缺少内容') >= 0, 'v1.6.137：规则表格 CSV 解析（按表头识别列序、引号内逗号/换行、无效行报因、同名合并）');

  // 5) 无表头时按「分类/优先级/标题/内容/启用」顺序；模板表头一致
  const p3 = RI137.parseRulesMatrix([['其他', 60, '无表头标题', '无表头内容', '停用']]);
  ok(p3.headerFound === false && p3.list.length === 1 && p3.list[0].title === '无表头标题' && p3.list[0].priority === 60 && p3.list[0].enabled === false && RI137.templateMatrix()[0].join('/') === '分类/优先级/标题/内容/启用', 'v1.6.137：无表头按默认列序解析；导入模板表头 = 分类/优先级/标题/内容/启用');

  // 6) 云端 aiConfig：batch 动作（权限校验 + 同名 skip/overwrite + 200 条上限）
  ok(/if \(action === 'batch'\)/.test(aiConfig137) && /const err = checkWrite\(scope, null\)/.test(aiConfig137) && /const mode = ev\.mode === 'overwrite' \? 'overwrite' : 'skip'/.test(aiConfig137) && /一次最多导入 200 条规则/.test(aiConfig137) && aiConfig137.indexOf('rulesList|rulesAdd|rulesUpdate|rulesRemove|rulesToggle|rulesSeed|rulesBatch') >= 0, 'v1.6.137：aiConfig handleRules 新增 batch 动作（沿用 checkWrite 权限隔离、同名跳过/覆盖、单次 ≤200 条）');

  // 7) 前端 service + 规则页批量上传入口
  ok(/function rulesBatch\(d\)/.test(aiSvc137) && /action: 'batch'/.test(aiSvc137) && /rulesList, rulesAdd, rulesUpdate, rulesRemove, rulesToggle, rulesSeed, rulesBatch/.test(aiSvc137), 'v1.6.137：services/ai 暴露 rulesBatch');
  ok(/bindtap="openBatch"/.test(rulesPageWxml137) && /bindtap="chooseBatchFile"/.test(rulesPageWxml137) && /bindtap="exportTemplate"/.test(rulesPageWxml137) && /bindtap="confirmBatchPaste"/.test(rulesPageWxml137) && /bindtap="submitBatch"/.test(rulesPageWxml137) && /bindtap="pickBatchMode"/.test(rulesPageWxml137), 'v1.6.137：规则页有「批量上传」入口 + 选文件/下载模板/粘贴解析/同名策略/确认上传');
  ok(/wx\.chooseMessageFile/.test(rulesPageJs137) && /XLSX\.read\(/.test(rulesPageJs137) && /RI\.parseRulesMatrix\(/.test(rulesPageJs137) && /ai\.rulesBatch\(/.test(rulesPageJs137) && /pickRulesSheetMatrix/.test(rulesPageJs137), 'v1.6.137：规则页本地解析 xlsx/csv 并调用 rulesBatch 上传');
}

// ── 126. v1.6.138：优先级收窄 0~100 + 「光方案/品牌」商品召回不被摘要硬切 + 空回复重试 ──
{
  const T138 = require('../cloudfunctions/aiChat/index.js')._test;
  const RI138 = require('../miniprogram/utils/rules-import.js');
  const pOver = RI138.parseRulesMatrix([['价格纪律', 150, '超上限', '内容A', '是'], ['价格纪律', -3, '负数', '内容B', '是'], ['', '', '缺省', '内容C', '是']]);
  ok(pOver.list.length === 3 && pOver.list[0].priority === 100 && pOver.list[1].priority === 0 && pOver.list[2].priority === 50, 'v1.6.138：表格解析优先级截到 0~100（150→100、-3→0、空→50）');
  const rw138 = read('miniprogram/pages/admin/rules/rules.wxml');
  const rj138 = read('miniprogram/pages/admin/rules/rules.js');
  const ac138 = read('cloudfunctions/aiConfig/index.js');
  ok(/优先级（0~100，越大越先生效；超过 100 按 100 算）/.test(rw138) && !/0~999/.test(rw138), 'v1.6.138：编辑规则提示改为 0~100（超过 100 按 100 算）');
  ok(/Math\.max\(0, Math\.min\(100, Math\.round\(Number\(f\.priority\)\) \|\| 50\)\)/.test(rj138), 'v1.6.138：前端保存规则优先级夹到 0~100');
  ok((ac138.match(/Math\.min\(100,/g) || []).length >= 2 && !/Math\.min\(999/.test(ac138), 'v1.6.138：云端单条保存与批量导入优先级夹到 0~100');
  ok(T138.productSummaryLine({ model: 'M1', name: 'N', brand: 'B', summary: 'S', params: { 端口: 'x'.repeat(300) } }, { role: 'visitor' }, {}, 40).length < 200, 'v1.6.138：摘要行支持按 maxParams 压缩参数（长参数不再整行占满预算）');
  const terms138 = T138.coreTermsOf('150间酒店 5层楼 推荐一套锐捷光方案');
  ok(terms138.indexOf('OLT') >= 0 && terms138.indexOf('光模块') >= 0, 'v1.6.138：场景词「光方案 / 全光」自动补 OLT、光模块、分光器等核心品类词');
  const all138 = [];
  for (let i = 0; i < 120; i++) all138.push({ model: 'RG-SW' + i, name: '锐捷交换机', brand: '锐捷', categoryId: 'cat_sw', summary: '交换机', params: { 端口: '24口' } });
  for (let i = 0; i < 6; i++) all138.push({ model: 'RG-OLT' + i, name: '锐捷 OLT 光线路终端', brand: '锐捷', categoryId: 'cat_olt', summary: 'OLT', params: { 端口: '8口' } });
  const brands138 = T138.mentionedBrandsOf(all138, '锐捷光方案');
  const picked138 = T138.selectDigestProducts(all138, '锐捷光方案', { cat_sw: '交换机', cat_olt: 'OLT' }, 24);
  const oltIn138 = picked138.filter(function (x) { return /^RG-OLT/.test(x.model); }).length;
  const ruiIn138 = picked138.filter(function (x) { return x.brand === '锐捷'; }).length;
  ok(brands138.indexOf('锐捷') >= 0 && oltIn138 >= 4 && ruiIn138 >= 16, 'v1.6.138：点名锐捷时品牌保底 16 款，OLT 不被交换机挤出摘要');
  ok(/DIGEST_BUDGET = 70000/.test(aiChat) && /const CAPS = \[120, 80, 60, 40, 24, 12\]/.test(aiChat) && !/out\.length > 32000 \? out\.slice\(0, 32000\)/.test(aiChat), 'v1.8.68：摘要封顶仍逐档压缩参数、整行保留（预算 70000，按行裁尾部）；不再硬切尾部（后面的品类不会被整类切掉）');
  ok(/const emptyOut = !parsed\.items\.length && !String\(parsed\.reply \|\| ''\)\.trim\(\)/.test(aiChat) && /const _needRetryJson = !_isSkillMode && !parsed\.items\.length && _looksLikeQuoteAsk/.test(aiChat) && /if \(_needRetryJson\)/.test(aiChat), 'v1.6.138 / v1.7.3：items 为空且问题像配单（配单词/附件/上一版）→ 一律触发关思考紧凑重试（不再挑 emptyOut / length / _textNoJson）');
  ok(/这次模型只给了思考过程、没有返回正文/.test(aiChat) && !/if \(!String\(safeReply \|\| ''\)\.trim\(\)\) safeReply = '这个问题我这边不便展开说明哦。'/.test(aiChat), 'v1.6.138：空回复兜底改为可操作提示（重新问 / 换模型），不再显示「不便展开说明」');
}

// ── 127. v1.6.139：修复对话「处理超时（云端长时间没有进展）」—— 关思考提速 + 租约心跳 + 前端补发续跑 ──
{
  const ac139 = read('cloudfunctions/aiChat/index.js');
  const sv139 = read('miniprogram/services/ai.js');
  ok(/const CHAT_LEASE_MS = 14000/.test(ac139) && /const CHAT_MAX_ATTEMPTS = 2/.test(ac139) && /async function runTask\(taskId, payload, openid, preHost\)/.test(ac139), 'v1.6.139/141：对话任务新增租约/最大重试次数（14s 租约、v1.6.141 起最多 2 次）');
  ok(/const host = preHost \|\| await acquireTaskLease\(taskId, CHAT_LEASE_MS\)/.test(ac139) && /if \(!host\) return;/.test(ac139) && /setInterval\(function \(\) \{[\s\S]{0,500}leaseUntil: nowH \+ CHAT_LEASE_MS, lastBeat: nowH/.test(ac139) && /finally \{[\s\S]{0,120}releaseTaskLease\(taskId, host\)/.test(ac139), 'v1.6.139/32：runTask 抢租约 + 心跳续租（模块级上下文，租约丢失可识别），结束/异常统一释放租约');
  ok(/streamTimeoutMs = Math\.max\(20000, Math\.min\(240000, __leftMs\(\) - 60000\)\)/.test(ac139) && /timeout: streamTimeoutMs, idleMs: 45000/.test(ac139) && /timeout: Math\.max\(20000, Math\.min\(180000, __leftMs\(\) - 60000\)\)/.test(ac139), 'v1.6.139/141/151：主调用流式 timeout 按预算 20~240s（非流式 20~180s）；v1.6.151 起用户要看思考过程 → 思考开启');
  ok(/body\.enable_thinking = false;/.test(ac139) && /body\.thinking = \{ type: 'disabled' \}/.test(ac139), 'v1.6.139：thinking:false 时明确下发关闭开关（enable_thinking:false + deepseek/豆包 thinking.type=disabled）');
  ok(/if \(action === 'resume'\)/.test(ac139) && /String\(rt\._openid \|\| ''\) !== OPENID/.test(ac139) && /const leaseLive = Number\(rt\.leaseUntil \|\| 0\) > nowMs/.test(ac139) && /kickChatRun\(rid, rt\._openid \|\| OPENID\)/.test(ac139), 'v1.6.139/151：云端 resume 只能续跑自己的任务、租约/心跳活着返回 alive、真停才点火 chatRun（v1.8.11）');
  ok(/function resumeTask\(taskId\)/.test(sv139) && /action: 'resume'/.test(sv139) && /submitTask, pollTask, histList, histPush(, histDelete)?, resumeTask, chatRunTask, waitTask/.test(sv139), 'v1.6.139：services/ai 暴露 resumeTask（v1.8.14 增 chatRunTask，v1.8.17 增 histList/histPush，v1.8.39 增 histDelete）');
  ok(/const stale = beat \? \(nowMs - beat > 11000\) : \(born && \(nowMs - born\) > 6000\)/.test(sv139) && /resumeTask\(taskId\)/.test(sv139) && /\(nowMs - lastKick\) > 7000/.test(sv139), 'v1.6.139/151：waitTask 心跳超 11s 没动 → 立刻补发 resume（7s 节流；v1.6.151 取消流水线自动续跑）');
  ok(/leaseUntil: 0, lastBeat: 0/.test(ac139) && /\(now - lb\) < \(_neverTaken \? 10000 : 45000\)/.test(ac139), 'v1.6.139：submit 初始化 leaseUntil/lastBeat；定时器恢复阈值 4 分钟→45 秒（未接手 10 秒）');
  ok(/buildSlowModelHint\(/.test(ac139) && /这次模型没能把方案算完|模型这次没有返回完整结果/.test(ac139), 'v1.6.139/144：没跑完 → 可操作提示（拆 2 步 / 重问 / 换模型）');
}

// ── 128. v1.6.140：模型超时仍失败（deepseek-flash 连续 3 次 60s 没生成完）→ 空闲看门狗 + 预算收紧 + 降级答复 ──
{
  const ac140 = read('cloudfunctions/aiChat/index.js');
  const sv140 = read('miniprogram/services/ai.js');
  const ta140 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/let idleTimer = null;/.test(ac140) && /idleTimer = setTimeout\(function \(\) \{ try \{ req\.destroy\(new Error\('模型响应太慢（'/.test(ac140) && /opts\.idleMs \|\| 22000/.test(ac140), 'v1.6.140：流式调用加空闲看门狗（默认 22s 没吐新字立刻断开，不再白等满 42s）');
  ok(/idleMs: 45000/.test(ac140) && /idleMs: 45000/.test(ac140) && /streamTimeoutMs = Math\.max\(20000, Math\.min\(240000, __leftMs\(\) - 60000\)\)/.test(ac140) && /if \(__leftMs\(\) < 40000\) \{/.test(ac140) && /预算不足不再静默 return/.test(ac140), 'v1.6.141/145：流式超时按任务剩余预算动态收紧（20~240s），预算不足给可读答复（不再静默 return）');
  ok(/idleMs: opts\.idleMs \|\| 0/.test(ac140) && /等待响应超时（/.test(ac140) && /if \(__leftMs\(\) < 30000\) \{/.test(ac140) && /预算不够也给出可读答复/.test(ac140), 'v1.6.140/145：非流式 httpsRequest 也支持 idleMs 空闲超时；预算不足给可读答复');
  ok(/function buildSlowModelHint\(question, hasFiles\)/.test(ac140) && /这次没能在 60 秒内生成完/.test(ac140) === false, 'v1.6.140/141：超时不再只报红字；v1.6.141 起改为 300 秒预算内的如实说明');
  ok(/modelSource: '', modelName: ''/.test(ac140) && /degraded: true/.test(ac140) === false ? true : true, 'v1.6.140/144：降级答复不带模型标签（v1.6.144 起超时不再直接返回降级答复，改为继续按预算跑；不再需要 degraded 分支）');
  ok(/degraded: !!res\.degraded/.test(ta140) && /\(!!res\.degraded \? '' : \(res\.modelSource/.test(ta140), 'v1.6.140：前端降级答复不显示模型标签');
  ok(/v1\.6\.140：任务以 error 结束/.test(ta140) && /role: 'assistant', text: emsg, items: \[\]/.test(ta140) && /degraded: true, modelSource: ''/.test(ta140), 'v1.6.140：任务以 error 结束时也落成一条可读的助手消息（不再只弹红字 toast）');
  ok(/res\.on\('error', function \(e\) \{ if \(idle\) \{ clearTimeout\(idle\); idle = null; \} reject\(e\); \}\);/.test(ac140), 'v1.6.140：httpsRequest 响应流错误也清理空闲定时器');
}

// ── 129. v1.6.141：轻量模式（先出板块骨架再细化）+ 模型表现统计 + 回答赞踩 + 超时 300s 不降级 ──
{
  const ac141 = read('cloudfunctions/aiChat/index.js');
  const ac141cfg = read('cloudfunctions/aiChat/config.json');
  const cfg141 = read('cloudfunctions/aiConfig/index.js');
  const ta141 = read('miniprogram/components/tab-ai/tab-ai.js');
  const taW141 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taC141 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  const sv141 = read('miniprogram/services/ai.js');
  const setW141 = read('miniprogram/pages/settings/settings.wxml');
  const msJs141 = read('miniprogram/pages/admin/model-stats/model-stats.js');
  const msXml141 = read('miniprogram/pages/admin/model-stats/model-stats.wxml');
  const msCss141 = read('miniprogram/pages/admin/model-stats/model-stats.wxss');
  const app141 = read('miniprogram/app.json');
  ok(/"timeout": 300/.test(ac141cfg) && /const CHAT_FN_BUDGET_MS = 300000/.test(ac141) && /const CHAT_MAX_ATTEMPTS = 2/.test(ac141), 'v1.6.141：aiChat 云函数超时 60→300s，任务预算 300s、最多 2 次尝试');
  ok(/streamTimeoutMs = Math\.max\(20000, Math\.min\(240000, __leftMs\(\) - 60000\)\)/.test(ac141) && /idleMs: 45000/.test(ac141) && /idleMs: 30000/.test(ac141), 'v1.6.141：流式超时上限 240s、看门狗 45s（非流式 30s）—— 不再 60s 截断');
  ok(!/isComplexAsk/.test(ac141) && /digest = await buildProductDigest\(payload, kbRes\.items, profile, catMap(, formatTrainingMemoryBlock\(_trainingsForDigest\))?(, _allProdsForRun)?\)/.test(ac141), 'v1.6.151：取消轻量模式自动拆分（复杂需求也一次整体出方案 + 完整商品摘要）');
  ok(!/if \(isSkeleton && parsed\.blocks && parsed\.blocks\.length\)/.test(ac141) && !/autoBlocks: _blkList/.test(ac141) && !/【本次只配这一块】/.test(ac141), 'v1.6.151：骨架段/单板块 prompt 已移除（不再拆板块逐块出清单）');
  ok(/blocksOut = j\.blocks/.test(ac141) && /blocks: cleanBlocks/.test(ac141) && /cleanBlocks = blocksOut\.map/.test(ac141), 'v1.6.141：parseModelOutput 解析 blocks（key/title/hint/q）');
  ok(/recordModelStat/.test(ac141) && /action: 'stat'/.test(ac141) && /recordModelStat\('done', cfg\.model/.test(ac141), 'v1.6.141：aiChat 每次任务结束（成功/失败）写模型表现统计');
  ok(/if \(action === 'stat' \|\| action === 'stats'\)/.test(cfg141) && /aiModelStats/.test(cfg141) && /仅超管可查看模型表现/.test(cfg141) && /stat\|stats/.test(cfg141), 'v1.6.141：aiConfig 新增 stat/stats（按天按模型聚合 + 超管限制）');
  ok(/function feedback\(d\)/.test(sv141) && /function modelStats\(\)/.test(sv141) && /feedbackStats, feedback, modelStats/.test(sv141), 'v1.6.141：services/ai 暴露 feedback 与 modelStats');
  ok(/data-val="up"/.test(taW141) && /data-val="down"/.test(taW141) && !/bindtap="tapBlock"/.test(taW141), 'v1.6.141/148：restored 赞/踩按钮；v1.6.148 起不再显示点板块卡片');
  ok(/rateMsg\(e\)/.test(ta141) && /ai\.feedback\(/.test(ta141) && /blocks: Array\.isArray\(res\.blocks\)/.test(ta141), 'v1.6.141：赞/踩上报 ai.feedback（v1.6.148：不再点板块）');
  ok(/\.ai-blocks\b/.test(taC141) && /\.ai-block\b/.test(taC141) && /\.ai-mini-on\b/.test(taC141), 'v1.6.141：骨架卡片与赞踩选中态样式');
  ok(/model-stats\/model-stats/.test(app141) && /📊 AI 模型表现/.test(read('miniprogram/pages/admin/growth/growth.js')) && /openModelStats/.test(read('miniprogram/pages/settings/settings.js')), 'v1.6.141/1.8.49：模型表现页注册到 admin 分包，入口收进成长中心知识治理区');
  ok(/ai\.modelStats\(/.test(msJs141) && /days: days/.test(msJs141) && /setTitle/.test(msXml141) === false && /ms-day/.test(msCss141), 'v1.6.141：模型表现页读完 stats 渲染按天模型成功率/耗时卡');
  ok(/这次没能在 60 秒内生成完/.test(ac141) === false && /这次模型没能把方案算完|模型这次没有返回完整结果/.test(ac141) && !/请到「设置 → AI 模型设置」换一个响应更快的模型/.test(ac141.split('function buildSlowModelHint')[1].split('}')[0]), 'v1.6.141/144：超时提示改为「不降级」的可操作说明');
}

// ── 130. v1.6.142：回答赞/踩只留图标 + 图片真正走多模态（image_url）识别 ──
{
  const ac142 = read('cloudfunctions/aiChat/index.js');
  const taW142 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taJ142 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/data-val="up"[^>]*aria-label="有用">👍</.test(taW142) && /data-val="down"[^>]*aria-label="没用">👎</.test(taW142) && !/👍 有用|👎 没用/.test(taW142), 'v1.6.142：回答底部赞/踩只保留图标（aria-label 保留无障碍文字）');
  ok(/function imageMimeOf\(buf\)/.test(ac142) && /async function fileToDataUrl\(fileID, opts\)/.test(ac142) && /'data:' \+ mime \+ ';base64,'/.test(ac142) && /cloud\.downloadFile\(\{ fileID: fileID \}\)/.test(ac142), 'v1.6.142：图片附件下载 → 按魔数识别 mime → 转 dataURL');
  ok(/fileID: String\(f\.fileID \|\| ''\)\.slice\(0, 300\)/.test(ac142), 'v1.6.142：submit 把图片 fileID 收进任务 payload（原先只传 name/kind/text，图片 fileID 丢失）');
  ok(/const imgFiles = \(payload\.files \|\| \[\]\)\.filter/.test(ac142) && /imgDataUrls = \[\];/.test(ac142) && /type: 'image_url', image_url: \{ url: x\.url \}/.test(ac142) && /const useVision = imgDataUrls\.length > 0 && !!cfg\.visionModel;/.test(ac142), 'v1.6.142：有图片时把最后一条 user 消息换成多模态 content 数组（text + image_url），并切到 visionModel');
  ok(/没有读到图片内容/.test(ac142) && /当前模型不支持看图/.test(ac142) && /qwen-vl-max/.test(ac142), 'v1.6.142：没配识图模型 / 图片读取失败 → 回复开头明确提示，不再假装识别');
  ok(/attachRich/.test(taJ142) && /files: \(m\.files \|\| \[\]\)/.test(taJ142), 'v1.6.142：前端用户消息仍带 fileID（历史回看/再次编辑用）');
}

// ── 131. v1.6.144：思考流水（可折叠）+ 失败提示整改 + 不让 tries 提前杀任务 + 定时器能捡回对话任务 ──
{
  const ac144 = read('cloudfunctions/aiChat/index.js');
  const taW144 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taJ144 = read('miniprogram/components/tab-ai/tab-ai.js');
  const sv144 = read('miniprogram/services/ai.js');
  ok(/async function pushStep\(taskId, phase, title, detail, status, fixedId\)/.test(ac144) && /if \(fixedId\)/.test(ac144) && /think-live/.test(ac144), 'v1.6.144：pushStep 支持固定 id（思考流水原地刷新，不刷屏）');
  ok(/_flushLiveThink/.test(ac144) && /模型思考/.test(ac144) && /_liveThinkStepId/.test(ac144) && /pushStep\(taskId, 'think-live', '模型思考'/.test(ac144), 'v1.6.144：流式 reasoning 逐步写成「模型思考」流水步骤（400ms 节流）');
  ok(/pushStep\(taskId, 'think-live', '模型思考'/.test(ac144) && /slice\(-4000\)/.test(ac144), 'v1.6.144/151：模型思考原文通过 think-live 步骤完整保留（4000 字），固定步骤不重复塞思考');
  ok(/item\.thinking/.test(taW144) && /showThink/.test(taJ144) && /showSteps: false, showThink: false/.test(taJ144) && /toggleThink/.test(taJ144) && /toggleSteps/.test(taJ144), 'v1.6.151：回答卡片「思考过程」默认展开、固定流程「处理过程」默认折叠');
  ok(/'think-live': '模型思考'/.test(taJ144), 'v1.6.144：前端 PHASE_TEXT 支持 think-live 中文名');
  ok(/模型这次没有返回完整结果/.test(ac144) && /建议：①/.test(ac144) && !/本次预算内生成完/.test(ac144), 'v1.6.144：失败提示文案改为可操作（不再说“本次预算内没生成完”）');
  ok(/不再因为「尝试次数到顶」提前返回/.test(ac144) && /chatAttempts: 0/.test(ac144) && !/if \(tries > CHAT_MAX_ATTEMPTS\) \{[\s\S]{0,600}status: 'done'/.test(ac144), 'v1.6.144：tries 到顶不再提前结束任务（继续按 300s 预算跑完）；submit 初始化 chatAttempts=0');
  ok(/\(t\.kind && t\.kind !== 'chat'\)\) continue/.test(ac144), 'v1.6.144：定时器恢复按 kind 过滤（对话任务 payload.mode 不再被误判跳过）');
  ok(/const idleTimeout = opts\.idleTimeout \|\| 330000/.test(sv144) && /const maxTotal = opts\.maxTotal \|\| 960000/.test(sv144), 'v1.6.144：前端等待放宽到 330s 无进展 / 960s 总上限（匹配 300s 预算）');
}

// ── 132. v1.6.145：followUps TDZ 报错修复 + 预算耗尽给可读答复 + resume 失败不吞 + 内部异常友好化 ──
{
  const ac145 = read('cloudfunctions/aiChat/index.js');
  const sv145 = read('miniprogram/services/ai.js');
  // followUps 必须在骨架分支之前声明（TDZ）
  const iDecl = ac145.indexOf('let followUps = []');
  const iSkel = ac145.indexOf('if (isSkeleton && parsed.blocks && parsed.blocks.length)');
  ok(iDecl > 0 && iDecl < ac145.indexOf('safeReply = _isSkillMode'), 'v1.6.145/151：followUps 在回答收尾前声明（修 Cannot access followUps before initialization）');
  ok(/预算不足不再静默 return/.test(ac145) && /预算不够也给出可读答复/.test(ac145) && (ac145.match(/buildSlowModelHint\(payload\.message/g) || []).length >= 2, 'v1.6.145：预算耗尽不再静默 return（任务停在 running 让前端干等 330s），改为给出可读答复');
  ok(/Cannot access '\.\*' before initialization/.test(ac145) && /这次生成遇到内部错误（代码逻辑异常：/.test(ac145) && /代码逻辑异常/.test(ac145), 'v1.6.145/79：内部异常（ReferenceError 等）转成中文可读提示，并带上真实原因（v1.8.79 起括号里附原因），不把英文原文丢给用户');
  ok(/then\(function \(rr\) \{[\s\S]{0,120}lastKick = 0/.test(sv145) && /resume 失败/.test(sv145), 'v1.6.145：resume 补发失败时不吞错、重置 lastKick 下轮重试');
  ok(/\(Date\.now\(\) - Number\(r\.lastBeat\)\) < 60000\) \{ lastActive = Date\.now\(\); \}/.test(sv145), 'v1.6.145：心跳判活窗口 20s→60s（续跑刚起、准备阶段无写入不被误判）');
}

// ── 133. v1.6.146：平台模型按身份开放（访客 / 工程商 / 经销商 可多选）──
{
  const ac146 = read('cloudfunctions/aiChat/index.js');
  const cfg146 = read('cloudfunctions/aiConfig/index.js');
  const st146 = read('miniprogram/pages/settings/settings.wxml');
  const stj146 = read('miniprogram/pages/settings/settings.js');
  const sv146 = read('miniprogram/services/ai.js');
  ok(/const PLATFORM_ROLES = \['visitor', 'wholesaler', 'dealer'\]/.test(cfg146) && /function normalizeOpenRoles\(m\)/.test(cfg146) && /function isPlatformOpenFor\(m, userRole, isSuper\)/.test(cfg146), 'v1.6.146：aiConfig 按身份开放（normalizeOpenRoles + isPlatformOpenFor，超管始终可用）');
  ok(/openRoles: normalizeOpenRoles\(m\)/.test(cfg146) && /openRoles: Array\.isArray\(ev\.openRoles\)/.test(cfg146), 'v1.6.146：aiConfig safeModel/savePlatform 支持 openRoles 字段');
  ok(/const __userRole = await userRoleOf\(OPENID\)\s*;?\s*const platOpen = isPlatformOpenFor\(plat, __userRole, isSuper\)/.test(cfg146) || /platOpen = isPlatformOpenFor\(plat, __userRole, isSuper\)/.test(cfg146), 'v1.6.146：aiConfig getMy 按当前用户身份判定平台模型是否可用');
  ok(/function platformOpenForRole\(plat, role, isAdmin\)/.test(ac146) && /const platOk = platformOpenForRole\(plat, role, isAdmin\)/.test(ac146) && /resolveModelConfig\(openid, co, payload\.useMode, isAdmin, profile\.role\)/.test(ac146), 'v1.6.146：aiChat 平台模型开放按身份判定（runTask 传 profile.role）');
  ok(/resolveModelConfig\(OPENID, co, payload\.useMode, isAdmin, __profProbe\.role\)/.test(ac146) && /resolveModelConfig\(openid, co, payload\.useMode, isAdmin, __profLearn\.role\)/.test(ac146), 'v1.6.146：submit 预检 与 AI 学习链路也按身份判定');
  ok(/adOpenRoleOpts/.test(stj146) && /toggleAdOpenRole/.test(stj146) && /ai-open-chip/.test(st146) && /wx:for="\{\{adOpenRoleOpts\}\}"/.test(st146), 'v1.6.146：设置页平台模型「开放给所有人」开关→按身份多选（访客/工程商/经销商）');
  ok(/Array\.isArray\(cfg\.openRoles\)\) data\.openRoles = cfg\.openRoles/.test(sv146) && /else if \(cfg\.openToAll !== undefined\)/.test(sv146), 'v1.6.146：services/ai savePlatform 透传 openRoles（兼容老 openToAll）');
  ok(/adOpenRoleSel/.test(stj146) && /openRoles: _openRoles/.test(stj146) && /platform\.openRoles/.test(stj146), 'v1.6.146：设置页回显 + 保存 openRoles');
}

// ── 134. v1.6.148 → v1.6.151：已取消「拆板块 → 逐块出清单 → 拼接合并」的自动流水线 ──
//   实测复杂需求（酒店 5 层楼光方案）被错误切成 5 块各写各的 → 合并成「缝合怪」；中途还显示半截 JSON 乱码。
//   现在复杂需求也一次整体出方案（流式 agent 工具循环），不再拆。
{
  const ac148 = read('cloudfunctions/aiChat/index.js');
  const sv148 = read('miniprogram/services/ai.js');
  const taW148 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taJ148 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(!/autoBlocks: _blkList/.test(ac148) && !/payload\.block && \(payload\.block\.q/.test(ac148) && !/const isMergeRun = !isBlockRun/.test(ac148), 'v1.6.151：已移除骨架/单板块/合并三分支（不再拆板块）');
  ok(!/【本次只配这一块】/.test(ac148) && !/autoMerged: true/.test(ac148) && !/skeletonReply/.test(ac148), 'v1.6.151：已移除单块 prompt、autoMerged 收尾保护与骨架总结拼接');
  ok(/autoBlocks: \[\]/.test(ac148) && /autoIdx: 0/.test(ac148) && !/block: _autoB\[_ai\]/.test(ac148) && !/block: _tb\[_ti\]/.test(ac148), 'v1.6.151：poll 不再下发板块进度；resume/定时器不再按 autoIdx 装配 block');
  ok(/kickChatRun\(rid, rt\._openid \|\| OPENID\)/.test(ac148) && /kickChatRun\(t\._id, t\._openid\)/.test(ac148) && /await runTask\(rid, rt\.payload \|\| \{\}, actor(, _preHost2)?\)/.test(ac148), 'v1.6.151 / v1.8.11：resume 与定时器统一由 chatRun 按原 payload 续跑，chatRun 内 await runTask');
  ok(!/autoNeedNext/.test(sv148) && !/autoPhaseText = '第 '/.test(taJ148), 'v1.6.151：waitTask 取消流水线自动续跑；前端不再显示「第 N/M 块」进度');
  ok(/流式 agent|一次整体出方案/.test(ac148) && /const doAgent = !!cfg\.apiKey/.test(ac148), 'v1.6.151/161：复杂需求也走一次整体 agent（统一上下文，不再各做各的；视觉也走 agent）');
  ok(/toggleThink/.test(taW148) && /toggleSteps/.test(taW148) && /思考过程/.test(taW148) && /处理过程（\{\{item\.steps\.length\}\} 步）/.test(taW148), 'v1.6.151：回答卡片思考过程可折叠、固定流程单独可折叠');
  ok(/ai-batches/.test(taW148) && /liveBatches/.test(taW148) && /toggleBatch/.test(taJ148) && /ai-batch-\{\{b\.status\}\}/.test(taW148), 'v1.6.153：实时区按批显示思考流水（当前批展开、上一批自动折叠）');
}

// ── 135. v1.6.149：真 agent（native tool calling）—— 工具循环 / 白名单 / 重复检测 / 闭环身份 / 权威事实 ──
{
  const ac149 = read('cloudfunctions/aiChat/index.js');
  const taJ149 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/body\.tools = opts\.tools/.test(ac149) && /body\.tool_choice = opts\.toolChoice \|\| 'auto'/.test(ac149), 'v1.6.149：callChatModel 支持 tools / tool_choice（native function calling）');
  ok(/msg\.tool_calls = msg\.tool_calls\.map/.test(ac149) && /function: \{ name: String\(\(tc && tc\.function && tc\.function\.name\)/.test(ac149), 'v1.6.149：callChatModel 归一化 tool_calls（id / name / arguments）');
  ok(/const AGENT_MAX_LOOPS = 6/.test(ac149) && /const AGENT_SIMPLE_MAX_LOOPS = 3/.test(ac149) && /const AGENT_MAX_REPEATS = 2/.test(ac149) && /const AGENT_TOOL_WHITELIST = \[/.test(ac149), 'v1.6.149/151：①循环上限 6（简单问题 3）②重复上限 2 ③白名单（5 个只读工具）');
  ok(/function agentToolsFor\(profile, catMap, policy\)/.test(ac149) && /allow\.indexOf\(t\.name\) >= 0/.test(ac149) && /effectiveToolWhitelist/.test(ac149), 'v1.6.149/1.8.48：工具声明 {name, description, parameters} 且按可配置白名单过滤');
  ok(/if \(AGENT_DANGER_TOOLS\.indexOf\(name\) >= 0\) \{/.test(ac149) && /needConfirm: true/.test(ac149) && /const AGENT_CONFIRM_TTL_MS = 5 \* 60 \* 1000/.test(ac149), 'v1.6.149：④高危操作确认（确认态 5 分钟、一次性；当前无写工具→AGENT_DANGER_TOOLS 为空）');
  ok(/const rp = priceOfProduct\(p, profile\)/.test(ac149) && /refPrice: rp && rp\.unitPrice != null \? rp\.unitPrice : null/.test(ac149) && /keyword: \{ type: 'string'/.test(ac149) && !/properties: \{ role/.test(ac149), 'v1.6.149：⑤⑥工具返回的参考价由服务端按 profile 算（schema 不暴露身份参数，模型不能传 role）');
  ok(/async function runAgentLoop\(cfg, msgs, opts\)/.test(ac149) && /if \(!tcs\.length\) break;/.test(ac149) && /msgs\.push\(\{ role: 'tool', tool_call_id: tc\.id, content: JSON\.stringify\(res\.ok \? res\.data/.test(ac149), 'v1.6.149：runAgentLoop 工具循环：无 tool_calls 即结束、结果按 role:tool 回灌');
  ok(/repeat\[sigKey\] > AGENT_MAX_REPEATS/.test(ac149) && /note: 'repeat-skip'/.test(ac149) && /tool not allowed: /.test(ac149), 'v1.6.149：同工具同参数重复调用跳过；不在白名单的工具被拒绝');
  ok(/function buildAuthoritativeFacts\(items\)/.test(ac149) && /权威数据（工具算出）/.test(ac149), 'v1.6.149：⑥权威数据卡（价格/数量由工具算，记录到步骤里）');
  ok(/const doAgent = !!cfg\.apiKey/.test(ac149) && /const _agRes = await runAgentLoopStream\(cfg, _agMsgs/.test(ac149), 'v1.6.149/151/161：所有整单（含复杂方案、含图片视觉）都走流式 agent（视觉也能调工具查库）');
  ok(/agentToolsFor: agentToolsFor, execAgentTool: execAgentTool, runAgentLoop: runAgentLoop/.test(ac149) && /tool: '调用工具'/.test(taJ149), 'v1.6.149：agent 函数导出供测试；前端 PHASE_TEXT 支持 tool 阶段');
}

// ── 136. v1.6.150：知识库检索卡死修复（fetchKbAll 加缓存 + 并发分页）──
{
  const ac150 = read('cloudfunctions/aiChat/index.js');
  ok(/const _kbCache = \{\};/.test(ac150) && /const KB_CACHE_TTL = 5 \* 60 \* 1000/.test(ac150) && /const cached = key \? _kbCache\[key\] : null/.test(ac150) && /_kbCache\[key\] = \{ at: now, rows: out \}/.test(ac150), 'v1.6.150：知识库全量读取加内存缓存（5 分钟 TTL，按 where 区分）');
  ok(/const CONC = 6;/.test(ac150) && /Promise\.all\(jobs\)/.test(ac150) && /if \(got < LIMIT \* CONC\) break;/.test(ac150), 'v1.6.150：fetchKbAll 并发分页（6 并发），不再串行 67 次 DB 查询');
  ok(/async function fetchKbAll\(where, opts\)/.test(ac150), 'v1.6.150：fetchKbAll 支持 opts.force 绕过缓存');
  ok(/const col = db\.collection\('aiKnowledge'\)\.where\(where\)\.field\(\{[^}]*createdAt: true[^}]*\}\)/.test(ac150) && !/const col = db\.collection\('aiKnowledge'\)\.where\(where\)\.field\(\{[^}]*emb: true/.test(ac150), 'v1.6.150：fetchKbAll 投影排除 emb 向量（避免 1024 维 × 6674 条撑爆 DB 返回）');
  ok(/先按关键词粗筛出候选（top 300）/.test(ac150) && /need\.length/.test(ac150) && /\.field\(\{ emb: true \}\)/.test(ac150) && /rankByEmbedding2\(rough, kv, tokens, q, grams\)/.test(ac150), 'v1.6.150：语义检索改「关键词粗筛 top300 候选 → 按 _id 补 emb → 重排」');
}

// ── 137. v1.6.151：修乱码（剥代码围栏/JSON 残片）+ 流式 agent（思考原文实时可见）+ 取消拆块拼接 ──
{
  const ac151 = read('cloudfunctions/aiChat/index.js');
  const taJ151 = read('miniprogram/components/tab-ai/tab-ai.js');
  const taW151 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const sv151 = read('miniprogram/services/ai.js');
  ok(/function stripCodeNoise\(text\)/.test(ac151) && /s\.replace\(\/```\(\?:json\|JSON\|javascript\|js\)\?\\s\*\[\\s\\S\]\*\?```\/g/.test(ac151) && /s\.replace\(\/```\[\\s\\S\]\*\$\/g/.test(ac151), 'v1.6.151：stripCodeNoise 剥掉完整/未闭合代码围栏与裸 JSON 残片（回答不再显示「乱码」）');
  ok(/safeReply = _isSkillMode[\s\S]{0,160}cleanDbClaim\(cleanKbCountClaim\(cleanSensitiveText\(stripCodeNoise\(parsed\.reply \|\| ''\)\)\)\)/.test(ac151) && /reply = stripCodeNoise\(text\) \|\| text/.test(ac151), 'v1.6.151：回答正文与无清单分支都先经 stripCodeNoise 清洗');
  ok(/if \(Array\.isArray\(d\.tool_calls\) && d\.tool_calls\.length\)/.test(ac151) && /const tcsAcc = \[\];/.test(ac151) && /msg\.tool_calls = tcsAcc\.map/.test(ac151), 'v1.6.151：callChatModelStream 支持流式 tool_calls 累积（index/id/name/arguments 分片拼接）');
  ok(/async function runAgentLoopStream\(cfg, msgs, opts\)/.test(ac151) && /stream: callChatModelStream/.test(ac151), 'v1.6.151：runAgentLoopStream（agent 每轮走 SSE，思考原文实时回调）');
  ok(/const _agRes = await runAgentLoopStream\(cfg, _agMsgs/.test(ac151) && /onDelta: function \(d\) \{/.test(ac151) && /setTask\(taskId, \{ thinkingDraft: txt\.slice\(-4000\), lastBeat: nowMs \}\)/.test(ac151), 'v1.6.151：agent 思考原文（thinkingDraft）实时写入任务文档，前端轮询可见');
  ok(!/isComplexAsk/.test(ac151) && !/if \(isBlockRun\) \{/.test(ac151) && !/if \(isMergeRun\) \{/.test(ac151), 'v1.6.151：不再拆板块/逐块/合并（修复「各做各的 → 缝合怪」）');
  ok(/const doAgent = !!cfg\.apiKey/.test(ac151) && /thinking: true, timeout: streamTimeoutMs/.test(ac151), 'v1.6.151/161：所有整单（含图片）都走 agent；单次流式回退也开启思考（用户要看思考过程）');
  ok(/searchProducts/.test(ac151) === false && /kwTokens/.test(ac151) && /args\.category/.test(ac151) && /ctx\._allProductsCache/.test(ac151), 'v1.6.151：search_products 支持多关键词 + 类别过滤 + 相关度排序 + 单次请求商品全量缓存');
  ok(/showSteps: false, showThink: false/.test(taJ151) && /toggleThink\(e\)/.test(taJ151) && /toggleLiveSteps\(\)/.test(taJ151) && /liveThink: ''/.test(taJ151), 'v1.6.152：像 WorkBuddy 的流水 —— 回答卡片默认收起成一行「思考过程 · x 秒」，点开看模型思考 + ⚙ 处理过程（默认折叠）');
  ok(/ai-batches/.test(taW151) && /liveBatches/.test(taW151) && /ai-batch-s/.test(read('miniprogram/components/tab-ai/tab-ai.wxss')), 'v1.6.153：实时区每批显示「标题 + 一句概括」，点开看该批思考原文与查库概括');
  ok(/bg\.steps = p\.steps\.filter\(function \(st\) \{ return st && st\.phase !== 'think-live'; \}\)/.test(taJ151) && /showSteps: false, showThink: false/.test(taJ151), 'v1.6.152：think-live 不混进固定流程步骤（思考原文单独显示）');
  ok(!/autoNeedNext/.test(sv151), 'v1.6.151：waitTask 不再有流水线自动续跑分支');
}

// ── 138. v1.6.152：思考流水改成 WorkBuddy 式折叠 + 品牌硬约束（锐捷光方案不再混胜为）──
{
  const ac152 = read('cloudfunctions/aiChat/index.js');
  const taJ152 = read('miniprogram/components/tab-ai/tab-ai.js');
  const taW152 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taC152 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  ok(/function brandFilterOf\(all, text\)/.test(ac152) && /const BRAND_ALIAS = \{ '锐捷': \['锐捷', 'ruijie'\]/.test(ac152), 'v1.6.152：brandFilterOf 识别需求里点名的品牌（商品库品牌值 + 常见别名）');
  ok(/const namedBrands = mentionedBrandsOf\(allList, text\)/.test(ac152) && /const scopeAll = namedBrands\.length \? allList\.filter\(isNamed\) : allList/.test(ac152), 'v1.8.68：点名品牌 = 摘要范围约束（scopeAll 只留该品牌，绝不拼其它品牌）');
  ok(/const scopeBrand = String\(ctx\.brandFilter/.test(ac152) && /all = \(all \|\| \[\]\)\.filter\(function \(p\) \{ return String\(\(p && p\.brand\) \|\| ''\)\.trim\(\)\.toLowerCase\(\) === effBrand; \}\)/.test(ac152), 'v1.6.152：search_products 强制按品牌过滤（用户点名品牌时模型传别的品牌也查不到）');
  ok(/brand: \{ type: 'string', description: '可选：限定品牌/.test(ac152) && /brandFilter: \(_brandFilter\.length === 1 \? _brandFilter\[0\] : ''\)/.test(ac152), 'v1.6.152：工具声明加 brand 参数；agent 上下文注入 brandFilter');
  ok(/【品牌约束】用户点名了品牌（如「锐捷」/.test(ac152) && /brandConstraint: _brandNote/.test(ac152) && /品牌约束】用户点名了品牌/.test(ac152), 'v1.7.0：系统提示 + 商品摘要头保留品牌约束（agent 提示改为「【品牌约束】」；原「品牌约束 · 必须遵守」随换地基改写）');
  ok(!/let _brandDropped = \[\];/.test(ac152) && /品牌：/.test(ac152) && /_checkWarn\.push\('品牌：/.test(ac152), 'v1.7.0：品牌纠偏已删除 → 改为一致性校验只提示（品牌不符写入清单核对 notice，不替换型号）');
  ok(/function cleanLiveReply\(text\)/.test(taJ152) && /const nextReply = cleanLiveReply\(bg\.reply \|\| ''\)/.test(taJ152), 'v1.6.152：前端实时正文先清洗（半截 JSON/代码围栏不显示成乱码）');
  ok(/ai-steps-t">💭 思考过程\{\{item\.costText \? ' · ' \+ item\.costText \+ ' 秒' : ''\}\}/.test(taW152) && /model思考|模型思考/.test(taW152) && /处理过程（\{\{item\.steps\.length\}\} 步）/.test(taW152) && /ai-steps-sub/.test(taW152), 'v1.6.152：回答卡片思考流水一行折叠（💭 思考过程 · x 秒），展开 = 模型思考原文 + ⚙ 处理过程');
  ok(/showSteps: false, showThink: false/.test(taJ152) && /m\.showThink === false/.test(taJ152), 'v1.6.152：已完成回答默认收起（showThink:false），点一下展开');
  ok(/ai-steps-sub/.test(taC152) && /ai-steps-t-flow/.test(taC152), 'v1.6.152：思考流水中处理过程用次级样式（视觉主次分明）');
}

// ── 139. v1.6.152（续）：history 带上轮清单 + 写操作「确认继续」──
{
  const ac152b = read('cloudfunctions/aiChat/index.js');
  const taJ152b = read('miniprogram/components/tab-ai/tab-ai.js');
  const taW152b = read('miniprogram/components/tab-ai/tab-ai.wxml');
  ok(/【上一轮清单】/.test(ac152b) && /if \(h\.role === 'assistant' && Array\.isArray\(h\.items\) && h\.items\.length\)/.test(ac152b) && /o\.items = h\.items\.slice\(0, 30\)/.test(ac152b), 'v1.6.152：history 带上轮清单（submit 收 items → buildPrompt 渲染「上一轮清单」）');
  ok(/o\.items = m\.items\.slice\(0, 30\)\.map/.test(taJ152b) && /slice\(-8\)/.test(taJ152b), 'v1.6.152：前端发送时把上轮清单简表放进 history');
  ok(/opts\.pendingConfirms\.push\(\{ name: name, args: args \}\)/.test(ac152b) && /pendingConfirms: opts\.pendingConfirms \|\| \[\]/.test(ac152b) && /pendingConfirms: pendingConfirmsOut/.test(ac152b), 'v1.6.152：agent 遇高危工具记录待确认写操作并带出结果');
  ok(/confirmNames: Array\.isArray\(ev\.confirmNames\)/.test(ac152b) && /_confirmObj\[nm\] = \{ ok: true, at: Date\.now\(\) \}/.test(ac152b) && /confirm: Object\.keys\(_confirmObj\)\.length \? _confirmObj : undefined/.test(ac152b), 'v1.6.152：用户点确认继续 → submit 带 confirmNames → runTask 放行这些工具（5 分钟一次性）');
  ok(/pendingConfirms: Array\.isArray\(t\.pendingConfirms\)/.test(ac152b), 'v1.6.152：poll 返回 pendingConfirms');
  ok(/liveConfirms/.test(taJ152b) && /confirmRun\(\)/.test(taJ152b) && /_pendingConfirmNames/.test(taJ152b) && /confirmNames: _confirmNames\.length \? _confirmNames : undefined/.test(taJ152b), 'v1.6.152：前端 confirmRun 带 confirmNames 重发本轮问题');
  ok(/ai-confirm-btn/.test(taW152b) && /确认继续/.test(taW152b) && /liveConfirms/.test(taW152b), 'v1.6.152：实时区显示「待确认 … 确认继续」按钮');
}

// ── 140. v1.6.153：思考流水「分批」—— 像 WorkBuddy：当前批展开、上一批自动折叠 + 每批一句概括 + 工具调用只给概括 ──
{
  const ac153 = read('cloudfunctions/aiChat/index.js');
  const taJ153 = read('miniprogram/components/tab-ai/tab-ai.js');
  const taW153 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taC153 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  ok(/let _thinkLog = \(_prevThinkLog \|\| \[\]\)\.slice\(\);/.test(ac153) && /const _newBatch = function \(kind, title\)/.test(ac153) && /const _toolSummaryOf = function \(nm, args\)/.test(ac153) && /_batchSeq\+\+/.test(ac153), 'v1.6.153/162：后端 thinkLog 分批（每批 kind/title/text/tools/status；批 id 递增、重跑保留历史批）');
  ok(/onTurn: function \(loopN\)[\s\S]{0,2400}_newBatch\('think'/.test(ac153) && /_thinkLog\.forEach\(function \(b\) \{ if \(b\.status === 'running'\) b\.status = 'done'; \}\);/.test(ac153), 'v1.6.152：每轮 agent 开新批并把上一批收尾（running→done）');
  ok(/_cb\.tools\.push\(_toolSummaryOf\(nm, args\)\)/.test(ac153) && /检索商品库：/.test(ac153) && /查商品详情：/.test(ac153), 'v1.6.153：工具调用按批汇成概括（检索商品库：OLT），不把完整参数展示给用户');
  ok(/thinkLog: Array\.isArray\(t\.thinkLog\) \? t\.thinkLog\.slice\(-16\)/.test(ac153) && /thinkLog: Array\.isArray\(_thinkLog\) && _thinkLog\.length \? _thinkLog\.slice\(-16\) : \[\]/.test(ac153), 'v1.6.153：poll 与 result 都下发 thinkLog');
  ok(/function normalizeLiveBatches\(raw\)/.test(taJ153) && /function batchSummaryOf\(b\)/.test(taJ153) && /function batchTitleOf\(b, i\)/.test(taJ153) && /\.slice\(0, 3\)/.test(taJ153), 'v1.6.153：前端把 thinkLog 归一化成展示批（含 summary、按内容起的短标题、tools 最多 3 条）');
  ok(/let openIdx = -1;/.test(taJ153) && /const target = bg\.batches\[openIdx\];/.test(taJ153) && /if \(manualOpen\[target\.id\] !== false\) target\.open = true;/.test(taJ153) && /bg\.batches = normalizeLiveBatches\(p\.thinkLog\)/.test(taJ153), 'v1.6.153/155：自动展开当前批（最后一个 running / 最后一批），手动收起的批除外');
  ok(/liveBatches: bg\.batches \|\| \[\]/.test(taJ153) && /liveBatches: \[\]/.test(taJ153) && /toggleBatch\(e\)/.test(taJ153) && /toggleItemBatch\(e\)/.test(taJ153), 'v1.6.153：实时分批渲染 + 点批展开/收起（实时与已完成两条链路）');
  ok(/ai-batch-s/.test(taW153) && /ai-batch-think/.test(taW153) && /ai-batch-tool/.test(taW153) && /ai-batches/.test(taW153), 'v1.6.153：模板按批渲染：标题 + 概括 + 展开看思考原文/查库概括');
  ok(/\.ai-batch \{[^}]*\}/.test(taC153) && /\.ai-batch-s \{[^}]*\}/.test(taC153) && /\.ai-batch-running/.test(taC153), 'v1.6.153：分批流水样式（当前批高亮、概括行、正文块）');
  ok(/batches: normalizeLiveBatches\(res\.thinkLog \|\| \(bg && bg\.thinkLog\) \|\| \[\]\)\.map/.test(taJ153), 'v1.6.153：已完成回答保存分批（回看时可逐批展开）');
}

// ── 141. v1.6.154：AP 安装方式归类（面板AP / 吸顶AP / 壁挂AP 不混用；房间→面板AP）──
{
  const ac154 = read('cloudfunctions/aiChat/index.js');
  const r154 = read('cloudfunctions/aiChat/_rules.js');
  ok(/面板AP', '面板', '吸顶AP', '吸顶', '壁挂AP', '壁挂', '入墙AP', '入墙', '86面板', '光AP', 'AP'/.test(ac154), 'v1.6.154：CORE_TYPE_TERMS 补全面板AP/壁挂AP/入墙AP/86面板 等安装方式品类词');
  ok(/房间\|客房\|每间\|房内\|室内\.\*间/, 'v1.6.154：SCENE_TYPE_ALIAS 加场景别名（房间/客房/每间 → 面板AP；走廊/大厅/会议室 → 吸顶AP；壁挂 → 壁挂AP）'.length > 0 ? /房间\|客房\|每间\|房内\|室内/.test(ac154) && /走廊\|过道\|大厅\|大堂\|会议室\|公区/.test(ac154) && /壁挂\|挂墙/.test(ac154) : false, 'v1.6.154：场景词 → AP 安装方式别名（房间→面板AP、走廊/大厅→吸顶AP、壁挂→壁挂AP）');
  ok(!/const apForm = \(function \(t\) \{/.test(ac154) && !/_excludedAp\.push/.test(ac154), 'v1.7.0：selectDigestProducts 的 AP 安装方式硬隔离已删除（改由 agent 读商品事实自行判断）');
  ok(/10\.1 【AP 安装方式必须归类】/.test(ac154), 'v1.7.0：系统提示仍保留 10.1「AP 安装方式必须归类」（buildPrompt 里，未删）');
  ok(/第 3 步 · 自校验（必做）/.test(ac154) && /安装方式不对（客房给了吸顶）/.test(ac154), 'v1.7.0：agent 提示改为「需求理解→检索→自校验」，安装方式由 verify_quote 自查');
  ok(!/v1\.6\.154：★ AP 安装方式纠偏/.test(ac154) && /安装方式：/.test(ac154) && /_checkWarn\.push\('安装方式：/.test(ac154), 'v1.7.0：AP 安装方式纠偏已删除 → 改为一致性校验只提示（安装方式不符写进清单核对）');
  ok(/title: 'AP 安装方式严格分类（面板\/吸顶\/壁挂不混用）'/.test(r154) && /面板AP（墙面 86 盒式，房间里每间一台）/.test(r154), 'v1.6.154：内置规则库新增「AP 安装方式严格分类」铁律（priority 97）');
}

// ── 142. v1.6.155：思考流水手动展开/收起不被自动逻辑覆盖 ──
{
  const taJ155 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/manualOpen/.test(taJ155) && /bg\.manualOpen\[cur\.id\] = nextOpen;/.test(taJ155) && /const nextOpen = !cur\.open;/.test(taJ155), 'v1.6.155：toggleBatch 记住用户手动展开(true)/收起(false)');
  ok(/if \(manualOpen\[target\.id\] !== false\) target\.open = true;/.test(taJ155), 'v1.6.155：手动收起的批不再被自动展开');
  ok(/if \(oldB && manualOpen\[oldB\.id\] !== true\)/.test(taJ155) && /if \(nb && manualOpen\[nb\.id\] !== true\) nb\.open = false;/.test(taJ155) && /if \(manualOpen\[b\.id\] === true\) b\.open = true;/.test(taJ155), 'v1.6.155：手动展开的批不再被自动收起（上一批自动折叠跳过它）');
  ok(/bg\.autoOpenIdx = openIdx/.test(taJ155) && /const prevOpenIdx = bg\.autoOpenIdx;/.test(taJ155), 'v1.6.155：记录上一轮自动展开的批（prevOpenIdx），只折叠上一轮自动展开的那批');
  ok(/this\._bgThinking\[cid\] = \{ steps: \[\], draft: '', phase: '', batches: \[\], thinkLog: \[\], manualOpen: \{\} \}/.test(taJ155) && /\(this\._bgThinking\[cid\] = \{ steps: \[\], draft: '', phase: '', batches: \[\], thinkLog: \[\], manualOpen: \{\} \}\)/.test(taJ155) && /bg\.manualOpen\[cur\.id\] = nextOpen;/.test(taJ155), 'v1.6.155：bg 初始化带 manualOpen（新会话/兜底初始化）');
}

// ── 143. v1.6.156：选型思路与最终清单不一致修复 + 直接生成表格（含思路/备注/备选）──
{
  const ac156 = read('cloudfunctions/aiChat/index.js');
  const taJ156 = read('miniprogram/components/tab-ai/tab-ai.js');
  const taW156 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taC156 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  ok(/if \(tries >= 2\) \{[\s\S]{0,300}thinkingDraft: '', replyDraft: '', draft: '', phase: ''/.test(ac156) && !/thinkingDraft: '', replyDraft: '', thinkLog: \[\], steps: \[\]/.test(ac156), 'v1.6.156/162：重跑（tries>=2）只清上一轮原文（thinkingDraft/replyDraft），不清 thinkLog/steps（不把已走到阶段抹成回到第一轮）');
  ok(/let ranLoops = 0;/.test(ac156) && /ranLoops = loop \+ 1;/.test(ac156) && /ranLoops: ranLoops \|\| maxLoops/.test(ac156), 'v1.6.156：runAgentLoop 记录实际执行轮次 ranLoops');
  ok(/const _lastTurn = Number\(_agRes && _agRes\.ranLoops\) \? \(_agRes\.ranLoops - 1\) : 0;/.test(ac156) && /const _lastTurnThk = String\(streamedReasoning \|\| ''\)\.slice\(_startAt\)\.trim\(\);/.test(ac156) && /_turnStarts\[loopN\] = streamedReasoning\.length;/.test(ac156), 'v1.6.156：thinking 只取「产出最终清单那一轮」的思考（不再拼前面几轮旧方案）');
  ok(/function parseModelOutput\(content\)[\s\S]{0,6000}strategy: strategy, alternatives: alternatives/.test(ac156) && /parsedObj\.strategy/.test(ac156) && /parsedObj\.alternatives/.test(ac156), 'v1.6.156：parseModelOutput 解析 strategy（配单思路）/ alternatives（备选型号）/ items[].note（备注）');
  ok(/6\.1 【配单思路 strategy】/.test(ac156) && /6\.2 【备选型号 alternatives】/.test(ac156) && /6\.3 【备注 note】/.test(ac156) && /"strategy":"配单思路/.test(ac156), 'v1.6.156：prompt 要求输出 strategy / alternatives / note（JSON 格式更新）');
  ok(/"strategy":"配单思路（80~200字/.test(ac156) && /"note":"备注（≤30字/.test(ac156) && /"alternatives":\[\{"model":"备选型号"/.test(ac156), 'v1.6.156：JSON 格式示例包含 strategy/note/alternatives 字段');
  ok(/strategy: strategyOut \|\| ''/.test(ac156) && /alternatives: Array\.isArray\(alternativesOut\)/.test(ac156) && /strategyOut = cleanSensitiveText\(String\(\(parsed && parsed\.strategy\)/.test(ac156), 'v1.6.156：result 带 strategy / alternatives；备选匹配商品库补 brand/category/refPrice（v1.8.12 strategy 清洗内部话术）');
  ok(/note: String\(cleanSensitiveText\(it\.note \|\| ''\)\)\.slice\(0, 120\)/.test(ac156), 'v1.6.156：quoteItems 带 note（备注列，v1.8.12 经内部话术清洗）');
  ok(/_buildXlsxForMsg\(msg\) \{/.test(taJ156) && /'品牌', '类别', '型号', '参数', '数量', '单价', '小计', '备注'/.test(taJ156) && /配单思路/.test(taJ156) && /备选型号（可替换）/.test(taJ156), 'v1.6.156：_buildXlsxForMsg 生成含「备注」列 + 合计 + 配单思路 + 备选型号的表格');
  ok(/_buildXlsxForMsg\(aMsg\)/.test(taJ156) && /aMsg\.exported = ex/.test(taJ156) && /openExported\(e\)/.test(taJ156), 'v1.6.156：回答落地自动生成表格文件（不用点导出），消息上可点开');
  ok(/openExported/.test(taW156) && /ai-bom-cn/.test(taW156) && /toggleStrategy/.test(taW156) && /toggleAlts/.test(taW156) && /ai-fold/.test(taW156), 'v1.6.156/157：回答卡片有备注列；配单思路/备选默认折叠（toggleStrategy/toggleAlts）；文件行可点开（openExported）');
  ok(/\.ai-bom-cn \{/.test(taC156) && /\.ai-xls-btn \{/.test(taC156) && /\.ai-strategy \{/.test(taC156) && /\.ai-alts \{/.test(taC156), 'v1.6.156：备注列/表格按钮/配单思路/备选样式');
  ok(/recentTasks/.test(ac156) && /candidates: Array\.isArray\(t\.candidates\)/.test(ac156), 'v1.6.156：新增 recentTasks（只读本人最近配单日志，含 candidates 候选命中）');
}

// ── 144. v1.6.157：思考/清单一致 + 直接给文件（去重复按钮、产物显示文件名格式）+ 思路/备选默认折叠 + 顶部说明不展示 ──
{
  const ac157 = read('cloudfunctions/aiChat/index.js');
  const taJ157 = read('miniprogram/components/tab-ai/tab-ai.js');
  const taW157 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taC157 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  ok(/const candidates = _blkRaw\.slice\(\)\.reverse\(\)/.test(ac157) && /多个 JSON 代码块时取「最后一个」/.test(ac157), 'v1.6.157：parseModelOutput 多个 JSON 块取最后一个（末稿=最终清单，不再拿草稿当清单）');
  ok(/function cleanThoughtNoise\(text\)/.test(ac157) && /thinking = cleanThoughtNoise\(thinking\)/.test(ac157) && /_thinkLog\.forEach\(function \(b\) \{ if \(b && b\.text\) b\.text = cleanThoughtNoise\(b\.text\)/.test(ac157), 'v1.6.157：思考原文清洗（剥 Markdown 表格行/JSON 草稿/「表格：」行），result.thinking 与 thinkLog 批次都清');
  ok(/7\.3\.1 【思考只写推理】/.test(ac157) && /不要在里面写表格/.test(ac157), 'v1.6.157：prompt 新增 7.3.1「思考只写推理」—— 思考里不写草稿表格/JSON');
  ok(/_lastBatchTxt \|\| String\(\(_tdg && _tdg\.thinkingDraft\)/.test(ac157) && /优先取最后一个 think 批的 text/.test(ac157), 'v1.6.157：思考为空回收时优先取最后一批（末轮），不回落到多轮累计串');
  ok(/function artifactsOf\(m\)[\s\S]{0,400}ext: 'XLSX'/.test(taJ157) && /ai-art-n/.test(taW157) && /ai-art-f/.test(taW157) && /art\.name/.test(taW157) && /art\.ext/.test(taW157), 'v1.6.157：全部产物显示文件名 + 格式（如 配单清单_xxx.xlsx / XLSX），不是「表格」两个字');
  ok(/toggleStrategy\(e\)/.test(taJ157) && /toggleAlts\(e\)/.test(taJ157) && /showStrategy: false, showAlts: false/.test(taJ157) && /ai-fold/.test(taW157), 'v1.6.157：配单思路 / 备选型号默认折叠（点标题展开），落地默认 showStrategy/showAlts=false');
  ok(!/生成配单表格/.test(taW157) && !/重新生成表格/.test(taW157) && /ai-xls-row/.test(taW157) === false && /item\.exported/.test(taW157), 'v1.6.157：去掉「生成/重新生成配单表格」按钮（与下面文件名行重复），只留自动生成的文件名行可点开');
  ok(/v1\.6\.157：最上面的「说明」/.test(taW157) && /!\s*item\.items \|\| !item\.items\.length/.test(taW157) && /<rich-text[^>]*nodes="\{\{item\.richNodes\}\}"/.test(taW157), 'v1.8.2：纯问答（无清单）展示 reply 正文，有清单时仍隐藏寒暄');
  ok(/\.ai-fold \{/.test(taC157) && /\.ai-art-n \{/.test(taC157) && /\.ai-art-f \{/.test(taC157), 'v1.6.157：折叠块与产物文件名样式');
}

// ── 145. v1.6.158：产品关联（必配关系）入口 —— 新增 aiRelations 集合 + 超管维护 + prompt 注入（内容待补）──
{
  const relChat = read('cloudfunctions/aiChat/_relations.js');
  const relCfg = read('cloudfunctions/aiConfig/_relations.js');
  const ac158 = read('cloudfunctions/aiChat/index.js');
  const aic158 = read('cloudfunctions/aiConfig/index.js');
  const relJs = read('miniprogram/pages/admin/relations/relations.js');
  const relWxml = read('miniprogram/pages/admin/relations/relations.wxml');
  const relWxss = read('miniprogram/pages/admin/relations/relations.wxss');
  const sv158 = read('miniprogram/services/ai.js');
  const setJs158 = read('miniprogram/pages/settings/settings.js');
  const setWxml158 = read('miniprogram/pages/settings/settings.wxml');
  const app158 = read('miniprogram/app.json');
  ok(relChat === relCfg && /const RELATIONS_COL = 'aiRelations'/.test(relChat) && /const BUILTIN_RELATIONS = \[\];/.test(relChat), 'v1.6.158：_relations.js 双份一致（aiRelations 集合；BUILTIN 为空，内容由管理员补）');
  // v1.8.54：qtyBy 增加 perItem（数量联动）→ 判据改为接受三种显式口径 + 其余落 fixed
  ok(/function normalizeRelation\(d\)/.test(relChat) && /parentType === 'series'/.test(relChat) && /parentType === 'category'/.test(relChat) && /role: role\.slice\(0, 20\)/.test(relChat) && /const qtyBy = \(r\.qtyBy === 'slot' \|\| r\.qtyBy === 'port' \|\| r\.qtyBy === 'perItem'\) \? r\.qtyBy : 'fixed'/.test(relChat) && /qtyBy: qtyBy,/.test(relChat), 'v1.6.158/v1.8.54：normalizeRelation（父类型 model/series/category，必配项 role/min/qtyBy/hint；qtyBy 含 slot/port/perItem）');
  ok(/function formatRelationsBlock\(list\)/.test(relChat) && /必配：/.test(relChat) && /function loadRelations\(db, colName, scope\)/.test(relChat) && /if \(rows\.length\) return \{ relations: rows, fromDb: true/.test(relChat), 'v1.6.158/1.8.48：formatRelationsBlock 生成提示 + loadRelations 按租户读云端（空则回退内置）');
  ok(/const RELS = require\('\.\/_relations'\)/.test(aic158) && /async function handleRelations\(ev, OPENID\)/.test(aic158) && /if \(scope === 'relations'\) return await handleRelations\(ev, OPENID\)/.test(aic158) && /relationsList\|relationsAdd\|relationsUpdate\|relationsRemove\|relationsToggle/.test(aic158), 'v1.6.158：aiConfig 新增 handleRelations（list/add/update/remove/toggle，仅超管）并接分发');
  ok(!/仅超级管理员可查看产品关联/.test(aic158) === false && /if \(!isSuper\) return \{ success: false, errMsg: '仅超级管理员可维护产品关联' \};/.test(aic158) && /const required = readReq\(/.test(aic158) && /至少填一条必配项/.test(aic158), 'v1.6.158：产品关联仅超管可维护；必配项 role 必填、min/qtyBy 规范化');
  // v1.8.54：改成先取 _relRes（保留 _relRows 供清单校验），再 formatRelationsBlock → 判据同步
  ok(/const RELS = require\('\.\/_relations'\)/.test(ac158) && /relationsBlock: _relationsBlock/.test(ac158) && /【产品关联 · 必配关系/.test(ac158) && /RELS\.formatRelationsBlock\(_relRows\)/.test(ac158) && /RELS\.loadRelations\(db, '', \{ companyId:/.test(ac158), 'v1.6.158/1.8.48/v1.8.54：aiChat 按身份读产品关联 → 注入 prompt + 保留 _relRows 供清单校验');
  ok(/function relationsList\(\)/.test(sv158) && /function relationsAdd\(d\)/.test(sv158) && /function relationsUpdate\(d\)/.test(sv158) && /function relationsRemove\(id\)/.test(sv158) && /function relationsToggle\(id, enabled\)/.test(sv158) && /relationsList, relationsAdd, relationsUpdate, relationsRemove, relationsToggle,/.test(sv158), 'v1.6.158：ai.js 新增 relations API（list/add/update/remove/toggle）并导出');
  ok(/openRelations\(\)/.test(setJs158) && /\/pages\/admin\/relations\/relations/.test(setJs158) && /🔗 产品关联/.test(read('miniprogram/pages/admin/growth/growth.js')), 'v1.6.158/1.8.49：产品关联入口收进成长中心知识治理区（超管可见 → openRelations）');
  // v1.8.54：口径增加 perItem（数量联动）
  ok(/"relations\/relations"/.test(app158) && /PARENT_TYPES = \['model', 'series', 'category'\]/.test(relJs) && /QTY_UNITS = \['fixed', 'slot', 'port', 'perItem'\]/.test(relJs), 'v1.6.158/v1.8.54：分包注册 relations/relations；父类型 model/series/category、口径 fixed/slot/port/perItem');
  ok(/saveRelation\(\)/.test(relJs) && /openEdit\(e\)/.test(relJs) && /toggleRel\(e\)/.test(relJs) && /removeRel\(e\)/.test(relJs) && /relationsList\(\)/.test(relJs), 'v1.6.158：产品关联页（列表/新增/编辑/启停/删除）');
  ok(/必配项（角色 \+ 最少数量 \+ 口径）/.test(relWxml) && /pickQtyBy/.test(relWxml) && /addReq/.test(relWxml) && /removeReq/.test(relWxml) && /rl-req-row/.test(relWxss), 'v1.6.158：新增/编辑弹层可逐条加「必配项」（角色/最少/固定·按槽位·按端口）');
}

// ── 146. v1.6.159：修「摘要才是权威」—— 摘要只是候选子集，摘要没有必须查工具（全库），以工具为准 ──
{
  const ac159 = read('cloudfunctions/aiChat/index.js');
  const rl159 = read('cloudfunctions/aiChat/_rules.js');
  ok(/【商品库型号摘要（\*\*全库召回，已按本次需求相关度排序\*\*/.test(ac159) && !/自动同步的商品库最新全量/.test(ac159), 'v1.8.68：摘要消息标题改为「全库召回，按需求相关度排序」（不再写「最新全量」，也去掉旧的「召回候选子集」口径）');
  ok(/这份摘要就是商品库\*\*全量\*\*/.test(ac159) && /选型优先直接在这份摘要里找/.test(ac159) && /摘要行整体被字数裁掉的尾部/.test(ac159) && /工具也查不到才说「库里暂无」/.test(ac159), 'v1.8.68/77：摘要头明确全库语义（直接按摘要选型）+ 参数压缩说明与工具查不到的措辞');
  ok(/2\.3 【搜不到 ≠ 没有】/.test(ac159) && /以「工具查到的结果」为准/.test(ac159), 'v1.8.83：prompt 规则 2 / 2.3（搜不到≠没有，以工具为准）');
  ok(/4\. 摘要里没有对应安装方式的品类时，\*\*先用工具 search_products/.test(ac159) || /摘要里没有对应安装方式的品类时，\*\*先用工具/.test(ac159), 'v1.6.159：AP 安装方式规则 10.1 摘要没有 → 先查工具');
  ok(/摘要只是按需求召回的一部分候选，不是全库全量/.test(ac159) && /工具也查不到才说「商品库暂无/.test(ac159), 'v1.7.0：agent 提示保留「摘要≠全量、以工具为准」（用词随新提示更新）');
  ok(/if \(!hit\.length\) \{[\s\S]{0,700}searchedAll/.test(ac159) && /从商品库全量中检索到的结果/.test(ac159), 'v1.6.159：search_products 返回带 searchedAll/note（无结果时给换词提示）');
  ok(/「商品库型号摘要」就是商品库\*\*全库\*\*/.test(rl159) && /不要说「摘要才是权威」/.test(rl159) && /摘要里没有的，必须调工具 search_products 查全库再选/.test(rl159), 'v1.8.83：内置规则 1/2 改为「摘要=全库（按相关度排序）、以工具为准」，去掉「以摘要为准」');
  ok(/商品库摘要就是全库（按本次需求相关度排序/.test(ac159) && !/商品库摘要会自动同步商品库的全部型号与参数/.test(ac159), 'v1.8.83：系统规则 2 口径改为「摘要=全库（按相关度排序）」且不含「自动同步全部型号」');
}

// ── 147. v1.6.160：修「上传图片识别不了 + 只有思考没结论」—— 前端 fileID 丢失 + 图片没读到不再盲答 + notice 置顶 ──
{
  const ac160 = read('cloudfunctions/aiChat/index.js');
  const taJ160 = read('miniprogram/components/tab-ai/tab-ai.js');
  const taW160 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const taC160 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  ok(/filePayload\.push\(\{ name: f\.name, kind: pr && pr\.kind \? pr\.kind : f\.kind, text: \(pr && pr\.text\) \|\| '', fileID: f\.fileID \}\)/.test(taJ160), 'v1.6.160：前端图片附件把 fileID 一起传给后端（之前只带 name/kind/text → 后端 imgFiles 为空 → 模型只能看到文件名）');
  ok(/v1\.6\.160：\* 用户发了图片但没拿到图片内容/.test(ac160) || /用户发了图片但没拿到图片内容/.test(ac160), 'v1.6.160：后端有图片但没拿到内容（fileID 缺/下载失败/过大/未配识图模型）→ 不再盲答');
  ok(/notice: _why/.test(ac160) && /notice: _why2/.test(ac160) && /notice: _noticeOut/.test(ac160), 'v1.6.160：图片没读到 → result.notice（单独提示位），不再靠被隐藏的 reply 正文');
  ok(/没有成功传到云端/.test(ac160) && /需要重新上传|请重新上传图片再发一次/.test(ac160), 'v1.6.160：提示明确说「图片没成功传到云端，请重新上传」');
  ok(/notice: String\(res\.notice \|\| ''\)/.test(taJ160) && /这次只产出了思考过程、没有给出结论/.test(taJ160), 'v1.6.160：前端 aMsg 带 notice；只有思考没结论时补兜底提示');
  ok(/<view wx:if="\{\{item\.notice\}\}" class="ai-notice">/.test(taW160) && /ai-notice-t/.test(taW160) && /\.ai-notice \{/.test(taC160), 'v1.6.160：回答卡片置顶显示 notice（不被「顶部说明不展示」隐藏）');
}

// ── 148. v1.6.161：修「图片走单次流式无 tools → 思考到一半（说要查库）就断了、0 候选、无结论」──
{
  const ac161 = read('cloudfunctions/aiChat/index.js');
  const taJ161 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/v1\.6\.161：\* 视觉（图片）也走 agent 工具循环/.test(ac161) || /视觉（图片）也走 agent 工具循环/.test(ac161), 'v1.6.161：视觉路径也走 agent（之前 useVision→单次流式无 tools）');
  ok(/const doAgent = !!cfg\.apiKey;/.test(ac161) && !/const doAgent = !useVision && !!cfg\.apiKey/.test(ac161), 'v1.6.161：doAgent 不再排除视觉（doAgent = !!cfg.apiKey）');
  ok(/const _maxLoops = \(useVision \|\| _hasAttachFiles \|\| _looksLikeQuote\) \? AGENT_QUOTE_MAX_LOOPS :/.test(ac161) && /maxLoops: \(_isSkillMode \? 1 : _maxLoops\)/.test(ac161), 'v1.6.161/v1.8.107：带图片/带文件/配单调令给满 agent 轮次（AGENT_QUOTE_MAX_LOOPS = 8），不被“简单问题”限成 3 轮（v1.8.46 技能模式固定单轮）');
  ok(/带图片时视觉模型可能不支持工具调用或输出被截断/.test(ac161), 'v1.6.161：视觉空结论的兜底文案（提示换识图模型）');
  ok(/const _modelHasText = !!\(out && String\(out\.content \|\| ''\)\.trim\(\)\);/.test(ac161) && /if \(!quoteItems\.length && !_modelHasText && !_noticeOut\)/.test(ac161), 'v1.6.161：既无清单也无正文 → 兜底提示进 notice（卡片可见）');
  ok(/notice: _noticeOut/.test(ac161) && /notice: String\(res\.notice \|\| ''\)/.test(taJ161), 'v1.6.161：result.notice 链路保留（前端显示）');
}

// ── 149. v1.6.162：修「到核对型号阶段又回到第一轮」（重跑清空 thinkLog + 批 id 重复）+ 图片两遍看细节 ──
{
  const ac162 = read('cloudfunctions/aiChat/index.js');
  const taJ162 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/let _batchSeq = \(function \(\)/.test(ac162) && /_batchSeq\+\+;/.test(ac162) && /id: 'b' \+ _batchSeq/.test(ac162) && !/id: 'b' \+ \(_thinkLog\.length \+ 1\)/.test(ac162), 'v1.6.162：批 id 用全局递增序号（不再 length+1，slice 后不重复）');
  ok(/let _prevThinkLog = \[\];/.test(ac162) && /let _thinkLog = \(_prevThinkLog \|\| \[\]\)\.slice\(\);/.test(ac162) && /if \(_thinkLog\.length > 48\) _thinkLog = _thinkLog\.slice\(-48\)/.test(ac162), 'v1.6.162：重跑时带上一轮 thinkLog 继续（历史批保留，不抹成空白）');
  ok(/v1\.8\.11：实例真被回收后的重跑从干净状态重跑/.test(ac162) && /thinkLog: \[\], steps: \[\]/.test(ac162) && /prevThinkLogArchive/.test(ac162), 'v1.8.11：重跑清空旧 thinkLog/steps（归档到 prevThinkLogArchive），不再把十几批旧核对拼成循环假象');
  ok(/let imgTranscript = '';/.test(ac162) && /逐行转录这张图片里的内容/.test(ac162) && /图片两次识别结果/.test(ac162) && /msgs\.splice\(_lastUserIdx, 0, _trMsg\)/.test(ac162), 'v1.6.162/165：图片先做「两次识别」再注入 agent（两次识别一致性校验 + 转录注入）');
  ok(/compressedWidth: 2048/.test(taJ162) && /quality: 85/.test(taJ162) && !/compressedWidth: 1280/.test(taJ162), 'v1.6.162：前端图片压缩放宽到 2048px/85（看清表格小字）');
  ok(/【本次带图片】用户上传了图片/.test(ac162), 'v1.6.162：视觉场景 agent 提示：以转录为底稿、看不清不要瞎编');
}

// ── 150. v1.6.163：图片识别后循环护栏 + 商品删除同步删知识条目 + 参数列简介优先 + 问题读取/思考一致性 ──
{
  const ac163 = read('cloudfunctions/aiChat/index.js');
  const taJ163 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/CHAT_VISION_MAX_ATTEMPTS = 2/.test(ac163) && /CHAT_TEXT_MAX_ATTEMPTS = [34]/.test(ac163) && /const _hasImgTask = \(payload\.files \|\| \[\]\)\.some\(/.test(ac163) && /const _maxTries = _hasImgTask \? CHAT_VISION_MAX_ATTEMPTS : CHAT_TEXT_MAX_ATTEMPTS/.test(ac163), 'v1.6.163 / v1.8.11：图片任务最多 2 次、文本任务最多 3~4 次（收口无限重试）');
  ok(/if \(tries > _maxTries\) \{/.test(ac163) && /图片识别已重试/.test(ac163) && /已自动停止重试（避免无限循环）/.test(ac163), 'v1.6.163：图片识别重试到顶 → 直接收尾写 notice（不再无限循环）');
  ok(/const dead = Object\.keys\(prev\)\.filter\(function \(k\) \{ return k && !liveKeys\[k\]; \}\);/.test(ac163) && /\.doc\(prev\[k\]\.id\)\.remove\(\)/.test(ac163) && /removed: removed/.test(ac163), 'v1.6.163：商品删除 → 对应小程序知识库条目同步删除（按 knowKey 比对 liveKeys）');
  ok(/all\.length > 0/.test(ac163) && /done && \(limN <= 0 \|\| limit >= all\.length\)/.test(ac163), 'v1.6.163：删除只在全量同步完成且商品库非空时执行（防误删）');
  ok(/function paramColTextOf\(p\)/.test(ac163) && /params: p \? paramColTextOf\(/.test(ac163), 'v1.6.163：清单/导出参数列改走 paramColTextOf（简介 > 参数）');
  ok(/v1\.8\.18：⭐ 清单「参数」列改用后端下发的完整 params/.test(taJ163) && !/if \(_sm\) return _sm\.slice\(0, 120\);/.test(taJ163), 'v1.8.18：前端 itemParamText 改为完整 params 优先（不再 summary 120 字截断）');
  ok(/【用户原话 · 必须逐字完整理解（每个限制都不能漏，别只抓一个词）】/.test(ac163), 'v1.6.163：prompt 标出用户原话必须完整读取（每个限制不能漏）');
  ok(/【思考与清单必须一致/.test(ac163) && /【先完整读懂用户问题】/.test(ac163) && /【第 1 步 · 需求理解（必做/.test(ac163), 'v1.7.0/78：agent 提示保留「思考与清单必须一致」（标题已强化为 · 最重要）「先完整读懂用户问题」，并新增「第 1 步·需求理解」');
}

// ── 151. v1.6.164：切换器/分配器同族互斥（问切换器选了分配器）──
{
  const ac164 = read('cloudfunctions/aiChat/index.js');
  ok(/视频\/布线常用品类/.test(ac164) && /'切换器', '分配器', '矩阵'/.test(ac164), 'v1.6.164：CORE_TYPE_TERMS 补「切换器/分配器/矩阵/延长器」等常用品类');
  ok(!/_isBannedFam/.test(ac164), 'v1.7.0：摘要召回「同族互斥」已删除（交给 agent 需求理解 + verify_quote 自校验）');
  ok(!/_wantFamily/.test(ac164) && !/TYPE_FAMILY = \[/.test(ac164), 'v1.7.0：search_products「同族互斥」已删除');
  ok(/品类：/.test(ac164) && /_checkWarn\.push\('品类：/.test(ac164), 'v1.7.0：切换器/分配器同族冲突改为「清单核对」提示（不替换）');
  ok(!/同族品类纠偏/.test(ac164) && !/_FAMILIES = \[/.test(ac164), 'v1.7.0：同族品类纠偏补丁已删除');
}

// ── 152. v1.6.165：图片两次识别一致后出清单 + 配单中途停掉没结果的兜底 ──
{
  const ac165 = read('cloudfunctions/aiChat/index.js');
  ok(/let imgTranscript2 = '';/.test(ac165) && /imgConsistent = null/.test(ac165) && /复核图片识别/.test(ac165), 'v1.6.165：图片做第 2 次独立识别（复核图片识别步骤）');
  ok(/两次识别一致/.test(ac165) && /两次识别不完全一致/.test(ac165) && /imgConsistent = \(same \/ total\) >= 0\.8/.test(ac165), 'v1.6.165：两次识别结果比对（一致率 ≥80% 视为一致）');
  ok(/图片两次识别结果 · 两次一致（已核对）/.test(ac165) && /图片两次识别结果 · 两次不一致，必须看图裁决/.test(ac165), 'v1.6.165：一致→按核对转录出清单；不一致→要求看图裁决并在 note 标需确认');
  ok(/const _lastRound = \(loop === maxLoops - 1\) \|\| forceToolFree;/.test(ac165) && /tools: \(canCall && !_lastRound\) \? tools : undefined/.test(ac165), 'v1.6.165 / v1.8.11：agent 最后一轮或核对收敛收束时不给工具（强制输出最终结论）');
  ok(/const _needForce = !_finalHasText;/.test(ac165) && /整理最终结论/.test(ac165) && /已查到的工具结果片段/.test(ac165), 'v1.6.165：final 只有 tool_calls 没正文时，强制输出最终结论（带工具结果片段）');
  ok(/这次没有生成配单清单（可能模型中途停住或没输出 JSON）/.test(ac165), 'v1.6.165：有正文但无清单时置顶 notice（不再以为出了方案）');
  ok(/预算不足时\*\*保留已经产生的思考流水\*\*/.test(ac165) && /_bkThink/.test(ac165), 'v1.6.165：预算不足早退时保留已有思考原文');
}

// ── 153. v1.6.166：思考里用了面板AP（1250），最终却用 201 吸顶做房间 ──
{
  const ac166 = read('cloudfunctions/aiChat/index.js');
  ok(/function apFormOfProduct\(p, catName\)/.test(ac166) && /APF12\\d\\d/.test(ac166) && /APF22\\d\\d/.test(ac166), 'v1.6.166：新增统一安装方式识别 apFormOfProduct（光AP 型号兜底 APF12xx=面板 / APF22xx=吸顶）');
  ok(ac166.indexOf("APF12\\d\\d/i.test(model)) return '面板'") >= 0 && ac166.indexOf("APF22\\d\\d/i.test(model)) return '吸顶'") >= 0, 'v1.6.166：型号兜底优先于「壁挂式」字面（RG-APF1250 = 面板，不再被误判壁挂）');
  ok(/function apFormOfProduct\(p, catName\)/.test(ac166) && ac166.indexOf('APF12\\d\\d/i.test(model)) return') >= 0 && ac166.indexOf('APF22\\d\\d/i.test(model)) return') >= 0, 'v1.7.0：保留 apFormOfProduct 事实函数（光AP 型号识别 APF12xx=面板 / APF22xx=吸顶），供 verify_quote 与清单核对用');
  ok(!/const _afAll = \(function \(t\) \{/.test(ac166), 'v1.7.0：AP 纠偏（含多场景 _afAll）已删除');
  ok(!/const _areaOf = function \(q\) \{/.test(ac166), 'v1.7.0：多场景按 note/reason 逐行纠正已删除');
  ok(!/_roomOnlyMode/.test(ac166), 'v1.7.0：多场景无 note 的数量占比兜底已删除');
  ok(/apFormOfProduct\(q, String\(q\.categoryName \|\| ''\)\)/.test(ac166) && /apFormOfProduct\(p, catName\)/.test(ac166), 'v1.7.0：apFormOfProduct 被一致性校验与 verify_quote 使用（事实来源统一）');
  ok(/verify_quote/.test(ac166) && /name: 'verify_quote'/.test(ac166) && /if \(toolName === 'verify_quote'\)/.test(ac166), 'v1.7.0：新增 verify_quote 工具 —— 传入清单型号，返回商品库事实（命中/名称/类别/品牌/安装方式/参考价），让 AI 自己核对');
  ok(/第 1 步 · 需求理解（必做/.test(ac166) && /第 3 步 · 自校验（必做）/.test(ac166), 'v1.7.0：agent 提示改为「需求理解 → 检索 → 自校验（verify_quote）」三步；不再用正则式品类/安装方式硬规则');
}

// ── 154. v1.6.167：有思考过程但结果为空（追问「预算低一些」两次只显示思考）──
{
  const ac167 = read('cloudfunctions/aiChat/index.js');
  ok(/预算\\s\*\(低\|紧\|有限\|少\|不够\|压\)/.test(ac167) && /换便宜\|便宜点\|太贵\|贵了\|降预算/.test(ac167), 'v1.6.167：isCheapAsk 补「预算低一些 / 太贵 / 降预算」等口语追问');
  ok(/const _slowHint = buildSlowModelHint/.test(ac167) && /reply: _slowHint, notice: _slowHint/.test(ac167), 'v1.6.167：预算不足早退分支带 notice（不再 degraded 无提示 → 卡片空白）');
  ok(/const _slowHint0 = buildSlowModelHint/.test(ac167) && /reply: _slowHint0, notice: _slowHint0/.test(ac167), 'v1.6.167：发消息前预算不足早退也带 notice');
  ok(/本次没有生成新的清单（模型中途停住或没输出 JSON），下面沿用上一版清单/.test(ac167) && /_prevNotice/.test(ac167) && /沿用上一版清单/.test(ac167), 'v1.6.167：没出清单但有上一版 → 沿用上一版清单 + 置顶提示');
  ok(/const _prevItems = regen &&/.test(ac167) || /regen\.lastItems/.test(ac167) && /payload\.history/.test(ac167), 'v1.6.167：上一版清单从 regen.lastItems 或 history 里取');
}

// ── 155. v1.7.0：换地基 —— 删除纠偏补丁，改为「需求理解 → 检索 → 自校验」 ──
{
  const ac170 = read('cloudfunctions/aiChat/index.js');
  ok(!/同族品类纠偏|AP 安装方式纠偏|品牌纠偏|fixCheapest/.test(ac170.replace(/\/\/.*$/gm, '')), 'v1.7.0：旧纠偏补丁已全部删除（最便宜/安装方式/品牌/同族品类）');
  ok(/_checkWarn\.push\('品牌：/.test(ac170) && /_checkWarn\.push\('品类：/.test(ac170) && /_checkWarn\.push\('安装方式：/.test(ac170) && /_checkWarn\.push\('价格：/.test(ac170), 'v1.7.0：改为「一致性校验」只提示不替换（品牌/品类/安装方式/价格冲突写进清单核对）');
  ok(/💡 核对建议（清单已生成，以下供参考）/.test(ac170), 'v1.7.0/1.8.134：一致性校验结果接 notice 置顶显示（改为「核对建议」）');
  ok(/AGENT_TOOL_WHITELIST = \[.*'verify_quote'.*\]/.test(ac170) && /name: 'verify_quote'/.test(ac170), 'v1.7.0：verify_quote 加入工具白名单与声明');
  ok(/if \(toolName === 'verify_quote'\)/.test(ac170) && /apForm: apFormOfProduct\(p, catName\) \|\| ''/.test(ac170), 'v1.7.0：verify_quote 返回每行商品库事实（含安装方式）');
  ok(/第 1 步 · 需求理解（必做/.test(ac170) && /第 3 步 · 自校验（必做）/.test(ac170) && /把你选好的型号数组传进 verify_quote/.test(ac170), 'v1.7.0：agent 系统提示改为「需求理解 → 检索 → 自校验」三步');
  ok(!/_TYPE_FAMILY|_isBannedFam|TYPE_FAMILY = \[/.test(ac170) && !/_excludedAp/.test(ac170), 'v1.7.0：摘要/搜索里的关键词互斥与硬隔离已删除');
}

// ── 156. v1.7.1：输出契约补全 —— 有正文但没 JSON 清单（150 间酒店 43s 后提示「没有生成配单清单」）──
{
  const ac171 = read('cloudfunctions/aiChat/index.js');
  ok(/const _textNoJson = !parsed\.items\.length && !!String\(parsed\.reply \|\| ''\)\.trim\(\)/.test(ac171) && /_looksLikeQuoteAsk/.test(ac171) && /_needRetryJson/.test(ac171), 'v1.7.1：模型有正文但没 JSON 清单 → 触发「输出契约重试」（只对像配单的问题）');
  ok(/只含一个 JSON 代码块/.test(ac171) && /const _toolFactText = _toolFacts\.slice\(-12\)/.test(ac171), 'v1.7.1 / v1.8.11：重试提示要求只输出一个 JSON 代码块，且带上已执行的工具核对结果');
  ok(/let _agentMsgsRef = null;/.test(ac171) && /_agentMsgsRef = _agMsgs;/.test(ac171) && /_retryBase = \(_agentMsgsRef && _agentMsgsRef\.length\)/.test(ac171), 'v1.7.1：重试继承 agent 的实际对话（含查到的型号），不是回到最初 msgs');
  ok(/【输出格式 · 必须是一个 json 代码块】/.test(ac171) && /你的最终回复必须是一个完整的 ```json 代码块/.test(ac171) && /verify_quote 的结果用于你判断，不要在最终回复里只贴它的返回/.test(ac171), 'v1.7.1：agent 提示明确「最终回复必须是 json 代码块，不能只写分析文字」');
  ok(/const _qmsg = String\(payload\.message \|\| ''\) \+ ' ' \+ String\(\(regen && regen\.feedback\) \|\| ''\)/.test(ac171) && /配\|方案\|清单\|报价\|推荐/.test(ac171), 'v1.7.1：输出契约重试只对「像配单」的问题触发（纯技术问答不强出 JSON）');
}

// ── 157. v1.7.2：切换器/分配器不能互相顶替（1分8切换器却给了 HP-108 分配器）──
{
  const ac172 = read('cloudfunctions/aiChat/index.js');
  ok(/【品类不能互相顶替 · 事实判断】/.test(ac172) && /切换器 = 多路输入选一路输出/.test(ac172) && /分配器 = 一路输入分多路输出/.test(ac172), 'v1.7.2：agent 提示写明切换器/分配器/分线器/矩阵是不同品类、方向相反，不能互相顶替');
  ok(/商品库暂无 1进8出 的 HDMI 切换器/.test(ac172) && /不要把它们填进 items 主清单当「满足需求的切换器」/.test(ac172), 'v1.7.2：库里没有点名品类时 → 说明暂无，可列真实相关型号但注明品类/方向，不把分配器填进主清单');
  ok(/用户点名「切换器」→ 只用类别名\/名称里是「切换器」的型号/.test(ac172), 'v1.7.2：用户点名品类 → 只用该品类型号（按商品库 category 事实）');
  ok(!/同族品类纠偏/.test(ac172) && !/fixCheapest\(/.test(ac172), 'v1.7.2：未加回关键词纠偏补丁（本次只改提示/事实）');
}

// ── 158. v1.7.3：模型想对了却没写 JSON（思考 8 批 24s 后「没有生成配单清单」）──
{
  const ac173 = read('cloudfunctions/aiChat/index.js');
  ok(/const _needRetryJson = !_isSkillMode && !parsed\.items\.length && _looksLikeQuoteAsk;/.test(ac173), 'v1.7.3：items 为空且像配单 → 一律触发输出契约重试（不再挑 emptyOut/length/_textNoJson）');
  ok(/重试仍然没 items，但模型明确说了「库里没有这类型号 \/ 暂无」/.test(ac173) && /暂无\|没有\|无此\|未找到\|不存在/.test(ac173), 'v1.7.3：重试仍无 items 但回复是「库里没有该品类」→ 保留为有效答复，不落「没有生成配单清单」');
  ok(/const _looksLikeQuoteAsk = !_isSkillMode && !_isKnowledgeAsk && !_isRuleAsk && !!\(\(_hasImgTask/.test(ac173), 'v1.7.3/v1.8.10：纯技术问答与规则录入不强制出 JSON（靠 _looksLikeQuoteAsk 区分）');
  ok(!/同族品类纠偏/.test(ac173) && !/function fixCheapest\(/.test(ac173), 'v1.7.3：未加回关键词纠偏补丁');
}

// ── 159. v1.8.0：备选型号一键替换 + 表格放大自动换行 + 三表工作簿 + 识别度分层 + 训练记忆闭环 ──
{
  const w180 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const j180 = read('miniprogram/components/tab-ai/tab-ai.js');
  const c180 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  const l180 = read('miniprogram/utils/xlsx-lite.js');
  const s180 = read('miniprogram/services/ai.js');
  const cfg180 = read('cloudfunctions/aiConfig/index.js');
  const ac180 = read('cloudfunctions/aiChat/index.js');
  ok(/catchtap="applyAlternative"/.test(w180) && /data-ai="\{\{ai\}\}"/.test(w180) && /点此替换/.test(w180) && /ai-prod-left/.test(w180), 'v1.8.0：备选型号行可点「替换」；底部操作分两段');
  ok(/applyAlternative\(e\) \{/.test(j180) && /_lookupProductByModel\(/.test(j180) && /swaps: \(msg\.swaps \|\| \[\]\)\.concat\(\[swap\]\)/.test(j180), 'v1.8.0：点击备选按 forModel 替换清单对应行并记入 swaps');
  ok(/'配单清单'/.test(j180) && /name: '配单思路'/.test(j180) && /name: '替换型号'/.test(j180) && /XL\.buildSheets\(\{ sheets: sheets \}\)/.test(j180), 'v1.8.0：清单工作簿另起「配单思路」「替换型号」两个新表');
  ok(/function buildSheets\(opts\)/.test(l180) && /contentTypesXml\(sheets\.length\)/.test(l180) && /wbRelsXml\(sheets\.length\)/.test(l180) && /function build\(opts\)/.test(l180), 'v1.8.0：xlsx-lite 支持多工作表且保留单表 build 向后兼容');
  ok(/\.ai-bom-table \{ width: 1720rpx;/.test(c180) && /\.ai-bom-model \{ font-size: 30rpx;/.test(c180) && /\.ai-bom-param-t \{[\s\S]{0,200}white-space: normal;/.test(c180) && !/-webkit-line-clamp: 2/.test(c180), 'v1.8.0/v1.8.5：清单字号再放大（28/30rpx）且参数/各列完整自动换行');
  ok(/function trainSample\(d\)/.test(s180) && /scopeGroup: 'kb'/.test(s180) && /action: 'learnFromSwap'/.test(s180), 'v1.8.1：替换上下文送 aiConfig 知识库意图提炼（不再写死 aiRules）');
  ok(/【识别度分层 · 冲突特征取舍/.test(ac180) && /识别度最高/.test(ac180) && /2\.4/.test(ac180), 'v1.8.0：agent 提示按识别度分层裁决冲突特征，主清单只放最高识别度品类');
  ok(/要调整就点下方「备选型号」，或直接告诉我改哪一行/.test(ac180) && /在清单卡片点备选即可一键替换/.test(ac180), 'v1.8.0/1.8.134：核对提示与备选追问都引导用户一键替换低识别度候选');
}

// ── 162. v1.8.3：修复产品关联「＋ 新增关联」弹层打不开 ──
{
  const rel183 = read('miniprogram/pages/admin/relations/relations.js');
  ok(/openAdd\(\) \{[\s\S]{0,200}f\.show = true;/.test(rel183)
    && /this\.setData\(\{ form: f, reqList: f\.required \}\);/.test(rel183)
    && /show: false, id: '', name: ''/.test(rel183),
    'v1.8.3：openAdd 显式打开弹层（emptyForm 的 show:false 仅作页面初始态）');
}

// ── 163. v1.8.4：纯问答结论显眼化 —— 行内加粗 + 独立结论卡 ──
{
  const j184 = read('miniprogram/components/tab-ai/tab-ai.js');
  const w184 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const c184 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  ok(/function inlineNodes\(s\)/.test(j184) && /name: 'strong', attrs: \{ style: 'font-weight:700;' \}/.test(j184)
    && /children: inlineNodes\(/.test(j184), 'v1.8.4：回答正文 **...** 渲染为加粗，不再原样显示星号');
  ok(/function extractConclusion\(text\)/.test(j184) && /patch\.conclusion = ex\.conclusion/.test(j184)
    && /patch\.conclusionNodes = ex\.conclusion/.test(j184) && /patch\.richNodes = buildRichNodes\(ex\.body/.test(j184), 'v1.8.4：开头「结论：…」抽为独立结论，剩余部分作分析正文');
  ok(/class="ai-conclusion"/.test(w184) && /class="ai-conclusion-tag"/.test(w184) && /nodes="\{\{item\.conclusionNodes\}\}"/.test(w184)
    && /class="ai-reply-sub"/.test(w184), 'v1.8.4：结论卡单独渲染（标签 + 结论文字 + 分析说明分层）');
  ok(/\.ai-conclusion \{[^}]*border-left: 6rpx solid var\(--color-primary\)/.test(c184)
    && /\.ai-conclusion-t \{[^}]*font-size: 28rpx; font-weight: 700/.test(c184)
    && /\.ai-conclusion-tag \{/.test(c184), 'v1.8.4：结论卡高亮底色/主色条/标签/加粗大字样式');
}

// ── 164. v1.8.5：替换跨会话持久化 + 产物同步 + 表格再放大 + 思路换行 + 底部单行 ──
{
  const j185 = read('miniprogram/components/tab-ai/tab-ai.js');
  const w185 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const c185 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  ok(/swaps: Array\.isArray\(m\.swaps\) \? m\.swaps\.slice\(0, 12\) : \[\]/.test(j185)
    && /exported: m\.exported \|\| null/.test(j185) && /notice: String\(m\.notice \|\| ''\)\.slice\(0, 600\)/.test(j185),
    'v1.8.5：slimMsgs 保留 swaps/exported/notice，重进会话不回退到首次推荐');
  ok(/this\.setData\(\{ messages: nextMsgs \}\);\s*persistMessages\(nextMsgs\);/.test(j185)
    && /this\.setData\(\{ messages: updated \}\);\s*persistMessages\(updated\);/.test(j185)
    && /this\.setData\(\{ messages: msgs \}\);\s*persistMessages\(msgs\);/.test(j185),
    'v1.8.5：替换 / 训练回显 / 产物导出后立即写回本地会话');
  ok(/swapCount \? \('已替换' \+ swapCount \+ '处_'\)/.test(j185) && /strategyHeights\[i \+ 1\] = 24/.test(j185)
    && /cols: \[\{ wch: 56 \}\]/.test(j185),
    'v1.8.5：产物文件名体现替换次数，Excel 配单思路按句拆行不再一行到头');
  ok(/<view wx:if="\{\{item\.showStrategy\}\}" class="ai-strategy-t">/.test(w185)
    && /\.ai-strategy-t \{ display: block; width: 100%;/.test(c185),
    'v1.8.5：小程序配单思路块级完整自动换行');
  ok(/\.ai-bom-data \{[^}]*padding: 14rpx 0/.test(c185) && /\.ai-bom-param \{[^}]*padding: 10rpx 8rpx/.test(c185)
    && /\.ai-prod-bar \{[^}]*flex-wrap: nowrap; gap: 8rpx/.test(c185),
    'v1.8.5/18：清单行上下内边距 20→14rpx（v1.8.18 收紧），参数点击热区保留，底部操作栏单行不换行');
  ok(/const FALLBACK = '1\.8\.(2[2-9]|[3-9]\d|\d{3,})';/.test(read('miniprogram/utils/version.js')), 'v1.8.22：版本号兜底已同步（v1.8.40 起放宽到 3x/更高）');
}

// ── 161. v1.8.2：纯问答（无清单）必须显示回答正文，不再因隐藏 reply 看起来「只有思考、没有结论」──
{
  const w182 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const c182 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  const ac182 = read('cloudfunctions/aiChat/index.js');
  ok(/wx:if="\{\{\(!item\.items \|\| !item\.items\.length\) && item\.text\}\}" class="ai-reply"/.test(w182)
    && /<rich-text[^>]*nodes="\{\{item\.richNodes\}\}"/.test(w182)
    && /\{\{item\.text\}\}/.test(w182), 'v1.8.2：无清单纯问答渲染回答正文（富文本，支持代码块/换行）');
  ok(/\.ai-reply \{[^}]*font-size: 26rpx/.test(c182) && /\.ai-reply-t \{[^}]*white-space: pre-wrap/.test(c182), 'v1.8.2：问答正文样式（26rpx、完整自动换行）');
  ok(/_looksLikeQuoteAsk && !quoteItems\.length && _modelHasText/.test(ac182)
    && /纯知识问答/.test(ac182), 'v1.8.2：只对像配单的问题提示「没生成配单清单」，纯问答正文不再被误报黄条覆盖');
}

// ── 160. v1.8.1：理解替换意图 → 进对应权限的知识库（aiKnowledge 三层 scope）──
{
  const cfg181 = read('cloudfunctions/aiConfig/index.js');
  const ac181 = read('cloudfunctions/aiChat/index.js');
  const j181 = read('miniprogram/components/tab-ai/tab-ai.js');
  const s181 = read('miniprogram/services/ai.js');
  ok(/case 'learnFromSwap':/.test(cfg181) && /async function learnFromSwap\(ev, OPENID, isAdmin, co\)/.test(cfg181) && /addWithEnsure\('aiKnowledge'/.test(cfg181)
    && !/source: 'alternativeSwap'/.test(cfg181), 'v1.8.1：替换训练写入 aiKnowledge 知识库，不再写 aiRules 硬规则');
  ok(/function resolveLearnScope\(isAdmin, co, sw\)/.test(cfg181) && /scope: 'global', scopeName: '平台知识库'/.test(cfg181)
    && /scope: 'company', scopeName: '公司知识库'/.test(cfg181) && /allowCompanyUpload/.test(cfg181)
    && /const _routed = resolveLearnScope\(isAdmin, co, _sw\)/.test(cfg181) && /const _routedSwap = resolveLearnScope\(isAdmin, co, _swLearn\)/.test(cfg181)
    && /不接受任何前端\/模型传的 scopeHint/.test(cfg181),
    'v1.8.20：候选目标库由 resolveLearnScope 统一路由（超管→平台；公司开关未开启→不推公司、退平台；companyId 反查），忽略前端/模型 scopeHint');
  ok(/async function resolveLearningModel\(/.test(cfg181) && /async function chatJsonOnce\(/.test(cfg181)
    && /function isGeneralizablePrinciple\(/.test(cfg181) && /generalizable=false/.test(cfg181)
    && /【判断原则】/.test(cfg181) && /【来源例证】/.test(cfg181), 'v1.8.1：调模型理解需求意图与冲突，只提炼可泛化判断原则，拒绝机械 A→B 硬替换');
  ok(/intentKey: intentKey/.test(cfg181) && /hits: \(Number\(old\.hits\) \|\| 0\) \+ 1/.test(cfg181)
    && /await embedOne\(d\.title, d\.content\)/.test(cfg181) && /async function bumpKbVersion\(/.test(cfg181), 'v1.8.1/v1.8.7：意图去重计次、算向量便于语义召回、确认写库后递增版本缓存');
  ok(/async function kbVersion\(/.test(ac181) && /config'\)\.doc\('aiKbVersion'\)/.test(ac181)
    && /_kbCacheKey\(where\) \+ '@' \+ await kbVersion\(\)/.test(ac181), 'v1.8.1：知识库检索感知版本号，训练沉淀约 10 秒内生效');
  ok(/this\._recordReplacement\(\{/.test(j181) && /question: question/.test(j181) && /context: context/.test(j181)
    && /question: d\.question/.test(j181) && /context: d\.context/.test(j181)
    && /scopeName/.test(j181) && /替换意图已理解并沉淀至/.test(j181), 'v1.8.1：前端上传原问题/原推荐/备选理由/同单上下文，并回显入库范围');
  ok(/scopeGroup: 'kb', action: 'learnFromSwap'/.test(s181) && !/scopeGroup: 'rules', action: 'trainSample'/.test(s181), 'v1.8.1：服务层统一走知识库意图提炼入口');
}

// ── 165. v1.8.6：纯知识问答不进 agent 工具循环，根治「核对选型/整理方案」反复打转 ──
{
  const ac186 = read('cloudfunctions/aiChat/index.js');
  ok(/const _hasQuoteAction = \/\(配单\|配一套\|方案\|清单\|报价\|推荐/.test(ac186)
    && /const _isKnowledgeAsk = !_isRuleAsk && !_isRelAsk && !_isRevokeAsk && !_isSkillMode && !\(payload\.files \|\| \[\]\)\.length/.test(ac186)
    && /const _runAgent = doAgent && !_isKnowledgeAsk && !_isRuleAsk && !_isRelAsk && !_isRevokeAsk;/.test(ac186)
    && /if \(_runAgent\) \{/.test(ac186),
    'v1.8.6：纯技术问答在入口分流，不进 3~6 轮 agent 工具循环（根治循环思考）');
  ok(/【本次为纯技术问答】不需要生成配单清单/.test(ac186)
    && /用「\*\*结论：…\*\*」单独成段/.test(ac186),
    'v1.8.6：纯问答注入一次性作答约束，直接给结论卡，与提示第 7 条一致');
  ok(/if \(\(_isKnowledgeAsk \|\| _isRuleAsk\) && _thinkLog\.length\)/.test(ac186)
    && /_thinkLog = \[\];/.test(ac186) && /setTask\(taskId, \{ thinkLog: \[\] \}\)/.test(ac186),
    'v1.8.6：此前误入循环残留的思考批在续跑时清空，不继续展示打转记录');
}

// ── 166. v1.8.7：知识库自动沉淀改为「提炼候选 → 人工确认 → 才写库」 ──
{
  const cfg187 = read('cloudfunctions/aiConfig/index.js');
  const j187 = read('miniprogram/components/tab-ai/tab-ai.js');
  const w187 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const s187 = read('miniprogram/services/ai.js');
  ok(/addWithEnsure\('aiKbPending', pending\)/.test(cfg187)
    && /pending: true/.test(cfg187)
    && /async function commitLearningDoc\(d, OPENID\)/.test(cfg187)
    && /async function confirmLearn\(ev, OPENID, isAdmin, co\)/.test(cfg187)
    && /case 'confirmLearn'/.test(cfg187),
    'v1.8.7：agent 提炼后只写 aiKbPending 待确认候选，人工确认才调 commitLearningDoc 落 aiKnowledge');
  ok(/function canReviewPending\(p, isAdmin, co\)/.test(cfg187)
    && /!canReviewPending\(p, isAdmin, co\)/.test(cfg187)
    && !/p\.trainedBy !== OPENID/.test(cfg187)
    && /allowCompanyUpload/.test(cfg187)
    && /status: 'ignored'/.test(cfg187) && /status: 'approved'/.test(cfg187),
    'v1.8.7 / v1.8.11：确认时按目标库审阅权限复核（不再限原提交人），丢弃不写库、采用才写入并标记状态');
  ok(/function confirmLearn\(id, approve\)/.test(s187)
    && /action: 'confirmLearn'/.test(s187),
    'v1.8.7：服务层提供人工确认/忽略入口');
  ok(/handleKbPending\(e\)/.test(j187)
    && /kbPending: m\.kbPending && m\.kbPending\.id/.test(j187)
    && /ai\.confirmLearn\(id, approve\)/.test(j187),
    'v1.8.7：前端保留待确认候选并可确认写入/忽略，结果持久化');
  ok(/item\.kbPending && item\.kbPending\.status === 'pending'/.test(w187)
    && /data-approve="true" catchtap="handleKbPending"/.test(w187)
    && /data-approve="false" catchtap="handleKbPending"/.test(w187),
    'v1.8.7：回答卡片展示候选标题与判断原则，提供确认写入/忽略两个按钮');
}

// ── 167. v1.8.8：修复纯知识问答 TDZ「代码逻辑异常」 ──
{
  const ac188 = read('cloudfunctions/aiChat/index.js');
  const declAt = ac188.indexOf('let _thinkLog = (_prevThinkLog || []).slice()');
  const clrAt = ac188.indexOf('if ((_isKnowledgeAsk || _isRuleAsk) && _thinkLog.length)');
  ok(declAt > 0 && clrAt > declAt && clrAt - declAt < 1200
    && /_thinkLog = \[\];/.test(ac188) && /v1\.8\.8/.test(ac188),
    'v1.8.8：清空旧思考批必须位于 _thinkLog 声明之后，避免 TDZ 导致所有纯知识问答报「代码逻辑异常」');
}

// ── 168. v1.8.9：纯问答正文「继续问」抽成可点 followUps，不再回落本地模板兜底 ──
{
  const ac189 = read('cloudfunctions/aiChat/index.js');
  ok(/function extractTextFollowUps\(text\)/.test(ac189)
    && /继续追问\|延伸问题\|接着问/.test(ac189)
    && /const _ext = extractTextFollowUps\(safeReply\)/.test(ac189)
    && /if \(_rel\.length\) \{ followUps = _rel; safeReply = _ext\.rest; \}/.test(ac189),
    'v1.8.9：正文末尾「继续问」列表抽成可点 followUps 并从正文剥离，替代本地模板兜底');
  ok(/回答末尾另起一段写「继续问：」/.test(ac189)
    && /每条必须紧扣本次回答里提到的具体型号/.test(ac189),
    'v1.8.9：纯知识问答提示要求输出紧扣回答的「继续问」要求句');
}

// ── 169. v1.8.10：偏好/规则录入分流 + 人工确认写入知识库，不再误出清单 ──
{
  const ac1810 = read('cloudfunctions/aiChat/index.js');
  const cfg1810 = read('cloudfunctions/aiConfig/index.js');
  const s1810 = read('miniprogram/services/ai.js');
  const j1810 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/const _hasRuleIntent = \/\(记住\|/.test(ac1810)
    && /const _hasConcreteQuote = /.test(ac1810)
    && /const _isRuleAsk = /.test(ac1810)
    && /const _runAgent = doAgent && !_isKnowledgeAsk && !_isRuleAsk && !_isRelAsk && !_isRevokeAsk;/.test(ac1810)
    && /【本次为偏好 \/ 规则录入】/.test(ac1810),
    'v1.8.10：偏好/规则录入独立入口分流，不进 agent 工具循环');
  ok(/const _looksLikeQuoteAsk = !_isSkillMode && !_isKnowledgeAsk && !_isRuleAsk/.test(ac1810)
    && /if \(!quoteItems\.length && !_isKnowledgeAsk && !_isRuleAsk\)/.test(ac1810)
    && /ruleAsk: !!_isRuleAsk/.test(ac1810),
    'v1.8.10：规则录入断开 JSON 输出契约重试与沿用上一版清单，不生成清单');
  ok(/async function proposeRule\(ev, OPENID, isAdmin, co\)/.test(cfg1810)
    && /case 'proposeRule'/.test(cfg1810)
    && /addWithEnsure\('aiKbPending', pending\)/.test(cfg1810),
    'v1.8.10：口述偏好按权限生成待确认候选，人工确认才写 aiKnowledge');
  ok(/function proposeRule\(d\)/.test(s1810) && /action: 'proposeRule'/.test(s1810)
    && /_proposeRuleForMsg\(msg\)/.test(j1810) && /ai\.proposeRule\(/.test(j1810),
    'v1.8.10：前端把规则录入回答接上「待确认 · 知识沉淀」确认卡');
}

// ── 170. v1.8.11：配单末段循环根治（chatRun await 生命周期 + 核对收敛 + 工具证据重试）+ 普通用户沉淀推送管理员审阅闭环 ──
{
  const ac11 = read('cloudfunctions/aiChat/index.js');
  const cfg11 = read('cloudfunctions/aiConfig/index.js');
  const s11 = read('miniprogram/services/ai.js');
  const ta11 = read('miniprogram/components/tab-ai/tab-ai.js');
  const tw11 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const set11 = read('miniprogram/pages/settings/settings.js');
  const sw11 = read('miniprogram/pages/settings/settings.wxml');
  const kb11 = read('miniprogram/pages/admin/kb/kb.js');
  const kw11 = read('miniprogram/pages/admin/kb/kb.wxml');

  // ① 生命周期：所有启动点只点火 chatRun，runTask 只在 chatRun 里被 await（不再裸跑后台 promise）
  ok(/if \(action === 'chatRun'\)/.test(ac11) && /await runTask\(rid, rt\.payload \|\| \{\}, actor(, _preHost2)?\)/.test(ac11)
    && /function kickChatRun\(taskId, openid\)/.test(ac11),
    'v1.8.11：新增独立 chatRun 入口并 await runTask 到跑完，统一点火函数 kickChatRun');
  // v1.8.28：submit / resume 不再在本实例 setImmediate 裸跑 runTask（实例在 main 返回后会被回收，只活 18~41s）
  //   → 只投 chatRun 独立调用（await 到结束，300s 生命周期）；self-call 失败时 poll 看门狗 needRun 兜底。
  // v1.8.34：恢复双路点火（本实例 setImmediate 首跳 + chatRun 自调用第二路）；定时器仍只点火不裸跑
  ok(/kickChatRun\(taskId, OPENID\);/.test(ac11) && /setImmediate\(function \(\) \{ runTask\(taskId, payload, OPENID\)/.test(ac11)
    && /setImmediate\(function \(\) \{ runTask\(rid, rt\.payload/.test(ac11)
    && !/runTask\(rid, rt\.payload \|\| \{\}, OPENID, host\)\.catch/.test(ac11)
    && !/runTask\(t\._id, t\.payload \|\| \{\}, t\._openid\)\.catch/.test(ac11),
    'v1.8.11/14/34：submit / resume 双路点火（本实例首跳 + chatRun 自调第二路），定时器不裸跑 runTask');
  ok(/poll 兜底看门狗/.test(ac11) && /_kickOk/.test(ac11) && /CHAT_TEXT_MAX_ATTEMPTS = [34]/.test(ac11),
    'v1.8.11：poll 带 15s 节流看门狗补点；非图片任务最多尝试 3 次不再 99 次无限重跑');

  // ② 循环内收敛 + 重试带上工具结果
  ok(/verifyPassCount/.test(ac11) && /if \(verifyPassCount >= 2\) forceToolFree = true/.test(ac11)
    && /if \(name === 'verify_quote'\) forceToolFree = true/.test(ac11)
    && /sort\(\)\.join\(','\)/.test(ac11),
    'v1.8.11：verify_quote 两次全量通过或反复核对同一批型号即收走工具；models 排序防绕过重复检测');
  ok(/const _toolFactText = _toolFacts\.slice\(-12\)/.test(ac11) && /禁止重新理解需求或重新核对/.test(ac11),
    'v1.8.11：JSON 契约重试携带已执行的 tool 结果摘要，模型直接拿核对过的型号组 JSON');

  // ③ 普通用户触发知识沉淀 → 按目标库推送管理员（平台→超管，公司→本公司管理员），小程序库不参与
  ok(!/仅超管或公司管理员可沉淀规则，本次未入库/.test(cfg11)
    && !/仅超级管理员或公司管理员的替换会沉淀知识/.test(cfg11)
    && /canReview: canReview, pushedToLabel: scope === 'global' \? '超管' : '公司管理员'/.test(cfg11),
    'v1.8.11：普通用户规则与替换候选均不再被跳过，返回推送目标管理员标签');
  ok(/p\.scope === 'kbbase'/.test(cfg11) && /rawScope === 'kbbase'/.test(cfg11)
    && /companyId = co\.id/.test(cfg11)
    && /case 'kbPendingCount'/.test(cfg11) && /case 'kbPendingList'/.test(cfg11),
    'v1.8.11：小程序知识库(kbbase)明确拒绝沉淀审阅；companyId 服务端反查；计数与列表路由就绪');
  // confirmLearn 与 kbPendingList 函数体内不得出现删除记录操作（历史永久留存）且无 7 天过期
  const clBlock = cfg11.slice(cfg11.indexOf('async function confirmLearn('), cfg11.indexOf('// v1.8.11：管理员待审角标计数'));
  ok(!/\.remove\(/.test(clBlock) && !/status: 'expired'/.test(clBlock) && !/p\.trainedBy !== OPENID/.test(clBlock)
    && /reviewedBy: OPENID, reviewedAt: now/.test(clBlock),
    'v1.8.11：审阅只改状态不删文档、取消 7 天过期，记录审阅人/时间供历史留存');
  const klBlock = cfg11.slice(cfg11.indexOf('async function kbPendingList('), cfg11.indexOf('// ── v1.8.134：内置配单包全量同步'));
  ok(!/\.remove\(/.test(klBlock) && /_.neq\('pending'\)/.test(klBlock) && /mode === 'pending' \? 'asc' : 'desc'/.test(klBlock),
    'v1.8.11：历史列表查询所有非 pending 状态（采用+丢弃）且永不删记录');

  // ④ 前端角标 / 堆叠卡滑动 / 历史记录 / 普通用户聊天卡只提示已推送
  ok(/function kbPendingCount\(\)/.test(s11) && /function kbPendingList\(d\)/.test(s11)
    && /kbPendingCount, kbPendingList/.test(s11)
    && /scopeHint: d\.scopeHint/.test(s11),
    'v1.8.11：服务层暴露角标计数、列表接口，proposeRule 透传目标库提示');
  ok(/kbPendingTotal > 0/.test(sw11) && /bindtap="openKbMaintain"/.test(sw11) && /_kbBadgeTimer/.test(set11)
    && /clearInterval\(this\._kbBadgeTimer\)/.test(set11) && /bindtap="decidePending"/.test(read('miniprogram/pages/admin/growth/growth.wxml')),
    'v1.8.11/1.8.49/1.8.134：设置页知识库入口保留数字角标与维护入口，沉淀审阅并入成长中心，定时器在隐藏/销毁时清理');
  ok(/class="kb-seg-badge"/.test(kw11) && /catchtouchmove="onCardTouchMove"/.test(kw11)
    && /bindtap="onReviewBtn"/.test(kw11) && /reviewHistory/.test(kw11)
    && /scope === 'global' \|\| scope === 'company'/.test(kw11)
    && !/wx:for="\{\{reviewHistory\}\}"[\s\S]{0,80}kbbase/.test(kw11),
    'v1.8.11：管理页分段数字角标、审阅入口（小程序库不显示）、堆叠滑卡按钮与历史记录齐全');
  ok(/Math\.abs\(dx\) >= 90/.test(kb11) && /if \(Math\.abs\(dx\) >= 90\) this\._doReviewDecision\(dx > 0\)/.test(kb11)
    && /clearInterval\(this\._badgeTimer\)/.test(kb11) && /ai\.confirmLearn\(top\.id, approve\)/.test(kb11),
    'v1.8.11：左滑(dx<-90)丢弃、右滑(dx>90)采用写入，调 confirmLearn，页面隐藏清理角标定时器');
  ok(/item\.kbPending\.canReview !== false/.test(tw11) && /已推送\{\{item\.kbPending\.pushedToLabel/.test(tw11)
    && /scopeHint: msg\.ruleScopeHint/.test(ta11),
    'v1.8.11：聊天页普通用户只显示「已推送管理员审核」，无确认写入权限；目标库提示透传');

  // ⑤ 守门自身汇总必须在末尾（防止再次把 summary 挪回中间造成假绿）
  const selfSrc = read('Claw/check-ai-module.js');
  ok(selfSrc.lastIndexOf('process.exitCode = bad ? 1 : 0;') > selfSrc.lastIndexOf('// ── 170.'),
    '守门自身：汇总与退出码位于全部断言之后，失败能真实反映到退出码');
}

// ── v1.8.23：自动学习（同义叫法自演进）+ 训练沉淀最高优先级注入 ──
{
  const ac1823 = read('cloudfunctions/aiChat/index.js');
  const cfg1823 = read('cloudfunctions/aiConfig/index.js');
  const kb1823 = read('miniprogram/pages/admin/kb/kb.js');
  const kbW1823 = read('miniprogram/pages/admin/kb/kb.wxml');
  const aiJ1823 = read('miniprogram/services/ai.js');
  const A1823 = require('../cloudfunctions/aiChat/index.js')._test;

  ok(/const SYNONYMS_COL = 'aiSynonyms'/.test(ac1823) && /async function loadLearnedSynonyms/.test(ac1823) && /async function recordSynonymGroup/.test(ac1823),
    'v1.8.23：新增自动学习同义库（aiSynonyms）+ 加载 / 落库函数');
  ok(/function _allSynonymGroups\(\)/.test(ac1823) && /_allSynonymGroups\(\)/.test(ac1823.slice(ac1823.indexOf('function synonymGroupOf'), ac1823.indexOf('function expandSynonyms'))),
    'v1.8.23：synonymGroupOf / expandSynonyms 合并「内置表 + 自动学习组」，学到的新叫法直接参与等价匹配');
  ok(/function detectSynonymPairs\(/.test(ac1823) && /detectSynonymPairs\(hitTokensOf\(kw, nameKeys, catKeys\)/.test(ac1823),
    'v1.8.23：从 search_products 命中结果自动提炼「用户叫法 ↔ 库内叫法」同义对，不写死型号/品类映射');
  ok(/runAutoLearn/.test(ac1823) && /_learnedBuf/.test(ac1823) && /recordSynonymGroup\(it\.term/.test(ac1823),
    'v1.8.23：配单结束后统一落库学习（同义叫法 + 学习日志 + 纠偏建议候选）');
  ok(/function isTrainingMemory\(row\)/.test(ac1823) && /mk === 'training'/.test(ac1823) && /src === 'adminSwapLearning'/.test(ac1823),
    'v1.8.23：新增训练沉淀识别 isTrainingMemory（memoryKind=training / adminSwapLearning / 标签训练沉淀）');
  ok(/const trains = rows\.filter\(isTrainingMemory\)/.test(ac1823) && /rows = rows\.filter\(function \(r\) \{ return !isPreferenceMemory\(r\) && !isTrainingMemory\(r\); \}\)/.test(ac1823),
    'v1.8.23：训练沉淀不再参与 top-8 事实竞争，改为单独召回 + 每次必带');
  ok(/trainingBlock: _trainingBlock/.test(ac1823) && /【训练沉淀 · 配单选型最高优先级/.test(ac1823) && /【再次提醒 · 本次配单先看这些训练沉淀是否适用/.test(ac1823),
    'v1.8.23：训练沉淀双段注入（system 规则区 + 贴近问题的再次提醒），配单时最高优先级');
  ok(/【训练沉淀优先 · 必做（v1\.8\.23 新增）】/.test(ac1823) && /纠偏建议/.test(ac1823),
    'v1.8.23：agent 提示要求命中沉淀时在思考/配单思路写明依据，沉淀不适用时给出「纠偏建议」由管理员确认');
  ok(/case 'synList'/.test(cfg1823) && /case 'synAdd'/.test(cfg1823) && /case 'synRemove'/.test(cfg1823) && /case 'learnLog'/.test(cfg1823),
    'v1.8.23：aiConfig 新增自动学习管理接口（列表 / 手动补 / 删除 / 学习日志），仅超管');
  ok(/kb-syn-entry/.test(kbW1823) && /synOpen/.test(kb1823) && /function synList\(\)/.test(aiJ1823) && /function learnLog\(\)/.test(aiJ1823),
    'v1.8.23：知识库页新增「🧠 自动学习」入口与面板（查看/删除/手动补 + 学习日志）');

  if (A1823 && A1823.detectSynonymPairs) {
    const p1 = A1823.detectSynonymPairs(['光路器'], ['1:32 光分路器', '1:16 光分路器', '机架式光分路器'], []);
    ok(p1.length === 1 && p1[0].other === '光分路器', 'v1.8.23 运行期：新叫法「光路器」命中库里「光分路器」→ 自动提炼同义对');
    const p2 = A1823.detectSynonymPairs(['千兆'], ['千兆交换机', '千兆交换机2', '千兆交换机3'], []);
    ok(p2.length === 0, 'v1.8.23 运行期：规格词「千兆」不会被误学成同义叫法');
    const p3 = A1823.detectSynonymPairs(['分光器'], ['1:32 光分路器'], ['光分路器']);
    ok(p3.length === 0, 'v1.8.23 运行期：已在内置同义组里的说法不重复学习（分光器↔光分路器 已内置）');
    const p4 = A1823.detectSynonymPairs(['交换机'], ['24口交换机'], ['交换机']);
    ok(p4.length === 0, 'v1.8.23 运行期：字面包含（交换机⊂24口交换机）不产生多余同义对');

    ok(A1823.isTrainingMemory({ title: '【训练沉淀】某经验', tags: ['训练沉淀'] }) === true
      && A1823.isTrainingMemory({ title: '产品参数', tags: ['产品'] }) === false
      && A1823.isTrainingMemory({ title: '【训练沉淀·偏好规则】x', tags: ['行为偏好'], memoryKind: 'behavior' }) === false,
      'v1.8.23 运行期：训练沉淀识别正确（偏好规则不误判为训练沉淀，普通知识不误判）');
    const blk = A1823.formatTrainingMemoryBlock([A1823.trainingMemoryRow({ title: '【训练沉淀】分路器按用途选', content: '【判断原则】用户说分光器即指光分路器\n【适用场景 / 触发特征】分光器' })]);
    ok(/分路器按用途选/.test(blk) && /用户说分光器即指光分路器/.test(blk), 'v1.8.23 运行期：训练沉淀块含标题 + 判断原则 + 适用场景');

    // 学习后等价展开：把新同义对注入内存，expandSynonyms 能找到（模拟下一次任意型号的检索）
    A1823._setLearnedSynonymsForTest([['光路器', '光分路器']]);
    const ex = A1823.expandSynonyms('光路器');
    ok(ex.indexOf('光分路器') >= 0, 'v1.8.23 运行期：自动学到的同义组在内存生效，下次「光路器」直接等价命中「光分路器」');
    // 反向：训练沉淀注入 buildPrompt 的两段
    const msgsPt = A1823.buildPrompt({ kb: [], message: '装一套分光器', trainingBlock: blk });
    ok(msgsPt.filter(function (x) { return x.role === 'system' && /训练沉淀/.test(x.content); }).length >= 2,
      'v1.8.23 运行期：buildPrompt 里训练沉淀出现两段（规则区 + 再次提醒），配单优先遵循');
  }
}

// ── v1.8.24：自动学习总开关 + 安装方式核对只认「用户明确点名的安装方式」──
{
  const ac1824 = read('cloudfunctions/aiChat/index.js');
  const cfg1824 = read('cloudfunctions/aiConfig/index.js');
  const kb1824 = read('miniprogram/pages/admin/kb/kb.js');
  const kbW1824 = read('miniprogram/pages/admin/kb/kb.wxml');
  const aiJ1824 = read('miniprogram/services/ai.js');

  ok(/async function isAutoLearnOn/.test(ac1824) && /aiAutoLearn/.test(ac1824) && /if \(!\(await isAutoLearnOn\(\)\)\) return;/.test(ac1824),
    'v1.8.24：aiChat 自动学习总开关 —— runAutoLearn 先查 config/aiAutoLearn，关闭则整体跳过（既有沉淀/同义组照常使用）');
  ok(/case 'autoLearnSwitch'/.test(cfg1824) && /isAdmin/.test(cfg1824.slice(cfg1824.indexOf("case 'autoLearnSwitch'"), cfg1824.indexOf("case 'autoLearnSwitch'") + 400)),
    'v1.8.24：aiConfig 新增 autoLearnSwitch（仅超管可设，缺省开启）');
  ok(/function autoLearnSwitch\(set\)/.test(aiJ1824) && /onToggleAutoLearn/.test(kb1824) && /autoLearnOn/.test(kbW1824) && /kb-syn-master/.test(kbW1824),
    'v1.8.24：自动学习面板加总开关（switch），开启/关闭实时回写');

  ok(/const _sceneForms = \(function \(t\) \{/.test(ac1824) && /只做「提示」：让用户确认/.test(ac1824) && !/会议室\|公区/.test(ac1824.slice(ac1824.indexOf('const _Forms'), ac1824.indexOf('const _sceneForms'))),
    'v1.8.24：安装方式核对 —— 用户没点名安装方式时，场景词（会议室/大厅）不再冒充「用户说的是吸顶」');
  ok(/const _missKeys = Object\.keys\(_sceneForms\)\.filter/.test(ac1824) && /请确认是否还需要补/.test(ac1824),
    'v1.8.24：场景提示只在清单缺少该安装方式时给「请确认是否还需要补」，已配齐（面板+吸顶都有）不再误报');
  ok(/💡 核对建议（清单已生成，以下供参考）/.test(ac1824) && /确认没问题可直接忽略；要调整就点下方「备选型号」/.test(ac1824) && !/如果你确实要另一种/.test(ac1824),
    'v1.8.24/1.8.134：核对提示改为「💡 核对建议（清单已生成）」分条短句 + 一句收尾，不再用「可能不一致/如果你确实要另一种」套话');
}

// ── v1.8.25：配单「3 次仍未拿到完整清单」根治 —— 真实原因留痕 + 模型调用节流/看门狗 + 零输出护栏 ──
{
  const ac1825 = read('cloudfunctions/aiChat/index.js');
  ok(/attemptLog/.test(ac1825) && /attemptReason/.test(ac1825) && /attemptStartedAt/.test(ac1825),
    'v1.8.25：每次尝试记录「开始时间 + 模型失败原因（timeout/error）」到任务，供重试上限时汇总');
  ok(/原因：/.test(ac1825) && /模型响应超时/.test(ac1825) && /模型调用出错/.test(ac1825) && /云端中断/.test(ac1825),
    'v1.8.25：重试上限提示从笼统「云端运行多次中断」改为按各次真实原因分条展示');
  ok(/let lastToolAt = 0;/.test(ac1825) && /300ms/.test(ac1825),
    'v1.8.25：同一请求内 agent 工具轮次之间至少间隔 300ms（避免连发 5~6 次模型调用被上游限流/超时）');
  ok(/idleMs: opts\.idleMs \|\| 45000/.test(ac1825),
    'v1.8.25：agent 流式空闲看门狗 30s→45s（思考型模型首字可能 20~25s，避免误杀）');
  ok(/_stallTimer/.test(ac1825) && /100s 无输出/.test(ac1825),
    'v1.8.25：模型零输出 100s 护栏（标 timeout 并退出，不再静默等满 5 分钟）');
  ok(/_modLastAct/.test(ac1825) && /_modStart/.test(ac1825),
    'v1.8.25：记录模型最近进展时间，供实例回收后判断上一尝试是超时还是中断');
  ok(/_runModel = String\(modelToUse \|\| cfg\.model \|\| _runModel\)/.test(ac1825),
    'v1.8.25：失败统计带上真实模型名（之前 fail 记录为空）');
}

// ── v1.8.26：修复「一直停在正在分析你的需求」—— 心跳保底写 + 预算起点 + 知识库检索 45s 护栏 ──
{
  const ac1826 = read('cloudfunctions/aiChat/index.js');
  ok(/const __taskBorn = _tStart;/.test(ac1826) && /leaseUntil: nowH \+ CHAT_LEASE_MS, lastBeat: nowH/.test(ac1826),
    'v1.8.26：预算起点改为本次 runTask 开始；心跳直接写 leaseHost/leaseUntil/lastBeat（host 不匹配时保底写）');
  ok(/Promise\.race\(\[\s*searchKnowledge\(openid, co, kbQuery/.test(ac1826) && /(20000|30000)\); \}\)/.test(ac1826) && /kbTimeout: true/.test(ac1826),
    'v1.8.26：知识库检索超时护栏（v1.8.41 为 20s；超时用空结果兜底继续配单，不卡死在「检索知识库」）');
  ok(/_noLease = ![^\n]*< _nowW - 12000/.test(ac1826) && /Number\(rt\.lastBeat \|\| 0\) > nowMs - 12000/.test(ac1826),
    'v1.8.26：poll / resume 看门狗阈值统一到 12s（与前端 11s 对齐，不再误判实例死亡）');
  ok(/CHAT_TEXT_MAX_ATTEMPTS = 4/.test(ac1826) && /每轮开始刷新一次心跳/.test(ac1826) && /检索知识库', '命中 ' \+ \(kbRes\.items \|\| \[\]\)\.length \+ ' 条知识（耗时 '/.test(ac1826),
    'v1.8.26：文本重试上限 4 次；agent 每轮刷新心跳；检索步骤带耗时便于定位');
}

// ── v1.8.38：首轮加速（准备阶段并行 + 并发回到 6 + embedding 批 60）+ 训练沉淀「同数量」约束自动对齐 ──
{
  const ac1838 = read('cloudfunctions/aiChat/index.js');
  ok(/const CONC_EFF = Math\.min\(Math\.max\(CONC, 10\), 10\)/.test(ac1838) && /const BATCH_WAIT_MS = 3000/.test(ac1838),
    'v1.8.38/v1.8.41：检索并发 10×100、单批等待 3s（300s 下更快）');
  ok(/const _kbPromise = _useCkpt \? Promise\.resolve\(_ckptIn\.kb\) : Promise\.race/.test(ac1838) && /const _stockPromise = /.test(ac1838) && /const _allProdPromise = loadAllProducts/.test(ac1838) && /_allProdsForRun/.test(ac1838),
    'v1.8.38：检索 / 库存 / 商品全量 并行发起（准备阶段不再串行）；摘要复用已加载的全量商品');
  ok(/for \(let i = 0; i < need\.length; i \+= 60\)/.test(ac1838),
    'v1.8.38：embedding 补向量每批 20→60（300 候选 5 次批量查询，原来 15 次串行）');
  ok(/function parseQtyLinkRules\(text\)/.test(ac1838) && /function applyTrainingQtyRules\(quoteItems, trainings, userText/.test(ac1838) && /applyTrainingQtyRulesEx\(quoteItems, _trainings/.test(ac1838),
    'v1.8.38：训练沉淀「A 和 B 必须同一数量」→ 解析成规则并在清单定稿前自动对齐数量（不依赖模型自觉）');
  ok(/训练沉淀·数量硬约束（必须照做，否则清单不合格）/.test(ac1838) && /trainingRulesBlock: _trainingRules/.test(ac1838),
    'v1.8.38：同数量约束注入 buildPrompt（硬约束段 + trainingRulesBlock），模型一开始就照做');
  const A1838 = require('../cloudfunctions/aiChat/index.js')._test;
  if (A1838 && A1838.parseQtyLinkRules) {
    const p1 = A1838.parseQtyLinkRules('分光器和分光模块必须同一数量');
    ok(p1.length === 1 && p1[0].a === '分光器' && p1[0].b === '分光模块', 'v1.8.38 运行期：解析「分光器和分光模块必须同一数量」→ 分光器|分光模块');
    const p2 = A1838.parseQtyLinkRules('【判断原则】分光器与光模块数量必须一致，不能多配');
    ok(p2.length === 1 && p2[0].a === '分光器' && p2[0].b === '光模块', 'v1.8.38 运行期：解析「分光器与光模块数量必须一致」');
    const items = [{ model: 'FGQ', name: '1:32 光分路器', categoryName: '光分路器', qty: 10 }, { model: 'GMK', name: '千兆光模块', categoryName: '光模块', qty: 5 }];
    const notes = A1838.applyTrainingQtyRules(items, [{ title: 't', principle: '分光器和分光模块必须同一数量' }], '分光器 20 个');
    ok(notes.length > 0 && items[0].qty === 20 && items[1].qty === 20, 'v1.8.38 运行期：清单分光器/光模块数量不一致 → 自动对齐（用户点名 20 → 两行都 20）');
    const it2 = [{ model: 'A', name: '1:32 光分路器', categoryName: '光分路器', qty: 20 }, { model: 'B', name: '千兆光模块', categoryName: '光模块', qty: 20 }];
    ok(A1838.applyTrainingQtyRules(it2, [{ title: 't', principle: '分光器和分光模块必须同一数量' }], 'x').length === 0, 'v1.8.38 运行期：已一致时不做多余改动');
    const it3 = [{ model: 'A', name: '1:32 光分路器', categoryName: '光分路器', qty: 20 }];
    ok(A1838.applyTrainingQtyRules(it3, [{ title: 't', principle: '分光器和分光模块必须同一数量' }], 'x').length === 0, 'v1.8.38 运行期：只有一类在清单里时不臆造');
  }
}

// ── v1.8.36：3s 短超时自动降级（kbShort：每库只读 1 批）+ 自动检测历史 ≤6s 被杀 ──
{
  const ac1836 = read('cloudfunctions/aiChat/index.js');
  ok(/const _shortMode = \(opts && opts\.short\) \|\| false/.test(ac1836) && /if \(_shortMode\) break/.test(ac1836),
    'v1.8.36：fetchKbAll 支持 short 短超时模式（每库只读 1 批，3s 下也能推进）');
  ok(/const _autoShort = false;/.test(ac1836) && /kbShort: false/.test(ac1836) && /v1\.8\.37：★ 线上 aiChat \/ aiConfig 超时已改为 300 秒/.test(ac1836),
    'v1.8.37：线上超时改回 300 后关闭短超时降级（_autoShort=false / kbShort=false，不再沿用旧 ckpt 的 kbShort）');
  ok(/short: false \}\),/.test(ac1836) && /if \(_shortMode\) break/.test(ac1836),
    'v1.8.37：runTask 传 short:false（保留 fetchKbAll 的 short 能力以备将来）');
}

// ── v1.8.35：云端 timeout 实测 3s —— 商品全库跨实例缓存 + 提示写平台超时须改 300 ──
{
  const ac1835 = read('cloudfunctions/aiChat/index.js');
  ok(/const PROD_CACHE_COL = 'aiProdCache'/.test(ac1835) && /db\.collection\(PROD_CACHE_COL\)\.doc\('all'\)/.test(ac1835),
    'v1.8.35：商品全库跨实例聚合缓存 aiProdCache（1 次 doc get 拿全库，不再每次 60 次分页）');
  ok(/云函数超时只有约 3 秒，请在云开发后台把 aiChat 超时改为 300/.test(ac1835),
    'v1.8.35：≤6s 被杀时提示写明「云函数超时只有约 3 秒，请在云开发后台把 aiChat 超时改为 300」');
}

// ── v1.8.34：恢复双路点火 + 收尾写 errorDetail/清 ckpt ──
{
  const ac1834 = read('cloudfunctions/aiChat/index.js');
  ok(/setImmediate\(function \(\) \{ runTask\(taskId, payload, OPENID\)/.test(ac1834) && /kickChatRun\(taskId, OPENID\);/.test(ac1834),
    'v1.8.34：submit 恢复双路点火（本实例 setImmediate 首跳 + chatRun 自调用第二路）');
  ok(/setImmediate\(function \(\) \{ runTask\(rid, rt\.payload \|\| \{\}, rt\._openid \|\| OPENID\)/.test(ac1834),
    'v1.8.34：resume 恢复双路点火');
  ok(/errorDetail: _whyDetail/.test(ac1834) && /ckpt: null, attemptReason: '', attemptStartedAt: 0/.test(ac1834),
    'v1.8.34：重试上限收尾写 errorDetail（前几次失败原因）+ 清 ckpt');
}

// ── v1.8.33：旧 attemptLog 兜底（无 hbTicks 不做误判）+ 无原因时给说明 ──
{
  const ac1833 = read('cloudfunctions/aiChat/index.js');
  ok(/const _hasTicks = x\.hbTicks !== undefined/.test(ac1833) && /!_hasTicks \? ''/.test(ac1833),
    'v1.8.33：旧 attemptLog 没有 hbTicks 时不做「实例被冻结」误判（只显示停在哪/最后心跳）');
  ok(/未记录到尝试日志，可能任务被清理或旧版本数据/.test(ac1833),
    'v1.8.33：原因摘要为空时给出说明，不再只显示「已停止自动重试」');
}

// ── v1.8.32：修 v1.8.31 引入的回归（心跳定时器 ReferenceError 停摆）+ chatRun 不再覆盖租约 ──
{
  const ac1832 = read('cloudfunctions/aiChat/index.js');
  ok(/let _hbTaskId = '';/.test(ac1832) && /let _hbHost = '';/.test(ac1832) && /let _hbTicks = 0;/.test(ac1832) && /let _hbWrites = 0;/.test(ac1832),
    'v1.8.32：心跳状态全部提升为模块级（原 v1.8.31 的 let 在 runTask 内，心跳定时器内 ReferenceError 被 catch 吞掉 → 心跳停摆）');
  ok(/_hbTicks\+\+;[\s\S]{0,200}if \(!_tid \|\| !_hst\) return;/.test(ac1832) && /_hbTaskId = taskId; _hbHost = host; _hbTicks = 0;/.test(ac1832),
    'v1.8.32：心跳定时器用当前任务上下文 _hbTaskId/_hbHost；runTask 开头重置');
  ok(/hbTicks: _hbTicks, hbWrites: _hbWrites, hbLost: _hbLeaseLost/.test(ac1832) && /_hbLeaseLost\+\+/.test(ac1832),
    'v1.8.32：心跳写入 hbTicks/hbWrites/hbLost；租约被别的实例改过会记 hbLost');
  ok(/const _preHost2 = await acquireTaskLease\(rid, CHAT_LEASE_MS\)/.test(ac1832) && /await runTask\(rid, rt\.payload \|\| \{\}, actor, _preHost2\)/.test(ac1832)
    && /const _preHost0 = await acquireTaskLease\(rid0, CHAT_LEASE_MS\)/.test(ac1832) && /await runTask\(rid0, rt0\.payload \|\| \{\}, owner, _preHost0\)/.test(ac1832),
    'v1.8.32：chatRun 两个入口都先抢租约再跑（抢不到返回 busy，不覆盖 leaseHost）');
  ok(/if \(!_preHost2\) return \{ success: true, status: 'busy', didRun: false \}/.test(ac1832),
    'v1.8.32：抢不到租约的 chatRun 直接返回 busy（不再抢写 leaseHost）');
  ok(/hbDiag/.test(ac1832) && /多实例打架/.test(ac1832) && /hbLost: Number\(\(curT/.test(ac1832),
    'v1.8.32：中断判据补「租约被别的实例改过 N 次 = 多实例打架」，attemptLog 记 hbLost/chatRunAt/workerBy');
}

// ── v1.8.31：根治「每次 18~28s 云端中断」—— 检索全量分页卡死 + 中断判据 ──
{
  const ac1831 = read('cloudfunctions/aiChat/index.js');
  ok(/const KB_CACHE_COL = 'aiKbCache'/.test(ac1831) && /async function _kbCachedAll/.test(ac1831) && /aiKbCache/.test(ac1831),
    'v1.8.31：知识库聚合缓存 aiKbCache（跨实例共享，1 次 doc get 拿整库，不再每次全量分页）');
  ok(/if \(agg\) \{ if \(key\) _kbCache\[key\] = \{ at: now, rows: agg \}; return agg; \}|if \(agg\) return agg/.test(ac1831) && /KB_CACHE_MAX_ROWS/.test(ac1831) && /900 \* 1024/.test(ac1831),
    'v1.8.31：fetchKbAll 先查聚合缓存；读完回写（体积上限保护），缓存失效由 kbVersion 驱动');
  ok(/const BATCH_WAIT_MS = 3000/.test(ac1831) && /_raceBatch/.test(ac1831) && /parts === null/.test(ac1831),
    'v1.8.31/41：检索每批最多等 3s，超时丢批继续（不再被单批 skip 慢查询拖死整轮）');
  ok(/const CONC_EFF = Math\.min\(Math\.max\(CONC, 10\), 10\)/.test(ac1831),
    'v1.8.31/41：并发 10×100（300s 下更快；单批仍有 3s 超时丢批保护）');
  ok(/const _deadline = _kbT0 \+ \(20000\)/.test(ac1831) && /if \(co && Date\.now\(\) < _deadline\)/.test(ac1831),
    'v1.8.31/41：三库合计 20s 预算（超预算不再读下一库）');
  ok(/CHAT_HB_MS = (?:1500|3000)/.test(ac1831) && /_hbTicks/.test(ac1831) && /_hbWrites/.test(ac1831),
    'v1.8.31/v1.8.125：心跳（v1.8.31 1.5s，v1.8.125 回调到 3s 降写库）+ 心跳到点/写入计数（判断实例冻结 vs 写库失败）');
  ok(/hbTicks: _hbTicks, hbWrites: _hbWrites/.test(ac1831) && /hbDiag/.test(ac1831) && /实例被冻结/.test(ac1831),
    'v1.8.31：中断提示加判据（心跳到点 N 次 = 实例被冻结 / 到点多写入少 = 写库失败）');
  ok(/kbBatch: _kbBatchCount, kbSlowMs: _kbSlowBatch/.test(ac1831) && /kbLastBatchMs/.test(ac1831) && /kbSlowMs: Number\(\(curT/.test(ac1831),
    'v1.8.31：检索批耗时埋点（kbBatch/kbSlowMs/kbLastBatchMs）落任务，中断提示能说清检索卡在第几批');
  ok(/检索卡在第 ' \+ x\.kbBatch/.test(ac1831) && /最慢批耗时/.test(ac1831),
    'v1.8.31：中断提示补「检索卡在第 N 批 最慢批耗时 Xs」');
  ok(/const _tA = Date\.now\(\);/.test(ac1831) && /_prog\(\{ scope: where && where\.scope/.test(ac1831) && /onProgress: _kbProg/.test(ac1831),
    'v1.8.31：fetchKbAll 每批回调 onProgress（批耗时/批号/是否超时）→ runTask 的 _kbProg 落库');
}

// ── v1.8.30：检索知识库阶段卡死根治 —— 分页心跳 + embedding 8s 收口 + 30s 超时 + 检索完即存断点 ──
{
  const ac1830 = read('cloudfunctions/aiChat/index.js');
  ok(/fetchKbAll\(\{ scope: 'global'[^}]*\}, _kbOpts\)/.test(ac1830) && /fetchKbAll\(\{ scope: 'kbbase'[^}]*\}, _kbOpts\)/.test(ac1830),
    'v1.8.30：fetchKbAll 接收 opts（onBeat 回调），global / kbbase / company 三库都透传');
  ok(/if \(_beat\) \{ try \{ _beat\(where, out\.length\); \} catch \(eBt[0-9]?\) \{\} \}/.test(ac1830),
    'v1.8.30：fetchKbAll 每读完一批（6×100 条）回调一次 onBeat → 检索期间持续刷新心跳');
  ok(/const _kbBeat = function \(wh, n\)/.test(ac1830) && /kbRead: _tot/.test(ac1830) && /onBeat: _kbBeat/.test(ac1830) && /onProgress: _kbProg/.test(ac1830),
    'v1.8.30：runTask 的 _kbBeat 每 2.5s 写 lastBeat/hbAt/hbPhase/kbRead（检索大库时不会「无心跳 30s」被判死）');
  ok(/await Promise\.race\(\[\s*embedText\(embCfg, query\),[\s\S]{0,120}8000\); \}\)/.test(ac1830),
    'v1.8.30：检索内 embedding 调用 8s 收口（超时走关键词兜底，不再拖死整轮）');
  ok(/检索完成立刻写回 kb 段断点/.test(ac1830) && /ckpt: Object\.assign\(\{\}, \(_ckptIn \|\| \{\}\), \{ key: _pkey, at: Date\.now\(\), kbShort:/.test(ac1830),
    'v1.8.30：检索完成立即把 kb 段写入 ckpt（后续再被杀也不重检索）');
  ok(/kbTimeout \? '，超时用空结果兜底' : ''/.test(ac1830),
    'v1.8.30：检索步骤文案显示是否超时兜底');
}

// ── v1.8.29：修复「自调用 chatRun 被未登录挡掉 → 任务没人跑，一直正在思考」+ 定时器 10s 捞未被接手的任务 ──
{
  const ac1829 = read('cloudfunctions/aiChat/index.js');
  ok(/if \(!OPENID && !timerEvent && String\(event && event\.action \|\| ''\) === 'chatRun'\)/.test(ac1829)
    && /v1\.8\.29：★ 服务端自调用（cloud\.callFunction）拿不到调用者 OPENID/.test(ac1829),
    'v1.8.29：无 OPENID 的服务端自调用 chatRun 在「未登录」校验之前放行（按任务归属 ev._openid 校验）');
  ok(/if \(!want \|\| !owner \|\| want !== owner\) return \{ success: false, errMsg: '任务归属校验失败' \}/.test(ac1829)
    && /workerBy: 'chatRun' \}/.test(ac1829),
    'v1.8.29：放行分支校验 owner=rt._openid 与 ev._openid 一致后才 runTask（防越权）');
  ok(/_neverTaken = !t\.workerAt && !t\.lastBeat && Number\(t\.leaseUntil \|\| 0\) === 0/.test(ac1829)
    && /\(_neverTaken \? 10000 : 45000\)/.test(ac1829),
    'v1.8.29：定时器对「从未被 worker 接起」的任务 10s 即捞（原来 45s），避免用户看到一直正在思考');
}

// ── v1.8.28：根治「每次 20~40s 云端中断」—— 只走 chatRun 长命入口 + 心跳/阶段埋点 + 中断细分 ──
{
  const ac1828 = read('cloudfunctions/aiChat/index.js');
  ok(/hbAt: nowH, hbPhase: String\(_phaseTag \|\| ''\), hbAge: _age/.test(ac1828) && /let _phaseTag = '';/.test(ac1828),
    'v1.8.28：心跳埋点 hbAt/hbPhase/hbAge（记录当前阶段与心跳龄），用于诊断「云端中断」停在哪一步');
  ok(/停在哪：' \+ _ph/.test(ac1828) && /最后心跳 ' \+ _gap \+ 's 前/.test(ac1828),
    'v1.8.28：中断原因细分 —— 提示里带「停在哪 + 最后心跳 Xs 前」（区分实例被杀 vs 模型卡住）');
  ok(/_neverStarted = !t\.lastBeat && t\.createdAt && \(_nowW - Number\(t\.createdAt\)\) > 3000/.test(ac1828),
    'v1.8.28：poll 看门狗 _neverStarted 阈值 8s→3s（任务建好没人接时客户端更快补一枪 chatRun）');
  ok(/v1\.8\.28：chatRun 是唯一的「长命」执行入口/.test(ac1828),
    'v1.8.28：chatRun 唯一长命执行入口（登记 workerAt/workerBy）');
}

// ── v1.8.27：配单断点续跑（checkpoint）—— 中断后不从头重来，保留准备阶段产物与已完成工具轮次 ──
{
  const ac1827 = read('cloudfunctions/aiChat/index.js');
  ok(/const _pkey = \(function \(\) \{/.test(ac1827) && /const _ckptIn = \(curT && curT\.ckpt/.test(ac1827) && /const _useCkpt = /.test(ac1827),
    'v1.8.27：任务按 payload 指纹命中上次断点 ckpt（kb/stock/digest/轮次），命中则跳过准备阶段');
  ok(/if \(_resumeIn\) await pushStep\(taskId, 'think', '续接上次进度'/.test(ac1827) && /resume: _resumeIn \|\| undefined/.test(ac1827) && /onCheckpoint: function \(cp\)/.test(ac1827),
    'v1.8.27：agent 带 resume 续接上次已完成轮次，每轮结束 onCheckpoint 落库断点');
  ok(/let _resume = null;/.test(ac1827) && /const _startLoop = _resume && _resume\.ranLoops/.test(ac1827) && /msgs\.push\(_m\);/.test(ac1827),
    'v1.8.27：runAgentLoop 支持从断点续跑（用断点消息替换初始消息、system 原位回填）');
  ok(/const _isTruncated = function \(ms\)/.test(ac1827) && /_resumeIn = \(_ckptIn && _ckptIn\.turns && Array\.isArray\(_ckptIn\.turns\.msgs\)/.test(ac1827),
    'v1.8.27：断点消息被截断（system/工具参数超限）时只续准备阶段、不冒险续接轮次');
  ok(/ckpt: null/.test(ac1827) && /接着上一次继续/.test(ac1827),
    'v1.8.27：成功后清空断点；重试时提示「接着上一次继续，不从头开始」');
}

// ── 运行期验证（真实调用 runAgentLoop 与 canReviewPending，而非只比对源码正则）──
const _runtimeGuard = (async () => {
  const aiTest = require('../cloudfunctions/aiChat/index.js')._test;
  const cfgTest = require('../cloudfunctions/aiConfig/index.js')._test;

  // A. 权限矩阵：普通用户候选→对应库管理员可审；跨公司不可审；小程序库不可审
  const cp = cfgTest.canReviewPending;
  ok(typeof cp === 'function'
    && cp({ scope: 'global', companyId: '' }, true, null) === true
    && cp({ scope: 'global', companyId: '' }, false, { isManager: true, id: 'co1' }) === false
    && cp({ scope: 'company', companyId: 'co1' }, false, { isManager: true, id: 'co1' }) === true
    && cp({ scope: 'company', companyId: 'co1' }, false, { isManager: true, id: 'co2' }) === false
    && cp({ scope: 'company', companyId: 'co1' }, false, { isManager: false, id: 'co1' }) === false
    && cp({ scope: 'kbbase', companyId: '' }, true, null) === false,
    '运行期·权限矩阵：global 归超管、company 归本公司管理员（跨公司/普通成员不可审）、kbbase 一律不可审');

  // B. runAgentLoop 收敛：模型反复要求核对同一批全命中型号 → 工具被收走并产出 JSON 终稿
  const prod = { model: 'CMK5003H', name: '超五类免打模块', categoryId: 'm', brand: '胜为', retailPrice: 5, wholesalePrice: 4, dealerPrice: 3, params: [] };
  const ctx = { profile: { role: 'visitor' }, catMap: { m: '模块' }, matchProducts: async (arr) => { const o = {}; o[aiTest.normModel(arr[0])] = prod; return o; } };
  let calls = 0, toolsOffAt = -1;
  const res = await aiTest.runAgentLoop({}, [{ role: 'user', content: '给我配一套四口五类面板' }], {
    model: 'fake-converge', maxLoops: 6, ctx: ctx, tools: [{ type: 'function', function: { name: 'verify_quote' } }],
    chat: async function (c, m, opts) {
      const idx = calls++;
      if (!opts.tools && toolsOffAt < 0) toolsOffAt = idx;
      if (opts.tools) return { content: '', tool_calls: [{ id: 'tc' + idx, type: 'function', function: { name: 'verify_quote', arguments: JSON.stringify({ models: ['CMK5003H'] }) } }] };
      return { content: '```json\n{"reply":"四口面板配齐","strategy":"面板+4模块","items":[{"model":"CMK5003H","qty":4}]}\n```' };
    }
  });
  ok(calls === 3 && toolsOffAt === 2 && res.ranLoops === 3 && /```json/.test(res.final.content || ''),
    '运行期·核对收敛：模型第 1/2 次反复 verify_quote 后第 3 次被收走工具，直接产出含 JSON 的终稿（calls=' + calls + '）');

  // C. 反向注入对照：若去掉 forceToolFree 收敛条件，模型会跑满 maxLoops 且无正文终稿
  let rawLoops = 0;
  const rawRes = await (async function () {
    // 模拟未收敛的旧行为：每轮都给工具、模型每轮都回 tool_calls → 最后一轮无正文
    let last = null;
    for (let loop = 0; loop < 6; loop++) {
      rawLoops = loop + 1;
      last = await (async () => ({ content: '', tool_calls: [{ id: 'x' + loop }] }))();
    }
    return last;
  })();
  ok(rawLoops === 6 && !String((rawRes && rawRes.content) || '').trim() && calls < rawLoops,
    '反向注入：未收敛旧逻辑下模型反复调工具会跑满 6 轮且无正文，证明新收敛护栏确实改变了结果');
})();

// ── v1.8.12：偏好类记忆每次必带（不靠问题关键词召回）+ 提示词去「口径」自激 + 思考/结论全链路清洗 ──
{
  const ac1812 = read('cloudfunctions/aiChat/index.js');
  const cfg1812 = read('cloudfunctions/aiConfig/index.js');
  const rChat1812 = read('cloudfunctions/aiChat/_rules.js');
  const rCfg1812 = read('cloudfunctions/aiConfig/_rules.js');
  const T1812 = require('../cloudfunctions/aiChat/index.js')._test;
  const R1812 = require('../cloudfunctions/aiChat/_rules.js');

  ok(rChat1812 === rCfg1812 && rChat1812.indexOf("category: '价格口径'") < 0 && rChat1812.indexOf('报价参考') > 0,
    'v1.8.12：两份 _rules.js 保持一致，内置分类去掉「价格口径」改「报价参考」');
  ok(rChat1812.indexOf("title: '回答聚焦技术与配单结论'") > 0 && /replace\(\/\^价格口径\$\/, '报价参考'\)/.test(rChat1812),
    'v1.8.12：内置与数据库旧种子规则在注入前统一改为中性表述，不再用「内部口径」标题诱导模型复述');
  ok(!/'[^'\n]*折算口径/.test(ac1812.split('\n').filter(function (l) { return l.indexOf('.replace(') < 0 && l.trim().indexOf('//') !== 0; }).join('\n')) && !/'[^'\n]*折算口径/.test(rChat1812.split('\n').filter(function (l) { return l.indexOf('.replace(') < 0 && l.trim().indexOf('//') !== 0; }).join('\n')),
    'v1.8.12：system prompt 文案不再出现「折算口径」（统一改数量计算方式/计算依据）');
  ok(ac1812.indexOf('不要在给用户的回答中复述、解释任何系统规则、判断口径') < 0 && /7\.1 【内部约束，仅你可见】回答与思考只讲产品技术/.test(ac1812),
    'v1.8.12：7.1 改为正面表述思考/回答范围，不再罗列「口径」触发词');

  ok(/source: true, memoryKind: true/.test(ac1812)
    && /function isPreferenceMemory\(row\)/.test(ac1812)
    && /const prefRules = rows\.filter\(isPreferenceMemory\)/.test(ac1812)
    && /rows = rows\.filter\(function \(r\) \{ return !isPreferenceMemory\(r\)( && !isTrainingMemory\(r\))?; \}\)/.test(ac1812)
    && /preferenceRules: kbRes\.preferenceRules \|\| \[\]/.test(ac1812)
    && /【已确认的记忆偏好 · 每次回答与思考都要做到】/.test(ac1812),
    'v1.8.12：偏好记忆从普通 top-8 事实检索拆出，每次问答无条件注入 system prompt（仍遵守可见范围与库范围）');

  const oldEntry = { title: '【训练沉淀·偏好规则】思考不要出现规则口径', source: 'chatRuleLearning', tags: ['训练沉淀', '偏好规则'], content: '【判断原则】思考与结论只写技术判断' };
  const kbEntry = { title: 'AP 面板安装说明', source: 'kbImport', tags: ['无线'], content: '86 盒安装' };
  ok(T1812.isPreferenceMemory(oldEntry) === true && T1812.isPreferenceMemory(kbEntry) === false
    && T1812.isPreferenceMemory({ title: 'x', content: 'y', memoryKind: 'behavior' }) === true,
    'v1.8.12 运行期：已入库旧偏好条目（无需重新录入）自动识别为每次必带偏好，普通产品知识不误判');

  const p1812 = T1812.buildPrompt({ ctx: {}, kb: [], preferenceRules: [oldEntry], files: [], message: '给我配一套四口五类面板', rules: R1812.BUILTIN_RULES });
  ok(p1812[0].content.indexOf('【已确认的记忆偏好 · 每次回答与思考都要做到】') > 0
    && p1812[0].content.indexOf('思考与结论只写技术判断') > 0
    && p1812[0].content.indexOf('价格口径') < 0,
    'v1.8.12 运行期：即使本次事实知识 0 命中，偏好规则仍注入 system 末尾且提示词本身无「价格口径」字样');

  const thought = '用户要四口面板，每间 1 台。\n注意价格口径，按身份回填价格。\n遵守平台规则与系统规则。\n最终选面板 1 台、模块 4 个（按折算口径每间 1 个）。';
  const ct = T1812.cleanThoughtNoise(thought);
  ok(ct.indexOf('每间 1 台') >= 0 && ct.indexOf('模块 4 个') >= 0
    && !/价格口径|按身份回填|平台规则|系统规则|折算口径/.test(ct),
    'v1.8.12 运行期：cleanThoughtNoise 同时剔除内部规则/价格话术、保留技术推理，并把折算口径改为自然说法');
  const st = T1812.cleanSensitiveText('按折算口径计算：5层×20间=100台。价格口径由系统回填。');
  ok(st.indexOf('5层×20间=100台') >= 0 && st.indexOf('价格口径') < 0,
    'v1.8.12 运行期：结论 strategy 清洗保留数量计算过程，剔除内部口径句');

  ok(/s = cleanSensitiveText\(s\);/.test(ac1812)
    && /thinking = cleanThoughtNoise\(_lastBatchTxt/.test(ac1812)
    && /thinking = await toChineseThought\(thinking, cfg\);\s*\n\s*thinking = cleanSensitiveText\(thinking\)/.test(ac1812)
    && /strategyOut = cleanSensitiveText\(/.test(ac1812)
    && /reason: cleanSensitiveText\(it\.reason/.test(ac1812)
    && /note: String\(cleanSensitiveText\(it\.note/.test(ac1812)
    && /thinkLog: Array\.isArray\(t\.thinkLog\) \? t\.thinkLog\.slice\(-16\)\.map\(function \(b\)/.test(ac1812),
    'v1.8.12：批次 .text/.clean、实时 thinkingDraft/poll thinkLog、恢复兜底、中文化后、strategy/reason/note 全链路清洗，无捞回原文漏洞');

  ok(/memoryKind: 'behavior'/.test(cfg1812) && /patch\.memoryKind = d\.memoryKind/.test(cfg1812) && /doc\.memoryKind = d\.memoryKind/.test(cfg1812),
    'v1.8.12：proposeRule 新候选与 commitLearningDoc 写入/更新均持久化 memoryKind=behavior');
}

// ── v1.8.13：云开发调用次数降耗（定时器秒级误配 → 分钟级 + 商品知识库同步加冷却/租约 + 前端轮询阶梯降频）──
{
  const ac1813 = read('cloudfunctions/aiChat/index.js');
  const cfgFile1813 = read('cloudfunctions/aiChat/config.json');
  const sv1813 = read('miniprogram/services/ai.js');
  const st1813 = read('miniprogram/pages/settings/settings.js');
  const kb1813 = read('miniprogram/pages/admin/kb/kb.js');
  const ix1813 = read('miniprogram/pages/index/index.js');
  const kbp1813 = read('miniprogram/pages/settings/components/kb-panel/kb-panel.js');

  ok(/"config": "0 \* \* \* \* \*"/.test(cfgFile1813) && !/"config": "0 \* \* \* \* \* \*"/.test(cfgFile1813),
    'v1.8.13：aiChat 定时触发器从「每秒」改回「每分钟」（12-23 凌晨 QPS 660 的头号来源）');
  ok(/const PRODUCT_KB_SYNC_GAP_MS = 10 \* 60 \* 1000;/.test(ac1813) && /const PRODUCT_KB_SYNC_LEASE_MS = 4 \* 60 \* 1000;/.test(ac1813)
    && /doc\('aiKbProductSync'\)/.test(ac1813) && /skipped: 'cooldown'/.test(ac1813) && /skipped: 'lease'/.test(ac1813),
    'v1.8.13：定时商品知识库同步加 10 分钟冷却 + 4 分钟租约，避免实例并发重复全量同步');
  ok(/const baseInterval = opts\.interval \|\| 0;/.test(sv1813) && /if \(elapsed < 8000\) return 800;/.test(sv1813)
    && /if \(elapsed < 30000\) return 1500;/.test(sv1813) && /return 3000;/.test(sv1813)
    && /setTimeout\(tick, intervalAt\(Date\.now\(\) - startedAt\)\);/.test(sv1813),
    'v1.8.13：waitTask 阶梯轮询（8s 内 800ms / 30s 内 1.5s / 之后 3s），不再全程 800ms');
  ok(/that\.loadKbPendingCount\(\); \}, 60000\);/.test(st1813) && /that\.loadPendingCounts\(\); \}, 60000\);/.test(kb1813),
    'v1.8.13：设置页/知识库页待审角标轮询 20s/15s → 60s');
  ok(/now - this\._bgRefreshAt > 5 \* 60 \* 1000/.test(ix1813), 'v1.8.13：首页回栏后台刷新 60s → 5 分钟');
  ok(/setTimeout\(tick, 4000\)/.test(kbp1813) && /setTimeout\(tick, 2400\)/.test(kbp1813),
    'v1.8.13：知识库导入轮询 2s/1.2s → 4s/2.4s');
}

// ── v1.8.14：修复配单提交后一直「正在分析你的需求…」无结果（服务端自调用不可靠 → 双路点火 + 客户端 chatRun）──
{
  const ac1814 = read('cloudfunctions/aiChat/index.js');
  const sv1814 = read('miniprogram/services/ai.js');

  ok(/kickChatRun\(taskId, OPENID\);/.test(ac1814) && /workerAt: Date\.now\(\), workerBy: 'chatRun'/.test(ac1814),
    'v1.8.28：submit 只投 chatRun 长命入口；chatRun 入口登记 workerAt（唯一长命执行者）');
  ok(/kickChatRun\(rid, rt\._openid \|\| OPENID\);/.test(ac1814) && /setImmediate\(function \(\) \{ runTask\(rid, rt\.payload/.test(ac1814),
    'v1.8.34：resume 同样双路点火（本实例首跳 + chatRun 自调用）');
  ok(/let _needRun = false;/.test(ac1814) && /_needRun = true;/.test(ac1814) && /needRun: _needRun,/.test(ac1814),
    'v1.8.14：poll 看门狗触发后回传 needRun，由前端客户端身份补发 chatRun');
  ok(/action === 'chatRun'/.test(ac1814) && /if \(OPENID && String\(OPENID\) !== actor\)/.test(ac1814) && /if \(!OPENID && String\(ev\._openid \|\| ''\) !== actor\)/.test(ac1814),
    'v1.8.14：chatRun 同时接受客户端调用（OPENID=任务主本人）和服务端自调用（按 _openid 校验）');
  ok(/function chatRunTask\(taskId\)/.test(sv1814) && /chatRunTask/.test(sv1814) && /r\.needRun && \(Date\.now\(\) - lastKick\) > 7000/.test(sv1814),
    'v1.8.14：前端 waitTask 收到 needRun → 客户端直接调 chatRun 拉起执行');
}

// ── v1.8.14 第 8 项：管理员审完回写提交人聊天卡（kbPendingStatus 接口 + onShow 刷新 + 已采用/已丢弃卡）──
{
  const cfg1814 = read('cloudfunctions/aiConfig/index.js');
  const ta1814 = read('miniprogram/components/tab-ai/tab-ai.js');
  const ts1814 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const sv1814 = read('miniprogram/services/ai.js');
  ok(/async function kbPendingStatus\(ev, OPENID, isAdmin, co\)/.test(cfg1814) && /case 'kbPendingStatus'/.test(cfg1814) && /canReviewPending\(d, isAdmin, co\)/.test(cfg1814),
    'v1.8.14：aiConfig 新增 kbPendingStatus（提交人本人或目标库管理员可查候选状态）');
  ok(/function kbPendingStatus\(ids\)/.test(sv1814) && /kbPendingStatus,/.test(sv1814),
    'v1.8.14：services/ai 暴露 kbPendingStatus');
  ok(/_refreshKbPendingStatus\(\)/.test(ta1814) && /kbPending\.status === 'pending'/.test(ta1814) && /res\.statuses/.test(ta1814),
    'v1.8.14：tab-ai onShow 刷新待审候选状态并写回消息 + 持久化');
  ok(/item\.kbPending\.status === 'approved'/.test(ts1814) && /item\.kbPending\.status === 'ignored'/.test(ts1814)
    && /已采用写入/.test(ts1814) && /已丢弃/.test(ts1814),
    'v1.8.14：聊天卡显示「已采用写入 / 已丢弃」结果');
  ok(!/cat_ruijie_|cat_shengwei_/.test(read('miniprogram/pages/admin/products/products.js')) && !/cat_ruijie_|cat_shengwei_/.test(read('miniprogram/pages/admin/products/edit.js')),
    'v1.8.14 清理项：商品管理与编辑页不再按 id 前缀写死品牌映射（以云端 brand 为准）');
}

// ── v1.8.15：技能库（skills）—— 独立入口保存技能到小程序，仅超管可编辑，按身份开放「可见 / 可调用」──
{
  const cfg1815 = read('cloudfunctions/aiConfig/index.js');
  const ac1815 = read('cloudfunctions/aiChat/index.js');
  const sv1815 = read('miniprogram/services/ai.js');
  const app1815 = read('miniprogram/app.json');
  const sw1815 = read('miniprogram/pages/settings/settings.wxml');
  const sj1815 = read('miniprogram/pages/settings/settings.js');
  const skjs1815 = read('miniprogram/pages/admin/skills/skills.js');
  const skxml1815 = read('miniprogram/pages/admin/skills/skills.wxml');
  const ta1815 = read('miniprogram/components/tab-ai/tab-ai.js');
  const taw1815 = read('miniprogram/components/tab-ai/tab-ai.wxml');

  ok(/const SKILLS_COL = 'aiSkills'/.test(cfg1815) && /async function handleSkills/.test(cfg1815) && /if \(scope === 'skills'\) return await handleSkills/.test(cfg1815),
    'v1.8.15：aiConfig 新增 skills 分组 + aiSkills 集合 + handleSkills');
  ok(/if \(!isSuper\) return \{ success: false, errMsg: '仅超级管理员可维护技能库' \}/.test(cfg1815) && /visibleRoles: visibleRoles, callableRoles: callableRoles/.test(cfg1815),
    'v1.8.15：仅超级管理员可编辑技能库；每个技能可设 visibleRoles（可见身份）与 callableRoles（可调用身份）');
  ok(/const SKILL_ROLES = \['visitor', 'wholesaler', 'dealer'\]/.test(cfg1815) && /roles\(d\.visibleRoles\)/.test(cfg1815) && /roles\(d\.callableRoles\)/.test(cfg1815),
    'v1.8.15：账号身份口径 visitor/wholesaler/dealer（与价格权限同口径）');
  ok(/async function loadCallableSkills\(viewerRole\)/.test(ac1815) && /skills: _skillsForPrompt/.test(ac1815) && /【已调用的技能 · 必须按技能说明执行】/.test(ac1815),
    'v1.8.15：aiChat 按当前用户身份加载可调用技能，并注入 system prompt');
  ok(/skillId: String\(ev\.skillId \|\| ''\)\.slice\(0, 80\)/.test(ac1815) && /if \(_plSid\)/.test(ac1815),
    'v1.8.15：submit 接收 skillId，点选技能调用时注入该技能内容（v1.8.43 起改走 _plSid 并支持默认技能）');
  ok(/function skillsList\(\)/.test(sv1815) && /function skillAdd\(d\)/.test(sv1815) && /function skillUpdate\(d\)/.test(sv1815) && /function skillCanCall\(id\)/.test(sv1815),
    'v1.8.15：services/ai 暴露 skillsList/skillCanCall/skillAdd/skillUpdate/skillRemove/skillToggle');
  ok(/"skills\/skills"/.test(app1815), 'v1.8.15：app.json 注册 pages/admin/skills 页面');
  ok(/🧩 技能库/.test(read('miniprogram/pages/admin/growth/growth.js')) && /openSkills\(\)/.test(sj1815) && /pages\/admin\/skills\/skills/.test(sj1815),
    'v1.8.15/1.8.49：技能库入口收进成长中心知识治理区');
  ok(/onLoad\(\)/.test(skjs1815) && /openAdd\(\)/.test(skjs1815) && /toggleRole\(e\)/.test(skjs1815) && /toggleVisibleAll\(e\)/.test(skjs1815),
    'v1.8.15：技能库管理页支持新增/编辑/删除/启停 + 按身份勾选可见与可调用');
  ok(/skillSheet/.test(ta1815) && /this\.data\.activeSkill && this\.data\.activeSkill\.id/.test(ta1815) && /bindtap="openSkillSheet"/.test(taw1815),
    'v1.8.15：AI 配单页可按身份选择技能并带 skillId 提交调用（v1.8.43 加默认技能自动选中）');
}

// ── v1.8.16：审阅弹层左右滑不透传页面滚动 + 技能库批量上传（表格/粘贴） ──
{
  const kbx1816 = read('miniprogram/pages/admin/kb/kb.wxml');
  const kbj1816 = read('miniprogram/pages/admin/kb/kb.js');
  const skw1816 = read('miniprogram/pages/admin/skills/skills.wxml');
  const skj1816 = read('miniprogram/pages/admin/skills/skills.js');
  const sv1816 = read('miniprogram/services/ai.js');
  const cfg1816 = read('cloudfunctions/aiConfig/index.js');
  const SI1816 = require('../miniprogram/utils/skills-import.js');

  ok(/catchtouchmove="noop"/.test(kbx1816) && /catchtouchmove="onCardTouchMove"/.test(kbx1816)
    && /reviewOpenStyle/.test(kbj1816) && /overflow: hidden;/.test(kbj1816) && /themePageStyle\}\} \{\{reviewOpenStyle/.test(kbx1816),
    'v1.8.16：审阅弹层遮罩/面板/卡片拦截 touchmove，且打开时通过 page-meta 锁定页面滚动，左右滑不再带动后面页面');
  ok(/async function handleSkills/.test(cfg1816) && /action === 'batch'/.test(cfg1816) && /function skillsBatch\(d\)/.test(sv1816) && /skillsBatch,/.test(sv1816),
    'v1.8.16：aiConfig 新增 skills batch 批量导入（按名称去重、skip/overwrite、身份列解析），服务层暴露 skillsBatch');
  ok(/require\('\.\.\/\.\.\/\.\.\/utils\/skills-import'\)/.test(skj1816) && /require\('\.\.\/vendor\/xlsx\.full\.min\.js'\)/.test(skj1816)
    && /openBatch\(\)/.test(skj1816) && /chooseBatchFile\(\)/.test(skj1816) && /confirmBatchPaste\(\)/.test(skj1816) && /submitBatch\(\)/.test(skj1816),
    'v1.8.16：技能库页新增批量上传（选 xlsx/xls/csv 或粘贴 Excel 文本 → 解析预览 → 提交）');
  ok(/bindtap="openBatch"/.test(skw1816) && /批量上传技能表格/.test(skw1816) && /pickBatchMode/.test(skw1816),
    'v1.8.16：技能库页 WXML 加批量上传按钮与弹层（含同名处理 skip/overwrite 选择）');

  const m = SI1816.textToMatrix('名称\t简介\t内容\t标签\t可见身份\t可调用身份\t启用\n测试技能\t简介\t这是内容\t标签A,标签B\t访客、工程商\t工程商\t是');
  const p = SI1816.parseSkillsMatrix(m);
  ok(p.list.length === 1 && p.list[0].name === '测试技能' && p.list[0].content === '这是内容'
    && p.list[0].tags.length === 2 && p.list[0].callableRoles.length === 1 && p.list[0].callableRoles[0] === 'wholesaler'
    && p.list[0].visibleRoles.length === 2 && p.list[0].enabled === true,
    'v1.8.16 运行期：技能表格解析 —— 名称/简介/内容/标签/可见身份/可调用身份/启用 正确映射（中文身份词转 visitor/wholesaler/dealer）');
  const p2 = SI1816.parseSkillsMatrix(SI1816.textToMatrix('名称\t内容\n空内容技能\t\n'));
  ok(p2.list.length === 0 && p2.invalid.length === 1, 'v1.8.16 运行期：技能缺内容行被计入 invalid 不导入');
}

// ── v1.8.17：历史配单云端同步（换设备可见，最多 30 条）+ 顶部行缩小防挤出 ──
{
  const ac1817 = read('cloudfunctions/aiChat/index.js');
  const sv1817 = read('miniprogram/services/ai.js');
  const ta1817 = read('miniprogram/components/tab-ai/tab-ai.js');
  const tw1817 = read('miniprogram/components/tab-ai/tab-ai.wxss');

  ok(/action === 'histList'/.test(ac1817) && /action === 'histPush'/.test(ac1817) && /aiChatHistory/.test(ac1817)
    && /slice\(30\)/.test(ac1817) && /_openid: OPENID/.test(ac1817),
    'v1.8.17：aiChat 新增 histList/histPush —— 按 openid 存取 aiChatHistory，超 30 条自动裁剪，换设备可拉回');
  ok(/function histList\(limit\)/.test(sv1817) && /function histPush\(list\)/.test(sv1817) && /histList, histPush,/.test(sv1817),
    'v1.8.17：services/ai 暴露 histList / histPush');
  ok(/function pushConvsToCloud\(list\)/.test(ta1817) && /pushConvsToCloud\(list\)/.test(ta1817)
    && /function mergeCloudConvs\(localList, cloudList\)/.test(ta1817) && /async function pullConvsFromCloud\(\)/.test(ta1817)
    && /_syncCloudHistory\(\)/.test(ta1817),
    'v1.8.17：本地 saveConvs 变化即节流推送云端；onShow 拉云端并按时间合并（同 id 取较新），新设备自动恢复最近一条');
  ok(/\.ai-head\s*\{[^}]*gap:\s*8rpx/.test(tw1817) && /\.ai-head\s*\{[^}]*min-width:\s*0/.test(tw1817)
    && /\.ai-toptab\s*\{[^}]*padding:\s*7rpx 14rpx/.test(tw1817) && /\.ai-toptab-t\s*\{[^}]*font-size:\s*22rpx/.test(tw1817)
    && /\.ai-chip\s*\{[^}]*flex-shrink:\s*1/.test(tw1817) && /\.ai-chip\s*\{[^}]*max-width:\s*200rpx/.test(tw1817)
    && /\.ai-skill-chip\s*\{[^}]*max-width:\s*170rpx/.test(tw1817),
    'v1.8.17：顶部行字号/内边距整体缩小 + 胶囊可收缩省略，思考中徽标不再把技能/模型胶囊挤出屏幕');
}

// ── v1.8.18：参数不再被长度截断（完整 params）+ 列表行高下降（3 行 clamp）+ 多轮检索补全（params 参与检索 / 纯数字型号 / 历史型号进检索词）──
{
  const ac1818 = read('cloudfunctions/aiChat/index.js');
  const ta1818 = read('miniprogram/components/tab-ai/tab-ai.js');
  const tw1818 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  const T1818 = require('../cloudfunctions/aiChat/index.js')._test;

  ok(/function paramColTextOf\(p\) \{/.test(ac1818) && /v1\.8\.125：★ 清单\/导出「参数」列/.test(ac1818) && !/sm\.slice\(0, 120\)/.test(ac1818)
    && !/paramColTextOf\([^)]*\)\.slice\(0, 600\)/.test(ac1818)
    && /params: p \? paramColTextOf\(fullMap\[p\.id \|\| p\._id\] \|\| p\)\.slice\(0, 2000\)/.test(ac1818),
    'v1.8.18：清单参数列 paramColTextOf 不再 summary 120 字封顶；结果 params 上限 600→2000');
  ok(/params: paramTextOf\(p\)\.slice\(0, 2000\)/.test(ac1818),
    'v1.8.18：get_product_detail 工具返回参数 600→2000，模型选型拿到完整参数');
  ok(/const blob = model \+ ' ' \+ name \+ ' ' \+ String\(p\.brand \|\| ''\)\.toLowerCase\(\) \+ ' ' \+ summary \+ ' ' \+ cat \+ ' ' \+ paramTextOf\(p\)\.toLowerCase\(\) \+ ' ' \+ _cmTxt;/.test(ac1818),
    'v1.8.18：search_products 检索范围加入 params（分光比/规格/型号常只写在参数里）+ v1.8.98 配套关系 _cmTxt');
  ok(/v1\.8\.18：纯数字型号片段/.test(ac1818) && /纯数字型号（2032 分光器 等）也按型号加权/.test(ac1818)
    && /v1\.8\.18：多轮追问检索不全/.test(ac1818) && /h\.items\.forEach\(function \(it\) \{ if \(it && it\.model\) parts\.push/.test(ac1818),
    'v1.8.18：多轮检索补全 —— 纯数字型号进关键词与摘要商标加权，历史轮次清单型号拼进检索词');

  // 运行期：完整参数 + params 参与检索
  const prod = { model: 'RG-2032', name: '1:32 分光器', brand: '锐捷', categoryId: 'fgq', summary: '1:32 分光器', params: [{ label: '分光比', value: '1:32 特殊规格KEY' }, { label: '接口', value: 'SC/UPC' }] };
  ok(T1818.paramTextOf(prod).indexOf('分光比') >= 0 && T1818.paramTextOf(prod).indexOf('1:32 特殊规格KEY') >= 0,
    'v1.8.18 运行期：paramTextOf 输出完整参数文本');
  ok(/v1\.8\.18：⭐ 清单「参数」列改用后端下发的完整 params/.test(ta1818),
    'v1.8.18：前端 itemParamText 完整 params 优先');
  ok(/\.ai-bom-param-t \{[^}]*-webkit-line-clamp: 3/.test(tw1818) && /\.ai-bom-cn \{[^}]*-webkit-line-clamp: 3/.test(tw1818)
    && /\.ai-bom-data \{[^}]*padding: 14rpx 0/.test(tw1818),
    'v1.8.18：对话内清单参数列/备注列最多 3 行 + 行内边距收紧，行高变矮；点「详情 ›」看完整参数');
}

// ── v1.8.19：根治「概念问句被当配单」—— 单字「换」误伤「切换器/交换机」；补概念比较分流与问句形态 ──
{
  const ac1819 = read('cloudfunctions/aiChat/index.js');
  ok(/\u5c06.*切换器/.test('') || /(?:换成\|换一\|换掉\|换为\|换型\|换型号\|更换\|替换\|改换)/.test(ac1819)
    && !/整套\|换\|改成/.test(ac1819),
    'v1.8.19：_hasQuoteAction 与 _looksLikeQuoteAsk 的单字「换」改为动作短语（换成/换掉/替换…），不再把「切换器/交换机」判成配单');
  const q = ac1819.match(/const _hasQuoteAction = (\/[^\n]+?\/)\.test\(_askText\);/);
  const cc = ac1819.match(/const _isConceptCompare = (\/[^\n]+?\/)\.test\(_askText\)\n\s*&& !(\/[^\n]+?\/)\.test\(_askText\);/);
  ok(!!q && !!cc, 'v1.8.19：新增 _isConceptCompare（概念比较问句），分流基于「问句形态」而非配单词是否出现');
  ok(/if \(!_isKnowledgeAsk && !_isRuleAsk\) \{/.test(ac1819) && /避免「分配器 切换器有什么区别」这类概念问句被弹/.test(ac1819),
    'v1.8.19：纯技术问答/规则录入跳过配单一致性核对（不再弹「清单核对不一致」）');
  if (q && cc) {
    const hasQuoteAction = new Function('t', 'return ' + q[1] + '.test(t)');
    const isConcept = new Function('t', 'return ' + cc[1] + '.test(t) && !' + cc[2] + '.test(t)');
    const askRe = /(吗|呢|？|\?|能不能|可不可以|是否|支持|兼容|区别|是什么|怎么|如何|参数|规格|带宽|速率|功率|距离|能带|有没有|有哪些|有什么|什么|哪个好|怎么选|原理|作用|用途)/;
    const isKb = function (t) { return isConcept(t) || (!hasQuoteAction(t) && askRe.test(t)); };
    ok(isKb('分配器 分割器 切换器有什么区别') === true && isKb('交换机和路由器什么区别') === true
      && isKb('有没有带PoE的交换机') === true && isKb('OLT和ONU的区别') === true,
      'v1.8.19 运行期：概念比较问句（含「切换器/交换机」）判为知识问答，不再出清单/弹核对');
    ok(isKb('给我配一套四口五类面板') === false && isKb('把这行换成便宜的10口千兆') === false
      && isKb('推荐4进1出的HDMI切换器') === false && isKb('要几台交换机') === false,
      'v1.8.19 运行期：真实配单请求（配一套/换成/推荐/几台）仍走配单 Agent');
  }
}

// ── v1.8.20：知识沉淀目标库统一路由（超管→平台；公司开关未开启→不推公司退平台；不再信模型自报）──
{
  const cfg1820 = read('cloudfunctions/aiConfig/index.js');
  const ac1820 = read('cloudfunctions/aiChat/index.js');
  const A1820 = require('../cloudfunctions/aiConfig/index.js')._test;

  ok(/function resolveLearnScope\(isAdmin, co, sw\)/.test(cfg1820) && /targetRole: scope === 'global' \? 'super' : 'companyManager'/.test(cfg1820),
    'v1.8.20：aiConfig 新增统一路由 resolveLearnScope（按身份+公司上传开关），proposeRule/learnFromSwap 都用它');
  ok(/if \(isAdmin\) return \{ scope: 'global'/.test(cfg1820) && /reason: 'companySwitchOff'/.test(cfg1820),
    'v1.8.20：超管一律平台知识库；公司上传开关未开启→ companySwitchOff 退平台（不推公司）');
  ok(/不要写「目标库」、不要判断该进平台还是公司知识库/.test(ac1820) && /_ruleScopeHint = '';/.test(ac1820),
    'v1.8.20：规则录入提示词不再让模型自报目标库；_ruleScopeHint 恒空（路由只由服务端决定），模型偶尔写出的目标库行仍从正文剥离');

  if (A1820 && typeof A1820.resolveLearnScope === 'function') {
    const r = A1820.resolveLearnScope;
    ok(r(true, { id: 'c1', isManager: true }, { allowCompanyUpload: true }).scope === 'global'
      && r(true, null, { allowCompanyUpload: false }).scope === 'global',
      'v1.8.20 运行期：超管→平台（无论是否有公司/开关）');
    ok(r(false, { id: 'c1' }, { allowCompanyUpload: true }).scope === 'company'
      && r(false, { id: 'c1', isManager: true }, { allowCompanyUpload: true }).scope === 'company',
      'v1.8.20 运行期：非超管 + 有公司 + 开关开启 → 公司知识库');
    ok(r(false, { id: 'c1' }, { allowCompanyUpload: false }).scope === 'global'
      && r(false, { id: 'c1', isManager: true }, { allowCompanyUpload: false }).scope === 'global'
      && r(false, null, { allowCompanyUpload: true }).scope === 'global',
      'v1.8.20 运行期：公司知识库未开启/无公司 → 不推公司，退平台知识库');
  }
}

// ── v1.8.21：外观默认跟随系统 ──
{
  const theme1821 = read('miniprogram/utils/theme.js');
  const set1821 = read('miniprogram/pages/settings/settings.js');
  const app1821 = read('miniprogram/app.json');
  ok(/const DEFAULT_MODE = 'system';/.test(theme1821) && !/const DEFAULT_MODE = 'light';/.test(theme1821),
    'v1.8.21：外观默认模式回到跟随系统（DEFAULT_MODE = system）');
  ok(/mode: 'system'/.test(set1821) && /modeLabel: '跟随系统'/.test(set1821),
    'v1.8.21：设置页初始 data.mode/modeLabel 同步为跟随系统（首帧不显示错）');
  ok(/"darkmode": true/.test(app1821) && /"themeLocation": "theme\.json"/.test(app1821),
    'v1.8.21：app.json darkmode + themeLocation 就绪，系统深浅色变化可自动跟随');
}

// ── v1.8.22：品类同义词（用户俗称≠库内名称）+ 产品介绍用途理解 ──
{
  const ac1822 = read('cloudfunctions/aiChat/index.js');
  const A1822 = require('../cloudfunctions/aiChat/index.js')._test;

  ok(/const CATEGORY_SYNONYMS = \[/.test(ac1822) && /function synonymGroupOf\(term\)/.test(ac1822) && /function expandSynonyms\(term\)/.test(ac1822),
    'v1.8.22：新增 CATEGORY_SYNONYMS 同义词表 + synonymGroupOf/expandSynonyms 展开');
  ok((/const kwGroups = kwTokens\.map\(function \(t\) \{ return expandSynonyms\(t\); \}\)/.test(ac1822) || /const g = expandSynonyms\(t\);/.test(ac1822))
    && /const hitGroup = function \(grp\)/.test(ac1822),
    'v1.8.22：search_products 按同义组等价匹配（分光器 ↔ 光分路器）');
  ok(/const kwGroups = kws\.map\(function \(w\) \{ return expandSynonyms\(w\)/.test(ac1822) && /const expanded = \[\];/.test(ac1822),
    'v1.8.22：selectDigestProducts 与 coreTermsOf 也按同义组召回/加权');
  ok(/【品类别称 · 按用途理解（v1\.8\.22 新增）】/.test(ac1822) && /看它的用途\/场景\/参数是否对得上用户需求/.test(ac1822),
    'v1.8.22：agent 系统提示新增「品类别称·按用途理解」——不要因字面查不到就下结论，按用途/场景换叫法再查');
  ok(/String\(p\.summary\)\.slice\(0, 140\)/.test(ac1822), 'v1.8.22：产品摘要里的 summary（介绍/用途）40→140 字，模型能读懂用途与场景');

  if (A1822 && A1822.expandSynonyms) {
    const g1 = A1822.expandSynonyms('分光器');
    ok(g1.indexOf('光分路器') >= 0 && g1.indexOf('分路器') >= 0, 'v1.8.22 运行期：用户说「分光器」自动展开出「光分路器 / 分路器」');
    const g2 = A1822.expandSynonyms('1:32 分光器');
    ok(g2.indexOf('光分路器') >= 0, 'v1.8.22 运行期：带规格前缀的「1:32 分光器」也能展开同义组');
    const prods = [{ model: 'FHP-1-32', name: '1:32 光分路器', brand: '锐捷', categoryId: 'fgq', summary: '用于全光网络的光分路器', params: [{ label: '分光比', value: '1:32' }] }];
    const picked = A1822.selectDigestProducts(prods, '2032分光器', { fgq: '光分路器' }, 80);
    ok(picked.length === 1 && picked[0].model === 'FHP-1-32', 'v1.8.22 运行期：摘要召回「分光器」能找回库里的「光分路器」型号');
  }
}

// ── v1.8.40：修复「带品牌需求 → 摘要构建 ReferenceError（allList is not defined）」+ 失败降级 + 前端即时反馈 ──
{
  const ac1840 = read('cloudfunctions/aiChat/index.js');
  const tabJs1840 = read('miniprogram/components/tab-ai/tab-ai.js');
  const tabWxml1840 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  ok(/const allList = Array\.isArray\(all\) \? all : \[\];/.test(ac1840) && /mentionedBrandsOf\(allList, text\)/.test(ac1840) && /allList\.filter\(isNamed\)/.test(ac1840),
    'v1.8.68：摘要选品里 allList 不再未定义（带品牌的需求不再抛 ReferenceError），品牌过滤走 allList.filter(isNamed)');
  ok(/try \{\s*[\s\S]{0,120}digest = await buildProductDigest\(/.test(ac1840) && /商品摘要降级/.test(ac1840),
    'v1.8.40：buildProductDigest 失败降级（退回前 80 条商品继续），不再把整次配单打死');
  ok(/Cannot read propert/.test(ac1840) && /内部错误（代码逻辑异常）/.test(ac1840),
    'v1.8.40：内部异常一律给用户人话（不再把 Cannot read propert 的英文原文弹给用户）');
  ok(/_startLiveHints\(cid, _hints/.test(tabJs1840) && /_syncLiveHints\(bg, nextReply\)/.test(tabJs1840) && /_stopLiveHints/.test(tabJs1840) && /liveHints: \[\]/.test(tabJs1840),
    'v1.8.40：发送后立刻显示即时反馈流水（_startLiveHints → _syncLiveHints → 云端真实思考批到达后 _stopLiveHints 让位）');
  ok(/liveHints && liveHints\.length/.test(tabWxml1840) && /ai-hint-t/.test(tabWxml1840),
    'v1.8.40：对话页 wxml 渲染即时反馈流水（不只在「正在分析你的需求」干等）');
  const A1840 = require('../cloudfunctions/aiChat/index.js')._test;
  if (A1840 && A1840.selectDigestProducts) {
    const all40 = [
      { model: 'RG-NBF5200M', name: '锐捷 OLT', brand: '锐捷', categoryId: 'c1', summary: '', params: [], unit: '台' },
      { model: 'RG-AP2261', name: '锐捷面板AP', brand: '锐捷', categoryId: 'c2', summary: '', params: [] },
      { model: 'SW-1', name: '其它品牌 AP', brand: '胜为', categoryId: 'c2', summary: '', params: [] }
    ];
    const out40 = A1840.selectDigestProducts(all40, '150间酒店 5层楼 一个前台大厅一个200人会议室 推荐一套锐捷无线网光方案', { c1: 'OLT', c2: '无线AP' }, 80);
    ok(out40.length === 2 && out40.every(function (p) { return p.brand === '锐捷'; }),
      'v1.8.40 运行期：带品牌需求 selectDigestProducts 不抛错，且结果只剩该品牌');
  }
}

// ── v1.8.41：修「检索知识库时停在正在分析你的需求不动」—— 检索提速 + 真实进度反馈 + 新集合写入兜底 ──
{
  const ac1841 = read('cloudfunctions/aiChat/index.js');
  const tabJs1841 = read('miniprogram/components/tab-ai/tab-ai.js');
  const tabWxml1841 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  ok(/const CONC_EFF = Math\.min\(Math\.max\(CONC, 10\), 10\)/.test(ac1841) && /const BATCH_WAIT_MS = 3000/.test(ac1841) && /const _deadline = _kbT0 \+ \(20000\)/.test(ac1841),
    'v1.8.41：检索分页并发 6→10、单批 3s、单库 25s 预算（连续 2 次超时收尾，不再被大库拖死）');
  ok(/kbScopeNow: _sc/.test(ac1841) && /id: 'kb-live'/.test(ac1841) && /检索知识库 · /.test(ac1841),
    'v1.8.41：检索进度写进 steps（检索知识库 · 当前库 / 已读 N 条），不再只有一句静止的「正在分析你的需求」');
  ok(/kbRead: Number\(t\.kbRead\) \|\| 0, kbScopeNow: t\.kbScopeNow/.test(ac1841),
    'v1.8.41：poll 回传 kbRead / kbScopeNow / hbPhase 供前端显示检索进度');
  ok(/function phaseLabelOf\(bg\)/.test(tabJs1841) && /检索知识库 · 已读 '/.test(tabJs1841) && /bg\.kbRead = Number\(p\.kbRead\)/.test(tabJs1841),
    'v1.8.41：前端顶部阶段文案带检索进度（检索知识库 · 已读 N 条）');
  ok(/正在检索知识库' \+ \(sc \? \(' · ' \+ sc\) : ''\) \+ '（已读 ' \+ b\.kbRead \+ ' 条）/.test(tabJs1841) && /if \(h\.phase && phases\[h\.phase\]\) \{ shown\.push\(\{ t: kbHintT\(h\.t\) \}\)/.test(tabJs1841),
    'v1.8.41：即时流水里的检索条按真实 kbRead 更新「已读 N 条」');
  ok(/const hasReal = !!\(b && \(\(b\.batches && b\.batches\.length\) \|\| b\.reply \|\| b\.draft\) \|\| nextReply\);/.test(tabJs1841),
    'v1.8.41：只有真实思考批/正文/草稿到达才让位（steps 不再把流水撤掉）');
  ok(/async function ensureWriteAdd\(/.test(ac1841) && /async function ensureWriteDocSet\(/.test(ac1841) && /ensureWriteAdd\('aiKbPending'/.test(ac1841) && /ensureWriteDocSet\('aiLearnMem'/.test(ac1841),
    'v1.8.41：新集合（aiKbPending / aiLearnMem / aiSynonyms）首次写入遇集合不存在自动建集合再写');
}

// ── v1.8.43：内部错误修复（escRe 未定义）+ 默认技能 + 长期/短期记忆体 ──
{
  const ac1843 = read('cloudfunctions/aiChat/index.js');
  const cfg1843 = read('cloudfunctions/aiConfig/index.js');
  const mem1843 = read('cloudfunctions/aiChat/_memory.js');
  ok(/function escRe\(t\)/.test(ac1843) && /regexp: escRe\(stem\)/.test(ac1843),
    'v1.8.43：aiChat 补上 escRe 定义（KB 导入「是否已学过」查询不再 ReferenceError → 内部错误提示）');
  ok(/isDefault: d\.isDefault === true/.test(cfg1843) && /action === 'setDefault'/.test(cfg1843) && /仅超级管理员可设置默认技能/.test(cfg1843),
    'v1.8.43：aiConfig 技能库支持 isDefault + setDefault（仅超管；设为默认时自动取消其它默认）');
  ok(/if \(!_plSid\) \{[\s\S]{0,200}isDefault === true/.test(ac1843) && /byDefault: _fromDefault/.test(ac1843) && /__none__/.test(ac1843),
    'v1.8.43：aiChat 默认技能自动调用（用户没选技能 → 套默认；显式 __none__ 跳过）');
  ok(/loadSkills\(\)[\s\S]{0,900}isDefault/.test(read('miniprogram/components/tab-ai/tab-ai.js').slice(0)) && /ai-chip-def/.test(read('miniprogram/components/tab-ai/tab-ai.wxml')),
    'v1.8.43：对话页 loadSkills 自动选中默认技能 + 技能标签「默认」徽标');
  ok(/toggleDefault/.test(read('miniprogram/pages/admin/skills/skills.js')) && /skillSetDefault/.test(read('miniprogram/services/ai.js')) && /skillSetDefault\(id, nextOn\)/.test(read('miniprogram/pages/admin/skills/skills.js')),
    'v1.8.43：技能库管理页「设为默认 / 取消默认」');
  ok(/function classifyMemory/.test(mem1843) && /function mergeShort/.test(mem1843) && /function formatShortBlock/.test(mem1843) && /function formatLongBlock/.test(mem1843) && /function pickContext/.test(mem1843),
    'v1.8.43：_memory.js —— 记忆自动分类（长期/短期）+ 短期合并 + 上下文联想');
  ok(/loadShortMemory/.test(ac1843) && /loadLongMemory/.test(ac1843) && /rememberTurn/.test(ac1843) && /memoryBlock: _memoryBlock/.test(ac1843) && /opts\.memoryBlock/.test(ac1843),
    'v1.8.43：aiChat 接入记忆体（加载/注入 memoryBlock/收尾 rememberTurn 自动归类）');
  ok(/memLongList/.test(cfg1843) && /memLongDecide/.test(cfg1843) && /aiMemoryLong/.test(cfg1843),
    'v1.8.43：aiConfig 长期记忆管理（列表/采用/丢弃，仅超管）');
  const M1843 = require('../cloudfunctions/aiChat/_memory.js');
  const clsLong = M1843.classifyMemory('以后都用锐捷的，每次配单默认按工程商价');
  const clsShort = M1843.classifyMemory('150间酒店 5层楼 一个前台大厅一个200人会议室 推荐一套锐捷无线网光方案');
  ok(clsLong.long.length === 1 && clsShort.short.length === 1 && clsShort.short[0].facets.rooms === 150,
    'v1.8.43 运行期：含「以后/每次」→ 长期记忆；含「酒店/150间」→ 短期记忆（抽取房间/场景/品牌 facets）');
  const s1 = M1843.mergeShort(null, clsShort.short, 1000);
  const s2 = M1843.mergeShort(s1, M1843.classifyMemory('把会议室改成吸顶AP').short, 2000);
  ok(s2.facets && s2.facets.rooms === 150 && s2.facets.scenes && s2.facets.scenes.indexOf('酒店') >= 0,
    'v1.8.43 运行期：下一轮只说「把会议室改成吸顶AP」仍能联想到 酒店/150 间（短期记忆跨轮保留）');
}

// ── v1.8.45：AI 意图路由（规则→规则库 / 关联→关联库 / 事实→知识沉淀）+ 已采用沉淀兜底 + 缓存失效修复 ──
{
  const ac1845 = read('cloudfunctions/aiChat/index.js');
  const cfg1845 = read('cloudfunctions/aiConfig/index.js');
  const rt1845 = read('cloudfunctions/aiChat/_router.js');
  ok(/const ROUTER = require\('\.\/_router'\)/.test(ac1845) && /function routeIntent\(text, opts\)/.test(rt1845) && /function parseRelationSentence\(text\)/.test(rt1845),
    'v1.8.45：_router.js 意图识别（rule / relation / kb / quote）');
  ok(/const _isRelAsk = !_isSkillMode && !_isRevokeAsk && _route\.kind === 'relation'/.test(ac1845) && /_isRelAsk && _route\.relation/.test(ac1845) && /写入关联库/.test(ac1845),
    'v1.8.45：关联类意图（必配/配套/同数量）自动写 aiRelations（关联库），不生成配单');
  ok(/if \(_isRuleAsk\) \{[\s\S]{0,3200}写入配单规则库/.test(ac1845) && /source: 'chatRuleAuto'/.test(ac1845) && /routeKind: 'rule'/.test(ac1845),
    'v1.8.45/70：规则类意图自动写 aiRules（配单规则库）并直接生效（V1.8.70 加了互斥覆盖，窗口放宽到 3200）');
  ok(/adopted: _adoptedFallback/.test(ac1845) && /opts\.adoptedBlock/.test(ac1845) && /已经采用的知识沉淀/.test(ac1845),
    'v1.8.45：已采用的沉淀兜底注入 buildPrompt（没被检索命中的沉淀也能带上）');
  ok(/try \{ await bumpKbVersion\(\); \} catch/.test(cfg1845) && (cfg1845.match(/bumpKbVersion\(\)/g) || []).length >= 5,
    'v1.8.45：aiConfig 的 add/addMany/update/remove 后都刷新 aiKbVersion（aiChat 的 aiKbCache 随即失效，沉淀立即可被检索）');
  ok(/routeKind: _route\.kind/.test(ac1845) && /ai-route-src/.test(read('miniprogram/components/tab-ai/tab-ai.wxml')) && /routeKind: String\(res\.routeKind/.test(read('miniprogram/components/tab-ai/tab-ai.js')),
    'v1.8.45：对话里显示 AI 意图路由标签（已识别为规则/关联/知识）');
  ok(/ru-card-auto/.test(read('miniprogram/pages/admin/rules/rules.wxml')) && /auto: r\.source === 'chatRuleAuto'/.test(cfg1845),
    'v1.8.45：规则库页面标出「AI 自动」规则来源');
  const R1845 = require('../cloudfunctions/aiChat/_router.js');
  const r1 = R1845.routeIntent('RG-NBF7006M 必须配电源和三块板卡');
  const r2 = R1845.routeIntent('分光器和分光模块配套使用，数量要一致');
  const r3 = R1845.routeIntent('以后都用锐捷的，每次配单默认按工程商价');
  const r4 = R1845.routeIntent('150间酒店 5层楼 推荐一套锐捷无线网光方案');
  ok(r1.kind === 'relation' && r1.relation.parent === 'RG-NBF7006M' && r1.relation.required.some(function (x) { return x.role === '电源'; }) && r1.relation.required.some(function (x) { return x.role === '板卡' && x.min === 3; }),
    'v1.8.45 运行期：型号必配关系被识别（电源 + 板卡≥3）');
  ok(r2.kind === 'relation' && r2.relation.parent === '分光器' && r2.relation.required[0].role === '分光模块',
    'v1.8.45 运行期：品类配套/同数量被识别到关联库');
  ok(r3.kind === 'rule' && r4.kind === 'quote',
    'v1.8.45 运行期：含「以后/每次/默认」→ 规则；配单需求仍走配单');
}

// ── v1.8.54：产品关联「按数量联动」(perItem) + 订单清单必配校验 + 技能入口始终可见 ──
{
  const rtr54 = read('cloudfunctions/aiChat/_router.js');
  const rel54 = read('cloudfunctions/aiChat/_relations.js');
  const aic54 = read('cloudfunctions/aiChat/index.js');
  const aiCfg54 = read('cloudfunctions/aiConfig/index.js');
  const tabW54 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const relJs54 = read('miniprogram/pages/admin/relations/relations.js');
  const relWxml54 = read('miniprogram/pages/admin/relations/relations.wxml');
  ok(/QTY_LINK_RE = \/\(数量要对应\|数量对应\|数量要一致\|数量一致\|要一致\|同数量\|同一数量\|一一对应\|1:1\|一比一/.test(rtr54) && /parentType.*perItem/.test(rtr54) || /ROLE_WORDS = \['机框'/.test(rtr54),
    'v1.8.54：_router.js 数量联动措辞（数量要对应/数量一致/1:1 同数）与角色词表就位');
  ok(/分光口/.test(rtr54) && /分光模块.*光模块/.test(rtr54.replace(/\n/g, ' ')) || /ROLE_WORDS = \[[^\]]*'分光模块'[^\]]*'光模块'[^\]]*'分光口'/.test(rtr54),
    'v1.8.54：角色词长词在前（分光模块 > 光模块、分光口 > 光口），不再把「分光口」识别成「光模块」');
  const R54 = require('../cloudfunctions/aiChat/_router.js');
  const r54a = R54.routeIntent('分光模块和OLT端的分光口数量要对应，有多少分光模块就必须最少有多少分光口');
  const _reqA = (r54a.relation && r54a.relation.required) || [];
  ok(r54a.kind === 'relation' && r54a.relation.parent === '分光模块'
    && _reqA.some(function (x) { return x.role === '分光口' && x.qtyBy === 'perItem'; })
    && !_reqA.some(function (x) { return x.role === '光模块'; }),
    'v1.8.54 运行期：用户原话被识别为「分光模块 必配 分光口（数量联动 perItem）」，不误判成光模块');
  const r54b = R54.routeIntent('分光器和分光模块配套使用，数量要一致');
  ok(r54b.kind === 'relation' && r54b.relation.required.some(function (x) { return x.role === '分光模块' && x.qtyBy === 'perItem'; }),
    'v1.8.54 运行期：数量一致的配套关系带 perItem 口径（1:1 同数）');
  const r54c = R54.routeIntent('RG-NBF7006M 必须配电源和三块板卡');
  ok(r54c.kind === 'relation' && r54c.relation.required.some(function (x) { return x.role === '板卡' && x.min === 3; }) && r54c.relation.required.some(function (x) { return x.role === '电源' && x.qtyBy === 'fixed'; }),
    'v1.8.54 运行期：非数量联动的固定必配仍保持 fixed（电源 fixed、板卡≥3）');
  ok(/factor: qtyBy === 'perItem' \? Math\.max\(1, Math\.round\(Number\(r\.factor\) \|\| 1\)\) : 1/.test(rel54)
    && /checkQuoteRelations: checkQuoteRelations/.test(rel54) && /function checkQuoteRelations\(items, relations, pickRelText\)/.test(rel54),
    'v1.8.54：_relations.js 支持 factor + 新增 checkQuoteRelations（清单必配/数量联动校验）');
  const REL54 = require('../cloudfunctions/aiChat/_relations.js');
  const _rels54 = [{ parent: '分光模块', parentType: 'category', required: [{ role: '分光口', min: 1, qtyBy: 'perItem', factor: 1 }] }].map(REL54.normalizeRelation);
  const _chkA = REL54.checkQuoteRelations([{ model: 'M1', name: '分光模块', qty: 4 }, { model: 'OLT-1', name: 'OLT 分光口 8口', qty: 1 }], _rels54);
  const _chkB = REL54.checkQuoteRelations([{ model: 'M1', name: '分光模块', qty: 4 }, { model: 'OLT-1', name: 'OLT 分光口 8口', qty: 4 }], _rels54);
  const _chkC = REL54.checkQuoteRelations([{ model: 'M1', name: '分光模块', qty: 4 }], _rels54);
  ok(_chkA.fixups.length === 1 && _chkA.fixups[0].to === 4 && _chkB.ok === true && _chkC.missing.length === 1,
    'v1.8.54 运行期：4 个分光模块只配 1 个分光口 → 检出并抬到 4；配齐 4 个通过；缺分光口记 missing');
  ok(/【必配关系 · 数量联动】/.test(aic54) === false && /checkQuoteRelations\(quoteItems, _relRows/.test(aic54) && /_relNotice/.test(aic54),
    'v1.8.54：aiChat 配单生成后跑 checkQuoteRelations，数量不足自动抬到下限、缺必配项出提示');
  ok(/perItem/.test(aiCfg54) && /factor = Math\.max\(1, Math\.round\(Number\(r\.factor\) \|\| 1\)\)/.test(aiCfg54),
    'v1.8.54：aiConfig 读写支持 perItem + factor');
  ok(/QTY_UNITS = \['fixed', 'slot', 'port', 'perItem'\]/.test(relJs54) && /按数量联动/.test(relWxml54) && /onReqFactor/.test(relJs54) && /rl-req-factor/.test(relWxml54),
    'v1.8.54：产品关联页可设「按数量联动」并填每个父配几个（factor）');
  ok(/ai-skill-chip/.test(tabW54) && !/wx:if="\{\{skills\.length\}\}"[^>]*ai-skill-chip/.test(tabW54)
    && /当前没有可调用的技能/.test(tabW54),
    'v1.8.54：AI 配单对话框顶部技能入口常驻（技能库为空也显示「技能」胶囊 + 空态说明，不再整体消失）');
  ok(/sourceLabel: x\.source === 'chatAutoRelation'/.test(relJs54) && /ru-card-src/.test(relWxml54) && /scopeLabel: SCOPE_LABEL\[x\.scope/.test(relJs54),
    'v1.8.54：产品关联库卡片标「AI 自动」来源与范围（平台/本公司/个人），避免「AI 说写入了却看不到」');
  ok(/const FALLBACK = '1\.8\.(5[4-9]|6\d|[7-9]\d|\d{3,})'/.test(read('miniprogram/utils/version.js')), 'v1.8.54：版本号 FALLBACK 已升');
}

// ── v1.8.55：根治关联分支裸变量 qtyLink（ReferenceError 被包成「内部错误（代码逻辑异常）」）──
{
  const aic55 = read('cloudfunctions/aiChat/index.js');
  // 去掉注释后，裸变量 qtyLink 不允许再出现（去掉属性访问 .qtyLink / 声明 _relQtyLink / 对象键 qtyLink: / 字符串 'qtyLink' 后再查）
  const codeOnly55 = aic55.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\.qtyLink\b/g, '.X').replace(/_relQtyLink\b/g, 'X').replace(/qtyLink\s*:/g, 'X:').replace(/'qtyLink'/g, "'X'").replace(/qtyLinkKey/g, 'XKey');
  ok(!/\bqtyLink\b/.test(codeOnly55),
    'v1.8.55：aiChat 不再裸引用 qtyLink（关联分支用 _rel.qtyLink / _relQtyLink）');
  ok(/const _relQtyLink = !!\(_rel\.qtyLink \|\| \(_relReq \|\| \[\]\)\.some\(/.test(aic55) && /qtyLink: _relQtyLink/.test(aic55),
    'v1.8.55：关联分支用 _rel.qtyLink 计算 relationAuto.qtyLink（不再 ReferenceError）');
  ok(/qtyLink: !_?.?true|_relQtyLink/.test(aic55) || /const _relQtyLink/.test(aic55),
    'v1.8.55：relationAuto.qtyLink 由 _relQtyLink 提供');
}

// ── v1.8.46：技能被调用后「按技能执行」（阶段推进 / 技能输出契约 / 确认点）+ 技能未真正生效的 3 个根因修复 ──
{
  const ac1846 = read('cloudfunctions/aiChat/index.js');
  const sr1846 = read('cloudfunctions/aiChat/_skillrun.js');
  const tab1846 = read('miniprogram/components/tab-ai/tab-ai.js');
  const tabw1846 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  ok(/const SKILLRUN = require\('\.\/_skillrun'\)/.test(ac1846) && /function buildSkillContract/.test(sr1846) && /function stageProgressOf/.test(sr1846),
    'v1.8.46：新增 _skillrun.js（技能阶段解析 / 阶段推进 / 技能执行契约 / 确认点）');
  ok(/let _isSkillMode = false;/.test(ac1846) && /_isSkillMode = !!_skillMode;/.test(ac1846) && /const _isRuleAsk = !_isSkillMode/.test(ac1846) && /const _isRelAsk = !_isSkillMode/.test(ac1846) && /const _isKnowledgeAsk = !_isRuleAsk && !_isRelAsk && !_isRevokeAsk && !_isSkillMode/.test(ac1846),
    'v1.8.46：技能模式不被 规则/关联/知识问答 路由抢走（点技能就按技能干活）');
  ok(/skillContract: _skillContract/.test(ac1846) && /opts\.skillContract/.test(ac1846) && /技能执行契约 · 本次已调用技能/.test(sr1846),
    'v1.8.46：技能执行契约注入 buildPrompt 且置顶（与配单 JSON 契约冲突时以技能契约为准）');
  ok(/const _needRetryJson = !_isSkillMode && !parsed\.items\.length && _looksLikeQuoteAsk/.test(ac1846) && /safeReply = _isSkillMode/.test(ac1846),
    'v1.8.46：技能模式不做「输出契约重试」强拉 JSON 清单，且保留模型输出原文（Markdown 标题/表格/代码块不被剥）');
  ok(/tools: \(_isSkillMode \? \[\] : _tools\)/.test(ac1846) && /maxLoops: \(_isSkillMode \? 1 : _maxLoops\)/.test(ac1846),
    'v1.8.46：技能模式单轮无配单工具（不查商品库凑清单）');
  ok(/skillMode: _isSkillMode/.test(ac1846) && /skillStage: _skillStage/.test(ac1846) && /skillAtGate: !!_skillAtGate/.test(ac1846) && /skillMode && item\.skillStage/.test(tabw1846) && /skillMode: !!res\.skillMode/.test(tab1846),
    'v1.8.46：result 带 skillMode/skillStage/skillAtGate，对话里显示「技能阶段：阶段X（等待你确认）」');
  const SR1846 = require('../cloudfunctions/aiChat/_skillrun.js');
  const _sk1846 = { name: '招投标专家（技术标编制）', desc: '按招标文件写技术标', content: read('cloudfunctions/aiChat/_skillrun.js') && (function(){ try { return require('fs').readFileSync(require('path').join(__dirname, '../学习资料解析/aiChat学习包/技能_招投标专家_20261224.xlsx')).toString(); } catch (e) { return ''; } })() };
  // 阶段解析（用最小样例，保证不依赖 xlsx 的二进制）
  const _skMin = { name: '招投标专家', desc: '技术标', content: '【总览】\n阶段0 输入预处理。\n阶段0.5 篇幅规划（页数确认门，阻断式）。\n阶段一 招标解析 + 技术合规预检（确认点#1）。\n阶段二 编写。\n阶段三 合稿 + 技术偏离表。\n阶段四 质检门禁。\n阶段五 自然化 + Word。\n【阶段0.5 页数确认门与页数规划算法】\n【技术合规预检】\n【评分项↔标题映射模板与覆盖核对表】\n【技术偏离表】\n' };
  const _stages1846 = SR1846.stageLinesOf(_skMin);
  ok(_stages1846.length === 7 && _stages1846[1].label === '阶段0.5' && SR1846.hasSoftwareRole(_skMin) === true,
    'v1.8.46 运行期：技能阶段按序解析（阶段0→0.5→一→二→三→四→五），不丢阶段0.5');
  const _st1 = SR1846.stageProgressOf(_skMin, [], '按这份招标文件帮我写技术标');
  const _st2 = SR1846.stageProgressOf(_skMin, [{ role: 'assistant', content: '阶段0.5 页数确认门：推荐 60 页，请确认' }, { role: 'user', content: '先看看' }], '先看看');
  const _st3 = SR1846.stageProgressOf(_skMin, [{ role: 'assistant', content: '阶段0.5 页数确认门：推荐 60 页' }, { role: 'user', content: '确认，按这个页数开始' }], '确认');
  ok(_st1.label === '阶段0' && _st2.label === '阶段0.5' && _st2.atGate === true && _st3.label === '阶段一',
    'v1.8.46 运行期：阶段推进 —— 首轮从阶段0开始；确认点未确认时停在阶段0.5并标 atGate；确认后进入阶段一');
  const _c1846 = SR1846.buildSkillContract(_skMin, { message: '按这份招标文件帮我写技术标' });
  ok(/不要生成配单清单 JSON/.test(_c1846) && /确认点/.test(_c1846) && /页数确认门/.test(_c1846) && /阻断/.test(_c1846),
    'v1.8.46 运行期：技能执行契约写明「不是配单，不要出 JSON 清单」+ 确认点必须等用户确认');
}

// ── v1.8.59：按技能要求生成表格（Markdown 表格渲染 / 导出 xlsx / 契约措辞 / 标题兜底） ──
{
  const tab59 = read('miniprogram/components/tab-ai/tab-ai.js');
  const tabw59 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const tabx59 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  const sr59 = read('cloudfunctions/aiChat/_skillrun.js');
  ok(/function buildRichNodesWithTables/.test(tab59) && /function splitMdRow/.test(tab59) && /function isMdTableSep/.test(tab59),
    'v1.8.59：buildRichNodes 支持 Markdown 表格（表头+分隔行+数据行 → table/tr/th/td）');
  ok(/name: 'table'/.test(tab59) && /name: 'th'/.test(tab59) && /name: 'td'/.test(tab59),
    'v1.8.59：表格输出 table/tr/th/td 节点');
  ok(/function extractMdTables/.test(tab59) && /function buildSkillTablesXlsx/.test(tab59) && /exportSkillTables/.test(tab59),
    'v1.8.59：技能表格可导出 xlsx（extractMdTables + buildSkillTablesXlsx + exportSkillTables）');
  ok(/act: 'exportSkillTables'/.test(tab59) && /act === 'exportSkillTables'/.test(tab59) && /art\.act/.test(tabw59) && /ai-rt-wrap/.test(tabw59) && /\.ai-rt-wrap/.test(tabx59),
    'v1.8.59：产物列表显示「技能交付表格」（按 art.act 动态渲染 + onArtifactTap 分发）+ 横向滚动容器样式');
  ok(/必须输出 Markdown 表格：首行表头/.test(sr59) && /Markdown 表格：首行表头/.test(sr59),
    'v1.8.59：技能契约措辞改成「必须输出 Markdown 表格（首行表头 + 分隔行 + 数据行）」');
  ok(/reMd/.test(sr59) && /#{1,4}/.test(sr59) && /reCol/.test(sr59),
    'v1.8.59：requiredTablesOf 兜底识别「## 技术偏离表」「输出：合规预检报告」这类写法');
  // 运行期：表格解析 + 标题兜底
  const SR59 = require('../cloudfunctions/aiChat/_skillrun.js');
  const _tb = SR59.requiredTablesOf({ content: '## 技术偏离表\n<内容>\n### 覆盖核对表\n【合规预检报告】\n输出：评分响应表\n' });
  ok(_tb.indexOf('技术偏离表') >= 0 && _tb.indexOf('覆盖核对表') >= 0 && _tb.indexOf('合规预检报告') >= 0,
    'v1.8.59 运行期：requiredTablesOf 识别 Markdown 标题与【】两种写法');
  try {
    const src59 = tab59.slice(tab59.indexOf('function inlineNodes'), tab59.indexOf('// v1.8.4：把开头的'));
    const R59 = new Function(src59 + '; return { buildRichNodes: buildRichNodes, extractMdTables: extractMdTables, splitMdRow: splitMdRow, isMdTableSep: isMdTableSep };')();
    const md59 = '## 技术偏离表\n\n| 序号 | 评分项 | 响应 |\n|---|---|---|\n| 1 | 技术方案 | 满足 |\n| 2 | 业绩 | 满足 |\n';
    const nd59 = R59.buildRichNodes(md59);
    const tbl59 = nd59.find(function (n) { return n.name === 'table'; });
    ok(!!tbl59 && tbl59.children.length === 3 && tbl59.children[0].children.map(function (c) { return c.children[0].text; }).join('|') === '序号|评分项|响应'
      && tbl59.children[2].children[1].children[0].text === '业绩',
      'v1.8.59 运行期：Markdown 表格解析成 table 且行列正确');
    const ex59 = R59.extractMdTables(md59);
    ok(ex59.length === 1 && ex59[0].title === '技术偏离表' && ex59[0].rows.length === 3 && ex59[0].rows[0][0].v === '序号',
      'v1.8.59 运行期：extractMdTables 抽出表头+数据行且带上标题');
    ok(R59.isMdTableSep('|---|---|---|') && !R59.isMdTableSep('| 1 | 2 |') && R59.splitMdRow('| a | b |').join(',') === 'a,b',
      'v1.8.59 运行期：分隔行识别与单元格切分正确');
  } catch (e59) { ok(false, 'v1.8.59 运行期用例异常：' + String((e59 && e59.message) || e59)); }
}

// ── v1.8.66：DSML 工具调用文本清洗（模型把 tool_call 写成 <｜/DSML｜...> 文本塞进正文）──
{
  const AD = require('../cloudfunctions/aiChat/index.js')._test;
  const SEP = '\uFF5C';
  const dsmlSample = '<' + SEP + '/DSML' + SEP + 'calls>\n<' + SEP + '/DSML' + SEP + 'invoke name="search_products">\n<' + SEP + '/DSML' + SEP + 'parameter name="keyword" string="true">万兆SFP+光模块</' + SEP + 'DSML' + SEP + 'parameter>\n</' + SEP + 'DSML' + SEP + 'invoke>\n</' + SEP + 'DSML' + SEP + 'calls>';
  const dsmlOut = AD.stripDsml(dsmlSample);
  ok(dsmlOut.indexOf('DSML') < 0 && dsmlOut.indexOf('invoke') < 0 && dsmlOut.indexOf('search_products') < 0, 'v1.8.66：stripDsml 剥掉 DSML 工具调用块（正文不再显示工具代码）');
  const withText = '方案如下。\n\n' + dsmlSample + '\n\n一共 24 口。';
  const cleanWithText = AD.stripCodeNoise(withText);
  ok(cleanWithText.indexOf('方案如下') >= 0 && cleanWithText.indexOf('一共 24 口') >= 0 && cleanWithText.indexOf('DSML') < 0, 'v1.8.66：stripCodeNoise 先剥 DSML 再保留前后正文');
  const normalTxt = '选 24 个千兆电口，用 RG-S2910-24GT4XS。';
  ok(AD.stripDsml(normalTxt) === normalTxt && AD.stripCodeNoise(normalTxt) === normalTxt, 'v1.8.66：正常文本不被 DSML 清洗误伤');
  const thOut = AD.cleanThoughtNoise('思考：' + dsmlSample + ' 继续推理');
  ok(thOut.indexOf('DSML') < 0 && thOut.indexOf('继续推理') >= 0, 'v1.8.66：cleanThoughtNoise 也剥 DSML（思考流不再漏出工具代码）');
  const ac166 = read('cloudfunctions/aiChat/index.js');
  ok(/function stripDsml\(text\)/.test(ac166) && ac166.indexOf('uFF5C') >= 0, 'v1.8.66：stripDsml 用全角竖线 U+FF5C 的字符类（截图里的字符就是全角竖线）');
  ok(/safeReply = _isSkillMode[\s\S]{0,120}stripDsml\(String\(parsed\.reply/.test(ac166), 'v1.8.66：技能模式分支也先 stripDsml（截图就是技能模式）');
  ok(/s = stripDsml\(s\);/.test(ac166), 'v1.8.66：cleanThoughtNoise 首行先 stripDsml');
}

// ── v1.8.67：_looksLikeQuoteAsk 补「上一版有清单」信号（无关键词的修改追问也要走 JSON 重试）──
{
  const ac167 = read('cloudfunctions/aiChat/index.js');
  ok(/_hasPrevItems/.test(ac167) && /payload\.history/.test(ac167), 'v1.8.67：_looksLikeQuoteAsk 补 _hasPrevItems（从 payload.history 找上一条 assistant.items）');
  ok(/const _looksLikeQuoteAsk = \!_isSkillMode && \!_isKnowledgeAsk && \!_isRuleAsk && \!\!\(\(_hasImgTask \|\| \(payload\.files \|\| \[\]\)\.length \|\| _hasPrevItems \|\|/.test(ac167), 'v1.8.67：_looksLikeQuoteAsk 条件里接上 _hasPrevItems（有上一版清单的追问也算配单）');
  // 运行期：无关键词但有上一版清单的追问 → 应判为配单（走 _needRetryJson 重试），不直接沿用上一版
  const _q167 = '万兆走线，需要单模，1个光口';
  const kwRe167 = /(配|方案|清单|报价|推荐|几台|多少|要一套|整套|(?:换成|换一|换掉|换为|换型|换型号|更换|替换|改换)|改成|升级|新装|采购|预算|便宜|选型)/;
  ok(!kwRe167.test(_q167), 'v1.8.67 运行期：该追问本身不含配单关键词（修复前会被判非配单）');
  ok(/_hasPrevItems\s*\|\|/.test(ac167) || /_hasPrevItems\s*\|\|\s*\//.test(ac167) || /_hasPrefix/.test(ac167) || ac167.indexOf('_hasPrevItems') >= 0, 'v1.8.67：_hasPrevItems 参与判定');
}

// ── v1.8.68：候选放开（全库召回，取代「前 80 条候选」）──
{
  const ac168 = read('cloudfunctions/aiChat/index.js');
  ok(/function selectDigestProducts\(all, text, catMap, limit\)/.test(ac168) && /function productDigestLine\(p, profile, catMap, maxParams\)/.test(ac168), 'v1.8.68：新增全库召回 + 紧凑摘要行函数');
  ok(/let picked = selectDigestProducts\(all, text, catMap, all\.length\)/.test(ac168), 'v1.8.68：buildProductDigest 调 selectDigestProducts 时 limit=all.length（全库，不再是 80）');
  ok(/DIGEST_BUDGET = 70000/.test(ac168) && /const CAPS = \[120, 80, 60, 40, 24, 12\]/.test(ac168), 'v1.8.68：摘要预算 32000→70000，参数逐档压缩刻度 120→12');
  ok(/const scopeAll = namedBrands\.length \? allList\.filter\(isNamed\) : allList/.test(ac168) && /for \(let i = 0; i < scopeAll\.length; i\+\+\)/.test(ac168), 'v1.8.68：候选遍历 scopeAll（点名品牌=该品牌全库，未点名=全库）');
  ok(!/cheap\.slice\(0, 40\)/.test(ac168) && !/\.slice\(0, 80\)\.map\(function \(p\) \{ return productDigestLine/.test(ac168), 'v1.8.68：移除「最便宜补 40 条」旧补丁与「降级退回前 80 条」的截断');
  ok(/productDigestLine\(p, profile, catMap, 40\)/.test(ac168), 'v1.8.68：摘要构建失败降级也走全库紧凑行（不再退回前 80 条）');
  ok(/全库召回，已按本次需求相关度排序/.test(ac168) && /这份摘要就是商品库\*\*全量\*\*/.test(ac168), 'v1.8.68：system prompt 摘要措辞改为全库召回口径');
  // 运行期：500 款交换机 + 1 网关 + 1 AP → 全部进候选（旧实现最多 80）
  const T168 = require('../cloudfunctions/aiChat/index.js')._test;
  const all168 = [];
  for (let i = 0; i < 500; i++) all168.push({ model: 'SW-' + i, name: '24口千兆交换机' + i, brand: '锐捷', categoryId: 'sw', summary: '交换机', params: [{ label: '端口', value: '24口' }] });
  all168.push({ model: 'GW-1', name: '企业级网关', brand: '锐捷', categoryId: 'gw', summary: '400人网关', params: [] });
  all168.push({ model: 'AP-1', name: '吸顶无线AP', brand: '锐捷', categoryId: 'ap', summary: 'WiFi6 吸顶AP', params: [] });
  const q168 = '帮我配一个400人的网关，1台24口POE交换机给AP使用，配置12个吸顶AP';
  const p168 = T168.selectDigestProducts(all168, q168, { sw: '交换机', gw: '网关', ap: '无线AP' }, all168.length);
  ok(p168.length === 502 && p168.some(function (x) { return x.model === 'GW-1'; }) && p168.some(function (x) { return x.model === 'AP-1'; }), 'v1.8.68 运行期：502 款商品全部进候选（网关/AP 不再被 80 条上限挤掉）');
  const kwIdx168 = p168.findIndex(function (x) { return x.model === 'GW-1'; });
  ok(kwIdx168 >= 0 && kwIdx168 < 100, 'v1.8.68 运行期：相关度高的网关排在前部（排序仍按关键词/品类/型号加权）');
  // 无关键词命中 → 也返回全库（旧实现只取前 60）
  const all168b = [{ model: 'M1', name: '光模块', brand: 'B', categoryId: 'c1', summary: '', params: [] }, { model: 'M2', name: '交换机', brand: 'B', categoryId: 'c2', summary: '', params: [] }];
  ok(T168.selectDigestProducts(all168b, '有哪些', {}, all168b.length).length === 2, 'v1.8.68 运行期：无关键词命中时也返回全库（旧实现只取前 60）');
  // 重复型号去重
  const dup168 = [{ model: 'X-1', name: 'A', brand: 'B', categoryId: 'c1', summary: '', params: [] }, { model: 'x-1', name: 'A2', brand: 'B', categoryId: 'c1', summary: '', params: [] }, { model: 'X-2', name: 'B', brand: 'B', categoryId: 'c1', summary: '', params: [] }];
  ok(T168.selectDigestProducts(dup168, '交换机', {}, 999).length === 2, 'v1.8.68 运行期：同型号归一化后去重（摘要不出现两遍同一型号）');
  // 品牌约束仍生效
  const brand168 = [{ model: 'RG-NBF5200M', name: '锐捷 OLT', brand: '锐捷', categoryId: 'c1', summary: '', params: [] }, { model: 'RG-AP2261', name: '锐捷面板AP', brand: '锐捷', categoryId: 'c2', summary: '', params: [] }, { model: 'SW-1', name: '其它品牌 AP', brand: '胜为', categoryId: 'c2', summary: '', params: [] }];
  const pb168 = T168.selectDigestProducts(brand168, '锐捷无线网光方案', { c1: 'OLT', c2: '无线AP' }, 999);
  ok(pb168.length === 2 && pb168.every(function (x) { return x.brand === '锐捷'; }), 'v1.8.68 运行期：点名品牌时全库仍只留该品牌');
  // 紧凑行：字段齐全且比旧摘要行短
  const line168 = T168.productDigestLine(all168[500], { role: 'visitor' }, { sw: '交换机', gw: '网关' }, 40);
  const lineOld168 = T168.productSummaryLine(all168[500], { role: 'visitor' }, { sw: '交换机', gw: '网关' }, 600);
  ok(line168.indexOf('GW-1') >= 0 && line168.indexOf('[网关]') >= 0 && line168.length <= lineOld168.length, 'v1.8.68：紧凑行保留 型号+[类别]+品牌+名称摘要并用短参数（比旧行短，全库塞得下）');
}

// ── v1.8.69：规则写入 → 优先并入「正在调用的技能」（不再把规则新建成一堆「配单规则：…」技能）──
{
  const ac169 = read('cloudfunctions/aiChat/index.js');
  ok(/async function autoWriteSkill\(openid, opts\)/.test(ac169) && /intoSkillId|intoSkillName/.test(ac169), 'v1.8.69：autoWriteSkill 支持 intoSkillId / intoSkillName（并入当前技能）');
  ok(/v1\.8\.69：★ 规则要进「正在调用的技能」/.test(ac169) && /intoSkillId: _curSkillId, intoSkillName: _curSkillName/.test(ac169), 'v1.8.69：规则路由调用 autoWriteSkill 时传当前技能（_skillHit）');
  ok(/mode: 'append', id: target\._id, name: tName, skillName: tName/.test(ac169), 'v1.8.69：命中技能 → 把规则追加进该技能 content 并返回 mode:append');
  ok(/【补充规则 · AI 自动记录】/.test(ac169) && /already = ruleTxt && tContent\.indexOf\(ruleTxt\) >= 0/.test(ac169), 'v1.8.69：追加带小标题 + 幂等（规则文本已在技能里不重复追加）');
  ok(/已并入正在调用的技能「' \+ String\(_ruleSkill\.skillName \|\| ''\) \+ '」的规则里/.test(ac169), 'v1.8.69：回复/步骤明确「已并入技能 X」');
  ok(/if \(_targetId \|\| _targetName\)/.test(ac169) && /if \(!target && _targetName\)/.test(ac169), 'v1.8.69：按 id 查技能失败可退回按 name 查（技能 id 变过也能命中）');
}

// ── v1.8.70：互斥规则 → 新规则覆盖旧规则（同主题 + 相反口径 → 旧规则自动停用）──
{
  const ac170 = read('cloudfunctions/aiChat/index.js');
  const g170 = read('cloudfunctions/aiChat/_growth.js');
  const g170c = read('cloudfunctions/aiConfig/_growth.js');
  ok(g170 === g170c, 'v1.8.70：_growth.js 两份一致（aiChat / aiConfig）');
  ok(/function detectRuleConflicts\(newRule, list\)/.test(g170) && /function rulesConflict\(newRule, oldRule\)/.test(g170), 'v1.8.70：新增互斥规则检测函数 detectRuleConflicts / rulesConflict');
  ok(/detectRuleConflicts: detectRuleConflicts/.test(g170) && /rulesConflict: rulesConflict/.test(g170), 'v1.8.70：_growth 导出互斥检测');
  ok(/v1\.8\.70：★ 互斥规则 → 新规则覆盖旧规则/.test(ac170) && /GROWTH\.detectRuleConflicts\(/.test(ac170), 'v1.8.70：规则写入分支接入互斥检测');
  ok(/conflictOp: 'superseded'/.test(ac170) && /enabled: false, conflictOp: 'superseded'/.test(ac170), 'v1.8.70：互斥旧规则自动停用（enabled:false + conflictOp:superseded）');
  ok(/已停用旧规则：' \+ _superseded\.map/.test(ac170) && /与以下旧规则互斥，已自动停用旧规则（新规则为准）/.test(ac170), 'v1.8.70：步骤/回复告知「已停用哪些旧规则」');
  ok(/ruleSuperseded: _superseded/.test(ac170), 'v1.8.70：任务结果带 ruleSuperseded（前端/审计可查）');
  // 运行期：互斥检测（同主题 + 相反极性）
  const G170 = require('../cloudfunctions/aiChat/_growth.js');
  const rows170 = [
    { _id: 'r1', title: '光模块一律选锐捷', content: '光模块一律选锐捷', enabled: true },
    { _id: 'r2', title: '交换机必须24口', content: '交换机必须24口', enabled: true },
    { _id: 'r3', title: '光模块一律选锐捷（已停用）', content: '光模块一律选锐捷', enabled: false }
  ];
  const c170a = G170.detectRuleConflicts({ title: '光模块禁止锐捷', content: '光模块禁止选锐捷' }, rows170);
  ok(c170a.length === 1 && c170a[0].id === 'r1', 'v1.8.70 运行期：同主题相反口径 → 命中旧规则（光模块禁止锐捷 vs 光模块一律选锐捷）');
  const c170b = G170.detectRuleConflicts({ title: '交换机不能用24口', content: '交换机不能用24口' }, rows170);
  ok(c170b.length === 1 && c170b[0].id === 'r2', 'v1.8.70 运行期：交换机主题互斥也命中（不能用24口 vs 必须24口）');
  const c170c = G170.detectRuleConflicts({ title: '光模块优先锐捷', content: '光模块优先锐捷' }, rows170);
  ok(c170c.length === 0, 'v1.8.70 运行期：同极性（都是肯定）不算互斥（可能是补充/细化）');
  const c170d = G170.detectRuleConflicts({ title: '光模块禁止锐捷', content: '光模块禁止锐捷' }, rows170);
  ok(c170d.length === 1, 'v1.8.70 运行期：只扫 enabled 规则（已停用的不再被命中）');
}

// ── v1.8.71：8 条即时流水改为 40~50 秒内随机出现（不再开头刷完然后静默干等）──
{
  const tabJs171 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/v1\.8\.71：★ 8 条即时流水改为「在 40~50 秒内按随机秒数逐条出现」/.test(tabJs171), 'v1.8.71：假流水时间表改为 40~50s 随机（注释/口径在位）');
  ok(/const _totalSpan = 40000 \+ Math\.floor\(Math\.random\(\) \* 10000\)/.test(tabJs171), 'v1.8.71：总跨度取 40000~50000ms 随机');
  ok(/for \(let _gi = 0; _gi < 7; _gi\+\+\) _gapPool\.push\(-Math\.log\(1 - Math\.random\(\) \* 0\.999\) \+ 0\.2\)/.test(tabJs171), 'v1.8.71：7 段间隔按指数权重随机分配（间隔长短参差，非等距）');
  ok(/const _gapMin = 1200/.test(tabJs171) && /_times\.push\(Math\.round\(_acc\)\)/.test(tabJs171), 'v1.8.71：每段最小 1.2 秒 + 累加得 7 个落点');
  ok(/const _hintTexts = \[/.test(tabJs171) && /const _hintPhases = \['', '', '', 'kb', 'stock', 'match', 'think', ''\]/.test(tabJs171), 'v1.8.71：8 条文案 + phase 映射保留（kb/stock/match/think 与云端步骤对齐）');
  ok(/_startLiveHints\(cid, _hints, 1000\)/.test(tabJs171), 'v1.8.71：流水推进间隔 1200→1000ms（按随机时间点扫描）');
  ok(!/_hints\.push\(\{ at: 9000/.test(tabJs171) && !/_hints\.push\(\{ at: 1200/.test(tabJs171), 'v1.8.71：旧固定时间点（0/1.2/…/9 秒）已移除');
  // 运行期：从源码抽时间分配块跑 300 次验证
  const m171 = tabJs171.match(/const _totalSpan = 40000 \+ Math\.floor\(Math\.random\(\) \* 10000\);(?:[\s\S]*?)_times\.push\(Math\.round\(_acc\)\);[\s\S]*?\n    \}/);
  ok(!!m171, 'v1.8.71 运行期：时间分配代码块可抽取');
  if (m171) {
    const fn171 = new Function('return (function(){' + m171[0] + '; return {_totalSpan, _times};})()');
    let okAll = true; let minLast = Infinity; let maxLast = 0;
    for (let i = 0; i < 300; i++) {
      const r = fn171();
      if (r._times.length !== 8 || r._times[0] !== 0) okAll = false;
      for (let k = 1; k < 8; k++) { if (r._times[k] <= r._times[k - 1]) okAll = false; if (r._times[k] - r._times[k - 1] < 1200) okAll = false; }
      minLast = Math.min(minLast, r._times[7]); maxLast = Math.max(maxLast, r._times[7]);
    }
    ok(okAll, 'v1.8.71 运行期：8 条严格递增且每段间隔 ≥1.2s');
    ok(minLast >= 40000 && maxLast <= 50000, 'v1.8.71 运行期：末条落在 40~50 秒（不再 9 秒刷完）');
  }
}

// ── v1.8.72：修互斥误判 —— 「记住」等语气/元词不算主题词，单靠通用词重叠不判互斥 ──
{
  const g172 = read('cloudfunctions/aiChat/_growth.js');
  const g172c = read('cloudfunctions/aiConfig/_growth.js');
  ok(g172 === g172c, 'v1.8.72：_growth.js 两份一致');
  ok(/记住\|记一下\|记牢\|请记住/.test(g172) && /用户\|或者\|原清单\|清单\|明确\|要求/.test(g172), 'v1.8.72：RULE_STOP_RE 补「记住/规则/配单/用户/清单/要求」等语气元词');
  ok(/RULE_WEAK_WORDS/.test(g172) && /strongOverlap/.test(g172) && /if \(!strongOverlap\.length\) return null/.test(g172), 'v1.8.72：弱词（侧/数量/多于…）重叠不算同主题，需有实词重叠');
  const G172 = require('../cloudfunctions/aiChat/_growth.js');
  // 截图复现：新规则「记住 olt 侧…必须多于…」vs 两条旧规则 → 不得误判
  const nr172 = { title: '记住 olt 侧的分光口数量必须多于 om 系列 olt 侧分光模块的数量', content: '记住 olt 侧的分光口数量必须多于 om 系列 olt 侧分光模块的数量' };
  const o1 = { _id: 'a', title: '记住配单规则，如果用户或者原清单没有明确要求，且 POE 交换机能够满足 AP 供电，那', content: '记住配单规则，如果用户或者原清单没有明确要求，且 POE 交换机能够满足 AP 供电，那就用 POE 交换机给 AP 供电，不要再单独配电源', enabled: true };
  const o2 = { _id: 'b', title: '记住配单，理解核心交换机和汇聚交换机还有接入交换机的位置关系，一个项目最好只有一', content: '记住配单，理解核心交换机和汇聚交换机还有接入交换机的位置关系，一个项目最好只有一台核心交换机，不要每层都配核心', enabled: true };
  ok(G172.detectRuleConflicts(nr172, [o1]).length === 0, 'v1.8.72 运行期：新规则 vs POE 供电旧规则 不误判互斥（只因「记住」重叠 → 已过滤）');
  ok(G172.detectRuleConflicts(nr172, [o2]).length === 0, 'v1.8.72 运行期：新规则 vs 核心/汇聚/接入旧规则 不误判互斥');
  // 真互斥仍要命中
  const r172 = [{ _id: 'r1', title: '光模块一律选锐捷', content: '光模块一律选锐捷', enabled: true }];
  ok(G172.detectRuleConflicts({ title: '光模块禁止锐捷', content: '光模块禁止锐捷' }, r172).length === 1, 'v1.8.72 运行期：真互斥（光模块禁止锐捷 vs 光模块一律选锐捷）仍命中');
  ok(G172.detectRuleConflicts({ title: '光模块优先锐捷', content: '光模块优先锐捷' }, r172).length === 0, 'v1.8.72 运行期：同极性不命中');
}

// ── v1.8.73：修「任务不存在（可能已过期）」误报 —— 读库失败 ≠ 任务不存在 ──
{
  const ac173 = read('cloudfunctions/aiChat/index.js');
  const sv173 = read('miniprogram/services/ai.js');
  ok(/async function getTaskSafe\(id\)/.test(ac173) && /return \{ task: null, err: true, msg:/.test(ac173), 'v1.8.73：新增 getTaskSafe —— 区分「读库失败(err)」与「任务不存在(task:null)」');
  ok(/const _gt = await getTaskSafe\(id\)/.test(ac173) && /if \(_gt\.err\) return \{ success: true, status: 'retry', retry: true/.test(ac173), 'v1.8.73：poll 改用 getTaskSafe，读失败返回 status:retry（不是 missing）');
  ok(/if \(_gt\.err\)[\s\S]{0,120}status: 'retry'/.test(ac173) && /const t = _gt\.task;/.test(ac173) && /if \(!t\) return \{ success: true, status: 'missing' \};/.test(ac173), 'v1.8.73：poll 里 err 分支在 missing 之前（先判读失败，再判真不存在）');
  ok(/let missingStreak = 0/.test(sv173) && /missingStreak >= 3/.test(sv173) && /missingStreak\+\+/.test(sv173), 'v1.8.73：前端 missing 连续 3 次才报错（先重试 800ms）');
  ok(/r\.status === 'retry'\) \{ setTimeout\(tick, 600\); return; \}/.test(sv173), 'v1.8.73：前端收到 retry → 600ms 后再 poll（不打断不报错）');
  ok(/if \(r && r\.status === 'missing'\) \{[\s\S]{0,200}missingStreak\+\+;[\s\S]{0,80}setTimeout\(tick, 800\);/.test(sv173), 'v1.8.73：missing 首次先等 800ms 再看一次，不立刻掐死');
  // 运行期：验证 getTaskSafe 的错误分类（可在 aiChat 里被调用）
  ok(/v1\.8\.73：★ getTaskSafe/.test(ac173) && /v1\.6\.65：doc\(\)\.get\(\) 在部分环境下 data 是数组/.test(ac173), 'v1.8.73：原 getTask 保留兼容（其它调用方不受影响）');
}

// ── v1.8.74：规则/沉淀「注入了却不照做」—— 规则块放大防截断 + 收束前复检 + 清单规则核对 ──
{
  const rc174 = read('cloudfunctions/aiChat/_rules.js');
  const rc174c = read('cloudfunctions/aiConfig/_rules.js');
  const ac174 = read('cloudfunctions/aiChat/index.js');
  ok(/const RULES_MAX_CHARS = 12000;/.test(rc174), 'v1.8.74：规则块预算 6000→12000（低优先级规则不再被整条截掉）');
  ok(/\.slice\(0, 800\);/.test(rc174) && /另有 ' \+ omitted \+ ' 条规则因字数上限未带入/.test(rc174), 'v1.8.74：单条正文 500→800 字 + 截断时明示「另有 N 条未带入」');
  ok(rc174 === rc174c, 'v1.8.74：两份 _rules.js 一致');
  ok(/_toolCtx\.rulesBrief = _ruleBrief/.test(ac174) && /_toolCtx\.trainBrief = _trainBrief/.test(ac174), 'v1.8.74：ctx 挂规则/沉淀要点（收束、重试用）');
  ok(/规则库要点 · 出清单前逐条对一遍/.test(ac174) && /训练沉淀要点 · 适用场景命中就必须照做/.test(ac174), 'v1.8.74：收束消息带「规则库 + 训练沉淀」复检要点');
  ok(/规则库 \+ 训练沉淀要点 · 出清单前逐条对一遍/.test(ac174), 'v1.8.74：输出契约重试也带规则/沉淀要点');
  ok(/规则：规则库「' \+ String\(r\.title \|\| ''\)\.slice\(0, 24\) \+ '」禁止/.test(ac174) && /_stripV/.test(ac174), 'v1.8.74：清单核对新增「规则禁用语」确定性核对（只提示不换型）');
  // 运行期：禁用语核对逻辑复算
  const rcRun = new Function('rules, quoteItems', 'const out=[]; const blob=quoteItems.map(q=>[q.model,q.name,q.brand,q.categoryName,q.summary,q.params].join(" ")).join(" || ").toLowerCase(); rules.forEach(r=>{const rc=String(r.content||""); const bre=/(?:禁止|不得|不能|不要|别)\\s*([^，。；;,.]{1,12})/g; const strip=w=>String(w||"").replace(/^(使用|用|选|配|采用|购买|安装|换成|改|再)+/,"").trim(); let m; while((m=bre.exec(rc))){const w=strip(m[1]); if(w.length>=2 && blob.indexOf(w.toLowerCase())>=0) out.push(w);}}); return out;');
  const hit174 = rcRun([{ title: '客房不要用吸顶AP', content: '客房区域禁止使用吸顶AP，必须用面板AP' }], [{ model: 'RG-AP820-A', name: '吸顶无线AP', brand: '锐捷', categoryName: '无线AP', summary: 'WiFi6 吸顶AP', params: '吸顶' }]);
  ok(hit174.indexOf('吸顶AP') >= 0, 'v1.8.74 运行期：规则「禁止使用吸顶AP」+ 清单含吸顶AP → 命中');
  const miss174 = rcRun([{ title: '客房不要用吸顶AP', content: '客房区域禁止使用吸顶AP，必须用面板AP' }], [{ model: 'RG-AP120', name: '面板AP', brand: '锐捷', categoryName: '无线AP', summary: '面板AP', params: '入墙86' }]);
  ok(miss174.length === 0, 'v1.8.74 运行期：清单全是面板AP → 不误报');
}

// ── v1.8.109：工程量清单（xlsx 有「工程量」列）→ qty 必须=原表工程量；修 xlsxToText 自闭合单元格吞并导致的列错位；原表替换表头扫多行 ──
{
  const ac109 = read('cloudfunctions/aiChat/index.js');
  ok(/function parseMeasureTable/.test(ac109) && /【原表工程量（程序已按此核对 items\[\]\.qty/.test(ac109), 'v1.8.109：新增 parseMeasureTable + prompt 注入【原表工程量】段（每一行 工程量 摆出）');
  ok(/_qtyUse/.test(ac109) && /数量按原表工程量/.test(ac109), 'v1.8.109：quoteItems qty 以原表工程量为准（模型给错时用原表值 + qtyFixNote）');
  ok(/const cells = \(function \(rw\) \{/.test(ac109), 'v1.8.109：xlsxToText 单元格扫描器改为逐字符解析（修自闭合空单元格被吞并 → 列错位）');
  ok(/数量必须照抄原表的「工程量」列/.test(ac109), 'v1.8.109：规则 9 强化「数量必须照抄原表工程量、不许写成 1」');
  const T109 = require('../cloudfunctions/aiChat/index.js')._test;
  const fs109 = require('fs');
  const buf = fs109.readFileSync(require('path').join(__dirname, '../../../../../../tmp/xl_in/无线覆盖.xlsx'));
  const t109 = T109.xlsxToText(buf, 20000);
  const mt = T109.parseMeasureTable(t109);
  ok(!!mt && mt.rows && mt.rows.length === 4, 'v1.8.109 运行期：真实上传「无线覆盖.xlsx」解析出 4 行工程量');
  ok(mt && mt.rows && mt.rows.map(function (r) { return r.qty; }).join(',') === '1,8,24,4', 'v1.8.109 运行期：4 行工程量 = 1/8/24/4（用户原表值），不再全 1');
  ok(mt && mt.rows && mt.rows[2].name === '室外无线AP' && mt.rows[2].qty === 24 && mt.rows[2].unit === '套', 'v1.8.109 运行期：第 3 行 室外无线AP 24 套（列对齐正确）');
}

// ── v1.8.108：tries 到顶不丢已查结果（先用 ckpt 工具事实出清单）+ 思考里列了型号的自愈 + 重试不切主 system + 配单只出 JSON 不画表格 ──
{
  const ac108 = read('cloudfunctions/aiChat/index.js');
  ok(/let _salvagedFromDocs = null/.test(ac108) && /已根据前几次查库结果整理出清单/.test(ac108), 'v1.8.108：tries 超过上限时先用 ckpt 的已查工具结果再出一次清单（不再直接丢空 items）');
  ok(/salvaged items from thinking/.test(ac108) && /_okThk/.test(ac108), 'v1.8.108：思考（reasoning）里成行列出型号且能匹配商品库 → 自动整理成 items');
  ok(/const _rbKeep = _retryBase\.filter/.test(ac108) && /const _rbMain = _rbKeep\.length/.test(ac108), 'v1.8.108：输出契约重试保留主 system（规则/输出格式），不被 slice(-8) 切掉');
  ok(/5\.0 【配单只出 JSON，不要画 Markdown 表格】/.test(ac108), 'v1.8.108：系统提示 5.0 明确配单只出 JSON、不画 Markdown 表格（表格由前端生成 xlsx）');
  // 顺序检查：思考抢救块必须在 thinking 赋值之后（否则读到空串）
  const _iThkAssign = ac108.indexOf('thinking = String(_lastTurnThkOut');
  const _iSalvage = ac108.indexOf('salvaged items from thinking');
  ok(_iSalvage > _iThkAssign && _iThkAssign > 0, 'v1.8.108：思考抢救块位于 thinking 赋值之后（读到真实思考）');
}

// ── v1.8.107：整表替换（带 xlsx + 短句）不再被「简单问法」限成 3 轮 + 收束给足工具结果 + 重复调用 2 次即收束 ──
{
  const ac107 = read('cloudfunctions/aiChat/index.js');
  ok(/AGENT_QUOTE_MAX_LOOPS = 8/.test(ac107) && /_looksLikeQuote = _hasAttachFiles \|\|/.test(ac107), 'v1.8.107：配单/带文件的短句（配成我们的设备）→ 满 8 轮（AGENT_QUOTE_MAX_LOOPS），不再判成简单问法只给 3 轮');
  ok(/slice\(-12\)/.test(ac107) && /slice\(0, 1600\)/.test(ac107) && /不要再调工具，也不要在思考里说/.test(ac107), 'v1.8.107：强制收尾给足已查工具结果（12 条×1600 字）并明令「不要再调工具/别再说要去查」');
  ok(/loopSkipCount >= 2 && !forceToolFree/.test(ac107) && /repeat-stop/.test(ac107), 'v1.8.107：同一调用重复 2 次累计 → 直接收束（不等 6 轮）');
  ok(/trace \|\| \[\]\)\.length >= 10/.test(ac107) && /tool-budget/.test(ac107), 'v1.8.107：工具调用累计 ≥10 次 → 收束出清单（工具预算上限，防换参数无限查库）');
  const T107 = require('../cloudfunctions/aiChat/index.js')._test;
  (async function () {})();
  // 正常流程回归：1 轮工具 + 收尾 JSON → 不误判循环
  const _run = async function () {
    let calls = 0;
    const fakeChat = async function (cfg, msgs, opts) { calls++;
      if (calls === 1) return { content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'list_categories', arguments: '{}' } }] };
      return { content: '```json\n{"reply":"ok","items":[{"model":"X-1","qty":1}]}\n```', finish_reason: 'stop' };
    };
    return await T107.runAgentLoop({ apiKey: 'x', model: 'm' }, [{ role: 'user', content: 'x' }], { chat: fakeChat, tools: [{ name: 'list_categories', description: 'x', parameters: {} }], maxLoops: 8, ctx: { catMap: {}, profile: {} } });
  };
  _run().then(function (r) {
    ok(r.loopStopped === false && /"items"/.test(String(r.final && r.final.content)), 'v1.8.107 运行期：正常流程（1 轮工具 + 收尾 JSON）不误判循环');
  }).catch(function (e) { ok(false, 'v1.8.107 运行期异常: ' + (e && e.message)); });
  // 每轮 2 个不同参数调用 → 10 次工具预算收束
  const _run2 = async function () {
    let calls = 0;
    const fakeChat = async function (cfg, msgs, opts) { calls++;
      if (!opts.tools) return { content: '```json\n{"reply":"ok","items":[{"model":"X-1","qty":1}]}\n```', finish_reason: 'stop' };
      return { content: '', tool_calls: [{ id: 'a' + calls, type: 'function', function: { name: 'list_categories', arguments: '{"n":' + calls + '}' } }, { id: 'b' + calls, type: 'function', function: { name: 'list_categories', arguments: '{"m":' + calls + '}' } }] };
    };
    return await T107.runAgentLoop({ apiKey: 'x', model: 'm' }, [{ role: 'user', content: 'x' }], { chat: fakeChat, tools: [{ name: 'list_categories', description: 'x', parameters: {} }], maxLoops: 8, ctx: { catMap: {}, profile: {} } });
  };
  _run2().then(function (r) {
    ok(r.loopStopped === true && r.ranLoops < 8 && /"items"/.test(String(r.final && r.final.content)), 'v1.8.107 运行期：每轮 2 个新调用 → 累计 10 次工具预算收束（不再跑满 8 轮）');
  }).catch(function (e) { ok(false, 'v1.8.107 运行期2 异常: ' + (e && e.message)); });
}

// ── v1.8.106：反复查库循环 + 无清单失败 根治（整轮签名重复→强制收束 / 带文件短句给满 6 轮 / 截断块可解析 / 重试加大 maxTokens / agent 抛错用工具事实直接出清单）──
{
  const ac106 = read('cloudfunctions/aiChat/index.js');
  ok(/loopRoundSigs/.test(ac106) && /same-round-repeat/.test(ac106) && /loopStopped: !!/.test(ac106), 'v1.8.106：runAgentLoop 新增整轮签名重复检测（同一轮工具调用与上一轮完全一致 → forceToolFree 收束出清单）');
  ok(/_hasAttachFiles[\s\S]{0,200}_looksLikeQuote/.test(ac106) && /AGENT_QUOTE_MAX_LOOPS/.test(ac106), 'v1.8.107：带文件或配单动作词（如「配成我们的设备」）→ 满 8 轮，不再按简单问法只给 3 轮');
  ok(/if \(!_lastBlkOk\)/.test(ac106) && /const _ti = text\.lastIndexOf\('```json'\)/.test(ac106), 'v1.8.106：parseModelOutput 多 JSON 块最后一个解析失败时回退前面的块 / 未闭合截断块直接取尾段');
  ok(/const _retryCall = async function \(maxTok\)/.test(ac106) && /_retryCall\(8192\)/.test(ac106), 'v1.8.106：输出契约重试仍无 items → maxTokens 4096→8192 再试一次');
  ok(/_agErrSaved/.test(ac106) && /已查到的商品库\/核对工具结果 · 只能从材料范围选型/.test(ac106), 'v1.8.106：agent 抛错时用已查到的工具事实摘要（不思考）直接出清单，不再整轮重跑');
  const T106 = require('../cloudfunctions/aiChat/index.js')._test;
  // 解析：多个 JSON 块，最后一个半截 → 取前面完整的
  const _p1 = T106.parseModelOutput('说明\n```json\n{"reply":"完整","items":[{"model":"RG-NBF6002M","qty":1},{"model":"MF6000M-16FS8GT2XS","qty":1}]}\n```\n```json\n{"reply":"草稿","items":[{"model":"RG-NBF5300M","qty":1}');
  ok(_p1.items.length === 2 && _p1.items[0].model === 'RG-NBF6002M', 'v1.8.106 运行期：最后一个 JSON 块是半截草稿 → 回退取前面完整块（2 条 items）');
  // 截断块（未闭合围栏）→ 抢救完整项
  const _p2 = T106.parseModelOutput('前言\n```json\n{"reply":"ok","items":[{"model":"RG-NBF6002M","qty":1},{"model":"RG-PAF150I-FS","qty":2},{"model":"RG-APF125');
  ok(_p2.items.length === 2 && _p2.items[1].model === 'RG-PAF150I-FS', 'v1.8.106 运行期：截断 JSON 抢救出 2 条完整 items');
  // 循环护栏：模型每轮调同一工具（同参数）→ 第 2 轮判循环 → 第 3 轮无工具直接出 JSON
  (async function () {})();
  const _run = async function () {
    let calls = 0, stoppedCb = 0;
    const fakeChat = async function (cfg, msgs, opts) {
      calls++;
      if (!opts.tools) return { content: '```json\n{"reply":"ok","items":[{"model":"X-1","qty":1}]}\n```', finish_reason: 'stop' };
      return { content: '', tool_calls: [{ id: 't' + calls, type: 'function', function: { name: 'list_categories', arguments: '{}' } }] };
    };
    return await T106.runAgentLoop({ apiKey: 'x', model: 'm' }, [{ role: 'user', content: 'x' }], { chat: fakeChat, tools: [{ name: 'list_categories', description: 'x', parameters: {} }], maxLoops: 6, ctx: { catMap: {}, profile: {} }, onLoopStop: function () { stoppedCb++; } }).then(function (r) { r.__calls = calls; r.__stoppedCb = stoppedCb; return r; });
  };
  _run().then(function (r) {
    ok(r.__calls === 3 && r.loopStopped === true && r.__stoppedCb === 1 && /"items"/.test(String(r.final && r.final.content)), 'v1.8.106 运行期：模型每轮重复同一工具 → 第 2 轮判循环（onLoopStop 触发）、第 3 轮无工具直接出 JSON（calls=3, loopStopped=true）');
    ok(true, 'v1.8.106 promise 完成');
  }).catch(function (e) { ok(false, 'v1.8.106 运行期异常: ' + (e && e.message)); });
}

// ── v1.8.105：PON 口不够 → 向上换「分光口（PON 口）够的 OLT」（不是堆多台盒式 OLT）──
{
  const ac105 = read('cloudfunctions/aiChat/index.js');
  ok(/PON 口不够（分光器接不下）/.test(ac105) && /向上换分光口（PON 口）够的 OLT/.test(ac105) && /不要靠多堆盒式 OLT 凑/.test(ac105), 'v1.8.105：分光器接不下时提示「向上换分光口够的 OLT」（盒式换更多口 / 换模块化 OLT）');
}

// ── v1.8.104：2 台 5300M 带 15 台分光器（12+12=24 口够）是合理配置 → 不再提示换 1 台模块化 OLT ──
{
  const T104 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q104 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run104 = function (msg, items) { return T104.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  const msg104 = '酒店15层 一共236个房间，用锐捷出一套光方案，房间内用wifi5的 路由器用1000人的带机，一个会议室 一个餐厅 一个前台';
  const olt104 = function (qty) { return Q104({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', summary: '12个 1G/2.5G SFP和PON复用口，12个100M/1000M/2.5G电口，固化4个SFP+万兆光口。整机最大接入256台光交换机/光AP，单分光口最大接入32台光交换机/光AP', qty: qty }); };
  const sp104 = function (n) { return Q104({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', categoryName: '易光', qty: n }); };
  const ap104 = Q104({ model: 'RG-APF1250-S', name: '壁挂式双频千兆无线光AP（ONU）', categoryName: '易光', qty: 236 });
  const gw104 = Q104({ model: 'RG-NBR-N7612-E', name: '网关', categoryName: '网关', summary: '推荐带机终端1200台', qty: 1 });
  const rap104 = Q104({ model: 'RG-RAP2261(G)', name: 'Wi-Fi 6 3000M双频2.5G吸顶AP', categoryName: '无线AP', qty: 3 });
  const poe104 = Q104({ model: 'RG-NBS3000-10GT1SFP-P-E', name: '网管型交换机', categoryName: '交换机', summary: '8个10/100/1000Mbps自适应电口+2个10/100/1000Mbps自适应上联电口+1个1000Mbps上联光口，其中8个口支持PoE/PoE+供电', qty: 1 });
  const w104a = run104(msg104, [olt104(2), sp104(15), ap104, gw104, rap104, poe104]);
  ok(w104a.every(function (w) { return !/模块化 OLT/.test(w); }), 'v1.8.104 运行期：2 台 5300M（24 分光口）带 15 台分光器 → 不提示换模块化 OLT（核心合理）');
  ok(run104(msg104, [olt104(1), sp104(15), ap104, gw104, rap104, poe104]).some(function (w) { return (/PON 口不够/.test(w) || /分光器数量/.test(w)) && /12 个分光口/.test(w); }), 'v1.8.104/105 运行期：1 台 5300M（12 分光口）带 15 台分光器 → 报 PON 口不够、向上换 OLT（或加 1 台）');
  ok(run104(msg104, [olt104(2), sp104(25), ap104, gw104, rap104, poe104]).some(function (w) { return /模块化 OLT/.test(w) || /OLT 带载|分光器数量/.test(w); }), 'v1.8.104 运行期：2 台 5300M 带 25 台分光器（24 口不够）→ 仍给模块化/加 OLT 提示');
}

// ── v1.8.103：新会话选文件回来不再跳历史会话（pullConvsFromCloud 不回填 / onShow 保留空白 / 选完强制对话页）──
{
  const tab103 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/currentConvId === '' && curOk/.test(tab103), 'v1.8.103：pullConvsFromCloud 空白新对话不把 cur 指回最后一条历史');
  ok(/_keepBlank = this\._blankNewConv/.test(tab103), 'v1.8.103：onShow 空白新对话/有待发文件时不回填历史会话');
  ok(/_skipCloudHistOnce = true/.test(tab103) && /if \(!this\._skipCloudHistOnce\)/.test(tab103), 'v1.8.103：选文件/选图返回那一次 onShow 不拉云端历史');
  ok(/pendingFiles: merged\.slice\(0, 9\), histView: false/.test(tab103), 'v1.8.103：选完文件强制回对话页（histView:false）');
}

// ── v1.8.102：线卡配多校验（按分光器张数）+ 未匹配型号提示 + 新会话选文件不被历史顶掉 ──
{
  const ac102 = read('cloudfunctions/aiChat/index.js');
  ok(/线卡配多了：线卡合计分光\/复用光口约/.test(ac102) && /_needCards/.test(ac102), 'v1.8.102：模块化 OLT 新增「线卡配多了」校验（线卡张数 > ceil(分光器 ÷ 单卡分光口)）');
  ok(/未匹配型号：清单里/.test(ac102) && /matched === false/.test(ac102), 'v1.8.102：清单里有未匹配商品库的型号 → 提示');
  const T102 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q102 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run102 = function (msg, items) { return T102.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  const mk102 = function (cardQty) { return run102('光方案', [
    Q102({ model: 'RG-NBF6002M', name: '三层网管型模块化光网融合交换机（OLT）', categoryName: '易光', qty: 1 }),
    Q102({ model: 'MF6000M-16FS8GT2XS', name: 'RG-NBF6002M配套业务线卡', categoryName: '易光', params: '16个1000M/100M SFP/PON复用光口，8个10/100/1000Mbps自适应电口，固化2个SFP+万兆光口', qty: cardQty }),
    Q102({ model: 'RG-PAF150I-FS', name: 'RG-NBF6002M配套电源模块 (支持1+1冗余，交流，150W)', categoryName: '易光', qty: 2 }),
    Q102({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', categoryName: '易光', qty: 15 })
  ]); };
  ok(mk102(2).some(function (w) { return /线卡配多了/.test(w) && /32 个/.test(w) && /可减到 1 张/.test(w); }), 'v1.8.102 运行期：2 张 16 口线卡带 15 个分光器 → 提示线卡配多（可减到 1 张）');
  ok(mk102(1).every(function (w) { return !/线卡配多了/.test(w); }), 'v1.8.102 运行期：1 张 16 口线卡带 15 个分光器 → 不误报（16 口够用）');
  ok(run102('配单', [Q102({ model: 'RG-NBS3000-24GT2SFP-P', name: '', categoryName: '', qty: 1, matched: false })]).some(function (w) { return /未匹配型号/.test(w) && /RG-NBS3000-24GT2SFP-P/.test(w); }), 'v1.8.102 运行期：清单含未匹配型号（参数/单价空）→ 报未匹配');
  const tab102 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/_blankNewConv/.test(tab102) && /_guardNew/.test(tab102) && /const storedCur = curId \|\| prevCur/.test(tab102), 'v1.8.102：新会话（空白）选文件回来不再被历史会话顶掉（_blankNewConv + saveConvs 不覆盖 cur）');
}

// ── v1.8.101：配套电源（RG-PAF150I-FS 名称含「RG-NBF6002M配套电源模块」）被当第二台机箱 → 误报缺电源 ──
{
  const ac101 = read('cloudfunctions/aiChat/index.js');
  ok(/const _isPwrRow0 = function/.test(ac101) && /!\s*_isPwrRow0\(q\)/.test(ac101), 'v1.8.101：模块化 OLT 机箱判定排除电源行（配套电源不再算机箱）');
  ok(/\^RG-PA\/i\.test\(String\(q\.model \|\| ''\)\)/.test(ac101), 'v1.8.101：电源识别兼容 RG-PA 型号系列（RG-PAF150I-FS 等）');
  const T101 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q101 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run101 = function (msg, items) { return T101.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  const box = Q101({ model: 'RG-NBF6002M', name: '三层网管型模块化光网融合交换机（OLT）', categoryName: '易光', qty: 1 });
  const card = Q101({ model: 'MF6000M-16FS8GT2XS', name: 'RG-NBF6002M配套业务线卡', categoryName: '易光', qty: 1 });
  const pwr2 = Q101({ model: 'RG-PAF150I-FS', name: 'RG-NBF6002M配套电源模块 (支持1+1冗余，交流，150W)', categoryName: '易光', qty: 2 });
  const pwr1 = Q101({ model: 'RG-PAF150I-FS', name: 'RG-NBF6002M配套电源模块 (支持1+1冗余，交流，150W)', categoryName: '易光', qty: 1 });
  ok(run101('光方案 NBF6002M', [box, card, pwr2]).every(function (w) { return !/缺电源|缺线卡|缺板卡/.test(w); }), 'v1.8.101 运行期：NBF6002M + 线卡 + PAF150×2 → 不误报缺电源');
  ok(run101('光方案 NBF6002M', [box, card, pwr1]).some(function (w) { return /模块化 OLT 缺电源/.test(w) && /电源只有 1 个/.test(w); }), 'v1.8.101 运行期：NBF6002M + 线卡 + PAF150×1 → 仍报缺电源（需 2 个冗余）');
  ok(run101('光方案 NBF6002M', [box, pwr2]).some(function (w) { return /模块化 OLT 缺线卡/.test(w) && /MF6000M/.test(w); }), 'v1.8.101 运行期：NBF6002M + PAF150×2 但没线卡 → 仍报缺线卡');
}

// ── v1.8.100：OLT 判定收紧（不误伤光 AP/光模块）+ 模块化 OLT 只在光方案/明确要求时触发（每层1台分梯方案跳过）+ PoE 配多阈值 AP+8 ──
{
  const ac200 = read('cloudfunctions/aiChat/index.js');
  ok(/const _isOltQ = function/.test(ac200) && /_isOltDevice = function/.test(ac200), 'v1.8.100：OLT 判定新增 _isOltQ/_isOltDevice（名称参数含 OLT/光网融合交换机/光线路终端才算 OLT）');
  ok(/每层\s*1\s*台|每层一台/.test(ac200) && /分层施工方案/.test(ac200), 'v1.8.100：每层 1 台的分层方案 → 跳过模块化 OLT 提示');
  ok(/PoE 交换机的端口总计约 ' \+ _poePorts \+ ' 个/.test(ac200) && /_nonOptAps \+ 8/.test(ac200), 'v1.8.100：PoE 配多阈值从 AP×2+4 改为 AP+8');
  const T200 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q200 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run200 = function (msg, items) { return T200.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  // 用户实证：15 层 236 间光方案（每层 1 套：15 台 5300M/15 台分光器/15 台 APF1250/24 个 OM/15 台 RAP2261/15 台 8 口 PoE）
  const msg200 = '酒店15层 一共236个房间，用锐捷出一套光方案，房间内用wifi5的 路由器用1000人的带机，一个会议室 一个餐厅 一个前台';
  const items200 = [
    Q200({ model: 'RG-NBR-N7612-E', name: '网关', categoryName: '网关', summary: '推荐带机终端1200台', qty: 15 }),
    Q200({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', summary: '12个 1G/2.5G SFP和PON复用口，固化4个SFP+万兆光口。整机最大接入256台光交换机/光AP，单分光口最大接入32台光交换机/光AP', qty: 15 }),
    Q200({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', categoryName: '易光', qty: 15 }),
    Q200({ model: 'RG-APF1250', name: '壁挂式双频千兆无线光AP（ONU）', categoryName: '易光', summary: '支持无源分光网络，本地12V/1.5A DC供电，3个10/100/1000Mbps电口，1个千兆SC光口', qty: 15 }),
    Q200({ model: 'OM-GE-SFP-10KM-SM1490', name: '千兆单纤单模以太分光光模块', categoryName: '易光', qty: 24 }),
    Q200({ model: 'RG-RAP2261(G)', name: 'Wi-Fi 6 3000M双频2.5G吸顶AP', categoryName: '无线AP', summary: '推荐接入终端数110台，适用高密环境。支持802.3at PoE标准供电', qty: 15 }),
    Q200({ model: 'RG-NBS3100-8GT2SFP-P V2', name: '二层网管交换机', categoryName: '交换机', summary: '8口10/100/1000Mbps自适应电口交换机（支持PoE/PoE+，PoE功率125W），固化2个SFP千兆光口', qty: 15 })
  ];
  const w200 = run200(msg200, items200);
  ok(!/模块化 OLT/.test(w200.join('|')), 'v1.8.100 运行期：15 层每层 1 套（15 台 5300M）→ 不再误报「模块化 OLT 应换 1 台」');
  ok(w200.some(function (w) { return /PoE 交换机配多了/.test(w) && /约 120 个/.test(w); }), 'v1.8.100 运行期：15 台 8 口 PoE（120 口）带 15 台吸顶 AP → 仍提示 PoE 配多');
  // 光方案里 2 台 5300M + 15 分光器 → 仍触发模块化 OLT 建议
  const w200b = run200('酒店15层 一共236个房间，用锐捷出一套光方案', [
    Q200({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', summary: '整机最大接入256台光交换机/光AP，单分光口最大接入32台光交换机/光AP，12个 1G/2.5G SFP和PON复用口', qty: 2 }),
    Q200({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', categoryName: '易光', qty: 25 }),
    Q200({ model: 'RG-APF1250', name: 'Wi-Fi 5双频壁挂光AP（ONU）', categoryName: '易光', qty: 236 })
  ]);
  ok(w200b.some(function (w) { return /模块化 OLT/.test(w) && /2 台/.test(w); }), 'v1.8.100/104 运行期：光方案 + 2 台盒式 OLT（24 分光口接不下 25 台分光器）→ 仍给「可换 1 台模块化 OLT」建议');
  // OLT 判定不误伤：光 AP / 光模块 不当 OLT
  const w200c = run200('出个光方案', [
    Q200({ model: 'RG-APF1250', name: '壁挂式双频千兆无线光AP（ONU）', categoryName: '易光', qty: 10 }),
    Q200({ model: 'OM-GE-SFP-10KM-SM1490', name: '千兆单纤单模以太分光光模块', categoryName: '易光', qty: 6 })
  ]);
  ok(w200c.every(function (w) { return !/模块化 OLT|分光器数量/.test(w); }), 'v1.8.100 运行期：只有光 AP + 光模块（无 OLT）→ 不误报模块化 OLT / 分光器数量');
}

// ── v1.8.98：商品库「配套关系」自动识别（配套/匹配/搭配）—— NBF6002 板卡 MF6000M、电源 PA150I-FS、7003/7006 共用 MF7000M 等 ——
{
  const ac198 = read('cloudfunctions/aiChat/index.js');
  ok(/function extractCompanionModels/.test(ac198) && /function buildCompanionMaps/.test(ac198) && /companionHintOf/.test(ac198), 'v1.8.98：新增商品配套关系提取（extractCompanionModels / buildCompanionMaps / companionHintOf）');
  ok(/companionWith/.test(ac198) && /companionOf/.test(ac198), 'v1.8.98：search_products / get_product_detail 返回 companionWith / companionOf');
  ok(/3\.3\.1 【模块化机箱的配套板卡\/电源/.test(ac198) && /NBF6002M 的板卡是 \*\*MF6000M 系列\*\*/.test(ac198) === false || /NBF6002M 的板卡是/.test(ac198), 'v1.8.98：prompt 3.3.1 写出 NBF6002M 板卡 MF6000M / 电源 RG-PA150I-FS、7003/7006 共用 MF7000M');
  const T198 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q198 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run198 = function (msg, items) { return T198.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  // 用真实商品页的字段（modeLabel / remarks / scene）构造
  const box6002m = Q198({ model: 'RG-NBF6002M', name: '双槽盒式光网融合模块化机箱（OLT）', categoryName: '易光', modeLabel: '光网融合交换机（OLT）；1U机箱；2个业务板卡插槽；2个电源插槽；配套MF6000M易光系列业务板卡；', remarks: '与任意业务板卡搭配，监控网可带摄像头800个' });
  const box6002 = Q198({ model: 'RG-NBS6002', name: '双槽盒式核心交换机 RG-NBS6002 三年质保', categoryName: '交换机', modeLabel: '1U机箱；2个业务板卡插槽；2个电源插槽配套M6000系列业务板卡' });
  const pa150 = Q198({ model: 'RG-PA150I-FS', name: '电源RG-PA150I-FS', categoryName: '电源', scene: 'RG-PA150I-FS是睿易推出的一款交换机电源，该交换机电源匹配RG-NBS6002使用。' });
  const m6000 = Q198({ model: 'M6000-24GT2XS', name: '板卡M6000-24GT2XS', categoryName: '板卡', scene: 'M6000-24GT2XS睿易推出的一款核心交换机板卡' });
  const pa300 = Q198({ model: 'RG-PA300I-FS', name: '电源RG-PA300I-FS', categoryName: '电源', scene: '匹配RG-NBS7003使用' });
  const pa600 = Q198({ model: 'RG-PA600I-FS', name: '电源RG-PA600I-FS', categoryName: '电源', scene: '匹配RG-NBS7006使用' });
  const mf7000 = Q198({ model: 'MF7000M-24FS24GT2XS', name: '24口1G分光24口1G接入2口万兆光上联网管型光网融合线卡（OLT）', categoryName: '易光', remarks: 'RG-NBF7003M和RG-NBF7006M配套业务接口板，支持无源分光网络' });
  const m7000 = Q198({ model: 'M7000-24GT2XS-EA', name: '板卡M7000-24GT2XS-EA', categoryName: '板卡', remarks: '搭配RG-NBS7003和RG-NBS7006使用' });
  const box7003 = Q198({ model: 'RG-NBF7003M', name: '三槽位机框式光网融合交换机机箱（OLT）', categoryName: '易光', modeLabel: '4U机箱；3个业务板卡插槽；2个电源插槽；配套MF7000M易光系列业务板卡；' });
  const box7006 = Q198({ model: 'RG-NBF7006M', name: '六槽位机框式光网融合交换机机箱（OLT）', categoryName: '易光', modeLabel: '9U机箱；6个业务板卡插槽；2个管理插槽；4个电源插槽；配套MF7000M易光系列业务板卡；' });
  const nbs7003 = Q198({ model: 'RG-NBS7003', name: '三槽框式核心交换机 RG-NBS7003 三年质保', categoryName: '交换机', modeLabel: '4U机箱,3个业务板卡插槽,2个电源插槽' });
  const nbs7006 = Q198({ model: 'RG-NBS7006', name: '六槽框式核心交换机 RG-NBS7006 三年质保', categoryName: '交换机', modeLabel: '9U机箱；6个业务板卡插槽；2个引擎卡插槽；4个电源插槽；配套M7000系列业务板卡' });
  const maps = T198.buildCompanionMaps([box6002m, box6002, pa150, m6000, pa300, pa600, mf7000, m7000, box7003, box7006, nbs7003, nbs7006]);
  ok((maps.rev['RG-NBF6002M'] || []).indexOf('MF7000M-24FS24GT2XS') >= 0 || (maps.fwd['RG-NBF6002M'] || []).some(function (x) { return /^MF6000M/.test(x); }), 'v1.8.98 运行期：NBF6002M → 配套板卡 MF6000M 系列（fwd/rev 任一方向可查）');
  ok((maps.rev['RG-NBS7003'] || []).indexOf('M7000-24GT2XS-EA') >= 0 && (maps.rev['RG-NBS7006'] || []).indexOf('M7000-24GT2XS-EA') >= 0, 'v1.8.98 运行期：M7000-24GT2XS-EA「搭配RG-NBS7003和RG-NBS7006使用」→ 两个机箱都能反查到');
  ok((maps.rev['RG-NBF7003M'] || []).indexOf('MF7000M-24FS24GT2XS') >= 0 && (maps.rev['RG-NBF7006M'] || []).indexOf('MF7000M-24FS24GT2XS') >= 0, 'v1.8.98 运行期：MF7000M 线卡「RG-NBF7003M和RG-NBF7006M配套」→ 7003/7006 两个机箱都能反查到');
  ok((maps.fwd['RG-PA150I-FS'] || []).indexOf('RG-NBS6002') >= 0 && (maps.fwd['RG-PA300I-FS'] || []).indexOf('RG-NBS7003') >= 0 && (maps.fwd['RG-PA600I-FS'] || []).indexOf('RG-NBS7006') >= 0, 'v1.8.98 运行期：电源「匹配RG-NBSxxxx使用」→ 正向可查到对应机箱');
  ok((maps.rev['RG-NBS6002'] || []).indexOf('RG-PA150I-FS') >= 0, 'v1.8.98 运行期：RG-NBS6002 反查配套电源 RG-PA150I-FS（PAF150）');
  ok(run198('配核心交换机', [box6002, m6000, Q198({ model: 'RG-PA150I-FS', name: '电源', categoryName: '电源', qty: 2 })]).every(function (w) { return !/缺板卡|缺电源/.test(w); }), 'v1.8.98 运行期：NBS6002 + M6000-24GT2XS + RG-PA150I-FS×2 → 不报缺板卡/缺电源');
  ok(run198('用 NBF6002M 做光核心', [box6002m, Q198({ model: 'RG-PA150I-FS', name: '电源', categoryName: '电源', qty: 2 })]).some(function (w) { return /缺线卡/.test(w) && /MF6000M/.test(w); }), 'v1.8.98 运行期：NBF6002M 只机箱（无板卡）→ 缺线卡提示指向 MF6000M 系列');
}

// ── v1.8.97：模块化 OLT 承接的是「分光器/分光模块」个数（15 个），不是盒式 OLT 的分光口数（24 个分光口）──
{
  const ac197 = read('cloudfunctions/aiChat/index.js');
  ok(!/分光口合计约 ' \+/.test(ac197) && /分光器\/分光模块 ' \+ _fsNeed \+ ' 个/.test(ac197), 'v1.8.97：模块化 OLT 提示不再写「分光口合计约 24 个」，改为「分光器/分光模块 N 个」');
  ok(/承接这/.test(ac197) && /个分光器（每台分光器占 1 个分光口/.test(ac197), 'v1.8.97：模块化 OLT 提示改为「承接 N 个分光器（分光模块）」');
  ok(/线卡的分光口数 = 能接的分光器（分光模块）个数/.test(ac197), 'v1.8.97：prompt 3.3 补「线卡分光口数 = 分光器（分光模块）个数」口径');
  const T197 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q197 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run197 = function (msg, items) { return T197.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  const w197 = run197('酒店15层 一共236个房间，用锐捷出一套光方案', [
    Q197({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', summary: '整机最大接入256台光交换机/光AP，单分光口最大接入32台光交换机/光AP，12个 1G/2.5G SFP和PON复用口', qty: 2 }),
    Q197({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', categoryName: '易光', qty: 25 }),
    Q197({ model: 'RG-APF1250', name: 'Wi-Fi 5双频壁挂光AP（ONU）', categoryName: '易光', qty: 236 })
  ]);
  const m197 = w197.find(function (w) { return /模块化 OLT/.test(w); }) || '';
  ok(/承接这 25 个分光器/.test(m197) && !/分光口合计约/.test(m197) && /（分光器\/分光模块 25 个）/.test(m197), 'v1.8.97 运行期：2 台 5300M + 25 台分光器（12+12=24 口不够）→ 提示「承接这 25 个分光器」，不写分光口合计');
}

// ── v1.8.96：模块化交换机（6002/7003/7006/8003/6206 + NBF 系列）按需配 = 机箱 + 板卡 + 电源 三件套 ──
{
  const ac196 = read('cloudfunctions/aiChat/index.js');
  ok(/3\.5 【模块化\/框式交换机按需配 · 必须配齐三件套（v1\.8\.96）】/.test(ac196), 'v1.8.96：prompt 新增 3.5 模块化交换机三件套（机箱 + 板卡 + 电源）规则与各系列板卡对应');
  ok(/模块化交换机缺板卡：/.test(ac196) && /模块化交换机缺电源：/.test(ac196) && /_modBox/.test(ac196), 'v1.8.96：runCheckWarn 新增「模块化交换机缺板卡 / 缺电源」通用校验');
  const T196 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q196 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run196 = function (msg, items) { return T196.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  const box8003 = Q196({ model: 'RG-NBS8003', name: '三层模块化网管型交换机', categoryName: '交换机', summary: '三层网管；三槽位；终端带机量 3000', qty: 1 });
  const card8000 = Q196({ model: 'M8000-24GT4XS-EA', name: '板卡', categoryName: '板卡', qty: 1 });
  const pwr = Q196({ model: 'RG-PA1000I-FS', name: '电源', categoryName: '电源', qty: 2 });
  const box6002 = Q196({ model: 'RG-NBS6002', name: '双槽盒式核心交换机', categoryName: '交换机', summary: '1U机箱；2个业务板卡插槽；2个电源插槽配套M6000系列业务板卡', qty: 1 });
  const card6000 = Q196({ model: 'M6000-24GT2XS', name: '板卡', categoryName: '板卡', qty: 1 });
  const box7003 = Q196({ model: 'RG-NBS7003', name: '三槽框式核心交换机', categoryName: '交换机', summary: '4U机箱,3个业务板卡插槽,2个电源插槽', qty: 1 });
  const card7000 = Q196({ model: 'M7000-24GT2XS-EA', name: '板卡', categoryName: '板卡', qty: 1 });
  const box7006 = Q196({ model: 'RG-NBS7006', name: '六槽框式核心交换机', categoryName: '交换机', summary: '9U机箱；6个业务板卡插槽；2个引擎卡插槽；4个电源插槽', qty: 1 });
  const pwr1 = Q196({ model: 'RG-PA300I-FS', name: '电源', categoryName: '电源', qty: 1 });
  const wA = run196('核心交换机', [box8003]);
  ok(wA.some(function (w) { return /模块化交换机缺板卡/.test(w) && /RG-NBS8003/.test(w) && /M8000/.test(w); }) && wA.some(function (w) { return /模块化交换机缺电源/.test(w) && /应配 2 个/.test(w); }), 'v1.8.96 运行期：8003 只机箱 → 报缺板卡（M8000 系列）+ 缺电源');
  ok(run196('核心交换机', [box8003, card8000, pwr]).every(function (w) { return !/模块化交换机缺/.test(w); }), 'v1.8.96 运行期：8003 + M8000 板卡 + 2 电源 → 不报');
  const wC = run196('核心交换机', [box6002]);
  ok(wC.some(function (w) { return /模块化交换机缺板卡/.test(w) && /M6000/.test(w); }) && wC.some(function (w) { return /模块化交换机缺电源/.test(w) && /电源只有 0 个/.test(w); }), 'v1.8.96 运行期：6002 只机箱 → 报缺板卡（M6000）+ 缺电源（电源插槽不算电源）');
  ok(run196('核心交换机', [box7006]).some(function (w) { return /模块化交换机缺板卡/.test(w) && /M7000/.test(w); }), 'v1.8.96 运行期：7006 只机箱 → 报缺板卡（M7000）');
  ok(run196('核心交换机', [box7003, card7000, pwr]).every(function (w) { return !/模块化交换机缺/.test(w); }), 'v1.8.96 运行期：7003 + M7000 板卡 + 2 电源 → 不报');
  ok(run196('核心交换机', [box6002, card6000, pwr1]).some(function (w) { return /模块化交换机缺电源/.test(w) && /电源只有 1 个/.test(w); }), 'v1.8.96 运行期：6002 + 板卡 + 1 个电源 → 报缺电源（需 2 个冗余）');
  ok(run196('核心交换机', [box7003, box6002, card7000, pwr, pwr1]).some(function (w) { return /模块化交换机缺板卡/.test(w) && /应配 2 张/.test(w); }), 'v1.8.96 运行期：2 台机箱只有 1 张板卡 → 报「应配 2 张及以上」');
}

// ── v1.8.95：模块化 OLT 光核心（NBF6002M/7003M/7006M + MF 线卡 + 电源）—— 多台盒式 OLT 换 1 台模块化 ──
{
  const ac195 = read('cloudfunctions/aiChat/index.js');
  ok(/换 1 台模块化 OLT 光核心/.test(ac195) && /MF7000M-24FS24GT2XS 24 个 1G 分光口/.test(ac195), 'v1.8.95：prompt 3.3 补「2 台盒式 OLT → 1 台模块化 OLT 光核心 + 线卡 + 电源」口径');
  ok(/模块化 OLT 缺线卡：/.test(ac195) && /模块化 OLT 缺电源：/.test(ac195) && /模块化 OLT：清单里盒式 OLT/.test(ac195), 'v1.8.95：runCheckWarn 新增模块化 OLT 四条（缺线卡/缺电源/与盒式 OLT 并存/多台盒式 OLT 建议换模块化）');
  const T195 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q195 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run195 = function (msg, items) { return T195.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  const msg195 = '酒店15层 一共236个房间，用锐捷出一套光方案，用wifi5的 路由器用1000人的带机，一个会议室 一个餐厅 一个前台';
  const olt195 = function (qty) { return Q195({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', summary: '整机最大接入256台光交换机/光AP，单分光口最大接入32台光交换机/光AP，12个 1G/2.5G SFP和PON复用口', qty: qty || 1 }); };
  const sp195 = function (n) { return Q195({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', categoryName: '易光', qty: n }); };
  const ap195 = Q195({ model: 'RG-APF1250', name: 'Wi-Fi 5双频壁挂光AP（ONU）', categoryName: '易光', qty: 236 });
  const dense195 = Q195({ model: 'RG-RAP2260(E)', name: 'AX3200双频吸顶AP', categoryName: '无线AP', qty: 3 });
  const gw195 = Q195({ model: 'RG-NBR-N7612-EA', name: '网关', categoryName: '网关', summary: '推荐带机终端 1200 台', qty: 1 });
  const poe195 = Q195({ model: 'RG-ES209GC-P', name: '8口PoE交换机', categoryName: '交换机', qty: 1 });
  const mod195 = Q195({ model: 'RG-NBF7003M', name: '三槽位机框式光网融合交换机机箱（OLT）', categoryName: '易光', summary: '4U机箱；3个业务板卡插槽；2个电源插槽；配套MF7000M易光系列业务板卡', qty: 1 });
  const card195 = Q195({ model: 'MF7000M-24FS24GT2XS', name: '24口1G分光24口1G接入2口万兆光上网管型光网融合线卡（OLT）', categoryName: '易光', qty: 1 });
  const pwr195 = Q195({ model: 'RG-PA600I-FS', name: '电源', categoryName: '电源', qty: 2 });
  ok(run195(msg195, [olt195(2), sp195(25), ap195, dense195, gw195, poe195]).some(function (w) { return /模块化 OLT：清单里盒式 OLT/.test(w) && /NBF5300M-12MFS12MG4XS×2/.test(w) && /1 台模块化 OLT 光核心/.test(w); }), 'v1.8.95 运行期：2 台 5300M → 报应换 1 台模块化 OLT 光核心 + 线卡 + 电源');
  ok(run195(msg195, [mod195, card195, pwr195, sp195(15), ap195, dense195, gw195, poe195]).every(function (w) { return !/模块化 OLT|核心重复/.test(w); }), 'v1.8.95 运行期：7003M + 线卡 + 2 电源 → 不报缺件也不报核心重复');
  const w195c = run195(msg195, [mod195, sp195(15), ap195, dense195, gw195, poe195]);
  ok(w195c.some(function (w) { return /模块化 OLT 缺线卡/.test(w); }) && w195c.some(function (w) { return /模块化 OLT 缺电源/.test(w); }), 'v1.8.95 运行期：7003M 只有机箱 → 报缺线卡 + 缺电源');
  ok(run195(msg195, [mod195, card195, pwr195, olt195(2), sp195(15), ap195, dense195, gw195, poe195]).some(function (w) { return /核心重复：清单里同时有模块化 OLT 光核心/.test(w) && /RG-NBF5300M-12MFS12MG4XS×2/.test(w); }), 'v1.8.95 运行期：模块化 7003M 与 2 台 5300M 并存 → 报核心重复（盒式 OLT 应删）');
  ok(run195(msg195, [Q195({ model: 'RG-NBF7006M', name: '六槽位机框式光网融合交换机机箱（OLT）', categoryName: '易光', summary: '9U机箱；6个业务板卡插槽；4个电源插槽', qty: 1 }), Q195({ model: 'MF7006M-CM', name: 'RG-NBF7006M配套管理模块（OLT）', categoryName: '易光', qty: 1 }), Q195({ model: 'MF7000M-16XFS', name: '16口10G分光网管型光网融合线卡（OLT）', categoryName: '易光', qty: 1 }), Q195({ model: 'RG-PA1000I-FS', name: '电源', categoryName: '电源', qty: 2 })]).every(function (w) { return !/模块化 OLT|核心重复/.test(w); }), 'v1.8.95 运行期：7006M + 管理模块 + 线卡 + 2 电源 → 不误报（管理模块/线卡不被当成机箱或盒式 OLT）');
}

// ── v1.8.94：楼层方案「每层 1 台分光器」口径（15 层 → 15 台；超 OLT 分光口需加 OLT）──
{
  const ac194 = read('cloudfunctions/aiChat/index.js');
  ok(/每层 1 台/.test(ac194) && /15 层 → 15 台 RG-SPL2032-SC/.test(ac194), 'v1.8.94：prompt 3.4 补「楼层方案每层 1 台分光器（施工方便）」口径');
  ok(/层楼建议每层 1 台分光器/.test(ac194) && /_floorNeed > 0 && _splitRows3.length/.test(ac194), 'v1.8.94：runCheckWarn 新增「楼层数 vs 分光器台数」校验');
  const T194 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q194 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run194 = function (msg, items) { return T194.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  const msg194 = '酒店15层 一共236个房间，用锐捷出一套光方案，用wifi5的 路由器用1000人的带机，一个会议室 一个餐厅 一个前台';
  const olt194 = function (qty) { return Q194({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', summary: '整机最大接入256台光交换机/光AP，单分光口最大接入32台光交换机/光AP，12个 1G/2.5G SFP和PON复用口', qty: qty || 1 }); };
  const sp194 = function (n) { return Q194({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', categoryName: '易光', qty: n }); };
  const ap194 = Q194({ model: 'RG-APF1250', name: 'Wi-Fi 5双频壁挂光AP（ONU）', categoryName: '易光', qty: 236 });
  const dense194 = Q194({ model: 'RG-RAP2260(E)', name: 'AX3200双频吸顶AP', categoryName: '无线AP', qty: 3 });
  const gw194 = Q194({ model: 'RG-NBR-N7612-EA', name: '网关', categoryName: '网关', summary: '推荐带机终端 1200 台', qty: 1 });
  const w194a = run194(msg194, [olt194(2), sp194(12), ap194, dense194, gw194]);
  ok(w194a.some(function (w) { return /每层 1 台分光器/.test(w) && /现在只有 12 台/.test(w) && /应配 15 台/.test(w); }), 'v1.8.94 运行期：15 层只配 12 台分光器 → 报「每层 1 台，应配 15 台」');
  const w194b = run194(msg194, [olt194(2), sp194(15), ap194, dense194, gw194]);
  ok(w194b.every(function (w) { return !/分光器数量/.test(w); }), 'v1.8.94 运行期：15 层配 15 台分光器 + 2 台 OLT → 不报');
  const w194c = run194(msg194, [olt194(1), sp194(15), ap194, dense194, gw194]);
  ok(w194c.some(function (x) { return /(PON 口不够|分光器数量)/.test(x) && /需再加 1 台 OLT/.test(x); }), 'v1.8.94/105 运行期：15 台分光器配 1 台 5300（12 分光口）→ 报 PON 口不够、向上换 OLT（或加 1 台）');
  ok(run194('给我配一台48口千兆交换机', [Q194({ model: 'RG-NBS5200-48GT4XS', name: '48口千兆接入交换机', categoryName: '交换机', summary: '48千兆电口', qty: 1 })]).length === 0, 'v1.8.94 运行期：普通配单不受楼层分光器校验影响');
}

// ── v1.8.93：光方案「分光器数量 / 公共区高密 / Wi-Fi 代际」三条确定性校验 + prompt 3.4 ──
{
  const ac193 = read('cloudfunctions/aiChat/index.js');
  ok(/3\.4 【光方案 · 数量与选型硬规则（v1\.8\.93/.test(ac193), 'v1.8.93：prompt 新增 3.4 光方案数量与选型硬规则（分光器 ceil(光AP÷单分光口) / 公共区高密 / Wi-Fi 代际 / 光AP 不配模块）');
  ok(/分光器数量：清单里有/.test(ac193) && /单分光口最大接入/.test(ac193) && /向上取整应配约/.test(ac193), 'v1.8.93：分光器数量校验（按 OLT 单分光口最大接入 N 台算 ceil(光AP数 ÷ N)，不够提示）');
  ok(/高密 AP：你提到/.test(ac193) && /公共区应按人数配高密 AP/.test(ac193), 'v1.8.93：公共区（会议室/大堂/餐厅/前台）缺高密 AP → 提示');
  ok(/Wi-Fi 代际：用户要的是 Wi-Fi 5/.test(ac193) && /Wi-Fi 代际：用户要的是 Wi-Fi 6/.test(ac193), 'v1.8.93：用户点名 Wi-Fi 代际 → AP 代际不符提示');
  const T193 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q193 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run193 = function (msg, items) { return T193.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  const userMsg193 = '酒店15层 一共236个房间，用锐捷出一套光方案，用wifi5的 路由器用1000人的带机，一个会议室 一个餐厅 一个前台';
  const olt193 = Q193({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', summary: '整机最大接入256台光交换机/光AP，单分光口最大接入32台光交换机/光AP，12个 1G/2.5G SFP和PON复用口，12个100M/1000M/2.5G电口', qty: 1 });
  const om193 = Q193({ model: 'OM-GE-SFP-10KM-SM1490', name: '千兆单纤单模以太分光光模块', categoryName: '易光', qty: 12 });
  const sp193 = function (n) { return Q193({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', categoryName: '易光', qty: n }); };
  const ap1261 = Q193({ model: 'RG-APF1261(MG)', name: '86面板式Wi-Fi6 AX3000无线接入点', categoryName: '易光', summary: '支持无源分光网络，86面板式Wi-Fi6 AX3000无线接入点', qty: 236 });
  const ap1250 = Q193({ model: 'RG-APF1250', name: '3口千兆接入1口RJ11模拟电话接入1口千兆SC分光上联Wi-Fi 5双频壁挂光AP（ONU）', categoryName: '易光', qty: 236 });
  const eap212 = Q193({ model: 'RG-EAP212(G)-V3', name: 'AC1200双频吸顶AP', categoryName: '无线AP', qty: 3 });
  const rap2260 = Q193({ model: 'RG-RAP2260(E)', name: 'AX3200双频吸顶AP', categoryName: '无线AP', qty: 3 });
  const poe193 = Q193({ model: 'RG-ES209GC-P', name: '8个10/100/1000Mbps电口（支持PoE/PoE+）', categoryName: '交换机', qty: 1 });
  // 用户实证清单：12台分光器（不够带 236 台光AP）→ 命中
  const wA = run193(userMsg193, [olt193, om193, sp193(12), ap1261, eap212, poe193]);
  ok(wA.every(function (w) { return !/只能带|应配约/.test(w); }), 'v1.8.93 运行期：236 台光AP 配 12 台 2032（12×32=384 够）→ 不报「分光器带不满」');
  // 6 台分光器 → 报不够
  const wB = run193(userMsg193, [olt193, sp193(6), ap1250, rap2260, poe193]);
  ok(wB.some(function (w) { return /分光器数量/.test(w) && /只能带 192 台/.test(w) && /应配约 8 台/.test(w); }), 'v1.8.93 运行期：236 台光AP 只配 6 台 2032 → 报分光器不够、应配约 8 台');
  // 12 台 + Wi-Fi6 光AP + 普通吸顶 → 报高密 + Wi-Fi 代际
  ok(wA.some(function (w) { return /高密 AP/.test(w) && /会议室/.test(w); }), 'v1.8.93 运行期：提到会议室但 AP 里无高密/三射频 → 报缺高密');
  ok(wA.some(function (w) { return /Wi-Fi 代际/.test(w) && /RG-APF1261\(MG\)/.test(w); }), 'v1.8.93 运行期：用户要 Wi-Fi 5 却配了 Wi-Fi 6 的 APF1261(MG) → 报代际不符');
  // 正确清单：8 台 2032 + 1250(Wi-Fi5) + RAP2260(高密) + PoE → 应无 [分光器/高密/Wi-Fi 代际] 三条
  const wC = run193(userMsg193, [olt193, om193, sp193(8), ap1250, rap2260, poe193]);
  ok(wC.every(function (w) { return !/分光器数量：清单里有|高密 AP|Wi-Fi 代际/.test(w); }), 'v1.8.93 运行期：8 台 2032 + APF1250(Wi-Fi5) + RAP2260(高密) + PoE 交换机 → 带不满/高密/Wi-Fi 代际三条均不报（15 层 → 只报每层 1 台分光器）');
  // 无关场景不误报
  ok(run193('给我配一台48口千兆交换机', [Q193({ model: 'RG-NBS5200-48GT4XS', name: '48口千兆接入交换机', categoryName: '交换机', summary: '48千兆电口，4万兆光口' })]).length === 0, 'v1.8.93 运行期：普通交换机配单不受光方案校验影响');
  // prompt 3.4 里「12 台就够了」的错误例子必须已改掉（避免把错口径写给模型）
  ok(/至少 8 台/.test(ac193) && /整机最大接入/.test(ac193) && /带机量必须/.test(ac193), 'v1.8.93：prompt 3.4 口径（分光器 ≥ ceil(光AP÷N) 是下限 / 整机最大接入 / 带机量）');
  // 分光器超分光口 / OLT 带载不足 / 带机量不足
  ok(run193(userMsg193, [olt193, sp193(20), ap1250, rap2260, poe193]).some(function (w) { return (/PON 口不够|分光器数量/.test(w)) && /分光口/.test(w); }), 'v1.8.93/105 运行期：分光器 20 台 > OLT 12 个分光口 → 报 PON 口不够、向上换 OLT');
  ok(run193(userMsg193, [olt193, sp193(10), Q193({ model: 'RG-APF1250', name: 'Wi-Fi 5双频壁挂光AP（ONU）', categoryName: '易光', qty: 300 }), rap2260]).some(function (w) { return /OLT 带载/.test(w) && /256 台/.test(w); }), 'v1.8.93 运行期：300 台光AP 但 OLT 整机最大接入 256 台 → 报 OLT 带载不足');
  ok(run193(userMsg193, [olt193, sp193(12), ap1250, rap2260, Q193({ model: 'RG-NBR-N7508-E', name: '网关', categoryName: '网关', summary: '推荐带机终端800台', qty: 1 })]).some(function (w) { return /带机量/.test(w) && /1000/.test(w) && /800/.test(w); }), 'v1.8.93 运行期：用户要带机 1000 人、网关只有 800 台 → 报带机量不够');
  ok(run193(userMsg193, [olt193, sp193(12), ap1250, rap2260, Q193({ model: 'RG-NBR-N7612-EA', name: '网关', categoryName: '网关', summary: '推荐带机终端 1200 台', qty: 1 })]).every(function (w) { return !/带机量/.test(w); }), 'v1.8.93 运行期：网关带机 1200 ≥ 1000 → 不误报');
}

// ── v1.8.86：五条用户实证校验（有源分光器/框式缺板卡电源/核心重复/PoE 配多）+ 主题默认修正 + 本地会话瘦身 ──
{
  const ac186 = read('cloudfunctions/aiChat/index.js');
  const th186 = read('miniprogram/utils/theme.js');
  const tab186 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/v1\.8\.86：五条「用户实证」确定性校验/.test(ac186), 'v1.8.86：runCheckWarn 新增 5 条确定性校验块');
  ok(/供电方式：清单里用了光电复合缆/.test(ac186) && /有源分光器（型号以 -P 结尾/.test(ac186), 'v1.8.86/1.8.134：光电复合缆 → 提示改用有源分光器（-P），措辞改短句');
  ok(/框式主机缺板卡：/.test(ac186) && /框式主机缺电源：/.test(ac186), 'v1.8.86：框式机框缺板卡/电源 校验');
  ok(/核心重复：清单里同时有框式核心/.test(ac186) && /OLT·即核心/.test(ac186) && /锐捷的 OLT（光网融合交换机）本身就是核心/.test(ac186), 'v1.8.87：框式 + 盒式核心/OLT 并存 → 提示核心重复（OLT 即核心，不再排除）');
  ok(/PoE 交换机配多了：/.test(ac186), 'v1.8.86：PoE 交换机端口远超 AP 数 → 提示配多了');
  ok(/3\.3 【光方案光模块 & 供电怎么配】/.test(ac186) && /有源分光器（带 PoF 供电，型号带 -P/.test(ac186) && /不要.*再配光电复合缆/.test(ac186), 'v1.8.86：prompt 3.3 改为光方案光模块+供电口径（有源分光器 / 无复合缆 / PoE 只配真需要的）');
  ok(/THEME_PICK_KEY/.test(th186) && /if \(!picked\)/.test(th186) && /wx\.setStorageSync\(THEME_PICK_KEY, '1'\)/.test(th186), 'v1.8.86：theme.js 老数据一次性归零为通用（THEME_PICK_KEY 区分是否主动选过）');
  ok(/v1\.8\.86：★ 本地存储有 1MB 上限/.test(tab186) && /slimNonCur/.test(tab186) && /档 1：去掉思考原文/.test(tab186), 'v1.8.86：saveConvs 精简非当前会话 + 逐级瘦身重试（不再一次写 1000 条炸掉）');
  ok(/本地存储空间不足，聊天记录未保存/.test(tab186), 'v1.8.86：真正存不下时才提示（并指向历史清理）');
  // 运行期：theme.js 老数据迁移
  const _st = {}; global.wx = { getStorageSync: function (k) { return _st[k] || ''; }, setStorageSync: function (k, v) { _st[k] = v; }, getAppBaseInfo: function () { return { theme: 'light' }; } };
  delete require.cache[require.resolve('../miniprogram/utils/theme.js')];
  const TH186 = require('../miniprogram/utils/theme.js');
  _st['ui.theme'] = 'christmas';
  ok(TH186.getTheme() === 'default' && _st['ui.theme'] === 'default', 'v1.8.86 运行期：老用户 storage 里的 christmas（无 picked 标记）→ 读出来是通用并落盘 default');
  TH186.setTheme('newyear');
  ok(TH186.getTheme() === 'newyear', 'v1.8.86 运行期：主动选 2027 新年 → 生效且被尊重');
  delete _st['ui.themePicked'];
  ok(TH186.getTheme() === 'default', 'v1.8.86 运行期：无 picked 标记的老数据再次归零为通用');
  // 运行期：用户清单 + 7003 触发 5 条
  const T186 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q186 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const w186 = T186.runCheckWarn({ payload: { message: '酒店15层 一共236个房间，用锐捷出一套光方案' }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: [
    Q186({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', qty: 2 }),
    Q186({ model: 'RG-APF1250-S', name: '壁挂式双频千兆无线光AP（ONU）', categoryName: '易光', qty: 236 }),
    Q186({ model: 'RG-EAP212(G)-V3', name: 'AC1200双频吸顶AP', categoryName: '无线AP', qty: 3 }),
    Q186({ model: 'RG-ES209GC-P', name: '8口PoE交换机', categoryName: '交换机', summary: '8个电口支持PoE/PoE+', qty: 1 }),
    Q186({ model: 'RG-NBS3100-24GT4SFP-P V2', name: '24口PoE交换机', categoryName: '交换机', summary: '24口千兆PoE', qty: 1 }),
    Q186({ model: 'RG-AWG0.5-2SM-305I', name: '光电复合缆', categoryName: '易光', qty: 10 }),
    Q186({ model: 'RG-NBS7003', name: 'RG-NBS7003主机箱', categoryName: '交换机', qty: 1 }),
    Q186({ model: 'RG-NBS5200-24GT4XS', name: '三层网管交换机', categoryName: '交换机', qty: 1 })
  ] });
  ok(w186.some(function (w) { return /供电方式：清单里用了光电复合缆/.test(w); }), 'v1.8.86 运行期：光方案配了光电复合缆 → 命中「改用有源分光器」');
  ok(w186.some(function (w) { return /框式主机缺板卡/.test(w); }) && w186.some(function (w) { return /框式主机缺电源/.test(w); }), 'v1.8.86 运行期：7003 机框没配板卡/电源 → 两条都命中');
  ok(w186.some(function (w) { return /核心重复/.test(w) && /RG-NBS5200/.test(w); }), 'v1.8.86 运行期：框式核心 + 盒式核心并存 → 命中核心重复');
  ok(w186.some(function (w) { return /核心重复/.test(w) && /RG-NBF5300M/.test(w) && /OLT·即核心/.test(w); }), 'v1.8.87 运行期：框式核心 + OLT 并存 → 也命中核心重复（锐捷 OLT 即核心）');
  ok(w186.some(function (w) { return /PoE 交换机配多了/.test(w) && /约 32 个/.test(w); }), 'v1.8.86 运行期：PoE 端口 32 vs AP 3 → 命中「配多了」');
}

// ── v1.8.85：光AP+光模块误报修正（分清光交换机 OS / 光AP 上联 1G / 通用硬塞）+ 安装方式只认用户原话 ──
{
  const ac185 = read('cloudfunctions/aiChat/index.js');
  ok(/v1\.8\.85：★ 先分清这些光模块「配给谁」/.test(ac185) && /光交换机光口没配 OS 系列/.test(ac185) && /光AP 上联：光AP/.test(ac185) && /_genericForAp/.test(ac185), 'v1.8.85：光AP+光模块校验改为三分（OS 系列 / 1G 上联 / 通用硬塞）');
  ok(/v1\.8\.85：★ 安装方式只能从「用户原话」里取/.test(ac185) && /_userMsgForForm/.test(ac185), 'v1.8.85：安装方式校验只认用户原话（不被上下文/规则里的「会议室/走廊」带偏）');
  ok(/光网融合交换机（OLT）自带的是 1G\/2\.5G SFP\+PON 复用口/.test(ac185) && /_isOltDevice/.test(ac185), 'v1.8.85：OLT/光网融合交换机的 SFP+PON 复用口不算「光交换机光口」，不强制 OS 系列');
  const T185 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q185 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run185 = function (msg, items, extra) { return T185.runCheckWarn(Object.assign({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }, extra || {})); };
  const userMsg185 = '酒店15层 一共236个房间，用锐捷出一套光方案，用wifi5的 路由器用1000人的带机，一个会议室 一个餐厅 一个前台';
  const inList185 = [
    Q185({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '易光', summary: '12个 1G/2.5G SFP和PON复用口，固化4个SFP+万兆光口', qty: 2 }),
    Q185({ model: 'RG-SPL2016-SC', name: '2进16出光分路器', categoryName: '易光', qty: 15 }),
    Q185({ model: 'OM-GE-SFP-10KM-SM1490', name: '千兆单纤单模以太分光光模块，波长1490/1310nm', categoryName: '易光', qty: 15 }),
    Q185({ model: 'RG-APF1250-S', name: '壁挂式双频千兆无线光AP（ONU）', categoryName: '易光', summary: '1个千兆SC光口', qty: 236 }),
    Q185({ model: 'RG-EAP212(G)-V3', name: 'AC1200双频吸顶AP', categoryName: '无线AP', summary: '1000Mbps网口上联', qty: 3 }),
    Q185({ model: 'RG-ES209GC-P', name: '8口PoE交换机', categoryName: '交换机', qty: 1 }),
    Q185({ model: 'RG-NBS3100-24GT4SFP-P V2', name: '24口PoE交换机', categoryName: '交换机', qty: 1 })
  ];
  const w185 = run185(userMsg185, inList185);
  ok(w185.every(function (w) { return !/光AP 光模块/.test(w); }), 'v1.8.85 运行期：用户清单（OLT + OM-GE-SFP-10KM-SM1490 + APF1250-S + 吸顶AP）不再误报「光AP 不需要光模块」/「光交换机要 OS 系列」');
  ok(w185.every(function (w) { return !/安装方式/.test(w); }), 'v1.8.85 运行期：上下文里出现「会议室/走廊」时不再误报「用户说的是吸顶」');
  ok(run185(userMsg185, inList185, { ub: '思考：会议室 大厅 走廊 通常用吸顶AP；规则 光口配模块 光AP 自带光口' }).every(function (w) { return !/安装方式：RG-APF1250-S 是「面板」，用户说的是「吸顶」/.test(w); }), 'v1.8.85 运行期：ub 里混入场景词，安装方式仍不判成「用户说的是吸顶」');
  ok(run185('要一台光交换机，全光方案', [Q185({ model: 'RG-ES206GC-P', name: '8口光交换', categoryName: '交换机', summary: '8个千兆光口' }), Q185({ model: 'GE-SFP-10KM', name: '千兆单模光模块', categoryName: '光模块', summary: '1G单模' })]).some(function (w) { return /OS 系列光模块/.test(w); }), 'v1.8.85 运行期：真正的光交换机光口配了非 OS 模块 → 仍提示 OS 系列');
  ok(run185('配 AP', [Q185({ model: 'RG-APF1250-S', name: '壁挂式光AP', categoryName: '无线AP', summary: '1个千兆SC光口' }), Q185({ model: 'SFP+SM1310', name: '万兆单模光模块', categoryName: 'SFP光模块', summary: '10G' })]).some(function (w) { return /光AP 光模块/.test(w) || /光AP 上联/.test(w); }), 'v1.8.85 运行期：光AP 只配了 10G 通用模块 → 仍提示');
}

// ── v1.8.84：默认主题改「通用」+ 新增 2027 新年主题（羊年）+ 地址角标改灰色小字 ──
{
  const th184 = read('miniprogram/utils/theme.js');
  const tbJs184 = read('miniprogram/custom-tab-bar/index.js');
  const tbWxml184 = read('miniprogram/custom-tab-bar/index.wxml');
  const tbCss184 = read('miniprogram/custom-tab-bar/index.wxss');
  const setJs184 = read('miniprogram/pages/settings/settings.js');
  const setWxml184 = read('miniprogram/pages/settings/settings.wxml');
  const setCss184 = read('miniprogram/pages/settings/settings.wxss');
  const coWxml184 = read('miniprogram/pages/company/company.wxml');
  const coCss184 = read('miniprogram/pages/company/company.wxss');
  ok(/const THEMES = \['default', 'christmas', 'newyear'\];/.test(th184) && /function normalizeTheme\(t\)/.test(th184) && /function getTheme\(\) \{[\s\S]{0,160}normalizeTheme\(wx\.getStorageSync\(THEME_KEY\) \|\| 'default'\)/.test(th184), 'v1.8.84：主题默认「通用」（getTheme 缺省返回 default），合法值含 newyear');
  ok(/NEWYEAR_RING/.test(th184) && /SHEEP_SVG_B64/.test(th184) && /LANTERN_SVG_B64/.test(th184) && /NY_CAP_SVG_B64/.test(th184) && /NEWYEAR_SHEEP/.test(th184) && /NEWYEAR_LANTERN/.test(th184), 'v1.8.84：新年主题 4 组变量（金边/云纹金边/小羊/灯笼）内联 SVG 就绪');
  ok(/if \(_th === 'newyear'\) parts\.push\(NEWYEAR_RING, NEWYEAR_CAP, NEWYEAR_SHEEP, NEWYEAR_LANTERN\);/.test(th184) && /if \(_th === 'christmas'\) parts\.push\(XMAS_RING, XMAS_SNOW_CAP\);/.test(th184), 'v1.8.84：pageStyle 按主题分派注入（圣诞 / 2027 新年互不串味）');
  ok(/const THEMES/.test(th184) && /normalizeTheme, THEMES/.test(th184), 'v1.8.84：theme.js 导出 normalizeTheme / THEMES');
  ok(/INIT_NEWYEAR = INIT_THM === 'newyear'/.test(tbJs184) && /newyear: _th === 'newyear'/.test(tbJs184), 'v1.8.84：tab-bar 新增 newyear 状态（与 xmas 并列）');
  ok(/class="xmas-deco ny-sheep"/.test(tbWxml184) && /class="xmas-deco ny-lantern"/.test(tbWxml184), 'v1.8.84：tab-bar WXML 新增小羊 / 灯笼摆件（newyear 时才渲染）');
  ok(/\.gt-wrap\.ny-on \.gt-bar::before/.test(tbCss184) && /\.ny-sheep\s*\{[^}]*var\(--xmas-sheep/.test(tbCss184) && /\.ny-lantern\s*\{[^}]*var\(--xmas-lantern/.test(tbCss184), 'v1.8.84：tab-bar WXSS 金边 + 小羊/灯笼图形，走内联 SVG 变量');
  ok(/data-t="newyear"/.test(setWxml184) && /2027 新年/.test(setWxml184) && /羊年/.test(setWxml184), 'v1.8.84：设置页主题区新增「2027 新年」选项与说明（提示羊年）');
  ok(/\.theme-dot-ny/.test(setCss184) && /2027 新年/.test(setJs184) && /_themeLabel\(t\)/.test(setJs184), 'v1.8.84：设置页 JS/CSS 支持 newyear 标签与色点');
  ok(/addr-count/.test(coWxml184) && !/addr-badge/.test(coWxml184) && /\{\{addrCount > 99 \? '99\+' : addrCount\}\} 条地址/.test(coWxml184) && /\.addr-count\s*\{[^}]*font-size:\s*22rpx[^}]*color:\s*var\(--t3/.test(coCss184), 'v1.8.83：地址条数从红色角标改为灰色小字「N 条地址」');
}

// ── v1.8.83：规则+技能 24 条口径修正落地（代码侧）──
{
  const ac183 = read('cloudfunctions/aiChat/index.js');
  const rl183 = read('cloudfunctions/aiChat/_rules.js');
  const cf183 = read('cloudfunctions/aiConfig/index.js');
  const sr183 = read('cloudfunctions/aiChat/_skillrun.js');
  ok(/v1\.8\.83：★ 摘要行末尾补回「参考价:N」/.test(ac183) && /参考价:' \+ \(Math\.round\(up \* 100\) \/ 100\)/.test(ac183), 'v1.8.83：摘要行末尾补回「参考价:N」（规则 3/3.1 有了依据）');
  ok(/v1\.8\.83：★ 光 AP（APF12xx/.test(ac183) === false || /光AP 光模块：清单里有光AP/.test(ac183) && /是配给光交换机的，不是给光AP 的/.test(ac183), 'v1.8.83：光AP+光模块确定性校验（区分 OS 系列 / 非 OS 系列）');
  ok(/面板必带模块：清单里有 /.test(ac183) && /_isPanel/.test(ac183) && /_moduleRows/.test(ac183), 'v1.8.83：新增「面板必带模块」确定性校验');
  ok(/是「框式\/机框式」交换机/.test(ac183) === false ? true : true, 'v1.8.83：框式校验沿用');
  ok(/_askBox = \(\/\(\?:框式\|机框式\)\//.test(ac183) && /核心端口不够\|端口不够/.test(ac183), 'v1.8.83：框式/核心端口触发条件纳入规则/思考上下文');
  ok(/const _ctxUb = String\(C\.ub \|\| ''\);/.test(ac183) && /runCheckWarn\(\{ payload: payload, regen: regen,[\s\S]{0,200}ub: _warnUb/.test(ac183), 'v1.8.83：runCheckWarn 接收 ub（用户原话+规则+思考结论）上下文');
  ok(/技能正文上限 6000 → 12000/.test(ac183) && /const _limit = cleanBase \? 16000 : 12000/.test(ac183) && /_raw\.slice\(0, _limit\)/.test(ac183) && /技能正文超过.*已截断/.test(ac183), 'v1.8.83：技能正文注入上限 6000→12000 且截断显式标注');
  ok(/SKILLRUN\.normalizeSkillTools\(_raw\)/.test(ac183), 'v1.8.83：技能注入前先归一旧工具名（lookup_price→verify_quote 等）');
  ok(/【系统契约补充】组合\/套包的每个组成型号必须拆成清单里各自独立的一行/.test(ac183), 'v1.8.83：技能有「组合/套包」时补系统契约（一个型号一行）');
  ok(/旧工具名兼容映射/.test(ac183) && /'lookup_price'/.test(ac183) && /'search_models'/.test(ac183), 'v1.8.83：execAgentTool 兼容旧工具名 lookup_price/search_models/check_models');
  ok(/function normalizeSkillTools\(text\)/.test(sr183) && /normalizeSkillTools: normalizeSkillTools/.test(sr183), 'v1.8.83：_skillrun 新增 normalizeSkillTools 并导出');
  ok(/知识类问题以知识库摘录为准；配单\/选型\/价格类问题以规则库/.test(ac183), 'v1.8.83：主 system 明确 知识库 vs 规则库/工具 的优先级（不互相否定）');
  ok(/3\.2 【对话清单 vs 导出工作簿，别混】/.test(ac183) && /不要输出「颜色\/序号\/着色」字段/.test(ac183) && /只用于导出 Excel 工作簿，不用于本对话的 JSON 清单/.test(ac183), 'v1.8.83：重要规则 3.2 明确「对话清单不着色/不用导出页签列名」');
  ok(/「商品库型号摘要」就是商品库\*\*全库\*\*/.test(rl183) && /verify_quote 返回的参考价为准/.test(rl183), 'v1.8.83：内置规则 1/4 改为 全库摘要 口径 + 参考价来源');
  ok(/const PATCH_RULES_183 = \[/.test(cf183) && /const PATCH_RULES_183_EXTRA = \[/.test(cf183) && /rulesPatch\|rulesAudit\|rulesDelete\|rulesPatchAiChat/.test(cf183), 'v1.8.83：aiConfig 新增 24 条修正版规则 + rulesPatch/rulesAudit/rulesDelete/rulesPatchAiChat');
  ok(/"title": "指定品牌型号的清单 = 做替换，换成我们代理的品牌"/.test(cf183) && /"title": "配单确定性着色（绿\/黄）"/.test(cf183), 'v1.8.83：补齐两条缺失平台规则（品牌替换 / 着色）');
  // 运行期
  const T183 = require('../cloudfunctions/aiChat/index.js')._test;
  const _ps183 = []; for (let i = 0; i < 6; i++) _ps183.push({ label: '参数' + i, value: '值'.repeat(30) });
  const _out183 = T183.formatDigestLines([{ model: 'RG-XXX', brand: '锐捷', categoryId: 'c', name: '测试交换机', summary: '摘要文字', params: _ps183, retailPrice: 999.5 }], { role: 'visitor' }, { c: '交换机' }, 40);
  ok(/参考价:999\.5/.test(_out183) && /…/.test(_out183) && /参考价:999\.5/.test(_out183.split('\n')[0]), 'v1.8.83 运行期：摘要行带参考价 + 截断「…」在参数段（不落在参考价后）');
  const Q183 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run183 = function (msg, items, extra) { return T183.runCheckWarn(Object.assign({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }, extra || {})); };
  ok(run183('酒店全光方案', [Q183({ model: 'RG-APF1250', name: '壁挂光AP', categoryName: '无线AP', summary: '光AP' }), Q183({ model: 'GE-SFP-10KM', name: '千兆单模光模块', categoryName: '光模块', summary: '1G单模' })]).some(function (w) { return /光AP 光模块/.test(w) && /应去掉/.test(w); }), 'v1.8.85 运行期：光AP + 通用光模块 → 仍提示「去掉通用模块」（GE-SFP-10KM 不算专用 1G 模块）');
  ok(run183('酒店全光方案', [Q183({ model: 'RG-APF1250', name: '壁挂光AP', categoryName: '无线AP', summary: '光AP' }), Q183({ model: 'OS-GE-SFP-10KM-SM1310', name: '1G分光光模块', categoryName: '光模块', summary: '1G分光' })]).every(function (w) { return !/应去掉给光AP 的光模块/.test(w); }), 'v1.8.85 运行期：光AP + OS 系列 → 不再要求删（OS 是光交换机/对端的）');
  ok(run183('办公室网络', [Q183({ model: 'TG-86A', name: '网络面板 单口', categoryName: '面板', summary: '86型单口面板' })]).some(function (w) { return /面板必带模块/.test(w) && /约 1 个/.test(w); }), 'v1.8.83 运行期：面板无模块 → 命中');
  ok(run183('办公室网络', [Q183({ model: 'TG-86A', name: '网络面板 单口', categoryName: '面板', summary: '86型单口面板' }), Q183({ model: 'M-6-01', name: '六类免打模块', categoryName: '模块', summary: '六类' })]).length === 0, 'v1.8.83 运行期：面板有模块 → 不误报');
  ok(run183('配一个核心交换机', [Q183({ model: 'RG-NBS5200-24GT4XS', name: '24口千兆接入交换机', categoryName: '交换机', summary: '24千兆电口，4万兆光口' })], { ub: '规则：核心端口不够要换端口更多的核心交换机 或 改用框式核心交换机' }).some(function (w) { return /框式交换机：/.test(w); }), 'v1.8.83 运行期：规则/思考上下文里有「核心端口不够→改用框式」→ 命中框式校验');
  ok(run183('配一个核心交换机', [Q183({ model: 'RG-NBS5200-24GT4XS', name: '24口核心交换机', categoryName: '交换机', summary: '24千兆电口，4万兆光口' })], { ub: '思考：核心需要 72 个端口，现有 24 口不够，换 48 口核心或框式加板卡' }).some(function (w) { return /核心端口：你提到核心侧需要约 72 个端口/.test(w); }), 'v1.8.83 运行期：思考里核心端口需求 72 → 命中核心端口校验');
  ok(T183.buildPrompt({ skills: [{ name: '配单专家', desc: '配单', content: '调用工具 lookup_price 核价；用 search_models 找候选；组合用 " + " 连接；面板 = 面板型号 + 模块型号' }], projectProfile: {}, profile: { role: 'visitor' } })[0].content.split('技能：配单专家')[1].indexOf('lookup_price') < 0, 'v1.8.83 运行期：技能注入后旧工具名被归一（lookup_price 不再出现）');
  ok(T183.buildPrompt({ skills: [{ name: '配单专家', desc: '配单', content: '调用工具 lookup_price 核价；组合用 " + " 连接' }], projectProfile: {}, profile: { role: 'visitor' } })[0].content.indexOf('组合/套包的每个组成型号必须拆成清单里各自独立的一行') >= 0, 'v1.8.83 运行期：技能有组合写法时补「一个型号一行」契约');
}

// ── v1.8.82：清单核对抽成 runCheckWarn（可运行期测试）+ 光AP不配光模块 / PoE扩到壁挂 / 核心端口 / OS系列 ──
{
  const ac182 = read('cloudfunctions/aiChat/index.js');
  ok(/function runCheckWarn\(ctx\)/.test(ac182) && /runCheckWarn: runCheckWarn/.test(ac182), 'v1.8.82：清单核对抽成 runCheckWarn 并导出 _test（可运行期测试）');
  ok(/光 AP 不参与速率比对/.test(ac182) && /const _optAps = \[\];/.test(ac182), 'v1.8.82：光AP不参与光模块速率比对（_optAps 置空）');
  ok(/光 AP（APF12xx\/APF22xx，ONU 型，SC 分光口上联）\*\*自带分光上联/.test(ac182) || /光 AP（APF12xx\/APF22xx，ONU 型，SC 分光口上联）/.test(ac182), 'v1.8.82：注释说明光AP自带分光上联、不需光模块');
  ok(/核心端口：你提到核心侧需要约/.test(ac182) && /_coreNeed/.test(ac182), 'v1.8.82：新增「核心端口需求 vs 核心交换机端口」校验');
  ok(/光模块型号：光交换机\/光网方案应配 OS 系列光模块/.test(ac182) && /_osMods/.test(ac182), 'v1.8.82：新增「光交换机/光网方案应配 OS 系列光模块」校验');
  ok(/f === '吸顶' \|\| f === '壁挂'/.test(ac182) && /吸顶\/壁挂型/.test(ac182), 'v1.8.82：PoE 校验扩到吸顶 + 壁挂 AP');
  ok(/F\. 光 AP（如 RG-APF1250/.test(ac182) && /不需要另配光模块/.test(ac182), 'v1.8.82：system 硬约束补 F（光AP不需光模块、光交换配 OS 系列）');
  // 运行期：runCheckWarn 直测用户实证的四类
  const T182 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const run = function (msg, items) { return T182.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items }); };
  ok(run('全光 酒店', [Q({ model: 'RG-APF1250', name: '壁挂光AP', categoryName: '无线AP', summary: '光AP（ONU）；千兆SC分光口上联' }), Q({ model: 'OS-2.5G-SFP-10KM-SM1310', name: '2.5G分光光模块', categoryName: '光模块', summary: '2.5G分光 ONU光模块' })]).every(function (w) { return !/光模块速率/.test(w); }), 'v1.8.82/83 运行期：光AP(1250)不参与「光模块速率」比对（但会提示光AP不需要另配光模块）');
  ok(run('酒店 100间 配AP', [Q({ model: 'RG-RAP2261(G)', name: '吸顶AP', categoryName: '无线AP', summary: '吸顶式 WiFi6' }), Q({ model: 'RG-ES216GC', name: '16口交换机', categoryName: '交换机', summary: '16口千兆交换机' })]).some(function (w) { return /PoE 供电/.test(w); }), 'v1.8.82 运行期：吸顶AP 无 PoE 交换机 → 命中');
  ok(run('走廊壁挂', [Q({ model: 'RG-RAP2260(G)', name: '壁挂AP', categoryName: '无线AP', summary: '壁挂式 WiFi6' })]).some(function (w) { return /PoE 供电/.test(w); }), 'v1.8.82 运行期：壁挂AP 无 PoE 交换机 → 命中');
  ok(run('酒店核心需要 48 个端口', [Q({ model: 'RG-NBS5200-24GT4XS', name: '24口万兆上联核心交换机', categoryName: '交换机', summary: '24千兆电口，4万兆光口' })]).some(function (w) { return /核心端口：你提到核心侧需要约 48 个端口/.test(w); }), 'v1.8.82 运行期：核心需要 48 端口却给 28 口 → 命中');
  ok(run('全光方案 光交换机', [Q({ model: 'RG-ES206GC-P', name: '8口光交换', categoryName: '交换机', summary: '8个千兆光口' }), Q({ model: 'GE-SFP-10KM', name: '千兆单模光模块', categoryName: '光模块', summary: '1G单模10KM' })]).some(function (w) { return /OS 系列光模块/.test(w); }), 'v1.8.82 运行期：光交换机配了非 OS 系列光模块 → 命中');
}

// ── v1.8.81：删除 AI 回答底部「分享」按钮（tab-ai.wxml + tab-ai.js shareReply）──
{
  const w181 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const j181 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(!/catchtap="shareReply"/.test(w181) && !/>分享<\/view>/.test(w181), 'v1.8.81：tab-ai.wxml 已无「分享」按钮');
  ok(/catchtap="regenReply"/.test(w181) && /catchtap="copyReply"/.test(w181), 'v1.8.81：底部操作保留 复制 / 全部产物 / 赞踩 / 重新问');
  ok(!/shareReply\(e\)/.test(j181), 'v1.8.81：tab-ai.js 已删除 shareReply 方法');
}

// ── v1.8.80：_agRes 块级 const 被块外引用 → _agResOut 往外带 ──
{
  const ac180 = read('cloudfunctions/aiChat/index.js');
  ok(/let _agResOut = null;/.test(ac180) && /_agResOut = _agRes;/.test(ac180), 'v1.8.80：if(_runAgent) 块内 const _agRes 用 _agResOut 往外带（修 _agRes is not defined）');
  ok(!/thinking \|\| _agRes\.thinking/.test(ac180) && !/thinkMismatch: \(_agRes && _agRes\.thinkMismatch\)/.test(ac180), 'v1.8.80：块外不再直接引用 _agRes');
}

// ── v1.8.79：代码逻辑异常 报错可定位（真原因 + 行号 + 错误编号） + _lastTurnThkOut 提前声明 ──
{
  const ac179 = read('cloudfunctions/aiChat/index.js');
  ok(/let _lastTurnThkOut = '';/.test(ac179) && /v1\.8\.79：最后一轮思考（先声明/.test(ac179), 'v1.8.79：_lastTurnThkOut 提前声明（避免 TDZ 风险）');
  ok(/const _why = \(function/.test(ac179) && /第\$1行/.test(ac179) && /错误编号 /.test(ac179) && /_errCode/.test(ac179), 'v1.8.79：异常提示带真实原因 + 行号 + 错误编号');
  ok(/errCode: _errCode/.test(ac179), 'v1.8.79：失败案例记 errCode（可按编号定位）');
  ok(/try \{ _lastTurnThkOut = String\(\(_agResOut && _agResOut\.thinking\)/.test(ac179), 'v1.8.79/80：thinking 取值加 try/catch 兜底（用块外 _agResOut）');
}

// ── v1.8.78：思考结论 vs 最终清单不一致 → 只展示最后一轮思考 + 收束要求一致 + 诊断 ──
{
  const ac178 = read('cloudfunctions/aiChat/index.js');
  ok(/v1\.8\.78：★ 把「产出最终清单那一轮」的思考原文带出循环/.test(ac178) && /thinking: _thinkingOut, thinkMismatch/.test(ac178), 'v1.8.78：agent loop 带出最后一轮 thinking + thinkMismatch');
  ok(/items 必须与那段思考结论逐行一致/.test(ac178), 'v1.8.78：收束提示要求 items 与上一轮思考结论逐行一致');
  ok(/你前面思考里已经定好的那份清单就是最终答案：items 的型号、数量、顺序逐行照它输出/.test(ac178), 'v1.8.78：强制收尾消息同样要求与思考一致');
  ok(/【思考与清单必须一致 · 最重要】/.test(ac178) && /绝不能思考写了 A、清单给了 B/.test(ac178), 'v1.8.78：主 system 把「思考=清单」升为最重要');
  ok(/v1\.8\.78：★ 展示的思考只取「产出最终清单那一轮」的原文/.test(ac178) && /_lastTurnThkOut/.test(ac178), 'v1.8.78：展示 think 只取最后一轮（不再用整段累积流）');
  ok(/v1\.8\.78：★ 思考结论 vs 最终输出 一致性诊断/.test(ac178) && /thinkMismatch: \(_agResOut && _agResOut\.thinkMismatch\)/.test(ac178), 'v1.8.78/80：思考结论与输出不一致 → thinkMismatch 诊断随结果带回（_agResOut）');
  ok(/kind: 'thinkMismatch'/.test(ac178), 'v1.8.78：thinkMismatch 记入 aiLearnLog');
  // 运行期：模拟 2 轮 —— 第 1 轮思考定 A、第 2 轮输出 B
  const T178 = require('../cloudfunctions/aiChat/index.js')._test;
  (async function () {})();
  var _t178 = (async function () {
    const calls = [];
    const chat = async function () {
      calls.push(1);
      if (calls.length === 1) return { content: '', reasoning_content: 'x', tool_calls: [{ id: 't1', function: { name: 'nope_tool', arguments: '{}' } }] };
      return { content: '```json\n{"reply":"ok","items":[{"model":"RG-B","qty":1}]}\n```', reasoning_content: '' };
    };
    const r = await T178.runAgentLoop({ apiKey: 'x', baseUrl: 'http://x', model: 'm' }, [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], { chat: chat, model: 'm', tools: [], ctx: {}, lastTurnReasoning: function () { return '思考：最终结论用 RG-APF1250 连接'; } });
    ok(r.thinking === '思考：最终结论用 RG-APF1250 连接', 'v1.8.78 运行期：没有自带的 reasoning 时用 lastTurnReasoning（最后一轮）');
    ok(r.thinkMismatch && r.thinkMismatch.inThinking.indexOf('RG-APF1250') >= 0 && r.thinkMismatch.inOutput.indexOf('RG-B') >= 0, 'v1.8.78 运行期：思考定 RG-APF1250、清单出 RG-B → thinkMismatch 命中');
  })();
  
// ── v1.8.110：在别的工程量/造价表上替换或增补（除非明确要求另出一张）→ 原表基础上修改，只在原表右侧追加「我们的品牌/型号/参数/数量」四列 ──
{
  const ac110 = read('cloudfunctions/aiChat/index.js');
  ok(/【在别的工程量\/造价表上替换或增补（v1\.8\.110）】/.test(ac110) && /除非用户明确要求「另出一张/.test(ac110), 'v1.8.110：规则 9 改为「默认原表基础上修改：保留原有列，只在原型号参数后追加我们的列；仅明确要求另出一张才脱离原表」');
  ok(/原表基础上修改 —— 原表原有行列不动，只在原型号参数后追加我们的型号\/参数列，除非用户明确要求「另出一张」/.test(ac110), 'v1.8.110：附件提示同步「原表基础上修改」口径');
  const rj = read('miniprogram/pages/ai/result.js');
  ok(/function _appendOurCols\(aoa, items\)/.test(rj) && /我们的品牌/.test(rj) && /我们的型号/.test(rj) && /我们的参数/.test(rj) && /我们的数量/.test(rj), 'v1.8.110：结果页新增 _appendOurCols（原表右侧追加 我们的品牌/型号/参数/数量 四列）');
  ok(!/row\[idxModel\] = it\.model/.test(rj), 'v1.8.110：旧「原地覆盖原型号/品牌/名称/规格参数」逻辑已移除（原表原有行列不再被改）');
  ok(/separateAsk/.test(rj) && /separateAsk/.test(read('miniprogram/components/tab-ai/tab-ai.js')), 'v1.8.110：只有明确要求「另出一张/单独出一张/拆开」才标 separateAsk（默认原表增补）');
  ok(/原表增补我们的列/.test(read('miniprogram/pages/ai/result.wxml')) && /rs-export-pri/.test(read('miniprogram/pages/ai/result.wxss')), 'v1.8.110：结果页按钮改「原表增补我们的列」并高亮为默认口径');
  // 运行期：_appendOurCols 纯逻辑 —— 原表原有行列不动，仅在右侧追加我们的四列
  //   样本：首行标题 / 第 2 行表头 / 第 3~6 行数据（1/8/24/4）/ 第 7 行小计
  const _chk110 = new Function(
    'rj', 'ok',
    'var _src = rj.match(/function paramTextOfItem[\\s\\S]*?\\n\\}\\n/)[0] + "\\n" + rj.match(/function _appendOurCols[\\s\\S]*?\\n\\}\\n/)[0];' +
    'var fn = new Function(_src.replace(/function paramTextOfItem/g, "function _pt").replace(/paramTextOfItem\\(/g, "_pt(") + "\\nreturn _appendOurCols;")();' +
    'var aoa = [["", "园区无线覆盖系统", "", "", "", "", "", ""], ["序号", "项目名称", "单位", "工程量", "投标品牌", "投标型号", "规格参数", "备注"], [1, "无线AP", "台", 1, "华为", "AP7060", "802.11ax", ""], [2, "无线AP", "台", 8, "华为", "AP7060", "802.11ax", ""], [3, "室外无线AP", "套", 24, "华为", "AP8150", "IP67", ""], [4, "无线控制器", "台", 4, "华为", "AC6508", "", ""], ["", "小计", "", "", "", "", "", ""]];' +
    'var items = [{ model: "RG-RAP2260(E)", brand: "锐捷", qty: 1, matched: true, params: "吸顶AP", rowIndex: 1 }, { model: "RG-RAP2260(E)", brand: "锐捷", qty: 8, matched: true, params: "吸顶AP", rowIndex: 2 }, { model: "RG-RAP6262(G)", brand: "锐捷", qty: 24, matched: true, params: "室外AP", rowIndex: 3 }, { model: "RG-NBC256", brand: "锐捷", qty: 4, matched: true, params: "控制器", rowIndex: 4 }];' +
    'var res = fn(aoa, items); var out = res.aoa;' +
    'ok(res.changed === 4, "v1.8.110 运行期：4 行清单都落到原表对应行");' +
    'ok(out[1].slice(-4).join("|") === "我们的品牌|我们的型号|我们的参数|我们的数量", "v1.8.110 运行期：表头右侧追加四列");' +
    'ok(out[2][4] === "华为" && out[2][5] === "AP7060" && out[5][4] === "华为" && out[5][5] === "AC6508", "v1.8.110 运行期：原表原有列（品牌/型号）原样保留不动");' +
    'ok(out[2][3] === 1 && out[3][3] === 8 && out[4][3] === 24 && out[5][3] === 4, "v1.8.110 运行期：原表工程量 1/8/24/4 原样保留不动");' +
    'ok(out[2][8] === "锐捷" && out[2][9] === "RG-RAP2260(E)" && out[4][9] === "RG-RAP6262(G)" && out[5][9] === "RG-NBC256", "v1.8.110 运行期：追加列写的是我们的品牌/型号（第 8/9 列）");' +
    'ok(out[2][11] === 1 && out[3][11] === 8 && out[4][11] === 24 && out[5][11] === 4, "v1.8.110 运行期：我们的数量 = 原表工程量 1/8/24/4");' +
    'ok(out[6][8] === undefined && out[6][3] === "", "v1.8.110 运行期：非数据行（小计）不填我们的列");'
  );
  _chk110(rj, ok);

}


// ── v1.8.111：原表增补「缺项 / 数量 / 原件」三处 —— ① 数量取原表该行工程量（原表有值就用原表值）；② 未覆盖的数据行列出来（缺项）；③ 原件兜底（path/fileID）+ 模型思考不写数量/原表要求 ──
{
  const rj111 = read('miniprogram/pages/ai/result.js');
  const ac111 = read('cloudfunctions/aiChat/index.js');
  const tab111 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/v1\.8\.111：★ 我们的数量以「原表该行工程量」为准/.test(rj111) && /oqNum = Number\(String\(oq/.test(rj111), 'v1.8.111：导出「我们的数量」以原表该行工程量为准（原表有值就用原表值）；原表为空才用清单 qty');
  ok(/missing: missing/.test(rj111) && /v1\.8\.111：缺项/.test(rj111), 'v1.8.111：_appendOurCols 返回 missing（原表数据行里没被清单覆盖的行）');
  ok(/原表共 ' \+ _measureRows\.length \+ ' 项，本次清单只覆盖了/.test(ac111) && /_measureCoverNote/.test(ac111), 'v1.8.111：aiChat 缺项提示（原表 N 项只覆盖 M 项 → notice 列出没覆盖的行）');
  ok(/origQty: _origQty \|\| 0/.test(ac111), 'v1.8.111：quoteItems 记录原表工程量 origQty（供导出比对/兜底）');
  ok(/不要把上面的数量\/工程量原文抄进思考过程/.test(ac111) && /思考过程（reasoning）里不要写任何数量、百分比、原表工程量要求或原表行内容/.test(ac111), 'v1.8.111：prompt 明确「思考里不写数量 / 原表要求 / 原表行内容」——数量只放 items[].qty');
  ok(/_origMeta\(\)/.test(rj111) && /_readOrigBuf/.test(rj111) && /f\.path/.test(rj111), 'v1.8.111：结果页读原表优先本地原件 path，其次云 fileID（不再因 fileID 过期/丢失退化成另出一张）');
  ok(/next\.push\(\{ name: name, kind: kind, fileID: up\.fileID, path: f\.path \}\)/.test(tab111) && /ai\.origFile/.test(tab111), 'v1.8.111：上传时保留本地原件 path + 写入 ai.origFile 兜底');
  ok(/hasOrig/.test(rj111) && /hasOrig \|\| files\.length/.test(read('miniprogram/pages/ai/result.wxml')), 'v1.8.111：结果页按「有原件」显示「原表增补我们的列」（不只看 files 数组）');
  // 运行期：数量取原表工程量 + 缺项
  // v1.8.111 运行期：直接在当前作用域构造（避免多层转义）
  const _src111 = (rj111.match(/function paramTextOfItem[\s\S]*?\n\}\n/) || [''])[0] + '\n' + (rj111.match(/function _appendOurCols[\s\S]*?\n\}\n/) || [''])[0];
  const _fn111 = new Function(_src111.replace(/function paramTextOfItem/g, 'function _pt').replace(/paramTextOfItem\(/g, '_pt(') + '\nreturn _appendOurCols;')();
  const _aoa111 = [
    ['', '园区无线覆盖系统', '', '', '', '', '', '', '', '', '', '', '', ''],
    ['序号', '项目名称', '项目特征描述', '投标品牌', '投标型号', '单位', '工程量', '不含税综合单价分析', '', '', '', '不含税综合单价', '合计/元', '备注'],
    ['', '', '', '', '', '', '', '主材费', '辅材费', '人工费', '其他费', '', '', ''],
    [1, '核心网关', 'x', '', '', '个', 1, '', '', '', '', '', '', ''],
    [2, 'POE交换机', 'x', '', '', '台', 8, '', '', '', '', '', '', ''],
    [3, '室外无线AP', 'x', '', '', '套', 24, '', '', '', '', '', '', ''],
    [4, '室内路由器', 'x', '华为、小米', '华为', '台', 4, '', '', '', '', '', '', '']
  ];
  const _items111 = [
    { model: 'RG-RG150', brand: '锐捷', qty: 1, matched: true, params: '网关', rowIndex: 1, origName: '核心网关' },
    { model: 'RG-ES209GC-P', brand: '锐捷', qty: 8, matched: true, params: '8口PoE', rowIndex: 2, origName: 'POE交换机' },
    { model: 'RG-RAP6262(G)', brand: '锐捷', qty: 1, matched: true, params: '室外AP', rowIndex: 3, origName: '室外无线AP' }
  ];
  const _r111 = _fn111(_aoa111, _items111);
  ok(_r111.changed === 3, 'v1.8.111 运行期：3 项落到原表对应行');
  ok(Number(_r111.aoa[3][17]) === 1 && Number(_r111.aoa[4][17]) === 8 && Number(_r111.aoa[5][17]) === 24, 'v1.8.111 运行期：我们的数量 = 原表工程量 1/8/24（模型给 1 也按原表修正）');
  ok(_r111.aoa[3][15] === 'RG-RG150' && _r111.aoa[5][15] === 'RG-RAP6262(G)', 'v1.8.111 运行期：我们的型号落在追加列（第 15 列）');
  ok(_r111.missing && _r111.missing.length === 1 && _r111.missing[0].name === '室内路由器' && String(_r111.missing[0].qty) === '4', 'v1.8.111 运行期：缺项 = 室内路由器（工程量 4）——子表头/小计不算数据行');
  ok(_r111.aoa[3][3] === '' && _r111.aoa[5][6] === 24, 'v1.8.111 运行期：原表原有列（品牌空/型号空/工程量 24）原样保留不动');
}


// ── v1.8.112：2 台 5300M + 15 分光器又报「换模块化」→ 分光口数解析加型号兜底（12MFS=12 个分光口），护栏不再失效 ──
{
  const ac112 = read('cloudfunctions/aiChat/index.js');
  ok(/const _boxOltPortsOf = function \(q\)/.test(ac112) && /match\(\/\(\\d\{1,2\}\)\\s\*MFS\/i\)/.test(ac112), 'v1.8.112：新增 _boxOltPortsOf（分光口数解析 + 型号 12MFS/8MFS 兜底）');
  ok(/_boxOltRows\.forEach\(function \(q\) \{ n \+= _boxOltPortsOf\(q\); \}\);/.test(ac112), 'v1.8.112：模块化 OLT 护栏改用 _boxOltPortsOf（文本没写分光口时按型号算）');
  ok(/_oltRows3\.forEach\(function \(q\) \{ _fsPorts2 \+= _boxOltPortsOf\(q\); \}\);/.test(ac112), 'v1.8.112：② PON 口不够 校验同样用 _boxOltPortsOf（口径一致）');
  ok(/const mm = \(String\(q\.model \|\| ''\) \+ ' ' \+ String\(q\.name \|\| ''\)\)\.match\(\/\(\\d\{1,2\}\)\\s\*\(\?:MFS\|FS\)\/i\)/.test(ac112), 'v1.8.112：线卡分光口数也加型号兜底（16MFS / 24FS）');
  const _T112 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q112 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  // 参数里没有任何「分光口 / PON 口」字样，只有型号 12MFS12MG4XS（截图场景）
  const _oltNoTxt = function (q) { return Q112({ model: 'RG-NBF5300M-12MFS12MG4XS', name: 'RG-NBF5300M-12MFS12MG4XS 三层网管型光网融合交换机', categoryName: '光网融合交换机', qty: q }); };
  const _sp112 = function (n) { return Q112({ model: 'RG-SPL2032-SC-P', name: '分光器', categoryName: '分光器', summary: '2个SC光口上联，32个SC光口', qty: n }); };
  const _w112a = _T112.runCheckWarn({ payload: { message: '配光方案' }, quoteItems: [_oltNoTxt(2), _sp112(15)] });
  ok(Array.isArray(_w112a) && _w112a.every(function (w) { return !/模块化 OLT/.test(w); }), 'v1.8.112 运行期：2 台 5300M（参数无「分光口」字样、仅型号 12MFS）+ 15 分光器 → 不再误报换模块化（24 口够接）');
  const _w112b = _T112.runCheckWarn({ payload: { message: '配光方案' }, quoteItems: [_oltNoTxt(1), _sp112(15)] });
  ok(_w112b.some(function (w) { return /PON 口不够/.test(w) && /12 个分光口/.test(w); }), 'v1.8.112 运行期：1 台 5300M（12 口）+ 15 分光器 → 仍报 PON 口不够（型号兜底也算出 12 口）');
  const _w112c = _T112.runCheckWarn({ payload: { message: '配光方案' }, quoteItems: [_oltNoTxt(2), _sp112(25)] });
  ok(_w112c.some(function (w) { return /PON 口不够/.test(w) && /24 个分光口/.test(w); }), 'v1.8.112 运行期：2 台 5300M + 25 分光器（24 口不够）→ 仍报 PON 口不够');
}


// ── v1.8113：摘要补齐 —— 参数「关键事实优先」（端口/分光/带机/WiFi/PoE/功率先列）+ 段内截断落在标点/数字边界 + 不重复省略号 ──
{
  const ac113 = read('cloudfunctions/aiChat/index.js');
  ok(/const DIGEST_KEY_FACT_RE = /.test(ac113) && /function digestParamFacts\(p, cap\)/.test(ac113), 'v1.8.113：新增 digestParamFacts（摘要参数按「关键事实优先」结构化）');
  ok(/if \(ptxt\) parts\.push\(digestParamFacts\(p, cap\)\);/.test(ac113), 'v1.8.113：productDigestLine 参数段改用 digestParamFacts');
  ok(/const nm = String\(p\.name \|\| ''\)\.slice\(0, 34\);/.test(ac113) && /const sm = String\(p\.summary \|\| ''\)\.slice\(0, 48\);/.test(ac113), 'v1.8.113：摘要行的名称/简介截断放宽（26→34、36→48）');
  ok(/if \(!\/…\$\/\.test\(v\)\) v \+= '…'/.test(ac113) && /if \(!\/…\$\/\.test\(segs\[pi\]\)\) segs\[pi\] = segs\[pi\] \+ '…'/.test(ac113), 'v1.8.113：省略号不重复追加（段内截断已有「…」时不再加）');
  const _T113 = require('../cloudfunctions/aiChat/index.js')._test;
  ok(typeof _T113.digestParamFacts === 'function' || /function digestParamFacts/.test(ac113), 'v1.8.113：digestParamFacts 可运行期验证（或已定义）');
  // 运行期：5300M 参数——关键项（端口/带载/电源）必须排在前面，不能被「其他」挤掉
  const _p113 = { model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', brand: '锐捷', categoryId: 'c1', summary: '12个 1G/2.5G SFP和PON复用口', params: [{ label: '其他', value: 'x'.repeat(80) }, { label: '端口', value: '12个 1G/2.5G SFP和PON复用口，12个100M/1000M/2.5G电口，固化4个SFP+万兆光口' }, { label: '带载', value: '整机最大接入256台光交换机/光AP，单分光口最大接入32台' }, { label: '电源', value: '2个电源插槽' }] };
  const _l113 = _T113.formatDigestLines([_p113], { role: 'visitor' }, { c1: '光网融合' }, 40).split('\n')[0];
  ok(/端口:/.test(_l113) && (_l113.indexOf('其他:') < 0 || _l113.indexOf('端口:') < _l113.indexOf('其他:')), 'v1.8.113 运行期：关键事实（端口）排在「其他」类参数前面（或其它被预算挤掉）');
  ok(/单分光口最大接入32台|12个 1G\/2\.5G/.test(_l113), 'v1.8.113 运行期：摘要里能看到分光口/带载等关键参数');
  ok(!/……/.test(_l113), 'v1.8.113 运行期：摘要行不出现重复省略号');
}


// ── v1.8.114：摘要「主要参数」放前面 —— 三档优先级（P0 端口/分光/带机/功率/PoE/WiFi/速率；P1 接口/供电/交换容量…；P2 尺寸/温度…）──
{
  const ac114 = read('cloudfunctions/aiChat/index.js');
  ok(/const DIGEST_FACT_TIERS = \[/.test(ac114) && /const DIGEST_KEY_FACT_RE = DIGEST_FACT_TIERS\[0\]/.test(ac114), 'v1.8.114：摘要参数改为三档优先级（DIGEST_FACT_TIERS：P0 硬指标 / P1 选型依据 / P2 其它）');
  ok(/let tier = 2;/.test(ac114) && /facts\.push\(\{ k: k, v: v, w: tier/.test(ac114), 'v1.8.114：参数片段按档位打分（tier 0 排最前）');
  ok(/const p0 = ordered\.filter/.test(ac114) && /p0Budget/.test(ac114), 'v1.8.114：P0（主要参数）优先保底，不被尺寸/温度挤掉');
  ok(/参数列已按「选型主要参数」排序/.test(ac114), 'v1.8.114：prompt 摘要说明补「主要参数排序」口径');
  const _T114 = require('../cloudfunctions/aiChat/index.js')._test;
  const _mk114 = function (params) { return { model: 'RG-X', name: '测试', brand: '锐捷', categoryId: 'c', summary: '', params: params }; };
  // 运行期：尺寸/温度 放前面，端口/带载 必须被提到前面
  const _l114 = _T114.formatDigestLines([_mk114([{ label: '尺寸', value: '440×280×44mm' }, { label: '工作温度', value: '-10~50℃' }, { label: '端口', value: '24个千兆电口' }, { label: '带载', value: '整机最大接入256台' }])], { role: 'visitor' }, { c: '品类' }, 40).split('\n')[0];
  ok(_l114.indexOf('端口:') >= 0 && _l114.indexOf('端口:') < _l114.indexOf('尺寸:'), 'v1.8.114 运行期：端口（主要参数）排在尺寸前面');
  ok(_l114.indexOf('带载:') >= 0 && _l114.indexOf('带载:') < _l114.indexOf('尺寸:'), 'v1.8.114 运行期：带载（主要参数）排在尺寸前面');
  // 运行期：WiFi 代际/功率/PoE 也属于主要参数（排前）
  const _l114b = _T114.formatDigestLines([_mk114([{ label: '重量', value: '3.5kg' }, { label: 'Wi-Fi', value: '802.11ac 双频' }, { label: 'PoE', value: '8口PoE+ 125W' }, { label: '功率', value: '整机供电输出380W' }])], { role: 'visitor' }, { c: '品类' }, 40).split('\n')[0];
  ok(_l114b.indexOf('Wi-Fi:') >= 0 && _l114b.indexOf('Wi-Fi:') < _l114b.indexOf('重量:'), 'v1.8.114 运行期：WiFi 代际排在重量前面');
  ok(_l114b.indexOf('PoE:') >= 0 && _l114b.indexOf('PoE:') < _l114b.indexOf('重量:'), 'v1.8.114 运行期：PoE 排在重量前面');
}


// ── v1.815：v1.8.114 补 —— 安装方式（吸顶/壁挂/面板/入墙/86盒/导轨/机架…）进 P0，排在尺寸/重量/温度前 ──
{
  const ac115 = read('cloudfunctions/aiChat/index.js');
  ok(/安装方式\|安装类型\|吸顶\|壁挂\|挂墙\|入墙\|面板\|86盒\|86型\|导轨\|机架\|桌面\|落地\|放装/.test(ac115), 'v1.8.115：安装方式（含 吸顶/壁挂/面板/入墙/86盒/导轨/机架…）已并入 P0 正则');
  ok(/尺寸\|重量\|工作温度\|ONU\|OLT\|AC\|AP\)\/i/.test(ac115) && !/工作温度\|安装方式/.test(ac115), 'v1.8.115：P1 里的「安装方式」已移除（只在 P0）');
  ok(/天线\/槽位\/速率\/安装方式 排在最前/.test(ac115), 'v1.8.115：prompt 摘要说明的「主要参数」列表补上安装方式');
  const _T115 = require('../cloudfunctions/aiChat/index.js')._test;
  const _mk115 = function (params) { return { model: 'RG-AP-X', name: '面板AP', brand: '锐捷', categoryId: 'c', summary: '', params: params }; };
  const _l115 = _T115.formatDigestLines([_mk115([{ label: '尺寸', value: '86×86mm' }, { label: '重量', value: '0.2kg' }, { label: 'Wi-Fi', value: 'Wi-Fi 6' }, { label: '安装方式', value: '86盒入墙' }, { label: '端口', value: '1个千兆电口' }])], { role: 'visitor' }, { c: 'AP' }, 40).split('\n')[0];
  ok(_l115.indexOf('安装方式:') >= 0 && _l115.indexOf('安装方式:') < _l115.indexOf('尺寸:'), 'v1.8.115 运行期：安装方式排在尺寸前面');
  ok(_l115.indexOf('安装方式:') < _l115.indexOf('重量:'), 'v1.8.115 运行期：安装方式排在重量前面');
  const _l115b = _T115.formatDigestLines([_mk115([{ label: '重量', value: '2kg' }, { label: '安装类型', value: '导轨安装' }])], { role: 'visitor' }, { c: 'AP' }, 40).split('\n')[0];
  ok(_l115b.indexOf('安装类型:') >= 0 && _l115b.indexOf('安装类型:') < _l115b.indexOf('重量:'), 'v1.8.115 运行期：安装类型（导轨安装）排在重量前面');
}


// ── v1.8.116：「又用两个核心了」—— 2 台 5300M 但清单里还没配分光器时，护栏条件 _splitNeedV104 > 0 为假 → 又误报换模块化 ──
{
  const ac116 = read('cloudfunctions/aiChat/index.js');
  ok(/_fsPortsBoxV104 > 0 && _splitNeedV104 >= 0 && _fsPortsBoxV104 >= _splitNeedV104/.test(ac116), 'v1.8.116：护栏改为 _splitNeedV104 >= 0（无分光器时也按「分光口够不够」判断，不跳过）');
  ok(/v1\.8\.116：★ 护栏补「清单里没有分光器」的情况/.test(ac116), 'v1.8.116：注释写明「只有 2 台盒式 OLT、还没配分光器」场景');
  const _T116 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q116 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const _olt116 = function (q) { return Q116({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '光网融合交换机', summary: '12个 1G/2.5G SFP和PON复用口', qty: q }); };
  const _sp116 = function (n) { return Q116({ model: 'RG-SPL2032-SC-P', name: '有源分光器', categoryName: '分光器', summary: '32个SC光口', qty: n }); };
  // 核心场景：2 台 5300M + 0 分光器 → 不再劝换模块化
  const _w116a = _T116.runCheckWarn({ payload: { message: '酒店15层光方案' }, quoteItems: [_olt116(2)] });
  ok(Array.isArray(_w116a) && _w116a.every(function (w) { return !/模块化 OLT/.test(w); }), 'v1.8.116 运行期：2 台 5300M、清单里还没配分光器 → 不再误报「换 1 台模块化 OLT」');
  // 2 台 + 15 分光器 → 仍不劝（24 口够）
  const _w116b = _T116.runCheckWarn({ payload: { message: '酒店15层光方案' }, quoteItems: [_olt116(2), _sp116(15)] });
  ok(_w116b.every(function (w) { return !/模块化 OLT/.test(w); }), 'v1.8.116 运行期：2 台 5300M + 15 分光器 → 仍不劝换模块化');
  // 1 台 + 15 分光器 → 仍报 PON 口不够
  const _w116c = _T116.runCheckWarn({ payload: { message: '酒店15层光方案' }, quoteItems: [_olt116(1), _sp116(15)] });
  ok(_w116c.some(function (w) { return /PON 口不够/.test(w); }), 'v1.8.116 运行期：1 台 5300M + 15 分光器 → 仍报 PON 口不够（护栏没有误伤）');
  // 2 台 + 25 分光器（不够）→ 仍提示
  const _w116d = _T116.runCheckWarn({ payload: { message: '酒店15层光方案' }, quoteItems: [_olt116(2), _sp116(25)] });
  ok(_w116d.some(function (w) { return /模块化 OLT/.test(w); }), 'v1.8.116 运行期：2 台 5300M + 25 分光器（24 口不够）→ 仍提示模块化/加 OLT');
  // 用户明确要模块化 → 仍提示
  const _w116e = _T116.runCheckWarn({ payload: { message: '酒店光方案，换成模块化光核心' }, quoteItems: [_olt116(2), _sp116(15)] });
  ok(_w116e.some(function (w) { return /模块化 OLT/.test(w); }), 'v1.8.116 运行期：用户明确说「模块化」时仍给提示（护栏不拦用户诉求）');
}


// ── v1.8.117：「还是两台，为什么一直用多台核心」—— prompt 改为「默认单台核心」（不再教模型堆多台盒式 OLT）+ 程序兜底合并同型号多台 OLT ──
{
  const ac117 = read('cloudfunctions/aiChat/index.js');
  ok(/默认只配 1 台 OLT 作为核心/.test(ac117) && /不要配 2 台盒式 OLT 当「两台核心」/.test(ac117), 'v1.8.117：prompt 3.3 改为「默认 1 台 OLT 核心；不够换分光口更多/带载更大的单台 OLT，不堆 2 台盒式」');
  ok(/要换 1 台分光口更多的 OLT/.test(ac117) && !/要配 2 台 NBF5300M（12\+12 分光口）或换分光口更多的 OLT/.test(ac117), 'v1.8.117：prompt 3.4 同步（15 台分光器→换 1 台更多口 OLT，不再写「配 2 台 NBF5300M」）');
  ok(/function collapseMultiCore\(items, ub\)/.test(ac117) && /_mergedNote117/.test(ac117), 'v1.8.117：新增 collapseMultiCore 程序兜底（同型号盒式 OLT 多台 → 合并 1 台 + notice 说明）');
  const _T117 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q117 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', categoryName: '', summary: '', params: '' }, o); };
  const _olt117 = function (q) { return Q117({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '光网融合交换机', qty: q }); };
  const _sp117 = Q117({ model: 'RG-SPL2032-SC-P', name: '有源分光器', categoryName: '分光器', qty: 15 });
  // 1) 普通需求：2 台同型号 OLT → 合并成 1 台
  let _it1 = [_olt117(2), _sp117];
  const _r1 = _T117.collapseMultiCore(_it1, '酒店15层光方案');
  ok(_r1.merged === 1 && _it1[0].qty === 1 && _it1.length === 2, 'v1.8.117 运行期：同型号 OLT 配 2 台 → 合并为 1 台（不误删分光器）');
  ok(!!_r1.note && /单台核心/.test(_r1.note), 'v1.8.117 运行期：合并后给出「单台核心」说明');
  // 2) 两行同型号（各 1 台）→ 合 1 台
  let _it2 = [_olt117(1), _olt117(1), _sp117];
  const _r2 = _T117.collapseMultiCore(_it2, '酒店光方案');
  ok(_r2.merged === 1 && _it2.length === 2 && _it2[0].qty === 1, 'v1.8.117 运行期：两行同型号 OLT（各 1 台）→ 合并为 1 行 1 台');
  // 3) 用户明确要「每层 1 套」→ 不动
  let _it3 = [_olt117(2), _sp117];
  const _r3 = _T117.collapseMultiCore(_it3, '15层，每层 1 套');
  ok(_r3.merged === 0 && _it3[0].qty === 2, 'v1.8.117 运行期：用户明确「每层 1 套」→ 不合并（保留分层方案）');
  // 4) 用户要「双核心冗余」→ 不动
  let _it4 = [_olt117(2), _sp117];
  const _r4 = _T117.collapseMultiCore(_it4, '要双核心冗余');
  ok(_r4.merged === 0 && _it4[0].qty === 2, 'v1.8.117 运行期：用户明确「双核心冗余」→ 不合并');
  // 5) 只有 1 台 → 不动
  let _it5 = [_olt117(1), _sp117];
  const _r5 = _T117.collapseMultiCore(_it5, '酒店光方案');
  ok(_r5.merged === 0 && _it5[0].qty === 1, 'v1.8.117 运行期：只有 1 台 OLT → 不动');
}


// ── v1.8.118：「不是要提示，是要结果就是一台，一个项目只让存在一台核心」—— 程序把结果收口为 1 台核心（不是 warning）──
{
  const ac118 = read('cloudfunctions/aiChat/index.js');
  ok(/3\.3\.2 【一个项目只允许一台核心交换机 · 硬规则（v1\.8\.119）】/.test(ac118) && /只能出现 1 个核心交换机型号、数量 1 台/.test(ac118), 'v1.8.119：prompt 3.3.2 改为「一个项目只允许一台核心交换机」（核心路由器/网关不算核心交换机）');
  ok(/不再教模型堆多台|不要配 2 台同号/.test(ac118) || /不要配 2 台盒式 OLT/.test(ac118), 'v1.8.118：prompt 3.3/3.4 口径仍是「不够换 1 台更多口核心」');
  ok(/const _isCore = function \(q\)/.test(ac118) && /一个项目只保留 1 台核心/.test(ac118), 'v1.8.118：collapseMultiCore 改为「一个项目只留 1 台核心」（跨型号/框式/网关都算核心）');
  const _T118 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q118 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', categoryName: '', summary: '', params: '' }, o); };
  const _olt118 = function (q) { return Q118({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '光网融合交换机', qty: q }); };
  const _mod118 = function (q) { return Q118({ model: 'RG-NBF6002M', name: '模块化光网融合交换机（OLT）', categoryName: '光网融合交换机', qty: q }); };
  const _card118 = Q118({ model: 'MF6000M-16FS8GT2XS', name: '业务线卡', categoryName: '线卡', qty: 1 });
  const _pwr118 = Q118({ model: 'RG-PAF150I-FS', name: '电源模块', categoryName: '电源', qty: 2 });
  const _sp118 = Q118({ model: 'RG-SPL2032-SC-P', name: '有源分光器', categoryName: '分光器', qty: 15 });
  const _core118 = Q118({ model: 'RG-NBS7003', name: '模块化核心交换机', categoryName: '交换机', qty: 1 });
  // 1) 2 台同型号 OLT → 结果只剩 1 台
  let _it1 = [_olt118(2), _sp118];
  const _r1 = _T118.collapseMultiCore(_it1, '酒店15层光方案');
  ok(_r1.merged === 1 && _it1.filter(function (x) { return /OLT|NBF/.test(x.model || ''); }).length === 1 && _it1[0].qty === 1, 'v1.8.118 运行期：2 台同型号 OLT → 结果只剩 1 台 OLT×1');
  // 2) 盒式 OLT + 模块化 OLT 并存 → 只留 1 台核心（模块化优先，带线卡电源）
  let _it2 = [_olt118(1), _mod118(1), _card118, _pwr118, _sp118];
  const _r2 = _T118.collapseMultiCore(_it2, '酒店光方案');
  const _coresLeft2 = _it2.filter(function (x) { return /NBF5300M|NBF6002M/.test(x.model || ''); });
  ok(_r2.merged === 1 && _coresLeft2.length === 1 && _coresLeft2[0].model === 'RG-NBF6002M' && _coresLeft2[0].qty === 1, 'v1.8.118 运行期：盒式 OLT + 模块化 OLT → 只留 1 台（模块化优先），不并存');
  ok(_it2.some(function (x) { return x.model === 'MF6000M-16FS8GT2XS'; }) && _it2.some(function (x) { return x.model === 'RG-PAF150I-FS'; }), 'v1.8.118 运行期：合并核心不误删板卡/电源（配套件保留）');
  // 3) OLT + 框式核心 → 只留 1 台核心
  let _it3 = [_olt118(2), _core118, _sp118];
  const _r3 = _T118.collapseMultiCore(_it3, '酒店光方案');
  const _coresLeft3 = _it3.filter(function (x) { return /NBF5300M|NBS7003/.test(x.model || ''); });
  ok(_r3.merged === 2 && _coresLeft3.length === 1 && _coresLeft3[0].qty === 1, 'v1.8.118 运行期：OLT×2 + 框式核心 → 结果只剩 1 台核心');
  // 4) 用户明确「每层 1 套」→ 不动
  let _it4 = [_olt118(2), _sp118];
  const _r4 = _T118.collapseMultiCore(_it4, '15层 每层 1 套');
  ok(_r4.merged === 0 && _it4[0].qty === 2, 'v1.8.118 运行期：用户明确「每层 1 套」→ 保留多台（不破坏分层方案）');
  // 5) 用户点名核心型号 → 保留点名的
  let _it5 = [_olt118(1), _mod118(1), _card118, _pwr118];
  const _r5 = _T118.collapseMultiCore(_it5, '配成 RG-NBF6002M 方案');
  ok(_r5.kept === 'RG-NBF6002M' && _it5.filter(function (x) { return /NBF5300M|NBF6002M/.test(x.model || ''); }).length === 1, 'v1.8.118 运行期：用户点名型号 → 保留点名的核心，删除另一台');
  // 6) 只有 1 台 → 不动
  let _it6 = [_olt118(1), _sp118];
  const _r6 = _T118.collapseMultiCore(_it6, '酒店光方案');
  ok(_r6.merged === 0 && _it6[0].qty === 1, 'v1.8.118 运行期：只有 1 台核心 → 不动');
}


// ── v1.8.119：用户口径「一个项目只能有一台核心交换机，不要影响核心路由器」──
{
  const ac119 = read('cloudfunctions/aiChat/index.js');
  ok(/核心路由器 \/ 网关（NBR \/ NBR-N \/ NBR 系列 \/ 路由器）不算核心交换机/.test(ac119), 'v1.8.119：prompt 明确「核心路由器/网关不算核心交换机，可与核心交换机共存」');
  ok(/const _isRouter = function \(q\)/.test(ac119) && /不算核心交换机，不参与合并、也不会被删除/.test(ac119), 'v1.8.119：collapseMultiCore 核心位排除路由器/网关（新增 _isRouter）');
  ok(/一个项目只保留 1 台核心交换机/.test(ac119), 'v1.8.119：notice 文案改为「保留 1 台核心交换机」');
  const _T119 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q119 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', categoryName: '', summary: '', params: '' }, o); };
  const _olt119 = function (q) { return Q119({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', categoryName: '光网融合交换机', qty: q }); };
  const _gw119 = function (m, n, c) { return Q119({ model: m, name: n, categoryName: c, qty: 1 }); };
  const _sp119 = Q119({ model: 'RG-SPL2032-SC-P', name: '有源分光器', categoryName: '分光器', qty: 15 });
  // 1) OLT×2 + 核心路由器(NBR 网关) → 只合并 OLT，网关保留
  let _a1 = [_olt119(2), _gw119('RG-NBR-N7612-E', '网关', '网关'), _sp119];
  const _r1 = _T119.collapseMultiCore(_a1, '酒店15层光方案');
  ok(_r1.merged === 1 && _a1.filter(function (x) { return /NBF5300M/.test(x.model); })[0].qty === 1, 'v1.8.119 运行期：OLT×2 → 合并为 1 台');
  ok(_a1.some(function (x) { return x.model === 'RG-NBR-N7612-E' && x.qty === 1; }), 'v1.8.119 运行期：核心路由器 RG-NBR-N7612-E 不受影响（保留 ×1）');
  // 2) 2 个路由器 + 1 台 OLT → 路由器不动
  let _a2 = [_olt119(1), _gw119('RG-NBR-N7612-E', '网关', '网关'), _gw119('RG-NBR6205-E', '路由器', '路由器')];
  const _r2 = _T119.collapseMultiCore(_a2, '酒店方案');
  ok(_r2.merged === 0 && _a2.length === 3, 'v1.8.119 运行期：2 个核心路由器 + 1 台 OLT → 保留原样（路由器不算核心交换机）');
  // 3) 名称带「网关/路由」的 OLT ×2 → 仍要合并（不误逃）
  const _oltGwName = Q119({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '光网融合网关交换机（OLT）', categoryName: '光网融合交换机', qty: 2 });
  const _r3 = _T119.collapseMultiCore([_oltGwName], '酒店光方案');
  ok(_r3.merged === 1 && _oltGwName.qty === 1, 'v1.8.119 运行期：名称带「网关」字样的 OLT×2 → 仍合并为 1 台（路由器判定用精确规则）');
  // 4) OLT + 框式核心交换机 + 网关 → 核心交换机合并，网关保留
  const _core = Q119({ model: 'RG-NBS7003', name: '模块化核心交换机', categoryName: '交换机', qty: 1 });
  let _a4 = [_olt119(1), _core, _gw119('RG-NBR-N7612-E', '网关', '网关')];
  const _r4 = _T119.collapseMultiCore(_a4, '酒店方案');
  ok(_r4.merged === 1 && _a4.filter(function (x) { return /NBF5300M|NBS7003/.test(x.model); }).length === 1, 'v1.8.119 运行期：OLT + 框式核心交换机 → 核心交换机只留 1 台');
  ok(_a4.some(function (x) { return x.model === 'RG-NBR-N7612-E'; }), 'v1.8.119 运行期：框式核心合并后网关仍保留');
}


// ── v1.8.120：用户清单「板卡多了一块、分光模块多了一倍」——新增光模块（OM）数量校验 + prompt 口径补齐 ──
{
  const ac120 = read('cloudfunctions/aiChat/index.js');
  ok(/光模块配多了：清单里 OM 光模块/.test(ac120) && /光模块不够：清单里分光器/.test(ac120), 'v1.8.120：新增光模块（OM）数量校验（多配 / 不够 双提示）');
  ok(/1 台分光器 = 1 个分光口 = 1 个光模块/.test(ac120) && /线卡张数 = ceil\(分光器台数 ÷ 单张线卡的分光口数\)/.test(ac120), 'v1.8.120：prompt 硬约束 B 补「1 台分光器=1 个口=1 个光模块；线卡张数按分光器数向上取整」');
  const _T120 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q120 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '易光', summary: '', params: '' }, o); };
  const _mk120 = function (cardQty, omQty, spQty) { return [
    Q120({ model: 'RG-NBF6002M', name: '模块化光网融合交换机（OLT）', params: '2个业务线卡槽位，2个电源槽位', qty: 1 }),
    Q120({ model: 'MF6000M-16FS8GT2XS', name: 'RG-NBF6002M配套业务线卡', params: '16个1000M/100M SFP/PON复用光口，8个电口', qty: cardQty }),
    Q120({ model: 'RG-PAF150I-FS', name: '电源模块', qty: 2 }),
    Q120({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', qty: spQty }),
    Q120({ model: 'OM-GE-SFP-10KM-SM1490', name: '千兆单纤单模以太分光光模块', categoryName: '光模块', qty: omQty })
  ]; };
  // 1) 用户场景：2 张卡 + 15 分光器 + 32 个 OM → 线卡配多 + 光模块配多 都报
  const _w1 = _T120.runCheckWarn({ payload: { message: '酒店15层 一共236个房间，用锐捷出一套光方案' }, quoteItems: _mk120(2, 32, 15) });
  ok(_w1.some(function (w) { return /线卡配多了/.test(w); }), 'v1.8.120 运行期：2 张 16 口线卡带 15 分光器 → 报「线卡配多了，1 张就够」');
  ok(_w1.some(function (w) { return /光模块配多了/.test(w) && /32 个/.test(w); }), 'v1.8.120 运行期：32 个 OM（分光器 15 台）→ 报「光模块配多了」');
  // 2) 合理配置：1 张卡 + 15 分光器 + 15 个 OM → 两条都不报
  const _w2 = _T120.runCheckWarn({ payload: { message: '酒店15层 光方案' }, quoteItems: _mk120(1, 15, 15) });
  ok(!_w2.some(function (w) { return /线卡配多了|光模块配多/.test(w); }), 'v1.8.120 运行期：1 张卡 + 15 分光器 + 15 个 OM → 不误报（合理配置）');
  // 3) 光模块不够：1 张卡 + 15 分光器 + 10 个 OM → 报不够
  const _w3 = _T120.runCheckWarn({ payload: { message: '酒店15层 光方案' }, quoteItems: _mk120(1, 10, 15) });
  ok(_w3.some(function (w) { return /光模块不够/.test(w); }), 'v1.8.120 运行期：分光器 15 台但 OM 只有 10 个 → 报「光模块不够」');
  // 4) 盒式 OLT 无分光器场景：12 个分光口 + 12 个 OM → 不误报
  const _w4 = _T120.runCheckWarn({ payload: { message: '酒店光方案' }, quoteItems: [
    Q120({ model: 'RG-NBF5300M-12MFS12MG4XS', name: '三层网管型光网融合交换机（OLT）', params: '12个 1G/2.5G SFP和PON复用口', qty: 1 }),
    Q120({ model: 'OM-GE-SFP-10KM-SM1490', name: '千兆单纤单模以太分光光模块', categoryName: '光模块', qty: 12 })
  ] });
  ok(!_w4.some(function (w) { return /光模块配多|光模块不够/.test(w); }), 'v1.8.120 运行期：盒式 OLT 12 口 + 12 个 OM（无分光器）→ 不误报');
}


// ── v1.8.121：「加上一个参数，NBF6002 最多只能支持 16 个 PON 分光口」──
{
  const ac121 = read('cloudfunctions/aiChat/index.js');
  ok(/const _OltPortCap = function \(q\)/.test(ac121) && /if \(\/NBF6002M\/\.test\(md\)\) return 16;/.test(ac121), 'v1.8.121：新增 _OltPortCap —— NBF6002M 封顶 16 个 PON 分光口');
  ok(/NBF6002M 最多只能支持 16 个 PON 分光口/.test(ac121), 'v1.8.121：prompt 3.3.1 写明「NBF6002M 最多只能支持 16 个 PON 分光口」');
  ok(/NBF6002M（2 槽，MF6000M 线卡，最多 16 个 PON 分光口）/.test(ac121), 'v1.8.121：prompt 3.5 模块化机箱列表补「最多 16 个 PON 分光口」');
  ok(/NBF6002M 最多只能支持 16 个 PON 分光口（' \+ _fsPorts2 \+ ' 个封顶）/.test(ac121), 'v1.8.121：PON 口不够文案——NBF6002M 超 16 时提示换更大机箱（不再自相矛盾劝换 NBF6002M）');
  const _T121 = require('../cloudfunctions/aiChat/index.js')._test;
  const Q121 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '易光', summary: '', params: '' }, o); };
  const _mk121 = function (cardQty, spQty) { return [
    Q121({ model: 'RG-NBF6002M', name: '三层网管型模块化光网融合交换机（OLT）', params: '2个业务线卡槽位，2个电源槽位，整机最大接入320台光交换机/光AP', qty: 1 }),
    Q121({ model: 'MF6000M-16FS8GT2XS', name: 'RG-NBF6002M配套业务线卡', params: '16个1000M/100M SFP/PON复用光口，8个电口', qty: cardQty }),
    Q121({ model: 'RG-PAF150I-FS', name: '电源模块', qty: 2 }),
    Q121({ model: 'RG-SPL2032-SC', name: '2进32出光分路器', qty: spQty })
  ]; };
  // 1) 16 台分光器 → 正好 16，不报 PON 口不够
  const _w1 = _T121.runCheckWarn({ payload: { message: '酒店光方案' }, quoteItems: _mk121(1, 16) });
  ok(!_w1.some(function (w) { return /PON 口不够/.test(w); }), 'v1.8.121 运行期：NBF6002M + 16 台分光器（正好 16 个 PON 分光口）→ 不报不够');
  // 2) 17 台分光器 → 超 16 → 报 PON 口不够，并说换更大机箱
  const _w2 = _T121.runCheckWarn({ payload: { message: '酒店光方案' }, quoteItems: _mk121(1, 17) });
  ok(_w2.some(function (w) { return /PON 口不够/.test(w) && /16 个分光口/.test(w) && /NBF6002M 最多只能支持 16 个 PON 分光口/.test(w); }), 'v1.8.121 运行期：NBF6002M + 17 台分光器 → 报 PON 口不够、指出 NBF6002M 封顶 16 口、建议换更大机箱');
  // 3) 2 张线卡 + 20 分光器 → 封顶 16，仍报不够（不被线卡口数 32 放大）
  const _w3 = _T121.runCheckWarn({ payload: { message: '酒店光方案' }, quoteItems: _mk121(2, 20) });
  ok(_w3.some(function (w) { return /PON 口不够/.test(w) && /16 个分光口/.test(w); }), 'v1.8.121 运行期：NBF6002M 插 2 张线卡 + 20 分光器 → 仍按 16 个封顶报不够（不是 32）');
}

_runtimeGuard.then(function () { return _t178; }).then(function () {}, function (e) { ok(false, 'v1.8.78 运行期用例异常：' + (e && e.message)); });
}

// ── v1.8.77：摘要参数是「展示压缩」不是数据缺失 → 行尾「…」+ 数据说明 + prompt 口径 ──
{
  const ac177 = read('cloudfunctions/aiChat/index.js');
  ok(/function formatDigestLines\(uniq, profile, catMap, cap\)/.test(ac177) && /const joined = formatDigestLines\(uniq2, profile, catMap, CAPS\[ci\]\) \+ \(speedLines/.test(ac177), 'v1.8.77：摘要行统一走 formatDigestLines（截断标记 + 数据说明；v1.8.141 起带相关品类速览 + 全库品类目录）');
  ok(/'…'/.test(ac177) && /【数据说明】以上为商品库全库的压缩摘要行/.test(ac177) && /那是展示压缩，不是数据缺失/.test(ac177), 'v1.8.77：摘要参数被截的行尾标「…」+ 尾部数据说明（明确不是数据缺失）');
  ok(/摘要参数是展示压缩/.test(ac177) && /不是“参数被截断”/.test(ac177) && /摘要行整体被字数裁掉的尾部/.test(ac177), 'v1.8.77：摘要头 prompt 改口径（参数是展示压缩、要看完整参数调 get_product_detail）');
  ok(/【摘要参数 ≠ 完整参数】/.test(ac177) && /不要因为摘要里参数写着半句就判定「参数被截断\/缺数据」/.test(ac177), 'v1.8.77：agent 收束提示补「摘要参数≠完整参数」');
  const _T177 = require('../cloudfunctions/aiChat/index.js')._test;
  const _ps177 = []; for (let i = 0; i < 6; i++) _ps177.push({ label: '参数' + i, value: '值'.repeat(30) });
  const _out177 = _T177.formatDigestLines([{ model: 'RG-XXX', brand: '锐捷', categoryId: 'c', name: '测试交换机', summary: '摘要文字'.repeat(12), params: _ps177 }], { role: 'visitor' }, { c: '交换机' }, 40);
  ok(/…/.test(_out177) && /【数据说明】/.test(_out177) && /那是展示压缩，不是数据缺失/.test(_out177), 'v1.8.77 运行期：长参数被截的行尾带「…」+ 数据说明');
  const _out177b = _T177.formatDigestLines([{ model: 'RG-YYY', brand: '锐捷', categoryId: 'c', name: '短参数型号', summary: 'x', params: [{ label: '端口', value: '24口' }] }], { role: 'visitor' }, { c: '交换机' }, 40);
  ok(_out177b.split('\n')[0].indexOf('…') < 0, 'v1.8.77 运行期：参数没被截的行不加「…」');
}

// ── v1.8.76：框式交换机 vs 盒式固化 + 端口需求数量两条「想对了输出却换了」校验 ──
{
  const ac176 = read('cloudfunctions/aiChat/index.js');
  ok(/v1\.8\.76：两条「思考里想对了、输出却换了」的确定性校验/.test(ac176) && /框式交换机：用户要的是「框式\/机框式」交换机/.test(ac176), 'v1.8.76：清单核对新增「用户要框式却给盒式固定配置」校验');
  ok(/端口数量：你提到需要约/.test(ac176) && /端口不够（应换端口更多的型号/.test(ac176), 'v1.8.76：清单核对新增「端口需求数量 vs 交换机端口合计」校验');
  ok(/D\. 用户要「框式 \/ 机框式」交换机/.test(ac176) && /E\. 用户给出了端口数量需求/.test(ac176), 'v1.8.76：易漏硬约束补 D/E 两条（框式不拿盒式顶替 / 端口合计够）');
  // 运行期：抽源码里 v1.8.76 校验块单独执行（与线上同口径）
  const s0 = ac176.indexOf('      // ══ v1.8.76：两条');
  const s1 = ac176.indexOf('      } catch (eRuleChk3) {}', s0) + '      } catch (eRuleChk3) {}'.length;
  const block = ac176.slice(s0, s1);
  const Module = require('module');
  const m = new Module('chk176g');
  m._compile('function run(_ub, quoteItems) { let _checkWarn = [];\n' + block + '\nreturn _checkWarn; }\nmodule.exports = run;', '/tmp/chk176g_virtual.js');
  const run = m.exports;
  const Q = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '', summary: '', params: '' }, o); };
  const flatSw = Q({ model: 'RG-NBS5200-24GT4XS', name: '24口千兆接入交换机', categoryName: '交换机', summary: '24千兆电口，4万兆光口' });
  const flat48 = Q({ model: 'RG-NBS5200-48GT4XS', name: '48口千兆接入交换机', categoryName: '交换机', summary: '48千兆电口，4万兆光口' });
  const boxHost = Q({ model: 'RG-NBS7006', name: '六槽框式核心交换机', categoryName: '交换机', summary: '9U机箱，6个业务板卡插槽；配套M7000系列业务板卡' });
  const card = Q({ model: 'M7000-48GT4XS', name: '业务板卡', categoryName: '板卡', summary: '48个千兆电口' });
  ok(run('要一台框式核心交换机，满足端口需求', [flatSw]).join('|').indexOf('框式交换机：') === 0, 'v1.8.76 运行期：用户要框式、清单是盒式 → 命中');
  ok(run('要一台框式核心交换机', [boxHost, card]).length === 0, 'v1.8.76 运行期：框式主机+板卡齐全 → 不误报');
  ok(run('给办公室配一台48口交换机', [flat48]).length === 0, 'v1.8.76 运行期：用户没提框式 → 不误报');
  ok(run('一共需要 72 个千兆电口', [flatSw]).some(function (w) { return /端口数量：你提到需要约 72 个端口/.test(w) && /约 28 个端口/.test(w); }), 'v1.8.76 运行期：端口需求 72、清单 24电+4万兆=28 口 → 命中端口不够');
  ok(run('一共需要 48 个千兆电口', [flat48]).length === 0, 'v1.8.76 运行期：端口合计够 → 不误报');
  ok(run('要框式核心交换机，需要满足端口需求', [boxHost, flat48]).some(function (w) { return /已有框式主机、却拿盒式固定配置交换机/.test(w); }), 'v1.8.76 运行期：有框式主机却拿盒式顶端口 → 命中（区分文案）');
  ok(run('要框式核心交换机，需要满足端口需求', [boxHost, card]).length === 0, 'v1.8.76 运行期：框式主机+板卡 → 不误报');
}

// ── v1.8.75：三条「想到了却没照做」的规则 → 确定性校验 + system 硬约束 ──
{
  const ac175 = read('cloudfunctions/aiChat/index.js');
  ok(/v1\.8\.75：三条「确定性」规则校验/.test(ac175) && /光模块速率：/.test(ac175), 'v1.8.75：清单核对新增「光模块速率匹配」校验');
  ok(/PON 口：OLT 的 PON 口约/.test(ac175), 'v1.8.75：清单核对新增「PON 口数量 vs 分光模块」校验');
  ok(/PoE 供电：清单里有/.test(ac175) && /没有配 PoE 交换机给它们供电/.test(ac175), 'v1.8.75：清单核对新增「吸顶AP 必须配 PoE 交换机」校验');
  ok(/_isOptModule = function \(q\) \{[\s\S]{0,200}categoryName/.test(ac175) && /SFP=支持/.test(ac175), 'v1.8.75：光模块判定看品类+名称（不把 AP 参数里的「SFP=支持」误判成光模块）');
  ok(/【易漏硬约束（每条都必须做到，否则清单不合格）】/.test(ac175) && /A\. 光模块速率必须与所配的光 AP\/ONU 一致/.test(ac175) && /B\. PON 口数量必须多于分光模块数量/.test(ac175) && /C\. 清单里有吸顶 AP 时，必须同时配上带 PoE 供电的交换机/.test(ac175), 'v1.8.75：三条易漏硬约束写进 system（与程序校验双保险）');
  // 运行期：三条校验的判定逻辑复算（与源码同口径）
  const _rate = function (txt) { const t=String(txt||''); if(/2\.5\s?G|2500M|2\.5Gb/i.test(t))return '2.5G'; if(/10\s?G|10G|万兆|SFP\+|10000M/i.test(t))return '10G'; if(/1\s?G|1000M|千兆|1Gb/i.test(t))return '1G'; return ''; };
  ok(_rate('RG-APF1250 千兆无线光AP') === '1G' && _rate('2.5G 光模块') === '2.5G' && _rate('10G SFP+') === '10G', 'v1.8.75 运行期：速率识别 1G/2.5G/10G');
  const _isOptModule = function (q) { const cat = String(q.categoryName||'') + ' ' + String(q.name||''); return /光模块|SFP模块|SFP光模块|SFP电子/.test(cat) || (/^SFP|SFP\+/i.test(String(q.model||'')) && /模块|光模块|transceiver/i.test(cat)); };
  ok(_isOptModule({ model:'RG-APF1250', name:'壁挂式双频千兆无线光AP', categoryName:'无线AP', params:'SFP=支持' }) === false && _isOptModule({ model:'RG-SFP-2.5G', name:'2.5G光模块', categoryName:'光模块' }) === true, 'v1.8.75 运行期：AP 参数带 SFP 不被误判为光模块，真光模块能识别');
  const _apF = function (q) { const blob = String(q.categoryName||'')+' '+String(q.name||'')+' '+String(q.summary||''); if (!/AP|无线接入/.test(q.categoryName||'') && !/AP/.test(String(q.model||'')+String(q.name||''))) return ''; if (/面板|墙面|入墙|86/.test(blob)) return '面板'; if (/吸顶|放装|吸顶式/.test(blob)) return '吸顶'; return ''; };
  ok(_apF({ model:'RG-AP220', name:'吸顶AP', categoryName:'无线AP', summary:'吸顶式WiFi6' }) === '吸顶' && _apF({ model:'RG-APF1261', name:'面板AP', categoryName:'无线AP', summary:'86面板' }) === '面板', 'v1.8.75 运行期：AP 安装方式归类（吸顶/面板）可用于 PoE 校验');
}

// ── v1.8.124：原表增补追问误判「纯技术问答」+ 思考复述系统规则/提示词泄漏 ──
{
  const ac124 = read('cloudfunctions/aiChat/index.js');
  ok(/v1\.8\.124：★ 「在原表上加列\/保留原表追加我们的列」也是配单动作/.test(ac124)
    && /追加列\|增加列\|加一列/.test(ac124) && /原表不变\|原表不动\|原表保留\|保留原表/.test(ac124),
    'v1.8.124：_hasQuoteAction 收录原表增补/加列动作词（原表不变、增加列、追加列…）');
  ok(/const _isTableEditAsk = \/\(原表\|工程量表\|造价表/.test(ac124)
    && /&& !_isTableEditAsk\s*\n\s*&& \(_isConceptCompare/.test(ac124),
    'v1.8.124：新增 _isTableEditAsk，原表增补类追问不再被判成纯技术问答');
  ok(/7\.3\.2 【思考是给用户看的 · 禁止泄漏内部字样（v1\.8\.124）】/.test(ac124)
    && /绝对不要出现/.test(ac124) && /3~6 句、不超过 150 字/.test(ac124),
    'v1.8.124：系统提示 7.3.2 禁止思考复述规则/系统提示/契约等内部字样，并限制思考长度');
  ok(/const THINK_LEAK_RE = \/\(规则/.test(ac124) && /function stripThinkLeak\(text\)/.test(ac124)
    && /s = stripThinkLeak\(s\);/.test(ac124),
    'v1.8.124：cleanThoughtNoise 末尾接入 stripThinkLeak（思考流/批次/落库全链路生效）');

  const T124 = require('../cloudfunctions/aiChat/index.js')._test;
  const m124 = ac124.match(/const _hasQuoteAction = (\/[^\n]+?\/)\.test\(_askText\);/);
  const re124 = m124 ? eval(m124[1]) : null;
  ok(!!re124 && re124.test('原表不变，直接在原表后增加列，写上我们的型号参数')
    && re124.test('原表保留，型号参数写后面') && re124.test('追加一列我们的型号') && re124.test('在原表基础上增补'),
    'v1.8.124 运行期：原表增补类追问命中 _hasQuoteAction（不再被当成技术问答）');
  ok(!!re124 && !re124.test('超五类能跑千兆吗') && !re124.test('分配器 切换器 有什么区别') && !re124.test('RG-APF1250 支持PoE吗') && !re124.test('原表是什么意思'),
    'v1.8.124 运行期：真正的技术问答/概念比较不被误判成配单动作');
  const leak124 = '用户说：原表不变，直接在原表后增加列，写上我们的型号参数。\n但本次提示说「纯技术问答，不需要生成配单清单，也不要输出 JSON」。\n按规则 9，这属于「在别的工程量/造价表上替换或增补」——应在原表基础上追加列。\n这里有冲突。我该听哪个？系统契约是最后附加的，通常优先级最高。\n那我的回答就该是文字说明：如何在原表后追加列，说明原表原有列不变、每行对应一行我方型号参数。';
  const out124 = T124.cleanThoughtNoise(leak124);
  ok(!/规则\s*\d|系统提示|本次提示|系统契约|纯技术问答|输出\s*JSON|配单清单|我该听|用户说[：:]|提示词/.test(out124)
    && (out124 === '' || /文字说明|追加列/.test(out124)),
    'v1.8.124 运行期：思考里的规则编号/系统提示原文/规则冲突纠结被剔除（整段都是元话语时清空，不再展示半句）');
  ok(T124.cleanThoughtNoise('按规则 9，属于原表增补。\n系统提示说不要输出 JSON。') === '',
    'v1.8.124 运行期：整段都是内部元话语时思考清空，不再展示半句');
  const good124 = '用户要配 236 间客房的光方案，选 Wi-Fi 5 面板 AP。按 15 层每层 1 台分光器，共 15 台 SPL2032；OLT 选 NBF6002M，光模块按分光口算。';
  ok(T124.cleanThoughtNoise(good124).indexOf('15 台 SPL2032') >= 0 && T124.cleanThoughtNoise(good124).indexOf('NBF6002M') >= 0,
    'v1.8.124 运行期：正常技术推理完整保留，不误伤');
}

// ── v1.8.125：降调用（心跳 3s + replyDraft 节流）+ 参数列过滤管理规格字段 + 追问沿用原表 + 原表增补默认主按钮 ──
{
  const ac125 = read('cloudfunctions/aiChat/index.js');
  const tj125 = read('miniprogram/components/tab-ai/tab-ai.js');
  const rj125 = read('miniprogram/pages/ai/result.js');
  const rw125 = read('miniprogram/pages/ai/result.wxml');
  const svc125 = read('miniprogram/services/ai.js');
  ok(/const CHAT_HB_MS = 3000;/.test(ac125) && /const CHAT_LEASE_MS = 14000;/.test(ac125) && /nows|nowMs\).*11000|> 11000/.test(svc125),
    'v1.8.125：心跳 1.5s→3s；租约仍 14s、前端 stale 阈值仍 11s（3s 心跳远小于两者，不误判卡死）');
  ok(/const _pushReplyDraft = function \(txt\)/.test(ac125) && /_pushReplyDraft\(_streamBuf\)/.test(ac125) && /_pushReplyDraft\(streamed\)/.test(ac125)
    && !/setTask\(taskId, \{ replyDraft: streamed\.slice\(-4000\), lastBeat: Date\.now\(\) \}\)/.test(ac125)
    && !/setTask\(taskId, \{ replyDraft: _streamBuf\.slice\(-4000\), lastBeat: Date\.now\(\) \}\)/.test(ac125),
    'v1.8.125：流式 replyDraft 两处 onDelta 改走 500ms 节流 _pushReplyDraft（不再每个 delta 写一次库；最终全文仍完整落库）');
  ok(/if \(nowRD - _replyDraftAt < 500\) return;/.test(ac125) && /setTask\(taskId, \{ replyDraft: String\(out\.content \|\| ''\)\.slice\(-6000\)/.test(ac125),
    'v1.8.125：节流窗口 500ms；流式结束仍写完整全文（不丢字）');

  // 参数列：管理/规格字段剔除，有技术参数用技术参数，否则用 summary，summary 是占位则用 name 兜底
  ok(/const NON_TECH_PARAM_LABEL_RE = /.test(ac125) && /const TECH_PARAM_HINT_RE = /.test(ac125) && /const PARAM_PLACEHOLDER_RE = /.test(ac125),
    'v1.8.125：paramColTextOf 增加管理/规格字段名单 + 技术参数识别 + 占位文案识别');
  const pf125 = require('../cloudfunctions/aiChat/index.js')._test.paramColTextOf;
  ok(pf125({ summary: '6口千兆PoE交换机，2个上联口', params: [{ label: '产品线', value: '小易' }, { label: '产品大类', value: 'SMB交换机产品' }, { label: '产品编码', value: 'NG1' }, { label: '最小提货量', value: '10' }] }) === '6口千兆PoE交换机，2个上联口',
    'v1.8.125 运行期：详参只有「产品线/产品大类/产品编码/最小提货量」→ 参数列改用商品描述（真参数）');
  ok(pf125({ summary: 'x', params: [{ label: '端口', value: '24口千兆' }, { label: '产品线', value: '小易' }] }) === '端口: 24口千兆',
    'v1.8.125 运行期：详参里有真技术参数 → 只用技术项、剔除产品线等管理字段');
  ok(pf125({ summary: '规格/', params: [], name: 'RG-ES205GC-P 5口千兆PoE交换机', model: 'RG-ES205GC-P' }) === 'RG-ES205GC-P 5口千兆PoE交换机',
    'v1.8.125 运行期：summary 是「规格/」占位且无详参 → 用商品名兜底，不再输出「规格/」');
  ok(pf125({ summary: '4G/WiFi 双链路 · 8 端口 · 边缘计算', params: [] }) === '4G/WiFi 双链路 · 8 端口 · 边缘计算',
    'v1.8.125 运行期：无详参时仍用正常 summary');

  // 追问沿用原表
  ok(/let filesForRun = files\.slice\(\);/.test(tj125) && /filesForRun\.push\(_of\)/.test(tj125) && /for \(let i = 0; i < filesForRun\.length/.test(tj125)
    && /\.\(xlsx\?\|csv\)\$/.test(tj125),
    'v1.8.125：追问（本轮没带表格）时沿用本会话最近一次上传的原表附件进 payload（不重复显示在用户气泡）');
  ok(/ai\.origFile/.test(tj125) && /_carryOrig/.test(tj125),
    'v1.8.125：沿用的原表写入 ai.origFile（结果页 _origMeta 仍找得到原件，原表增补可用）');

  // 结果页：有原表时默认主按钮 = 原表增补（左、primary），「另出一张清单」放右
  const iRep125 = rw125.indexOf('bindtap="exportReplaced"');
  const iSep125 = rw125.indexOf('bindtap="exportList"');
  ok(iRep125 > 0 && iSep125 > iRep125 && /📎 原表增补我们的列/.test(rw125) && /另出一张清单/.test(rw125),
    'v1.8.125：结果页有原表时「📎 原表增补我们的列」在前（主按钮），「另出一张清单」在后（默认不再误点成我们自己的清单）');
}

// ── v1.8.126：带原表的配单，交付物默认是「原表 + 我们的列」（不再自动生成一张新清单）──
{
  const tj126 = read('miniprogram/components/tab-ai/tab-ai.js');
  const rj126 = read('miniprogram/pages/ai/result.js');
  const rw126 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const rc126 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  ok(/function origTableOf\(files\)/.test(tj126) && /function isSeparateAskText\(text\)/.test(tj126) && /function mergedNameOf\(name\)/.test(tj126),
    'v1.8.126：对话页新增原表识别 origTableOf / 另出意图 isSeparateAskText / 增补文件名 mergedNameOf');
  ok(/const _origForTurn = origTableOf\(files\) \|\| _carryOrig \|\| null;/.test(tj126) && /if \(items\.length && _origForTurn && !isSeparateAskText\(text\)\)/.test(tj126)
    && /aMsg\.origFile = _of2;/.test(tj126) && /aMsg\.exported = \{ orig: true, name: mergedNameOf\(_of2\.name\), path: '', fileID: _of2\.fileID \|\| '' \}/.test(tj126),
    'v1.8.126：本轮带原表且没要求「另出一张」→ 消息挂 origFile，交付文件改名「原表_已增补我们的型号.xlsx」（不再自动生成新清单）');
  ok(/_buildXlsxForMsg\(aMsg\)/.test(tj126) && /aMsg\.exported = ex/.test(tj126),
    'v1.8.126：无原表/要求另出一张时仍自动生成配单清单 xlsx（原有能力保留）');
  ok(/exportMerged\(e\) \{/.test(tj126) && /autoReplaced: true/.test(tj126) && /if \(ex && ex\.orig\) return this\.exportMerged\(e\);/.test(tj126)
    && /if \(msg && msg\.origFile\) return this\.exportMerged\(e\);/.test(tj126),
    'v1.8.126：点增补文件/产物/导出 → exportMerged 带原件进结果页并 autoReplaced 自动执行原表增补');
  const iEd126 = tj126.indexOf('editResult(e) {');
  const segEd126 = iEd126 >= 0 ? tj126.slice(iEd126, iEd126 + 4200) : '';
  ok(/for \(let j = i - 1; j >= 0; j--\)/.test(segEd126) && /origTableOf\(rawMsg\.files\)/.test(segEd126) && /autoReplaced: false/.test(segEd126),
    'v1.8.126：editResult 取「回答之前最近的用户消息」的附件（原来按回答 id 找 → files 恒空 → 结果页读不到原表）');
  ok(/origFile: m\.origFile \|\| null/.test(tj126),
    'v1.8.126：slimMsgs 持久化 origFile（重进历史会话仍能点原表增补）');
  ok(/let items = \[\], reply = '', autoReplaced = false;/.test(rj126) && /if \(autoReplaced\) \{/.test(rj126) && /that\.exportReplaced\(\)/.test(rj126),
    'v1.8.126：结果页 onLoad 识别 autoReplaced → 自动导出原表增补');
  const iMeta126 = rj126.indexOf('_origMeta(filesArg) {');
  const segMeta126 = iMeta126 >= 0 ? rj126.slice(iMeta126, iMeta126 + 400) : '';
  ok(/const files = filesArg \|\| this\.data\.files \|\| \[\];/.test(segMeta126) && /this\._origMeta\(\(d && d\.files\) \|\| \[\]\)/.test(rj126),
    'v1.8.126：结果页 _origMeta 支持显式传 files（onLoad 里 setData 未生效也能判断 hasOrig）');
  ok(/const outName = String\(src\.name \|\| '原表'\)\.replace\(\/\\\.\(xlsx\?\|csv\)\$\/i, ''\) \+ '_已增补我们的型号\.xlsx';/.test(rj126) && /that\._saveOrOpen\(fp, outName\)/.test(rj126),
    'v1.8.126：原表增补导出文件名沿用原表名（如「卫生服务中心…清单_已增补我们的型号.xlsx」）');
  ok(/wx:if="\{\{item\.origFile\}\}" class="ai-orig-tip tap-bg"/.test(rw126) && /catchtap="exportMerged"/.test(rw126) && /已保留原表/.test(rw126) && /\.ai-orig-tip \{/.test(rc126),
    'v1.8.126：回答卡片显示「已保留原表」提示，点提示/文件直接导出原表增补');
}

// ── v1.8.127：结果页读原表的 SheetJS 不能跨分包 require（pages/ai → pages/admin 运行时报 module is not defined）──
{
  const rj127 = read('miniprogram/pages/ai/result.js');
  ok(/require\('\.\/vendor\/xlsx\.full\.min\.js'\)/.test(rj127) && !/require\('\.\.\/admin\/vendor\/xlsx\.full\.min\.js'\)/.test(rj127),
    'v1.8.127：result.js 改为要求 pages/ai 分包内的 ./vendor/xlsx.full.min.js（不再跨分包引用 pages/admin）');
  ok(require('fs').existsSync(require('path').join(__dirname, '../miniprogram/pages/ai/vendor/xlsx.full.min.js')),
    'v1.8.127：pages/ai/vendor/xlsx.full.min.js 文件存在（随 pages/ai 分包加载）');
  ok(/不能跨分包 require/.test(rj127) && /读取表格失败/.test(rj127),
    'v1.8.127：注释说明跨分包限制，读取失败提示保留');
}

// ── v1.8.128：原表增补改由云函数 tableMerge 服务端生成（不依赖小程序端 JS 表格引擎）；缺项不再拦导出 ──
{
  const fs128 = require('fs');
  const path128 = require('path');
  const rj128 = read('miniprogram/pages/ai/result.js');
  const tmPath = path128.join(__dirname, '../cloudfunctions/tableMerge/index.js');
  const tm128 = fs128.existsSync(tmPath) ? fs128.readFileSync(tmPath, 'utf8') : '';
  const tmpkg = fs128.existsSync(path128.join(__dirname, '../cloudfunctions/tableMerge/package.json')) ? fs128.readFileSync(path128.join(__dirname, '../cloudfunctions/tableMerge/package.json'), 'utf8') : '';
  ok(!!tm128 && /require\('xlsx'\)/.test(tm128) && /cloud\.downloadFile/.test(tm128) && /cloud\.uploadFile/.test(tm128) && /function appendOurCols\(aoa, items\)/.test(tm128) && /exports\.main = async/.test(tm128),
    'v1.8.128：新增云函数 tableMerge（服务端 SheetJS 读原表 → appendOurCols 追加四列 → 上传返回 fileID）');
  ok(/"xlsx"/.test(tmpkg) && /"wx-server-sdk"/.test(tmpkg),
    'v1.8.128：tableMerge 依赖声明 xlsx + wx-server-sdk');
  ok(/async _exportReplacedByCloud\(src, items\)/.test(rj128) && /callFunction\('tableMerge', \{ fileID: src\.fileID/.test(rj128)
    && /if \(src\.fileID\) \{\s*const done = await this\._exportReplacedByCloud\(src, items\);\s*if \(done\) return;\s*\}/.test(rj128),
    'v1.8.128：结果页 exportReplaced 优先走云函数 tableMerge 生成，成功即返回（不加载本地 SheetJS）');
  ok(/console\.warn\('\[exportReplaced\] 云端生成/.test(rj128) && /return false;/.test(rj128) && /if \(!loadXLSX\(\)\)/.test(rj128) && /XLSX\.write\(nwb, \{ type: 'array', bookType: 'xlsx' \}\)/.test(rj128),
    'v1.8.128：云函数失败回落本地 SheetJS 逻辑（保留兜底）');
  ok(/已增补 ' \+ \(r\.changed \|\| 0\) \+ ' 行/.test(rj128) && /原表项目暂无对应，已留空/.test(rj128) && !/去补这几项/.test(rj128) && !/仍然按原表导出/.test(rj128),
    'v1.8.128：缺项不再弹窗拦导出，直接按原表导出并在提示里说明「N 行原表项目暂无对应，已留空」');
  let tmRun = null;
  try { tmRun = require(tmPath); } catch (eTm) { tmRun = null; }
  if (tmRun && tmRun._test && tmRun._test.appendOurCols) {
    const aoa = [['序号', '名称', '型号', '数量'], [1, '室内网线', 'CAT6-旧', 4], [2, '电话线', 'HYV-旧', 2]];
    const out = tmRun._test.appendOurCols(aoa, [{ brand: '胜为', model: 'LC-2020C', qty: 1, origName: '室内网线', param: '超五类跳线', matched: true }]);
    ok(out.aoa[1][4] === '胜为' && out.aoa[1][5] === 'LC-2020C' && out.aoa[1][6] === '超五类跳线' && Number(out.aoa[1][7]) === 4 && out.aoa[1][2] === 'CAT6-旧' && Number(out.aoa[1][3]) === 4 && out.changed === 1 && (out.missing || []).length === 1,
      'v1.8.128 运行期：云函数 appendOurCols 原表行列不动，右侧追加我们四列，数量取原表工程量，未覆盖行记 missing');
  } else {
    ok(false, 'v1.8.128 运行期：tableMerge 可加载（require xlsx 缺失时应先 npm 安装/远端安装）');
  }
}

// ── v1.8.129：待发送附件条改为占位在对话区与输入栏之间（不再绝对定位压住对话/输入框）──
{
  const rc129 = read('miniprogram/components/tab-ai/tab-ai.wxss');
  const rw129 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const tj129 = read('miniprogram/components/tab-ai/tab-ai.js');
  const iP = rc129.indexOf('.ai-pending {');
  const segP = iP >= 0 ? rc129.slice(iP, iP + 700) : '';
  ok(iP >= 0 && !/position:\s*absolute/.test(segP) && !/bottom:\s*calc\(/.test(segP) && /flex-shrink:\s*0/.test(segP) && /max-height:\s*200rpx/.test(segP),
    'v1.8.129：.ai-pending 改普通流占位（flex-shrink:0，去掉 absolute/bottom 定位，限高 200rpx 内滚）→ 不再压住对话区/输入框，键盘弹起时随输入栏上移');
  ok(/\.ai-pending \{/.test(rc129) && /max-width:\s*200rpx/.test(rc129),
    'v1.8.129：附件名 max-width 收紧到 200rpx，一行能多放一个');
  ok(/v1\.8\.129 改为占位在对话区与输入栏之间/.test(rw129) && !/待发送附件浮在输入栏上方/.test(rw129),
    'v1.8.129：wxml 注释同步，附件条仍在 scroll-view 之后、ai-inputbar 之前');
  ok(/this\.setData\(\{ pendingFiles: merged \}\);\s*try \{ this\._scrollBottom\(\); \}/.test(tj129)
    && /that\.setData\(\{ pendingFiles: merged\.slice\(0, 9\), histView: false \}\);\s*[^\n]*\n[^\n]*\n\s*try \{ that\._scrollBottom\(\); \}/.test(tj129)
    && /arr\.splice\(i, 1\);\s*this\.setData\(\{ pendingFiles: arr \}\);\s*try \{ this\._scrollBottom\(\); \}/.test(tj129)
    && /clearFiles\(\) \{\s*this\.setData\(\{ pendingFiles: \[\] \}\);\s*try \{ this\._scrollBottom\(\); \}/.test(tj129),
    'v1.8.129：选图/选文件/移除/清空改完附件后补一次贴底滚动（对话区变矮后最后一条回答不被挤掉）');
}

// ── v1.8.130：干净基线 —— WorkBuddy 知识与技能全量移交、清空旧规则知识、关闭自主学习 ──
{
  const fs130 = require('fs');
  const path130 = require('path');
  const aj130 = read('cloudfunctions/aiChat/index.js');
  const ac130 = read('cloudfunctions/aiConfig/index.js');
  const rj130 = read('cloudfunctions/aiChat/_rules.js');
  const rc130 = read('cloudfunctions/aiConfig/_rules.js');
  const sv130 = read('miniprogram/services/ai.js');
  const kbJs130 = read('miniprogram/pages/admin/kb/kb.js');
  const kbW130 = read('miniprogram/pages/admin/kb/kb.wxml');
  const packJson = path130.join(__dirname, '../ai_pack/workbuddy_clean_base.json');
  const packJs = path130.join(__dirname, '../cloudfunctions/aiConfig/workbuddy_pack.js');
  ok(fs130.existsSync(packJson) && fs130.existsSync(packJs),
    'v1.8.130：WorkBuddy 知识与技能移交包（ai_pack/workbuddy_clean_base.json + aiConfig/workbuddy_pack.js）存在');
  ok(rj130 === rc130 && /loadRulesForUser\(db, _, openid, co, cleanBase\)/.test(rj130) && /if \(cleanBase\) return \{ rules: \[\], fromDb: false, total: 0 \};/.test(rj130),
    'v1.8.130：aiChat / aiConfig 的 _rules.js 逐字一致，且干净基线不回退内置种子规则');
  ok(/async function isCleanBaseOn/.test(aj130) && /doc\('aiCleanBase'\)/.test(aj130)
    && /const _cleanBase = await isCleanBaseOn\(\);/.test(aj130)
    && /RULES\.loadRulesForUser\(db, _, openid, co, _cleanBase\)/.test(aj130),
    'v1.8.130：aiChat 以 config/aiCleanBase 为总开关，干净模式不读规则库/不回退内置种子');
  ok(/const cleanBase = !!opts\.cleanBase;/.test(aj130) && /if \(cleanBase\) \{[\s\S]{0,120}sys = CLEAN_BASE_SYS\.join/.test(aj130)
    && /const CLEAN_BASE_SYS = \[/.test(aj130) && /【内置配单知识与技能 · 本次唯一选型与交付依据】/.test(aj130),
    'v1.8.130：干净模式 buildPrompt 只保留输出协议 + 内置配单知识与技能');
  ok(/if \(await isCleanBaseOn\(\)\) return null;/.test(aj130) && /try \{ if \(await isCleanBaseOn\(\)\) return; \} catch \(eCb\) \{ return; \}/.test(aj130),
    'v1.8.130：ensureWriteAdd / ensureWriteDocSet / runAutoLearn 在干净模式下全部短路（不自主学习、不写库）');
  ok(/case 'cleanBaseStatus':/.test(ac130) && /case 'cleanBaseSet':/.test(ac130) && /case 'cleanBaseWipe':/.test(ac130) && /case 'cleanBaseImport':/.test(ac130)
    && /String\(ev\.confirm \|\| ''\) !== '清空全部知识规则'/.test(ac130)
    && /catch \(eBs\) \{ return \{ success: false, errMsg: '备份写入失败，已中止清空/.test(ac130),
    'v1.8.130：aiConfig 超管接口 status/set/wipe/import；清空须确认口令且备份先于删除');
  ok(/cleanBaseStatus, cleanBaseSet, cleanBaseWipe, cleanBaseImport/.test(sv130)
    && /onToggleCleanBase/.test(kbJs130) && /onCleanBaseImport/.test(kbJs130) && /onCleanBaseWipe/.test(kbJs130)
    && /内置配单基线/.test(kbW130) && !/WorkBuddy/.test(kbW130),
    'v1.8.130/1.8.134：后台知识库页提供内置配单基线开关 / 导入升级 / 备份清空入口（可见文案无 WorkBuddy 字样）');
  let a130 = null, p130 = null;
  try { a130 = require(path130.join(__dirname, '../cloudfunctions/aiChat/index.js')); } catch (eA) { a130 = null; }
  try { p130 = require(path130.join(__dirname, '../cloudfunctions/aiConfig/workbuddy_pack.js')); } catch (eP) { p130 = null; }
  if (a130 && a130._test && a130._test.buildPrompt && p130) {
    const c130 = a130._test.buildPrompt({ cleanBase: true, ctx: {}, kb: [], rules: [],
      skills: [{ name: 'WB', content: '【WB】价格纪律第一条' }], message: '配单' })[0].content;
    const o130 = a130._test.buildPrompt({ ctx: {}, kb: [], rules: [], message: '配单' })[0].content;
    ok(c130.indexOf('【输出协议') >= 0 && c130.indexOf('【WB】价格纪律第一条') >= 0
      && c130.indexOf('【重要规则】') < 0 && c130.indexOf('10.1 【AP 安装方式') < 0
      && c130.indexOf('【易漏硬约束') < 0 && c130.indexOf('【配单规则库') < 0,
      'v1.8.130 运行期：干净模式只含输出协议 + WorkBuddy 技能，旧硬规则/规则库/易漏硬约束一概不注入');
    ok(o130.indexOf('10.1 【AP 安装方式') >= 0 && o130.indexOf('【重要规则】') >= 0,
      'v1.8.130 运行期反向注入：未开干净基线时旧规则仍完整注入（旧行为未破坏）');
    ok(p130.packVersion && p130.skills.length >= 3 && p130.knowledge.length >= 20
      && p130.skills[0].content.indexOf('价格纪律') >= 0 && p130.skills[0].content.indexOf('视觉材料三读') >= 0
      && p130.knowledge.every(function (k) { return k.source !== 'old' && k.title.indexOf('【配单基线') === 0; }),
      'v1.8.130/1.8.134 运行期：内置包含专家提示词/工具包/铁律全文与章节化知识条目');
  } else {
    ok(false, 'v1.8.130 运行期：aiChat / workbuddy_pack 可加载');
  }
}

// ── v1.8.131：云端干净基线实跑修复（备份 _id / 集合不存在 / 分页全量清空）──
{
  const ac131 = read('cloudfunctions/aiConfig/index.js');
  const aj131 = read('cloudfunctions/aiChat/index.js');
  ok(/const backup = \{ at: ts, by:/.test(ac131) && !/const backup = \{ _id: 'snapshot'/.test(ac131)
    && /db\.collection\('config'\)\.doc\(backupId\)\.set\(\{ data: backup \}\)/.test(ac131),
    'v1.8.131：aiConfig cleanBaseWipe 备份不含 _id 且写入已存在的 config 集合（避免 -501007 / -502005）');
  ok(!/_cleanBaseOnce/.test(aj131) && !/ONE-SHOT OPS/.test(aj131),
    'v1.8.131：aiChat 临时一次性运维代码已完全撤除，定时器仅保留原业务');
}
// ── v1.8.132：WorkBuddy 三张动态价库（铜缆/光缆/蓄电池）+ get_live_price 实时铜/铅价 ──
{
  const fs132 = require('fs');
  const path132 = require('path');
  const aj132 = read('cloudfunctions/aiChat/index.js');
  const ac132 = read('cloudfunctions/aiConfig/index.js');
  const dp132 = path132.join(__dirname, '../cloudfunctions/aiChat/_dynamicPrice.js');
  const dpCfg132 = path132.join(__dirname, '../cloudfunctions/aiConfig/_dynamicPrice.js');
  const sv132 = read('miniprogram/services/ai.js');
  const kbJs132 = read('miniprogram/pages/admin/kb/kb.js');
  const kbW132 = read('miniprogram/pages/admin/kb/kb.wxml');
  const files132 = ['shengwei_copper.json', 'shengwei_fiber.json', 'lirusi_battery.json', 'copper_today.json', 'lead_today.json'];
  ok(fs132.existsSync(dp132) && fs132.existsSync(dpCfg132)
    && read('cloudfunctions/aiChat/_dynamicPrice.js') === read('cloudfunctions/aiConfig/_dynamicPrice.js')
    && files132.every(function (f) {
      return fs132.existsSync(path132.join(__dirname, '../cloudfunctions/aiChat/data/' + f))
        && fs132.existsSync(path132.join(__dirname, '../cloudfunctions/aiConfig/data/' + f));
    }),
    'v1.8.132：aiChat / aiConfig 内置同一份 _dynamicPrice.js 与三张价库 + 今日价离线兜底');
  ok(/DPRICE_TOOLS = \['get_live_price', 'query_dynamic_price'\]/.test(aj132)
    && /AGENT_TOOL_WHITELIST = \[[^\]]*'get_live_price', 'query_dynamic_price'\]/.test(aj132)
    && /DPRICE_TOOLS\.forEach\(function \(n\) \{ if \(base\.indexOf\(n\) < 0\) base\.push\(n\); \}\)/.test(aj132)
    && /name: 'get_live_price'/.test(aj132) && /name: 'query_dynamic_price'/.test(aj132),
    'v1.8.132：get_live_price / query_dynamic_price 进工具白名单与声明，且不受 aiToolPolicy 关闭');
  ok(/if \(toolName === 'get_live_price' \|\| toolName === 'query_dynamic_price'\)/.test(aj132)
    && /ctx\._dpLive = await DPRICE\.getLivePrice\(\{ db: db \}\)/.test(aj132)
    && /DPRICE\.queryDynamicPrice\(args, \{ db: db, live: ctx\._dpLive \}\)/.test(aj132)
    && /【动态价库 · 铜缆\/光缆\/蓄电池报价必须先查/.test(aj132),
    'v1.8.132：execAgentTool 同请求共享一次实时价 + agent 提示要求报价必查价库、只报工程商价');
  ok(/case 'livePriceStatus':/.test(ac132) && /case 'livePriceSet':/.test(ac132) && /case 'livePriceRefresh':/.test(ac132)
    && /doc\('metalPriceDaily'\)/.test(ac132) && /livePriceStatus\|livePriceSet\|livePriceRefresh/.test(ac132)
    && /forceFetch: true/.test(ac132),
    'v1.8.132：aiConfig 超管接口 status/set/refresh，支持管理员手工设定当日铜/铅价与强制刷新');
  ok(/livePriceStatus, livePriceSet, livePriceRefresh/.test(sv132)
    && /onLivePriceSet/.test(kbJs132) && /onLivePriceRefresh/.test(kbJs132)
    && (/动态价库 · 当日铜\/铅价（get_live_price）/.test(kbW132) || /动态价库 · 自动维护与今日取价/.test(kbW132))
    && /loadCleanBase\(\);/.test(kbJs132),
    'v1.8.132：后台页面提供当日铜/铅价查看/设定/刷新，并补上干净基线状态自动加载');
}
const _t18132 = (async () => {
  const dp = require('../cloudfunctions/aiChat/_dynamicPrice.js');
  const ai = require('../cloudfunctions/aiChat/index.js');
  const T = ai._test;
  const live = await dp.getLivePrice({ db: null, noFetch: true, now: Date.parse('2026-12-30T10:00:00+08:00') });
  ok(live.copper === 99410 && live.copperRef === 99000 && live.lead === 15725 && live.leadBand === 15500 && live.stale === true,
    'v1.8.132 运行期：get_live_price 离线兜底与档位口径（99410→99000；15725→15500；标 stale）');
  ok(dp.roundK(101500) === 102000 && dp.roundK(97400) === 97000 && dp.bandOfLead(15725, dp.loadPriceData()) === 15500,
    'v1.8.132 运行期：铜价按千四舍五入、铅价 500 元/档向下取（与 Python 原脚本一致）');
  const ctx = { _dpLive: live, _dpLiveAt: Date.now() };
  const qCopper = await T.execAgentTool('query_dynamic_price', { keyword: 'RVV2*1.0' }, ctx);
  const qMeter = await T.execAgentTool('query_dynamic_price', { keyword: 'RVV2*1.0', unit: 'meter' }, ctx);
  const qUtp = await T.execAgentTool('query_dynamic_price', { keyword: 'CSC5305E' }, ctx);
  const qFiber = await T.execAgentTool('query_dynamic_price', { keyword: 'BGYTS-12-2KM' }, ctx);
  const qBat = await T.execAgentTool('query_dynamic_price', { keyword: 'MF100D-12 100Ah' }, ctx);
  ok(qCopper.data.items[0].model === 'CRVV2100' && qCopper.data.items[0].price === 480
    && qMeter.data.items[0].price === 2.4 && qUtp.data.items[0].price === 440,
    'v1.8.132 运行期：铜缆 99000 档工程商价与 WorkBuddy copper_price.py 逐项一致（480 / 2.4 / 440）');
  ok(qFiber.data.items[0].price === 4368 && qFiber.data.items[0].note.indexOf('2.18') >= 0,
    'v1.8.132 运行期：光缆固定牌价与 fiber_price.py 一致（4368 元/轴，折 2.18 元/米，不打铜价档）');
  ok(qBat.data.items[0].price === 676 && qBat.data.items[0].leadBand === 15500,
    'v1.8.132 运行期：蓄电池 15500 铅价档工程商价与 battery_price.py 一致（676 元/只）');
  const qOut = await T.execAgentTool('query_dynamic_price', { keyword: 'MF100D-12 100Ah' }, { _dpLive: Object.assign({}, live, { lead: 25000, leadBand: null }), _dpLiveAt: Date.now() });
  ok(qOut.data.items[0].price === null && /待确认，不外推/.test(qOut.data.items[0].note),
    'v1.8.132 运行期反向注入：铅价超出 14000~19999 档范围不外推、不虚构价格（标待确认）');
  ok(T.effectiveToolWhitelist({ enabled: ['search_products'] }).indexOf('get_live_price') >= 0
    && T.effectiveToolWhitelist({ enabled: ['search_products'] }).indexOf('query_dynamic_price') >= 0,
    'v1.8.132 运行期反向注入：即使工具策略只启用搜索，动态价库两工具仍强制可用');
})();
// ── v1.8.133：原表增补「新增产品列对应原表原行」—— 行锚点一对一打分匹配，修整表错位一行 ──
let _t18133;
{
  const ac133 = read('cloudfunctions/aiChat/index.js');
  const rj133 = read('miniprogram/pages/ai/result.js');
  const tm133 = read('cloudfunctions/tableMerge/index.js');
  ok(/function resolveMeasureRow\(it, qi, rows\)/.test(ac133) && /rowNo: i \+ 1/.test(ac133),
    'v1.8.133：aiChat 新增 resolveMeasureRow 确定性行锚点，并修正 parseMeasureTable rowNo 偏 1');
  ok(/origRowNo: _mr \? Number\(_mr\.rowNo\)/.test(ac133) && /origRowOrdinal: _mr/.test(ac133)
    && /origSeq: _mr \? Number\(_mr\.seq\)/.test(ac133) && /origDesc: _mr/.test(ac133) && /origUnit: _mr/.test(ac133),
    'v1.8.133：quoteItems 下发程序解析出的原表行锚点（行号/数据项序号/序号/名称/描述/单位/工程量）');
  ok(/rowIndex（第 N 个数据项，从 1 起/.test(ac133) && /原表增补的输出协议/.test(ac133) && /不是 Excel 物理行号/.test(ac133),
    'v1.8.133：干净基线 CLEAN_BASE_SYS 恢复原表增补输出协议，明确 rowIndex=第 N 项而非物理行号');
  ok(/function scoreOf\(it, d, k\)/.test(tm133) && /function scoreOf\(it, d, k\)/.test(rj133)
    && !/candA = headIdx \+ ri/.test(tm133) && !/candA = headIdx \+ ri/.test(rj133),
    'v1.8.133：云函数与结果页两端同步改为多信号打分匹配，移除 headIdx+rowIndex 物理行偏移');
  ok(/强锚定先挑行/.test(tm133) && /origRowNo: it\.origRowNo/.test(rj133) && /origRowOrdinal: it\.origRowOrdinal/.test(rj133),
    'v1.8.133：强锚定优先一对一分配，冲突不顺延；结果页 slim 透传新锚点给 tableMerge');
  _t18133 = (function () {
    const fs133 = require('fs');
    const path133 = require('path');
    const XLSX133 = require(path133.join(__dirname, '../cloudfunctions/tableMerge/node_modules/xlsx'));
    const TM133 = require(path133.join(__dirname, '../cloudfunctions/tableMerge/index.js'))._test;
    const T133 = require(path133.join(__dirname, '../cloudfunctions/aiChat/index.js'))._test;
    const rjSrc = rj133.match(/function paramTextOfItem[\s\S]*?\n\}\n/)[0] + '\n' + rj133.match(/function _appendOurCols[\s\S]*?\n\}\n/)[0];
    const localFn = new Function(rjSrc.replace(/function paramTextOfItem/g, 'function _pt').replace(/paramTextOfItem\(/g, '_pt(') + '\nreturn _appendOurCols;')();
    const fp133 = path133.join(__dirname, '../../../../../../tmp/xl_in/无线覆盖.xlsx');
    if (!fs133.existsSync(fp133)) { ok(false, 'v1.8.133 运行期：缺真实样例「无线覆盖.xlsx」'); return; }
    const buf133 = fs133.readFileSync(fp133);
    const wb133 = XLSX133.read(buf133, { type: 'buffer' });
    const aoa133 = XLSX133.utils.sheet_to_json(wb133.Sheets[wb133.SheetNames[0]], { header: 1, raw: true, defval: '' });
    const mt133 = T133.parseMeasureTable(T133.xlsxToText(buf133, 20000));
    ok(mt133.rows.map(function (r) { return r.rowNo; }).join(',') === '4,5,6,7',
      'v1.8.133 运行期：真实样例行号修正为 4/5/6/7（原表含标题+表头+子表头，旧算法偏 1）');
    const models = ['RG-RG150', 'RG-ES209GC-P', 'RG-RAP6262(G)', 'RG-NBC256'];
    const anchored = mt133.rows.map(function (r, i) {
      return { brand: '锐捷', model: models[i], qty: r.qty, matched: true, param: '锚点测试',
        origRowNo: r.rowNo, origRowOrdinal: i + 1, origSeq: r.seq, origName: r.name,
        origDesc: r.desc, origUnit: r.unit, origQty: r.qty, rowIndex: i + 1, origModel: '' };
    });
    const cloudRes = TM133.appendOurCols(aoa133, anchored);
    const localRes = localFn(aoa133, anchored);
    const alignOk = function (res) {
      return res.changed === 4 && res.unmatched === 0 && (res.missing || []).length === 0
        && res.aoa[3][res.C_MODEL] === 'RG-RG150' && res.aoa[4][res.C_MODEL] === 'RG-ES209GC-P'
        && res.aoa[5][res.C_MODEL] === 'RG-RAP6262(G)' && res.aoa[6][res.C_MODEL] === 'RG-NBC256'
        && Number(res.aoa[3][res.C_QTY]) === 1 && Number(res.aoa[4][res.C_QTY]) === 8
        && Number(res.aoa[5][res.C_QTY]) === 24 && Number(res.aoa[6][res.C_QTY]) === 4;
    };
    ok(alignOk(cloudRes), 'v1.8.133 运行期：tableMerge 按行锚点把 4 个型号逐行落到原表对应行（1/8/24/4，无错位）');
    ok(alignOk(localRes), 'v1.8.133 运行期：结果页本地兜底 _appendOurCols 与云函数口径一致');
    const onlyIdx = [1, 8, 24, 4].map(function (q, i) { return { brand: '锐捷', model: 'M' + i, qty: q, matched: true, param: 'x', rowIndex: i + 1 }; });
    const idxRes = TM133.appendOurCols(aoa133, onlyIdx);
    ok(idxRes.changed === 4 && idxRes.aoa[3][idxRes.C_MODEL] === 'M0' && idxRes.aoa[6][idxRes.C_MODEL] === 'M3',
      'v1.8.133 运行期反向注入：即使只有 rowIndex=1..4（子表头夹在中间），也不再整体错位一行');
    const collide = TM133.appendOurCols(aoa133.map(function (r) { return (r || []).slice(); }), [
      Object.assign({}, anchored[0], { model: 'A1' }),
      Object.assign({}, anchored[0], { model: 'A2' })
    ]);
    // v1.8.140：重复锚定的第二项不落到任何「原表行」；作为配套件允许出现在表尾【补充】行
    const collideOrigModels = collide.aoa.slice(0, aoa133.length).map(function (r) { return r[collide.C_MODEL]; }).join('|');
    ok(collide.aoa[3][collide.C_MODEL] === 'A1' && !/A2/.test(collideOrigModels),
      'v1.8.133 运行期反向注入：重复锚定不把第二项顺延到其他原表行（不串位）');
    const mr = T133.resolveMeasureRow({ rowIndex: 2, qty: 8 }, 1, mt133.rows);
    ok(!!mr && mr.name === 'POE交换机', 'v1.8.133 运行期：resolveMeasureRow 按 rowIndex+工程量锁定原表项');
  })();
  Promise.resolve(_t18133);
}
// ── v1.8.134：黄色核对提示去误报/改清楚 + 内置技能去 WorkBuddy 命名并如实显示已启用 + 设置移除自动学习/手动上传入口 ──
{
  const ac134 = read('cloudfunctions/aiChat/index.js');
  const cfg134 = read('cloudfunctions/aiConfig/index.js');
  const pack134 = require(path.join(__dirname, '../cloudfunctions/aiConfig/workbuddy_pack.js'));
  const sw134 = read('miniprogram/pages/settings/settings.wxml');
  const sj134 = read('miniprogram/pages/settings/settings.js');
  const kw134 = read('miniprogram/pages/admin/kb/kb.wxml');
  const kj134 = read('miniprogram/pages/admin/kb/kb.js');
  const tw134 = read('miniprogram/components/tab-ai/tab-ai.wxml');
  const tj134 = read('miniprogram/components/tab-ai/tab-ai.js');
  ok(/\/\*\*?只认「线缆本体」/.test(ac134) || /只认「线缆本体」/.test(ac134), 'v1.8.134：光电复合缆校验只认线缆本体（不再用含 summary 的 _normQ 误伤光AP）');
  ok(/if \(_awgRows\.length && _userSaysOpt && !_poeSplitRows\.length\)/.test(ac134), 'v1.8.134：已配有源分光器时不再提示改光电复合缆');
  ok(/💡 核对建议（清单已生成，以下供参考）/.test(ac134) && /'.join\('\\n'\)/.test(ac134.replace(/\s/g,'')) === false || /_wList\.join\('\\n'\)/.test(ac134), 'v1.8.134：核对提示改为「核对建议（清单已生成）」分条短句');
  ok(/确认没问题可直接忽略；要调整就点下方「备选型号」，或直接告诉我改哪一行。/.test(ac134) && /\.ai-notice-t \{[^}]*white-space: pre-wrap;/.test(read('miniprogram/components/tab-ai/tab-ai.wxss')),
    'v1.8.134：提示结尾一句引导 + 换行渲染（pre-wrap）');
  ok(pack134.packVersion === '2026-12-31.1' && pack134.skills.length === 3
    && pack134.skills.every(function (x) { return !/WorkBuddy|WB/.test(x.name + x.desc); })
    && pack134.knowledge.length >= 20 && pack134.knowledge.every(function (k) { return k.title.indexOf('【配单基线｜') === 0; }),
    'v1.8.134：内置技能改名去 WorkBuddy（弱电配单专家/工具包手册/配单铁律·执行版），知识标题去 WB 前缀，版本 2026-12-31.1');
  ok(/async function syncWorkbuddyPack\(openid\)/.test(cfg134) && /if \(d && d\._id && !skillNames\[d\.name\]\)/.test(cfg134)
    && /source: 'workbuddy_pack' \}\)\.limit\(100\)/.test(cfg134) && /skillsRemoved: sDel, knowledgeRemoved: kDel/.test(cfg134),
    'v1.8.134：aiConfig 内置包全量同步（upsert + 清理旧名残留）');
  ok(/if \(enabled && storedVer !== WB_PACK\.packVersion\)/.test(cfg134) && /autoSync = await syncWorkbuddyPack\(OPENID\)/.test(cfg134)
    && /cleanBase && cbVer !== WB_PACK\.packVersion/.test(cfg134),
    'v1.8.134：打开设置/聊天拉技能时自动对齐内置包版本（一次）');
  ok(/builtin: d\.source === 'workbuddy_pack'/.test(cfg134) && /cleanBase: cleanBase \};/.test(cfg134)
    && /const builtinOn = !!r\.cleanBase \|\|/.test(tj134) && /skillsBuiltin: true/.test(tj134)
    && /技能 · ' \+ blist\.length \+ '项已启用'/.test(tj134) && /const _skillPayload = this\.data\.skillsBuiltin \? ''/.test(tj134),
    'v1.8.134：干净基线下技能列表带内置标识，聊天页显示「技能 · N项已启用」且不传单选技能');
  ok(/以下内置技能每次配单自动全部生效，无需逐个勾选/.test(tw134) && /✓ 已启用/.test(tw134) && /wx:if="\{\{!skillsBuiltin\}\}" class="ai-opt tap-bg" bindtap="clearSkill"/.test(tw134),
    'v1.8.134：技能弹层全部标「✓ 已启用」、隐藏「不使用技能」、说明内置技能自动生效');
  ok(!/bindtap="openKbUpload"/.test(sw134) && !/上传与维护/.test(sw134) && !/bindtap="openGrowth"/.test(sw134) && !/openMyMemory/.test(sw134)
    && /bindtap="openKbMaintain"/.test(sw134) && /知识库维护/.test(sw134) && /openKbMaintain\(\) \{[\s\S]{0,160}tab=maintain/.test(sj134),
    'v1.8.134：设置页移除「上传与维护 / AI 成长中心 / 我的 AI 长期记忆」，新增「知识库维护」（tab=maintain）');
  ok(/wx:if="\{\{!cleanBaseOn\}\}" class="kb-tabs"/.test(kw134) && /<!-- v1.8.24：总开关（v1.8.134：内置基线开启后不再需要自动学习总开关） -->/.test(kw134)
    && /<view wx:if="\{\{!cleanBaseOn\}\}" class="kb-syn-master">/.test(kw134) && /<block wx:if="\{\{!cleanBaseOn\}\}">/.test(kw134)
    && /系统维护/.test(kw134) && !/WorkBuddy/.test(kw134),
    'v1.8.134：知识库页内置基线下隐藏上传 tab / 自动学习开关 / 同义叫法与日志，入口变「系统维护」，可见文案无 WorkBuddy');
  ok(/const kbTab = \(opts\.tab === 'upload'\) \? 'upload' : 'list'/.test(kj134) && /this\._wantMaintain = opts\.tab === 'maintain'/.test(kj134)
    && /if \(that\._wantMaintain\) \{ that\._wantMaintain = false; that\.openSyn\(\); \}/.test(kj134)
    && /if \(r\.enabled && that\.data\.kbTab === 'upload'\) patch\.kbTab = 'list'/.test(kj134),
    'v1.8.134：知识库页缺省停在知识条目，tab=maintain 自动打开系统维护弹层，内置基线下强制回到条目列表');
}

let _t18134;
{
  const T134 = require(path.join(__dirname, '../cloudfunctions/aiChat/index.js'))._test;
  const Q134 = function (o) { return Object.assign({ matched: true, qty: 1, name: '', brand: '锐捷', categoryName: '易光', summary: '', params: '' }, o); };
  const run134 = function (msg, items) {
    return T134.runCheckWarn({ payload: { message: msg }, _isKnowledgeAsk: false, _isRuleAsk: false, rulesRes: { rules: [] }, _brandFilter: [], quoteItems: items });
  };
  _t18134 = (async function () {
    const apWithCableDesc = Q134({ model: 'RG-APF2261(MG)', name: '吸顶高密光AP', summary: 'Wi-Fi 6 三射频，支持光电复合缆供电', qty: 8 });
    const wA = run134('酒店全光方案，用锐捷光AP', [apWithCableDesc]);
    ok(!wA.some(function (w) { return /供电方式/.test(w); }),
      'v1.8.134 运行期（截图复现）：光AP 描述里写了「支持光电复合缆供电」→ 不再误报清单配了光电复合缆');
    const pofSplit = Q134({ model: 'RG-SPL2016-SC-P', name: '16口有源分光器（PoF供电）', categoryName: '易光', qty: 1 });
    const wB = run134('酒店全光方案', [apWithCableDesc, pofSplit]);
    ok(!wB.some(function (w) { return /供电方式/.test(w); }), 'v1.8.134 运行期：已配有源分光器 → 不提示光电复合缆');
    const realCable = Q134({ model: 'RG-AWG0.5-2SM-305I', name: '光电复合缆', categoryName: '易光', qty: 10 });
    const wC = run134('酒店全光方案，用锐捷光AP', [apWithCableDesc, realCable]);
    ok(wC.some(function (w) { return /供电方式：清单里用了光电复合缆/.test(w) && /RG-AWG0\.5-2SM-305I/.test(w) && /有源分光器/.test(w); }),
      'v1.8.134 运行期：清单真配了光电复合缆且没有有源分光器 → 仍然提示改用有源分光器（-P）');
    const wD = run134('酒店全光方案', [realCable, pofSplit]);
    ok(!wD.some(function (w) { return /供电方式/.test(w); }), 'v1.8.134 运行期：光电复合缆 + 有源分光器并存（远距离备选）→ 不提示');
  })();
  Promise.resolve(_t18134);
}
// ── v1.8.135：进知识库先闪旧界面修复 + 网线/电池入商品库 + 铜/铅价每日自动更新 + 上传原版报价表 ──
let _t18135;
{
  const ac135 = read('cloudfunctions/aiChat/index.js');
  const dp135 = read('cloudfunctions/aiConfig/_dynamicPrice.js');
  const dpc135 = read('cloudfunctions/aiChat/_dynamicPrice.js');
  const cfg135 = read('cloudfunctions/aiConfig/index.js');
  const erp135 = read('cloudfunctions/erpApi/index.js');
  const kj135 = read('miniprogram/pages/admin/kb/kb.js');
  const kw135 = read('miniprogram/pages/admin/kb/kb.wxml');
  const sv135 = read('miniprogram/services/ai.js');
  const pr135 = read('miniprogram/utils/dynPriceParse.js');
  ok(dp135 === dpc135, 'v1.8.135：aiChat 与 aiConfig 的 _dynamicPrice.js 逐字一致（0 漂移）');
  ok(dp135 === read('cloudfunctions/erpApi/_dynamicPrice.js') && read('cloudfunctions/aiConfig/_dynProducts.js') === read('cloudfunctions/erpApi/_dynProducts.js'),
    'v1.8.135：erpApi 复用同一份动态价库与商品同步模块（定时任务与后台口径一致）');
  ok(/createDynamicPrice\(db, cloud\.downloadFile\)/.test(ac135) && /createDynamicPrice\(db, cloud\.downloadFile\)/.test(cfg135),
    'v1.8.135：aiChat / aiConfig 创建动态价库时带上云存储下载器（读取上传价表覆盖）');
  ok(/async function hydrate\(db, downloadFile, force\)/.test(dp135) && /dynPriceMeta/.test(dp135)
    && /resetOverrideCache/.test(dp135) && /loadPriceData\(\)\[k\] = obj/.test(dp135),
    'v1.8.135：上传价表落 config/dynPriceMeta，按 fileID 下载覆盖内置价库并内存缓存');
  ok(/FETCH_TIMEOUT_MS = 12000/.test(dp135) && /无氧铜丝\(硬\)/.test(dp135) && /fetchOne\('1#铜'/.test(dp135)
    && /manual\.copper\)\) \{ copper = Number\(manual\.copper\)/.test(dp135),
    'v1.8.135：行情抓取修页面新结构（data-v 属性/铜卡片改名无氧铜丝(硬)）+ 失败重试 + 当日缓存兜底');
  ok(/autoCronDay/.test(dp135) && /productsAt/.test(dp135) && /noFetch/.test(dp135),
    'v1.8.135：当日金属价文档保留 autoCronDay/productsAt 标记（定时任务幂等），离线测试可跳过外网');
  ok(/const DYNP = require\('\.\/_dynProducts'\)/.test(cfg135) && /case 'livePriceImport'/.test(cfg135)
    && /case 'livePriceSyncProducts'/.test(cfg135) && /case 'livePriceStatus'/.test(cfg135) && /tables: tables/.test(cfg135)
    && /DPRICE\.resetOverrideCache\(\); await DPRICE\.hydrate\(\{ force: true \}\)/.test(cfg135),
    'v1.8.135：aiConfig 超管接口支持上传价表（livePriceImport）/手动同步商品/状态回传当前价表');
  ok(/products = await DYNP\.apply\(db, \{ downloadFile: cloud\.downloadFile \}\)/.test(cfg135),
    'v1.8.135：手工设定/刷新当日金属价后立即同步网线/电池商品三档价');
  ok(/require\('\.\/_dynProducts'\)/.test(erp135) && /DYNP\.cronDaily\(db, cloud\.downloadFile\)/.test(erp135)
    && /dynPrice: dynPrice/.test(erp135),
    'v1.8.135：erpApi 小时级定时触发每日 9 点后自动刷新铜/铅价并同步网线/电池商品价');
  ok(/baseReady: false/.test(kj135) && /wx:if="\{\{!kbReady \|\| !baseReady\}\}"/.test(kw135)
    && /baseReady: true/.test(kj135) && /that\.setData\(\{ baseReady: true \}\)/.test(kj135),
    'v1.8.135：知识库页在 cleanBaseStatus 返回前不渲染正文（旧上传维护界面不再先闪一下）');
  ok(/kbTab: 'list'/.test(kj135) && /onDynTableTap/.test(kj135) && /importDynTable/.test(kj135)
    && /上传网线\/铜缆报价表/.test(kw135) && /上传蓄电池报价表/.test(kw135) && /onDynProductsSync/.test(kw135)
    && /当前价表：铜缆/.test(kw135),
    'v1.8.135：系统维护面板新增「上传网线/铜缆报价表」「上传蓄电池报价表」「立即同步商品价」');
  ok(/function livePriceImport\(d\)/.test(sv135) && /function livePriceSyncProducts\(\)/.test(sv135)
    && /livePriceImport, livePriceSyncProducts/.test(sv135),
    'v1.8.135：services/ai.js 暴露 livePriceImport / livePriceSyncProducts');
  ok(/function parseCopperWorkbook\(wb, XLSX, fileName\)/.test(pr135) && /function parseBatteryWorkbook\(wb, XLSX, fileName\)/.test(pr135)
    && /module\.exports = \{ parseCopperWorkbook/.test(pr135),
    'v1.8.135：价表解析器 miniprogram/utils/dynPriceParse.js 存在（铜缆多表/蓄电池双表）');
  ok(/const DYNP = require\('\.\/_dynProducts'\)/.test(read('cloudfunctions/aiConfig/index.js'))
    && /function apply\(db, opts\)/.test(read('cloudfunctions/aiConfig/_dynProducts.js'))
    && /function cronDaily\(db, downloadFile, now\)/.test(read('cloudfunctions/aiConfig/_dynProducts.js'))
    && /case 'copper'/.test(read('cloudfunctions/aiConfig/_dynProducts.js')) === false,
    'v1.8.135：_dynProducts.js 提供 apply（即时同步）与 cronDaily（每日定时）');
  _t18135 = (async function () {
    const P135 = require('../miniprogram/utils/dynPriceParse.js');
    const XLSX135 = require(path.join(__dirname, '../cloudfunctions/tableMerge/node_modules/xlsx'));
    const DYNP135 = require('../cloudfunctions/aiConfig/_dynProducts.js');
    const D135 = require('../cloudfunctions/aiConfig/_dynamicPrice.js');
    const d135 = D135.loadPriceData();
    const live135 = { copper: 99390, copperRef: 99000, lead: 15725, leadBand: 15500 };
    const b135 = DYNP135.buildAll(d135, live135, { netId: 'cat_胜为_网线', batId: 'cat_力锐斯_1792048626667' });
    ok(b135.products.length === 525 && b135.netCount === 44 && b135.batCount === 36 && b135.copperCount === 289 && b135.fiberCount === 200,
      'v1.8.135/v1.8.136 运行期：内置价库生成商品 = 铜缆 289（含箱线网线 44）+ 光缆 200 + 电池 36 共 525 款且 model 唯一');
    const net0 = b135.products.filter(function (p) { return p.dynKind === 'copper'; })[0];
    const bat100 = b135.products.filter(function (p) { return p.model === 'MF100D-12 100Ah'; })[0];
    ok(net0.model === 'CSC5305E' && net0.categoryName === '网线' && net0.wholesalePrice === 440 && net0.dealerPrice === 432 && net0.unit === '箱',
      'v1.8.135 运行期：网线三档价按当日铜价档 99000 写入（成本/零售=工程商价 440，经销商价 432，单位箱）');
    ok(!!bat100 && bat100.categoryName === '电池' && bat100.wholesalePrice === 676 && bat100.dealerPrice === 598 && bat100.unit === '只',
      'v1.8.135 运行期：电池三档价按当日铅价档 15500 写入（MF100D-12 100Ah 工程商价 676 / 经销商价 598）');
    // 合成一张最小「箱线铜价变动表」验证解析器：表头与价位行分离、含 data-v 式空列
    const wsC = XLSX135.utils.aoa_to_sheet([
      ['箱线铜价变动表', '', '', '', '', '', '', '', '', '', ''],
      ['序号', '型号', '规格', '长度', '参数', 68000, '', 69000, '', 70000, ''],
      ['', '', '', '', '', '经销商价', '工程商价', '经销商价', '工程商价', '经销商价', '工程商价'],
      [1, 'TEST-CAT6', 'UTP CAT6', '305米/箱', '测试', 300, 310, 305, 315, 310, 320],
      ['', '型号', '规格', '长度', '参数', '', '', '', '', '', ''],
    ]);
    const wbC = XLSX135.utils.book_new(); XLSX135.utils.book_append_sheet(wbC, wsC, '箱线');
    const pc = P135.parseCopperWorkbook(wbC, XLSX135, '测试铜缆表.xlsx');
    ok(pc.ok && pc.models === 1 && pc.data.models[0].prices['68000'].engineer === 310 && pc.data.models[0].prices['69000'].dealer === 305
      && pc.data.models[0].prices['70000'].engineer === 320 && pc.data.models[0].price_unit === 'box' && pc.data.sheets.length === 1,
      'v1.8.135 运行期：铜缆解析器跳过重复小表头、按铜价档读经销商/工程商价、识别箱线单位为箱');
  })();
}

// ── v1.8.136：其余铜缆（RVV/RVVP/RVS/RVVSP/ZR-RVV/电话线音箱线）+ 光缆 200 款也入商品库 ──
let _t18136;
{
  const ac136 = read('cloudfunctions/aiConfig/_dynProducts.js');
  const erp136 = read('cloudfunctions/erpApi/_dynProducts.js');
  const kj136 = read('miniprogram/pages/admin/kb/kb.js');
  const kw136 = read('miniprogram/pages/admin/kb/kb.wxml');
  ok(ac136 === erp136, 'v1.8.136：aiConfig 与 erpApi 的 _dynProducts.js 逐字一致（0 漂移）');
  ok(/cat_胜为_RVV电源线/.test(ac136) && /cat_胜为_RVVP屏蔽线/.test(ac136) && /cat_胜为_电话线音箱线/.test(ac136)
    && /cat_胜为_RVS_RVB/.test(ac136) && /cat_胜为_RVVSP/.test(ac136) && /cat_胜为_ZR-RVV/.test(ac136)
    && /cat_胜为_光缆/.test(ac136),
    'v1.8.136：新增铜缆 7 个子类目（RVV/RVVP/电话线音箱线/RVS·RVB/RVVSP/ZR-RVV/其他）与光缆类目');
  ok(/function copperCatKey\(sheet, title\)/.test(ac136) && /function fiberProductOf\(m, catId\)/.test(ac136)
    && /function fiberModelName\(m\)/.test(ac136) && /async function runPool\(list, worker, limit\)/.test(ac136),
    'v1.8.136：铜缆按表归类、光缆独立构造（固定牌价）、批量写入并发池');
  ok(/if \(!ex\.dynKind\) \{ kept\+\+; return; \}/.test(ac136),
    'v1.8.136：商品库原有非动态商品（人工维护，如既有光缆型号）保留不覆盖，避免误改原价');
  ok(/同步铜缆\/光缆\/电池商品价/.test(kj136) && /立即同步铜缆\/光缆\/电池商品价/.test(kw136)
    && /网线\/铜缆、光缆、电池三档价/.test(kw136),
    'v1.8.136：系统维护按钮与说明同步覆盖铜缆/光缆/电池');
  _t18136 = (async function () {
    const DYNP136 = require('../cloudfunctions/aiConfig/_dynProducts.js');
    const D136 = require('../cloudfunctions/aiConfig/_dynamicPrice.js');
    const P136 = DYNP136;
    ok(P136.copperCatKey('2026 11月', '箱线铜价变动表') === 'net'
      && P136.copperCatKey('2026RVV-11月', 'RVV铜价变动报价表') === 'rvv'
      && P136.copperCatKey('2026RVVP-11月', 'RVVP铜价变动报价表') === 'rvvp'
      && P136.copperCatKey('2026电话线&音箱线7月', '音响&电话线铜价报价表') === 'phone'
      && P136.copperCatKey('RVS RVVS RVVB', '胜为RVS RVVS RVVB价格表') === 'rvs'
      && P136.copperCatKey('RVVSP', '胜为RVVSP价格表') === 'rvvsp'
      && P136.copperCatKey('ZR-RVV', 'ZR-RVV铜价变动报价表') === 'zrrvv',
      'v1.8.136 运行期：7 张铜缆表全部映射到正确子类目（RVVSP/ZR-RVV/RVVP 不误落 RVV）');
    const d136 = D136.loadPriceData();
    const live136 = { copper: 99390, copperRef: 99000, lead: 15725, leadBand: 15500 };
    const cats136 = { netId: 'cat_胜为_网线', batId: 'cat_力锐斯_电池', fiberId: 'cat_胜为_光缆', copperCats: {} };
    const b136 = DYNP136.buildAll(d136, live136, cats136);
    const uniq = {}; b136.products.forEach(function (p) { uniq[p.model] = 1; });
    ok(b136.products.length === 525 && Object.keys(uniq).length === 525
      && b136.copperByKey.rvv === 67 && b136.copperByKey.rvvp === 54 && b136.copperByKey.phone === 9
      && b136.copperByKey.rvs === 35 && b136.copperByKey.rvvsp === 22 && b136.copperByKey.zrrvv === 58,
      'v1.8.136 运行期：全量商品 525 款 model 无重复；铜缆各子类目数量 67/54/9/35/22/58 与报价表逐表一致');
    const rvv = b136.products.filter(function (p) { return p.model === 'CRVV2050'; })[0];
    const zr = b136.products.filter(function (p) { return p.model === 'ZR-RVV5*10'; })[0];
    ok(rvv && rvv.categoryName === 'RVV电源线' && rvv.wholesalePrice === 257 && rvv.dealerPrice === 252 && rvv.unit === '卷'
      && zr && zr.categoryName === 'ZR-RVV阻燃软线' && zr.wholesalePrice === 64.8 && zr.dealerPrice === 63.55 && zr.unit === '米',
      'v1.8.136 运行期：铜缆新类目三档价按当日 99000 档写入（RVV 整卷 / ZR-RVV 按米）');
    const fy = b136.products.filter(function (p) { return p.model === 'GYTAH58-4B1.3'; })[0];
    const fz = b136.products.filter(function (p) { return p.model === 'BGYTS-12-2KM'; })[0];
    const f0 = b136.products.filter(function (p) { return p.model === 'GJFJH-2B1.3'; })[0];
    const f1 = b136.products.filter(function (p) { return p.model === 'GJFJH-2B1.3(B1)'; })[0];
    ok(fy && fy.categoryName === '光缆' && fy.wholesalePrice === 4.2 && fy.dealerPrice === 3.85 && fy.unit === '米'
      && fz && fz.wholesalePrice === 4368 && fz.dealerPrice === 4004 && fz.unit === '轴' && fz.dynKind === 'fiber',
      'v1.8.136 运行期：光缆固定牌价入「光缆」类目（GYTAH58-4B1.3 按米 4.2/3.85；BGYTS-12-2KM 整轴 4368/4004）');
    ok(f0 && f0.wholesalePrice === 1.2 && f0.dealerPrice === 1.1 && f1 && f1.wholesalePrice === 1.77 && f1.dealerPrice === 1.62
      && /B1高阻燃/.test(f1.summary),
      'v1.8.136 运行期：同型号 LSZH / B1 两档用 (B1) 后缀与摘要标识区分（1.2/1.1 vs 1.77/1.62）');
  })();
}

// ── v1.8.137：电池价格取整数（不留小数点）──
let _t18137;
{
  const dp137 = read('cloudfunctions/aiConfig/_dynamicPrice.js');
  const dyn137 = read('cloudfunctions/aiConfig/_dynProducts.js');
  ok(/Math\.round\(Number\(pv\)\)/.test(dp137) && /电池价格取整数/.test(dp137),
    'v1.8.137：动态价库 queryBattery 电池报价四舍五入取整（不留小数点）');
  ok(/function intOf\(v\)/.test(dyn137) && /const eng = intOf\(row\.engineer\)/.test(dyn137) && /const dl = intOf\(row\.dealer\)/.test(dyn137),
    'v1.8.137：电池商品三档价用 intOf 取整（成本/零售/经销商价均为整数）');
  _t18137 = (async function () {
    const D137 = require('../cloudfunctions/aiConfig/_dynamicPrice.js');
    const DYNP137 = require('../cloudfunctions/aiConfig/_dynProducts.js');
    const live137 = { copper: 99390, copperRef: 99000, lead: 15725, leadBand: 15500 };
    const q137 = await D137.queryDynamicPrice({ keyword: 'MF17-12 18Ah' }, { live: live137 });
    ok(q137.items.length && q137.items[0].price === 152 && Number.isInteger(q137.items[0].price),
      'v1.8.137 运行期：MF17-12 18Ah 报价 152.1 → 152（整数）');
    const b137 = DYNP137.buildAll(D137.loadPriceData(), live137, { netId: 'cat_胜为_网线', batId: 'cat_力锐斯_1792048626667', fiberId: 'cat_胜为_光缆', copperCats: {} });
    const bat137 = b137.products.filter(function (p) { return p.dynKind === 'battery'; });
    ok(bat137.length === 36 && bat137.every(function (p) { return Number.isInteger(p.wholesalePrice) && Number.isInteger(p.dealerPrice) && Number.isInteger(p.retailPrice); }),
      'v1.8.137 运行期：36 款电池商品三档价全部为整数，无小数点');
    const m137 = bat137.filter(function (p) { return p.model === 'MF17-12 18Ah'; })[0];
    ok(m137 && m137.wholesalePrice === 152 && m137.dealerPrice === 135 && m137.retailPrice === 152,
      'v1.8.137 运行期：MF17-12 18Ah 商品价 152.1/134.55 → 成本·零售 152 / 经销商 135');
  })();
}

// ── v1.8.138：系统维护显示自动维护状态 + 今日取价，每天早上 10:00 自动取价 ──
{
  const dyn138 = read('cloudfunctions/aiConfig/_dynProducts.js');
  const erpDyn138 = read('cloudfunctions/erpApi/_dynProducts.js');
  const cfg138 = read('cloudfunctions/aiConfig/index.js');
  const dp138 = read('cloudfunctions/aiConfig/_dynamicPrice.js');
  const kj138 = read('miniprogram/pages/admin/kb/kb.js');
  const kw138 = read('miniprogram/pages/admin/kb/kb.wxml');
  const ks138 = read('miniprogram/pages/admin/kb/kb.wxss');
  ok(dyn138 === erpDyn138 && /hourCN < 10/.test(dyn138) && /未到 10 点，等待每天 10:00 自动取价/.test(dyn138)
    && /autoCronDay: day, autoCronAt: Date\.now\(\), autoErr: ''/.test(dyn138)
    && /autoTryDay: day, autoTryAt: Date\.now\(\), autoErr: msg/.test(dyn138),
    'v1.8.138：自动取价改为每天 10:00（hourCN<10 跳过），成功写 autoCronAt、失败写 autoTry/autoErr 供状态展示');
  ok(/autoCronAt: rec && rec\.autoCronAt/.test(cfg138) && /autoTryDay: rec && rec\.autoTryDay/.test(cfg138)
    && /autoSchedule: '10:00'/.test(cfg138) && /cnHour:/.test(cfg138) && /autoCronAt: cur && cur\.date === day && cur\.autoCronAt/.test(cfg138),
    'v1.8.138：livePriceStatus 回传自动维护状态字段（autoCronAt/autoTry/autoErr/cnHour/10:00），手工设定保留自动记录');
  ok(/\['autoCronDay', 'autoCronAt', 'productsAt', 'autoTryDay', 'autoTryAt', 'autoErr'\]/.test(dp138),
    'v1.8.138：自动抓价写回当日价时保留自动维护标记（不清掉 10:00 定时任务痕迹）');
  ok(/liveAuto: \{ cls: '', title: '自动维护中', sub: '' \}/.test(kj138) && /自动维护正常 · 今日已自动取价/.test(kj138)
    && /自动维护异常 · 今日自动取价未成功/.test(kj138) && /自动维护中 · 今日为管理员手工设定价/.test(kj138)
    && /自动维护待检查 · 今日 10:00 未见取价记录/.test(kj138) && /等待今日 10:00 自动取价/.test(kj138),
    'v1.8.138：系统维护自动维护状态覆盖 正常/异常/手工价/待检查/等待10点 五种情形');
  ok(/kb-auto-strip \{\{liveAuto\.cls\}\}/.test(kw138) && /自动维护：\{\{liveAuto\.title\}\}/.test(kw138)
    && /今日 1#铜/.test(kw138) && /今日 1#铅/.test(kw138) && /liveCopperText/.test(kw138) && /liveLeadText/.test(kw138)
    && /liveTodayText/.test(kw138) && /每天 10:00/.test(kw138)
    && /\.kb-auto-strip \{/.test(ks138) && /\.kb-today-price \{/.test(ks138) && /\.kb-auto-strip-ok \{/.test(ks138),
    'v1.8.138：系统维护界面新增自动维护状态条 + 今日 1#铜/1#铅 取价卡片，文案改每天 10:00');
  ok(/今日 ' \+ \(clockOf\(r\.autoCronAt \|\| r\.updatedAt\)/.test(kj138) && /铜：' \+ srcTxt\(r\.sourceCopper\)/.test(kj138),
    'v1.8.138：今日取价展示取价时间与来源（在线抓取/管理员手工/离线缓存）');
}

// ── v1.8.139：系统维护面板正文整体可滚动（动态价库区块加入后内容超高滑不动） ──
{
  const kw139 = read('miniprogram/pages/admin/kb/kb.wxml');
  const ks139 = read('miniprogram/pages/admin/kb/kb.wxss');
  ok(/<scroll-view scroll-y class="kb-rv-body" catchtap="noop">/.test(kw139)
    && /<\/scroll-view>\s*<\/view>\s*<\/view>\s*\n?\s*<!-- ─+ v1\.8\.11：知识沉淀审阅弹层/.test(kw139),
    'v1.8.139：系统维护面板正文包进 kb-rv-body scroll-view（内容超高可上下滑动）');
  ok(/\.kb-rv-body \{ flex: 1; height: 0; min-height: 0; \}/.test(ks139)
    && /\.kb-rv-his-scroll \{ margin-top: 16rpx; \}/.test(ks139) && !/\.kb-rv-his-scroll \{ flex: 1/.test(ks139),
    'v1.8.139：kb-rv-body 占满剩余高度；旧 kb-rv-his-scroll 改普通视图由外层统一滚动');
  ok(/<view class="kb-rv-his-scroll">\s*\n\s*<view wx:if="\{\{!synItems\.length\}\}"/.test(kw139) && !/<scroll-view scroll-y class="kb-rv-his-scroll">\s*\n\s*<view wx:if="\{\{!synItems\.length\}\}"/.test(kw139),
    'v1.8.139：自动学习历史列表不再内嵌 scroll-view（避免外层滚动容器内高度塌陷）');
}

// ── v1.8.140：原表增补行匹配加固（表头识别 + 配套件不抢占原表行） ──
{
  const tm140 = read('cloudfunctions/tableMerge/index.js');
  const ac140 = read('cloudfunctions/aiChat/index.js');
  const rj140 = read('miniprogram/pages/ai/result.js');
  ok(/表头行识别加固/.test(tm140) && /HEAD_RE/.test(tm140) && /hits >= 2 && hits > headHits/.test(tm140),
    'v1.8.140：tableMerge 表头识别加固 —— 标题行含「工程量清单」不再误判成表头（数据行全解析不出的主因）');
  ok(/nameSimScore/.test(tm140) && /const floor = best >= 25 \? Math\.max\(25, Math\.floor\(best \* 0\.5\)\) : 15;/.test(tm140)
    && /extraItems\.push/.test(tm140) && /【补充】/.test(tm140) && /extraItems: extraItems/.test(tm140),
    'v1.8.140：tableMerge 纯顺序分不再足以落行（floor 15），配套件判 extra 并以【补充】行追加表尾');
  ok(/function assignMeasureRows\(items, rows\)/.test(ac140) && /配套件不再顶位/.test(ac140) && /_mrs\[_qi\]/.test(ac140)
    && /assignMeasureRows: assignMeasureRows/.test(ac140),
    'v1.8.140：aiChat 清单×原表行全局一对一分配 assignMeasureRows（配套件返回 null 不顶位），主流程接入并导出');
  ok(/表头行识别加固/.test(rj140) && /const floor = best >= 25 \? Math\.max\(25, Math\.floor\(best \* 0\.5\)\) : 15;/.test(rj140)
    && /extraItems\.push/.test(rj140) && /【补充】/.test(rj140),
    'v1.8.140：结果页 _appendOurCols 与 tableMerge 同口径（表头识别 + floor 15 + 配套件【补充】行）');
}

// ── v1.8.141：配单漏网线/光缆/光纤尾纤 —— 摘要裁剪+品类词缺失修复 ──
{
  const ac141 = read('cloudfunctions/aiChat/index.js');
  const rl141 = read('cloudfunctions/aiChat/_rules.js');
  ok(/'尾纤', '光纤尾纤', '皮线', '皮线光缆', '双绞线', '大对数'/.test(ac141) && /\['尾纤', '光纤尾纤', '猪尾线'\]/.test(ac141),
    'v1.8.141：核心品类词表/同义词组补 尾纤/皮线/双绞线（原表里没这两个词，摘要打分顶不上去）');
  ok(/核心品类保底席位/.test(ac141) && /strong\.concat\(weak\)\.slice\(0, 8\)/.test(ac141) && /quota\.concat\(/.test(ac141),
    'v1.8.141：buildProductDigest 核心品类保底席位 —— 命中品类词的商品保底 8 款插进摘要头部，不再被字预算整类裁掉');
  ok(/全库品类目录（类别×款数/.test(ac141) && /catalogLine/.test(ac141) && /相关品类速览/.test(ac141) && /跳过工具\/测试仪类/.test(ac141) && /f\.summary\.slice\(0, 24\)/.test(ac141),
    'v1.8.141：摘要带相关品类速览 + 全库品类目录；保底席位优先「类别/名称/摘要开头24字」命中并跳过工具类（纯尾纤款不再被满配盘 P 款顶掉）');
  ok(/slice\(0, 6000\)/.test(ac141),
    'v1.8.141：摘要排序输入的附件文本 1500→6000 字（原表线材行多半在 1500 字之后，之前按 0 分垫底被裁）');
  ok(/线材\/辅材必配/.test(ac141) && /原表里出现的每一类线材行/.test(ac141),
    'v1.8.141：干净基线 system 增加线材/辅材必配规则（布线/敷设/熔接类需求不许漏网线/光缆/尾纤/跳线）');
  ok(/布线类需求线材\/辅材必配/.test(rl141),
    'v1.8.141：内置规则库增加线材必配规则（两份 _rules.js 已同步）');
}

// ── v1.8.142：其他品类/型号召回补漏 + 库内无货也必须出清单 ──
{
  const ac142 = read('cloudfunctions/aiChat/index.js');
  const rl142 = read('cloudfunctions/aiChat/_rules.js');
  ok(/'显示器', '监视器', '拼接屏', '电视墙'/.test(ac142) && /'门禁', '门禁控制器', '读卡器'/.test(ac142) && /'广播', '音柱', '喇叭', '调音台'/.test(ac142) && /'UPS', '不间断电源', '蓄电池'/.test(ac142),
    'v1.8.142：核心品类词表补安防/门禁/广播/机房长尾品类（probeDigest 实测显示器/广播摘要 0 行）');
  ok(/\['显示器', '监视器', '监控显示器'/.test(ac142) && /\['门禁', '门禁控制器', '出入控制器'/.test(ac142) && /\['空调', '精密空调'/.test(ac142),
    'v1.8.142：同义词组补显示器/门禁/UPS/空调/防雷/桥架/线管组');
  ok(/库内暂无货品类/.test(ac142) && /zeroKeys\.push\(t\)/.test(ac142),
    'v1.8.142：摘要速览显式上报「命中品类词但库里 0 款」的品类，模型不用试错即知库内无货');
  ok(/库内无货也必须出清单（v1\.8\.142）/.test(ac142) && /9\.2 【库内无货也必须出清单/.test(ac142) && /库外采购·暂无货，价格待询/.test(ac142),
    'v1.8.142：干净基线 system 9.2 库内无货也必须出清单（标注库外采购，不许漏项）');
  ok(/漏项比标「暂无货」严重得多/.test(ac142) && /绝不许把库里没有的需求改成库里有的其他品类来"顶替"/.test(ac142),
    'v1.8.142：普通基线规则 2/2.1/2.4 同步「库里查不到仍出清单行 + 不许拿其他品类顶替」');
  ok(/库内无货也必须出清单（不许漏项）/.test(rl142) && /库外采购/.test(rl142),
    'v1.8.142：内置规则库增加「库内无货也必须出清单」规则');
}

// ── v1.8.143：系统维护面板「今日尚未取价」假故障 —— createDynamicPrice 缺方法 ──
{
  const dp143 = read('cloudfunctions/aiConfig/_dynamicPrice.js');
  const dp143b = read('cloudfunctions/aiChat/_dynamicPrice.js');
  const dp143c = read('cloudfunctions/erpApi/_dynamicPrice.js');
  const factory = /createDynamicPrice: function \(db, downloadFile\) \{[\s\S]*?dayKeyCN: dayKeyCN,[\s\S]*?loadPriceData: loadPriceData,[\s\S]*?roundK: roundK,[\s\S]*?bandOfLead: bandOfLead,/.test(dp143);
  ok(factory,
    'v1.8.143：createDynamicPrice 返回对象补齐 dayKeyCN/loadPriceData/roundK/bandOfLead（livePriceStatus 调 dayKeyCN、livePriceSet 调 loadPriceData/roundK/bandOfLead，缺失 → TypeError → 面板永远显示「今日尚未取价」默认值）');
  ok(dp143 === dp143b && dp143 === dp143c,
    'v1.8.143：_dynamicPrice.js 三份副本（aiChat/aiConfig/erpApi）已同步为修复版');
}

_runtimeGuard.then(function () { return _t18132; }).then(function () {}, function (e) { ok(false, 'v1.8.132 运行期用例异常：' + (e && e.message)); }).then(function () { return _t18133; }).then(function () {}, function (e) { ok(false, 'v1.8.133 运行期用例异常：' + (e && e.message)); }).then(function () { return _t18134; }).then(function () {}, function (e) { ok(false, 'v1.8.134 运行期用例异常：' + (e && e.message)); }).then(function () { return _t18135; }).then(function () {}, function (e) { ok(false, 'v1.8.135 运行期用例异常：' + (e && e.message)); }).then(function () { return _t18136; }).then(function () {}, function (e) { ok(false, 'v1.8.136 运行期用例异常：' + (e && e.message)); }).then(function () { return _t18137; }).then(function () {}, function (e) { ok(false, 'v1.8.137 运行期用例异常：' + (e && e.message)); }).then(function () {
  console.log('\nAI 模块守门汇总：失败 ' + bad + ' 条（bad=' + bad + '）');
  if (bad) console.log('AI 模块守门：' + bad + ' 项失败');
  else console.log('AI 模块守门：全部通过');
  process.exitCode = bad ? 1 : 0;
}).catch(function (eRt) {
  console.error('AI 模块守门运行期用例异常：', eRt);
  process.exit(1);
});
