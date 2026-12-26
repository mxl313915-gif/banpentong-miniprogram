// 真实 PostgreSQL 上的并发与事务测试：幂等、竞态、回滚、行锁。
const test = require('node:test')
const assert = require('node:assert/strict')
const { bootApi, IDS } = require('./helpers')

let t
test.before(async () => { t = await bootApi() })
test.after(async () => { await t.close() })
test.beforeEach(async () => { await t.resetData() })

const count = async (table) => (await t.pool.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n
const body = (over = {}) => ({
  idempotencyKey: 'conc-key-0000001',
  storeId: IDS.s1,
  vehicle: { licensePlate: '沪B88888' },
  completedDate: '2026-12-10',
  partIds: [t.parts['p-01'], t.parts['p-03']],
  ...over
})

test('并发：30 个相同幂等键 + 相同内容 → 恰好 1 个 201，其余 200 重放同一结果，库内仅 1 条', async () => {
  const { accessToken: token } = await t.login()
  const rs = await Promise.all(Array.from({ length: 30 }, () => t.call('POST', '/v1/work-records', { token, body: body() })))
  assert.equal(rs.filter((r) => r.status === 201).length, 1)
  assert.equal(rs.filter((r) => r.status === 200).length, 29)
  assert.ok(rs.every((r) => r.json.data.id === rs[0].json.data.id))
  assert.equal(rs.filter((r) => r.headers.get('idempotent-replayed') === 'true').length, 29)
  for (const tbl of ['work_record', 'work_record_revision', 'work_item', 'work_item_version', 'idempotency_record', 'business_event', 'outbox_event', 'vehicle']) {
    assert.equal(await count(tbl), tbl === 'work_item' || tbl === 'work_item_version' ? 2 : 1, tbl)
  }
})

test('并发：相同幂等键 + 两种不同内容 → 只有先提交的内容生效，另一种全部 409', async () => {
  const { accessToken: token } = await t.login()
  const A = body()
  const B = body({ partIds: [t.parts['p-02']] })
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    t.call('POST', '/v1/work-records', { token, body: i % 2 ? A : B }).then((r) => ({ r, which: i % 2 ? 'A' : 'B' }))))
  assert.equal(await count('work_record'), 1)
  const winner = rs.find((x) => x.r.status === 201).which
  for (const { r, which } of rs) {
    if (which === winner) assert.ok([200, 201].includes(r.status))
    else assert.equal(r.status, 409)
  }
  // 幂等记录保存的是赢家的指纹
  assert.equal(await count('idempotency_record'), 1)
})

test('并发：同键不同用户 → 视为冲突（不会返回他人的结果）', async () => {
  const a = await t.login('mock-painter')
  const b = await t.login('mock-painter-two')
  const ra = await t.call('POST', '/v1/work-records', { token: a.accessToken, body: body() })
  assert.equal(ra.status, 201)
  const rb = await t.call('POST', '/v1/work-records', { token: b.accessToken, body: body() })
  assert.equal(rb.status, 409)
  assert.equal(await count('work_record'), 1)
})

test('并发：40 个不同幂等键同时提交 → 40 条记录，serial_no 唯一，事件/Outbox 数量一致', async () => {
  const { accessToken: token } = await t.login()
  const rs = await Promise.all(Array.from({ length: 40 }, (_, i) =>
    t.call('POST', '/v1/work-records', { token, body: body({ idempotencyKey: `conc-many-${String(i).padStart(4, '0')}x` }) })))
  assert.ok(rs.every((r) => r.status === 201), JSON.stringify(rs.find((r) => r.status !== 201)))
  assert.equal(await count('work_record'), 40)
  assert.equal((await t.pool.query('SELECT count(DISTINCT serial_no)::int n FROM work_record')).rows[0].n, 40)
  assert.equal(await count('business_event'), 40)
  assert.equal(await count('outbox_event'), 40)
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM work_record w JOIN work_record_revision r ON r.revision_id = w.current_revision_id`)).rows[0].n, 40)
})

test('事务原子性：校验失败不留下任何半成品，同键可在修正后重试成功', async () => {
  const { accessToken: token } = await t.login()
  const bad = await t.call('POST', '/v1/work-records', { token, body: body({ partIds: [t.parts['p-01'], t.parts['p-12']] }) })
  assert.equal(bad.json.code, 'SPECIAL_PART_PHOTO_REQUIRED')
  for (const tbl of ['work_record', 'work_item', 'vehicle', 'vehicle_identifier', 'idempotency_record', 'business_event', 'outbox_event']) {
    assert.equal(await count(tbl), 0, `${tbl} 应为空`)
  }
  const photo = await t.uploadPhoto(token)
  const good = await t.call('POST', '/v1/work-records', {
    token, body: body({ partIds: [t.parts['p-01'], t.parts['p-12']], specialPartPhotos: [{ partId: t.parts['p-12'], photoIds: [photo] }] })
  })
  assert.equal(good.status, 201)
  assert.equal(good.json.data.panelCount, '1.333334')
})

test('事务原子性：写入中途数据库约束报错 → 整体回滚（注入故障）', async () => {
  const { accessToken: token } = await t.login()
  // 注入故障：对 outbox_event 加一个必败触发器，模拟事务最后阶段失败
  await t.pool.query(`CREATE OR REPLACE FUNCTION bpt.boom() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected failure'; END $$`)
  await t.pool.query(`CREATE TRIGGER boom BEFORE INSERT ON bpt.outbox_event FOR EACH ROW EXECUTE FUNCTION bpt.boom()`)
  try {
    const r = await t.call('POST', '/v1/work-records', { token, body: body({ idempotencyKey: 'conc-fault-0001' }) })
    assert.equal(r.status, 500)
    assert.equal(r.json.code, 'INTERNAL_ERROR')
    assert.ok(!JSON.stringify(r.json).includes('injected')) // 不泄露内部错误
    for (const tbl of ['work_record', 'work_record_revision', 'work_item_version', 'vehicle', 'business_event', 'idempotency_record']) {
      assert.equal(await count(tbl), 0, `${tbl} 应已回滚`)
    }
  } finally {
    await t.pool.query('DROP TRIGGER boom ON bpt.outbox_event')
  }
  const retry = await t.call('POST', '/v1/work-records', { token, body: body({ idempotencyKey: 'conc-fault-0001' }) })
  assert.equal(retry.status, 201) // 故障恢复后同键重试成功（失败请求未占用幂等键）
})

test('并发：同一刷新令牌 10 次并发使用 → 行锁串行化，至多 1 次成功，其余 401', async () => {
  const tk = await t.login()
  const rs = await Promise.all(Array.from({ length: 10 }, () => t.call('POST', '/v1/auth/refresh', { body: { refreshToken: tk.refreshToken } })))
  const okCount = rs.filter((r) => r.status === 200).length
  assert.equal(okCount, 1)
  assert.equal(rs.filter((r) => r.status === 401).length, 9)
  // 重放检测已吊销整族：赢家拿到的新令牌也不可再用
  const winner = rs.find((r) => r.status === 200).json.data
  const after = await t.call('POST', '/v1/auth/refresh', { body: { refreshToken: winner.refreshToken } })
  assert.equal(after.status, 401)
})

test('并发：同一新 mock 账号首次登录 15 次并发 → 只创建 1 个用户，全部登录成功', async () => {
  const before = (await t.pool.query('SELECT count(*)::int n FROM app_user')).rows[0].n
  const rs = await Promise.all(Array.from({ length: 15 }, () => t.call('POST', '/v1/auth/wx-login', { body: { code: 'mock-race-user' } })))
  assert.ok(rs.every((r) => r.status === 200), JSON.stringify(rs.find((r) => r.status !== 200)))
  assert.equal((await t.pool.query('SELECT count(*)::int n FROM app_user')).rows[0].n, before + 1)
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM tenant_member m JOIN app_user u USING (user_id) WHERE u.display_name LIKE '漆工%'`)).rows[0].n >= 1, true)
})

test('并发：授权被吊销后，进行中的下一次请求立即被拒', async () => {
  const tk = await t.login('mock-revoke-race')
  const uid = (await t.pool.query('SELECT user_id FROM app_user ORDER BY created_at DESC LIMIT 1')).rows[0].user_id
  assert.equal((await t.call('GET', '/v1/me', { token: tk.accessToken })).status, 200)
  await t.pool.query(`UPDATE tenant_member SET status = 'DISABLED' WHERE user_id = $1`, [uid])
  assert.equal((await t.call('GET', '/v1/me', { token: tk.accessToken })).status, 401)
})
