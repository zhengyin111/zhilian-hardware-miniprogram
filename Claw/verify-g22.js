// 反向注入验证：G22/G23（诊断噪音排除 + 版本标记升版）
// 铁律：新守门断言必须**反向注入验证**——把改动打回旧形态，守门必须如期变红；
//      恢复后必须全绿。只看「跑绿了」等于没验。
const fs = require('fs');
const { execFileSync } = require('child_process');

const ERP = 'cloudfunctions/erpApi/index.js';
const ORIG = fs.readFileSync(ERP, 'utf8');
const HARNESS = 'Claw/probe_cust_harness.js';
const H_ORIG = fs.readFileSync(HARNESS, 'utf8');

let pass = 0, fail = 0;

function run(script) {
  try {
    const out = execFileSync('node', [script], { encoding: 'utf8', maxBuffer: 40 * 1024 * 1024 });
    return { out: out, code: 0 };
  } catch (e) {
    return { out: (e.stdout || '') + (e.stderr || ''), code: 1 };
  }
}

// 守门失败行前缀是 ❌（harness 是 ✖）
function gateRed(out, needles) {
  return needles.some(function (n) { return out.indexOf('❌') >= 0 && out.indexOf(n) >= 0; });
}
function harnessRed(out, needles) {
  return needles.some(function (n) { return out.indexOf('✖') >= 0 && out.indexOf(n) >= 0; });
}
function restore() {
  fs.writeFileSync(ERP, ORIG);
  fs.writeFileSync(HARNESS, H_ORIG);
}

// 反向注入场景：每一项都把某个改动打回旧形态，验证守门/ harness 如期变红
const SCENES = [
  {
    name: 'R1 排除表删掉 btypeid（长沙引航真实误报的那一列）',
    from: "  'btypeid', 'brec', 'parid',",
    to: "  'brec', 'parid',",
    gate: ['G22a1 排除表含 btypeid'],
    harness: ['🚨 不再把 btypeid（客户自己的编号）报成疑似经手人列']
  },
  {
    name: 'R2 排除表删掉 btypeid_person（联系人列会被当经手人）',
    from: "  'btypeid_person', 'btypeid_personcode',  // 联系人 + 联系人编号（不是经手人）",
    to: "  // 移除了联系人排除",
    gate: ['G22a8 排除表含 btypeid_person'],
    harness: ['联系人列 btypeid_person(+personcode) 不当经手人']
  },
  {
    name: 'R3 排除表删掉 bstatus（0/1 标志位被当职员编号）',
    from: "  'bstatus', 'btypeid_status', 'isenable',",
    to: "  // 移除了标志位排除",
    gate: ['排除表含 bstatus'],
    harness: ['标志位 bstatus(+bstatusname 同根配对) 也不进疑似列表']
  },
  {
    name: 'R4 guessHandlerColumns 里的排除判断整行删掉（排除表变摆设）',
    from: "    if (ARCHIVE_IDENTITY_KEYS.indexOf(k) >= 0) return;",
    to: "    // 排除被注释掉",
    gate: ['G22b guessHandlerColumns 扫 idLike 之前真的做了排除'],
    harness: ['🚨 不再把 btypeid（客户自己的编号）报成疑似经手人列']
  },
  {
    name: 'R5 DIAG_BUILD 打回 v1.3.21（版本标记与云函数脱节，日志冒充新版证据）',
    from: "const DIAG_BUILD = 'v1.3.24';",
    to: "const DIAG_BUILD = 'v1.3.21';",
    gate: ['G23 DIAG_BUILD 与当前迭代同步'],
    // harness 动态读源码 ⇒ 改源码版本号后它立刻报「日志版本与源码不一致」，正是要的效果
    harness: ['日志里的版本号与源码 DIAG_BUILD 一致']
  },
  {
    // 拆**末行**标记：拆首行时末行还在，harness 那条 /【诊断版本…】/ 照样匹配通过 ⇒ 掩盖退化。
    // 拆末行才真的会让 harness 变红（模拟「用户只截到日志开头、末行被裁」的场景）。
    name: 'R6 probeCust 末行版本标记拆掉（用户只截开头时认不出版本）',
    // 整行替换（保留末尾的 `));` 闭合）⇒ 语法仍合法，模拟的正是「有人把标记函数摘掉」。
    from: "    lines.push(DIAG_MARK(v.verdict === 'empty'\n      ? '诊断结束：ERP 里这家没设默认经手人，去管家婆「基本信息→单位信息→默认经手人」设一个，再点「同步经手人」回填。'\n      : '把上面完整日志发给开发即可。'));",
    to: "    lines.push((v.verdict === 'empty'\n      ? '诊断结束：ERP 里这家没设默认经手人，去管家婆「基本信息→单位信息→默认经手人」设一个，再点「同步经手人」回填。'\n      : '把上面完整日志发给开发即可。'));",
    gate: ['G23 两个诊断末行也各带一处版本标记', 'G23 首行与末行成对存在'],
    harness: ['版本标记在日志末行也有']
  },
  {
    name: 'R6b probeCust 首行标记拆掉（只剩末行 = 半套版本标记）',
    from: "log.concat([DIAG_MARK('客户档案列名诊断 · 全程只读 · 阶段链 登录→宽列1..40→默认列集→页面/JS包→汇总'),",
    to: "log.concat(['客户档案列名诊断 · 全程只读 · 阶段链 登录→宽列1..40→默认列集→页面/JS包→汇总',",
    gate: ['G23 两个诊断各自带版本标记首行'],
    harness: []          // 首行拆掉 harness 仍绿（末行还在）——这正是要暴露的盲区，由守门承担
  },
  {
    name: 'R7 harness 把版本号写死回 v1.3.21（升版必假红的老坑）',
    file: 'Claw/probe_cust_harness.js',
    from: "  ck(DIAG_V && log.indexOf('【诊断版本 ' + DIAG_V + '】') >= 0,\n    '日志里的版本号与源码 DIAG_BUILD 一致",
    to: "  ck(/【诊断版本 v1.3.21】/.test(log),\n    '日志里的版本号与源码 DIAG_BUILD 一致",
    gate: ['G24 两个 harness 都不硬编码具体版本号'],
    harness: []
  },
  {
    name: 'R8 harness 去掉「版本不得低于下限」校验（源码+日志一起停旧版无人拦）',
    file: 'Claw/probe_cust_harness.js',
    from: "ck(DIAG_V >= 'v1.3.24',",
    to: "ck(true && DIAG_V,",
    gate: ['G24 两个 harness 都从源码动态读 DIAG_BUILD 并校验日志版本一致'],
    harness: []
  },
  /* ---- G25 反向注入（2026-10-14 长沙引航日志逼出来的「诊断要给结论」这组） ---- */
  {
    name: 'R9 🚨 两处判定都挪走（summary 无 verdict 可读 ⇒ 一律误判 nocoll）',
    // 只挪 unitsB 那处，unitsA 还会把 verdict 传下去 ⇒ 测不到。所以两处一起打掉。
    from: "      verdict = handlerVerdictFromRow(hits, p.wantBtypeid || '');\n",
    to: "",
    gate: ['G25f 两次查询各自在拿到 hits 的当刻判定并写进 payload'],
    harness: ['🚨 长沙引航判为 empty（认证列在但值空）', '认证列在（只是值为空）时不得误判成 nocoll']
  },
  {
    name: 'R10 summary 改回自己解析日志文本（p.verdict 不看，自己翻 log）',
    from: "    const pv = p.verdict || null;",
    to: "    const pv = null; void log;",
    gate: ['🚨 G25f summary 只读 payload 里的判定，不解析日志文本'],
    harness: ['🚨 长沙引航判为 empty（认证列在但值空）']
  },
  {
    name: 'R11 empty 档不说「正确读取」（用户会以为程序坏了）',
    from: "属于正确读取，不是程序故障。'",
    to: "读取失败，请检查配置。'",
    gate: ['G25e empty 档明说是「正确读取，不是程序故障」'],
    harness: ['empty 档说清「属于正确读取，不是程序故障」']
  },
  {
    name: 'R12 empty 档不再告诉用户去哪设（只剩一句「没读到」）',
    from: "    + '要让它有经手人，请到管家婆「基本信息 → 单位信息 → 默认经手人」里选一个人保存，之后再点一次「同步经手人」即可回填。'",
    to: "    + ''",
    gate: ['G25c 读到空时明确告诉用户去哪设'],
    harness: ['empty 档直接告诉用户去哪设置']
  },
  {
    name: 'R13 旧的「找列名发给开发」引导放回来（用户白转一圈的老坑）',
    from: "    lines.push('———— 诊断结论 ————');",
    to: "    lines.push('怎么读这份日志：在上面任意一次查询的「整行值」里，找出**值是职员编号或职员姓名**的那一列。');\n    lines.push('———— 诊断结论 ————');",
    gate: ['G25d 旧的「找出值是职员编号或职员姓名的那一列」引导已移除'],
    harness: ['旧的「找列名发给开发」引导已下线']
  },
  {
    name: 'R14 三档判定只剩一档（拿不到行也报「已读到」＝ 假成功）',
    from: "  if (!rows.length) return { verdict: 'nocoll', id: null, name: null, noRow: true };",
    to: "  if (!rows.length) return { verdict: 'has', id: '00002', name: '郑印', noRow: true };",
    gate: ['🚨 G25b 判定函数真的分三支返回'],
    harness: []
  }
];

console.log('=== G22/G23 反向注入 ===\n');

SCENES.forEach(function (s) {
  const target = s.file || ERP;              // 默认注入 erpApi；带 file 的注入 harness 自身
  const orig = s.file ? H_ORIG : ORIG;
  if (orig.indexOf(s.from) < 0) {
    fail++;
    console.log('✖ ' + s.name + '：待注入文本在 ' + target + ' 里找不到（代码已变，场景需重写）');
    return;
  }
  fs.writeFileSync(target, orig.split(s.from).join(s.to));
  const g = run('Claw/check-erp-payload.js');
  const h = run(HARNESS);
  restore();

  const gRed = s.gate.length ? gateRed(g.out, s.gate) : null;
  const hRed = s.harness.length ? harnessRed(h.out, s.harness) : null;
  const okAll = (s.gate.length ? gRed : true) && (s.harness.length ? hRed : true);
  if (okAll) {
    pass++;
    console.log('✅ ' + s.name);
    console.log('   守门变红=' + (s.gate.length ? gRed : '不适用') + '  harness变红=' + (s.harness.length ? hRed : '不适用'));
  } else {
    fail++;
    console.log('✖ ' + s.name);
    console.log('   守门变红=' + (s.gate.length ? gRed : '不适用') + '  harness变红=' + (s.harness.length ? hRed : '不适用'));
    if (s.gate.length && !gRed) {
      console.log('   守门尾部：' + g.out.split('\n').filter(function (x) { return x.indexOf('❌') >= 0; }).slice(0, 3).join(' | '));
    }
    if (s.harness.length && !hRed) {
      console.log('   harness 失败行：' + h.out.split('\n').filter(function (x) { return x.indexOf('✖') >= 0; }).slice(0, 3).join(' | '));
    }
  }
});

// 恢复态复验：必须全绿
restore();
const g2 = run('Claw/check-erp-payload.js');
const h2 = run(HARNESS);
const gTail = (g2.out.trim().split('\n').slice(-1)[0] || '');
const hTail = (h2.out.trim().split('\n').slice(-1)[0] || '');
if (g2.code === 0 && /0 失败/.test(gTail)) {
  pass++;
  console.log('✅ 恢复后守门全绿（' + gTail.trim() + '）');
} else {
  fail++;
  console.log('✖ 恢复后守门未全绿：' + gTail.trim());
}
if (h2.code === 0 && /失败 0/.test(hTail)) {
  pass++;
  console.log('✅ 恢复后 harness 全绿（' + hTail.trim() + '）');
} else {
  fail++;
  console.log('✖ 恢复后 harness 未全绿：' + hTail.trim());
}

console.log('\n反向注入：通过 ' + pass + '，失败 ' + fail);
process.exit(fail ? 1 : 0);