// cloudfunctions/aiChat/_rules.js —— AI 配单「规则库 / 记忆库」（v1.6.135；v1.6.137 条数上限 30→40）
//
// 目的：把用户给过的配单规则从写死在 prompt 里，沉淀成可持续增补的结构化规则。
//   · 云端集合 aiRules：{ scope:'global'|'company', companyId, title, content, category, priority, enabled, builtin }
//   · 每次问答读取「平台规则 + 当前用户公司规则」并注入 system prompt
//   · 规则库为空时回退本文件的 BUILTIN_RULES（保证首次部署无需手动初始化也生效）
//   · aiConfig 的 rulesSeed 可把 BUILTIN_RULES 一键写入云端，之后在管理页增删改/启停
//
// 本文件在 aiChat 与 aiConfig 两个云函数目录各放一份（云函数不能跨目录 require）。

const RULES_COL = 'aiRules';
const RULES_MAX = 40;
const RULES_MAX_CHARS = 12000;   // v1.8.74：6000 → 12000（规则库越来越长，6000 会把低优先级规则整条截掉 → 规则「注入了却没生效」）

// 内置种子规则（按 priority 从高到低）
const BUILTIN_RULES = [
  {
    title: '只用商品库真实型号',
    category: '选型规则',
    priority: 100,
    content: '生成配单只能使用商品库里真实存在的型号，严禁编造型号。「商品库型号摘要」就是商品库**全库**（按本次需求相关度排序，除品牌约束过滤外每个型号都在；只有尾部被字数裁掉时才缺，裁掉的用 search_products 补查）；摘要里没有某品类/型号时，必须调工具 search_products 查全库确认，以工具查到的结果为准，不要说「摘要才是权威」；工具也查不到才说「商品库暂无，可到商品管理添加」。不要回答「知识库里没有」。'
  },
  {
    title: '逐品类核对，不许漏点名品类',
    category: '选型规则',
    priority: 98,
    content: '用户点名的每个品类（网关、吸顶AP、POE交换机、网管交换机、机柜、光模块等）都要先在摘要里按 [中文类别] / 名称 / 参数核对；摘要里没有的，必须调工具 search_products 查全库再选，不能因为摘要没写就回答「暂未找到」。同一品类型号多时按端口/容量/带机量等参数挑适配的。'
  },
  {
    title: '组合选型要配齐每个组成部分',
    category: '选型规则',
    priority: 95,
    content: '用户需求涉及多个产品搭配/成套/组合时，要把每个组成部分都选出来放进清单（一个型号一行，qty 按需），不能只推其中一件；缺哪一类就在回答里说明「库里暂未找到XX，可到商品管理添加」。'
  },
  {
    title: '价格只能引用摘要里的参考价',
    category: '报价参考',
    priority: 96,
    content: '回答可以提价格，但只能引用商品库摘要行末尾「参考价:…」的数字（没有该字段时以 get_product_detail / verify_quote 返回的参考价为准）；直接引用参考价数字即可，重点说明产品参数与选型理由，不展开讲报价背后的计算过程。没有参考价的型号回答「价格待确认」。'
  },
  {
    title: '「最便宜」必须按参考价升序挑',
    category: '报价参考',
    priority: 94,
    content: '用户说「最便宜 / 哪款便宜 / 性价比 / 低价」时，必须真的按摘要里参考价从小到大挑，不能凭型号字母或排列顺序猜；同系列同规格内比较，不把不同长度/不同规格的型号混比。'
  },
  {
    title: '清单表格与导出统一列顺序',
    category: '表格展示',
    priority: 90,
    content: '回答清单、编辑清单页、导出 Excel、复制清单统一列顺序：品牌 / 类别 / 型号 / 参数 / 数量 / 单价 / 小计；空间不足时横向滚动查看，类别显示中文类别名，不显示 categoryId。'
  },
  {
    title: '参数列可点开看完整参数',
    category: '表格展示',
    priority: 88,
    content: '清单参数列只显示 2 行摘要，点击「详情 ›」弹出完整参数；参数文本取商品 params 拍平后的「标签:值」，不得输出 [object Object]。'
  },
  {
    title: '输出格式与追问建议',
    category: '输出格式',
    priority: 85,
    content: '回答由「简短中文说明（≤200字）」+「如需配单则给 JSON 代码块清单」两部分组成；只在需要配单时输出 JSON。追问建议 0~3 条，必须紧扣本次回答的具体型号/参数/结论，写成可直接执行的祈使句（≤18字，不带问号），宁缺毋滥。'
  },
  {
    title: '绝不把原始 JSON 甩给用户',
    category: '输出格式',
    priority: 92,
    content: 'JSON 必须完整闭合；若输出被截断或格式不完整，系统会自动抢救已写完整的清单项，用户端永远不应看到半截 JSON 或代码块原文。'
  },
  {
    title: '重新生成只改用户要求改的行',
    category: '修改规则',
    priority: 80,
    content: '重新生成时基于「上次清单」按修改意见调整：未要求改动的行保留型号与数量不变；被要求替换的旧型号一律不再出现在清单里。只有用户明确要求「两个一起对比 / 两套方案并列」时才允许旧新型号并列。'
  },
  {
    title: '回答聚焦技术与配单结论',
    category: '输出格式',
    priority: 75,
    content: '回答与思考只讲产品技术、参数匹配、数量计算与配单结论，用自然口吻陈述；不要讨论助手的内部设置或后台配置。不提知识库条数，不涉及小程序核心数据库问题。'
  },
  {
    title: '思考过程使用简体中文',
    category: '输出格式',
    priority: 70,
    content: '思考过程（reasoning）必须用简体中文书写，不要用英文。'
  },
  {
    title: '布线类需求线材/辅材必配',
    category: '选型规则',
    priority: 93,
    content: '涉及布线、敷设、熔接、信息点的需求，配单必须把线材与配套辅材配齐：网线（按布线长度折算成 305 米/箱的箱数）、光缆（按芯数与距离选型）、光纤尾纤、光纤跳线、水晶头、信息模块、配线架等，一个都不能漏。商品库摘要按相关度排序且受字数预算裁剪，摘要里没看到的品类不等于库里没有，必须调 search_products 查库确认，查到就配；原表里出现的每一类线材行（如「网线敷设」「光缆敷设」「尾纤熔接」）都必须有对应清单项，不许漏行。'
  },
  {
    title: '库内无货也必须出清单（不许漏项）',
    category: '选型规则',
    priority: 96,
    content: '商品库或 search_products 工具确实查不到某品类/型号时，绝不许因为「库里没有」就漏项：① 摘要末尾「相关品类速览 / 全库品类目录」显示某品类 0 款 = 库里暂无货，该品类仍按需求规格出清单行，model 写「品类名+关键规格（库外采购·规格待询）」，note 标「库外采购·暂无货，价格待询」，并在回答里说明可到商品管理添加；② 原表增补模式下原表每一行都必须有对应清单项（rowIndex/origName/origQty 照旧），库里没有对应产品就照常出该行并标注库外采购；③ 绝不许拿库里有的其他品类"顶替"没货的品类——那是漏项+错配双重错误；④ 综合布线类（信息面板/信息模块/网线/水晶头/配线架/跳线等，胜为库内均有大量型号且有价格）必须给出库内真实型号：图纸/清单只写品类描述（如「单孔信息插座面板」「六类免打模块」「六类非屏蔽网线」「六类水晶头」）时，先按品类+规格（六类/超五类、非屏蔽/屏蔽、免打/打线、单口/双口/四口）用商品库摘要或 search_products 查出真实型号再填进 items.model，铜缆网线/光缆同时用 query_dynamic_price 查动态价；除非全库品类目录确认该品类 0 款，严禁把 model 写成「品类名（型号待确认）」「（待确认）」「（型号待定）」这类占位写法；⑤ 布线/光缆/配线架/跳线/终端盒等未指定具体型号时，直接按固化默认款填写（均为库内真实型号，与后台自动回填一致）：面板 单口 CSIP301H、双口 CSIP302H、四口 CSIP304H、SC光纤面板 CMBSC01H、LC光纤面板 CMBLC01H；模块 六类免打 CMK6003H、六类打线 SIM-601、六类屏蔽免打 WNDF6001、超六类免打 CMK6A002、超五类免打 CMK5003H；水晶头 六类 CRJ6050U、超五类 CRJ5050U、六类屏蔽 CRC6050F；网线 六类非屏蔽 CXC6305D、超五类非屏蔽 CXC5305S、超六类非屏蔽 CLC6A57、六类屏蔽 CX6305FP、六类室外 LCO-6305；配线架 六类24口 CNDF624D、六类48口 NDF-648G、超五类24口 CNDF524W、超五类48口 NDF-548、超六类24口 CNDF-6A24、语音 CVDF250G；理线架 24口 CLXJ024、48口 CLXJ048、毛刷 CLXJ001；网络跳线 六类 LC-1201G(1m)/LC-1202G(2m)/LC-1203G(3m)、超五类 LC-2010C(1m)、超六类 LC-16010G(1m)；光纤跳线 单模 SC-SC FSC-101X / LC-LC FSC-107A / SC-LC FSC-108A（3米）、多模OM3 LC-LC FOC-1030、铠装 LC-LC 1米 FLCK-0101；光缆 GYTA室外单模 12芯 BGYTA-12C-2KM（4/6/16/24/36/48芯按芯数对应）、室内1芯皮线 BGJX1050、室外2芯皮线 BGJY2050；终端盒 4口 FBM-104KF、8口 FWBO-108KF、4口SC满配 FWBO-144S-S；ODF 24芯 ODF-1024；束状尾纤 12芯SC FSS-1210；分纤箱 24芯 BFQ00024；耦合器 SC-SC OCS-101、LC-LC双工 OCL-201；光模块 千兆单模双纤 BSFP-SM20、万兆单模双纤 BGM0003G、万兆多模 BGM0004G、千兆电口 BGR0125G；机柜 42U网络 XC320606、12U CJG1254J、22U XC312606、42U服务器 CJG4260G。用户点名其他型号时以点名为准；改默认款以 aiChat 的 PREFERRED_MODELS 为准。'
  },
  {
    title: 'AP 安装方式严格分类（面板/吸顶/壁挂不混用）',
    category: '选型规则',
    priority: 97,
    content: '无线 AP 分面板AP（墙面 86 盒式，房间里每间一台）、吸顶AP（天花板，走廊/大厅/会议室/公区）、壁挂AP（挂墙/走廊侧墙）三种安装方式，属于不同品类不能混用：① 房间/客房/每间/房内 → 必须配面板AP；② 走廊/过道/大厅/大堂/会议室/公共区 → 配吸顶AP；③ 用户点名哪种安装方式就只用那一种；④ 该安装方式库里没有时说明「暂无对应安装方式的 AP」，不许拿另一种安装方式的 AP 顶替凑数。按类别名/名称/参数里的「墙面/入墙/86/吸顶/壁挂」字样判断。'
  },
  {
    title: '电池柜默认选满配款（含电线端子空开）',
    category: '选型规则',
    priority: 96,
    content: '电池柜/电池架/直流空开（力锐斯）选型要求：① 电池柜默认选满配款——含电线、端子、空开的款（参数/型号里带空开规格 1P/63、2P/63、2P/100 的），型号带「无线」「无空开」「短线」的只是缺配款，仅在用户明确要求不含电线/空开时才选；② 电池架不含电线、空开、配件，出清单时必须另配直流空开与配套电线，不能只列电池架；③ 直流空开按电池组充放电电流选规格（100A~800A），含黑色箱子；④ 同型号电池柜靠电线平方（4/6/10/16/25/35平方）区分，按电池组容量/线径需求选，用户没说就选常规 6 平方款并说明可换。'
  }
];

// 把规则拼成注入 prompt 的段落；总长与条数双封顶，防止撑爆模型上下文
function formatRulesBlock(rules) {
  const list = (Array.isArray(rules) ? rules : []).filter(function (r) {
    return r && r.enabled !== false && String(r.content || '').trim();
  }).slice(0, RULES_MAX);
  let used = 0;
  let omitted = 0;
  const lines = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    // v1.8.12：数据库里历史种子规则仍带「价格口径 / 内部口径 / 折算口径」标签时，注入前统一换成中性表述，避免模型在思考里复述
    const cat = String(r.category || '配单规则').replace(/^价格口径$/, '报价参考');
    const title = String(r.title || '规则').replace(/回答不解释系统规则与内部口径/g, '回答聚焦技术与配单结论').slice(0, 40);
    const body = String(r.content).trim().replace(/按折算口径/g, '按计算方式').replace(/折算口径/g, '计算依据').replace(/参考价口径/g, '报价说明').slice(0, 800);   // v1.8.74：单条正文 500 → 800 字（避免规则被腰斩）
    const line = (i + 1) + '. 【' + cat + '｜' + title + '】' + body;
    // v1.8.74：超预算不再静默 break —— 记下被截掉多少条，在末尾明说（否则低优先级规则「注入了却没生效」查不出来）
    if (used + line.length > RULES_MAX_CHARS) { omitted = list.length - i; break; }
    lines.push(line);
    used += line.length;
  }
  if (omitted > 0) lines.push('（另有 ' + omitted + ' 条规则因字数上限未带入本次提示；如需它们生效，请精简高优先级规则或调高上限）');
  return lines.length ? lines.join('\n') : '';
}

// 读取当前用户适用的规则（平台 + 本公司，启用中，按 priority 降序）
// 规则库为空（集合未建/未初始化）→ 回退内置种子，保证首次部署即可用
async function loadRulesForUser(db, _, openid, co, cleanBase) {
  // v1.8.130：干净基线 —— 不读规则库、不回退内置种子（原规则一律不干扰）
  if (cleanBase) return { rules: [], fromDb: false, total: 0 };
  const companyId = co && (co.id || co.companyId) || '';
  try {
    const where = _.and([
      { enabled: true },
      _.or([
        { scope: 'global' },
        { scope: 'company', companyId: companyId }
      ])
    ]);
    const r = await db.collection(RULES_COL).where(where).orderBy('priority', 'desc').limit(RULES_MAX).get();
    const rows = r.data || [];
    if (rows.length) return { rules: rows, fromDb: true, total: rows.length };
  } catch (e) {
    // 集合不存在或读取失败：静默回退内置规则，不阻塞问答
  }
  return { rules: BUILTIN_RULES.slice(), fromDb: false, total: BUILTIN_RULES.length };
}

module.exports = {
  RULES_COL: RULES_COL,
  RULES_MAX: RULES_MAX,
  RULES_MAX_CHARS: RULES_MAX_CHARS,
  BUILTIN_RULES: BUILTIN_RULES,
  formatRulesBlock: formatRulesBlock,
  loadRulesForUser: loadRulesForUser
};
