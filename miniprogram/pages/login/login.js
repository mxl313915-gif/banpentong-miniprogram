const session = require('../../utils/session')
const api = require('../../utils/request')
const app = getApp()

Page({
  data: {
    loading: false,
    loginMode: '',
    loadingText: '正在登录…',
    checking: true,
    error: '',
    devMock: Boolean(app.globalData.devMock),
    inviteCode: '',
    sandboxCode: 'mock-owner',
    sandboxRoleLabel: '老板',
    showDevDirect: false,
    devCode: 'mock-platform-admin',
    agreed: false
  },

  _logoTapCount: 0,
  _logoTapTimer: null,

  // 已有 Token：静默校验并直接进入
  async onLoad() {
    if (!api.getToken()) {
      this.setData({ checking: false })
      return
    }
    try {
      const me = await api.get('/v1/me')
      session.saveProfile(me.data || me)
      this.enter()
    } catch (e) {
      this.setData({ checking: false })
    }
  },

  onLogoTap() {
    if (!this.data.devMock) return
    this._logoTapCount += 1
    clearTimeout(this._logoTapTimer)
    this._logoTapTimer = setTimeout(() => { this._logoTapCount = 0 }, 2500)
    if (this._logoTapCount >= 5) {
      this._logoTapCount = 0
      const next = !this.data.showDevDirect
      this.setData({ showDevDirect: next })
      wx.showToast({ title: next ? '已展开开发者通道' : '已收起开发者通道', icon: 'none' })
    }
  },

  onInviteInput(e) {
    this.setData({ inviteCode: e.detail.value.trim().toUpperCase() })
  },

  onPickSandboxRole(e) {
    const { code, label } = e.currentTarget.dataset
    this.setData({ sandboxCode: code, sandboxRoleLabel: label })
  },

  onDevCodeInput(e) {
    this.setData({ devCode: e.detail.value.trim() })
  },

  onAgreeChange(e) {
    this.setData({ agreed: e.detail.value.length > 0 })
  },

  // 主通道：真实微信一键登录（支持老板开通码 / 员工邀请码）
  async onRealLogin() {
    await this._performLogin('real', undefined, this.data.inviteCode)
  },

  // 副通道：进入公共演示沙箱（不传邀请码，不污染真实微信账号）
  async onSandboxLogin() {
    await this._performLogin('sandbox', this.data.sandboxCode, '')
  },

  // 隐藏开发者通道
  async onDevDirectLogin() {
    if (!this.data.devCode) {
      wx.showToast({ title: '请输入开发者账号码', icon: 'none' })
      return
    }
    await this._performLogin('dev', this.data.devCode, '')
  },

  async _performLogin(mode, overrideCode, inviteCode) {
    if (this.data.loading) return
    if (!this.data.agreed) {
      wx.showToast({ title: '请先勾选同意《用户协议》与《隐私政策》', icon: 'none' })
      return
    }
    this.setData({ loading: true, loginMode: mode, loadingText: '正在登录…', error: '' })
    const wakeTimer = setTimeout(() => {
      if (this.data.loading) this.setData({ loadingText: '首次唤醒云端服务，请稍候…' })
    }, 3000)
    try {
      const profile = await session.login(overrideCode, inviteCode)
      const isOwner = Boolean(profile && (profile.roles || []).includes('DEALER_OWNER'))
      if (!profile || (!isOwner && (!profile.stores || !profile.stores.length))) {
        api.clearToken()
        this.setData({ error: '当前账号尚未被授权任何门店，请联系经销商开通。' })
        return
      }
      this.enter()
    } catch (e) {
      this.setData({ error: e.message || '登录失败，请稍后重试' })
    } finally {
      clearTimeout(wakeTimer)
      this.setData({ loading: false, loginMode: '', loadingText: '正在登录…' })
    }
  },

  enter() {
    wx.switchTab({ url: '/pages/home/home' })
  }
})
