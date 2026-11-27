// verify-t15.js —— 反向注入验证：候选表实证列名（btypeid_definput/btypeid_definputname）
// 每个场景把 erpApi 打回旧形态，确认 check-erp-payload 的 G15e* 与 probe_cust_harness 的
// 【I】【J】如期变红；恢复后必须全绿。任何一个场景不变红 = 断言是哑的，必须修断言。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = '/Users/zhengyin/WorkBuddy/2026-10-07-10-22-43/zhilian-hardware-miniprogram';
const ERP = path.join(ROOT, 'cloudfunctions/erpApi/index.js');
const orig = fs.readFileSync(ERP, 'utf8');

function run(script) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, script)], { cwd: ROOT, encoding: 'utf8' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

// 断言必须出现的「变红证据」：守门失败行前缀是 ❌，harness 失败行前缀是 ✖。
// hNeedle = harness 侧必须变红的断言名（R3 只退顺序、不改运行结果，harness 不参与）。
const SCENES = [
  {
    name: 'R1 候选表删掉实证列 btypeid_definput（打回改动前）',
    from: "  'btypeid_definput',\n  'etypeid'",
    to: "  'etypeid'",
    expectRed: ['❌ G15e 候选表 ID 含实证列'],
    hNeedle: '✖ 候选表实证列直接命中'
  },
  {
    name: 'R2 候选表删掉实证列 btypeid_definputname',
    from: "  'btypeid_definputname',\n  'efullname'",
    to: "  'efullname'",
    expectRed: ['❌ G15e2 候选表 NAME 含实证列'],
    hNeedle: '✖ 候选表实证列直接命中'
  },
  {
    name: 'R3 实证列排在猜测列 etypeid 之后（顺序退化为猜测优先）',
    from: "  'btypeid_definput',\n  'etypeid'",
    to: "  'etypeid',\n  'btypeid_definput'",
    expectRed: ['❌ G15e 候选表 ID 含实证列'],
    hNeedle: null   // 行里没有 etypeid 键，移序不改运行结果；顺序只由守门断言守
  },
  {
    name: 'R4 把裸列名 definput 加进候选表（默认录入人误当经手人）',
    from: "  'btypeid_definput',\n  'etypeid'",
    to: "  'btypeid_definput', 'definput',\n  'etypeid'",
    expectRed: ['❌ G15e3 不得把裸列名 definput'],
    hNeedle: '✖ 行里只有裸 definput'
  }
];

let pass = 0, fail = 0;
(async () => {
  for (const s of SCENES) {
    if (orig.indexOf(s.from) < 0) {
      console.log('✖ ' + s.name + '：锚点没找到，场景本身写错了');
      fail++; continue;
    }
    fs.writeFileSync(ERP, orig.replace(s.from, s.to));
    const g = run('Claw/check-erp-payload.js');
    const gateRed = s.expectRed.some(n => g.out.indexOf(n) >= 0);
    let hRed = true;   // hNeedle 为 null 的场景 harness 不参与
    if (s.hNeedle) {
      const h = run('Claw/probe_cust_harness.js');
      hRed = h.out.indexOf(s.hNeedle) >= 0;
    }
    if (gateRed && hRed) {
      pass++; console.log('✅ ' + s.name + '：守门如期变红' + (s.hNeedle ? '，harness 也变红' : '（顺序只归守门守）'));
    } else {
      fail++;
      console.log('✖ ' + s.name + '：守门变红=' + gateRed + ' harness变红=' + hRed);
    }
    fs.writeFileSync(ERP, orig);   // 先恢复再跑下一个场景
  }
  // 恢复后必须全绿
  const g = run('Claw/check-erp-payload.js');
  const h = run('Claw/probe_cust_harness.js');
  if (g.code === 0 && h.code === 0) { pass++; console.log('✅ 恢复后守门 + harness 全绿'); }
  else { fail++; console.log('✖ 恢复后仍有红：' + g.out.split('\n').slice(-3).join(' | ') + ' / ' + h.out.split('\n').slice(-3).join(' | ')); }

  console.log('\nverify-t15：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})();
