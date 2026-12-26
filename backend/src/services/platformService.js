// 平台开发者运营服务（仅 PLATFORM_ADMIN_OPENIDS 白名单开发者可见）
// 1. 只读脱敏全平台使用看板（严禁返回车牌/VIN/手机号/单价等敏感明文）
// 2. 一次性「老板开通码」签发/查询/撤销，供新老板凭真实微信创建独立 0 数据租户
const crypto = require('crypto')
const { E, AppError } = require('../errors')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function generateOnboardingCode() {
  const bytes = crypto.randomBytes(6)
  let suffix = ''
  for (let i = 0; i < 6; i++) suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return `OB${suffix}`
}

function requirePlatformAdmin(user) {
  if (!user || !user.isPlatformAdmin) {
    throw E.forbidden('仅平台开发者白名单账号可访问全平台管理接口')
  }
}

async function getPlatformUsage(ctx) {
  requirePlatformAdmin(ctx.user)

  const [tenantsRes, outboxRes] = await Promise.all([
    ctx.db.query(`
      WITH member_stats AS (
        SELECT
          tm.tenant_id,
          count(DISTINCT tm.user_id) FILTER (WHERE tm.status = 'ACTIVE' AND u.status = 'ACTIVE')::int AS total_users,
          count(DISTINCT tm.user_id) FILTER (WHERE tm.status = 'ACTIVE' AND u.status = 'ACTIVE' AND tm.role = 'DEALER_OWNER')::int AS owners,
          count(DISTINCT tm.user_id) FILTER (WHERE tm.status = 'ACTIVE' AND u.status = 'ACTIVE' AND tm.role = 'SALESPERSON')::int AS salespersons,
          count(DISTINCT tm.user_id) FILTER (WHERE tm.status = 'ACTIVE' AND u.status = 'ACTIVE' AND tm.role = 'PAINTER')::int AS painters,
          COALESCE(
            array_agg(DISTINCT u.display_name) FILTER (WHERE tm.status = 'ACTIVE' AND u.status = 'ACTIVE' AND tm.role = 'DEALER_OWNER'),
            ARRAY[]::text[]
          ) AS owner_names,
          max(s.issued_at) AS last_login_at
        FROM tenant_member tm
        JOIN app_user u ON u.user_id = tm.user_id
        LEFT JOIN auth_session s ON s.user_id = tm.user_id
        GROUP BY tm.tenant_id
      ),
      store_stats AS (
        SELECT tenant_id, count(*) FILTER (WHERE status = 'ACTIVE')::int AS store_count
        FROM store
        GROUP BY tenant_id
      ),
      part_stats AS (
        SELECT tenant_id, count(*) FILTER (WHERE status = 'ACTIVE')::int AS custom_part_count
        FROM part
        WHERE tenant_id IS NOT NULL
        GROUP BY tenant_id
      ),
      rule_stats AS (
        SELECT tenant_id, count(*)::int AS rule_version_count
        FROM contract_rule_version
        GROUP BY tenant_id
      ),
      wr_stats AS (
        SELECT
          w.tenant_id,
          count(*)::int AS wr_total,
          count(*) FILTER (WHERE w.submitted_at >= now() - interval '7 days')::int AS wr_7d,
          count(*) FILTER (WHERE w.submitted_at >= now() - interval '30 days')::int AS wr_30d,
          count(*) FILTER (WHERE r.calc_status = 'PENDING_RULE')::int AS wr_pending,
          max(w.submitted_at) AS last_wr_at
        FROM work_record w
        JOIN work_record_revision r ON r.revision_id = w.current_revision_id
        GROUP BY w.tenant_id
      ),
      rework_stats AS (
        SELECT tenant_id, count(*)::int AS rework_count
        FROM rework_record
        GROUP BY tenant_id
      ),
      manifest_stats AS (
        SELECT tenant_id, count(DISTINCT manifest_id)::int AS manifest_count
        FROM manifest_version
        GROUP BY tenant_id
      ),
      settlement_stats AS (
        SELECT tenant_id, count(*)::int AS settlement_count
        FROM settlement_version
        GROUP BY tenant_id
      ),
      recon_stats AS (
        SELECT tenant_id, count(*)::int AS recon_snapshot_count
        FROM reconciliation_snapshot
        GROUP BY tenant_id
      ),
      export_stats AS (
        SELECT tenant_id, count(*)::int AS export_count
        FROM export_job
        GROUP BY tenant_id
      ),
      audit_stats AS (
        SELECT tenant_id, max(occurred_at) AS last_audit_at
        FROM audit_log
        WHERE tenant_id IS NOT NULL AND action <> 'PLATFORM_USAGE_VIEW'
        GROUP BY tenant_id
      )
      SELECT
        t.tenant_id,
        t.name AS tenant_name,
        t.status,
        t.created_at,
        COALESCE(ms.owner_names, ARRAY[]::text[]) AS owner_names,
        COALESCE(ms.total_users, 0) AS total_users,
        COALESCE(ms.owners, 0) AS owners,
        COALESCE(ms.salespersons, 0) AS salespersons,
        COALESCE(ms.painters, 0) AS painters,
        COALESCE(ss.store_count, 0) AS store_count,
        COALESCE(ps.custom_part_count, 0) AS custom_part_count,
        COALESCE(rs.rule_version_count, 0) AS rule_version_count,
        COALESCE(ws.wr_total, 0) AS wr_total,
        COALESCE(ws.wr_7d, 0) AS wr_7d,
        COALESCE(ws.wr_30d, 0) AS wr_30d,
        COALESCE(ws.wr_pending, 0) AS wr_pending,
        COALESCE(rws.rework_count, 0) AS rework_count,
        COALESCE(mfs.manifest_count, 0) AS manifest_count,
        COALESCE(sts.settlement_count, 0) AS settlement_count,
        COALESCE(rcs.recon_snapshot_count, 0) AS recon_snapshot_count,
        COALESCE(exs.export_count, 0) AS export_count,
        NULLIF(GREATEST(
          COALESCE(ms.last_login_at, '-infinity'::timestamptz),
          COALESCE(ws.last_wr_at, '-infinity'::timestamptz),
          COALESCE(aus.last_audit_at, '-infinity'::timestamptz)
        ), '-infinity'::timestamptz) AS last_active_at
      FROM tenant t
      LEFT JOIN member_stats ms ON ms.tenant_id = t.tenant_id
      LEFT JOIN store_stats ss ON ss.tenant_id = t.tenant_id
      LEFT JOIN part_stats ps ON ps.tenant_id = t.tenant_id
      LEFT JOIN rule_stats rs ON rs.tenant_id = t.tenant_id
      LEFT JOIN wr_stats ws ON ws.tenant_id = t.tenant_id
      LEFT JOIN rework_stats rws ON rws.tenant_id = t.tenant_id
      LEFT JOIN manifest_stats mfs ON mfs.tenant_id = t.tenant_id
      LEFT JOIN settlement_stats sts ON sts.tenant_id = t.tenant_id
      LEFT JOIN recon_stats rcs ON rcs.tenant_id = t.tenant_id
      LEFT JOIN export_stats exs ON exs.tenant_id = t.tenant_id
      LEFT JOIN audit_stats aus ON aus.tenant_id = t.tenant_id
      ORDER BY last_active_at DESC NULLS LAST, t.created_at DESC
    `),
    ctx.db.query(`
      SELECT
        count(*) FILTER (WHERE status = 'PENDING')::int AS pending,
        count(*) FILTER (WHERE status = 'FAILED')::int AS failed
      FROM outbox_event
    `)
  ])

  const nowMs = Date.now()
  const day7Ms = 7 * 86400 * 1000
  const day30Ms = 30 * 86400 * 1000

  const tenants = tenantsRes.rows.map((r) => {
    const lastActiveIso = r.last_active_at ? new Date(r.last_active_at).toISOString() : null
    const ageMs = lastActiveIso ? (nowMs - Date.parse(lastActiveIso)) : Infinity
    const activeStatus = ageMs <= day7Ms ? 'ACTIVE_7D' : (ageMs <= day30Ms ? 'ACTIVE_30D' : 'INACTIVE')
    return {
      tenantId: r.tenant_id,
      tenantName: r.tenant_name,
      status: r.status,
      createdAt: new Date(r.created_at).toISOString(),
      ownerNames: r.owner_names || [],
      storeCount: r.store_count,
      staffCounts: {
        owners: r.owners,
        salespersons: r.salespersons,
        painters: r.painters,
        total: r.total_users
      },
      customPartCount: r.custom_part_count,
      ruleVersionCount: r.rule_version_count,
      workRecordsTotal: r.wr_total,
      workRecords7d: r.wr_7d,
      workRecords30d: r.wr_30d,
      pendingRuleRecords: r.wr_pending,
      reworkCount: r.rework_count,
      manifestCount: r.manifest_count,
      settlementCount: r.settlement_count,
      reconciliationSnapshotCount: r.recon_snapshot_count,
      exportCount: r.export_count,
      lastActiveAt: lastActiveIso,
      activeStatus,
      featureUsage: {
        hasCustomParts: r.custom_part_count > 0,
        hasRules: r.rule_version_count > 0,
        hasWorkRecords: r.wr_total > 0,
        hasManifest: r.manifest_count > 0,
        hasSettlement: r.settlement_count > 0,
        hasReconciliation: r.recon_snapshot_count > 0,
        hasExports: r.export_count > 0
      }
    }
  })

  const summary = {
    totalTenants: tenants.length,
    activeTenants7d: tenants.filter((t) => t.activeStatus === 'ACTIVE_7D').length,
    activeTenants30d: tenants.filter((t) => t.activeStatus !== 'INACTIVE').length,
    totalStores: tenants.reduce((s, t) => s + t.storeCount, 0),
    totalUsers: tenants.reduce((s, t) => s + t.staffCounts.total, 0),
    totalWorkRecords: tenants.reduce((s, t) => s + t.workRecordsTotal, 0),
    workRecords7d: tenants.reduce((s, t) => s + t.workRecords7d, 0),
    workRecords30d: tenants.reduce((s, t) => s + t.workRecords30d, 0),
    totalManifestsPublished: tenants.reduce((s, t) => s + t.manifestCount, 0),
    totalReconciliationsPublished: tenants.reduce((s, t) => s + t.reconciliationSnapshotCount, 0),
    outboxPending: outboxRes.rows[0].pending,
    outboxFailed: outboxRes.rows[0].failed
  }

  // 留痕：记录开发者查看只读运营统计
  await ctx.db.query(
    `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, reason)
     VALUES ($1,$2,$3,'PLATFORM_USAGE_VIEW','platform','开发者查看全平台脱敏活跃统计')`,
    [uuidv7(), ctx.user.tenantId, ctx.user.userId])

  return {
    generatedAt: new Date().toISOString(),
    piiFree: true,
    summary,
    tenants
  }
}

function formatOnboardingRow(r) {
  let status = 'ACTIVE'
  if (r.used_at) status = 'USED'
  else if (r.revoked_at) status = 'REVOKED'
  else if (new Date(r.expires_at) < new Date()) status = 'EXPIRED'
  return {
    onboardingId: r.onboarding_id,
    onboardingCode: r.onboarding_code,
    tenantName: r.tenant_name,
    ownerName: r.owner_name,
    note: r.note || null,
    status,
    expiresAt: new Date(r.expires_at).toISOString(),
    usedAt: r.used_at ? new Date(r.used_at).toISOString() : null,
    revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
    createdTenantId: r.created_tenant_id || null,
    createdAt: new Date(r.created_at).toISOString()
  }
}

async function listOnboardingCodes(ctx) {
  requirePlatformAdmin(ctx.user)
  const res = await ctx.db.query(
    `SELECT onboarding_id, onboarding_code, tenant_name, owner_name, note,
            expires_at, used_at, revoked_at, created_tenant_id, created_at
       FROM owner_onboarding_code
      ORDER BY created_at DESC
      LIMIT 100`)
  return { items: res.rows.map(formatOnboardingRow) }
}

async function createOnboardingCode(ctx, body = {}) {
  requirePlatformAdmin(ctx.user)
  const tenantName = String(body.tenantName || '').trim()
  if (!tenantName || tenantName.length > 80) {
    throw E.validation('请填写新老板/公司名称（1–80 字）')
  }
  const ownerName = String(body.ownerName || '老板').trim() || '老板'
  if (ownerName.length > 40) throw E.validation('老板称呼不能超过 40 字')
  const note = body.note ? String(body.note).trim().slice(0, 200) : null
  const daysRaw = body.expiresInDays == null ? 30 : Number(body.expiresInDays)
  if (!Number.isInteger(daysRaw) || daysRaw < 1 || daysRaw > 90) {
    throw E.validation('有效期天数须为 1–90 之间的整数')
  }

  return withTx(ctx.db, async (c) => {
    const onboardingId = uuidv7()
    let row = null
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = generateOnboardingCode()
      const ins = await c.query(
        `INSERT INTO owner_onboarding_code
           (onboarding_id, onboarding_code, tenant_name, owner_name, note, created_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(days => $7))
         ON CONFLICT (onboarding_code) DO NOTHING
         RETURNING onboarding_id, onboarding_code, tenant_name, owner_name, note,
                   expires_at, used_at, revoked_at, created_tenant_id, created_at`,
        [onboardingId, code, tenantName, ownerName, note, ctx.user.userId, daysRaw])
      if (ins.rowCount) { row = ins.rows[0]; break }
    }
    if (!row) throw new AppError(500, 'ONBOARDING_CODE_CONFLICT', '生成开通码冲突，请重试')

    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, reason)
       VALUES ($1,$2,$3,'OWNER_ONBOARDING_CODE_CREATE','owner_onboarding_code',$4,$5)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, onboardingId, `签发新老板开通码(${tenantName})`])
    return formatOnboardingRow(row)
  })
}

async function revokeOnboardingCode(ctx, onboardingId) {
  requirePlatformAdmin(ctx.user)
  if (!isUuid(onboardingId)) throw E.validation('onboardingId 非法')

  return withTx(ctx.db, async (c) => {
    const cur = await c.query(
      `SELECT * FROM owner_onboarding_code WHERE onboarding_id = $1 FOR UPDATE`, [onboardingId])
    if (!cur.rowCount) throw E.notFound('老板开通码')
    const r = cur.rows[0]
    if (r.used_at) throw new AppError(409, 'ONBOARDING_CODE_USED', '该开通码已被老板使用，不可撤销')
    if (r.revoked_at) return formatOnboardingRow(r)

    const upd = await c.query(
      `UPDATE owner_onboarding_code SET revoked_at = now() WHERE onboarding_id = $1
       RETURNING onboarding_id, onboarding_code, tenant_name, owner_name, note,
                 expires_at, used_at, revoked_at, created_tenant_id, created_at`,
      [onboardingId])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, reason)
       VALUES ($1,$2,$3,'OWNER_ONBOARDING_CODE_REVOKE','owner_onboarding_code',$4,$5)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, onboardingId, `撤销未使用老板开通码(${r.tenant_name})`])
    return formatOnboardingRow(upd.rows[0])
  })
}

module.exports = {
  getPlatformUsage,
  listOnboardingCodes,
  createOnboardingCode,
  revokeOnboardingCode,
  requirePlatformAdmin
}
