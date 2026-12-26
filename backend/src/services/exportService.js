// 审计化脱敏数据导出服务（Stage 4 生产就绪：角色隔离、PII 默认脱敏、仅老板可附原因导出明文、SHA-256 留痕）
const crypto = require('crypto')
const { E } = require('../errors')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')
const pii = require('../util/pii')

const EXPORT_TYPES = new Set(['WORK_RECORDS', 'MANIFEST', 'SETTLEMENT', 'RECONCILIATION'])
const FORMATS = new Set(['CSV', 'JSON'])
const YM_RE = /^\d{4}-\d{2}$/

function csvCell(v) {
  const s = v == null ? '' : String(v)
  // 防 CSV 公式注入（Excel =/+/-/@ 开头加单引号）并按 RFC 4180 转义
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

function toCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')]
  for (const r of rows) {
    lines.push(headers.map((h) => csvCell(r[h])).join(','))
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

async function assertExportAccess(ctx, storeId, exportType, maskPii, reason) {
  const { user, db } = ctx
  if (!isUuid(storeId)) throw E.notFound('门店')
  const st = await db.query('SELECT store_id, name FROM store WHERE store_id = $1 AND tenant_id = $2', [storeId, user.tenantId])
  if (!st.rowCount) throw E.notFound('门店')

  const isOwner = user.roles.includes('DEALER_OWNER')
  const isSales = user.roles.includes('SALESPERSON')
  if (!isOwner && !user.storeIds.includes(storeId)) throw E.forbiddenStore()

  // 权限红线（PRD §4.4）：漆工严禁导出清单、结算与对账数据
  if (!isOwner && !isSales && exportType !== 'WORK_RECORDS') {
    throw E.forbidden('漆工不可导出内部清单、结算或对账数据（PRD §4.4）')
  }
  // PII 保护：仅老板可申请非脱敏明文导出，且必须填写审计原因
  if (!maskPii) {
    if (!isOwner) throw E.forbidden('仅老板可导出未脱敏明文 PII 数据')
    if (!reason) throw E.validation('非脱敏明文导出必须填写审计原因 reason')
  }
  return { storeId: st.rows[0].store_id, storeName: st.rows[0].name, isOwner, isSales }
}

async function createExport(ctx, storeId, body = {}) {
  const exportType = String(body.exportType || '').toUpperCase()
  if (!EXPORT_TYPES.has(exportType)) throw E.validation('exportType 必须为 WORK_RECORDS/MANIFEST/SETTLEMENT/RECONCILIATION')
  const format = String(body.format || 'CSV').toUpperCase()
  if (!FORMATS.has(format)) throw E.validation('format 必须为 CSV 或 JSON')
  const maskPii = body.maskPii === undefined ? true : Boolean(body.maskPii)
  const reason = body.reason ? String(body.reason).trim().slice(0, 300) : null
  const workMonth = body.workMonth ? String(body.workMonth) : null
  if (workMonth && !YM_RE.test(workMonth)) throw E.validation('workMonth 必须为 YYYY-MM')
  const period = body.period ? String(body.period) : null
  if (period && !YM_RE.test(period)) throw E.validation('period 必须为 YYYY-MM')

  const access = await assertExportAccess(ctx, storeId, exportType, maskPii, reason)

  let headers = []
  let rows = []
  const paramsUsed = { workMonth, period, scopeId: body.scopeId || null }

  if (exportType === 'WORK_RECORDS') {
    const qParams = [ctx.user.tenantId, storeId]
    let where = 'w.tenant_id = $1 AND w.store_id = $2'
    if (workMonth) { qParams.push(`${workMonth}-01`); where += ` AND r.completion_month = $${qParams.length}::date` }
    if (!access.isOwner && !access.isSales) { qParams.push(ctx.user.userId); where += ` AND w.painter_user_id = $${qParams.length}` }
    const res = await ctx.db.query(
      `SELECT w.serial_no, to_char(r.completed_date, 'YYYY-MM-DD') AS completed_date,
              r.license_plate_cipher, r.vin_cipher, r.work_order_no,
              u.display_name AS painter_name, r.calc_status, r.backfill_status,
              COALESCE(r.panel_total::text, '') AS panel_total
         FROM work_record w
         JOIN work_record_revision r ON r.revision_id = w.current_revision_id
         JOIN app_user u ON u.user_id = w.painter_user_id
        WHERE ${where}
        ORDER BY r.completed_date ASC, w.serial_no ASC`, qParams)
    headers = ['serialNo', 'completedDate', 'licensePlate', 'vin', 'workOrderNo', 'painterName', 'calcStatus', 'backfillStatus', 'panelTotal']
    rows = res.rows.map((x) => {
      const plate = pii.decrypt(x.license_plate_cipher)
      const vin = pii.decrypt(x.vin_cipher)
      return {
        serialNo: Number(x.serial_no),
        completedDate: x.completed_date,
        licensePlate: maskPii ? (pii.maskPlate(plate) || '') : (plate || ''),
        vin: maskPii ? (pii.maskVin(vin) || '') : (vin || ''),
        workOrderNo: x.work_order_no || '',
        painterName: x.painter_name,
        calcStatus: x.calc_status,
        backfillStatus: x.backfill_status,
        panelTotal: x.panel_total
      }
    })
  } else if (exportType === 'MANIFEST') {
    if (!workMonth) throw E.validation('导出月度施工清单必须提供 workMonth (YYYY-MM)')
    const res = await ctx.db.query(
      `SELECT mv.version_no, mv.close_status, mi.bucket, mi.bucket_reason, mi.qty::text AS qty,
              p.name AS part_name, to_char(r.completed_date, 'YYYY-MM-DD') AS completed_date,
              r.license_plate_cipher, r.vin_cipher, r.work_order_no
         FROM manifest m
         JOIN manifest_version mv ON mv.manifest_version_id = m.current_version_id
         JOIN manifest_item mi ON mi.manifest_version_id = mv.manifest_version_id
         JOIN work_item_version iv ON iv.item_version_id = mi.item_version_id
         JOIN work_record_revision r ON r.revision_id = iv.revision_id
         JOIN part p ON p.part_id = iv.part_id
        WHERE m.tenant_id = $1 AND m.store_id = $2 AND m.work_month = $3::date
        ORDER BY mi.bucket ASC, r.completed_date ASC`,
      [ctx.user.tenantId, storeId, `${workMonth}-01`])
    headers = ['versionNo', 'closeStatus', 'bucket', 'bucketReason', 'completedDate', 'vehicle', 'partName', 'qty']
    rows = res.rows.map((x) => {
      const rawVeh = pii.decrypt(x.license_plate_cipher) || pii.decrypt(x.vin_cipher) || x.work_order_no || '车辆身份照'
      const plate = pii.decrypt(x.license_plate_cipher)
      const vin = pii.decrypt(x.vin_cipher)
      const vehicle = maskPii
        ? (plate ? pii.maskPlate(plate) : (vin ? pii.maskVin(vin) : (x.work_order_no || '车辆身份照')))
        : rawVeh
      return {
        versionNo: x.version_no,
        closeStatus: x.close_status,
        bucket: x.bucket,
        bucketReason: x.bucket_reason || '',
        completedDate: x.completed_date,
        vehicle,
        partName: x.part_name,
        qty: x.qty
      }
    })
  } else if (exportType === 'SETTLEMENT') {
    const qParams = [ctx.user.tenantId, storeId]
    let filter = ''
    if (period) { qParams.push(`${period}-01`); filter = ` AND b.period = $${qParams.length}::date` }
    const res = await ctx.db.query(
      `SELECT to_char(b.period, 'YYYY-MM') AS period, to_char(b.work_month, 'YYYY-MM') AS work_month,
              v.version_no, v.relation_type, v.is_effective, v.total_qty::text AS total_qty,
              v.remaining_pool_qty::text AS remaining_pool_qty, v.source_key, v.reason
         FROM settlement_version v JOIN settlement_batch b ON b.batch_id = v.batch_id
        WHERE v.tenant_id = $1 AND b.store_id = $2 ${filter}
        ORDER BY b.period DESC, v.version_no DESC`, qParams)
    headers = ['period', 'workMonth', 'versionNo', 'relationType', 'isEffective', 'totalQty', 'remainingPoolQty', 'sourceKey', 'reason']
    rows = res.rows.map((x) => ({
      period: x.period,
      workMonth: x.work_month || '',
      versionNo: x.version_no,
      relationType: x.relation_type,
      isEffective: x.is_effective ? 'TRUE' : 'FALSE',
      totalQty: x.total_qty,
      remainingPoolQty: x.remaining_pool_qty,
      sourceKey: x.source_key || '',
      reason: x.reason || ''
    }))
  } else if (exportType === 'RECONCILIATION') {
    const qParams = [ctx.user.tenantId, storeId]
    let filter = ''
    if (body.scopeId) {
      if (!isUuid(body.scopeId)) throw E.validation('scopeId 非法')
      qParams.push(body.scopeId)
      filter = ` AND sc.scope_id = $${qParams.length}`
    }
    const res = await ctx.db.query(
      `SELECT sc.scope_id, sc.title, r.snapshot_version, r.content_hash, r.envelope_hash,
              r.previous_hash, r.published_at, r.content->'metrics' AS metrics
         FROM g6_snapshot_hash_record r
         JOIN reconciliation_scope sc ON sc.tenant_id = r.tenant_id AND sc.scope_id = r.publication_object_id
        WHERE r.tenant_id = $1 AND sc.store_id = $2 ${filter}
        ORDER BY r.published_at DESC`, qParams)
    headers = ['scopeId', 'title', 'snapshotVersion', 'R0', 'S0', 'R', 'S', 'E_current', 'P', 'N', 'contentHash', 'envelopeHash', 'publishedAt']
    rows = res.rows.map((x) => {
      const m = x.metrics || {}
      return {
        scopeId: x.scope_id,
        title: x.title,
        snapshotVersion: Number(x.snapshot_version),
        R0: m.R0 || '', S0: m.S0 || '', R: m.R || '', S: m.S || '',
        E_current: m.E_current || '', P: m.P || '', N: m.N || '',
        contentHash: x.content_hash,
        envelopeHash: x.envelope_hash,
        publishedAt: x.published_at.toISOString()
      }
    })
  }

  const content = format === 'CSV' ? toCsv(headers, rows) : JSON.stringify({ exportType, storeId, maskPii, rowCount: rows.length, rows }, null, 2)
  const mimeType = format === 'CSV' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8'
  const shaBuf = crypto.createHash('sha256').update(content, 'utf8').digest()
  const shaHex = shaBuf.toString('hex')
  const ext = format.toLowerCase()
  const filename = `bpt_${exportType.toLowerCase()}_${workMonth || period || 'all'}.${ext}`
  const exportId = uuidv7()

  await withTx(ctx.db, async (c) => {
    await c.query(
      `INSERT INTO export_job (export_id, tenant_id, store_id, export_type, format, mask_pii, params, row_count, content_sha256, filename, reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [exportId, ctx.user.tenantId, storeId, exportType, format, maskPii, JSON.stringify(paramsUsed), rows.length, shaBuf, filename, reason, ctx.user.userId])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'DATA_EXPORT','export_job',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, exportId, shaBuf, reason || `${exportType}(maskPii=${maskPii})`])
    await c.query(
      `INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'export.completed',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({ exportId, storeId, storeName: access.storeName, exportType, format, maskPii, rowCount: rows.length, sha256: shaHex })])
  })

  return { exportId, exportType, format, maskPii, filename, mimeType, rowCount: rows.length, sha256: shaHex, content }
}

async function listExports(ctx, storeId) {
  const { user, db } = ctx
  if (!isUuid(storeId)) throw E.notFound('门店')
  const isOwner = user.roles.includes('DEALER_OWNER')
  if (!isOwner && !user.storeIds.includes(storeId)) throw E.forbiddenStore()

  const params = [user.tenantId, storeId]
  let where = 'e.tenant_id = $1 AND e.store_id = $2'
  if (!isOwner && !user.roles.includes('SALESPERSON')) {
    params.push(user.userId)
    where += ` AND e.created_by = $${params.length}`
  }
  const r = await db.query(
    `SELECT e.export_id, e.export_type, e.format, e.mask_pii, e.row_count,
            encode(e.content_sha256, 'hex') AS sha256, e.filename, e.reason, e.created_at,
            u.display_name AS actor_name
       FROM export_job e JOIN app_user u ON u.user_id = e.created_by
      WHERE ${where}
      ORDER BY e.created_at DESC LIMIT 50`, params)

  return {
    items: r.rows.map((x) => ({
      exportId: x.export_id,
      exportType: x.export_type,
      format: x.format,
      maskPii: x.mask_pii,
      rowCount: x.row_count,
      sha256: x.sha256,
      filename: x.filename,
      reason: x.reason || null,
      actorName: x.actor_name,
      createdAt: x.created_at.toISOString()
    }))
  }
}

module.exports = { createExport, listExports }
