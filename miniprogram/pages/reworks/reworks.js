const api = require('../../utils/request')
const session = require('../../utils/session')

const STATUS_TEXT = {
  PENDING_VERIFY: '待核实',
  VERIFIED: '已确认返工（0 板块）',
  CONVERTED_TO_NEW: '核实不通过·转新业务',
  CANCELLED: '已取消'
}

Page({
  data: { items: [], isOwner: false, loading: false },

  onShow() {
    if (!session.ensureLogin()) return
    const profile = session.getProfile()
    this.setData({ isOwner: Boolean(profile && (profile.roles || []).includes('DEALER_OWNER')) })
    this.load()
  },

  async load() {
    this.setData({ loading: true })
    try {
      const res = await api.get('/v1/reworks')
      const items = ((res.data || res).items || []).map((r) => ({
        ...r,
        statusText: STATUS_TEXT[r.verifyStatus] || r.verifyStatus,
        partsText: (r.parts || []).map((p) => p.name).join('、')
      }))
      this.setData({ items })
    } catch (e) {
      wx.showToast({ title: e.message || '加载失败', icon: 'none' })
    } finally {
      this.setData({ loading: false })
    }
  },

  async onVerify(e) {
    const { id, action } = e.currentTarget.dataset
    try {
      const res = await api.post(`/v1/reworks/${encodeURIComponent(id)}/verify`, { action })
      const d = res.data || res
      if (d.requireNewWorkRecord) {
        wx.showModal({
          title: '已转为新业务',
          content: '原返工记录已保留并标记为“转新业务”，是否现在前往新建正常施工登记？',
          success: ({ confirm }) => { if (confirm) wx.navigateTo({ url: '/pages/work-register/work-register' }) }
        })
      } else {
        wx.showToast({ title: '核实已保存', icon: 'success' })
      }
      await this.load()
    } catch (err) {
      wx.showToast({ title: err.message || '操作失败', icon: 'none' })
    }
  },

  onOpenRecord(e) {
    wx.navigateTo({ url: `/pages/work-detail/work-detail?id=${e.currentTarget.dataset.recordId}` })
  }
})
