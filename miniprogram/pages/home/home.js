const api = require('../../utils/request')
const qty = require('../../utils/plate-qty')
const session = require('../../utils/session')

function currentMonth() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

Page({
  data: {
    month: currentMonth(),
    monthEnd: currentMonth(),
    tenantName: '',
    storeName: '',
    hasStores: true,
    isOwner: false,
    canViewSettlement: false,
    loading: false,
    stats: {
      formalPanelText: '0.00',
      publishedManifestText: null,
      effectiveSettlementText: null,
      totalRecords: 0,
      calculatedRecords: 0,
      pendingRuleRecords: 0,
      pendingApprovals: 0
    }
  },

  onShow() {
    if (!session.ensureLogin()) return
    const profile = session.getProfile()
    const roles = (profile && profile.roles) || []
    const isOwner = roles.includes('DEALER_OWNER')
    const isSales = roles.includes('SALESPERSON')
    const currentId = session.getCurrentStore()
    const stores = (profile && profile.stores) || []
    const store = stores.find((s) => s.storeId === currentId)
    this.setData({
      tenantName: (profile && profile.tenantName) || '',
      storeName: store ? store.storeName : '未选择门店',
      hasStores: stores.length > 0,
      isOwner,
      canViewSettlement: isOwner || isSales
    })
    this.load()
  },

  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh())
  },

  onMonthChange(e) {
    this.setData({ month: e.detail.value })
    this.load()
  },

  async load() {
    this.setData({ loading: true })
    try {
      const res = await api.get('/v1/dashboard', {
        month: this.data.month,
        storeId: this.data.isOwner ? undefined : (session.getCurrentStore() || undefined)
      })
      const d = res.data || res
      const micros = qty.toMicros(d.formalPanelTotal)
      const pubMicros = d.publishedManifestTotal != null ? qty.toMicros(d.publishedManifestTotal) : null
      this.setData({
        stats: {
          formalPanelText: micros == null ? '0.00' : qty.toDisplay2(micros),
          publishedManifestText: pubMicros == null ? null : qty.toDisplay2(pubMicros),
          effectiveSettlementText: d.effectiveSettlementTotal == null ? null : qty.formatSignedDisplay2(d.effectiveSettlementTotal),
          totalRecords: d.totalRecords || 0,
          calculatedRecords: d.calculatedRecords || 0,
          pendingRuleRecords: d.pendingRuleRecords || 0,
          pendingApprovals: d.pendingApprovals || 0
        }
      })
    } catch (e) {
      wx.showToast({ title: e.message || '概况加载失败', icon: 'none' })
    } finally {
      this.setData({ loading: false })
    }
  },

  go(e) {
    wx.navigateTo({ url: e.currentTarget.dataset.url })
  }
})
