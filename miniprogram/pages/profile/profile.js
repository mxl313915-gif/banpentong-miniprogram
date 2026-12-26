const api = require('../../utils/request')
const session = require('../../utils/session')

Page({
  data: { profile: null, stores: [], currentStoreId: '', roleText: '', devMock: false, binding: false },

  onShow() {
    if (!session.ensureLogin()) return
    const profile = session.getProfile()
    if (!profile) return
    const app = getApp()
    const roleMap = { DEALER_OWNER: '经销商老板', SALESPERSON: '业务员', PAINTER: '漆工', STORE_STAFF: '店员' }
    this.setData({
      profile,
      stores: profile.stores || [],
      currentStoreId: session.getCurrentStore(),
      roleText: (profile.roles || []).map((r) => roleMap[r] || r).join(' / '),
      devMock: Boolean(app && app.globalData && app.globalData.devMock)
    })
  },

  async onBindPhone(e) {
    if (this.data.binding) return
    const code = e && e.detail && e.detail.code
    if (!code) {
      wx.showToast({ title: '已取消手机号授权', icon: 'none' })
      return
    }
    await this._submitPhoneCode(code)
  },

  async onDevBindPhone() {
    if (this.data.binding) return
    await this._submitPhoneCode('mock-phone-13800138000')
  },

  async _submitPhoneCode(phoneCode) {
    this.setData({ binding: true })
    try {
      const res = await api.post('/v1/auth/wx-phone', { phoneCode })
      const phoneMasked = (res.data || res).phoneMasked
      const next = { ...this.data.profile, phoneMasked }
      session.saveProfile(next)
      this.setData({ profile: next })
      wx.showToast({ title: `已绑定 ${phoneMasked}`, icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err.message || '绑定失败', icon: 'none' })
    } finally {
      this.setData({ binding: false })
    }
  },

  onPickStore(e) {
    const storeId = e.currentTarget.dataset.id
    session.setCurrentStore(storeId)
    this.setData({ currentStoreId: storeId })
    wx.showToast({ title: '已切换门店', icon: 'success' })
  },

  onOpenPlatformOps() {
    wx.navigateTo({ url: '/pages/platform-ops/platform-ops' })
  },

  _nameTapCount: 0,
  _nameTapTimer: null,
  onNameTap() {
    const key = this.data.profile && this.data.profile.accountKey
    if (!key) return
    this._nameTapCount += 1
    clearTimeout(this._nameTapTimer)
    this._nameTapTimer = setTimeout(() => { this._nameTapCount = 0 }, 2500)
    if (this._nameTapCount >= 5) {
      this._nameTapCount = 0
      wx.setClipboardData({
        data: key,
        success: () => wx.showToast({ title: '已复制本账号白名单标识', icon: 'none' })
      })
    }
  },

  async onLogout() {
    const { confirm } = await wx.showModal({ title: '退出登录', content: '确定退出当前账号吗？' })
    if (!confirm) return
    await session.logout()
    wx.reLaunch({ url: '/pages/login/login' })
  }
})
