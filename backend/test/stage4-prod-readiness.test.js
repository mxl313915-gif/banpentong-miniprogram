// 第四阶段生产就绪实测（真实 PostgreSQL 16.16 + S3/COS SigV4 私有桶联调 + 微信手机号 PII 加密绑定 + 脱敏导出 + Outbox 异步消费 + G8 预检）
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const { bootApi, IDS } = require('./helpers')
const { loadConfig } = require('../src/config')
const { createApp } = require('../src/app')
const { createObjectStorage } = require('../src/storage/objectStorage')
const { signPhotoUrl } = require('../src/util/signUrl')
const { processOutboxBatch } = require('../src/workers/outboxWorker')
const { runG8Preflight, inspectMiniprogramAppJs } = require('../scripts/g8-preflight')
const authService = require('../src/services/authService')

let api
let owner
let sales
let painter

test.before(async () => {
  api = await bootApi()
  owner = await api.login('mock-owner')
  sales = await api.login('mock-salesperson')
  painter = await api.login('mock-painter')
})
test.after(async () => { await api.close() })
test.beforeEach(async () => { await api.resetData() })

test('私有对象存储 S3/COS/OSS AWS SigV4：上传签名校验 + 短时预签名 302 直链下载', async () => {
  const objects = new Map()
  const s3Server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'PUT') {
      assert.ok((req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 Credential=AKID_TEST/'), '必须携带 AWS SigV4 Authorization 头')
      assert.ok(req.headers['x-amz-content-sha256'], '必须携带 x-amz-content-sha256')
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        objects.set(u.pathname, { body: Buffer.concat(chunks), ct: req.headers['content-type'] })
        res.writeHead(200, { ETag: '"mock-etag"' })
        res.end()
      })
      return
    }
    if (req.method === 'GET') {
      assert.equal(u.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
      assert.ok(/^[0-9a-f]{64}$/.test(u.searchParams.get('X-Amz-Signature') || ''), '必须携带合法 64 位 SigV4 签名')
      const item = objects.get(u.pathname)
      if (!item) { res.writeHead(404); res.end(); return }
      res.writeHead(200, { 'Content-Type': item.ct })
      res.end(item.body)
      return
    }
    res.writeHead(405)
    res.end()
  }).listen(0)

  const s3Endpoint = `http://127.0.0.1:${s3Server.address().port}`
  const s3Storage = createObjectStorage({
    storageDriver: 's3',
    s3: {
      endpoint: s3Endpoint,
      region: 'ap-shanghai',
      bucket: 'bpt-private',
      accessKeyId: 'AKID_TEST',
      secretAccessKey: 'SECRET_TEST_KEY_32_BYTES_MINIMUM!!',
      pathStyle: true,
      signedUrlTtlSeconds: 300
    }
  })
  const appServer = createApp({ db: api.pool, storage: s3Storage }).listen(0)
  const base = `http://127.0.0.1:${appServer.address().port}`

  try {
    const rawBytes = Buffer.from('real-s3-evidence-jpeg-bytes-2026')
    const form = new FormData()
    form.append('file', new Blob([rawBytes], { type: 'image/jpeg' }), 'special.jpg')
    const up = await fetch(`${base}/v1/stores/${IDS.s1}/evidence-photos`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${painter.accessToken}` },
      body: form
    })
    assert.equal(up.status, 200)
    const { photoId } = (await up.json()).data

    // 访问短时签名读路径应返回 302 重定向到 SigV4 预签名私有桶 URL
    const signedPath = signPhotoUrl(photoId, IDS.tenant, 300)
    const redir = await fetch(`${base}${signedPath}`, { redirect: 'manual' })
    assert.equal(redir.status, 302)
    const loc = redir.headers.get('location')
    assert.ok(loc.startsWith(`${s3Endpoint}/bpt-private/`), '302 目标必须指向私有 S3/COS 桶')
    assert.ok(loc.includes('X-Amz-Signature='))

    // 跟随预签名 URL 直链下载原始字节完全一致
    const dl = await fetch(loc)
    assert.equal(dl.status, 200)
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), rawBytes)
  } finally {
    appServer.close()
    s3Server.close()
  }
})

test('生产配置强校验 + 微信手机号授权绑定（PII 加密落库、严禁明文）', async () => {
  // 1. 生产配置强校验：缺密钥 / 密钥过短 / 开 MOCK / 本地落盘 均拒绝启动
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /JWT_SECRET/)
  assert.throws(() => loadConfig({
    NODE_ENV: 'production', JWT_SECRET: 'short', PII_KEY: 'x'.repeat(32),
    DATABASE_URL: 'postgres://u:p@h/db', WX_APPID: 'wx1', WX_SECRET: 'sec'
  }), /32/)
  assert.throws(() => loadConfig({
    NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(32), PII_KEY: 'b'.repeat(32),
    DATABASE_URL: 'postgres://u:p@h/db', WX_APPID: 'wx1', WX_SECRET: 'sec', MOCK_WX_LOGIN: 'true'
  }), /MOCK_WX_LOGIN/)
  assert.throws(() => loadConfig({
    NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(32), PII_KEY: 'b'.repeat(32),
    DATABASE_URL: 'postgres://u:p@h/db', WX_APPID: 'wx1', WX_SECRET: 'sec', STORAGE_DRIVER: 'local'
  }), /STORAGE_DRIVER=s3/)

  // 完整生产配置通过
  const prodCfg = loadConfig({
    NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(32), PII_KEY: 'b'.repeat(32),
    DATABASE_URL: 'postgres://u:p@h/db', WX_APPID: 'wx1', WX_SECRET: 'sec',
    STORAGE_DRIVER: 's3', S3_ENDPOINT: 'https://cos.ap-shanghai.myqcloud.com',
    S3_BUCKET: 'bpt', S3_ACCESS_KEY_ID: 'ak', S3_SECRET_ACCESS_KEY: 'sk'
  })
  assert.equal(prodCfg.isProd, true)
  assert.equal(prodCfg.mockWxLogin, false)

  // 2. 微信手机号授权联调（模拟真实微信 cgi-bin/token + getuserphonenumber）
  const wxMock = http.createServer((req, res) => {
    if (req.url.startsWith('/cgi-bin/token')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'wx-tok-live-1', expires_in: 7200 }))
      return
    }
    if (req.url.startsWith('/wxa/business/getuserphonenumber')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ errcode: 0, phone_info: { purePhoneNumber: '13800138888' } }))
      return
    }
    res.writeHead(404); res.end()
  }).listen(0)

  const prevEnv = { a: process.env.WX_APPID, s: process.env.WX_SECRET, b: process.env.WX_API_BASE }
  process.env.WX_APPID = 'wx_test_id'
  process.env.WX_SECRET = 'wx_test_secret'
  process.env.WX_API_BASE = `http://127.0.0.1:${wxMock.address().port}`
  authService._resetWxTokenCache()

  try {
    const bind = await api.call('POST', '/v1/auth/wx-phone', {
      token: painter.accessToken,
      body: { phoneCode: 'real-wx-phone-code-001' }
    })
    assert.equal(bind.status, 200)
    assert.equal(bind.json.data.phoneMasked, '138****8888')

    const me = await api.call('GET', '/v1/me', { token: painter.accessToken })
    assert.equal(me.json.data.phoneMasked, '138****8888')

    // 数据库验证：存哈希与密文，绝无明文手机号
    const row = (await api.pool.query('SELECT phone_hash, phone_cipher, phone_masked FROM app_user WHERE user_id = $1', [me.json.data.userId])).rows[0]
    assert.ok(row.phone_hash && row.phone_hash.length === 32)
    assert.ok(row.phone_cipher && !row.phone_cipher.toString('utf8').includes('13800138888'))
    assert.equal(row.phone_masked, '138****8888')
  } finally {
    process.env.WX_APPID = prevEnv.a || ''
    process.env.WX_SECRET = prevEnv.s || ''
    process.env.WX_API_BASE = prevEnv.b || ''
    if (!prevEnv.a) delete process.env.WX_APPID
    if (!prevEnv.s) delete process.env.WX_SECRET
    if (!prevEnv.b) delete process.env.WX_API_BASE
    wxMock.close()
  }
})

test('审计化脱敏数据导出：角色权限隔离、PII 默认脱敏、仅老板附原因可导明文、export_job 不可篡改', async () => {
  await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'exp-rec-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京A99888' },
      completedDate: '2026-12-10',
      partIds: [api.parts['p-01']]
    }
  })

  // 漆工严禁导出结算/清单/对账（403），且严禁导出未脱敏明文（403）
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/exports`, {
    token: painter.accessToken, body: { exportType: 'SETTLEMENT' }
  })).status, 403)
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/exports`, {
    token: painter.accessToken, body: { exportType: 'WORK_RECORDS', maskPii: false, reason: '想看明文' }
  })).status, 403)

  // 漆工脱敏导出本人施工记录 → CSV 中车牌脱敏为 京A***88，不含明文
  const pExp = await api.call('POST', `/v1/stores/${IDS.s1}/exports`, {
    token: painter.accessToken, body: { exportType: 'WORK_RECORDS', workMonth: '2026-12', format: 'CSV' }
  })
  assert.equal(pExp.status, 201)
  assert.equal(pExp.json.data.maskPii, true)
  assert.ok(pExp.json.data.content.includes('京A***88'))
  assert.ok(!pExp.json.data.content.includes('京A99888'))

  // 老板导出未脱敏明文未填原因 → 422；填写原因 → 201 含明文与 SHA-256 留痕
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/exports`, {
    token: owner.accessToken, body: { exportType: 'WORK_RECORDS', maskPii: false }
  })).status, 422)

  const oExp = await api.call('POST', `/v1/stores/${IDS.s1}/exports`, {
    token: owner.accessToken,
    body: { exportType: 'WORK_RECORDS', workMonth: '2026-12', maskPii: false, reason: '月底与4S财务核对原车牌' }
  })
  assert.equal(oExp.status, 201)
  assert.ok(oExp.json.data.content.includes('京A99888'))
  assert.equal(oExp.json.data.sha256.length, 64)

  // export_job 不可删改（触发器 23001）
  await assert.rejects(
    () => api.pool.query(`DELETE FROM export_job WHERE export_id = $1`, [oExp.json.data.exportId]),
    (e) => e.code === '23001'
  )

  const hist = await api.call('GET', `/v1/stores/${IDS.s1}/exports`, { token: owner.accessToken })
  assert.equal(hist.status, 200)
  assert.equal(hist.json.data.items.length, 2)
})

test('Outbox 异步消费者（SKIP LOCKED / 失败退避 / 死信重试）+ G8 发布门禁自动化预检', async () => {
  // 触发产生 1 条 Outbox 事件
  await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'outbox-rec-001', storeId: IDS.s1,
      vehicle: { licensePlate: '京E55555' }, completedDate: '2026-12-10',
      partIds: [api.parts['p-01']]
    }
  })

  // 1. 模拟失败投递（maxAttempts=2，0 秒退避）→ 第 1 次重试，第 2 次转死信 FAILED
  const failDispatch = async () => { throw new Error('downstream timeout') }
  const s1 = await processOutboxBatch(api.pool, { maxAttempts: 2, dispatch: failDispatch, backoffSecondsFn: () => 0 })
  assert.equal(s1.retried, 1)
  const s2 = await processOutboxBatch(api.pool, { maxAttempts: 2, dispatch: failDispatch, backoffSecondsFn: () => 0 })
  assert.equal(s2.failed, 1)

  // 漆工无权看运维 Outbox（403）；老板可查看死信并一键重入队
  assert.equal((await api.call('GET', '/v1/ops/outbox', { token: painter.accessToken })).status, 403)
  const opsBefore = (await api.call('GET', '/v1/ops/outbox?status=FAILED', { token: owner.accessToken })).json.data
  assert.equal(opsBefore.summary.failed, 1)

  const reqRes = await api.call('POST', '/v1/ops/outbox/retry-failed', { token: owner.accessToken })
  assert.equal(reqRes.status, 200)
  assert.equal(reqRes.json.data.requeued, 1)

  // 2. 模拟真实 HTTP Webhook 消费成功 → 状态转为 SENT
  const delivered = []
  const hookServer = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      delivered.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200); res.end('ok')
    })
  }).listen(0)

  try {
    const { createDefaultDispatcher } = require('../src/workers/outboxWorker')
    const hookDispatch = createDefaultDispatcher({ outbox: { webhookUrl: `http://127.0.0.1:${hookServer.address().port}/hook` } })
    const s3 = await processOutboxBatch(api.pool, { dispatch: hookDispatch })
    assert.equal(s3.sent, 1)
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].topic, 'work_record.created')
  } finally {
    hookServer.close()
  }

  // 3. 执行 G8 自动化预检脚本（开发态）：全部工程检查 PASS，治理签核如实标 PENDING_OWNER_SIGNOFF
  const g8 = await runG8Preflight({ db: api.pool, env: { NODE_ENV: 'development' }, strict: false })
  assert.equal(g8.engineeringChecksPassed, true)
  assert.equal(g8.checks.find((c) => c.code === 'G8-DB-01').status, 'PASS')
  assert.equal(g8.checks.find((c) => c.code === 'G8-DB-02').status, 'PASS')
  assert.equal(g8.checks.find((c) => c.code === 'G8-DB-03').status, 'PASS')
  assert.equal(g8.checks.find((c) => c.code === 'G8-OPS-01').status, 'PASS')
  assert.equal(g8.checks.find((c) => c.code === 'G8-GOV-01').status, 'PENDING_OWNER_SIGNOFF')
})

test('微信云托管双通道：小程序 request.js 切 cloudrun 模式（callContainer + JSON base64 上传 + 401 静默刷新）', async () => {
  const path = require('path')
  const store = {}
  const prevApp = global.getApp
  const prevWx = global.wx
  const prevPages = global.getCurrentPages

  const fakeBase64 = Buffer.from('cloudrun-jpeg-photo-bytes-2026').toString('base64')
  const seenServices = []

  global.getApp = () => ({
    globalData: {
      transport: 'cloudrun',
      cloudEnvId: 'prod-demo-env',
      cloudServiceName: 'bpt-api',
      tokenStorageKey: 'bpt_access_token'
    }
  })
  global.getCurrentPages = () => [{ route: 'pages/work-register/work-register' }]
  global.wx = {
    getStorageSync: (k) => store[k] || '',
    setStorageSync: (k, v) => { store[k] = v },
    removeStorageSync: (k) => { delete store[k] },
    reLaunch: () => {},
    getFileSystemManager: () => ({
      readFile: ({ success }) => success({ data: fakeBase64 })
    }),
    cloud: {
      callContainer: ({ config, path: reqPath, method, data, header, success, fail }) => {
        assert.equal(config.env, 'prod-demo-env')
        seenServices.push(header['X-WX-SERVICE'])
        fetch(`${api.base}${reqPath}`, {
          method,
          headers: header,
          body: data !== undefined ? JSON.stringify(data) : undefined
        })
          .then(async (r) => ({ statusCode: r.status, data: await r.json() }))
          .then(success, fail)
      }
    }
  }

  const reqModPath = path.resolve(__dirname, '..', '..', 'miniprogram', 'utils', 'request.js')
  delete require.cache[reqModPath]
  const mpReq = require(reqModPath)

  try {
    assert.equal(mpReq.isCloudRun(), true)
    // 1. 通过云托管专线登录
    const loginRes = await mpReq.post('/v1/auth/wx-login', { code: 'mock-painter' })
    mpReq.setTokens(loginRes.data)
    // 2. GET 带查询参数自动拼入 path
    const partsRes = await mpReq.get(`/v1/stores/${IDS.s1}/work-record/parts`, { effectiveDate: '2026-12-10' })
    assert.equal(partsRes.data.items.length, 14)
    // 3. 通过云托管 JSON base64 上传照片
    const upRes = await mpReq.upload({ url: `/v1/stores/${IDS.s1}/evidence-photos`, filePath: '/tmp/test.jpg' })
    assert.ok(upRes.data.photoId, '云托管 JSON base64 上传应返回 photoId')
    assert.ok(seenServices.every((s) => s === 'bpt-api'))
  } finally {
    delete require.cache[reqModPath]
    global.getApp = prevApp
    global.wx = prevWx
    global.getCurrentPages = prevPages
  }
})

test('云托管零 SQL 上云：空库一次性创世老板激活（BOOTSTRAP_INVITE_CODE + 自动预置 14 部件 + 激活后自动失效）', async () => {
  const { bootDb } = require('./helpers')
  const { startEmbedded } = require('../src/db/embedded')
  const { createPool, migrate } = require('../src/db')
  const emb = await startEmbedded({})
  const emptyPool = createPool(emb.url)
  const prevCode = process.env.BOOTSTRAP_INVITE_CODE
  const prevTenantName = process.env.BOOTSTRAP_TENANT_NAME
  process.env.BOOTSTRAP_INVITE_CODE = 'BPT2026BOSS'
  process.env.BOOTSTRAP_TENANT_NAME = '云托管测试钣喷中心'

  try {
    await migrate(emptyPool) // 注意：不跑 dev_seed.sql，模拟全新空生产库！
    const srv = createApp({ db: emptyPool }).listen(0)
    const base = `http://127.0.0.1:${srv.address().port}`
    try {
      // 1. 老板首次用 BOOTSTRAP_INVITE_CODE 登录 → 自动建租户 + DEALER_OWNER + 14 项标准部件
      const r1 = await fetch(`${base}/v1/auth/wx-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'mock-first-boss', inviteCode: 'BPT2026BOSS' })
      })
      assert.equal(r1.status, 200)
      const tok = (await r1.json()).data.accessToken

      const me = await (await fetch(`${base}/v1/me`, { headers: { Authorization: `Bearer ${tok}` } })).json()
      assert.deepEqual(me.data.roles, ['DEALER_OWNER'])

      const parts = await (await fetch(`${base}/v1/parts`, { headers: { Authorization: `Bearer ${tok}` } })).json()
      assert.equal(parts.data.items.length, 14)

      // 2. 第二人再次尝试用同一 BOOTSTRAP_INVITE_CODE → 已有租户，自动永久失效（返回 404 INVITATION_INVALID）
      const r2 = await fetch(`${base}/v1/auth/wx-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'mock-second-attacker', inviteCode: 'BPT2026BOSS' })
      })
      assert.equal(r2.status, 404)
    } finally {
      srv.close()
    }
  } finally {
    if (prevCode === undefined) delete process.env.BOOTSTRAP_INVITE_CODE
    else process.env.BOOTSTRAP_INVITE_CODE = prevCode
    if (prevTenantName === undefined) delete process.env.BOOTSTRAP_TENANT_NAME
    else process.env.BOOTSTRAP_TENANT_NAME = prevTenantName
    await emptyPool.end()
    await emb.stop()
  }
})

test('G8-MP-01 注释防误判：注释里含 devMock: false 时绝不可误判为通过，真切生产配置时正常通过', async () => {
  // 1. 复现真实场景：注释里写了 devMock: false，实际代码仍是 devMock: true
  const mockedWithComment = `
    App({
      globalData: {
        transport: 'http',
        apiBaseUrl: 'https://example.sh.run.tcloudbase.com',
        // 上线前请将 transport 切回 'cloudrun' 且 devMock: false
        /* devMock: false */
        devMock: true
      }
    })
  `
  const r1 = inspectMiniprogramAppJs(mockedWithComment)
  assert.equal(r1.devMockFalse, false, '注释中的 devMock: false 不得触发假阳性')
  assert.equal(r1.passed, false)

  // 严格模式下 G8-MP-01 必须为 FAIL
  const g8Strict = await runG8Preflight({
    db: api.pool,
    env: { NODE_ENV: 'production' },
    strict: true,
    mpAppJsSource: mockedWithComment
  })
  assert.equal(g8Strict.checks.find((c) => c.code === 'G8-MP-01').status, 'FAIL')

  // 2. 合法 HTTPS 生产配置（注意保留字符串里的 https:// 不被注释剥离破坏）
  const httpsProd = `
    App({
      globalData: {
        transport: 'http',
        apiBaseUrl: 'https://api.banpentong.com', // 生产备案域名
        devMock: false
      }
    })
  `
  const r2 = inspectMiniprogramAppJs(httpsProd)
  assert.equal(r2.devMockFalse, true)
  assert.equal(r2.mpHttps, true)
  assert.equal(r2.passed, true)

  // 3. 合法微信云托管生产配置
  const cloudProd = `
    App({
      globalData: {
        transport: 'cloudrun',
        cloudEnvId: 'prod-abc123',
        devMock: false
      }
    })
  `
  const r3 = inspectMiniprogramAppJs(cloudProd)
  assert.equal(r3.devMockFalse, true)
  assert.equal(r3.mpCloudRun, true)
  assert.equal(r3.passed, true)
})

test('租户自定义部件库全生命周期：仅老板可增改/重名拦截/标准部件保护/新规则6位精度/软停用后历史记录仍完整可读', async () => {
  // 1. 漆工与业务员严禁新增或修改部件库（403）
  assert.equal((await api.call('POST', '/v1/parts', {
    token: painter.accessToken, body: { name: '前轮眉', categoryName: '侧面' }
  })).status, 403)
  assert.equal((await api.call('POST', '/v1/parts', {
    token: sales.accessToken, body: { name: '前轮眉', categoryName: '侧面' }
  })).status, 403)

  // 2. 老板新增自定义部件成功；同名重复拦截（409）；系统标准部件严禁改停（403）
  const created = await api.call('POST', '/v1/parts', {
    token: owner.accessToken,
    body: { name: '前轮眉', categoryName: '侧面' }
  })
  assert.equal(created.status, 201)
  const customPart = created.json.data
  assert.equal(customPart.name, '前轮眉')
  assert.equal(customPart.categoryName, '侧面')
  assert.equal(customPart.status, 'ACTIVE')
  assert.equal(customPart.isCustom, true)

  assert.equal((await api.call('POST', '/v1/parts', {
    token: owner.accessToken, body: { name: '前轮眉', categoryName: '其他部件' }
  })).status, 409)

  assert.equal((await api.call('PATCH', `/v1/parts/${api.parts['p-01']}`, {
    token: owner.accessToken, body: { status: 'INACTIVE' }
  })).status, 403)

  // 3. 老板将自定义部件纳入新合同规则版本（支持自定义项目名、条款号、参考单价、6位精度）
  const pub = await api.call('POST', `/v1/stores/${IDS.s1}/contract-rules`, {
    token: owner.accessToken,
    body: {
      projectCode: 'PAINT',
      projectName: '大包喷漆',
      clauseNo: '第3.2条',
      unitPrice: '280',
      validFrom: '2026-12-01',
      changeReason: '新增前轮眉自定义计件并调整项目名',
      allowRetroactiveTruncate: true,
      mappings: [
        { partId: api.parts['p-01'], panelCount: '1.000000', isSpecial: false },
        { partId: customPart.id, panelCount: '0.333333', isSpecial: false }
      ]
    }
  })
  assert.equal(pub.status, 201)
  assert.equal(pub.json.data.projectName, '大包喷漆')

  // 4. 漆工拉取该门店部件列表可见新自定义部件，并按 6 位精度提交施工记录
  const wrParts = await api.call('GET', `/v1/stores/${IDS.s1}/work-record/parts?effectiveDate=2026-12-10`, {
    token: painter.accessToken
  })
  assert.equal(wrParts.status, 200)
  const foundCustom = wrParts.json.data.items.find((p) => p.id === customPart.id)
  assert.ok(foundCustom, '漆工部件列表应包含新建自定义部件')
  assert.equal(foundCustom.panelCount, '0.333333')

  const wrRes = await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'custom-part-wr-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京C66889' },
      completedDate: '2026-12-10',
      partIds: [api.parts['p-01'], customPart.id]
    }
  })
  assert.equal(wrRes.status, 201)
  assert.equal(wrRes.json.data.panelCount, '1.333333')
  const recordId = wrRes.json.data.id

  // 5. 老板软停用该自定义部件（PRD §6.2 仅停用、不可物理删除）
  const dis = await api.call('PATCH', `/v1/parts/${customPart.id}`, {
    token: owner.accessToken,
    body: { status: 'INACTIVE', reason: '新车型不再单独拆项' }
  })
  assert.equal(dis.status, 200)
  assert.equal(dis.json.data.status, 'INACTIVE')

  // 默认 /v1/parts 与漆工登记目录不再展示已停用部件；老板传 includeInactive=true 可见并可重新启用
  const activeOnly = await api.call('GET', '/v1/parts', { token: owner.accessToken })
  assert.ok(!activeOnly.json.data.items.some((p) => p.id === customPart.id))
  const withInactive = await api.call('GET', '/v1/parts?includeInactive=true', { token: owner.accessToken })
  const inactiveItem = withInactive.json.data.items.find((p) => p.id === customPart.id)
  assert.ok(inactiveItem && inactiveItem.status === 'INACTIVE')

  const wrPartsAfter = await api.call('GET', `/v1/stores/${IDS.s1}/work-record/parts?effectiveDate=2026-12-10`, {
    token: painter.accessToken
  })
  assert.ok(!wrPartsAfter.json.data.items.some((p) => p.id === customPart.id))

  // 历史作业记录仍然完整可读且保留部件名与 6 位板块数
  const histRec = await api.call('GET', `/v1/work-records/${recordId}`, { token: owner.accessToken })
  assert.equal(histRec.status, 200)
  assert.equal(histRec.json.data.panelCount, '1.333333')
  assert.ok(histRec.json.data.parts.some((it) => it.partId === customPart.id && it.name === '前轮眉'))

  // 审计日志完整留痕
  const aud = await api.pool.query(
    `SELECT action FROM audit_log WHERE object_type = 'part' AND object_id = $1 ORDER BY occurred_at, log_id`,
    [customPart.id])
  assert.deepEqual(aud.rows.map((r) => r.action), ['PART_CREATE', 'PART_DISABLE'])
})

test('平台开发者只读脱敏运营看板：普通老板/员工 403 拦截、无任何 PII 明文泄露、云托管 mock 登录不被 x-wx-openid 劫持', async () => {
  // 1. 普通老板 / 业务员 / 漆工全部无权访问（isPlatformAdmin=false + 403）
  for (const acc of [owner, sales, painter]) {
    const me = await api.call('GET', '/v1/me', { token: acc.accessToken })
    assert.equal(me.json.data.isPlatformAdmin, false)
    const denied = await api.call('GET', '/v1/platform/usage', { token: acc.accessToken })
    assert.equal(denied.status, 403)
  }

  // 2. 写入 1 条含敏感车牌的施工记录，验证看板统计准确且绝不泄露车牌明文
  await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'plat-usage-wr-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京A77889' },
      completedDate: '2026-12-10',
      partIds: [api.parts['p-01']]
    }
  })

  // 3. 模拟微信云托管注入 x-wx-openid 时，体验态传 code='mock-platform-admin' 仍优先走 mock 身份
  const prevTrust = process.env.TRUST_WX_CLOUDRUN_OPENID
  process.env.TRUST_WX_CLOUDRUN_OPENID = 'true'
  let devToken
  try {
    const r = await fetch(`${api.base}/v1/auth/wx-login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-wx-openid': 'oRealWeChatUserShouldNotHijackMockInTrial'
      },
      body: JSON.stringify({ code: 'mock-platform-admin' })
    })
    assert.equal(r.status, 200)
    devToken = (await r.json()).data.accessToken
  } finally {
    if (prevTrust === undefined) delete process.env.TRUST_WX_CLOUDRUN_OPENID
    else process.env.TRUST_WX_CLOUDRUN_OPENID = prevTrust
  }

  const devMe = await api.call('GET', '/v1/me', { token: devToken })
  assert.equal(devMe.status, 200)
  assert.equal(devMe.json.data.isPlatformAdmin, true)

  const usageRes = await api.call('GET', '/v1/platform/usage', { token: devToken })
  assert.equal(usageRes.status, 200)
  const usage = usageRes.json.data
  assert.equal(usage.piiFree, true)
  assert.ok(usage.summary.totalTenants >= 1)
  assert.equal(usage.summary.totalWorkRecords, 1)
  assert.equal(usage.summary.workRecords7d, 1)
  assert.equal(usage.tenants[0].activeStatus, 'ACTIVE_7D')
  assert.equal(usage.tenants[0].featureUsage.hasWorkRecords, true)
  assert.ok(!JSON.stringify(usage).includes('京A77889'), '平台运营看板严禁包含车牌明文')

  // 4. 审计日志记录 PLATFORM_USAGE_VIEW
  const aud = await api.pool.query(`SELECT action FROM audit_log WHERE action = 'PLATFORM_USAGE_VIEW'`)
  assert.equal(aud.rowCount, 1)
})

test('云托管真机 P0 专项：大图(>300KB)分片与整包上传、PATCH 自动降级 X-HTTP-Method-Override、照片 format=base64 回读', async () => {
  const path = require('path')
  const crypto = require('crypto')
  const store = {}
  const prevApp = global.getApp
  const prevWx = global.wx
  const prevPages = global.getCurrentPages

  // 构造 320KB 图片（> 旧 256KB 全局 JSON 限制，也 > 60KB 分片阈值，自动触发多片上传！）
  const bigBytes = crypto.randomBytes(320 * 1024)
  const bigBase64 = bigBytes.toString('base64')
  const expectedSha = crypto.createHash('sha256').update(bigBytes).digest('hex')

  const seenMethods = []
  const seenOverrides = []
  const chunkCalls = []
  const writtenFiles = {}

  global.getApp = () => ({
    globalData: {
      transport: 'cloudrun',
      cloudEnvId: 'prod-demo-env',
      cloudServiceName: 'bpt-api',
      apiBaseUrl: 'http://127.0.0.1:3000',
      tokenStorageKey: 'bpt_access_token'
    }
  })
  global.getCurrentPages = () => [{ route: 'pages/work-register/work-register' }]
  global.wx = {
    env: { USER_DATA_PATH: '/wxuser' },
    getStorageSync: (k) => store[k] || '',
    setStorageSync: (k, v) => { store[k] = v },
    removeStorageSync: (k) => { delete store[k] },
    reLaunch: () => {},
    getFileSystemManager: () => ({
      readFile: ({ success }) => success({ data: bigBase64 }),
      writeFile: ({ filePath, data, success }) => { writtenFiles[filePath] = data; success() }
    }),
    cloud: {
      callContainer: ({ path: reqPath, method, data, header, timeout, success, fail }) => {
        assert.ok(timeout <= 15000, 'callContainer timeout 不得超过 15000ms')
        assert.notEqual(method, 'PATCH', 'callContainer 不得直接发 PATCH')
        seenMethods.push(method)
        if (header['X-HTTP-Method-Override']) seenOverrides.push(header['X-HTTP-Method-Override'])
        if (data && data.totalChunks) chunkCalls.push(data.chunkIndex)
        fetch(`${api.base}${reqPath}`, {
          method,
          headers: header,
          body: data !== undefined ? JSON.stringify(data) : undefined
        })
          .then(async (r) => ({ statusCode: r.status, data: await r.json() }))
          .then(success, fail)
      }
    }
  }

  const reqModPath = path.resolve(__dirname, '..', '..', 'miniprogram', 'utils', 'request.js')
  delete require.cache[reqModPath]
  const mpReq = require(reqModPath)

  try {
    // 1. 老板登录
    const loginRes = await mpReq.post('/v1/auth/wx-login', { code: 'mock-owner' })
    mpReq.setTokens(loginRes.data)

    // 2. PATCH 自动转 POST + X-HTTP-Method-Override: PATCH（创建并停用自定义部件）
    const cp = await mpReq.post('/v1/parts', { name: '云托管PATCH测试件', categoryName: '侧面' })
    const patched = await mpReq.patch(`/v1/parts/${cp.data.id}`, { status: 'INACTIVE' })
    assert.equal(patched.data.status, 'INACTIVE')
    assert.ok(seenOverrides.includes('PATCH'), '必须发送 X-HTTP-Method-Override: PATCH')

    // 3. 320KB 大图通过 cloudrun 分片上传成功且 SHA-256 逐字节一致
    const up = await mpReq.upload({ url: `/v1/stores/${IDS.s1}/evidence-photos`, filePath: '/tmp/big.jpg' })
    assert.ok(up.data.photoId)
    assert.equal(up.data.sha256, expectedSha, '分片重组后的照片 SHA-256 必须与原图逐字节一致')
    assert.ok(chunkCalls.length >= 6, '320KB Base64 应自动拆为多片上传')

    // 4. 整包 >300KB JSON base64 直传也不应被 256KB 全局限制拦截
    const directRes = await fetch(`${api.base}/v1/stores/${IDS.s1}/evidence-photos`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${loginRes.data.accessToken}`
      },
      body: JSON.stringify({ fileBase64: bigBase64, mimeType: 'image/jpeg' })
    })
    assert.equal(directRes.status, 200)
    assert.equal((await directRes.json()).data.sha256, expectedSha)

    // 5. cloudrun 模式下通过 resolvePhotoDisplayUrl 拉取 base64 并落盘本地路径（绝不拼 127.0.0.1）
    const signedPath = signPhotoUrl(up.data.photoId, IDS.tenant, 300)
    const displayPath = await mpReq.resolvePhotoDisplayUrl(signedPath, up.data.photoId)
    assert.ok(displayPath.startsWith('/wxuser/bpt_img_'), '应返回小程序本地可读路径而非 127.0.0.1')
    assert.equal(writtenFiles[displayPath], bigBase64)
  } finally {
    delete require.cache[reqModPath]
    global.getApp = prevApp
    global.wx = prevWx
    global.getCurrentPages = prevPages
  }
})

test('M16 多老板独立开户：白名单签发老板开通码 + 真实微信 0 数据租户激活 + 严格跨租户隔离 + 撤销/复用防呆', async () => {
  const prevTrust = process.env.TRUST_WX_CLOUDRUN_OPENID
  process.env.TRUST_WX_CLOUDRUN_OPENID = 'true'
  try {
    const demoOwnerTok = owner.accessToken
    const adminTok = (await api.login('mock-platform-admin')).accessToken

    // 1. 普通老板禁止访问签发/查询老板开通码接口
    const denyList = await api.call('GET', '/v1/platform/onboarding-codes', { token: demoOwnerTok })
    assert.equal(denyList.status, 403)
    const denyCreate = await api.call('POST', '/v1/platform/onboarding-codes', {
      token: demoOwnerTok,
      body: { tenantName: '越权店' }
    })
    assert.equal(denyCreate.status, 403)

    // 2. 平台开发者签发两个老板开通码，并撤销第二个
    const c1 = await api.call('POST', '/v1/platform/onboarding-codes', {
      token: adminTok,
      body: { tenantName: '张总独立钣喷中心', ownerName: '张老板', note: '郑州实测', expiresInDays: 30 }
    })
    assert.equal(c1.status, 201)
    assert.match(c1.json.data.onboardingCode, /^OB[A-Z0-9]{6}$/)
    assert.equal(c1.json.data.status, 'ACTIVE')

    const c2 = await api.call('POST', '/v1/platform/onboarding-codes', {
      token: adminTok,
      body: { tenantName: '李总撤销测试店', ownerName: '李老板' }
    })
    assert.equal(c2.status, 201)
    const rev = await api.call('POST', `/v1/platform/onboarding-codes/${c2.json.data.onboardingId}/revoke`, {
      token: adminTok,
      body: {}
    })
    assert.equal(rev.status, 200)
    assert.equal(rev.json.data.status, 'REVOKED')

    // 被撤销的码不可用于开通
    const revLogin = await fetch(`${api.base}/v1/auth/wx-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-wx-openid': 'wx-real-boss-b' },
      body: JSON.stringify({ code: 'unused-wx-code', inviteCode: c2.json.data.onboardingCode })
    })
    assert.equal(revLogin.status, 409)
    assert.equal((await revLogin.json()).code, 'ONBOARDING_CODE_REVOKED')

    // 未开通的真实微信不填开通码登录应被拦截并提示清晰原因
    const unregLogin = await fetch(`${api.base}/v1/auth/wx-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-wx-openid': 'wx-real-boss-unregistered' },
      body: JSON.stringify({ code: 'unused-wx-code' })
    })
    assert.equal(unregLogin.status, 403)
    assert.equal((await unregLogin.json()).code, 'ACCOUNT_NOT_ENROLLED')

    // 3. 张老板凭真实微信 + 开通码激活全新独立租户（0 数据、0 门店）
    const bossALogin = await fetch(`${api.base}/v1/auth/wx-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-wx-openid': 'wx-real-boss-a' },
      body: JSON.stringify({ code: 'unused-wx-code', inviteCode: c1.json.data.onboardingCode })
    })
    assert.equal(bossALogin.status, 200)
    const bossATok = (await bossALogin.json()).data.accessToken

    const meA = await api.call('GET', '/v1/me', { token: bossATok })
    assert.equal(meA.status, 200)
    assert.equal(meA.json.data.tenantName, '张总独立钣喷中心')
    assert.equal(meA.json.data.name, '张老板')
    assert.deepEqual(meA.json.data.roles, ['DEALER_OWNER'])
    assert.equal(meA.json.data.stores.length, 0)
    assert.equal(meA.json.data.isPlatformAdmin, false)

    // 首页概况彻底干净为 0.00，不含任何演示租户数据
    const dashA = await api.call('GET', '/v1/dashboard?month=2026-12', { token: bossATok })
    assert.equal(dashA.status, 200)
    assert.equal(dashA.json.data.formalPanelTotal, '0.000000')
    assert.equal(dashA.json.data.totalRecords, 0)
    assert.equal(dashA.json.data.publishedManifestTotal, '0.000000')

    // 4. 张老板后续再次登录无需再填开通码
    const bossAReLogin = await fetch(`${api.base}/v1/auth/wx-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-wx-openid': 'wx-real-boss-a' },
      body: JSON.stringify({ code: 'unused-wx-code' })
    })
    assert.equal(bossAReLogin.status, 200)

    // 5. 同一个开通码不能被第二人重复使用，也不能再被撤销
    const reuseRes = await fetch(`${api.base}/v1/auth/wx-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-wx-openid': 'wx-real-boss-c' },
      body: JSON.stringify({ code: 'unused-wx-code', inviteCode: c1.json.data.onboardingCode })
    })
    assert.equal(reuseRes.status, 409)
    assert.equal((await reuseRes.json()).code, 'ONBOARDING_CODE_USED')

    const revUsed = await api.call('POST', `/v1/platform/onboarding-codes/${c1.json.data.onboardingId}/revoke`, {
      token: adminTok,
      body: {}
    })
    assert.equal(revUsed.status, 409)

    // 6. 张老板新建自己的门店并与公共演示老板彻底隔离
    const stA = await api.call('POST', '/v1/stores', {
      token: bossATok,
      body: { name: '张总专属丰田4S', cooperationMode: 'BIG_PACKAGE' }
    })
    assert.equal(stA.status, 201)
    const demoStores = await api.call('GET', '/v1/stores', { token: demoOwnerTok })
    assert.equal(demoStores.json.data.items.some((s) => s.name === '张总专属丰田4S'), false, '演示老板绝不可看到张总门店')
    const bossAStores = await api.call('GET', '/v1/stores', { token: bossATok })
    assert.equal(bossAStores.json.data.items.length, 1)
    assert.equal(bossAStores.json.data.items[0].name, '张总专属丰田4S')

    // 7. 开发者看板分别统计演示租户与张总独立租户，且已用码状态更新为 USED
    const usage = await api.call('GET', '/v1/platform/usage', { token: adminTok })
    assert.equal(usage.status, 200)
    const zhangTenant = usage.json.data.tenants.find((t) => t.tenantName === '张总独立钣喷中心')
    assert.ok(zhangTenant, '开发者看板应能独立查看张总租户')
    assert.equal(zhangTenant.storeCount, 1)
    assert.equal(zhangTenant.workRecordsTotal, 0)

    const listCodes = await api.call('GET', '/v1/platform/onboarding-codes', { token: adminTok })
    assert.equal(listCodes.status, 200)
    const usedRow = listCodes.json.data.items.find((x) => x.onboardingId === c1.json.data.onboardingId)
    assert.equal(usedRow.status, 'USED')
    assert.equal(usedRow.createdTenantId, zhangTenant.tenantId)
  } finally {
    if (prevTrust === undefined) delete process.env.TRUST_WX_CLOUDRUN_OPENID
    else process.env.TRUST_WX_CLOUDRUN_OPENID = prevTrust
  }
})



