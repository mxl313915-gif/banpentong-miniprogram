const session = require('../../utils/session')

Page({
  data: { isOwner: false, canViewSettlement: false },

  onShow() {
    if (!session.ensureLogin()) return
    const profile = session.getProfile()
    const roles = (profile && profile.roles) || []
    const isOwner = roles.includes('DEALER_OWNER')
    const isSales = roles.includes('SALESPERSON')
    this.setData({ isOwner, canViewSettlement: isOwner || isSales })
  },

  go(e) {
    wx.navigateTo({ url: e.currentTarget.dataset.url })
  }
})
