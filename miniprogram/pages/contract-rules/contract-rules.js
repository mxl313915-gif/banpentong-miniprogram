const api = require('../../utils/request')
const session = require('../../utils/session')
const plateQty = require('../../utils/plate-qty')

const PART_CATEGORIES = ['前部', '侧面', '后部', '顶部', '特殊小件', '其他部件']

function todayStr() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// 将 6 位定点线格式转为易编辑且不丢精度的文本（如 1.000000 -> 1.00，0.333333 -> 0.333333）
function formatEditableQty(wireStr) {
  const s = String(wireStr == null ? '' : wireStr).trim()
  if (!s) return '1.00'
  if (!s.includes('.')) return `${s}.00`
  const [w, f] = s.split('.')
  const trimmed = f.replace(/0+$/, '')
  const frac = trimmed.length <= 2 ? trimmed.padEnd(2, '0') : trimmed
  return `${w}.${frac}`
}

function versionPhaseOf(v, refDate) {
  if (!v || !v.validFrom) return '历史版本'
  if (v.validFrom > refDate) return '待生效'
  if (v.validTo && v.validTo <= refDate) return '历史版本'
  return '当前生效'
}

// 优先选取 refDate 当日生效的规则版本（防多项目/未来版本误继承），无生效版则回退最新版本
function pickDefaultBaseVersion(versions, refDate) {
  if (!Array.isArray(versions) || !versions.length) return null
  const active = versions.filter((v) => v.validFrom <= refDate && (!v.validTo || v.validTo > refDate))
  if (active.length) {
    return active.slice().sort((a, b) => (b.versionNo - a.versionNo))[0]
  }
  return versions[0]
}

function enrichVersion(v, expanded, refDate) {
  const mappings = (v.mappings || []).map((m) => {
    const micros = plateQty.toMicros(m.panelCount)
    const display2 = micros != null ? plateQty.toDisplay2(micros) : '--'
    const editable = formatEditableQty(m.panelCount)
    const hasHighPrecision = editable.includes('.') && editable.split('.')[1].length > 2
    return {
      ...m,
      display2,
      exactQty: hasHighPrecision ? m.panelCount : ''
    }
  })
  return {
    ...v,
    phaseLabel: versionPhaseOf(v, refDate || todayStr()),
    expanded: Boolean(expanded),
    mappings
  }
}

function buildDraftFromBase(activeCatalog, baseVersion) {
  const mapByPart = {}
  if (baseVersion && Array.isArray(baseVersion.mappings)) {
    baseVersion.mappings.forEach((m) => { mapByPart[m.partId] = m })
  }
  const hasBase = Boolean(baseVersion)
  const draftRows = activeCatalog.map((p) => {
    const existing = mapByPart[p.id]
    if (hasBase) {
      if (existing) {
        return {
          partId: p.id,
          name: p.name,
          categoryName: p.categoryName,
          isCustom: Boolean(p.isCustom),
          enabled: true,
          panelCount: formatEditableQty(existing.panelCount),
          isSpecial: Boolean(existing.isSpecial)
        }
      }
      return {
        partId: p.id,
        name: p.name,
        categoryName: p.categoryName,
        isCustom: Boolean(p.isCustom),
        enabled: false,
        panelCount: p.categoryName === '特殊小件' ? '0.50' : '1.00',
        isSpecial: p.categoryName === '特殊小件'
      }
    }
    return {
      partId: p.id,
      name: p.name,
      categoryName: p.categoryName,
      isCustom: Boolean(p.isCustom),
      enabled: true,
      panelCount: p.categoryName === '特殊小件' ? '0.50' : '1.00',
      isSpecial: p.categoryName === '特殊小件'
    }
  })

  return {
    projectCode: baseVersion ? baseVersion.projectCode : 'PAINT',
    projectName: baseVersion ? baseVersion.projectName : '喷漆',
    clauseNo: baseVersion && baseVersion.clauseNo ? baseVersion.clauseNo : '',
    unitPrice: baseVersion && baseVersion.unitPrice ? formatEditableQty(baseVersion.unitPrice) : '',
    inheritedTip: baseVersion
      ? `已自动继承「${baseVersion.projectName} · V${baseVersion.versionNo}」（已启用 ${baseVersion.mappings.length} 项部件），未在旧版本中的部件默认关闭，防止误覆盖`
      : '该门店暂无历史合同规则，已加载当前部件库默认模板',
    draftRows
  }
}

Page({
  data: {
    isOwner: false,
    stores: [],
    storeIndex: 0,
    versions: [],
    allParts: [],       // 含已停用（仅老板可见），用于部件库管理
    activeCatalog: [],  // 仅启用部件，用于新规则配置
    customParts: [],
    builtinCount: 0,
    showPartsManager: false,
    categories: PART_CATEGORIES,
    newPartName: '',
    newPartCategoryIndex: 5,
    partSubmitting: false,

    showCreate: false,
    submitting: false,
    projectCode: 'PAINT',
    projectName: '喷漆',
    clauseNo: '',
    unitPrice: '',
    validFrom: todayStr(),
    changeReason: '',
    allowTruncate: true,
    inheritedTip: '',
    draftRows: []
  },

  async onShow() {
    if (!session.ensureLogin()) return
    await this.init()
  },

  async init() {
    try {
      let profile = session.getProfile()
      if (!profile) {
        const meRes = await api.get('/v1/me')
        profile = meRes.data || meRes
        session.saveProfile(profile)
      }
      const isOwner = Boolean(profile && Array.isArray(profile.roles) && profile.roles.includes('DEALER_OWNER'))
      const [sRes, pRes] = await Promise.all([
        api.get('/v1/stores'),
        api.get('/v1/parts', isOwner ? { includeInactive: 'true' } : undefined)
      ])
      const stores = (sRes.data || sRes).items || []
      const allParts = (pRes.data || pRes).items || []
      const activeCatalog = allParts.filter((p) => p.status !== 'INACTIVE')
      const customParts = allParts.filter((p) => p.isCustom)
      const builtinCount = allParts.filter((p) => !p.isCustom).length

      const curId = session.getCurrentStore()
      const idx = Math.max(0, stores.findIndex((s) => s.storeId === curId))

      this.setData({ isOwner, stores, storeIndex: idx, allParts, activeCatalog, customParts, builtinCount })
      if (stores.length) await this.loadRules(stores[idx].storeId)
    } catch (e) {
      wx.showToast({ title: e.message || '加载失败', icon: 'none' })
    }
  },

  async refreshPartsCatalog({ autoEnablePartId = '' } = {}) {
    const pRes = await api.get('/v1/parts', this.data.isOwner ? { includeInactive: 'true' } : undefined)
    const allParts = (pRes.data || pRes).items || []
    const activeCatalog = allParts.filter((p) => p.status !== 'INACTIVE')
    const customParts = allParts.filter((p) => p.isCustom)
    const builtinCount = allParts.filter((p) => !p.isCustom).length

    // 若新建规则面板正打开，保留老板当前编辑中的草稿，同时合并新增/移除已停用的部件
    let nextDraftRows = this.data.draftRows
    if (this.data.showCreate) {
      const prevMap = {}
      this.data.draftRows.forEach((r) => { prevMap[r.partId] = r })
      nextDraftRows = activeCatalog.map((p) => {
        if (prevMap[p.id]) {
          return { ...prevMap[p.id], name: p.name, categoryName: p.categoryName, isCustom: Boolean(p.isCustom) }
        }
        const isJustAdded = p.id === autoEnablePartId
        return {
          partId: p.id,
          name: p.name,
          categoryName: p.categoryName,
          isCustom: Boolean(p.isCustom),
          enabled: isJustAdded,
          panelCount: p.categoryName === '特殊小件' ? '0.50' : '1.00',
          isSpecial: p.categoryName === '特殊小件'
        }
      })
    }

    this.setData({ allParts, activeCatalog, customParts, builtinCount, draftRows: nextDraftRows })
  },

  async loadRules(storeId) {
    const res = await api.get(`/v1/stores/${encodeURIComponent(storeId)}/contract-rules`)
    const rawVersions = (res.data || res).versions || []
    const today = todayStr()
    const baseVersion = pickDefaultBaseVersion(rawVersions, today)
    // 默认展开当前生效版本（无生效版则展开第一条），方便老板直接核对当前板块数
    const versions = rawVersions.map((v, idx) => enrichVersion(v, baseVersion ? v.ruleVersionId === baseVersion.ruleVersionId : idx === 0, today))
    const draft = buildDraftFromBase(this.data.activeCatalog, baseVersion)
    this.setData({
      versions,
      projectCode: draft.projectCode,
      projectName: draft.projectName,
      clauseNo: draft.clauseNo,
      unitPrice: draft.unitPrice,
      inheritedTip: draft.inheritedTip,
      draftRows: draft.draftRows
    })
  },

  onStoreChange(e) {
    const idx = Number(e.detail.value)
    this.setData({ storeIndex: idx, showCreate: false })
    this.loadRules(this.data.stores[idx].storeId)
  },

  // ---- 版本明细展开 / 以某版本为模板新建 ----
  onToggleVersionExpand(e) {
    const idx = Number(e.currentTarget.dataset.index)
    const cur = this.data.versions[idx]
    if (!cur) return
    this.setData({ [`versions[${idx}].expanded`]: !cur.expanded })
  },

  onUseVersionAsTemplate(e) {
    if (!this.data.isOwner) return
    const idx = Number(e.currentTarget.dataset.index)
    const base = this.data.versions[idx]
    if (!base) return
    const draft = buildDraftFromBase(this.data.activeCatalog, base)
    this.setData({
      showCreate: true,
      projectCode: draft.projectCode,
      projectName: draft.projectName,
      clauseNo: draft.clauseNo,
      unitPrice: draft.unitPrice,
      inheritedTip: draft.inheritedTip,
      draftRows: draft.draftRows
    })
    wx.pageScrollTo({ scrollTop: 0, duration: 200 })
  },

  // ---- 新建规则版本表单 ----
  onToggleCreate() {
    if (!this.data.isOwner) return
    if (!this.data.showCreate) {
      const base = pickDefaultBaseVersion(this.data.versions, this.data.validFrom || todayStr())
      const draft = buildDraftFromBase(this.data.activeCatalog, base)
      this.setData({
        showCreate: true,
        projectCode: draft.projectCode,
        projectName: draft.projectName,
        clauseNo: draft.clauseNo,
        unitPrice: draft.unitPrice,
        inheritedTip: draft.inheritedTip,
        draftRows: draft.draftRows
      })
    } else {
      this.setData({ showCreate: false })
    }
  },

  onProjectNameInput(e) { this.setData({ projectName: e.detail.value }) },
  onProjectCodeInput(e) { this.setData({ projectCode: e.detail.value }) },
  onClauseNoInput(e) { this.setData({ clauseNo: e.detail.value }) },
  onUnitPriceInput(e) { this.setData({ unitPrice: e.detail.value }) },
  onDateChange(e) { this.setData({ validFrom: e.detail.value }) },
  onReasonInput(e) { this.setData({ changeReason: e.detail.value }) },
  onTruncateChange(e) { this.setData({ allowTruncate: e.detail.value }) },

  onQtyInput(e) {
    const i = Number(e.currentTarget.dataset.index)
    this.setData({ [`draftRows[${i}].panelCount`]: e.detail.value })
  },

  onToggleEnabled(e) {
    const i = Number(e.currentTarget.dataset.index)
    this.setData({ [`draftRows[${i}].enabled`]: e.detail.value })
  },

  onToggleSpecial(e) {
    const i = Number(e.currentTarget.dataset.index)
    const cur = this.data.draftRows[i]
    if (!cur) return
    this.setData({ [`draftRows[${i}].isSpecial`]: !cur.isSpecial })
  },

  async onPublish() {
    if (!this.data.isOwner || this.data.submitting || !this.data.stores.length) return
    const store = this.data.stores[this.data.storeIndex]
    const projectName = String(this.data.projectName || '').trim()
    const projectCode = String(this.data.projectCode || 'PAINT').trim().toUpperCase()
    if (!projectName) { wx.showToast({ title: '请填写合同项目名称', icon: 'none' }); return }
    if (!projectCode) { wx.showToast({ title: '请填写项目编码', icon: 'none' }); return }
    if (!this.data.changeReason.trim()) { wx.showToast({ title: '请填写发布/修改原因', icon: 'none' }); return }

    const enabledRows = this.data.draftRows.filter((r) => r.enabled)
    if (!enabledRows.length) { wx.showToast({ title: '至少启用一个部件', icon: 'none' }); return }

    for (let i = 0; i < enabledRows.length; i += 1) {
      const r = enabledRows[i]
      if (plateQty.toMicros(r.panelCount) === null) {
        wx.showToast({ title: `「${r.name}」的板块数格式无效`, icon: 'none' })
        return
      }
    }

    const mappings = enabledRows.map((r) => ({
      partId: r.partId,
      panelCount: String(r.panelCount).trim(),
      isSpecial: Boolean(r.isSpecial)
    }))

    const payload = {
      projectCode,
      projectName,
      clauseNo: String(this.data.clauseNo || '').trim() || undefined,
      validFrom: this.data.validFrom,
      changeReason: this.data.changeReason.trim(),
      allowRetroactiveTruncate: this.data.allowTruncate,
      mappings
    }
    const unitPriceStr = String(this.data.unitPrice || '').trim()
    if (unitPriceStr !== '') payload.unitPrice = unitPriceStr

    this.setData({ submitting: true })
    try {
      const res = await api.post(`/v1/stores/${encodeURIComponent(store.storeId)}/contract-rules`, payload)
      const d = res.data || res
      wx.showModal({
        title: `${d.projectName} · V${d.versionNo} 已发布`,
        content: `生效日期 ${d.validFrom}，已配置 ${d.mappingCount} 项部件。该区间内有 ${d.pendingRecordCount} 条待定记录可前往详情页补算；历史已计算记录不会被自动改写。`,
        showCancel: false
      })
      this.setData({ showCreate: false, changeReason: '' })
      await this.loadRules(store.storeId)
    } catch (e) {
      wx.showToast({ title: e.message || '发布失败', icon: 'none', duration: 2600 })
    } finally {
      this.setData({ submitting: false })
    }
  },

  // ---- 自定义部件库管理（仅老板）----
  onTogglePartsManager() {
    if (!this.data.isOwner) return
    this.setData({ showPartsManager: !this.data.showPartsManager })
  },

  onNewPartNameInput(e) { this.setData({ newPartName: e.detail.value }) },
  onNewPartCategoryChange(e) { this.setData({ newPartCategoryIndex: Number(e.detail.value) }) },

  async onAddCustomPart() {
    if (!this.data.isOwner || this.data.partSubmitting) return
    const name = String(this.data.newPartName || '').trim()
    if (!name) { wx.showToast({ title: '请输入部件名称', icon: 'none' }); return }
    const categoryName = this.data.categories[this.data.newPartCategoryIndex] || '其他部件'
    this.setData({ partSubmitting: true })
    try {
      const res = await api.post('/v1/parts', { name, categoryName })
      const created = res.data || res
      this.setData({ newPartName: '' })
      await this.refreshPartsCatalog({ autoEnablePartId: created.id })
      wx.showToast({ title: `已添加「${created.name}」`, icon: 'success' })
    } catch (e) {
      wx.showToast({ title: e.message || '添加失败', icon: 'none', duration: 2500 })
    } finally {
      this.setData({ partSubmitting: false })
    }
  },

  onToggleCustomPartStatus(e) {
    if (!this.data.isOwner) return
    const id = e.currentTarget.dataset.id
    const name = e.currentTarget.dataset.name
    const status = e.currentTarget.dataset.status
    const nextStatus = status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE'
    const actionLabel = nextStatus === 'INACTIVE' ? '停用' : '重新启用'
    wx.showModal({
      title: `确认${actionLabel}「${name}」？`,
      content: nextStatus === 'INACTIVE'
        ? '停用后新作业登记与新合同规则将不再显示该部件；历史作业记录与历史规则保持完整可读（PRD §6.2 不可删除）。'
        : '重新启用后，该部件可再次用于合同规则配置与作业登记。',
      success: async (r) => {
        if (!r.confirm) return
        try {
          await api.patch(`/v1/parts/${encodeURIComponent(id)}`, { status: nextStatus })
          await this.refreshPartsCatalog()
          wx.showToast({ title: `已${actionLabel}`, icon: 'success' })
        } catch (err) {
          wx.showToast({ title: err.message || `${actionLabel}失败`, icon: 'none' })
        }
      }
    })
  }
})
