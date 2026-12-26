// 月度施工清单服务（PRD 第10–11章：互斥统计桶准入、不可变清单版本、CAS发布、关账与授权重开）
const crypto = require('crypto')
const { E, AppError } = require('../errors')
const { parseWire, toWire } = require('../decimal')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')
const pii = require('../util/pii')
const { requireOwner } = require('./storeService')

const YM_RE = /^\d{4}-\d{2}$/
const hashObj = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest()

function parseWorkMonth(ym) {
  if (typeof ym !== 'string' || !YM_RE.test(ym)) throw E.validation('workMonth 必须为 YYYY-MM')
  const [y, m] = ym.split('-').map(Number)
  if (m < 1 || m > 12 || y < 2020 || y > 2100) throw E.validation('workMonth 日期非法')
  return `${ym}-01`
}

async function assertManifestReadAccess(ctx, db, storeId) {
  const { user } = ctx
  if (!user.roles.includes('DEALER_OWNER') && !user.roles.includes('SALESPERSON')) {
    throw E.forbidden('漆工不可访问月度施工清单管理（PRD §4.4）')
  }
  if (!isUuid(storeId)) throw E.notFound('门店')
  const st = await db.query('SELECT store_id, name FROM store WHERE store_id = $1 AND tenant_id = $2', [storeId, user.tenantId])
  if (!st.rowCount) throw E.notFound('门店')
  if (!user.roles.includes('DEALER_OWNER') && !user.storeIds.includes(storeId)) throw E.forbiddenStore()
  return { storeId: st.rows[0].store_id, name: st.rows[0].name }
}

// PRD §10.3 & §10.4：严格按 5 级优先级把每个部件行归入唯一互斥统计桶（绝不重复计量、绝不遗漏）
async function computeMonthBuckets(db, tenantId, storeId, workMonthDate) {
  const rows = (await db.query(
    `SELECT w.work_record_id, w.serial_no, w.lifecycle_status, w.painter_user_id, up.display_name AS painter_name,
            r.revision_id, r.completed_date, r.backfill_status, r.is_backfill,
            r.license_plate_cipher, r.vin_cipher, r.work_order_no, r.vehicle_identity_photo_id,
            wi.work_item_id, iv.item_version_id, iv.part_id, p.name AS part_name,
            iv.rule_version_id, iv.rule_status, iv.block_qty::text AS block_qty,
            iv.is_special, iv.evidence_status, iv.fact_status,
            cp.name AS project_name,
            EXISTS (SELECT 1 FROM correction_request cr
                     WHERE cr.tenant_id = w.tenant_id AND cr.work_record_id = w.work_record_id AND cr.status = 'PENDING') AS has_pending_correction,
            (SELECT count(*)::int FROM rework_record rw
              WHERE rw.tenant_id = w.tenant_id AND rw.work_record_id = w.work_record_id AND rw.verify_status = 'VERIFIED') AS verified_reworks
       FROM work_record w
       JOIN work_record_revision r ON r.revision_id = w.current_revision_id
       JOIN app_user up ON up.user_id = w.painter_user_id
       JOIN work_item wi ON wi.tenant_id = w.tenant_id AND wi.work_record_id = w.work_record_id
       JOIN work_item_version iv ON iv.item_version_id = wi.current_version_id
       JOIN part p ON p.part_id = iv.part_id
       LEFT JOIN contract_rule_version crv ON crv.rule_version_id = iv.rule_version_id
       LEFT JOIN contract_project cp ON cp.project_id = crv.project_id
      WHERE w.tenant_id = $1 AND w.store_id = $2 AND r.completion_month = $3::date
      ORDER BY r.completed_date ASC, w.serial_no ASC, p.sort_no ASC`,
    [tenantId, storeId, workMonthDate])).rows

  let formalMicros = 0n
  const counts = { FORMAL: 0, PENDING_RULE: 0, DEFERRED: 0, EXCLUDED: 0 }
  const items = rows.map((x) => {
    let bucket
    let bucketReason = null
    // 优先级 1：已作废、已驳回或已取代
    if (x.lifecycle_status === 'VOIDED' || x.fact_status === 'VOIDED') {
      bucket = 'EXCLUDED'
      bucketReason = 'VOIDED_OR_SUPERSEDED'
    } else if (x.backfill_status === 'REJECTED') {
      bucket = 'EXCLUDED'
      bucketReason = 'BACKFILL_REJECTED'
    // 优先级 2：无有效合同规则 → 待定板块
    } else if (x.rule_status === 'NO_EFFECTIVE_RULE' || x.block_qty == null) {
      bucket = 'PENDING_RULE'
      bucketReason = 'NO_EFFECTIVE_RULE'
    // 优先级 3：审批或证据或更正未完成 → 暂缓处理桶
    } else if (x.backfill_status === 'PENDING_APPROVAL') {
      bucket = 'DEFERRED'
      bucketReason = 'BACKFILL_PENDING_APPROVAL'
    } else if (x.evidence_status === 'PHOTO_REQUIRED_MISSING') {
      bucket = 'DEFERRED'
      bucketReason = 'SPECIAL_PHOTO_MISSING'
    } else if (x.has_pending_correction) {
      bucket = 'DEFERRED'
      bucketReason = 'CORRECTION_PENDING'
    } else if (!x.license_plate_cipher && !x.vin_cipher && !x.work_order_no && !x.vehicle_identity_photo_id) {
      bucket = 'DEFERRED'
      bucketReason = 'VEHICLE_IDENTITY_MISSING'
    // 优先级 4：满足全部 11 项准入条件 → 已入清单可申报桶
    } else {
      bucket = 'FORMAL'
      formalMicros += parseWire(x.block_qty)
    }
    counts[bucket] += 1
    const qtyWire = x.block_qty != null ? x.block_qty : '0.000000'
    return {
      itemVersionId: x.item_version_id,
      workRecordId: x.work_record_id,
      serialNo: Number(x.serial_no),
      completedDate: x.completed_date,
      vehicleTitle: pii.decrypt(x.license_plate_cipher) || pii.decrypt(x.vin_cipher) || x.work_order_no || '车辆身份照',
      partId: x.part_id,
      partName: x.part_name,
      projectName: x.project_name || null,
      ruleVersionId: x.rule_version_id || null,
      painterName: x.painter_name,
      evidenceStatus: x.evidence_status,
      isBackfill: Boolean(x.is_backfill),
      verifiedReworks: x.verified_reworks,
      bucket,
      bucketReason,
      qty: qtyWire
    }
  })

  // 当月已核实返工数（独立非计费桶，不增加正式板块数 R，PRD §9.1 / §10.4）
  const rwRes = await db.query(
    `SELECT count(*)::int AS n FROM rework_record
      WHERE tenant_id = $1 AND store_id = $2 AND verify_status = 'VERIFIED'
        AND (rework_date - (EXTRACT(DAY FROM rework_date)::int - 1)) = $3::date`,
    [tenantId, storeId, workMonthDate])

  return {
    formalTotalQty: toWire(formalMicros), // 正式 R（固定 6 位小数）
    counts: { ...counts, REWORK: rwRes.rows[0].n },
    items
  }
}

async function previewManifest(ctx, storeId, workMonth) {
  const store = await assertManifestReadAccess(ctx, ctx.db, storeId)
  const wmDate = parseWorkMonth(workMonth)
  const bucketed = await computeMonthBuckets(ctx.db, ctx.user.tenantId, storeId, wmDate)
  return { storeId, storeName: store.name, workMonth, ...bucketed }
}

async function listManifests(ctx, storeId) {
  const store = await assertManifestReadAccess(ctx, ctx.db, storeId)
  const r = await ctx.db.query(
    `SELECT m.manifest_id, to_char(m.work_month, 'YYYY-MM') AS work_month, m.row_version,
            v.manifest_version_id, v.version_no, v.status, v.close_status, v.total_qty::text AS total_qty,
            v.formal_item_count, v.pending_rule_count, v.deferred_count, v.excluded_count, v.rework_count,
            v.change_reason, v.created_at, v.closed_at
       FROM manifest m
       JOIN manifest_version v ON v.manifest_version_id = m.current_version_id
      WHERE m.tenant_id = $1 AND m.store_id = $2
      ORDER BY m.work_month DESC`, [ctx.user.tenantId, storeId])
  return {
    storeId,
    storeName: store.name,
    items: r.rows.map((x) => ({
      manifestId: x.manifest_id,
      workMonth: x.work_month,
      rowVersion: Number(x.row_version),
      currentVersionId: x.manifest_version_id,
      versionNo: x.version_no,
      status: x.status,
      closeStatus: x.close_status,
      totalQty: x.total_qty,
      counts: {
        FORMAL: x.formal_item_count, PENDING_RULE: x.pending_rule_count,
        DEFERRED: x.deferred_count, EXCLUDED: x.excluded_count, REWORK: x.rework_count
      },
      changeReason: x.change_reason || null,
      publishedAt: x.created_at.toISOString(),
      closedAt: x.closed_at ? x.closed_at.toISOString() : null
    }))
  }
}

async function getManifest(ctx, storeId, workMonth) {
  const store = await assertManifestReadAccess(ctx, ctx.db, storeId)
  const wmDate = parseWorkMonth(workMonth)
  const mRes = await ctx.db.query(
    `SELECT manifest_id, row_version, current_version_id FROM manifest
      WHERE tenant_id = $1 AND store_id = $2 AND work_month = $3::date`,
    [ctx.user.tenantId, storeId, wmDate])
  if (!mRes.rowCount) {
    return { storeId, storeName: store.name, workMonth, published: false, current: null, versions: [], items: [] }
  }
  const m = mRes.rows[0]
  const vRes = await ctx.db.query(
    `SELECT manifest_version_id, version_no, status, close_status, total_qty::text AS total_qty,
            formal_item_count, pending_rule_count, deferred_count, excluded_count, rework_count,
            change_reason, created_at, closed_at
       FROM manifest_version WHERE tenant_id = $1 AND manifest_id = $2 ORDER BY version_no DESC`,
    [ctx.user.tenantId, m.manifest_id])
  const itemsRes = await ctx.db.query(
    `SELECT mi.item_version_id, mi.bucket, mi.bucket_reason, mi.qty::text AS qty,
            iv.part_id, p.name AS part_name, iv.evidence_status, iv.rule_version_id,
            r.completed_date, r.license_plate_cipher, r.vin_cipher, r.work_order_no, w.work_record_id, w.serial_no
       FROM manifest_item mi
       JOIN work_item_version iv ON iv.item_version_id = mi.item_version_id
       JOIN work_item wi ON wi.work_item_id = iv.work_item_id
       JOIN work_record w ON w.work_record_id = wi.work_record_id
       JOIN work_record_revision r ON r.revision_id = iv.revision_id
       JOIN part p ON p.part_id = iv.part_id
      WHERE mi.tenant_id = $1 AND mi.manifest_version_id = $2
      ORDER BY mi.bucket ASC, r.completed_date ASC, w.serial_no ASC`,
    [ctx.user.tenantId, m.current_version_id])

  const versions = vRes.rows.map((v) => ({
    manifestVersionId: v.manifest_version_id,
    versionNo: v.version_no,
    status: v.status,
    closeStatus: v.close_status,
    totalQty: v.total_qty,
    counts: {
      FORMAL: v.formal_item_count, PENDING_RULE: v.pending_rule_count,
      DEFERRED: v.deferred_count, EXCLUDED: v.excluded_count, REWORK: v.rework_count
    },
    changeReason: v.change_reason || null,
    publishedAt: v.created_at.toISOString(),
    closedAt: v.closed_at ? v.closed_at.toISOString() : null
  }))
  return {
    storeId,
    storeName: store.name,
    workMonth,
    published: true,
    manifestId: m.manifest_id,
    rowVersion: Number(m.row_version),
    current: versions[0] || null,
    versions,
    items: itemsRes.rows.map((it) => ({
      itemVersionId: it.item_version_id,
      workRecordId: it.work_record_id,
      serialNo: Number(it.serial_no),
      completedDate: it.completed_date,
      vehicleTitle: pii.decrypt(it.license_plate_cipher) || pii.decrypt(it.vin_cipher) || it.work_order_no || '车辆身份照',
      partId: it.part_id,
      partName: it.part_name,
      evidenceStatus: it.evidence_status,
      ruleVersionId: it.rule_version_id,
      bucket: it.bucket,
      bucketReason: it.bucket_reason || null,
      qty: it.qty
    }))
  }
}

// 发布/修订月度清单（仅老板；不可变新版本 + CAS 切换 current_version_id）
async function publishManifest(ctx, storeId, workMonth, body = {}) {
  requireOwner(ctx.user)
  const store = await assertManifestReadAccess(ctx, ctx.db, storeId)
  const wmDate = parseWorkMonth(workMonth)
  const reason = String(body.reason || '发布月度施工清单').trim().slice(0, 300)

  return withTx(ctx.db, async (c) => {
    const bucketed = await computeMonthBuckets(c, ctx.user.tenantId, storeId, wmDate)

    // 锁定或新建 manifest 根对象
    let mRes = await c.query(
      `SELECT m.manifest_id, m.row_version, m.current_version_id, v.version_no, v.close_status
         FROM manifest m LEFT JOIN manifest_version v ON v.manifest_version_id = m.current_version_id
        WHERE m.tenant_id = $1 AND m.store_id = $2 AND m.work_month = $3::date FOR UPDATE OF m`,
      [ctx.user.tenantId, storeId, wmDate])

    const newVerId = uuidv7()
    let manifestId
    let versionNo
    let previousVersionId = null
    let closeStatus = 'OPEN'

    if (!mRes.rowCount) {
      if (body.expectedRowVersion != null && Number(body.expectedRowVersion) !== 0) {
        throw E.conflict('VERSION_CONFLICT', '清单版本不匹配，请刷新后重试')
      }
      manifestId = uuidv7()
      versionNo = 1
      await c.query(
        `INSERT INTO manifest (manifest_id, tenant_id, store_id, work_month, current_version_id)
         VALUES ($1,$2,$3,$4::date,$5)`, [manifestId, ctx.user.tenantId, storeId, wmDate, newVerId])
    } else {
      const m = mRes.rows[0]
      if (body.expectedRowVersion != null && Number(body.expectedRowVersion) !== Number(m.row_version)) {
        throw E.conflict('VERSION_CONFLICT', '清单已被他人更新，请刷新后重试')
      }
      if (m.close_status === 'CLOSED') {
        throw E.conflict('MANIFEST_CLOSED', '该月度清单已关账，请先执行“重新开启”后再修订发布（PRD §11.5）')
      }
      manifestId = m.manifest_id
      versionNo = (m.version_no || 0) + 1
      previousVersionId = m.current_version_id
      closeStatus = m.close_status === 'REVISED' ? 'REVISED' : 'OPEN'
    }

    await c.query(
      `INSERT INTO manifest_version
         (manifest_version_id, tenant_id, manifest_id, version_no, previous_version_id, status, close_status,
          total_qty, formal_item_count, pending_rule_count, deferred_count, excluded_count, rework_count,
          change_reason, created_by)
       VALUES ($1,$2,$3,$4,$5,'PUBLISHED',$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [newVerId, ctx.user.tenantId, manifestId, versionNo, previousVersionId, closeStatus,
        bucketed.formalTotalQty, bucketed.counts.FORMAL, bucketed.counts.PENDING_RULE,
        bucketed.counts.DEFERRED, bucketed.counts.EXCLUDED, bucketed.counts.REWORK, reason, ctx.user.userId])

    for (const it of bucketed.items) {
      await c.query(
        `INSERT INTO manifest_item (manifest_version_id, tenant_id, item_version_id, bucket, bucket_reason, qty)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [newVerId, ctx.user.tenantId, it.itemVersionId, it.bucket, it.bucketReason, it.qty])
    }

    if (mRes.rowCount) {
      const cas = await c.query(
        `UPDATE manifest SET current_version_id = $3, row_version = row_version + 1
          WHERE manifest_id = $1 AND tenant_id = $2 AND row_version = $4`,
        [manifestId, ctx.user.tenantId, newVerId, mRes.rows[0].row_version])
      if (cas.rowCount !== 1) throw E.conflict('VERSION_CONFLICT', '并发发布冲突，请重试')
    }

    const eventId = uuidv7()
    const payload = { manifestId, manifestVersionId: newVerId, storeId, workMonth, versionNo, totalQty: bucketed.formalTotalQty, counts: bucketed.counts, closeStatus }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'manifest',$3,$4,'MANIFEST_PUBLISHED',$5,$6,$7)`,
      [eventId, ctx.user.tenantId, manifestId, versionNo, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'manifest.published',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({ eventId, manifestId, storeId, storeName: store.name, workMonth, versionNo, totalQty: bucketed.formalTotalQty })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'MANIFEST_PUBLISH','manifest',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, manifestId, hashObj(payload), reason])

    return { manifestId, manifestVersionId: newVerId, storeId, workMonth, versionNo, closeStatus, totalQty: bucketed.formalTotalQty, counts: bucketed.counts }
  })
}

// 关账与授权重开（PRD §11.5 / §4.2 / §4.3：仅老板；原关账版本永久只读保留，通过追加新版本 + CAS 切换状态）
async function transitionCloseStatus(ctx, storeId, workMonth, targetCloseStatus, body = {}) {
  requireOwner(ctx.user)
  const store = await assertManifestReadAccess(ctx, ctx.db, storeId)
  const wmDate = parseWorkMonth(workMonth)
  const reason = String(body.reason || '').trim()
  if (targetCloseStatus === 'REVISED' && !reason) throw E.validation('重新开启已关账清单必须填写原因（PRD §11.5）')

  return withTx(ctx.db, async (c) => {
    const mRes = await c.query(
      `SELECT m.manifest_id, m.row_version, m.current_version_id, v.*
         FROM manifest m JOIN manifest_version v ON v.manifest_version_id = m.current_version_id
        WHERE m.tenant_id = $1 AND m.store_id = $2 AND m.work_month = $3::date FOR UPDATE OF m`,
      [ctx.user.tenantId, storeId, wmDate])
    if (!mRes.rowCount) throw new AppError(404, 'MANIFEST_NOT_PUBLISHED', '该月份尚未发布施工清单')
    const cur = mRes.rows[0]
    if (body.expectedRowVersion != null && Number(body.expectedRowVersion) !== Number(cur.row_version)) {
      throw E.conflict('VERSION_CONFLICT', '清单已被他人更新，请刷新后重试')
    }
    if (targetCloseStatus === 'CLOSED' && cur.close_status === 'CLOSED') {
      throw E.conflict('ALREADY_CLOSED', '该月度清单已处于关账状态')
    }
    if (targetCloseStatus === 'REVISED' && cur.close_status !== 'CLOSED') {
      throw E.conflict('NOT_CLOSED', '仅已关账清单需要重新开启')
    }

    const newVerId = uuidv7()
    const nextVerNo = cur.version_no + 1
    await c.query(
      `INSERT INTO manifest_version
         (manifest_version_id, tenant_id, manifest_id, version_no, previous_version_id, status, close_status,
          total_qty, formal_item_count, pending_rule_count, deferred_count, excluded_count, rework_count,
          change_reason, created_by, closed_at, closed_by)
       VALUES ($1,$2,$3,$4,$5,'PUBLISHED',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [newVerId, ctx.user.tenantId, cur.manifest_id, nextVerNo, cur.current_version_id, targetCloseStatus,
        cur.total_qty, cur.formal_item_count, cur.pending_rule_count, cur.deferred_count,
        cur.excluded_count, cur.rework_count, reason || (targetCloseStatus === 'CLOSED' ? '月度清单关账' : '重开清单'),
        ctx.user.userId, targetCloseStatus === 'CLOSED' ? new Date() : null, targetCloseStatus === 'CLOSED' ? ctx.user.userId : null])

    // 复制原版本明细至新只读快照（保持每版本自包含可独立还原）
    await c.query(
      `INSERT INTO manifest_item (manifest_version_id, tenant_id, item_version_id, bucket, bucket_reason, qty)
       SELECT $1, tenant_id, item_version_id, bucket, bucket_reason, qty
         FROM manifest_item WHERE tenant_id = $2 AND manifest_version_id = $3`,
      [newVerId, ctx.user.tenantId, cur.current_version_id])

    const cas = await c.query(
      `UPDATE manifest SET current_version_id = $3, row_version = row_version + 1
        WHERE manifest_id = $1 AND tenant_id = $2 AND row_version = $4`,
      [cur.manifest_id, ctx.user.tenantId, newVerId, cur.row_version])
    if (cas.rowCount !== 1) throw E.conflict('VERSION_CONFLICT', '并发版本冲突，请重试')

    const eventType = targetCloseStatus === 'CLOSED' ? 'MANIFEST_CLOSED' : 'MANIFEST_REOPENED'
    const topic = targetCloseStatus === 'CLOSED' ? 'manifest.closed' : 'manifest.reopened'
    const eventId = uuidv7()
    const payload = { manifestId: cur.manifest_id, manifestVersionId: newVerId, versionNo: nextVerNo, closeStatus: targetCloseStatus, totalQty: cur.total_qty, reason }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'manifest',$3,$4,$5,$6,$7,$8)`,
      [eventId, ctx.user.tenantId, cur.manifest_id, nextVerNo, eventType, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,$3,$4)`,
      [uuidv7(), ctx.user.tenantId, topic, JSON.stringify({ eventId, storeId, storeName: store.name, workMonth, versionNo: nextVerNo, closeStatus: targetCloseStatus })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,$4,'manifest',$5,$6,$7)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, eventType, cur.manifest_id, hashObj(payload), reason || eventType])

    return { manifestId: cur.manifest_id, manifestVersionId: newVerId, workMonth, versionNo: nextVerNo, closeStatus: targetCloseStatus, totalQty: String(cur.total_qty) }
  })
}

module.exports = {
  previewManifest,
  listManifests,
  getManifest,
  publishManifest,
  closeManifest: (ctx, storeId, wm, body) => transitionCloseStatus(ctx, storeId, wm, 'CLOSED', body),
  reopenManifest: (ctx, storeId, wm, body) => transitionCloseStatus(ctx, storeId, wm, 'REVISED', body)
}
