const api = require('../../utils/request')
const qty = require('../../utils/plate-qty')
const session = require('../../utils/session')
const app = getApp()

const BF_TEXT = { NONE: '', PENDING_APPROVAL: '超期补录·待审批', APPROVED: '超期补录·已通过', REJECTED: '超期补录·已驳回' }
const REV_REASON = {
  INITIAL: '首次登记',
  PENDING_RULE_RECALC: '待定补算',
  BACKFILL_APPROVED: '补录通过',
  BACKFILL_REJECTED: '补录驳回',
  CORRECTION_APPROVED: '更正生效'
}

Page({
  data: {
    id: '',
    isOwner: false,
    canCorrect: false,
    loading: true,
    busy: false,
    error: '',
    rec: null,
    showCorrect: false,
    corrPlate: '',
    corrNote: '',
    corrReason: '',
    showRework: false,
    reworkPartIds: [],
    reworkReason: ''
  },

  onLoad(options) {
    const profile = session.getProfile()
    const roles = (profile && profile.roles) || []
    this.setData({
      id: (options && options.id) || '',
      isOwner: roles.includes('DEALER_OWNER'),
      canCorrect: roles.includes('DEALER_OWNER') || roles.includes('SALESPERSON')
    })
  },

  onShow() {
    if (!session.ensureLogin()) return
    if (this.data.id) this.load()
  },

  async load() {
    this.setData({ loading: true, error: '' })
    try {
      const res = await api.get(`/v1/work-records/${encodeURIComponent(this.data.id)}`)
      const r = res.data || res
      const totalMicros = qty.toMicros(r.panelCount)
      const parts = await Promise.all((r.parts || []).map(async (p) => {
        const m = qty.toMicros(p.panelCount)
        const photos = await Promise.all((p.photos || []).map(async (ph) => ({
          ...ph,
          fullUrl: await api.resolvePhotoDisplayUrl(ph.url, ph.photoId)
        })))
        return {
          ...p,
          panelDisplay: m == null ? '待定' : `${qty.toDisplay2(m)} 板块`,
          photos
        }
      }))
      const identityPhotoFullUrl = (r.vehicle && r.vehicle.identityPhotoUrl)
        ? await api.resolvePhotoDisplayUrl(r.vehicle.identityPhotoUrl, r.vehicle.identityPhotoId)
        : ''
      const revisions = (r.revisions || []).map((rv) => {
        const m = qty.toMicros(rv.panelCount)
        return {
          ...rv,
          reasonText: REV_REASON[rv.revisionReason] || rv.revisionReason,
          panelDisplay: m == null ? '待定' : qty.toDisplay2(m),
          timeText: String(rv.createdAt || '').replace('T', ' ').slice(0, 16)
        }
      })
      const pendingCorrection = (r.corrections || []).find((c) => c.status === 'PENDING') || null
      this.setData({
        loading: false,
        corrPlate: (r.vehicle && r.vehicle.licensePlate) || '',
        corrNote: r.note || '',
        rec: {
          ...r,
          identityPhotoFullUrl,
          panelDisplay: totalMicros == null ? '待定' : qty.toDisplay2(totalMicros),
          backfillText: BF_TEXT[r.backfillStatus] || '',
          pendingCorrection,
          parts,
          revisions
        }
      })
    } catch (e) {
      this.setData({ loading: false, error: e.message || '加载失败' })
    }
  },

  onPreview(e) {
    const { urls, current } = e.currentTarget.dataset
    wx.previewImage({ urls, current })
  },

  onToggleCorrect() { this.setData({ showCorrect: !this.data.showCorrect }) },
  onToggleRework() { this.setData({ showRework: !this.data.showRework }) },
  onInput(e) { this.setData({ [e.currentTarget.dataset.field]: e.detail.value }) },
  onReworkParts(e) { this.setData({ reworkPartIds: e.detail.value }) },

  async onSubmitCorrection() {
    if (this.data.busy || !this.data.rec) return
    if (!this.data.corrReason.trim()) { wx.showToast({ title: '请填写更正原因', icon: 'none' }); return }
    this.setData({ busy: true })
    try {
      await api.post(`/v1/work-records/${encodeURIComponent(this.data.id)}/corrections`, {
        expectedRowVersion: this.data.rec.rowVersion,
        reason: this.data.corrReason.trim(),
        vehicle: { licensePlate: this.data.corrPlate.trim().toUpperCase() || null },
        note: this.data.corrNote.trim() || null
      })
      wx.showToast({ title: '更正申请已提交', icon: 'success' })
      this.setData({ showCorrect: false, corrReason: '' })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '提交失败', icon: 'none', duration: 2600 })
    } finally {
      this.setData({ busy: false })
    }
  },

  async onSubmitRework() {
    if (this.data.busy || !this.data.rec) return
    if (!this.data.reworkPartIds.length) { wx.showToast({ title: '请选择返工部件', icon: 'none' }); return }
    if (!this.data.reworkReason.trim()) { wx.showToast({ title: '请填写返工原因', icon: 'none' }); return }
    this.setData({ busy: true })
    try {
      await api.post(`/v1/work-records/${encodeURIComponent(this.data.id)}/reworks`, {
        originalPartIds: this.data.reworkPartIds,
        reason: this.data.reworkReason.trim()
      })
      wx.showToast({ title: '返工已登记（0板块）', icon: 'success' })
      this.setData({ showRework: false, reworkPartIds: [], reworkReason: '' })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '登记失败', icon: 'none', duration: 2600 })
    } finally {
      this.setData({ busy: false })
    }
  },

  async onRecalculate() {
    if (this.data.busy || !this.data.rec) return
    this.setData({ busy: true })
    try {
      await api.post(`/v1/work-records/${encodeURIComponent(this.data.id)}/recalculate-pending`, {
        expectedRowVersion: this.data.rec.rowVersion,
        reason: '老板端触发待定补算'
      })
      wx.showToast({ title: '补算完成', icon: 'success' })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '补算失败', icon: 'none', duration: 2600 })
    } finally {
      this.setData({ busy: false })
    }
  },

  async onDecide(e) {
    const { decision, approvalId } = e.currentTarget.dataset
    const targetApprovalId = approvalId || (this.data.rec && this.data.rec.approvalId)
    if (this.data.busy || !targetApprovalId) return
    this.setData({ busy: true })
    try {
      await api.post(`/v1/approvals/${encodeURIComponent(targetApprovalId)}/decide`, { decision })
      wx.showToast({ title: decision === 'APPROVED' ? '已审批通过' : '已驳回', icon: 'success' })
      await this.load()
    } catch (err) {
      if (err.code === 'SELF_APPROVAL_REASON_REQUIRED') {
        const { confirm } = await wx.showModal({
          title: '老板例外确认',
          content: '该申请由您本人发起，按 PRD 不可无理由自审。是否以“老板例外（OWNER_EXCEPTION）”留痕确认？'
        })
        if (confirm) {
          await api.post(`/v1/approvals/${encodeURIComponent(targetApprovalId)}/decide`, {
            decision, selfApprovalReasonCode: 'OWNER_EXCEPTION'
          })
          wx.showToast({ title: '已留痕审批', icon: 'success' })
          await this.load()
        }
      } else {
        wx.showToast({ title: err.message || '审批失败', icon: 'none', duration: 2600 })
      }
    } finally {
      this.setData({ busy: false })
    }
  }
})
