const test = require('node:test')
const assert = require('node:assert/strict')
const { bootApi, IDS } = require('./helpers')

let t
test.before(async () => { t = await bootApi() })
test.after(async () => { await t.close() })
test.beforeEach(async () => { await t.resetData() })

const body = (over = {}) => ({
  idempotencyKey: 'wr-test-key-0001',
  storeId: IDS.s1,
  vehicle: { licensePlate: '沪A12345' },
  completedDate: '2026-12-10',
  partIds: [t.parts['p-01'], t.parts['p-03']],
  ...over
})

test('登录：签发 token，/v1/me 返回门店；无/坏 token 为 401', async () => {
  assert.equal((await t.call('GET', '/v1/me')).status, 401)
  const tk = await t.login()
  assert.ok(tk.accessToken && tk.refreshToken)
  const me = await t.call('GET', '/v1/me', { token: tk.accessToken })
  assert.equal(me.status, 200)
  assert.equal(me.json.data.stores.length, 2)
  assert.deepEqual(me.json.data.roles, ['PAINTER'])
  assert.equal((await t.call('GET', '/v1/me', { token: 'bad.token.value' })).json.code, 'UNAUTHORIZED')
})

test('登录：生产式 code（非 mock-）在未配置微信时返回 501', async () => {
  const r = await t.call('POST', '/v1/auth/wx-login', { body: { code: 'real-wx-code' } })
  assert.equal(r.status, 501)
  assert.equal(r.json.code, 'WECHAT_LOGIN_NOT_CONFIGURED')
})

test('撤权立即生效：吊销授权后 /v1/me 门店减少，且无法访问该门店', async () => {
  const tk = await t.login('mock-revoke-demo')
  await t.pool.query(
    `UPDATE permission_grant SET revoked_at = now()
      WHERE store_id = $1 AND user_id = (SELECT user_id FROM app_user ORDER BY created_at DESC LIMIT 1)`, [IDS.s2])
  const me = await t.call('GET', '/v1/me', { token: tk.accessToken })
  assert.equal(me.json.data.stores.length, 1)
  const r = await t.call('GET', `/v1/stores/${IDS.s2}/work-record/parts?effectiveDate=2026-12-10`, { token: tk.accessToken })
  assert.equal(r.status, 403)
  await t.pool.query('UPDATE permission_grant SET revoked_at = NULL')
})

test('刷新令牌轮换；已用令牌重放会吊销整族', async () => {
  const tk = await t.login()
  const r1 = await t.call('POST', '/v1/auth/refresh', { body: { refreshToken: tk.refreshToken } })
  assert.equal(r1.status, 200)
  const replay = await t.call('POST', '/v1/auth/refresh', { body: { refreshToken: tk.refreshToken } })
  assert.equal(replay.status, 401)
  assert.equal(replay.json.code, 'REFRESH_INVALID')
  const r2 = await t.call('POST', '/v1/auth/refresh', { body: { refreshToken: r1.json.data.refreshToken } })
  assert.equal(r2.status, 401) // 整族已吊销（该吊销在独立事务中持久化）
})

test('退出登录吊销刷新令牌', async () => {
  const tk = await t.login()
  await t.call('POST', '/v1/auth/logout', { body: { refreshToken: tk.refreshToken } })
  assert.equal((await t.call('POST', '/v1/auth/refresh', { body: { refreshToken: tk.refreshToken } })).status, 401)
})

test('部件：有规则返回 6 位板块数；未映射/无规则返回待定', async () => {
  const { accessToken: token } = await t.login()
  const a = await t.call('GET', `/v1/stores/${IDS.s1}/work-record/parts?effectiveDate=2026-12-10`, { token })
  const byId = Object.fromEntries(a.json.data.items.map((p) => [p.id, p]))
  assert.equal(byId[t.parts['p-03']].panelCount, '0.500000')
  assert.equal(byId[t.parts['p-11']].panelCount, '1.250000')
  assert.equal(byId[t.parts['p-12']].panelCount, '0.333334')
  assert.equal(byId[t.parts['p-12']].isSpecial, true)
  assert.equal(byId[t.parts['p-14']].hasRule, false)
  assert.equal(byId[t.parts['p-14']].panelCount, null)
  // 规则按日期生效：S1 在 2025 年尚无规则
  const early = await t.call('GET', `/v1/stores/${IDS.s1}/work-record/parts?effectiveDate=2025-12-10`, { token })
  assert.ok(early.json.data.items.every((p) => !p.hasRule))
  const b = await t.call('GET', `/v1/stores/${IDS.s2}/work-record/parts?effectiveDate=2026-12-10`, { token })
  assert.ok(b.json.data.items.every((p) => !p.hasRule && p.panelCount === null))
  const c = await t.call('GET', `/v1/stores/${IDS.s2}/work-record/parts?effectiveDate=2027-01-01`, { token })
  assert.equal(c.json.data.items.filter((p) => p.hasRule).length, 1)
})

test('提交：服务端按 6 位精度计算；落库字段、事件、Outbox 正确；PII 不以明文存储', async () => {
  const { accessToken: token } = await t.login()
  const r = await t.call('POST', '/v1/work-records', { token, body: body({ clientPreviewPanelCount: '999.00' }) })
  assert.equal(r.status, 201)
  assert.equal(r.json.data.panelCount, '1.500000')
  assert.equal(r.json.data.status, 'CALCULATED')
  assert.equal(r.json.data.clientPreviewPanelCount, undefined)

  const rev = (await t.pool.query('SELECT * FROM work_record_revision')).rows[0]
  assert.equal(rev.panel_total, '1.500000')
  assert.equal(rev.client_preview_qty, '999.00')         // 仅审计
  assert.equal(rev.completion_month, '2026-12-01')       // 生成列
  assert.ok(!rev.license_plate_cipher.toString('utf8').includes('沪A12345'))
  assert.equal((await t.pool.query('SELECT count(*)::int n FROM work_item_version')).rows[0].n, 2)
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM business_event WHERE event_type='WORK_RECORD_CREATED'`)).rows[0].n, 1)
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM outbox_event WHERE status='PENDING'`)).rows[0].n, 1)
  const idem = (await t.pool.query('SELECT response_status, response_ref FROM idempotency_record')).rows[0]
  assert.equal(idem.response_status, 201)
  assert.equal(idem.response_ref, r.json.data.id)

  // 读取：车牌解密回显
  const got = await t.call('GET', `/v1/work-records/${r.json.data.id}`, { token })
  assert.equal(got.json.data.vehicle.licensePlate, '沪A12345')
  assert.equal(got.json.data.parts.length, 2)
})

test('幂等：同键同体返回首次结果；同键异体 409；不重复入库', async () => {
  const { accessToken: token } = await t.login()
  const first = await t.call('POST', '/v1/work-records', { token, body: body() })
  const again = await t.call('POST', '/v1/work-records', {
    token, body: body({ partIds: [t.parts['p-03'], t.parts['p-01']], clientPreviewPanelCount: '1.50' })
  })
  assert.equal(again.status, 200)
  assert.equal(again.headers.get('idempotent-replayed'), 'true')
  assert.equal(again.json.data.id, first.json.data.id)
  const conflict = await t.call('POST', '/v1/work-records', { token, body: body({ partIds: [t.parts['p-01']] }) })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT')
  assert.equal((await t.pool.query('SELECT count(*)::int n FROM work_record')).rows[0].n, 1)
})

test('特殊小件必须有照片；上传后可提交，证据行写入', async () => {
  const { accessToken: token } = await t.login()
  const noPhoto = await t.call('POST', '/v1/work-records', { token, body: body({ partIds: [t.parts['p-12']] }) })
  assert.equal(noPhoto.status, 422)
  assert.equal(noPhoto.json.code, 'SPECIAL_PART_PHOTO_REQUIRED')

  const photoId = await t.uploadPhoto(token)
  const ok = await t.call('POST', '/v1/work-records', {
    token, body: body({ partIds: [t.parts['p-12']], specialPartPhotos: [{ partId: t.parts['p-12'], photoIds: [photoId] }] })
  })
  assert.equal(ok.status, 201)
  assert.equal(ok.json.data.panelCount, '0.333334')
  assert.equal(ok.json.data.parts[0].evidenceStatus, 'HAS_PHOTO')
  const link = (await t.pool.query('SELECT evidence_type FROM evidence_link')).rows
  assert.deepEqual(link.map((x) => x.evidence_type), ['COMBINED'])

  const forged = await t.call('POST', '/v1/work-records', {
    token, body: body({ idempotencyKey: 'wr-test-key-0002', partIds: [t.parts['p-12']], specialPartPhotos: [{ partId: t.parts['p-12'], photoIds: ['00000000-0000-7000-8000-00000000dead'] }] })
  })
  assert.equal(forged.json.code, 'PHOTO_NOT_FOUND')
  // 他人上传的照片不可引用
  const other = await t.login('mock-someone-else')
  const otherPhoto = await t.uploadPhoto(other.accessToken)
  const steal = await t.call('POST', '/v1/work-records', {
    token, body: body({ idempotencyKey: 'wr-test-key-0003', partIds: [t.parts['p-12']], specialPartPhotos: [{ partId: t.parts['p-12'], photoIds: [otherPhoto] }] })
  })
  assert.equal(steal.json.code, 'PHOTO_NOT_FOUND')
})

test('无有效合同规则：允许登记事实，标记待定，不计板块数', async () => {
  const { accessToken: token } = await t.login()
  const none = await t.call('POST', '/v1/work-records', { token, body: body({ storeId: IDS.s2, idempotencyKey: 'wr-test-key-0003' }) })
  assert.equal(none.status, 201)
  assert.equal(none.json.data.status, 'PENDING_RULE')
  assert.equal(none.json.data.panelCount, null)
  assert.equal(none.json.data.parts[0].ruleStatus, 'NO_EFFECTIVE_RULE')
  const row = (await t.pool.query('SELECT rule_status, block_qty, rule_version_id FROM work_item_version LIMIT 1')).rows[0]
  assert.deepEqual([row.rule_status, row.block_qty, row.rule_version_id], ['NO_EFFECTIVE_RULE', null, null])

  const mixed = await t.call('POST', '/v1/work-records', {
    token, body: body({ idempotencyKey: 'wr-test-key-0004', partIds: [t.parts['p-01'], t.parts['p-14']] })
  })
  assert.equal(mixed.json.data.status, 'PENDING_RULE')
  assert.equal(mixed.json.data.panelCount, '1.000000')
})

test('校验：未来日期、缺车辆标识、非法 VIN、重复部件、非法日期、未知门店/部件', async () => {
  const { accessToken: token } = await t.login()
  const post = (over) => t.call('POST', '/v1/work-records', { token, body: body(over) })
  assert.equal((await post({ completedDate: '2026-12-12' })).status, 422)
  assert.equal((await post({ vehicle: {} })).status, 422)
  assert.equal((await post({ vehicle: { vin: 'IIIIIIIIIIIIIIIII' } })).status, 422)
  assert.equal((await post({ partIds: [t.parts['p-01'], t.parts['p-01']] })).status, 422)
  assert.equal((await post({ completedDate: '2026-02-30' })).status, 422)
  assert.equal((await post({ storeId: '00000000-0000-7000-8000-0000000000ff' })).status, 404)
  assert.equal((await post({ storeId: 'not-a-uuid' })).status, 404)
  assert.equal((await post({ partIds: ['00000000-0000-7000-8000-0000000001ff'] })).json.code, 'PART_NOT_FOUND')
  assert.equal((await post({ partIds: ['p-01'] })).json.code, 'PART_NOT_FOUND')
  // 全部失败的请求不应留下任何数据
  assert.equal((await t.pool.query('SELECT count(*)::int n FROM idempotency_record')).rows[0].n, 0)
})

test('列表：漆工只能看到自己的记录；老板可看全部；分页；越权详情 404', async () => {
  const a = await t.login('mock-painter')
  const b = await t.login('mock-another-painter')
  const owner = await t.login('mock-owner')
  const rec = await t.call('POST', '/v1/work-records', { token: a.accessToken, body: body() })
  await t.call('POST', '/v1/work-records', { token: b.accessToken, body: body({ idempotencyKey: 'wr-test-key-0009' }) })

  const mine = await t.call('GET', '/v1/work-records?pageSize=1&page=1', { token: a.accessToken })
  assert.equal(mine.json.data.total, 1)
  assert.equal(mine.json.data.items[0].id, rec.json.data.id)
  const all = await t.call('GET', '/v1/work-records?pageSize=1&page=2', { token: owner.accessToken })
  assert.equal(all.json.data.total, 2)
  assert.equal(all.json.data.items.length, 1)
  const other = (await t.call('GET', '/v1/work-records', { token: b.accessToken })).json.data.items[0]
  assert.equal((await t.call('GET', `/v1/work-records/${other.id}`, { token: a.accessToken })).status, 404)
  assert.equal((await t.call('GET', '/v1/work-records/not-a-uuid', { token: a.accessToken })).status, 404)
  // 日期过滤与超大页码边界
  const none = await t.call('GET', '/v1/work-records?dateFrom=2026-12-11&dateTo=2026-12-31', { token: a.accessToken })
  assert.equal(none.json.data.total, 0)
  const huge = await t.call('GET', '/v1/work-records?page=999999999999999999999', { token: a.accessToken })
  assert.equal(huge.status, 200)
  assert.equal(huge.json.data.items.length, 0)
})

test('边界安全：旧版非 UUID Token 返回 401；停用用户无法刷新；非法 specialPartPhotos 返回 422', async () => {
  const jwt = require('jsonwebtoken')
  const config = require('../src/config')
  const legacyToken = jwt.sign({ sub: 'u-legacy01', tid: 't-1' }, config.jwtSecret, { expiresIn: 300 })
  const rLegacy = await t.call('GET', '/v1/me', { token: legacyToken })
  assert.equal(rLegacy.status, 401)
  assert.equal(rLegacy.json.code, 'UNAUTHORIZED')

  const tk = await t.login('mock-disable-me')
  const uid = jwt.decode(tk.accessToken).sub
  await t.pool.query(`UPDATE app_user SET status = 'DISABLED' WHERE user_id = $1`, [uid])
  assert.equal((await t.call('POST', '/v1/auth/refresh', { body: { refreshToken: tk.refreshToken } })).status, 401)
  await t.pool.query(`UPDATE app_user SET status = 'ACTIVE' WHERE user_id = $1`, [uid])

  const { accessToken: token } = await t.login()
  const ph = await t.uploadPhoto(token)
  assert.equal((await t.call('POST', '/v1/work-records', { token, body: body({ specialPartPhotos: [null] }) })).status, 422)
  assert.equal((await t.call('POST', '/v1/work-records', {
    token, body: body({ partIds: [t.parts['p-12']], specialPartPhotos: [{ partId: t.parts['p-12'], photoIds: [ph, ph] }] })
  })).status, 422)
  assert.equal((await t.call('POST', '/v1/work-records', {
    token, body: body({ partIds: [t.parts['p-12']], specialPartPhotos: [{ partId: t.parts['p-12'], photoIds: [ph] }, { partId: t.parts['p-12'], photoIds: [ph] }] })
  })).status, 422)
})
