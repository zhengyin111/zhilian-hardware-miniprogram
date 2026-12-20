const { themed } = require('../../../utils/theme');
// pages/admin/zip-images/index.js
// 管理员批量传产品图：从微信聊天选 .zip → 按文件名（型号）自动匹配商品 → 批量写入 images。
// 🚨 错误只出人话（humanError），技术细节不铺界面；耗时任务走 zipImages 后台接力（见 ./services/zipImages.js）。
const { isAdmin } = require('../../../utils/auth');
const { uploadZip, runZipImport } = require('../services/zipImages');
const { callFunction } = require('../../../utils/cloud');
const { copySimple } = require('../../../utils/clipboard');
const { bizError, techLine } = require('../../../utils/errtext');
const { shareCard, timelineCard } = require('../../../utils/share');

Page(themed({
  onShareAppMessage() {
    return shareCard({ title: '数通&布线订单报价 · 批量传图', path: '/pages/index/index' });
  },

  onShareTimeline() {
    return timelineCard({ title: '数通&布线订单报价 · 批量传图' });
  },

  data: {
    isAdmin: false,
    isReal: true,            // chooseMessageFile 仅真机 / PC 微信可用
    step: 'idle',            // idle | uploading | processing | done | error
    fileName: '',
    total: 0,
    done: 0,
    progressText: '',
    soft: false,             // 后台仍在跑（被 3 秒上限掐断是常态，不是失败）
    report: { matched: 0, unmatched: [], overCap: [], errors: [], note: '', unmatchedDetail: {} },
    errorText: '',
    errorRaw: '',          // 「技术详情」：排查用原文，只在错误卡上展示 + 一键复制
    // 匹配诊断面板：不依赖上传流程，任何状态都可开；专门回答「为什么我的型号配不上」
    diagOpen: false,
    diagLoading: false,
    diag: null,            // { dbTotal, sample:[model...], diag:[{name,candidates,trace,hit}], elapsed }
    diagNames: ''          // 每行一个图片名/型号，最多取前 5 个
  },

  onShow() {
    let isReal = true;
    try { isReal = wx.getSystemInfoSync().platform !== 'devtools'; } catch (e) {}
    this.setData({ isAdmin: isAdmin(), isReal });
  },

  chooseZip() {
    if (!this.data.isAdmin) return;
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      // 扩展名不带点：带点在 PC 微信下会静默不响应
      extension: ['zip'],
      success: (res) => {
        const f = res.tempFiles && res.tempFiles[0];
        if (!f) return;
        // 🚨 路径字段在不同平台/基础库上并不统一（path / tempFilePath）：取不到就明确报错，
        //    绝不让一个 undefined 传给 wx.cloud.uploadFile ——那会变成没头没尾的
        //    「createUploadTask:fail file not found」，排查时完全看不出是丢字段（2026-10-13 事故）。
        const p = f.path || f.tempFilePath || '';
        if (!p) {
          wx.showModal({ title: '读取文件失败', content: '没能拿到所选文件的本地路径，请重新选择一次。', showCancel: false });
          return;
        }
        // 🚨 大文件更易触发云端下载抖动，提前拦截给出人话，避免传到一半才报「下载失败」
        //    上限放到 200MB：单包越大，云函数「下载+解压」那步越吃超时预算，
        //    真正稳妥的做法仍是分卷（每卷 ~700 张图 / ~90MB），单卷越小心态越稳。
        const MAX = 200 * 1024 * 1024; // 200MB
        if (f.size && f.size > MAX) {
          wx.showModal({
            title: '压缩包过大',
            content: '当前压缩包约 ' + (f.size / 1024 / 1024).toFixed(1) + ' MB，超过 200MB 上限。建议按 90MB 左右分卷后再逐卷上传，单卷越小心态越稳。',
            showCancel: false
          });
          return;
        }
        this.start(p, f.name, f.size);
      },
      fail: (err) => {
        const msg = (err && err.errMsg) || '';
        if (msg.indexOf('cancel') < 0) wx.showToast({ title: '未选择文件', icon: 'none' });
      }
    });
  },

  async start(tempPath, name, size) {
    this.setData({ step: 'uploading', fileName: name, progressText: '压缩包上传中…', soft: false, errorRaw: '' });
    let fileID = null;
    try {
      fileID = await uploadZip(tempPath, name, size);
    } catch (e) {
      this.setData({
        step: 'error',
        // 人话给界面；技术详情单独一行（可复制），避免像过去那样被截成「…uploa…」看不出名堂
        errorText: bizError(e, '压缩包上传失败'),
        errorRaw: (e && e.raw) ? e.raw : techLine(e, 200)
      });
      wx.showToast({ title: '上传失败', icon: 'none' });
      return;
    }
    this.setData({ step: 'processing', progressText: '正在解压并匹配…' });
    try {
      const out = await runZipImport(fileID, (p) => {
        this.setData({
          progressText: p.progress || '',
          done: p.done || 0,
          total: p.total || 0
        });
      });
      if (out && out.ok) {
        this.setData({
          step: 'done',
          report: out.report || { matched: 0, unmatched: [], overCap: [], errors: [], note: '' },
          done: out.total || 0,
          total: out.total || 0,
          soft: false
        });
        wx.showToast({ title: '传图完成', icon: 'none' });
        return;
      }
      // 慢 ≠ 失败：接力任务被 3 秒上限掐断是常态，服务端往往还在跑完
      if (out && out.soft) {
        this.setData({
          step: 'done',
          report: out.report || { matched: 0, unmatched: [], overCap: [], errors: [], note: '' },
          done: out.total || 0,
          total: out.total || 0,
          soft: true,
          progressText: out.errMsg || '后台仍在同步，稍后刷新商品管理即可看到'
        });
        return;
      }
      // 真失败（如后台处理未能启动）：如实报错，不再伪装成「传图完成 0 张」
      this.setData({ step: 'error', errorText: (out && out.errMsg) || '批量传图失败', errorRaw: '' });
      wx.showToast({ title: '传图失败', icon: 'none' });
    } catch (e) {
      this.setData({
        step: 'error',
        errorText: bizError(e, '批量传图失败'),
        errorRaw: (e && e.raw) ? e.raw : techLine(e, 200)
      });
      wx.showToast({ title: '传图失败', icon: 'none' });
    }
  },

  reset() {
    this.setData({
      step: 'idle', fileName: '', total: 0, done: 0, progressText: '', soft: false,
      report: { matched: 0, unmatched: [], overCap: [], errors: [], note: '', unmatchedDetail: {} }, errorText: '', errorRaw: ''
    });
  },

  goProducts() {
    wx.navigateTo({ url: '/pages/admin/products/products' });
  },

  copyList(e) {
    const which = e.currentTarget.dataset.which; // 'unmatched' | 'overCap' | 'errors'
    const list = this.data.report[which] || [];
    if (!list.length) return;
    // 未匹配列表连诊断提示一起复制：排查时「差在哪」比「是谁」更重要
    if (which === 'unmatched') {
      const detail = this.data.report.unmatchedDetail || {};
      const text = list.map(function (n) { return detail[n] ? (n + '（' + detail[n] + '）') : n; }).join('\n');
      copySimple(text, '已复制');
      return;
    }
    copySimple(list.join('\n'), '已复制');
  },

  copyErr() {
    const t = this.data.errorText || '';
    const raw = this.data.errorRaw || '';
    if (!t && !raw) return;
    // 连技术详情一起复制：排查时一句人话不够，需要原始 errMsg / 路径 / 大小
    copySimple(raw ? (t + '\n' + raw) : t, '已复制');
  },

  /* ================= 匹配诊断 ================= */
  // 为什么加：批量传图失败时，过去只能靠猜（形态差？库里没货？正查超时？）。
  // 现在一次诊断拿到三样事实：库内型号总数、库内型号样本原文、对指定图片名的逐级匹配 trace。
  // 🚨 诊断跑的是与实际传图**同一套** matchProducts（云函数内共用），看到的即实际发生的。

  toggleDiag() {
    const open = !this.data.diagOpen;
    this.setData({ diagOpen: open });
    // 首次展开自动拉一次样本（不带图片名）：先回答「库里到底有没有货、型号长什么样」
    if (open && !this.data.diag && !this.data.diagLoading) this.runDiag();
  },

  onDiagNames(e) {
    this.setData({ diagNames: e.detail.value });
  },

  async runDiag() {
    if (this.data.diagLoading) return;
    this.setData({ diagLoading: true });
    try {
      const names = String(this.data.diagNames || '')
        .split('\n')
        .map(function (s) { return s.trim(); })
        .filter(Boolean)
        .slice(0, 5);                       // 服务端预算内最多 5 个，多截断
      const res = await callFunction('zipImages', { action: 'diag', imgNames: names });
      this.setData({ diag: res || null });
      if (!res || (!res.diag || !res.diag.length) && !(res.sample || []).length) {
        wx.showToast({ title: '没取到诊断数据', icon: 'none' });
      }
    } catch (e) {
      wx.showToast({ title: bizError(e, '诊断失败'), icon: 'none' });
    } finally {
      this.setData({ diagLoading: false });
    }
  },

  copyDiag() {
    const d = this.data.diag;
    if (!d) return;
    const lines = [];
    lines.push('【库内商品型号总数】' + (d.dbTotal != null ? d.dbTotal + ' 款' : '未知'));
    if (d.countErr) lines.push('总数查询报错：' + d.countErr);
    lines.push('【库内型号样本】' + ((d.sample || []).length ? (d.sample || []).join('、') : '（没取到）'));
    if (d.sampleErr) lines.push('样本查询报错：' + d.sampleErr);
    (d.diag || []).forEach(function (one) {
      lines.push('');
      lines.push('【图片名】' + one.name);
      lines.push('  候选：' + (one.candidates || []).join(' | '));
      (one.steps || []).forEach(function (lv) {
        lines.push('  ' + lv.step + '「' + lv.cand + '」→ ' + (lv.hit ? '命中' : '未命中') + '（' + lv.ms + 'ms' + (lv.err ? '，报错：' + lv.err : '') + '）');
      });
      lines.push('  最终：' + (one.hit ? ('命中「' + one.hit.model + '」等 ' + one.hit.count + ' 款') : '未匹配'));
    });
    if (d.elapsed != null) lines.push('');
    if (d.elapsed != null) lines.push('（诊断耗时 ' + d.elapsed + 'ms' + (d.budgetStop ? '，因超预算提前停止' : '') + '）');
    copySimple(lines.join('\n'), '已复制诊断结果');
  }
}));
