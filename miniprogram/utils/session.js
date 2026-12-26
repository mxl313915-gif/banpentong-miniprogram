const api = require('./request')

const STORE_KEY = 'bpt_current_store_id'
const USER_KEY = 'bpt_user_profile'

function saveProfile(me) {
  wx.setStorageSync(USER_KEY, me)
  const app = getApp()
  const stores = me.stores || []
  let storeId = wx.getStorageSync(STORE_KEY)
  if (!stores.some((s) => s.storeId === storeId)) storeId = stores.length ? stores[0].storeId : ''
  setCurrentStore(storeId)
  app.globalData.profile = me
}

function getProfile() {
  return wx.getStorageSync(USER_KEY) || null
}

function setCurrentStore(storeId) {
  wx.setStorageSync(STORE_KEY, storeId || '')
  getApp().globalData.currentStoreId = storeId || ''
}

function getCurrentStore() {
  return wx.getStorageSync(STORE_KEY) || ''
}

// 页面 onShow 调用：未登录则跳登录页，返回 false
function ensureLogin() {
  if (api.getToken()) return true
  wx.reLaunch({ url: '/pages/login/login' })
  return false
}

function wxLoginCode() {
  return new Promise((resolve, reject) => {
    wx.login({
      success: (res) => (res.code ? resolve(res.code) : reject(new Error('获取微信登录凭证失败'))),
      fail: (err) => reject(new Error(err.errMsg || '微信登录失败'))
    })
  })
}

// 完整登录流程：wx.login → /v1/auth/wx-login（支持可选邀请码）→ /v1/me
async function login(overrideCode, inviteCode) {
  const code = overrideCode || await wxLoginCode()
  const payload = { code }
  if (inviteCode && String(inviteCode).trim()) payload.inviteCode = String(inviteCode).trim().toUpperCase()
  const res = await api.post('/v1/auth/wx-login', payload)
  api.setTokens(res.data || res)
  const me = await api.get('/v1/me')
  saveProfile(me.data || me)
  return getProfile()
}

async function logout() {
  const refreshToken = api.getRefreshToken()
  try { if (refreshToken) await api.post('/v1/auth/logout', { refreshToken }) } catch (e) { /* 忽略，仍清本地 */ }
  api.clearToken()
  wx.removeStorageSync(USER_KEY)
  wx.removeStorageSync(STORE_KEY)
  wx.removeStorageSync('bpt_work_register_draft')
  getApp().globalData.profile = null
  getApp().globalData.currentStoreId = ''
}

module.exports = { saveProfile, getProfile, setCurrentStore, getCurrentStore, ensureLogin, login, logout }
