App({
  globalData: {
    // 通信模式：
    //   'http'     = 本地开发（http://127.0.0.1:3000）或自有备案 HTTPS 域名
    //   'cloudrun' = 微信云托管免备案专线（wx.cloud.callContainer，无需域名与 SSL 证书）
    transport: 'cloudrun',
    // HTTP 模式备用后端地址（仅 transport === 'http' 时使用）
    apiBaseUrl: 'http://127.0.0.1:3000',
    // 微信云托管配置（绑定正式小程序 wx795000681cbaa52f 自有环境，体验版真机免开调试直连）
    cloudEnvId: 'prod-d1g2wwp6n887ebf5c',
    cloudServiceName: 'bpt-api',
    // 开发体验开关：当前体验版开启方便试用 mock-owner/mock-painter；正式对外商用前改回 false
    devMock: true,
    profile: null,
    tokenStorageKey: 'bpt_access_token',
    currentStoreId: wx.getStorageSync('bpt_current_store_id') || ''
  },

  onLaunch() {
    if (this.globalData.transport === 'cloudrun' && wx.cloud) {
      wx.cloud.init({
        env: this.globalData.cloudEnvId || undefined,
        traceUser: true
      })
      // 静默预热云托管容器（最小副本=0 时提前唤醒，减少首次点击登录等待）
      if (typeof wx.cloud.callContainer === 'function') {
        try {
          wx.cloud.callContainer({
            config: this.globalData.cloudEnvId ? { env: this.globalData.cloudEnvId } : undefined,
            path: '/healthz',
            method: 'GET',
            header: { 'X-WX-SERVICE': this.globalData.cloudServiceName || 'bpt-api' },
            timeout: 15000,
            success() {},
            fail() {}
          })
        } catch (_) {}
      }
    }

    const token = wx.getStorageSync(this.globalData.tokenStorageKey)
    this.globalData.hasToken = Boolean(token)

    if (wx.canIUse('getUpdateManager')) {
      const updateManager = wx.getUpdateManager()
      updateManager.onUpdateReady(() => {
        wx.showModal({
          title: '更新提示',
          content: '新版本已准备好，是否立即重启？',
          success: ({ confirm }) => confirm && updateManager.applyUpdate()
        })
      })
    }
  }
})
