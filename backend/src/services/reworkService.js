// 返工独立业务对象服务（PRD §9：关联原记录与多个原部件；绝不重复计算板块；保留核实与转新业务/取消记录）
const crypto = require('crypto')
const { E, AppError } = require('../errors')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')
const { signPhotoUrl } = require('../util/signUrl')
const pii = require('../util/pii')
const { requireOwner } = require('./storeService')
const { todayInShanghai } = require('./workRecordService')

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const hashObj = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest()

function isRealDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

async function createRework(ctx, recordId, body = {}) {
  if (!isUuid(recordId)) throw E.notFound('原施工记录')
  const user = ctx.user
  const reworkDate = body.reworkDate || todayInShanghai(ctx)
  if (!isRealDate(reworkDate)) throw E.validation('reworkDate 必须为有效日期 YYYY-MM-DD')
  if (reworkDate > todayInShanghai(ctx)) throw E.validation('返工日期不能晚于今天')
  const reason = String(body.reason || '').trim()
  if (!reason || reason.length > 300) throw E.validation('返工原因必填且不超过 300 字')
  const partIds = [...new Set((Array.isArray(body.originalPartIds) ? body.originalPartIds : []).map(String))]
  if (!partIds.length) throw E.validation('请至少选择一个原施工部件（PRD §9.3）')
  for (const id of partIds) if (!isUuid(id)) throw E.validation(`部件 ID 非法：${id}`)
  const photoIds = [...new Set((Array.isArray(body.photoIds) ? body.photoIds : []).map(String))]
  if (photoIds.length > 4) throw E.validation('返工照片最多 4 张')
  for (const id of photoIds) if (!isUuid(id)) throw new AppError(422, 'PHOTO_NOT_FOUND', `照片无效：${id}`)

  return withTx(ctx.db, async (c) => {
    const wr = await c.query(
      `SELECT w.work_record_id, w.store_id, w.painter_user_id, w.lifecycle_status, w.current_revision_id
         FROM work_record w WHERE w.work_record_id = $1 AND w.tenant_id = $2 FOR SHARE`,
      [recordId, user.tenantId])
    if (!wr.rowCount) throw E.notFound('原施工记录')
    const rec = wr.rows[0]
    const isOwner = user.roles.includes('DEALER_OWNER')
    const isSales = user.roles.includes('SALESPERSON')
    if (!isOwner) {
      if (!user.storeIds.includes(rec.store_id)) throw E.forbiddenStore()
      if (!isSales && rec.painter_user_id !== user.userId) throw E.notFound('原施工记录')
    }

    // 校验所选部件属于原施工记录的当前版本
    const itemRes = await c.query(
      `SELECT iv.work_item_id, iv.part_id, p.name
         FROM work_item_version iv JOIN part p ON p.part_id = iv.part_id
        WHERE iv.tenant_id = $1 AND iv.revision_id = $2 AND iv.part_id = ANY($3::uuid[]) AND iv.fact_status <> 'VOIDED'`,
      [user.tenantId, rec.current_revision_id, partIds])
    if (itemRes.rowCount !== partIds.length) {
      throw new AppError(422, 'PART_NOT_IN_ORIGINAL_RECORD', '所选返工部件必须属于原施工记录')
    }

    if (photoIds.length) {
      const phRes = await c.query(
        `SELECT attachment_id FROM evidence_attachment
          WHERE attachment_id = ANY($1::uuid[]) AND tenant_id = $2 AND store_id = $3 AND uploaded_by = $4`,
        [photoIds, user.tenantId, rec.store_id, user.userId])
      if (phRes.rowCount !== photoIds.length) throw new AppError(422, 'PHOTO_NOT_FOUND', '包含无效的返工照片')
    }

    const reworkId = uuidv7()
    const primaryItemId = itemRes.rows[0].work_item_id
    const ins = await c.query(
      `INSERT INTO rework_record
         (rework_id, tenant_id, original_item_id, work_record_id, store_id, rework_date, reason, status, verify_status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'OPEN','PENDING_VERIFY',$8) RETURNING created_at`,
      [reworkId, user.tenantId, primaryItemId, recordId, rec.store_id, reworkDate, reason, user.userId])

    for (const row of itemRes.rows) {
      await c.query(`INSERT INTO rework_item (rework_id, tenant_id, original_item_id, part_id) VALUES ($1,$2,$3,$4)`,
        [reworkId, user.tenantId, row.work_item_id, row.part_id])
    }
    for (const pid of photoIds) {
      await c.query(`INSERT INTO rework_photo (rework_id, tenant_id, attachment_id) VALUES ($1,$2,$3)`,
        [reworkId, user.tenantId, pid])
    }

    const eventId = uuidv7()
    const payload = { reworkId, workRecordId: recordId, storeId: rec.store_id, reworkDate, partIds, photoCount: photoIds.length, addedPanelCount: '0.000000' }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'rework_record',$3,1,'REWORK_CREATED',$4,$5,$6)`,
      [eventId, user.tenantId, reworkId, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'rework.created',$3)`,
      [uuidv7(), user.tenantId, JSON.stringify({ eventId, reworkId, recordId, reworkDate, reason })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'REWORK_CREATE','rework_record',$4,$5,$6)`,
      [uuidv7(), user.tenantId, user.userId, reworkId, hashObj(payload), reason])

    return {
      reworkId,
      workRecordId: recordId,
      storeId: rec.store_id,
      reworkDate,
      reason,
      verifyStatus: 'PENDING_VERIFY',
      addedPanelCount: '0.000000', // PRD §9.1：返工不重复计板块数
      parts: itemRes.rows.map((r) => ({ partId: r.part_id, name: r.name })),
      photos: photoIds.map((id) => ({
        photoId: id,
        url: ctx.storage ? ctx.storage.getSignedReadUrl(id, user.tenantId, `${user.tenantId}/${id}`) : signPhotoUrl(id, user.tenantId)
      })),
      createdAt: ins.rows[0].created_at.toISOString()
    }
  })
}

async function listReworks(ctx, q = {}) {
  const user = ctx.user
  const params = [user.tenantId]
  let where = 'rw.tenant_id = $1'
  if (!user.roles.includes('DEALER_OWNER')) {
    params.push(user.storeIds); where += ` AND rw.store_id = ANY($${params.length}::uuid[])`
    if (!user.roles.includes('SALESPERSON')) {
      params.push(user.userId); where += ` AND rw.created_by = $${params.length}`
    }
  }
  if (q.workRecordId) {
    if (!isUuid(q.workRecordId)) throw E.validation('workRecordId 非法')
    params.push(q.workRecordId); where += ` AND rw.work_record_id = $${params.length}`
  }
  if (q.status && ['PENDING_VERIFY', 'VERIFIED', 'CONVERTED_TO_NEW', 'CANCELLED'].includes(String(q.status))) {
    params.push(String(q.status)); where += ` AND rw.verify_status = $${params.length}`
  }

  const r = await ctx.db.query(
    `SELECT rw.rework_id, rw.tenant_id, rw.work_record_id, rw.store_id, s.name AS store_name,
            rw.rework_date, rw.reason, rw.verify_status, rw.verify_comment, rw.verified_at,
            rw.original_record_voided, rw.created_at, uc.display_name AS creator_name, uv.display_name AS verifier_name,
            rev.license_plate_cipher, rev.vin_cipher,
            COALESCE((SELECT json_agg(json_build_object('partId', ri.part_id, 'name', p.name) ORDER BY p.sort_no, p.code)
                        FROM rework_item ri JOIN part p ON p.part_id = ri.part_id WHERE ri.rework_id = rw.rework_id), '[]'::json) AS parts,
            COALESCE((SELECT json_agg(rp.attachment_id) FROM rework_photo rp WHERE rp.rework_id = rw.rework_id), '[]'::json) AS photo_ids
       FROM rework_record rw
       JOIN store s ON s.tenant_id = rw.tenant_id AND s.store_id = rw.store_id
       JOIN app_user uc ON uc.user_id = rw.created_by
       LEFT JOIN app_user uv ON uv.user_id = rw.verified_by
       LEFT JOIN work_record w ON w.tenant_id = rw.tenant_id AND w.work_record_id = rw.work_record_id
       LEFT JOIN work_record_revision rev ON rev.revision_id = w.current_revision_id
      WHERE ${where}
      ORDER BY rw.created_at DESC LIMIT 50`, params)

  return {
    items: r.rows.map((x) => ({
      reworkId: x.rework_id,
      workRecordId: x.work_record_id,
      storeId: x.store_id,
      storeName: x.store_name,
      vehicleTitle: pii.decrypt(x.license_plate_cipher) || pii.decrypt(x.vin_cipher) || null,
      reworkDate: x.rework_date,
      reason: x.reason,
      verifyStatus: x.verify_status,
      verifyComment: x.verify_comment || null,
      creatorName: x.creator_name,
      verifierName: x.verifier_name || null,
      originalRecordVoided: Boolean(x.original_record_voided),
      addedPanelCount: '0.000000',
      parts: x.parts,
      photos: (x.photo_ids || []).map((id) => ({
        photoId: id,
        url: ctx.storage ? ctx.storage.getSignedReadUrl(id, x.tenant_id, `${x.tenant_id}/${id}`) : signPhotoUrl(id, x.tenant_id)
      })),
      verifiedAt: x.verified_at ? x.verified_at.toISOString() : null,
      createdAt: x.created_at.toISOString()
    }))
  }
}

async function verifyRework(ctx, reworkId, body = {}) {
  requireOwner(ctx.user)
  if (!isUuid(reworkId)) throw E.notFound('返工记录')
  const action = String(body.action || '').toUpperCase()
  const statusMap = { VERIFY: 'VERIFIED', CONVERT_TO_NEW: 'CONVERTED_TO_NEW', CANCEL: 'CANCELLED' }
  const nextStatus = statusMap[action]
  if (!nextStatus) throw E.validation('action 必须为 VERIFY、CONVERT_TO_NEW 或 CANCEL')
  const comment = body.comment ? String(body.comment).trim().slice(0, 300) : null

  return withTx(ctx.db, async (c) => {
    const cur = await c.query(`SELECT * FROM rework_record WHERE rework_id = $1 AND tenant_id = $2 FOR UPDATE`, [reworkId, ctx.user.tenantId])
    if (!cur.rowCount) throw E.notFound('返工记录')
    const rw = cur.rows[0]
    if (rw.verify_status !== 'PENDING_VERIFY') throw E.conflict('ALREADY_VERIFIED', '该返工申请已核实处理')

    await c.query(
      `UPDATE rework_record SET verify_status = $3, status = 'CLOSED', verified_by = $4, verified_at = now(), verify_comment = $5
        WHERE rework_id = $1 AND tenant_id = $2`,
      [reworkId, ctx.user.tenantId, nextStatus, ctx.user.userId, comment])

    const eventId = uuidv7()
    const payload = { reworkId, workRecordId: rw.work_record_id, action, verifyStatus: nextStatus, comment }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'rework_record',$3,2,'REWORK_VERIFIED',$4,$5,$6)`,
      [eventId, ctx.user.tenantId, reworkId, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'rework.verified',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({ eventId, reworkId, recordId: rw.work_record_id, verifyStatus: nextStatus })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'REWORK_VERIFY','rework_record',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, reworkId, hashObj(payload), comment || nextStatus])

    return { reworkId, workRecordId: rw.work_record_id, verifyStatus: nextStatus, requireNewWorkRecord: nextStatus === 'CONVERTED_TO_NEW' }
  })
}

module.exports = { createRework, listReworks, verifyRework }
