const crypto = require('crypto')
const jwt = require('jsonwebtoken')
const config = require('../config')
const { E, AppError } = require('../errors')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')
const pii = require('../util/pii')

const sha256 = (s) => crypto.createHash('sha256').update(s).digest()
let wxTokenCache = { token: null, expiresAt: 0 }

function getPlatformAdminHashSet() {
  const raw = process.env.PLATFORM_ADMIN_OPENIDS != null
    ? String(process.env.PLATFORM_ADMIN_OPENIDS)
    : (config.platformAdminOpenids || []).join(',')
  const entries = raw.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean)
  const set = new Set()
  for (const item of entries) {
    if (/^sha256:[0-9a-f]{64}$/i.test(item)) {
      set.add(item.slice(7).toLowerCase())
    } else if (item.startsWith('mock-')) {
      set.add(sha256(`mock:${item}`).toString('hex'))
      set.add(sha256(item).toString('hex'))
    } else {
      set.add(sha256(item).toString('hex'))
    }
  }
  const mockOn = process.env.MOCK_WX_LOGIN != null
    ? process.env.MOCK_WX_LOGIN === 'true'
    : config.mockWxLogin
  if (!config.isProd && mockOn) {
    set.add(sha256('mock:mock-platform-admin').toString('hex'))
  }
  return set
}

function isPlatformAdminOpenidHash(hashBuf) {
  if (!hashBuf) return false
  const hex = Buffer.isBuffer(hashBuf) ? hashBuf.toString('hex') : String(hashBuf).toLowerCase()
  return getPlatformAdminHashSet().has(hex)
}

// ---------- 用户上下文（每次请求从库读取：撤权/停用立即生效） ----------
async function loadUserContext(db, userId, tenantId) {
  if (!isUuid(userId) || !isUuid(tenantId)) return null
  const u = await db.query('SELECT user_id, display_name, status, phone_masked, wx_openid_hash FROM app_user WHERE user_id = $1', [userId])
  if (!u.rowCount || u.rows[0].status !== 'ACTIVE') return null
  const t = await db.query('SELECT name FROM tenant WHERE tenant_id = $1', [tenantId])
  const roles = await db.query(
    `SELECT role FROM tenant_member WHERE tenant_id = $1 AND user_id = $2 AND status = 'ACTIVE'`, [tenantId, userId])
  if (!roles.rowCount) return null
  const stores = await db.query(
    `SELECT DISTINCT s.store_id, s.name
       FROM permission_grant g JOIN store s ON s.tenant_id = g.tenant_id AND s.store_id = g.store_id
      WHERE g.tenant_id = $1 AND g.user_id = $2 AND g.revoked_at IS NULL
        AND g.valid_during @> CURRENT_DATE AND s.status = 'ACTIVE'
      ORDER BY s.store_id`, [tenantId, userId])
  const hashHex = u.rows[0].wx_openid_hash
    ? (Buffer.isBuffer(u.rows[0].wx_openid_hash) ? u.rows[0].wx_openid_hash.toString('hex') : String(u.rows[0].wx_openid_hash).toLowerCase())
    : null
  return {
    userId,
    tenantId,
    tenantName: t.rowCount ? t.rows[0].name : '',
    name: u.rows[0].display_name,
    phoneMasked: u.rows[0].phone_masked || null,
    accountKey: hashHex ? `sha256:${hashHex}` : null,
    isPlatformAdmin: isPlatformAdminOpenidHash(u.rows[0].wx_openid_hash),
    roles: roles.rows.map((r) => r.role),
    stores: stores.rows.map((r) => ({ storeId: r.store_id, storeName: r.name })),
    storeIds: stores.rows.map((r) => r.store_id)
  }
}

// ---------- 登录：解析 openid ----------
async function resolveOpenid(code) {
  if (config.mockWxLogin && code.startsWith('mock-')) return { openid: `mock:${code}`, mock: true }
  const appId = process.env.WX_APPID || config.wxAppId
  const secret = process.env.WX_SECRET || config.wxSecret
  const apiBase = (process.env.WX_API_BASE || config.wxApiBase || 'https://api.weixin.qq.com').replace(/\/+$/, '')
  if (!appId || !secret) {
    throw new AppError(501, 'WECHAT_LOGIN_NOT_CONFIGURED', '微信登录未配置（需设置 WX_APPID / WX_SECRET）')
  }
  const url = `${apiBase}/sns/jscode2session?appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(secret)}&js_code=${encodeURIComponent(code)}&grant_type=authorization_code`
  const res = await fetch(url)
  const body = await res.json()
  if (!body.openid) throw new AppError(401, 'WECHAT_LOGIN_FAILED', '微信登录失败，请重试')
  return { openid: body.openid, mock: false }
}

// 获取微信接口调用凭证 access_token（内存缓存，提前 120s 刷新）
async function getWxAccessToken() {
  const appId = process.env.WX_APPID || config.wxAppId
  const secret = process.env.WX_SECRET || config.wxSecret
  const apiBase = (process.env.WX_API_BASE || config.wxApiBase || 'https://api.weixin.qq.com').replace(/\/+$/, '')
  if (!appId || !secret) {
    throw new AppError(501, 'WECHAT_LOGIN_NOT_CONFIGURED', '微信手机号授权未配置（需设置 WX_APPID / WX_SECRET）')
  }
  if (wxTokenCache.token && wxTokenCache.expiresAt > Date.now() + 120_000) {
    return wxTokenCache.token
  }
  const url = `${apiBase}/cgi-bin/token?grant_type=client_credential&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(secret)}`
  const res = await fetch(url)
  const body = await res.json()
  if (!body.access_token) throw new AppError(502, 'WECHAT_TOKEN_FAILED', '获取微信 access_token 失败')
  wxTokenCache = { token: body.access_token, expiresAt: Date.now() + (Number(body.expires_in) || 7200) * 1000 }
  return wxTokenCache.token
}

// 微信小程序手机号授权绑定（PRD §4.1：PII 哈希+加密落库，界面仅返回脱敏手机号）
async function bindWeChatPhone(db, user, { phoneCode } = {}) {
  if (!phoneCode || typeof phoneCode !== 'string') throw E.validation('缺少 phoneCode')
  let purePhone = null
  if (config.mockWxLogin && phoneCode.startsWith('mock-phone-')) {
    purePhone = phoneCode.slice('mock-phone-'.length).replace(/\D/g, '')
    if (!/^1\d{10}$/.test(purePhone)) throw E.validation('开发模式模拟手机号格式非法')
  } else {
    const apiBase = (process.env.WX_API_BASE || config.wxApiBase || 'https://api.weixin.qq.com').replace(/\/+$/, '')
    const token = await getWxAccessToken()
    const res = await fetch(`${apiBase}/wxa/business/getuserphonenumber?access_token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: phoneCode })
    })
    const body = await res.json()
    purePhone = body && body.phone_info && (body.phone_info.purePhoneNumber || body.phone_info.phoneNumber)
    if (!purePhone) throw new AppError(401, 'WECHAT_PHONE_FAILED', '微信手机号解析失败，请重新授权')
  }

  const phoneHash = pii.hashValue('PHONE', purePhone)
  const phoneCipher = pii.encrypt(purePhone)
  const phoneMasked = pii.maskPhone(purePhone)

  return withTx(db, async (c) => {
    await c.query(
      `UPDATE app_user SET phone_hash = $2, phone_cipher = $3, phone_masked = $4 WHERE user_id = $1`,
      [user.userId, phoneHash, phoneCipher, phoneMasked])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, reason)
       VALUES ($1,$2,$3,'USER_PHONE_BIND','app_user',$4,$5)`,
      [uuidv7(), user.tenantId, user.userId, user.userId, `绑定手机号(${phoneMasked})`])
    return { phoneMasked }
  })
}

// 开发模式：mock 用户首次登录自动开通为示例经销商的成员，并授权全部门店
async function provisionMockUser(db, openidHash, code) {
  return withTx(db, async (c) => {
    const t = await c.query('SELECT tenant_id FROM tenant ORDER BY created_at, tenant_id LIMIT 1')
    if (!t.rowCount) throw new AppError(500, 'SEED_MISSING', '未找到租户，请先执行种子数据')
    const tenantId = t.rows[0].tenant_id
    const isDevAdmin = code === 'mock-platform-admin'
    const owner = code === 'mock-owner' || isDevAdmin
    const sales = code === 'mock-salesperson'
    const role = owner ? 'DEALER_OWNER' : (sales ? 'SALESPERSON' : 'PAINTER')
    const displayName = isDevAdmin ? '平台开发者' : (owner ? '示例老板' : (sales ? '示例业务员' : `漆工${crypto.randomBytes(2).toString('hex')}`))
    const cap = owner ? 'WORK_RECORD_VIEW_ALL' : (sales ? 'WORK_RECORD_STORE_VIEW' : 'WORK_RECORD_CREATE')
    const ins = await c.query(
      `INSERT INTO app_user (user_id, wx_openid_hash, display_name) VALUES ($1, $2, $3)
       ON CONFLICT (wx_openid_hash) DO NOTHING RETURNING user_id`,
      [uuidv7(), openidHash, displayName])
    if (!ins.rowCount) return null // 并发下另一事务已创建
    const userId = ins.rows[0].user_id
    await c.query(`INSERT INTO tenant_member (tenant_id, user_id, role) VALUES ($1, $2, $3)`, [tenantId, userId, role])
    await c.query(
      `INSERT INTO permission_grant (grant_id, tenant_id, user_id, store_id, capability)
       SELECT gen_random_uuid(), tenant_id, $2, store_id, $3 FROM store WHERE tenant_id = $1 AND status = 'ACTIVE'`,
      [tenantId, userId, cap])
    return userId
  })
}

// 凭老板邀请码首次加入经销商（PRD §4.2 / §4.6）
async function acceptInvitationOnLogin(db, openidHash, inviteCode) {
  const code = String(inviteCode).trim().toUpperCase()
  return withTx(db, async (c) => {
    const inv = await c.query(
      `SELECT * FROM staff_invitation WHERE invite_code = $1 FOR UPDATE`, [code])
    if (!inv.rowCount) throw new AppError(404, 'INVITATION_INVALID', '邀请码不存在')
    const row = inv.rows[0]
    if (row.revoked_at) throw new AppError(409, 'INVITATION_REVOKED', '邀请码已被撤销')
    if (row.used_at) throw new AppError(409, 'INVITATION_USED', '邀请码已被使用')
    if (row.expires_at < new Date()) throw new AppError(410, 'INVITATION_EXPIRED', '邀请码已过期')

    let userId
    const ex = await c.query('SELECT user_id, status FROM app_user WHERE wx_openid_hash = $1 FOR UPDATE', [openidHash])
    if (ex.rowCount) {
      if (ex.rows[0].status !== 'ACTIVE') throw new AppError(403, 'USER_DISABLED', '账号已停用')
      userId = ex.rows[0].user_id
    } else {
      userId = uuidv7()
      const label = row.invitee_name || (row.role === 'SALESPERSON' ? '业务员' : '漆工')
      await c.query('INSERT INTO app_user (user_id, wx_openid_hash, display_name) VALUES ($1,$2,$3)', [userId, openidHash, label])
    }

    await c.query(
      `INSERT INTO tenant_member (tenant_id, user_id, role, status) VALUES ($1,$2,$3,'ACTIVE')
       ON CONFLICT (tenant_id, user_id, role) DO UPDATE SET status = 'ACTIVE'`,
      [row.tenant_id, userId, row.role])
    const cap = row.role === 'SALESPERSON' ? 'WORK_RECORD_STORE_VIEW' : 'WORK_RECORD_CREATE'
    for (const sid of row.store_ids) {
      await c.query(
        `INSERT INTO permission_grant (grant_id, tenant_id, user_id, store_id, capability, granted_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [uuidv7(), row.tenant_id, userId, sid, cap, row.created_by])
    }
    await c.query(`UPDATE staff_invitation SET used_by = $2, used_at = now() WHERE invitation_id = $1`, [row.invitation_id, userId])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, reason)
       VALUES ($1,$2,$3,'STAFF_INVITE_ACCEPT','staff_invitation',$4,$5)`,
      [uuidv7(), row.tenant_id, userId, row.invitation_id, `通过邀请码加入(${row.role})`])
    return { userId, tenantId: row.tenant_id }
  })
}

async function findUserByOpenid(db, openidHash) {
  const r = await db.query(
    `SELECT u.user_id, (SELECT tenant_id FROM tenant_member m WHERE m.user_id = u.user_id AND m.status = 'ACTIVE' ORDER BY created_at LIMIT 1) AS tenant_id
       FROM app_user u WHERE u.wx_openid_hash = $1 AND u.status = 'ACTIVE'`, [openidHash])
  if (!r.rowCount || !r.rows[0].tenant_id) return null
  return { userId: r.rows[0].user_id, tenantId: r.rows[0].tenant_id }
}

// ---------- 令牌 ----------
function signAccess(userId, tenantId) {
  return jwt.sign({ sub: userId, tid: tenantId }, config.jwtSecret, { expiresIn: config.accessTtlSeconds, algorithm: 'HS256' })
}

async function issueSession(c, userId, tenantId, familyId) {
  const refreshToken = crypto.randomBytes(32).toString('hex')
  const sessionId = uuidv7()
  await c.query(
    `INSERT INTO auth_session (session_id, user_id, family_id, refresh_token_hash, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
    [sessionId, userId, familyId || uuidv7(), sha256(refreshToken), config.refreshTtlSeconds])
  return { sessionId, tokens: { accessToken: signAccess(userId, tenantId), refreshToken, expiresIn: config.accessTtlSeconds } }
}

// 生产空库一次性创世老板激活（零 SQL 上云）：仅当 tenant 表为 0 条且邀请码与 BOOTSTRAP_INVITE_CODE 一致时生效
async function tryBootstrapGenesisOwner(db, openidHash, inviteCode) {
  const configured = String(process.env.BOOTSTRAP_INVITE_CODE || '').trim()
  const provided = String(inviteCode || '').trim()
  if (configured.length < 8 || provided.length !== configured.length) return null
  if (!crypto.timingSafeEqual(Buffer.from(configured, 'utf8'), Buffer.from(provided, 'utf8'))) return null

  return withTx(db, async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(72700199)`)
    const cnt = await c.query(`SELECT count(*)::int AS n FROM tenant`)
    if (cnt.rows[0].n > 0) return null // 已有租户时自动永久失效

    const tenantId = uuidv7()
    const userId = uuidv7()
    const tenantName = String(process.env.BOOTSTRAP_TENANT_NAME || '我的钣喷中心').trim().slice(0, 80)
    const ownerName = String(process.env.BOOTSTRAP_OWNER_NAME || '老板').trim().slice(0, 40)

    await c.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1,$2)`, [tenantId, tenantName])
    await c.query(`INSERT INTO app_user (user_id, wx_openid_hash, display_name) VALUES ($1,$2,$3)`, [userId, openidHash, ownerName])
    await c.query(`INSERT INTO tenant_member (tenant_id, user_id, role, status) VALUES ($1,$2,'DEALER_OWNER','ACTIVE')`, [tenantId, userId])
    // 确保生产空库自带 14 项全局标准部件目录（与 dev_seed.sql 一致，不写入示例门店）
    await c.query(
      `INSERT INTO part (part_id, tenant_id, code, name, category_name, sort_no) VALUES
        ('00000000-0000-7000-8000-000000000101', NULL, 'p-01', '前保险杠', '前部', 1),
        ('00000000-0000-7000-8000-000000000102', NULL, 'p-02', '引擎盖', '前部', 2),
        ('00000000-0000-7000-8000-000000000103', NULL, 'p-03', '左前翼子板', '前部', 3),
        ('00000000-0000-7000-8000-000000000104', NULL, 'p-04', '右前翼子板', '前部', 4),
        ('00000000-0000-7000-8000-000000000105', NULL, 'p-05', '左前门', '侧面', 5),
        ('00000000-0000-7000-8000-000000000106', NULL, 'p-06', '右前门', '侧面', 6),
        ('00000000-0000-7000-8000-000000000107', NULL, 'p-07', '左后门', '侧面', 7),
        ('00000000-0000-7000-8000-000000000108', NULL, 'p-08', '右后门', '侧面', 8),
        ('00000000-0000-7000-8000-000000000109', NULL, 'p-09', '后保险杠', '后部', 9),
        ('00000000-0000-7000-8000-000000000110', NULL, 'p-10', '后备箱盖', '后部', 10),
        ('00000000-0000-7000-8000-000000000111', NULL, 'p-11', '车顶', '顶部', 11),
        ('00000000-0000-7000-8000-000000000112', NULL, 'p-12', '油箱盖', '特殊小件', 12),
        ('00000000-0000-7000-8000-000000000113', NULL, 'p-13', '后视镜壳', '特殊小件', 13),
        ('00000000-0000-7000-8000-000000000114', NULL, 'p-14', '门把手', '特殊小件', 14)
       ON CONFLICT DO NOTHING`)
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, reason)
       VALUES ($1,$2,$3,'TENANT_GENESIS_BOOTSTRAP','tenant',$4,'首次空库老板创世激活')`,
      [uuidv7(), tenantId, userId, tenantId])
    return { userId, tenantId }
  })
}

// M16：凭平台开发者签发的一次性「老板开通码」创建完全独立的新租户（0 数据起步，绝不与公共演示或他人串账）
async function tryAcceptOwnerOnboardingOnLogin(db, openidHash, inviteCode) {
  const code = String(inviteCode || '').trim().toUpperCase()
  if (!code) return null

  return withTx(db, async (c) => {
    const ob = await c.query(
      `SELECT * FROM owner_onboarding_code WHERE onboarding_code = $1 FOR UPDATE`, [code])
    if (!ob.rowCount) return null // 非老板开通码，交由后续员工邀请码逻辑处理
    const row = ob.rows[0]
    if (row.revoked_at) throw new AppError(409, 'ONBOARDING_CODE_REVOKED', '该老板开通码已被撤销')
    if (row.used_at) throw new AppError(409, 'ONBOARDING_CODE_USED', '该老板开通码已被使用')
    if (row.expires_at < new Date()) throw new AppError(410, 'ONBOARDING_CODE_EXPIRED', '该老板开通码已过期')

    const ex = await c.query('SELECT user_id, status FROM app_user WHERE wx_openid_hash = $1 FOR UPDATE', [openidHash])
    let userId
    if (ex.rowCount) {
      if (ex.rows[0].status !== 'ACTIVE') throw new AppError(403, 'USER_DISABLED', '当前微信账号已停用')
      const activeMember = await c.query(
        `SELECT tenant_id FROM tenant_member WHERE user_id = $1 AND status = 'ACTIVE' LIMIT 1`,
        [ex.rows[0].user_id])
      if (activeMember.rowCount) {
        throw new AppError(409, 'ALREADY_ENROLLED', '该微信已绑定其他经销商账本，直接点击「微信一键登录」即可，无需重复使用开通码')
      }
      userId = ex.rows[0].user_id
    } else {
      userId = uuidv7()
      await c.query(
        `INSERT INTO app_user (user_id, wx_openid_hash, display_name) VALUES ($1,$2,$3)`,
        [userId, openidHash, row.owner_name])
    }

    const tenantId = uuidv7()
    await c.query(`INSERT INTO tenant (tenant_id, name) VALUES ($1,$2)`, [tenantId, row.tenant_name])
    await c.query(
      `INSERT INTO tenant_member (tenant_id, user_id, role, status) VALUES ($1,$2,'DEALER_OWNER','ACTIVE')`,
      [tenantId, userId])
    // 确保全局 14 项标准部件存在（新租户立即可见全部标准部件，无任何测试门店或测试单）
    await c.query(
      `INSERT INTO part (part_id, tenant_id, code, name, category_name, sort_no) VALUES
        ('00000000-0000-7000-8000-000000000101', NULL, 'p-01', '前保险杠', '前部', 1),
        ('00000000-0000-7000-8000-000000000102', NULL, 'p-02', '引擎盖', '前部', 2),
        ('00000000-0000-7000-8000-000000000103', NULL, 'p-03', '左前翼子板', '前部', 3),
        ('00000000-0000-7000-8000-000000000104', NULL, 'p-04', '右前翼子板', '前部', 4),
        ('00000000-0000-7000-8000-000000000105', NULL, 'p-05', '左前门', '侧面', 5),
        ('00000000-0000-7000-8000-000000000106', NULL, 'p-06', '右前门', '侧面', 6),
        ('00000000-0000-7000-8000-000000000107', NULL, 'p-07', '左后门', '侧面', 7),
        ('00000000-0000-7000-8000-000000000108', NULL, 'p-08', '右后门', '侧面', 8),
        ('00000000-0000-7000-8000-000000000109', NULL, 'p-09', '后保险杠', '后部', 9),
        ('00000000-0000-7000-8000-000000000110', NULL, 'p-10', '后备箱盖', '后部', 10),
        ('00000000-0000-7000-8000-000000000111', NULL, 'p-11', '车顶', '顶部', 11),
        ('00000000-0000-7000-8000-000000000112', NULL, 'p-12', '油箱盖', '特殊小件', 12),
        ('00000000-0000-7000-8000-000000000113', NULL, 'p-13', '后视镜壳', '特殊小件', 13),
        ('00000000-0000-7000-8000-000000000114', NULL, 'p-14', '门把手', '特殊小件', 14)
       ON CONFLICT DO NOTHING`)
    await c.query(
      `UPDATE owner_onboarding_code
          SET used_by = $2, created_tenant_id = $3, used_at = now()
        WHERE onboarding_id = $1`,
      [row.onboarding_id, userId, tenantId])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, reason)
       VALUES ($1,$2,$3,'OWNER_ONBOARDING_ACCEPT','owner_onboarding_code',$4,$5)`,
      [uuidv7(), tenantId, userId, row.onboarding_id, `新老板通过开通码激活独立租户(${row.tenant_name})`])
    return { userId, tenantId }
  })
}

async function login(db, code, inviteCode, reqHeaders = {}) {
  const trustCloudRun = config.trustWxCloudRunOpenId || process.env.TRUST_WX_CLOUDRUN_OPENID === 'true'
  const headerOpenid = reqHeaders && reqHeaders['x-wx-openid'] ? String(reqHeaders['x-wx-openid']).trim() : ''
  const headerAppId = reqHeaders && reqHeaders['x-wx-appid'] ? String(reqHeaders['x-wx-appid']).trim() : ''

  let openid
  let mock = false
  const allowMockCode = config.mockWxLogin && typeof code === 'string' && code.startsWith('mock-')
  if (allowMockCode) {
    const resolved = await resolveOpenid(code)
    openid = resolved.openid
    mock = resolved.mock
  } else if (trustCloudRun && headerOpenid) {
    const expectedAppId = process.env.WX_APPID || config.wxAppId
    if (expectedAppId && headerAppId && headerAppId !== expectedAppId) {
      throw new AppError(403, 'WX_APPID_MISMATCH', '请求来源小程序 AppID 不匹配')
    }
    openid = headerOpenid
  } else {
    if (!code || typeof code !== 'string') throw E.validation('缺少 code')
    const resolved = await resolveOpenid(code)
    openid = resolved.openid
    mock = resolved.mock
  }

  const h = sha256(openid)
  let u = null
  if (inviteCode && String(inviteCode).trim()) {
    u = await tryBootstrapGenesisOwner(db, h, inviteCode)
    if (!u) u = await tryAcceptOwnerOnboardingOnLogin(db, h, inviteCode)
    if (!u) u = await acceptInvitationOnLogin(db, h, inviteCode)
  } else {
    u = await findUserByOpenid(db, h)
    if (!u && mock) {
      await provisionMockUser(db, h, code)
      u = await findUserByOpenid(db, h)
    }
  }
  if (!u) {
    throw new AppError(
      403,
      'ACCOUNT_NOT_ENROLLED',
      '该微信尚未开通独立账本。老板请联系管理员获取「老板开通码」，员工请向老板获取「8 位邀请码」；也可点击下方「进入公共演示」先体验'
    )
  }
  return withTx(db, async (c) => (await issueSession(c, u.userId, u.tenantId)).tokens)
}

// 刷新令牌轮换：行锁串行化；已作废令牌被再次使用 → 判定泄露，整族吊销（独立提交，不随异常回滚）
async function refresh(db, refreshToken) {
  if (!refreshToken || typeof refreshToken !== 'string') throw E.refreshInvalid()
  const outcome = await withTx(db, async (c) => {
    const r = await c.query(
      `SELECT s.session_id, s.user_id, s.family_id, s.revoked_at, s.expires_at < now() AS expired,
              u.status AS user_status,
              (SELECT tenant_id FROM tenant_member m WHERE m.user_id = s.user_id AND m.status = 'ACTIVE' ORDER BY created_at LIMIT 1) AS tenant_id
         FROM auth_session s JOIN app_user u ON u.user_id = s.user_id
        WHERE s.refresh_token_hash = $1 FOR UPDATE OF s`, [sha256(refreshToken)])
    if (!r.rowCount) return { error: true }
    const s = r.rows[0]
    if (s.revoked_at) {
      await c.query(`UPDATE auth_session SET revoked_at = COALESCE(revoked_at, now()), revoke_reason = COALESCE(revoke_reason, 'REUSE_DETECTED') WHERE family_id = $1`, [s.family_id])
      return { error: true }
    }
    if (s.expired || s.user_status !== 'ACTIVE' || !s.tenant_id) return { error: true }
    const next = await issueSession(c, s.user_id, s.tenant_id, s.family_id)
    await c.query(`UPDATE auth_session SET revoked_at = now(), revoke_reason = 'ROTATED', replaced_by = $2 WHERE session_id = $1`, [s.session_id, next.sessionId])
    return { tokens: next.tokens }
  })
  if (outcome.error) throw E.refreshInvalid()
  return outcome.tokens
}

async function logout(db, refreshToken) {
  if (!refreshToken) return
  await db.query(
    `UPDATE auth_session SET revoked_at = COALESCE(revoked_at, now()), revoke_reason = COALESCE(revoke_reason, 'LOGOUT')
      WHERE family_id IN (SELECT family_id FROM auth_session WHERE refresh_token_hash = $1)`, [sha256(String(refreshToken))])
}

async function verifyAccessToken(db, token) {
  let payload
  try {
    payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] })
  } catch (err) {
    if (err && err.name === 'TokenExpiredError') throw E.tokenExpired()
    throw E.unauthorized()
  }
  const ctx = await loadUserContext(db, payload.sub, payload.tid)
  if (!ctx) throw E.unauthorized()
  return ctx
}

module.exports = { login, refresh, logout, verifyAccessToken, loadUserContext, bindWeChatPhone, _resetWxTokenCache: () => { wxTokenCache = { token: null, expiresAt: 0 } } }
