const app = getApp()

const HTTP_OK_MIN = 200
const HTTP_OK_MAX = 299
const REFRESH_KEY = 'bpt_refresh_token'

function isCloudRun() {
  return String(app.globalData.transport || 'http').toLowerCase() === 'cloudrun'
}

function getBaseUrl() {
  return String(app.globalData.apiBaseUrl || '').replace(/\/$/, '')
}

function getToken() {
  return wx.getStorageSync(app.globalData.tokenStorageKey) || ''
}

function getRefreshToken() {
  return wx.getStorageSync(REFRESH_KEY) || ''
}

function setTokens({ accessToken, refreshToken }) {
  if (!accessToken) throw new Error('Token 不能为空')
  wx.setStorageSync(app.globalData.tokenStorageKey, accessToken)
  if (refreshToken) wx.setStorageSync(REFRESH_KEY, refreshToken)
  app.globalData.hasToken = true
}

// 兼容旧调用
function setToken(token) {
  setTokens({ accessToken: token })
}

function clearToken() {
  wx.removeStorageSync(app.globalData.tokenStorageKey)
  wx.removeStorageSync(REFRESH_KEY)
  app.globalData.hasToken = false
}

function buildHeaders(customHeaders = {}) {
  const token = getToken()
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...customHeaders
  }
}

function appendQuery(path, data) {
  if (!data || typeof data !== 'object') return path
  const pairs = []
  Object.keys(data).forEach((k) => {
    const v = data[k]
    if (v !== undefined && v !== null && v !== '') {
      pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    }
  })
  if (!pairs.length) return path
  return `${path}${path.includes('?') ? '&' : '?'}${pairs.join('&')}`
}

function guessMimeType(filePath) {
  const lower = String(filePath || '').toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.heic')) return 'image/heic'
  return 'image/jpeg'
}

function normalizeError(message, statusCode = 0, detail = null) {
  const error = new Error(message || '请求失败')
  error.statusCode = statusCode
  error.code = detail && detail.code ? detail.code : ''
  error.detail = detail
  return error
}

function handleUnauthorized() {
  clearToken()
  wx.removeStorageSync('bpt_user_profile')
  wx.removeStorageSync('bpt_current_store_id')
  wx.removeStorageSync('bpt_work_register_draft')
  if (app && app.globalData) {
    app.globalData.profile = null
    app.globalData.currentStoreId = ''
  }
  const pages = getCurrentPages()
  const currentRoute = pages.length ? pages[pages.length - 1].route : ''
  if (currentRoute !== 'pages/login/login') {
    wx.reLaunch({ url: '/pages/login/login' })
  }
}

// 底层统一传输：自动支持 'http'（wx.request）与 'cloudrun'（微信云托管免备案专线 wx.cloud.callContainer）
function rawTransport({ url, method, data, header, timeout }) {
  if (isCloudRun()) {
    if (!wx.cloud || typeof wx.cloud.callContainer !== 'function') {
      return Promise.reject(normalizeError('当前微信基础库不支持云托管，请升级微信版本', 0))
    }
    const upperMethod = String(method || 'GET').toUpperCase()
    const isGet = upperMethod === 'GET'
    const finalPath = isGet ? appendQuery(url, data) : url
    // 微信 callContainer 官方方法列表不含 PATCH；自动改走 POST + X-HTTP-Method-Override（后端已兼容）
    const wireMethod = upperMethod === 'PATCH' ? 'POST' : upperMethod
    const callHeader = {
      ...header,
      'X-WX-SERVICE': app.globalData.cloudServiceName || 'bpt-api',
      ...(upperMethod === 'PATCH' ? { 'X-HTTP-Method-Override': 'PATCH' } : {})
    }
    // callContainer 单次超时上限为 15000ms
    const safeTimeout = Math.min(Number(timeout) || 15000, 15000)
    return new Promise((resolve, reject) => {
      wx.cloud.callContainer({
        config: app.globalData.cloudEnvId ? { env: app.globalData.cloudEnvId } : undefined,
        path: finalPath,
        method: wireMethod,
        data: isGet ? undefined : data,
        header: callHeader,
        timeout: safeTimeout,
        success: resolve,
        fail(err) { reject(normalizeError(err.errMsg || '云托管网络不可用', 0, err)) }
      })
    })
  }

  return new Promise((resolve, reject) => {
    wx.request({
      url: `${getBaseUrl()}${url}`,
      method,
      data,
      timeout,
      header,
      success: resolve,
      fail(err) { reject(normalizeError(err.errMsg || '网络不可用', 0, err)) }
    })
  })
}

// 单飞刷新：并发的多个 401 只触发一次 /v1/auth/refresh
let refreshing = null
function refreshAccessToken() {
  if (refreshing) return refreshing
  const refreshToken = getRefreshToken()
  if (!refreshToken) return Promise.reject(normalizeError('登录已过期', 401))
  refreshing = rawTransport({
    url: '/v1/auth/refresh',
    method: 'POST',
    data: { refreshToken },
    header: { 'Content-Type': 'application/json', Accept: 'application/json' },
    timeout: 15000
  }).then((res) => {
    const data = res.data && res.data.data
    if (res.statusCode >= HTTP_OK_MIN && res.statusCode <= HTTP_OK_MAX && data && data.accessToken) {
      setTokens(data)
      return
    }
    throw normalizeError('登录已过期', 401, res.data)
  }).finally(() => { refreshing = null })
  return refreshing
}

function rawRequest({ url, method, data, headers, timeout }) {
  return rawTransport({
    url,
    method,
    data,
    timeout,
    header: buildHeaders(headers)
  })
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const MAX_CLOUDRUN_COLD_RETRIES = 2 // 15s × 3 轮 = 45s，完整覆盖云托管 0->1 ~30s 冷启动

async function request({ url, method = 'GET', data, headers, timeout = 15000, _retried = false, _netRetryCount = 0 }) {
  if (!url || !url.startsWith('/')) throw normalizeError('请求路径必须以 / 开头')

  let res
  try {
    res = await rawRequest({ url, method, data, headers, timeout })
  } catch (err) {
    // 云托管最小副本为 0 时首次冷唤醒需 15–30s：对 GET、登录及带幂等键的请求自动无感重试
    const upper = String(method || 'GET').toUpperCase()
    const hasIdemKey = Boolean(data && typeof data === 'object' && data.idempotencyKey)
    const canRetryNet = _netRetryCount < MAX_CLOUDRUN_COLD_RETRIES &&
      isCloudRun() &&
      (upper === 'GET' || url === '/v1/auth/wx-login' || hasIdemKey)
    if (canRetryNet) {
      await delay(1000)
      return request({ url, method, data, headers, timeout, _retried, _netRetryCount: _netRetryCount + 1 })
    }
    if (isCloudRun() && err && /timeout/i.test(String(err.message || ''))) {
      throw normalizeError('云端服务正在唤醒中，请稍候 5 秒再点一次', 0, err.detail)
    }
    throw err
  }
  const { statusCode, data: body } = res

  if (statusCode === 401) {
    // Access Token 过期 → 静默刷新并重试一次（写接口依赖幂等键，重试安全）
    if (!_retried && body && body.code === 'TOKEN_EXPIRED' && getRefreshToken()) {
      try {
        await refreshAccessToken()
        return request({ url, method, data, headers, timeout, _retried: true })
      } catch (e) { /* 落入下方统一处理 */ }
    }
    handleUnauthorized()
  }

  if (statusCode >= HTTP_OK_MIN && statusCode <= HTTP_OK_MAX) {
    if (body && body.success === false) throw normalizeError(body.message || '业务处理失败', statusCode, body)
    return body
  }
  throw normalizeError((body && (body.message || body.error)) || `请求失败（${statusCode}）`, statusCode, body)
}

function readFileBase64(filePath) {
  return new Promise((resolve, reject) => {
    const fs = wx.getFileSystemManager()
    fs.readFile({
      filePath,
      encoding: 'base64',
      success: (r) => resolve(r.data),
      fail: (err) => reject(normalizeError(err.errMsg || '读取照片文件失败', 0, err))
    })
  })
}

const CLOUDRUN_CHUNK_CHARS = 60000 // 单片 60KB Base64，安全落在云托管 callContainer 请求体限制内

function maybeCompressImage(filePath) {
  if (typeof wx.compressImage !== 'function') return Promise.resolve(filePath)
  return new Promise((resolve) => {
    wx.compressImage({
      src: filePath,
      quality: 70,
      success: (r) => resolve((r && r.tempFilePath) || filePath),
      fail: () => resolve(filePath)
    })
  })
}

async function rawUpload({ url, filePath, name, formData, headers, timeout }) {
  if (isCloudRun()) {
    // 微信云托管专线走压缩 + 自动分片 JSON base64 上传（免备案且突破单包体限制）
    const targetPath = await maybeCompressImage(filePath)
    const fileBase64 = await readFileBase64(targetPath)
    const mimeType = guessMimeType(targetPath)
    const filename = String(targetPath).split('/').pop() || 'photo.jpg'
    const reqHeaders = buildHeaders(headers)

    if (fileBase64.length <= CLOUDRUN_CHUNK_CHARS) {
      return rawTransport({
        url,
        method: 'POST',
        data: { ...formData, fileBase64, mimeType, filename },
        header: reqHeaders,
        timeout: Math.min(timeout || 15000, 15000)
      })
    }

    const totalChunks = Math.ceil(fileBase64.length / CLOUDRUN_CHUNK_CHARS)
    const uploadId = `up-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
    let lastRes = null
    for (let i = 0; i < totalChunks; i += 1) {
      const chunkBase64 = fileBase64.slice(i * CLOUDRUN_CHUNK_CHARS, (i + 1) * CLOUDRUN_CHUNK_CHARS)
      lastRes = await rawTransport({
        url,
        method: 'POST',
        data: { ...formData, uploadId, chunkIndex: i, totalChunks, chunkBase64, mimeType, filename },
        header: reqHeaders,
        timeout: Math.min(timeout || 15000, 15000)
      })
      if (lastRes.statusCode < HTTP_OK_MIN || lastRes.statusCode > HTTP_OK_MAX) {
        return lastRes
      }
    }
    return lastRes
  }

  return new Promise((resolve, reject) => {
    const uploadHeaders = buildHeaders(headers)
    delete uploadHeaders['Content-Type']

    wx.uploadFile({
      url: `${getBaseUrl()}${url}`,
      filePath,
      name,
      formData,
      timeout,
      header: uploadHeaders,
      success: resolve,
      fail(err) {
        reject(normalizeError(err.errMsg || '上传失败', 0, err))
      }
    })
  })
}

// 解析证据照片展示地址：S3/COS 直接用 https 链接；云托管本地存储模式自动通过 callContainer 拉取并落盘展示，避免指向 127.0.0.1
async function resolvePhotoDisplayUrl(url, photoId) {
  if (!url) return ''
  if (/^https?:\/\//i.test(url)) return url
  if (!isCloudRun()) return `${getBaseUrl()}${url}`
  try {
    const sep = url.includes('?') ? '&' : '?'
    const res = await request({ url: `${url}${sep}format=base64`, method: 'GET' })
    const d = (res && res.data) || res || {}
    if (d.signedUrl) return d.signedUrl
    if (!d.base64) return ''
    const ext = d.mediaType === 'image/png' ? 'png' : (d.mediaType === 'image/webp' ? 'webp' : 'jpg')
    const userDir = wx.env && wx.env.USER_DATA_PATH
    if (userDir && typeof wx.getFileSystemManager === 'function') {
      const safeId = String(photoId || Date.now()).replace(/[^A-Za-z0-9_-]/g, '')
      const localPath = `${userDir}/bpt_img_${safeId}.${ext}`
      await new Promise((resolve, reject) => {
        wx.getFileSystemManager().writeFile({
          filePath: localPath,
          data: d.base64,
          encoding: 'base64',
          success: resolve,
          fail: reject
        })
      })
      return localPath
    }
    return `data:${d.mediaType || 'image/jpeg'};base64,${d.base64}`
  } catch (_) {
    return ''
  }
}

async function upload({ url, filePath, name = 'file', formData = {}, headers, timeout = 30000, _retried = false }) {
  if (!url || !url.startsWith('/')) {
    throw normalizeError('上传路径必须以 / 开头')
  }

  const res = await rawUpload({ url, filePath, name, formData, headers, timeout })
  let body = res.data
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch (_) {}
  }

  if (res.statusCode === 401) {
    if (!_retried && body && body.code === 'TOKEN_EXPIRED' && getRefreshToken()) {
      try {
        await refreshAccessToken()
        return upload({ url, filePath, name, formData, headers, timeout, _retried: true })
      } catch (e) { /* 落入下方统一处理 */ }
    }
    handleUnauthorized()
  }
  if (res.statusCode >= HTTP_OK_MIN && res.statusCode <= HTTP_OK_MAX) {
    return body
  }
  throw normalizeError(
    (body && (body.message || body.error)) || `上传失败（${res.statusCode}）`,
    res.statusCode,
    body
  )
}

module.exports = {
  request,
  upload,
  resolvePhotoDisplayUrl,
  isCloudRun,
  getToken,
  getRefreshToken,
  setToken,
  setTokens,
  clearToken,
  get: (url, data, options = {}) => request({ ...options, url, data, method: 'GET' }),
  post: (url, data, options = {}) => request({ ...options, url, data, method: 'POST' }),
  put: (url, data, options = {}) => request({ ...options, url, data, method: 'PUT' }),
  patch: (url, data, options = {}) => request({ ...options, url, data, method: 'PATCH' }),
  del: (url, data, options = {}) => request({ ...options, url, data, method: 'DELETE' })
}
