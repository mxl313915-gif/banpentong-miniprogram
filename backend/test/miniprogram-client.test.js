// 用 wx 垫片驱动真实的小程序 request.js / session.js，对接真实 Express + PostgreSQL，验证登录与静默刷新。
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const jwt = require('jsonwebtoken')
const { bootApi, IDS } = require('./helpers')
const config = require('../src/config')

const MP = path.join(__dirname, '../../miniprogram')

function installWx(base) {
  const storage = new Map()
  const calls = []
  const relaunches = []
  global.getApp = () => ({ globalData: { apiBaseUrl: base, tokenStorageKey: 'bpt_access_token', currentStoreId: '' } })
  global.getCurrentPages = () => []
  global.wx = {
    getStorageSync: (k) => storage.get(k) || '',
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    reLaunch: (o) => relaunches.push(o.url),
    login: ({ success }) => success({ code: 'mock-painter' }),
    request({ url, method, data, header, success, fail }) {
      calls.push(`${method} ${url.replace(base, '')}`)
      const isGet = method === 'GET'
      const qs = isGet && data ? '?' + new URLSearchParams(Object.entries(data).filter(([, v]) => v != null)) : ''
      fetch(url + qs, { method, headers: header, body: !isGet && data ? JSON.stringify(data) : undefined })
        .then(async (r) => success({ statusCode: r.status, data: await r.json() }))
        .catch((e) => fail({ errMsg: String(e) }))
    }
  }
  for (const k of Object.keys(require.cache)) if (k.startsWith(MP)) delete require.cache[k]
  return { storage, calls, relaunches }
}

test('小程序客户端 ↔ PostgreSQL 后端：登录 → 过期 Token 静默刷新并重试 → 刷新失败跳登录', async () => {
  const t = await bootApi()
  try {
    const env = installWx(t.base)
    const session = require(path.join(MP, 'utils/session.js'))
    const api = require(path.join(MP, 'utils/request.js'))

    const profile = await session.login()
    assert.equal(profile.stores.length, 2)
    assert.equal(session.getCurrentStore(), IDS.s1)

    const { sub, tid } = jwt.decode(env.storage.get('bpt_access_token'))
    env.storage.set('bpt_access_token', jwt.sign({ sub, tid }, config.jwtSecret, { expiresIn: -10 }))
    env.calls.length = 0
    const me = await api.get('/v1/me')
    assert.equal(me.data.userId, sub)
    assert.deepEqual(env.calls, ['GET /v1/me', 'POST /v1/auth/refresh', 'GET /v1/me'])

    // 端到端：部件 → 提交 → 我的记录（走真实数据库）
    const parts = (await api.get(`/v1/stores/${IDS.s1}/work-record/parts`, { effectiveDate: '2026-12-10' })).data.items
    const pick = parts.filter((p) => ['前保险杠', '左前翼子板'].includes(p.name)).map((p) => p.id)
    const created = await api.post('/v1/work-records', {
      idempotencyKey: 'mp-e2e-key-0001', storeId: IDS.s1, vehicle: { licensePlate: '沪A00001' },
      completedDate: '2026-12-10', partIds: pick
    })
    assert.equal(created.data.panelCount, '1.500000')
    const list = await api.get('/v1/work-records', { dateFrom: '2026-12-01', dateTo: '2026-12-31', page: 1, pageSize: 20 })
    assert.equal(list.data.total, 1)
    assert.equal(list.data.items[0].vehicle.licensePlate, '沪A00001')

    env.storage.set('bpt_access_token', jwt.sign({ sub, tid }, config.jwtSecret, { expiresIn: -10 }))
    env.storage.set('bpt_refresh_token', 'bogus')
    await assert.rejects(() => api.get('/v1/me'))
    assert.deepEqual(env.relaunches, ['/pages/login/login'])
    assert.equal(api.getToken(), '')
  } finally { await t.close() }
})
