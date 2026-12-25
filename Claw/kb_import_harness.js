// Claw/kb_import_harness.js —— 旧版冒烟（v1.6.17~25 时代的端到端）：2 个表 parse / ai 模式都能 done。
// v1.6.29 起任务由云端接力链 kbImportRun 推进（前端 kbImportPoll 只读）；本地 mock 需支持条件 update / $inc / 自调用，
// 完整 mock 见 Claw/kb_progress_harness.js —— 这里复用同一套。
// 运行：node Claw/kb_import_harness.js
const { execFileSync } = require('child_process');
const path = require('path');
try {
  const out = execFileSync(process.execPath, [path.join(__dirname, 'kb_progress_harness.js')], { encoding: 'utf8' });
  process.stdout.write(out);
  process.exit(/失败 0/.test(out) ? 0 : 1);
} catch (e) {
  process.stdout.write((e && e.stdout) || '');
  process.exit(1);
}
