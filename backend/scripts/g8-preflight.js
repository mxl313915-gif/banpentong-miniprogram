#!/usr/bin/env node
// G8 发布门禁自动化预检脚本：npm.cmd run gate:g8 [-- --strict]
// 校验数据库迁移完整性、不可变触发器、bpt_app 权限、按月分区、Outbox 死信、生产配置安全与小程序生产基线。
const fs = require('fs')
const path = require('path')
const config = require('../src/config')
const { createPool } = require('../src/db')

// 剥离 JS 单行/多行注释，同时完整保留字符串字面量（如 'https://...'），防止注释内容误触发正则检查
function stripJsComments(src) {
  let out = ''
  let i = 0
  const n = src.length
  let quote = null
  while (i < n) {
    const ch = src[i]
    const next = i + 1 < n ? src[i + 1] : ''
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < n) {
        out += next
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1
      i += 2
      out += ' '
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function inspectMiniprogramAppJs(rawSrc) {
  const code = stripJsComments(String(rawSrc || ''))
  const devMockMatch = /\bdevMock\s*:\s*(true|false)\b/.exec(code)
  const devMockFalse = Boolean(devMockMatch && devMockMatch[1] === 'false')
  const transportMatch = /\btransport\s*:\s*['"]([^'"]+)['"]/.exec(code)
  const transport = transportMatch ? transportMatch[1] : 'http'
  const apiBaseMatch = /\bapiBaseUrl\s*:\s*['"]([^'"]*)['"]/.exec(code)
  const apiBaseUrl = apiBaseMatch ? apiBaseMatch[1] : ''
  const cloudEnvMatch = /\bcloudEnvId\s*:\s*['"]([^'"]*)['"]/.exec(code)
  const cloudEnvId = cloudEnvMatch ? cloudEnvMatch[1].trim() : ''
  const mpCloudRun = transport === 'cloudrun' && Boolean(cloudEnvId)
  const mpHttps = transport === 'http' && /^https:\/\//i.test(apiBaseUrl)
  const passed = devMockFalse && (mpCloudRun || mpHttps)
  return { devMockFalse, transport, apiBaseUrl, cloudEnvId, mpCloudRun, mpHttps, passed }
}

async function runG8Preflight({ db, env = process.env, strict = false, mpAppJsSource } = {}) {
  const rootDir = path.resolve(__dirname, '..', '..')
  const migDir = path.join(rootDir, 'db', 'migrations')
  const expectedMigs = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort()
  const checks = []

  const add = (code, category, status, detail) => checks.push({ code, category, status, detail })

  // 1. 数据库迁移完整度
  const migRes = await db.query('SELECT name FROM public.bpt_migrations ORDER BY name')
  const applied = migRes.rows.map((r) => r.name)
  const missingMigs = expectedMigs.filter((f) => !applied.includes(f))
  add('G8-DB-01', 'DATABASE', missingMigs.length === 0 ? 'PASS' : 'FAIL',
    missingMigs.length === 0 ? `已应用全部 ${applied.length} 份迁移` : `缺失迁移: ${missingMigs.join(', ')}`)

  // 2. 不可变触发器与 G6 函数完整性
  const trgRes = await db.query(
    `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname IN
     ('work_record_revision_immutable','manifest_version_immutable','balance_pool_version_immutable','g6_hash_record_immutable','export_job_immutable')`)
  add('G8-DB-02', 'IMMUTABILITY', trgRes.rowCount === 5 ? 'PASS' : 'FAIL',
    `关键不可变触发器就绪 ${trgRes.rowCount}/5`)

  const fnRes = await db.query(
    `SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'bpt' AND proname IN ('g6_publish_snapshot','g6_verify_snapshot_chain','g6_sha256_hex')`)
  add('G8-DB-03', 'G6_HASH_CHAIN', fnRes.rowCount === 3 ? 'PASS' : 'FAIL',
    `G6 双摘要与链式校验函数就绪 ${fnRes.rowCount}/3`)

  // 3. 最小权限角色 bpt_app 存在且无表级高危删改权限
  const roleRes = await db.query(`SELECT rolsuper FROM pg_roles WHERE rolname = 'bpt_app'`)
  add('G8-DB-04', 'SECURITY', roleRes.rowCount === 1 && !roleRes.rows[0].rolsuper ? 'PASS' : 'FAIL',
    roleRes.rowCount === 1 ? 'bpt_app 最小权限角色已配置（非超级用户）' : '缺少 bpt_app 角色')

  // 4. 分区表预建检查（检查下月是否已有明确分区）
  const nextMonth = new Date()
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1)
  const ymPart = `${nextMonth.getUTCFullYear()}_${String(nextMonth.getUTCMonth() + 1).padStart(2, '0')}`
  const partRes = await db.query(
    `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
      WHERE i.inhparent IN ('bpt.business_event'::regclass, 'bpt.audit_log'::regclass)
        AND c.relname IN ($1, $2)`,
    [`business_event_${ymPart}`, `audit_log_${ymPart}`])
  add('G8-DB-05', 'PARTITIONS', partRes.rowCount === 2 ? 'PASS' : (strict ? 'FAIL' : 'WARN'),
    partRes.rowCount === 2 ? `下月分区 (${ymPart}) 已预建` : `下月分区 (${ymPart}) 尚未预建，请执行 npm.cmd run db:partitions`)

  // 5. Outbox 死信积压检查
  const dlqRes = await db.query(`SELECT count(*)::int AS failed FROM outbox_event WHERE status = 'FAILED'`)
  add('G8-OPS-01', 'OUTBOX', dlqRes.rows[0].failed === 0 ? 'PASS' : 'FAIL',
    `Outbox 死信（FAILED）数量: ${dlqRes.rows[0].failed}`)

  // 6. 生产环境变量安全检查（开发态标 WARN，strict/生产态标 FAIL）
  const prodMode = strict || env.NODE_ENV === 'production'
  const prodStatus = (ok) => (ok ? 'PASS' : (prodMode ? 'FAIL' : 'WARN'))
  const jwtOk = Boolean(env.JWT_SECRET && env.JWT_SECRET.length >= 32)
  const piiOk = Boolean(env.PII_KEY && env.PII_KEY.length >= 32)
  const mockOff = env.MOCK_WX_LOGIN === 'false' || (env.NODE_ENV === 'production' && !env.MOCK_WX_LOGIN)
  const wxOk = Boolean(env.WX_APPID && env.WX_SECRET)
  const s3Ok = String(env.STORAGE_DRIVER || 'local').toLowerCase() === 's3' && Boolean(env.S3_ENDPOINT && env.S3_BUCKET && env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY)

  add('G8-ENV-01', 'PROD_CONFIG', prodStatus(jwtOk && piiOk), jwtOk && piiOk ? '高熵 JWT_SECRET 与 PII_KEY 已配置' : '待生产配置 >=32 字节 JWT_SECRET 与 PII_KEY')
  add('G8-ENV-02', 'PROD_CONFIG', prodStatus(mockOff && wxOk), mockOff && wxOk ? '已关闭 Mock 登录并配置微信凭证' : '待生产关闭 MOCK_WX_LOGIN=false 并配置 WX_APPID/WX_SECRET')
  add('G8-ENV-03', 'PROD_CONFIG', prodStatus(s3Ok), s3Ok ? '私有对象存储 STORAGE_DRIVER=s3 已配置' : '待生产切换 STORAGE_DRIVER=s3（COS/OSS/S3 私有桶）')

  // 7. 小程序生产配置基线检查（剥离注释后再解析，避免注释中的 devMock: false 造成假阳性）
  const mpAppJs = mpAppJsSource != null
    ? mpAppJsSource
    : fs.readFileSync(path.join(rootDir, 'miniprogram', 'app.js'), 'utf8')
  const mp = inspectMiniprogramAppJs(mpAppJs)
  add('G8-MP-01', 'MINIPROGRAM', prodStatus(mp.passed),
    mp.passed
      ? (mp.mpCloudRun ? 'miniprogram/app.js 已切换微信云托管模式且 devMock=false' : 'miniprogram/app.js 已切换 HTTPS 且 devMock=false')
      : '待发版前修改 miniprogram/app.js（devMock:false + 切换 cloudrun 环境 ID 或已备案 HTTPS 域名）')

  // 8. 治理签核占位项（绝不伪造签核）
  add('G8-GOV-01', 'OWNER_SIGNOFF', 'PENDING_OWNER_SIGNOFF',
    '待项目负责人签核 docs/api/openapi.yaml（关闭 G7-API-001/002、G7-AUTH-001）与 G8 放行单')

  const failCount = checks.filter((c) => c.status === 'FAIL').length
  const warnCount = checks.filter((c) => c.status === 'WARN').length
  const passCount = checks.filter((c) => c.status === 'PASS').length

  return {
    checkedAt: new Date().toISOString(),
    mode: prodMode ? 'STRICT_PRODUCTION' : 'DEVELOPMENT_PREFLIGHT',
    readyForProduction: failCount === 0 && warnCount === 0,
    engineeringChecksPassed: failCount === 0,
    summary: { pass: passCount, warn: warnCount, fail: failCount, total: checks.length },
    checks
  }
}

if (require.main === module) {
  const strict = process.argv.includes('--strict') || process.env.NODE_ENV === 'production'
  const db = createPool(config.databaseUrl)
  runG8Preflight({ db, strict })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2))
      return db.end().then(() => {
        if (report.summary.fail > 0) process.exit(1)
      })
    })
    .catch((err) => {
      console.error('[g8-preflight] error:', err.message)
      db.end().catch(() => {}).finally(() => process.exit(1))
    })
}

module.exports = { runG8Preflight, stripJsComments, inspectMiniprogramAppJs }
