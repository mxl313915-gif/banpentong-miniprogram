const api = require('../../utils/request')
const session = require('../../utils/session')

Page({
  data: {
    stores: [],
    currentStoreId: '',
    showForm: false,
    submitting: false,
    form: { name: '', brand: '', address: '', contactInfo: '', businessOwner: '' }
  },

  onShow() {
    if (!session.ensureLogin()) return
    this.setData({ currentStoreId: session.getCurrentStore() })
    this.load()
  },

  async load() {
    try {
      const res = await api.get('/v1/stores')
      this.setData({ stores: (res.data || res).items || [] })
    } catch (e) {
      wx.showToast({ title: e.message || '加载失败', icon: 'none' })
    }
  },

  onToggleForm() { this.setData({ showForm: !this.data.showForm }) },

  onInput(e) {
    this.setData({ [`form.${e.currentTarget.dataset.field}`]: e.detail.value })
  },

  async onCreate() {
    if (this.data.submitting) return
    const { form } = this.data
    if (!form.name.trim()) { wx.showToast({ title: '请填写门店名称', icon: 'none' }); return }
    this.setData({ submitting: true })
    try {
      await api.post('/v1/stores', { ...form, cooperationMode: 'BIG_PACKAGE' })
      // 同步刷新 /v1/me 门店列表
      const me = await api.get('/v1/me')
      session.saveProfile(me.data || me)
      wx.showToast({ title: '门店已创建', icon: 'success' })
      this.setData({ showForm: false, form: { name: '', brand: '', address: '', contactInfo: '', businessOwner: '' } })
      await this.load()
    } catch (e) {
      wx.showToast({ title: e.message || '创建失败', icon: 'none' })
    } finally {
      this.setData({ submitting: false })
    }
  },

  onPick(e) {
    const id = e.currentTarget.dataset.id
    session.setCurrentStore(id)
    this.setData({ currentStoreId: id })
    wx.showToast({ title: '已切换当前门店', icon: 'success' })
  }
})
