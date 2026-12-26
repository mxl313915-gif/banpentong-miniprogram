const api = require('../../utils/request')
const session = require('../../utils/session')

const ROLE_LABEL = { DEALER_OWNER: '老板', SALESPERSON: '业务员', PAINTER: '漆工', STORE_STAFF: '店员' }

Page({
  data: {
    members: [],
    invitations: [],
    stores: [],
    showInvite: false,
    submitting: false,
    inviteRole: 'PAINTER',
    inviteeName: '',
    inviteStoreIds: []
  },

  onShow() {
    if (!session.ensureLogin()) return
    this.load()
  },

  async load() {
    try {
      const [stRes, sRes] = await Promise.all([api.get('/v1/staff'), api.get('/v1/stores')])
      const st = stRes.data || stRes
      const stores = (sRes.data || sRes).items || []
      const members = (st.members || []).map((m) => ({
        ...m,
        roleText: (m.roles || []).map((r) => ROLE_LABEL[r] || r).join(' / '),
        storeNames: (m.stores || []).map((x) => x.storeName).join('、') || '未授权门店',
        storeIdSet: (m.stores || []).map((x) => x.storeId)
      }))
      const invitations = (st.invitations || []).map((i) => ({
        ...i,
        roleText: ROLE_LABEL[i.role] || i.role
      }))
      this.setData({
        members,
        invitations,
        stores,
        inviteStoreIds: stores.map((s) => s.storeId)
      })
    } catch (e) {
      wx.showToast({ title: e.message || '加载失败', icon: 'none' })
    }
  },

  onToggleInvite() { this.setData({ showInvite: !this.data.showInvite }) },
  onPickRole(e) { this.setData({ inviteRole: e.currentTarget.dataset.role }) },
  onNameInput(e) { this.setData({ inviteeName: e.detail.value }) },
  onInviteStoresChange(e) { this.setData({ inviteStoreIds: e.detail.value }) },

  async onCreateInvite() {
    if (this.data.submitting) return
    if (!this.data.inviteStoreIds.length) { wx.showToast({ title: '请至少选择一个门店', icon: 'none' }); return }
    this.setData({ submitting: true })
    try {
      const res = await api.post('/v1/staff/invitations', {
        role: this.data.inviteRole,
        storeIds: this.data.inviteStoreIds,
        inviteeName: this.data.inviteeName.trim() || null
      })
      const code = (res.data || res).inviteCode
      wx.showModal({
        title: '邀请码已生成',
        content: `邀请码：${code}（7天内有效）。员工在登录页填写此邀请码即可加入。`,
        confirmText: '复制',
        success: ({ confirm }) => { if (confirm) wx.setClipboardData({ data: code }) }
      })
      this.setData({ showInvite: false, inviteeName: '' })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '生成失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  async onRevokeInvite(e) {
    const id = e.currentTarget.dataset.id
    try {
      await api.post(`/v1/staff/invitations/${encodeURIComponent(id)}/revoke`, {})
      wx.showToast({ title: '已撤销', icon: 'success' })
      await this.load()
    } catch (err) {
      wx.showToast({ title: err.message || '撤销失败', icon: 'none' })
    }
  },

  async onToggleStatus(e) {
    const { id, status } = e.currentTarget.dataset
    const next = status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE'
    try {
      await api.patch(`/v1/staff/${encodeURIComponent(id)}/status`, { status: next })
      wx.showToast({ title: next === 'ACTIVE' ? '已启用' : '已停用', icon: 'success' })
      await this.load()
    } catch (err) {
      wx.showToast({ title: err.message || '操作失败', icon: 'none' })
    }
  },

  async onToggleMemberStore(e) {
    const { userId, storeId } = e.currentTarget.dataset
    const m = this.data.members.find((x) => x.userId === userId)
    if (!m) return
    const set = new Set(m.storeIdSet)
    if (set.has(storeId)) set.delete(storeId)
    else set.add(storeId)
    try {
      await api.put(`/v1/staff/${encodeURIComponent(userId)}/stores`, { storeIds: Array.from(set) })
      wx.showToast({ title: '门店权限已更新', icon: 'success' })
      await this.load()
    } catch (err) {
      wx.showToast({ title: err.message || '授权更新失败', icon: 'none' })
    }
  }
})
