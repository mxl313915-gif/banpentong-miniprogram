const api = require('../../utils/request')
const session = require('../../utils/session')

const TABS = [
  { key: 'ALL', label: '全部' },
  { key: 'WORK', label: '施工' },
  { key: 'MATERIAL', label: '材料' },
  { key: 'SETTLEMENT', label: '结算' },
  { key: 'SYSTEM', label: '系统' }
]
const CAT_LABEL = { WORK: '施工', MATERIAL: '材料', SETTLEMENT: '结算', SYSTEM: '系统' }

Page({
  data: { tabs: TABS, active: 'ALL', items: [], loading: false },

  onShow() {
    if (!session.ensureLogin()) return
    this.load()
  },

  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh())
  },

  onTab(e) {
    this.setData({ active: e.currentTarget.dataset.key })
    this.load()
  },

  async load() {
    this.setData({ loading: true })
    try {
      const res = await api.get('/v1/messages', { category: this.data.active })
      const rows = ((res.data || res).items || []).map((m) => ({
        ...m,
        catText: CAT_LABEL[m.category] || '系统',
        timeText: String(m.createdAt || '').replace('T', ' ').slice(0, 16)
      }))
      this.setData({ items: rows })
    } catch (e) {
      wx.showToast({ title: e.message || '消息加载失败', icon: 'none' })
    } finally {
      this.setData({ loading: false })
    }
  },

  onTapItem(e) {
    const id = e.currentTarget.dataset.recordId
    if (id) wx.navigateTo({ url: `/pages/work-detail/work-detail?id=${id}` })
  }
})
