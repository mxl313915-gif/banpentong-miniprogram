const api = require('../../utils/request')
const qty = require('../../utils/plate-qty')
const session = require('../../utils/session')

const RELATION_OPTIONS = [
  { value: 'INITIAL', label: '首次录入（INITIAL）' },
  { value: 'INCREMENT', label: '增量补充（INCREMENT）' },
  { value: 'REFINEMENT', label: '明细细化（REFINEMENT）' },
  { value: 'CORRECTION', label: '指定数据更正（CORRECTION）' },
  { value: 'REPLACE', label: '全量替换（REPLACE）' }
]
const RELATION_LABELS = {
  INITIAL: '首次录入',
  INCREMENT: '增量补充',
  REFINEMENT: '明细细化',
  CORRECTION: '指定更正',
  REPLACE: '全量替换'
}

function currentMonth() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

Page({
  data: {
    stores: [],
    storeIdx: 0,
    currentStoreId: '',
    currentStoreName: '',
    period: currentMonth(),
    effectiveTotalText: '0.00',
    unrefinedPoolText: '0.00',
    effectiveVersionCount: 0,
    versions: [],
    effectiveTargets: [],
    targetIdx: 0,
    relationOptions: RELATION_OPTIONS,
    relationIdx: 0,
    relationType: 'INITIAL',
    needTarget: false,
    needReason: false,
    totalQty: '',
    workMonth: '',
    sourceKey: '',
    reason: '',
    submitting: false
  },

  onShow() {
    if (!session.ensureLogin()) return
    const profile = session.getProfile() || {}
    const roles = profile.roles || []
    if (!roles.includes('DEALER_OWNER') && !roles.includes('SALESPERSON')) {
      wx.showToast({ title: '漆工不可访问内部结算数据', icon: 'none' })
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
      currentStoreName: chosen.storeName || ''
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

  onPeriodChange(e) {
    this.setData({ period: e.detail.value })
    this.load()
  },

  onRelationChange(e) {
    const relationIdx = Number(e.detail.value)
    const relationType = RELATION_OPTIONS[relationIdx].value
    this.setData({
      relationIdx,
      relationType,
      needTarget: relationType === 'CORRECTION' || relationType === 'REFINEMENT',
      needReason: relationType === 'CORRECTION' || relationType === 'REPLACE'
    })
  },

  onTargetChange(e) {
    this.setData({ targetIdx: Number(e.detail.value) })
  },

  onQtyInput(e) { this.setData({ totalQty: e.detail.value }) },
  onWorkMonthChange(e) { this.setData({ workMonth: e.detail.value }) },
  onClearWorkMonth() { this.setData({ workMonth: '' }) },
  onSourceKeyInput(e) { this.setData({ sourceKey: e.detail.value }) },
  onReasonInput(e) { this.setData({ reason: e.detail.value }) },

  async load() {
    if (!this.data.currentStoreId) return
    try {
      const res = await api.get(`/v1/stores/${this.data.currentStoreId}/settlements`, { period: this.data.period })
      const d = res.data || res
      const versions = (d.versions || []).map((v) => ({
        ...v,
        relationLabel: RELATION_LABELS[v.relationType] || v.relationType,
        totalQtyText: qty.formatSignedDisplay2(v.totalQty),
        effectiveContributionText: qty.formatSignedDisplay2(v.effectiveContribution),
        remainingPoolText: qty.formatSignedDisplay2(v.remainingPoolQty),
        showPool: Boolean(v.isEffective && v.remainingPoolQty !== v.totalQty && v.remainingPoolQty !== '0.000000')
      }))
      const effectiveTargets = versions
        .filter((v) => v.isEffective)
        .map((v) => ({
          id: v.settlementVersionId,
          label: `V${v.versionNo} ${v.relationLabel}（余 ${v.remainingPoolText} / 总 ${v.totalQtyText}）`
        }))
      this.setData({
        effectiveTotalText: qty.formatSignedDisplay2(d.effectiveTotalS),
        unrefinedPoolText: qty.formatSignedDisplay2(d.unrefinedPoolTotal),
        effectiveVersionCount: d.effectiveVersionCount || 0,
        versions,
        effectiveTargets,
        targetIdx: 0
      })
    } catch (e) {
      wx.showToast({ title: e.message || '加载失败', icon: 'none' })
    }
  },

  async onSubmit() {
    if (this.data.submitting) return
    const { relationType, totalQty, workMonth, sourceKey, reason, needTarget, needReason, effectiveTargets, targetIdx } = this.data
    if (!String(totalQty).trim()) {
      wx.showToast({ title: '请输入结算板块数', icon: 'none' })
      return
    }
    if (relationType === 'INCREMENT' && !sourceKey.trim()) {
      wx.showToast({ title: '增量补充必须填写防重来源标识', icon: 'none' })
      return
    }
    if (needReason && !reason.trim()) {
      wx.showToast({ title: '全量替换与指定更正必须填写原因', icon: 'none' })
      return
    }
    let replacesVersionId
    if (needTarget) {
      const tgt = effectiveTargets[targetIdx]
      if (!tgt) {
        wx.showToast({ title: '请先选择有效的目标版本', icon: 'none' })
        return
      }
      replacesVersionId = tgt.id
    }
    this.setData({ submitting: true })
    try {
      await api.post(`/v1/stores/${this.data.currentStoreId}/settlements`, {
        period: this.data.period,
        workMonth: workMonth || undefined,
        relationType,
        replacesVersionId,
        totalQty: String(totalQty).trim(),
        sourceKey: sourceKey.trim() || undefined,
        reason: reason.trim() || undefined
      })
      wx.showToast({ title: '结算版本已保存', icon: 'success' })
      this.setData({ totalQty: '', sourceKey: '', reason: '' })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '保存失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  }
})
