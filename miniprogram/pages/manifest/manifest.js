const api = require('../../utils/request')
const qty = require('../../utils/plate-qty')
const session = require('../../utils/session')

const BUCKET_LABELS = {
  FORMAL: '正式入单',
  PENDING_RULE: '待定无规则',
  DEFERRED: '暂缓处理',
  EXCLUDED: '排除'
}
const REASON_LABELS = {
  VOIDED_OR_SUPERSEDED: '已作废或已取代',
  BACKFILL_REJECTED: '超期补录已驳回',
  NO_EFFECTIVE_RULE: '无有效合同规则',
  BACKFILL_PENDING_APPROVAL: '超期补录待老板审批',
  SPECIAL_PHOTO_MISSING: '特殊小件缺少照片证据',
  CORRECTION_PENDING: '存在待审批更正申请',
  VEHICLE_IDENTITY_MISSING: '缺少车辆身份标识'
}
const CLOSE_LABELS = { OPEN: '开放中', CLOSED: '已关账', REVISED: '重开修订中' }

function currentMonth() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function fmt2(wire) {
  const m = qty.toMicros(wire)
  return m == null ? '0.00' : qty.toDisplay2(m)
}

Page({
  data: {
    stores: [],
    storeIdx: 0,
    currentStoreId: '',
    currentStoreName: '',
    workMonth: currentMonth(),
    isOwner: false,
    loading: false,
    submitting: false,
    published: false,
    rowVersion: 0,
    currentVersionNo: 0,
    closeStatus: 'OPEN',
    closeStatusText: '未发布',
    previewTotalText: '0.00',
    publishedTotalText: '0.00',
    counts: { FORMAL: 0, PENDING_RULE: 0, DEFERRED: 0, EXCLUDED: 0, REWORK: 0 },
    activeBucket: 'ALL',
    allItems: [],
    filteredItems: [],
    versions: [],
    actionReason: ''
  },

  onShow() {
    if (!session.ensureLogin()) return
    const profile = session.getProfile() || {}
    const roles = profile.roles || []
    if (!roles.includes('DEALER_OWNER') && !roles.includes('SALESPERSON')) {
      wx.showToast({ title: '漆工不可访问清单管理', icon: 'none' })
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
    if (chosen.storeId) this.load()
  },

  onPullDownRefresh() {
    this.load().finally(() => wx.stopPullDownRefresh())
  },

  onStoreChange(e) {
    const idx = Number(e.detail.value)
    const chosen = this.data.stores[idx]
    if (!chosen) return
    this.setData({ storeIdx: idx, currentStoreId: chosen.storeId, currentStoreName: chosen.storeName })
    this.load()
  },

  onMonthChange(e) {
    this.setData({ workMonth: e.detail.value })
    this.load()
  },

  onBucketTap(e) {
    const activeBucket = e.currentTarget.dataset.bucket
    const filteredItems = activeBucket === 'ALL'
      ? this.data.allItems
      : this.data.allItems.filter((it) => it.bucket === activeBucket)
    this.setData({ activeBucket, filteredItems })
  },

  onReasonInput(e) {
    this.setData({ actionReason: e.detail.value })
  },

  async load() {
    if (!this.data.currentStoreId) return
    this.setData({ loading: true })
    try {
      const [prevRes, pubRes] = await Promise.all([
        api.get(`/v1/stores/${this.data.currentStoreId}/manifests/${this.data.workMonth}/preview`),
        api.get(`/v1/stores/${this.data.currentStoreId}/manifests/${this.data.workMonth}`)
      ])
      const prev = prevRes.data || prevRes
      const pub = pubRes.data || pubRes
      const allItems = (prev.items || []).map((it) => ({
        ...it,
        bucketLabel: BUCKET_LABELS[it.bucket] || it.bucket,
        reasonText: it.bucketReason ? (REASON_LABELS[it.bucketReason] || it.bucketReason) : '',
        qtyText: fmt2(it.qty)
      }))
      const activeBucket = this.data.activeBucket
      const filteredItems = activeBucket === 'ALL' ? allItems : allItems.filter((it) => it.bucket === activeBucket)
      const versions = (pub.versions || []).map((v) => ({
        ...v,
        closeStatusText: CLOSE_LABELS[v.closeStatus] || v.closeStatus,
        totalQtyText: fmt2(v.totalQty)
      }))
      const cur = pub.current
      this.setData({
        previewTotalText: fmt2(prev.formalTotalQty),
        counts: prev.counts || { FORMAL: 0, PENDING_RULE: 0, DEFERRED: 0, EXCLUDED: 0, REWORK: 0 },
        allItems,
        filteredItems,
        published: Boolean(pub.published),
        rowVersion: pub.rowVersion || 0,
        currentVersionNo: cur ? cur.versionNo : 0,
        closeStatus: cur ? cur.closeStatus : 'OPEN',
        closeStatusText: cur ? (CLOSE_LABELS[cur.closeStatus] || cur.closeStatus) : '未发布',
        publishedTotalText: cur ? fmt2(cur.totalQty) : '0.00',
        versions
      })
    } catch (e) {
      wx.showToast({ title: e.message || '加载失败', icon: 'none' })
    } finally {
      this.setData({ loading: false })
    }
  },

  async onPublish() {
    if (this.data.submitting) return
    this.setData({ submitting: true })
    try {
      await api.post(`/v1/stores/${this.data.currentStoreId}/manifests/${this.data.workMonth}/publish`, {
        expectedRowVersion: this.data.rowVersion,
        reason: this.data.actionReason || '发布月度施工清单'
      })
      wx.showToast({ title: '清单已发布', icon: 'success' })
      this.setData({ actionReason: '' })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '发布失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  async onClose() {
    if (this.data.submitting) return
    this.setData({ submitting: true })
    try {
      await api.post(`/v1/stores/${this.data.currentStoreId}/manifests/${this.data.workMonth}/close`, {
        expectedRowVersion: this.data.rowVersion,
        reason: this.data.actionReason || '月度清单关账'
      })
      wx.showToast({ title: '已关账锁定', icon: 'success' })
      this.setData({ actionReason: '' })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '关账失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  async onReopen() {
    if (this.data.submitting) return
    const reason = (this.data.actionReason || '').trim()
    if (!reason) {
      wx.showToast({ title: '重开已关账清单必须填写原因', icon: 'none' })
      return
    }
    this.setData({ submitting: true })
    try {
      await api.post(`/v1/stores/${this.data.currentStoreId}/manifests/${this.data.workMonth}/reopen`, {
        expectedRowVersion: this.data.rowVersion,
        reason
      })
      wx.showToast({ title: '已授权重开', icon: 'success' })
      this.setData({ actionReason: '' })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '重开失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  goDetail(e) {
    const id = e.currentTarget.dataset.id
    if (id) wx.navigateTo({ url: `/pages/work-detail/work-detail?id=${id}` })
  }
})
