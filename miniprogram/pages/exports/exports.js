const api = require('../../utils/request')
const session = require('../../utils/session')

const ALL_TYPES = [
  { value: 'WORK_RECORDS', label: '施工记录明细（WORK_RECORDS）' },
  { value: 'MANIFEST', label: '月度施工清单（MANIFEST）' },
  { value: 'SETTLEMENT', label: '4S 店结算版本链（SETTLEMENT）' },
  { value: 'RECONCILIATION', label: '对账 G6 快照汇总（RECONCILIATION）' }
]
const TYPE_LABELS = {
  WORK_RECORDS: '施工记录',
  MANIFEST: '月度清单',
  SETTLEMENT: '4S 结算',
  RECONCILIATION: '对账快照'
}

function currentMonth() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function shortSha(h) {
  return h ? `${String(h).slice(0, 14)}…${String(h).slice(-8)}` : ''
}

Page({
  data: {
    stores: [],
    storeIdx: 0,
    currentStoreId: '',
    currentStoreName: '',
    isOwner: false,
    typeOptions: ALL_TYPES,
    typeIdx: 0,
    exportType: 'WORK_RECORDS',
    needMonth: true,
    format: 'CSV',
    month: currentMonth(),
    maskPii: true,
    reason: '',
    submitting: false,
    lastResult: null,
    history: []
  },

  onShow() {
    if (!session.ensureLogin()) return
    const profile = session.getProfile() || {}
    const roles = profile.roles || []
    const isOwner = roles.includes('DEALER_OWNER')
    const canInternal = isOwner || roles.includes('SALESPERSON')
    const typeOptions = canInternal ? ALL_TYPES : [ALL_TYPES[0]]
    const stores = profile.stores || []
    const curId = session.getCurrentStore() || (stores[0] && stores[0].storeId) || ''
    const idx = Math.max(0, stores.findIndex((s) => s.storeId === curId))
    const chosen = stores[idx] || {}
    this.setData({
      stores,
      storeIdx: idx,
      currentStoreId: chosen.storeId || '',
      currentStoreName: chosen.storeName || '',
      isOwner,
      typeOptions,
      typeIdx: 0,
      exportType: typeOptions[0].value,
      needMonth: true,
      maskPii: true
    })
    if (chosen.storeId) this.loadHistory()
  },

  onPullDownRefresh() {
    this.loadHistory().finally(() => wx.stopPullDownRefresh())
  },

  onStoreChange(e) {
    const idx = Number(e.detail.value)
    const chosen = this.data.stores[idx]
    if (!chosen) return
    this.setData({ storeIdx: idx, currentStoreId: chosen.storeId, currentStoreName: chosen.storeName, lastResult: null })
    this.loadHistory()
  },

  onTypeChange(e) {
    const typeIdx = Number(e.detail.value)
    const exportType = this.data.typeOptions[typeIdx].value
    this.setData({ typeIdx, exportType, needMonth: exportType !== 'RECONCILIATION' })
  },

  onFormatTap(e) { this.setData({ format: e.currentTarget.dataset.fmt }) },
  onMonthChange(e) { this.setData({ month: e.detail.value }) },
  onMaskChange(e) { this.setData({ maskPii: Boolean(e.detail.value) }) },
  onReasonInput(e) { this.setData({ reason: e.detail.value }) },

  async loadHistory() {
    if (!this.data.currentStoreId) return
    try {
      const res = await api.get(`/v1/stores/${this.data.currentStoreId}/exports`)
      const history = ((res.data || res).items || []).map((x) => ({
        ...x,
        typeLabel: TYPE_LABELS[x.exportType] || x.exportType,
        shortSha: shortSha(x.sha256)
      }))
      this.setData({ history })
    } catch (e) {
      wx.showToast({ title: e.message || '加载导出历史失败', icon: 'none' })
    }
  },

  async onExport() {
    if (this.data.submitting || !this.data.currentStoreId) return
    const { exportType, format, month, maskPii, reason } = this.data
    if (!maskPii && !reason.trim()) {
      wx.showToast({ title: '导出明文 PII 必须填写审计原因', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    try {
      const body = { exportType, format, maskPii, reason: reason.trim() || undefined }
      if (exportType === 'SETTLEMENT') body.period = month
      else if (exportType !== 'RECONCILIATION') body.workMonth = month
      const res = await api.post(`/v1/stores/${this.data.currentStoreId}/exports`, body)
      const d = res.data || res
      this.setData({
        lastResult: {
          ...d,
          shortSha: shortSha(d.sha256),
          preview: String(d.content || '').slice(0, 600)
        }
      })
      wx.showToast({ title: `已导出 ${d.rowCount} 行`, icon: 'success' })
      await this.loadHistory()
    } catch (e) {
      wx.showToast({ title: e.message || '导出失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  onCopyResult() {
    if (!this.data.lastResult) return
    wx.setClipboardData({
      data: this.data.lastResult.content,
      success: () => wx.showToast({ title: '已复制到剪贴板', icon: 'success' })
    })
  }
})
