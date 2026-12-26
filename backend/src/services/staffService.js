// 员工邀请与多门店权限管理（PRD §4：仅老板可邀请、授门店、撤权、停用；撤权立即生效）
const crypto = require('crypto')
const { E, AppError } = require('../errors')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')
const { requireOwner } = require('./storeService')

const INVITE_ROLES = new Set(['PAINTER', 'SALESPERSON'])
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 去除易混淆字符 0/O/1/I
const hashObj = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest()

function genInviteCode(len = 8) {
  const bytes = crypto.randomBytes(len)
  let out = ''
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length]
  return out
}

async function listStaff(ctx) {
  requireOwner(ctx.user)
  const members = await ctx.db.query(
    `SELECT u.user_id, u.display_name, u.status AS user_status,
            array_agg(DISTINCT m.role ORDER BY m.role) AS roles,
            bool_or(m.status = 'ACTIVE') AS member_active,
            COALESCE((SELECT json_agg(json_build_object('storeId', s.store_id, 'storeName', s.name) ORDER BY s.store_id)
                        FROM (SELECT DISTINCT g.store_id FROM permission_grant g
                               WHERE g.tenant_id = $1 AND g.user_id = u.user_id
                                 AND g.revoked_at IS NULL AND g.valid_during @> CURRENT_DATE) gs
                        JOIN store s ON s.tenant_id = $1 AND s.store_id = gs.store_id AND s.status = 'ACTIVE'), '[]'::json) AS stores
       FROM tenant_member m
       JOIN app_user u ON u.user_id = m.user_id
      WHERE m.tenant_id = $1
      GROUP BY u.user_id, u.display_name, u.status
      ORDER BY u.created_at ASC`, [ctx.user.tenantId])

  const invites = await ctx.db.query(
    `SELECT invitation_id, invite_code, role, store_ids, invitee_name, expires_at, used_by, used_at, revoked_at, created_at
       FROM staff_invitation WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 30`, [ctx.user.tenantId])

  return {
    members: members.rows.map((m) => ({
      userId: m.user_id,
      name: m.display_name,
      roles: m.roles,
      status: (m.user_status === 'ACTIVE' && m.member_active) ? 'ACTIVE' : 'DISABLED',
      stores: m.stores
    })),
    invitations: invites.rows.map((i) => ({
      invitationId: i.invitation_id,
      inviteCode: i.invite_code,
      role: i.role,
      storeIds: i.store_ids,
      inviteeName: i.invitee_name || null,
      status: i.used_at ? 'USED' : (i.revoked_at ? 'REVOKED' : (i.expires_at < new Date() ? 'EXPIRED' : 'ACTIVE')),
      expiresAt: i.expires_at.toISOString(),
      createdAt: i.created_at.toISOString()
    }))
  }
}

async function createInvitation(ctx, body = {}) {
  requireOwner(ctx.user)
  const role = String(body.role || 'PAINTER').toUpperCase()
  if (!INVITE_ROLES.has(role)) throw E.validation('邀请角色仅支持 PAINTER（漆工）或 SALESPERSON（业务员）')
  const storeIds = [...new Set((Array.isArray(body.storeIds) ? body.storeIds : []).map(String))]
  if (!storeIds.length) throw E.validation('至少选择一个授权门店')
  for (const id of storeIds) if (!isUuid(id)) throw E.validation(`门店 ID 非法：${id}`)
  const inviteeName = body.inviteeName ? String(body.inviteeName).trim().slice(0, 40) : null
  const ttlDays = Math.min(30, Math.max(1, Number.parseInt(body.expiresInDays, 10) || 7))

  return withTx(ctx.db, async (c) => {
    const sRes = await c.query(
      `SELECT store_id FROM store WHERE tenant_id = $1 AND store_id = ANY($2::uuid[]) AND status = 'ACTIVE'`,
      [ctx.user.tenantId, storeIds])
    if (sRes.rowCount !== storeIds.length) throw E.validation('包含不存在或未启用的门店')

    const invitationId = uuidv7()
    const inviteCode = genInviteCode(8)
    const ins = await c.query(
      `INSERT INTO staff_invitation (invitation_id, tenant_id, invite_code, role, store_ids, invitee_name, created_by, expires_at)
       VALUES ($1,$2,$3,$4,$5::uuid[],$6,$7, now() + make_interval(days => $8)) RETURNING expires_at, created_at`,
      [invitationId, ctx.user.tenantId, inviteCode, role, storeIds, inviteeName, ctx.user.userId, ttlDays])

    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'STAFF_INVITE_CREATE','staff_invitation',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, invitationId, hashObj({ role, storeIds, inviteeName }), `邀请${role}`])

    return {
      invitationId,
      inviteCode,
      role,
      storeIds,
      inviteeName,
      expiresAt: ins.rows[0].expires_at.toISOString(),
      createdAt: ins.rows[0].created_at.toISOString()
    }
  })
}

async function revokeInvitation(ctx, invitationId) {
  requireOwner(ctx.user)
  if (!isUuid(invitationId)) throw E.notFound('邀请记录')
  const r = await ctx.db.query(
    `UPDATE staff_invitation SET revoked_at = now()
      WHERE invitation_id = $1 AND tenant_id = $2 AND used_at IS NULL AND revoked_at IS NULL RETURNING invitation_id`,
    [invitationId, ctx.user.tenantId])
  if (!r.rowCount) throw E.conflict('INVITATION_NOT_ACTIVE', '邀请码已使用、已撤销或不存在')
  return { invitationId, status: 'REVOKED' }
}

async function updateMemberStores(ctx, targetUserId, body = {}) {
  requireOwner(ctx.user)
  if (!isUuid(targetUserId)) throw E.notFound('员工')
  const storeIds = [...new Set((Array.isArray(body.storeIds) ? body.storeIds : []).map(String))]
  for (const id of storeIds) if (!isUuid(id)) throw E.validation(`门店 ID 非法：${id}`)

  return withTx(ctx.db, async (c) => {
    const m = await c.query(`SELECT role FROM tenant_member WHERE tenant_id = $1 AND user_id = $2`, [ctx.user.tenantId, targetUserId])
    if (!m.rowCount) throw E.notFound('员工')
    if (storeIds.length) {
      const sRes = await c.query(`SELECT store_id FROM store WHERE tenant_id = $1 AND store_id = ANY($2::uuid[])`, [ctx.user.tenantId, storeIds])
      if (sRes.rowCount !== storeIds.length) throw E.validation('包含不属于本经销商的门店')
    }
    const before = (await c.query(
      `SELECT DISTINCT store_id FROM permission_grant WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [ctx.user.tenantId, targetUserId])).rows.map((r) => r.store_id).sort()

    // 撤销不在目标列表中的现有授权（撤权后下次请求立即失效）
    await c.query(
      `UPDATE permission_grant SET revoked_at = now()
        WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL AND NOT (store_id = ANY($3::uuid[]))`,
      [ctx.user.tenantId, targetUserId, storeIds])

    const existing = new Set((await c.query(
      `SELECT store_id FROM permission_grant WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL AND valid_during @> CURRENT_DATE`,
      [ctx.user.tenantId, targetUserId])).rows.map((r) => r.store_id))

    const roles = m.rows.map((x) => x.role)
    const cap = roles.includes('DEALER_OWNER') ? 'WORK_RECORD_VIEW_ALL'
      : (roles.includes('SALESPERSON') ? 'WORK_RECORD_STORE_VIEW' : 'WORK_RECORD_CREATE')
    for (const sid of storeIds) {
      if (existing.has(sid)) continue
      await c.query(
        `INSERT INTO permission_grant (grant_id, tenant_id, user_id, store_id, capability, granted_by)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [uuidv7(), ctx.user.tenantId, targetUserId, sid, cap, ctx.user.userId])
    }

    const after = storeIds.slice().sort()
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, before_hash, after_hash, reason)
       VALUES ($1,$2,$3,'STAFF_STORES_UPDATE','app_user',$4,$5,$6,$7)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, targetUserId, hashObj(before), hashObj(after),
        String(body.reason || '调整门店授权').slice(0, 200)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'staff.grants_updated',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({ userId: targetUserId, storeCount: after.length })])
    return { userId: targetUserId, storeIds: after }
  })
}

async function updateMemberStatus(ctx, targetUserId, body = {}) {
  requireOwner(ctx.user)
  if (!isUuid(targetUserId)) throw E.notFound('员工')
  const status = String(body.status || '').toUpperCase()
  if (!['ACTIVE', 'DISABLED'].includes(status)) throw E.validation('status 必须为 ACTIVE 或 DISABLED')
  if (targetUserId === ctx.user.userId && status === 'DISABLED') {
    throw new AppError(422, 'CANNOT_DISABLE_SELF', '不能停用当前登录的老板本人账号')
  }
  return withTx(ctx.db, async (c) => {
    const r = await c.query(
      `UPDATE tenant_member SET status = $3 WHERE tenant_id = $1 AND user_id = $2 RETURNING user_id`,
      [ctx.user.tenantId, targetUserId, status])
    if (!r.rowCount) throw E.notFound('员工')
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'STAFF_STATUS_UPDATE','app_user',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, targetUserId, hashObj({ status }), `员工状态调整为 ${status}`])
    return { userId: targetUserId, status }
  })
}

module.exports = { listStaff, createInvitation, revokeInvitation, updateMemberStores, updateMemberStatus }
