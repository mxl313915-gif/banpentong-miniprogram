const api = require('../../utils/request')
const session = require('../../utils/session')

Page({
  data: { items: [], loading: false },

  onShow() {
    if (!session.ensureLogin()) return
    this.load()
  },

  async load() {
    this.setData({ loading: true })
    try {
      const res = await api.get('/v1/approvals', { status: 'PENDING' })
      this.setData({ items: (res.data || res).items || [] })
    } catch (e) {
      wx.showToast({ title: e.message || '加载失败', icon: 'none' })
    } finally {
      this.setData({ loading: false })
    }
  },

  onOpen(e) {
    wx.navigateTo({ url: `/pages/work-detail/work-detail?id=${e.currentTarget.dataset.id}` })
  }
})
