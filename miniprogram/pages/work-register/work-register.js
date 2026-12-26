const api = require('../../utils/request')
const qty = require('../../utils/plate-qty')
const session = require('../../utils/session')
const app = getApp()

const MAX_PHOTOS_PER_PART = 2 // PRD 7.9：身份照 + 部件细节照，最多两张
const DRAFT_KEY = 'bpt_work_register_draft'

function pad2(value) {
  return String(value).padStart(2, '0')
}

function formatLocalDate(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function diffDays(today, ymd) {
  if (!today || !ymd) return 0
  return Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${ymd}T00:00:00Z`)) / 86400000)
}

function groupParts(parts) {
  const groups = new Map()
  parts.forEach((part) => {
    const name = part.categoryName || '其他部件'
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push(part)
  })
  return Array.from(groups, ([name, groupedParts]) => {
    const checkedCount = groupedParts.filter((p) => p.checked).length
    return {
      name,
      parts: groupedParts,
      checkedCount,
      allChecked: checkedCount === groupedParts.length
    }
  })
}

function createIdempotencyKey() {
  return `wr-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

Page({
  data: {
    today: '',
    storeId: '',
    form: {
      licensePlate: '',
      vin: '',
      brand: '',
      model: '',
      workOrderNo: '',
      completedDate: '',
      backfillReason: '',
      note: ''
    },
    isBackfill: false, // 完工日期超过 3 自然日 → 超期补录（PRD §8.1/§8.2）
    parts: [],
    partGroups: [],
    selectedPartIds: [],
    specialItems: [], // [{ id, name, photos: [{ localPath, photoId, uploading }] }]
    identityPhoto: null, // PRD §7.2：无车牌无 VIN 时的车辆身份照片 { localPath, photoId, uploading }
    previewPanelCount: '0.00',
    pendingCount: 0, // 已选但无有效合同规则的部件数（板块数待定）
    loadingParts: false,
    partsError: '',
    noRuleHint: false,
    submitting: false,
    maxPhotos: MAX_PHOTOS_PER_PART
  },

  // 同一份未变化的表单重试时复用幂等键；任何编辑后重新生成
  _idemKey: '',
  // partId -> photos；部件被取消勾选后仍保留，避免误操作丢图
  _photoStore: {},
  _draftPartIds: null,

  onLoad(options) {
    const today = formatLocalDate()
    const storeId = options.storeId || app.globalData.currentStoreId || session.getCurrentStore()
    this._photoStore = {}
    this.setData({ today, storeId, 'form.completedDate': today })
    this.restoreDraft()
    if (storeId) this.loadParts()
    else this.setData({ partsError: '未找到当前门店，请先在“我的”中选择门店。' })
  },

  onShow() {
    if (!session.ensureLogin()) return
    // 在“我的”里切换门店后回到本页：重新加载该门店的部件
    const current = session.getCurrentStore()
    if (this._loadedOnce && current && current !== this.data.storeId) {
      this._photoStore = {}
      this._draftPartIds = null
      this.setData({ storeId: current, partsError: '' })
      this.loadParts({ keepSelection: false })
    }
    this._loadedOnce = true
  },

  onHide() {
    this.saveDraft()
  },

  onUnload() {
    this.saveDraft()
  },

  // ---------- 草稿 ----------
  saveDraft() {
    const { form, selectedPartIds, storeId } = this.data
    if (!form.licensePlate && !form.vin && !selectedPartIds.length) return
    wx.setStorageSync(DRAFT_KEY, { storeId, form, selectedPartIds, savedAt: Date.now() })
  },

  restoreDraft() {
    const draft = wx.getStorageSync(DRAFT_KEY)
    if (!draft || draft.storeId !== this.data.storeId) return
    if (Date.now() - (draft.savedAt || 0) > 24 * 3600 * 1000) return // 草稿有效期 24 小时
    this._draftPartIds = draft.selectedPartIds || []
    const completedDate = draft.form.completedDate || this.data.today
    this.setData({
      isBackfill: diffDays(this.data.today, completedDate) >= 3,
      form: { ...this.data.form, ...draft.form, completedDate }
    })
  },

  clearDraft() {
    wx.removeStorageSync(DRAFT_KEY)
    this._draftPartIds = null
  },

  // ---------- 表单 ----------
  onFieldInput(event) {
    const field = event.currentTarget.dataset.field
    let value = event.detail.value
    if (field === 'licensePlate' || field === 'vin') value = value.toUpperCase().replace(/\s/g, '')
    this._idemKey = ''
    this.setData({ [`form.${field}`]: value })
  },

  onDateChange(event) {
    this._idemKey = ''
    const completedDate = event.detail.value
    const isBackfill = diffDays(this.data.today, completedDate) >= 3
    this.setData({ 'form.completedDate': completedDate, isBackfill })
    // 合同规则按日期生效：日期变化后重新拉取部件，并清空已选
    this.loadParts({ keepSelection: false })
  },

  // ---------- 部件加载 ----------
  async loadParts(opts = {}) {
    const { storeId } = this.data
    if (!storeId) return
    const reqSeq = (this._partsReqSeq = (this._partsReqSeq || 0) + 1)
    this.setData({ loadingParts: true, partsError: '', noRuleHint: false })
    try {
      // TODO(G7-API-001): 以 docs/api/openapi.yaml 为准
      const response = await api.get(`/v1/stores/${encodeURIComponent(storeId)}/work-record/parts`, {
        effectiveDate: this.data.form.completedDate
      })
      if (reqSeq !== this._partsReqSeq) return // 丢弃连续切换日期产生的过期响应
      const payload = (response && response.data) ? response.data : response
      const rows = Array.isArray(payload) ? payload : ((payload && Array.isArray(payload.items)) ? payload.items : [])
      const keep = opts.keepSelection === false ? [] : (this._draftPartIds || this.data.selectedPartIds)
      const keepSet = new Set(keep.map(String))
      const parts = rows.map((row) => {
        // 无有效合同规则：hasRule=false、panelCount=null（待定），仍可登记施工事实
        const hasRule = row.hasRule !== false && row.panelCount != null
        const micros = hasRule ? (qty.toMicros(row.panelCount) || 0) : 0
        return {
          id: String(row.id),
          name: row.name,
          categoryName: row.categoryName || row.category || '其他部件',
          hasRule,
          panelMicros: micros,
          panelCount: hasRule ? qty.toDisplay2(micros) : '待定',
          isSpecial: hasRule && Boolean(row.isSpecial),
          checked: keepSet.has(String(row.id))
        }
      })
      this._draftPartIds = null
      this.setData({ loadingParts: false, noRuleHint: parts.length > 0 && parts.every((p) => !p.hasRule) })
      if (!parts.length) this.setData({ partsError: '暂无可选部件，请联系经销商。' })
      this.applyParts(parts)
    } catch (error) {
      if (reqSeq !== this._partsReqSeq) return
      this.setData({
        loadingParts: false,
        partsError: error.message || '部件加载失败，请稍后重试。'
      })
    }
  },

  // ---------- 多选 / 自动计算 ----------
  onPartsChange(event) {
    const selected = new Set(event.detail.value.map(String))
    this.applyParts(this.data.parts.map((p) => ({ ...p, checked: selected.has(p.id) })))
  },

  // 按分类全选 / 取消全选
  onToggleGroup(event) {
    const name = event.currentTarget.dataset.name
    const group = this.data.partGroups.find((g) => g.name === name)
    if (!group) return
    const target = !group.allChecked
    this.applyParts(this.data.parts.map((p) => (
      (p.categoryName || '其他部件') === name ? { ...p, checked: target } : p
    )))
  },

  onClearParts() {
    this.applyParts(this.data.parts.map((p) => ({ ...p, checked: false })))
  },

  // 统一入口：根据 checked 重算分组、已选、板块数预览、特殊小件区
  applyParts(parts) {
    const checked = parts.filter((p) => p.checked)
    const total = qty.sumMicros(checked.filter((p) => p.hasRule).map((p) => p.panelMicros))
    const specialItems = checked.filter((p) => p.isSpecial).map((p) => ({
      id: p.id,
      name: p.name,
      photos: (this._photoStore[p.id] || []).slice()
    }))
    this._idemKey = ''
    this.setData({
      parts,
      partGroups: groupParts(parts),
      selectedPartIds: checked.map((p) => p.id),
      specialItems,
      previewPanelCount: qty.toDisplay2(total),
      pendingCount: checked.filter((p) => !p.hasRule).length
    })
  },

  // ---------- 特殊小件照片 ----------
  refreshSpecialItems() {
    const specialItems = this.data.parts.filter((p) => p.checked && p.isSpecial).map((p) => ({
      id: p.id,
      name: p.name,
      photos: (this._photoStore[p.id] || []).slice()
    }))
    this._idemKey = ''
    this.setData({ specialItems })
  },

  async onChoosePhoto(event) {
    const partId = event.currentTarget.dataset.partId
    const existing = this._photoStore[partId] || []
    const remain = MAX_PHOTOS_PER_PART - existing.length
    if (remain <= 0) {
      wx.showToast({ title: `每个小件最多 ${MAX_PHOTOS_PER_PART} 张照片`, icon: 'none' })
      return
    }
    let chosen
    try {
      chosen = await wx.chooseMedia({ count: remain, mediaType: ['image'], sizeType: ['compressed'] })
    } catch (e) {
      return // 用户取消
    }
    const added = chosen.tempFiles.map((file) => ({ localPath: file.tempFilePath, photoId: '', uploading: true }))
    this._photoStore[partId] = existing.concat(added)
    this.refreshSpecialItems()

    for (const photo of added) {
      try {
        // TODO(G7-API-002): 上传契约为提案，见 docs/api/openapi.yaml
        const res = await api.upload({
          url: `/v1/stores/${encodeURIComponent(this.data.storeId)}/evidence-photos`,
          filePath: photo.localPath,
          name: 'file'
        })
        const body = (res && res.data) || res || {}
        photo.photoId = String(body.photoId || '')
        if (!photo.photoId) throw new Error('上传未返回照片编号')
      } catch (error) {
        this._photoStore[partId] = (this._photoStore[partId] || []).filter((p) => p !== photo)
        wx.showToast({ title: error.message || '照片上传失败', icon: 'none', duration: 2400 })
      } finally {
        photo.uploading = false
      }
      this.refreshSpecialItems()
    }
  },

  onRemovePhoto(event) {
    const { partId, index } = event.currentTarget.dataset
    const list = (this._photoStore[partId] || []).slice()
    list.splice(index, 1)
    this._photoStore[partId] = list
    this.refreshSpecialItems()
  },

  onPreviewPhoto(event) {
    const { partId, index } = event.currentTarget.dataset
    const urls = (this._photoStore[partId] || []).map((p) => p.localPath)
    wx.previewImage({ urls, current: urls[index] })
  },

  // ---------- 车辆身份照片兜底（PRD §7.2） ----------
  async onChooseIdentityPhoto() {
    let chosen
    try { chosen = await wx.chooseMedia({ count: 1, mediaType: ['image'], sizeType: ['compressed'] }) } catch (e) { return }
    const file = chosen.tempFiles[0]
    this.setData({ identityPhoto: { localPath: file.tempFilePath, photoId: '', uploading: true } })
    this._idemKey = ''
    try {
      const res = await api.upload({
        url: `/v1/stores/${encodeURIComponent(this.data.storeId)}/evidence-photos`,
        filePath: file.tempFilePath, name: 'file'
      })
      const body = (res && res.data) || res || {}
      if (!body.photoId) throw new Error('上传未返回照片编号')
      this.setData({ identityPhoto: { localPath: file.tempFilePath, photoId: String(body.photoId), uploading: false } })
    } catch (e) {
      this.setData({ identityPhoto: null })
      wx.showToast({ title: e.message || '车辆身份照上传失败', icon: 'none' })
    }
  },

  onRemoveIdentityPhoto() {
    this._idemKey = ''
    this.setData({ identityPhoto: null })
  },

  // ---------- 校验 / 提交 ----------
  validate() {
    const { storeId, form, selectedPartIds, specialItems, identityPhoto } = this.data
    if (!storeId) return '请先选择门店'
    if (identityPhoto && identityPhoto.uploading) return '车辆身份照片正在上传，请稍候'
    const hasIdPhoto = Boolean(identityPhoto && identityPhoto.photoId)
    if (!form.licensePlate && !form.vin && !form.workOrderNo && !hasIdPhoto) {
      return '请填写车牌号或 VIN；若均缺失请上传车辆身份照或填写工单号'
    }
    if (form.vin && !/^[A-HJ-NPR-Z0-9]{17}$/.test(form.vin)) return 'VIN 应为 17 位，且不包含 I、O、Q'
    if (!form.completedDate) return '请选择施工完成日期'
    if (form.completedDate > this.data.today) return '施工完成日期不能晚于今天'
    if (this.data.isBackfill && !(form.backfillReason || '').trim()) {
      return '超过 3 天属于超期补录，必须填写补录原因'
    }
    if (!selectedPartIds.length) return '请至少选择一个施工部件'

    for (const item of specialItems) {
      const photos = this._photoStore[item.id] || []
      if (photos.some((p) => p.uploading)) return `“${item.name}”照片仍在上传，请稍候`
      if (!photos.some((p) => p.photoId)) return `特殊小件“${item.name}”必须上传至少一张照片`
    }
    return ''
  },

  async submit() {
    if (this.data.submitting) return
    const validationMessage = this.validate()
    if (validationMessage) {
      wx.showToast({ title: validationMessage, icon: 'none', duration: 2600 })
      return
    }

    const { storeId, form, selectedPartIds, specialItems, previewPanelCount } = this.data
    if (!this._idemKey) this._idemKey = createIdempotencyKey()
    this.setData({ submitting: true })
    try {
      // TODO(G7-API-001): 以 docs/api/openapi.yaml 为准
      const response = await api.post('/v1/work-records', {
        idempotencyKey: this._idemKey,
        storeId,
        vehicle: {
          licensePlate: form.licensePlate || null,
          vin: form.vin || null,
          brand: form.brand || null,
          model: form.model || null,
          workOrderNo: form.workOrderNo || null,
          identityPhotoId: (this.data.identityPhoto && this.data.identityPhoto.photoId) || null
        },
        completedDate: form.completedDate,
        partIds: selectedPartIds,
        specialPartPhotos: specialItems.map((item) => ({
          partId: item.id,
          photoIds: (this._photoStore[item.id] || []).map((p) => p.photoId).filter(Boolean)
        })),
        note: form.note || null,
        backfillReason: this.data.isBackfill ? (form.backfillReason || '').trim() : null,
        clientPreviewPanelCount: previewPanelCount // 仅预览，服务端不信任
      })

      const result = response.data || response
      const serverCount = result.panelCount != null ? result.panelCount : result.totalPanelCount
      const parsed = qty.toMicros(serverCount)
      const pending = result.status === 'PENDING_RULE' || parsed == null
      this._idemKey = ''
      this._photoStore = {}
      this.clearDraft()
      this.resetForm()
      const msg = result.isBackfill
        ? '超期补录已提交，需等待老板审批确认。'
        : (pending
          ? '记录已提交：部分/全部部件暂无有效合同规则，板块数标记为“待定”，由店端确认时核对。'
          : `服务器确认板块数：${qty.toDisplay2(parsed)}`)
      wx.showModal({
        title: '提交成功',
        content: msg,
        showCancel: false,
        success: () => {
          if (result.id) wx.redirectTo({ url: `/pages/work-detail/work-detail?id=${result.id}` })
          else wx.switchTab({ url: '/pages/home/home' })
        }
      })
    } catch (error) {
      wx.showToast({ title: error.message || '提交失败，请稍后重试', icon: 'none', duration: 2600 })
    } finally {
      this.setData({ submitting: false })
    }
  },

  resetForm() {
    this.setData({
      isBackfill: false,
      identityPhoto: null,
      form: {
        licensePlate: '', vin: '', brand: '', model: '', workOrderNo: '',
        completedDate: this.data.today, backfillReason: '', note: ''
      }
    })
    this.applyParts(this.data.parts.map((p) => ({ ...p, checked: false })))
  }
})
