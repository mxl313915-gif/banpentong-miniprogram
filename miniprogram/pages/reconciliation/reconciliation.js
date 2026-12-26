const api = require('../../utils/request')
const session = require('../../utils/session')

function currentMonth() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function shortHash(h) {
  if (!h) return 'NULL（创世首版）'
  return `${String(h).slice(0, 12)}…${String(h).slice(-8)}`
}

Page({
  data: {
    stores: [],
    storeIdx: 0,
    currentStoreId: '',
    currentStoreName: '',
    isOwner: false,
    scopes: [],
    selectedScopeId: '',
    detail: null,
    chainReport: null,
    newMonth: currentMonth(),
    newR0: '',
    newS0: '',
    leafTitle: '',
    leafCap: '',
    submitting: false,
    verifying: false
  },

  onShow() {
    if (!session.ensureLogin()) return
    const profile = session.getProfile() || {}
    const roles = profile.roles || []
    if (!roles.includes('DEALER_OWNER') && !roles.includes('SALESPERSON')) {
      wx.showToast({ title: '漆工不可访问内部对账数据', icon: 'none' })
      wx.navigateBack()
      return
    }
    const stores = profile.stores || []
    const curId = session.getCurrentStore() || (stores[0] && stores[0].storeId) || ''
    const idx = Math.max(0, stores.findIndex((s) => s.storeId === curId))
    const chosen = stores[idx] || {}
    this.setData({
      stores,
      storeIdx: idx,
      currentStoreId: chosen.storeId || '',
      currentStoreName: chosen.storeName || '',
      isOwner: roles.includes('DEALER_OWNER')
    })
    if (chosen.storeId) this.loadScopes()
  },

  onPullDownRefresh() {
    this.loadScopes().finally(() => wx.stopPullDownRefresh())
  },

  onStoreChange(e) {
    const idx = Number(e.detail.value)
    const chosen = this.data.stores[idx]
    if (!chosen) return
    this.setData({ storeIdx: idx, currentStoreId: chosen.storeId, currentStoreName: chosen.storeName, selectedScopeId: '', detail: null, chainReport: null })
    this.loadScopes()
  },

  onNewMonthChange(e) { this.setData({ newMonth: e.detail.value }) },
  onNewR0Input(e) { this.setData({ newR0: e.detail.value }) },
  onNewS0Input(e) { this.setData({ newS0: e.detail.value }) },
  onLeafTitleInput(e) { this.setData({ leafTitle: e.detail.value }) },
  onLeafCapInput(e) { this.setData({ leafCap: e.detail.value }) },

  async loadScopes() {
    if (!this.data.currentStoreId) return
    try {
      const res = await api.get(`/v1/stores/${this.data.currentStoreId}/reconciliations`)
      const scopes = (res.data || res).items || []
      const selectedScopeId = (this.data.selectedScopeId && scopes.some((s) => s.scopeId === this.data.selectedScopeId))
        ? this.data.selectedScopeId
        : (scopes[0] ? scopes[0].scopeId : '')
      this.setData({ scopes, selectedScopeId })
      if (selectedScopeId) await this.loadDetail(selectedScopeId)
      else this.setData({ detail: null, chainReport: null })
    } catch (e) {
      wx.showToast({ title: e.message || '加载对账列表失败', icon: 'none' })
    }
  },

  onSelectScope(e) {
    const id = e.currentTarget.dataset.id
    this.setData({ selectedScopeId: id, chainReport: null })
    this.loadDetail(id)
  },

  async loadDetail(scopeId) {
    try {
      const res = await api.get(`/v1/stores/${this.data.currentStoreId}/reconciliations/${scopeId}`)
      const d = res.data || res
      const allocMap = (d.candidate && d.candidate.fifoAllocation) || {}
      d.leaves = (d.leaves || []).map((l) => ({ ...l, allocQty: allocMap[l.leafId] || '0.00' }))
      d.snapshots = (d.snapshots || []).map((s) => ({
        ...s,
        shortContentHash: shortHash(s.contentHash),
        shortEnvelopeHash: shortHash(s.envelopeHash),
        shortPrevHash: shortHash(s.previousHash)
      }))
      this.setData({ detail: d })
    } catch (e) {
      wx.showToast({ title: e.message || '加载详情失败', icon: 'none' })
    }
  },

  async onCreateScope() {
    if (this.data.submitting) return
    this.setData({ submitting: true })
    try {
      const res = await api.post(`/v1/stores/${this.data.currentStoreId}/reconciliations`, {
        scopeLevel: 2,
        workMonths: [this.data.newMonth],
        R0: this.data.newR0.trim() || undefined,
        S0: this.data.newS0.trim() || undefined
      })
      const created = res.data || res
      wx.showToast({ title: '对账范围已创建', icon: 'success' })
      this.setData({ newR0: '', newS0: '', selectedScopeId: created.scopeId })
      await this.loadScopes()
    } catch (e) {
      wx.showToast({ title: e.message || '创建失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  async onAddLeaf() {
    if (this.data.submitting || !this.data.selectedScopeId) return
    if (!this.data.leafTitle.trim() || !this.data.leafCap.trim()) {
      wx.showToast({ title: '请填写差异说明和容量', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    try {
      await api.post(`/v1/stores/${this.data.currentStoreId}/reconciliations/${this.data.selectedScopeId}/discrepancies`, {
        title: this.data.leafTitle.trim(),
        capacityQty: this.data.leafCap.trim()
      })
      wx.showToast({ title: '差异叶子已登记', icon: 'success' })
      this.setData({ leafTitle: '', leafCap: '' })
      await this.loadDetail(this.data.selectedScopeId)
    } catch (e) {
      wx.showToast({ title: e.message || '登记失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  async onPublishSnapshot() {
    if (this.data.submitting || !this.data.detail) return
    this.setData({ submitting: true })
    try {
      await api.post(`/v1/stores/${this.data.currentStoreId}/reconciliations/${this.data.detail.scopeId}/publish`, {
        expectedRowVersion: this.data.detail.rowVersion,
        reason: '正式发布对账快照'
      })
      wx.showToast({ title: 'G6 快照已发布', icon: 'success' })
      await this.loadScopes()
    } catch (e) {
      wx.showToast({ title: e.message || '发布失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  async onVerifyChain() {
    if (this.data.verifying || !this.data.detail) return
    this.setData({ verifying: true })
    try {
      const res = await api.get(`/v1/stores/${this.data.currentStoreId}/reconciliations/${this.data.detail.scopeId}/verify-chain`)
      const rep = res.data || res
      this.setData({ chainReport: { ...rep, shortHash: shortHash(rep.last_envelope_hash) } })
      wx.showToast({ title: '链校验 PASS', icon: 'success' })
    } catch (e) {
      wx.showToast({ title: e.message || '校验失败', icon: 'none' })
    } finally {
      this.setData({ verifying: false })
    }
  }
})
