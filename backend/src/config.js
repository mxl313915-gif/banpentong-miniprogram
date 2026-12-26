const path = require('path')

function loadConfig(env = process.env) {
  const isProd = env.NODE_ENV === 'production'
  const storageDriver = String(env.STORAGE_DRIVER || 'local').toLowerCase()
  const mockWxLogin = env.MOCK_WX_LOGIN != null && env.MOCK_WX_LOGIN !== ''
    ? env.MOCK_WX_LOGIN === 'true'
    : !isProd

  const cfg = {
    isProd,
    port: Number(env.PORT || 3000),
    jwtSecret: env.JWT_SECRET || 'dev-only-insecure-secret-change-me',
    piiKey: env.PII_KEY || 'dev-only-insecure-pii-key',
    databaseUrl: env.DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:54329/bpt',
    accessTtlSeconds: Number(env.ACCESS_TOKEN_TTL_SECONDS || 7200),
    refreshTtlSeconds: Number(env.REFRESH_TOKEN_TTL_SECONDS || 2592000),
    maxPhotoBytes: 10 * 1024 * 1024,
    uploadDir: env.UPLOAD_DIR || path.join(__dirname, '..', '.uploads'),
    // 对象存储配置：local（仅开发）或 s3（兼容腾讯云 COS / 阿里云 OSS / MinIO / AWS S3）
    storageDriver,
    s3: {
      endpoint: (env.S3_ENDPOINT || '').replace(/\/+$/, ''),
      region: env.S3_REGION || 'ap-shanghai',
      bucket: env.S3_BUCKET || '',
      accessKeyId: env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: env.S3_SECRET_ACCESS_KEY || '',
      pathStyle: env.S3_PATH_STYLE !== 'false',
      signedUrlTtlSeconds: Number(env.S3_SIGNED_URL_TTL_SECONDS || 900)
    },
    allowLocalStorageInProd: env.ALLOW_LOCAL_STORAGE_IN_PROD === 'true',
    // 微信配置
    wxAppId: env.WX_APPID || '',
    wxSecret: env.WX_SECRET || '',
    wxApiBase: (env.WX_API_BASE || 'https://api.weixin.qq.com').replace(/\/+$/, ''),
    // 微信云托管内网专线模式：信任微信网关注入的 x-wx-openid（需配合关闭公网默认域名使用）
    trustWxCloudRunOpenId: env.TRUST_WX_CLOUDRUN_OPENID === 'true',
    // 仅开发：允许 code=mock-xxx 免微信登录。生产强制禁止。
    mockWxLogin,
    // 平台开发者白名单（逗号分隔：支持微信 OpenID、mock-xxx 或 sha256:<64位十六进制>）
    platformAdminOpenids: String(env.PLATFORM_ADMIN_OPENIDS || '')
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    // Outbox 异步消费者配置
    outbox: {
      batchSize: Number(env.OUTBOX_BATCH_SIZE || 20),
      maxAttempts: Number(env.OUTBOX_MAX_ATTEMPTS || 5),
      pollIntervalMs: Number(env.OUTBOX_POLL_INTERVAL_MS || 5000),
      webhookUrl: env.OUTBOX_WEBHOOK_URL || ''
    },
    timezone: 'Asia/Shanghai'
  }

  validateProductionConfig(cfg, env)
  return cfg
}

function validateProductionConfig(cfg, env = process.env) {
  if (!cfg.isProd) return
  const requiredKeys = cfg.trustWxCloudRunOpenId
    ? ['JWT_SECRET', 'PII_KEY', 'DATABASE_URL', 'WX_APPID']
    : ['JWT_SECRET', 'PII_KEY', 'DATABASE_URL', 'WX_APPID', 'WX_SECRET']
  for (const k of requiredKeys) {
    if (!env[k]) throw new Error(`生产环境必须设置 ${k}`)
  }
  if (cfg.jwtSecret.length < 32) throw new Error('生产环境 JWT_SECRET 长度至少 32 字节')
  if (cfg.piiKey.length < 32) throw new Error('生产环境 PII_KEY 长度至少 32 字节')
  if (cfg.mockWxLogin) throw new Error('生产环境严禁开启 MOCK_WX_LOGIN=true')
  if (!['local', 's3'].includes(cfg.storageDriver)) {
    throw new Error(`非法 STORAGE_DRIVER=${cfg.storageDriver}，仅支持 local 或 s3`)
  }
  if (cfg.storageDriver === 'local' && !cfg.allowLocalStorageInProd) {
    throw new Error('生产环境必须配置私有对象存储 STORAGE_DRIVER=s3（COS/OSS/S3）')
  }
  if (cfg.storageDriver === 's3') {
    for (const [k, v] of [
      ['S3_ENDPOINT', cfg.s3.endpoint],
      ['S3_BUCKET', cfg.s3.bucket],
      ['S3_ACCESS_KEY_ID', cfg.s3.accessKeyId],
      ['S3_SECRET_ACCESS_KEY', cfg.s3.secretAccessKey]
    ]) {
      if (!v) throw new Error(`STORAGE_DRIVER=s3 时必须设置 ${k}`)
    }
  }
}

const config = loadConfig(process.env)
config.loadConfig = loadConfig
config.validateProductionConfig = validateProductionConfig

module.exports = config
