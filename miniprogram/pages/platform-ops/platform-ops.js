const api = require('../../utils/request')
const session = require('../../utils/session')

function fmtTime(iso) {
  if (!iso) return '暂无活跃记录'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function statusLabelOf(st) {
  if (st === 'ACTIVE_7D') return '近7天活跃'
  if (st === 'ACTIVE_30D') return '近30天活跃'
  return '待跟进'
}

function obStatusText(st) {
  if (st === 'ACTIVE') return '未使用'
  if (st === 'USED') return '已开通'
  if (st === 'REVOKED') return '已撤销'
  if (st === 'EXPIRED') return '已过期'
  return st
}

Page({
  data: {
    loading: true,
    error: '',
    generatedAtText: '',
    summary: null,
    allTenants: [],
    tenants: [],
    filter: 'ALL',
    counts: { all: 0, active7d: 0, followUp: 0 },
    showOnboardForm: false,
    creatingCode: false,
    obForm: { tenantName: '', ownerName: '', note: '' },
    latestCode: null,
    onboardingCodes: [],
    showCodeList: false
  },

  onShow() {
    if (!session.ensureLogin()) return
    this.loadAll()
  },

  async onPullDownRefresh() {
    await this.loadAll()
    wx.stopPullDownRefresh()
  },

  async loadAll() {
    await Promise.all([this.loadUsage(), this.loadOnboardingCodes()])
  },

  async loadUsage() {
    this.setData({ loading: true, error: '' })
    try {
      const res = await api.get('/v1/platform/usage')
      const d = res.data || res
      const allTenants = (d.tenants || []).map((t) => {
        const needsFollowUp = t.activeStatus === 'INACTIVE' || t.pendingRuleRecords > 0 || !t.featureUsage.hasRules
        return {
          ...t,
          ownerText: (t.ownerNames && t.ownerNames.length) ? t.ownerNames.join('、') : '未命名老板',
          lastActiveText: fmtTime(t.lastActiveAt),
          createdAtText: fmtTime(t.createdAt),
          statusLabel: statusLabelOf(t.activeStatus),
          needsFollowUp
        }
      })
      const counts = {
        all: allTenants.length,
        active7d: allTenants.filter((t) => t.activeStatus === 'ACTIVE_7D').length,
        followUp: allTenants.filter((t) => t.needsFollowUp).length
      }
      this.setData({
        loading: false,
        generatedAtText: fmtTime(d.generatedAt),
        summary: d.summary || null,
        allTenants,
        counts
      })
      this.applyFilter(this.data.filter)
    } catch (e) {
      this.setData({ loading: false, error: e.message || '加载失败（仅平台开发者白名单可见）' })
    }
  },

  async loadOnboardingCodes() {
    try {
      const res = await api.get('/v1/platform/onboarding-codes')
      const items = ((res.data || res).items || []).map((r) => ({
        ...r,
        statusText: obStatusText(r.status),
        createdAtText: fmtTime(r.createdAt)
      }))
      this.setData({ onboardingCodes: items })
    } catch (_) {
      // 权限不足时主接口已呈现错误，这里静默忽略
    }
  },

  onToggleOnboardForm() {
    this.setData({ showOnboardForm: !this.data.showOnboardForm })
  },

  onToggleCodeList() {
    this.setData({ showCodeList: !this.data.showCodeList })
  },

  onObInput(e) {
    const field = e.currentTarget.dataset.field
    this.setData({ [`obForm.${field}`]: e.detail.value })
  },

  async onCreateOnboardingCode() {
    if (this.data.creatingCode) return
    const tenantName = (this.data.obForm.tenantName || '').trim()
    if (!tenantName) {
      wx.showToast({ title: '请填写新老板/公司名称', icon: 'none' })
      return
    }
    this.setData({ creatingCode: true })
    try {
      const res = await api.post('/v1/platform/onboarding-codes', {
        tenantName,
        ownerName: (this.data.obForm.ownerName || '').trim() || '老板',
        note: (this.data.obForm.note || '').trim() || undefined,
        expiresInDays: 30
      })
      const created = res.data || res
      this.setData({
        latestCode: created,
        showOnboardForm: false,
        showCodeList: true,
        obForm: { tenantName: '', ownerName: '', note: '' }
      })
      wx.showToast({ title: '已生成老板开通码', icon: 'success' })
      await this.loadOnboardingCodes()
    } catch (e) {
      wx.showToast({ title: e.message || '生成失败', icon: 'none' })
    } finally {
      this.setData({ creatingCode: false })
    }
  },

  onCopyWechatMsg(e) {
    const { code, tenant } = e.currentTarget.dataset
    const msg = `老板您好，您的「钣喷通」独立专属账本（${tenant}）已准备好！\n打开小程序后，在「老板开通码 / 员工邀请码」栏输入：${code}\n勾选协议并点「微信一键登录」，即可进入您自己的 0 数据独立账本（仅限本人首次开通使用，与其他老板完全隔离）。`
    wx.setClipboardData({
      data: msg,
      success: () => wx.showToast({ title: '已复制，可直接发微信给老板', icon: 'none' })
    })
  },

  onCopyCodeOnly(e) {
    const { code } = e.currentTarget.dataset
    wx.setClipboardData({
      data: code,
      success: () => wx.showToast({ title: `已复制 ${code}`, icon: 'success' })
    })
  },

  async onRevokeCode(e) {
    const { id, tenant } = e.currentTarget.dataset
    const { confirm } = await wx.showModal({
      title: '撤销开通码',
      content: `确定撤销给「${tenant}」签发的未使用开通码吗？撤销后该码将立即失效。`
    })
    if (!confirm) return
    try {
      await api.post(`/v1/platform/onboarding-codes/${id}/revoke`, {})
      wx.showToast({ title: '已撤销', icon: 'success' })
      await this.loadOnboardingCodes()
    } catch (err) {
      wx.showToast({ title: err.message || '撤销失败', icon: 'none' })
    }
  },

  onFilterTap(e) {
    const next = e.currentTarget.dataset.filter
    this.applyFilter(next)
  },

  applyFilter(filter) {
    const all = this.data.allTenants || []
    let list = all
    if (filter === 'ACTIVE_7D') list = all.filter((t) => t.activeStatus === 'ACTIVE_7D')
    else if (filter === 'FOLLOW_UP') list = all.filter((t) => t.needsFollowUp)
    this.setData({ filter, tenants: list })
  }
})
