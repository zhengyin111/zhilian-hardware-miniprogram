// pages/product/components/image-viewer/index.js
// 商品图「看大图」浮层：全屏黑底 + 左右滑动看多图 + 右下角「保存图片」+ 右上角关闭。
//
// 🚨 为什么不用 wx.previewImage（微信原生大图）：
//    原生大图是一块**无法干预的界面**，既放不了下载按钮，也没法改文案。
//    而「图右下角要有个看得见的下载标识」正是本次需求 —— 只能自己画。
//    （代价：原生大图自带的双指放大没有了；长按保存也没有了。
//      取而代之的是**看得见**的保存按钮 —— 用户不用猜「长按能存」，这正是需求要的。）
//
// 🚨 状态放组件内（idx / saving），不靠页面回传：翻页是纯视图行为，
//    每翻一页都 setData 回页面会让整页（含长列表）重渲染，纯浪费。
const { saveImage } = require('../../services/album');
const modal = require('../../../../utils/modal');

Component({
  properties: {
    // 是否展示（页面控制）。false 时整块不渲染，不占用任何层级
    show: { type: Boolean, value: false },
    // 图片地址数组（云存储 fileID / 网址 / 本地路径都行）
    images: { type: Array, value: [] },
    // 打开时停在第几张
    current: { type: Number, value: 0 }
  },

  data: {
    idx: 0,
    saving: false
  },

  observers: {
    // 只在「打开」时对齐起始下标：翻页中 images/current 变化不应把用户拽回第一张
    'show, current': function (show, current) {
      if (!show) return;
      const n = (this.properties.images || []).length;
      let i = Number(current) || 0;
      if (i < 0 || i >= n) i = 0;
      if (i !== this.data.idx) this.setData({ idx: i });
    }
  },

  methods: {
    noop() {},

    // swiper 翻页：只更新组件内下标（保存按钮据此决定存哪张）
    onSwiper(e) {
      const i = Number(e && e.detail && e.detail.current) || 0;
      if (i !== this.data.idx) this.setData({ idx: i });
    },

    close() {
      this.triggerEvent('close');
    },

    // 点图片本身关闭 —— 与微信原生大图的习惯一致；右上角另有 × 作为显式出口
    onTapImage() {
      this.close();
    },

    async onSave() {
      // 🚨 防连点闸门必须落在任何 await 之前：点两次会走两轮授权 + 存两张
      if (this.data.saving) return;

      const list = this.properties.images || [];
      const src = list[this.data.idx];
      if (!src) {
        wx.showToast({ title: '没有可保存的图片', icon: 'none' });
        return;
      }

      this.setData({ saving: true });
      wx.showLoading({ title: '保存中…', mask: true });

      let r;
      try {
        r = await saveImage(src);
      } catch (e) {
        // 兜底：绝不让 async 抛出的异常吃掉 loading（那会让界面一直卡在「保存中」）
        r = { ok: false, kind: 'other', errMsg: '保存失败：' + String((e && e.message) || e) + '。请稍后重试。' };
      }

      wx.hideLoading();
      this.setData({ saving: false });

      if (r.ok) {
        wx.showToast({ title: '已保存到相册', icon: 'success' });
        return;
      }
      if (r.kind === 'cancel') {
        wx.showToast({ title: '已取消', icon: 'none' });
        return;
      }
      // 失败原因已经过分类，都是「能照做」的人话，直接摊开给用户
      modal.alert({ title: '保存失败', content: r.errMsg });
    }
  }
});
