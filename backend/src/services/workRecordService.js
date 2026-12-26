const crypto = require('crypto')
const config = require('../config')
const { E, AppError } = require('../errors')
const { parseWire, toWire } = require('../decimal')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')
const pii = require('../util/pii')
const { signPhotoUrl } = require('../util/signUrl')
const { requireOwner } = require('./storeService')

const OP_CREATE = 'WORK_RECORD_CREATE'
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/

const nowOf = (ctx) => (ctx.now ? ctx.now() : new Date())
const hashObj = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest()

function todayInShanghai(ctx) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone }).format(nowOf(ctx)) // YYYY-MM-DD
}

// 自然日差（PRD §8.1：12月8日登记，6/7/8日 diff=2/1/0 为期限内；5日 diff=3 及以前为超期补录）
function diffNaturalDays(todayYmd, dateYmd) {
  return Math.round((Date.parse(`${todayYmd}T00:00:00Z`) - Date.parse(`${dateYmd}T00:00:00Z`)) / 86400000)
}

function isRealDate(s) {
  if (!DATE_RE.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

function canonicalize(v) {
  if (Array.isArray(v)) return v.map(canonicalize)
  if (v && typeof v === 'object') return Object.keys(v).sort().reduce((o, k) => { o[k] = canonicalize(v[k]); return o }, {})
  return v
}

// 请求指纹：不含 idempotencyKey 与前端预览值；集合字段排序，使重试与顺序无关
function requestHash(body) {
  const { idempotencyKey, clientPreviewPanelCount, ...rest } = body
  const norm = {
    ...rest,
    partIds: [...(rest.partIds || [])].map(String).sort(),
    specialPartPhotos: [...(rest.specialPartPhotos || [])]
      .map((x) => ({ partId: String(x.partId), photoIds: [...(x.photoIds || [])].map(String).sort() }))
      .sort((a, b) => a.partId.localeCompare(b.partId))
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(norm))).digest()
}

async function assertStoreAccess(ctx, db, storeId) {
  if (!isUuid(storeId)) throw E.notFound('门店')
  const r = await db.query('SELECT store_id, name FROM store WHERE store_id = $1 AND tenant_id = $2', [storeId, ctx.user.tenantId])
  if (!r.rowCount) throw E.notFound('门店')
  if (!ctx.user.storeIds.includes(storeId)) throw E.forbiddenStore()
  return { storeId: r.rows[0].store_id, name: r.rows[0].name }
}

// ---------- 部件列表 ----------
async function listParts(ctx, storeId, effectiveDate) {
  await assertStoreAccess(ctx, ctx.db, storeId)
  if (!isRealDate(String(effectiveDate || ''))) throw E.validation('effectiveDate 必须为 YYYY-MM-DD')
  const r = await ctx.db.query(
    `SELECT p.part_id, p.name, p.category_name, m.block_qty::text AS block_qty, m.is_special, m.rule_version_id
       FROM part p
       LEFT JOIN part_rule_mapping m
         ON m.part_id = p.part_id AND m.store_id = $1 AND m.valid_during @> $2::date
      WHERE p.status = 'ACTIVE' AND (p.tenant_id IS NULL OR p.tenant_id = $3)
      ORDER BY p.sort_no, p.code`, [storeId, effectiveDate, ctx.user.tenantId])
  return r.rows.map((x) => ({
    id: x.part_id,
    name: x.name,
    categoryName: x.category_name,
    hasRule: x.block_qty !== null,
    panelCount: x.block_qty,                       // NUMERIC(24,6) → '1.500000'；无规则为 null（待定）
    isSpecial: Boolean(x.is_special),
    ruleVersionId: x.rule_version_id
  }))
}

function validateBody(body) {
  const errs = []
  if (!body || typeof body !== 'object') throw E.validation('请求体必须是 JSON 对象')
  if (typeof body.idempotencyKey !== 'string' || body.idempotencyKey.length < 8 || body.idempotencyKey.length > 64) {
    errs.push({ field: 'idempotencyKey', message: '长度需为 8–64' })
  }
  if (typeof body.storeId !== 'string' || !body.storeId) errs.push({ field: 'storeId', message: '必填' })
  const v = body.vehicle || {}
  const plate = v.licensePlate ? String(v.licensePlate).trim() : ''
  const vin = v.vin ? String(v.vin).trim() : ''
  const workOrderNo = v.workOrderNo ? String(v.workOrderNo).trim() : ''
  const identityPhotoId = v.identityPhotoId ? String(v.identityPhotoId).trim() : ''
  // PRD §7.2：车牌优先、VIN 备用；两者都缺时至少须提供车辆身份照片或维修工单号
  if (!plate && !vin && !workOrderNo && !identityPhotoId) {
    errs.push({ field: 'vehicle', message: '请填写车牌号或 VIN；若均缺失须提供车辆身份照或维修工单号' })
  }
  if (plate.length > 12) errs.push({ field: 'vehicle.licensePlate', message: '最长 12 位' })
  if (vin && !VIN_RE.test(vin)) errs.push({ field: 'vehicle.vin', message: 'VIN 应为 17 位且不含 I/O/Q' })
  if (identityPhotoId && !isUuid(identityPhotoId)) errs.push({ field: 'vehicle.identityPhotoId', message: '照片编号非法' })
  for (const [f, max] of [['brand', 40], ['model', 40], ['workOrderNo', 50]]) {
    if (v[f] != null && String(v[f]).length > max) errs.push({ field: `vehicle.${f}`, message: `最长 ${max}` })
  }
  if (typeof body.completedDate !== 'string' || !isRealDate(body.completedDate)) {
    errs.push({ field: 'completedDate', message: '必须为有效日期 YYYY-MM-DD' })
  }
  if (!Array.isArray(body.partIds) || body.partIds.length < 1) {
    errs.push({ field: 'partIds', message: '至少选择一个部件' })
  } else if (new Set(body.partIds.map(String)).size !== body.partIds.length) {
    errs.push({ field: 'partIds', message: '部件不可重复' })
  }
  if (body.specialPartPhotos != null) {
    if (!Array.isArray(body.specialPartPhotos)) {
      errs.push({ field: 'specialPartPhotos', message: '必须为数组' })
    } else {
      const seenParts = new Set()
      for (let i = 0; i < body.specialPartPhotos.length; i++) {
        const sp = body.specialPartPhotos[i]
        if (!sp || typeof sp !== 'object' || typeof sp.partId !== 'string' || !sp.partId) {
          errs.push({ field: `specialPartPhotos[${i}].partId`, message: '必填字符串' })
          continue
        }
        if (seenParts.has(sp.partId)) errs.push({ field: `specialPartPhotos[${i}].partId`, message: '部件照片配置不可重复' })
        seenParts.add(sp.partId)
        if (!Array.isArray(sp.photoIds) || sp.photoIds.length > 2) {
          errs.push({ field: `specialPartPhotos[${i}].photoIds`, message: '必须为数组且最多 2 张照片' })
        } else if (new Set(sp.photoIds.map(String)).size !== sp.photoIds.length) {
          errs.push({ field: `specialPartPhotos[${i}].photoIds`, message: '同一部件下照片编号不可重复' })
        }
      }
    }
  }
  if (body.note != null && String(body.note).length > 300) errs.push({ field: 'note', message: '最长 300 字' })
  if (body.backfillReason != null && String(body.backfillReason).length > 300) errs.push({ field: 'backfillReason', message: '最长 300 字' })
  if (errs.length) throw E.validation('请求参数不合法', errs)
}

// ---------- 提交作业登记（单事务：幂等占位 → 校验 → 补录3天判定 → 落库/版本/证据/审批/事件/Outbox → 回填幂等） ----------
async function createWorkRecord(ctx, body) {
  validateBody(body)
  const user = ctx.user
  const store = await assertStoreAccess(ctx, ctx.db, body.storeId)
  const hash = requestHash(body)

  return withTx(ctx.db, async (c) => {
    // 1) 幂等占位
    const claim = await c.query(
      `INSERT INTO idempotency_record (tenant_id, operation_type, idempotency_key, request_hash, actor_user_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING 1`,
      [user.tenantId, OP_CREATE, body.idempotencyKey, hash, user.userId])
    if (!claim.rowCount) {
      const prior = await c.query(
        `SELECT request_hash, actor_user_id, response_status, response_body FROM idempotency_record
          WHERE tenant_id = $1 AND operation_type = $2 AND idempotency_key = $3`,
        [user.tenantId, OP_CREATE, body.idempotencyKey])
      const p = prior.rows[0]
      if (!p || p.response_status == null || !Buffer.from(p.request_hash).equals(hash) || p.actor_user_id !== user.userId) {
        throw E.idempotencyConflict()
      }
      return { status: 200, body: p.response_body, replayed: true }
    }

    // 2) 业务校验 + PRD §8.1/§8.2 补录 3 天边界判定
    const today = todayInShanghai(ctx)
    if (body.completedDate > today) {
      throw E.validation('施工完成日期不能晚于今天', [{ field: 'completedDate' }])
    }
    const isBackfill = diffNaturalDays(today, body.completedDate) >= 3
    const backfillReason = body.backfillReason ? String(body.backfillReason).trim() : null
    if (isBackfill && !backfillReason) {
      throw new AppError(422, 'BACKFILL_REASON_REQUIRED', '施工完成日期超过 3 天属于超期补录，必须填写补录原因并提交老板审批')
    }
    const backfillStatus = isBackfill ? 'PENDING_APPROVAL' : 'NONE'

    const partIds = body.partIds.map(String)
    for (const id of partIds) if (!isUuid(id)) throw new AppError(422, 'PART_NOT_FOUND', `部件不存在：${id}`)

    const partsRes = await c.query(
      `SELECT p.part_id, p.name, p.sort_no, m.mapping_id, m.rule_version_id, m.block_qty::text AS block_qty, m.is_special
         FROM part p
         LEFT JOIN part_rule_mapping m ON m.part_id = p.part_id AND m.store_id = $1 AND m.valid_during @> $2::date
        WHERE p.part_id = ANY($3::uuid[]) AND p.status = 'ACTIVE' AND (p.tenant_id IS NULL OR p.tenant_id = $4)`,
      [body.storeId, body.completedDate, partIds, user.tenantId])
    const byId = new Map(partsRes.rows.map((r) => [r.part_id, r]))
    for (const id of partIds) if (!byId.has(id)) throw new AppError(422, 'PART_NOT_FOUND', `部件不存在：${id}`)

    const photosByPart = new Map()
    for (const sp of body.specialPartPhotos || []) {
      const pid = String(sp.partId)
      if (!partIds.includes(pid)) throw E.validation(`照片关联的部件未被选择：${pid}`)
      const ids = (sp.photoIds || []).map(String)
      if (ids.length > 2) throw E.validation('每个部件最多 2 张照片')
      photosByPart.set(pid, ids)
    }
    const identityPhotoId = (body.vehicle && body.vehicle.identityPhotoId) ? String(body.vehicle.identityPhotoId) : null
    const allPhotoIds = [...new Set([...[...photosByPart.values()].flat(), ...(identityPhotoId ? [identityPhotoId] : [])])]
    for (const id of allPhotoIds) if (!isUuid(id)) throw new AppError(422, 'PHOTO_NOT_FOUND', `照片无效：${id}`)
    const phRes = allPhotoIds.length
      ? await c.query(
        `SELECT attachment_id FROM evidence_attachment
          WHERE attachment_id = ANY($1::uuid[]) AND tenant_id = $2 AND store_id = $3 AND uploaded_by = $4`,
        [allPhotoIds, user.tenantId, body.storeId, user.userId])
      : { rows: [] }
    const okPhotos = new Set(phRes.rows.map((r) => r.attachment_id))
    for (const id of allPhotoIds) if (!okPhotos.has(id)) throw new AppError(422, 'PHOTO_NOT_FOUND', `照片无效：${id}`)

    // 3) 计算（服务端权威；BigInt 精确十进制）
    let matchedMicros = 0n
    let matchedCount = 0
    const items = partIds.map((partId) => {
      const part = byId.get(partId)
      const matched = part.block_qty !== null
      const photoIds = photosByPart.get(partId) || []
      if (matched && part.is_special && photoIds.length < 1) {
        throw new AppError(422, 'SPECIAL_PART_PHOTO_REQUIRED', `特殊小件“${part.name}”必须上传照片`)
      }
      if (matched) { matchedMicros += parseWire(part.block_qty); matchedCount += 1 }
      return { part, matched, photoIds }
    }).sort((a, b) => a.part.sort_no - b.part.sort_no)

    const allMatched = matchedCount === items.length
    const calcStatus = allMatched ? 'CALCULATED' : 'PENDING_RULE'
    const panelTotal = matchedCount ? toWire(matchedMicros) : null

    // 4) 落库
    const v = body.vehicle
    const vehicleId = uuidv7()
    await c.query('INSERT INTO vehicle (vehicle_id, tenant_id, brand, model) VALUES ($1, $2, $3, $4)',
      [vehicleId, user.tenantId, v.brand || null, v.model || null])
    const ids = []
    if (v.licensePlate) ids.push(['LICENSE_PLATE', v.licensePlate])
    if (v.vin) ids.push(['VIN', v.vin])
    if (v.workOrderNo) ids.push(['WORK_ORDER', v.workOrderNo])
    if (identityPhotoId) ids.push(['PHOTO_REF', identityPhotoId])
    for (const [type, value] of ids) {
      await c.query(
        `INSERT INTO vehicle_identifier (identifier_id, tenant_id, vehicle_id, id_type, normalized_hash, value_cipher)
         VALUES ($1, $2, $3, $4, $5, $6)`, [uuidv7(), user.tenantId, vehicleId, type, pii.hashValue(type, value), pii.encrypt(value)])
    }

    const recordId = uuidv7()
    const revisionId = uuidv7()
    let approvalId = null
    if (isBackfill) {
      approvalId = uuidv7()
      await c.query(
        `INSERT INTO approval (approval_id, tenant_id, object_type, object_id, applicant_id, result)
         VALUES ($1,$2,'WORK_RECORD_BACKFILL',$3,$4,'PENDING')`,
        [approvalId, user.tenantId, recordId, user.userId])
    }

    const wr = await c.query(
      `INSERT INTO work_record (work_record_id, tenant_id, store_id, painter_user_id, current_revision_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING submitted_at`, [recordId, user.tenantId, body.storeId, user.userId, revisionId])
    await c.query(
      `INSERT INTO work_record_revision
         (revision_id, tenant_id, work_record_id, version_no, vehicle_id, license_plate_hash, license_plate_cipher,
          vin_hash, vin_cipher, work_order_no, vehicle_identity_photo_id, completed_date, calc_status, panel_total, note, client_preview_qty,
          is_backfill, backfill_reason, backfill_status, approval_id, revision_reason, created_by)
       VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'INITIAL',$20)`,
      [revisionId, user.tenantId, recordId, vehicleId,
        v.licensePlate ? pii.hashValue('LICENSE_PLATE', v.licensePlate) : null, v.licensePlate ? pii.encrypt(v.licensePlate) : null,
        v.vin ? pii.hashValue('VIN', v.vin) : null, v.vin ? pii.encrypt(v.vin) : null,
        v.workOrderNo || null, identityPhotoId, body.completedDate, calcStatus, panelTotal, body.note || null,
        body.clientPreviewPanelCount != null ? String(body.clientPreviewPanelCount).slice(0, 32) : null,
        isBackfill, backfillReason, backfillStatus, approvalId, user.userId])

    for (const it of items) {
      const itemId = uuidv7()
      const itemVersionId = uuidv7()
      await c.query('INSERT INTO work_item (work_item_id, tenant_id, work_record_id, current_version_id) VALUES ($1,$2,$3,$4)',
        [itemId, user.tenantId, recordId, itemVersionId])
      await c.query(
        `INSERT INTO work_item_version
           (item_version_id, tenant_id, work_item_id, revision_id, version_no, part_id, rule_version_id, mapping_id,
            rule_status, block_qty, is_special, evidence_status, admission_status)
         VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [itemVersionId, user.tenantId, itemId, revisionId, it.part.part_id, it.part.rule_version_id, it.part.mapping_id,
          it.matched ? 'MATCHED' : 'NO_EFFECTIVE_RULE', it.part.block_qty, Boolean(it.part.is_special),
          it.photoIds.length ? 'HAS_PHOTO' : 'NO_PHOTO_EVIDENCE',
          (!isBackfill && it.matched) ? 'ADMITTED' : 'PENDING'])
      const types = it.photoIds.length === 1 ? ['COMBINED'] : ['VEHICLE_IDENTITY', 'PART_DETAIL']
      for (let i = 0; i < it.photoIds.length; i++) {
        await c.query(
          'INSERT INTO evidence_link (link_id, tenant_id, attachment_id, work_item_id, evidence_type) VALUES ($1,$2,$3,$4,$5)',
          [uuidv7(), user.tenantId, it.photoIds[i], itemId, types[i]])
      }
      it.itemId = itemId
    }

    const data = {
      id: recordId,
      storeId: body.storeId,
      storeName: store.name,
      rowVersion: 1,
      versionNo: 1,
      vehicle: {
        licensePlate: v.licensePlate || null, vin: v.vin || null, brand: v.brand || null,
        model: v.model || null, workOrderNo: v.workOrderNo || null,
        identityPhotoId: identityPhotoId || null
      },
      completedDate: body.completedDate,
      status: calcStatus,
      isBackfill,
      backfillReason,
      backfillStatus,
      approvalId,
      panelCount: panelTotal,
      ruleVersionIds: [...new Set(items.map((i) => i.part.rule_version_id).filter(Boolean))],
      parts: items.map((i) => ({
        partId: i.part.part_id, name: i.part.name,
        ruleStatus: i.matched ? 'MATCHED' : 'NO_EFFECTIVE_RULE',
        panelCount: i.part.block_qty,
        evidenceStatus: i.photoIds.length ? 'HAS_PHOTO' : 'NO_PHOTO_EVIDENCE'
      })),
      note: body.note || null,
      createdAt: wr.rows[0].submitted_at.toISOString()
    }

    // 5) 业务事件账本 + Outbox
    const payload = canonicalize({ recordId, revisionId, storeId: body.storeId, completedDate: body.completedDate, status: calcStatus, panelCount: panelTotal, isBackfill, approvalId, partIds })
    const eventId = uuidv7()
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'work_record',$3,1,'WORK_RECORD_CREATED',$4,$5,$6)`,
      [eventId, user.tenantId, recordId, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,$3,$4)`,
      [uuidv7(), user.tenantId, isBackfill ? 'work_record.backfill_requested' : 'work_record.created',
        JSON.stringify({ eventId, recordId, storeId: body.storeId, completedDate: body.completedDate, backfillReason, approvalId })])

    // 6) 回填幂等结果
    const response = { success: true, data }
    await c.query(
      `UPDATE idempotency_record SET response_status = 201, response_ref = $4, response_body = $5
        WHERE tenant_id = $1 AND operation_type = $2 AND idempotency_key = $3`,
      [user.tenantId, OP_CREATE, body.idempotencyKey, recordId, JSON.stringify(response)])
    return { status: 201, body: response, replayed: false }
  })
}

// ---------- 待定记录补算（仅老板；追加不可变版本 + CAS 切换指针；不修改历史已计算记录） ----------
async function recalculatePending(ctx, recordId, body = {}) {
  requireOwner(ctx.user)
  if (!isUuid(recordId)) throw E.notFound('作业记录')
  const user = ctx.user

  return withTx(ctx.db, async (c) => {
    const wrRes = await c.query(
      `SELECT w.*, r.revision_id, r.version_no, r.vehicle_id, r.license_plate_hash, r.license_plate_cipher,
              r.vin_hash, r.vin_cipher, r.work_order_no, r.vehicle_identity_photo_id, r.completed_date, r.calc_status, r.note,
              r.client_preview_qty, r.is_backfill, r.backfill_reason, r.backfill_status, r.approval_id
         FROM work_record w JOIN work_record_revision r ON r.revision_id = w.current_revision_id
        WHERE w.work_record_id = $1 AND w.tenant_id = $2 FOR UPDATE OF w`,
      [recordId, user.tenantId])
    if (!wrRes.rowCount) throw E.notFound('作业记录')
    const cur = wrRes.rows[0]

    if (body.expectedRowVersion != null && Number(body.expectedRowVersion) !== Number(cur.row_version)) {
      throw E.conflict('VERSION_CONFLICT', '记录已被他人更新，请刷新后重试')
    }
    if (cur.calc_status !== 'PENDING_RULE') {
      throw new AppError(422, 'NOT_PENDING_RULE', '仅“待定/无规则”记录可执行补算；已计算记录请走更正流程')
    }

    // 查当前部件行与该日期最新的有效规则
    const curItems = (await c.query(
      `SELECT wi.work_item_id, wi.row_version AS item_row_version,
              iv.item_version_id, iv.version_no AS item_version_no, iv.part_id, iv.rule_version_id AS old_rule_version_id,
              iv.mapping_id AS old_mapping_id, iv.rule_status AS old_rule_status, iv.block_qty::text AS old_qty,
              iv.is_special AS old_special, iv.evidence_status,
              m.mapping_id AS new_mapping_id, m.rule_version_id AS new_rule_version_id,
              m.block_qty::text AS new_qty, m.is_special AS new_special
         FROM work_item wi
         JOIN work_item_version iv ON iv.item_version_id = wi.current_version_id
         LEFT JOIN part_rule_mapping m ON m.part_id = iv.part_id AND m.store_id = $2 AND m.valid_during @> $3::date
        WHERE wi.work_record_id = $1 AND wi.tenant_id = $4`,
      [recordId, cur.store_id, cur.completed_date, user.tenantId])).rows

    let anyImproved = false
    let matchedMicros = 0n
    let matchedCount = 0
    const nextItems = curItems.map((it) => {
      // PRD §6.6：已命中过规则的部件行保留原规则与原板块数；只补算原先 NO_EFFECTIVE_RULE 的部件
      if (it.old_rule_status === 'MATCHED') {
        matchedMicros += parseWire(it.old_qty)
        matchedCount += 1
        return {
          ...it,
          ruleStatus: 'MATCHED', ruleVersionId: it.old_rule_version_id, mappingId: it.old_mapping_id,
          blockQty: it.old_qty, isSpecial: it.old_special, evidenceStatus: it.evidence_status
        }
      }
      if (it.new_qty !== null) {
        anyImproved = true
        matchedMicros += parseWire(it.new_qty)
        matchedCount += 1
        // 若新规则判定为特殊小件但历史无照片，标记 PHOTO_REQUIRED_MISSING 提醒补图（满足库 CHECK 约束）
        const ev = it.new_special && it.evidence_status === 'NO_PHOTO_EVIDENCE'
          ? 'PHOTO_REQUIRED_MISSING' : it.evidence_status
        return {
          ...it,
          ruleStatus: 'MATCHED', ruleVersionId: it.new_rule_version_id, mappingId: it.new_mapping_id,
          blockQty: it.new_qty, isSpecial: Boolean(it.new_special), evidenceStatus: ev
        }
      }
      return {
        ...it,
        ruleStatus: 'NO_EFFECTIVE_RULE', ruleVersionId: null, mappingId: null,
        blockQty: null, isSpecial: false, evidenceStatus: it.evidence_status
      }
    })

    if (!anyImproved) {
      throw new AppError(422, 'NO_NEW_EFFECTIVE_RULE', '该门店在此完工日期仍未配置对应合同规则，无法补算')
    }

    const newRevId = uuidv7()
    const newVersionNo = cur.version_no + 1
    const calcStatus = matchedCount === nextItems.length ? 'CALCULATED' : 'PENDING_RULE'
    const panelTotal = matchedCount ? toWire(matchedMicros) : null

    await c.query(
      `INSERT INTO work_record_revision
         (revision_id, tenant_id, work_record_id, version_no, previous_revision_id, vehicle_id,
          license_plate_hash, license_plate_cipher, vin_hash, vin_cipher, work_order_no, vehicle_identity_photo_id, completed_date,
          calc_status, panel_total, note, client_preview_qty, is_backfill, backfill_reason, backfill_status,
          approval_id, revision_reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,'PENDING_RULE_RECALC',$22)`,
      [newRevId, user.tenantId, recordId, newVersionNo, cur.revision_id, cur.vehicle_id,
        cur.license_plate_hash, cur.license_plate_cipher, cur.vin_hash, cur.vin_cipher, cur.work_order_no, cur.vehicle_identity_photo_id,
        cur.completed_date, calcStatus, panelTotal, cur.note, cur.client_preview_qty,
        cur.is_backfill, cur.backfill_reason, cur.backfill_status, cur.approval_id, user.userId])

    for (const it of nextItems) {
      const newIvId = uuidv7()
      const admitted = (cur.backfill_status === 'NONE' || cur.backfill_status === 'APPROVED') && it.ruleStatus === 'MATCHED'
      await c.query(
        `INSERT INTO work_item_version
           (item_version_id, tenant_id, work_item_id, revision_id, version_no, previous_item_version_id,
            part_id, rule_version_id, mapping_id, rule_status, block_qty, is_special, evidence_status, admission_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [newIvId, user.tenantId, it.work_item_id, newRevId, it.item_version_no + 1, it.item_version_id,
          it.part_id, it.ruleVersionId, it.mappingId, it.ruleStatus, it.blockQty, it.isSpecial, it.evidenceStatus,
          admitted ? 'ADMITTED' : 'PENDING'])
      await c.query(
        `UPDATE work_item SET current_version_id = $3, row_version = row_version + 1
          WHERE work_item_id = $1 AND tenant_id = $2 AND row_version = $4`,
        [it.work_item_id, user.tenantId, newIvId, it.item_row_version])
    }

    const cas = await c.query(
      `UPDATE work_record SET current_revision_id = $3, row_version = row_version + 1
        WHERE work_record_id = $1 AND tenant_id = $2 AND row_version = $4`,
      [recordId, user.tenantId, newRevId, cur.row_version])
    if (cas.rowCount !== 1) throw E.conflict('VERSION_CONFLICT', '并发版本冲突，请重试')

    const eventId = uuidv7()
    const payload = { recordId, previousRevisionId: cur.revision_id, revisionId: newRevId, versionNo: newVersionNo, status: calcStatus, panelCount: panelTotal }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'work_record',$3,$4,'WORK_RECORD_PENDING_RECALCULATED',$5,$6,$7)`,
      [eventId, user.tenantId, recordId, newVersionNo, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'work_record.pending_recalculated',$3)`,
      [uuidv7(), user.tenantId, JSON.stringify({ eventId, recordId, status: calcStatus, panelCount: panelTotal })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'WORK_RECORD_PENDING_RECALC','work_record',$4,$5,$6)`,
      [uuidv7(), user.tenantId, user.userId, recordId, hashObj(payload), String(body.reason || '按新合同规则补算待定记录').slice(0, 200)])

    return getWorkRecordInClient(c, ctx.user, recordId)
  })
}

// ---------- 已提交记录更正申请（PRD §8.3–§8.6：漆工不可修改已提交记录；仅老板/授权业务员可发起；审批通过后原子追加新版本） ----------
async function createCorrectionRequest(ctx, recordId, body = {}) {
  const user = ctx.user
  const isOwner = user.roles.includes('DEALER_OWNER')
  const isSales = user.roles.includes('SALESPERSON')
  if (!isOwner && !isSales) throw E.forbidden('漆工不可修改已提交记录，请联系业务员或老板发起更正')
  if (!isUuid(recordId)) throw E.notFound('作业记录')

  const reason = String(body.reason || '').trim()
  if (!reason || reason.length > 300) throw E.validation('必须填写更正原因（最长 300 字）')
  if (body.completedDate != null) {
    if (!isRealDate(String(body.completedDate)) || String(body.completedDate) > todayInShanghai(ctx)) {
      throw E.validation('更正后的完工日期无效或晚于今天')
    }
  }
  if (body.partIds != null) {
    if (!Array.isArray(body.partIds) || body.partIds.length < 1 || new Set(body.partIds.map(String)).size !== body.partIds.length) {
      throw E.validation('partIds 至少 1 项且不可重复')
    }
    for (const id of body.partIds) if (!isUuid(String(id))) throw new AppError(422, 'PART_NOT_FOUND', `部件不存在：${id}`)
  }
  if (body.vehicle != null) {
    const v = body.vehicle
    if (v.vin && !VIN_RE.test(String(v.vin))) throw E.validation('VIN 应为 17 位且不含 I/O/Q')
    if (v.licensePlate && String(v.licensePlate).length > 12) throw E.validation('车牌最长 12 位')
    if (v.identityPhotoId && !isUuid(String(v.identityPhotoId))) throw E.validation('车辆身份照片编号非法')
  }

  const proposed = {}
  for (const k of ['vehicle', 'completedDate', 'partIds', 'specialPartPhotos', 'note']) {
    if (body[k] !== undefined) proposed[k] = body[k]
  }
  if (!Object.keys(proposed).length) throw E.validation('至少提供一项需要更正的内容')

  return withTx(ctx.db, async (c) => {
    const wrRes = await c.query(
      `SELECT w.work_record_id, w.store_id, w.row_version, w.current_revision_id
         FROM work_record w WHERE w.work_record_id = $1 AND w.tenant_id = $2 FOR SHARE`,
      [recordId, user.tenantId])
    if (!wrRes.rowCount) throw E.notFound('作业记录')
    const cur = wrRes.rows[0]
    if (!isOwner && !user.storeIds.includes(cur.store_id)) throw E.forbiddenStore()

    const expectedRowVersion = body.expectedRowVersion != null ? Number(body.expectedRowVersion) : Number(cur.row_version)
    if (expectedRowVersion !== Number(cur.row_version)) {
      throw E.conflict('VERSION_CONFLICT', '记录已被更新，请刷新后再发起更正')
    }

    const requestId = uuidv7()
    const approvalId = uuidv7()
    await c.query(
      `INSERT INTO approval (approval_id, tenant_id, object_type, object_id, applicant_id, result)
       VALUES ($1,$2,'WORK_RECORD_CORRECTION',$3,$4,'PENDING')`,
      [approvalId, user.tenantId, recordId, user.userId])
    await c.query(
      `INSERT INTO correction_request
         (request_id, tenant_id, work_record_id, before_revision_id, expected_row_version, proposed_payload, approval_id, reason, status, applicant_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9)`,
      [requestId, user.tenantId, recordId, cur.current_revision_id, expectedRowVersion, JSON.stringify(proposed), approvalId, reason, user.userId])

    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'work_record.correction_requested',$3)`,
      [uuidv7(), user.tenantId, JSON.stringify({ requestId, approvalId, recordId, reason })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'CORRECTION_REQUEST_CREATE','correction_request',$4,$5,$6)`,
      [uuidv7(), user.tenantId, user.userId, requestId, hashObj(proposed), reason])

    return { requestId, approvalId, recordId, status: 'PENDING', expectedRowVersion, reason }
  })
}

// ---------- 审批列表与决策（统一处理超期补录 WORK_RECORD_BACKFILL 与施工更正 WORK_RECORD_CORRECTION） ----------
async function listApprovals(ctx, q = {}) {
  requireOwner(ctx.user)
  const status = String(q.status || 'PENDING').toUpperCase()
  if (!['ALL', 'PENDING', 'APPROVED', 'REJECTED'].includes(status)) throw E.validation('status 非法')
  const params = [ctx.user.tenantId]
  let where = 'a.tenant_id = $1'
  if (status !== 'ALL') { params.push(status); where += ` AND a.result = $2` }

  const r = await ctx.db.query(
    `SELECT a.approval_id, a.object_type, a.object_id, a.applicant_id, ua.display_name AS applicant_name,
            a.approver_id, ub.display_name AS approver_name, a.result, a.comment, a.self_approval_reason_code,
            a.decided_at, a.created_at,
            s.name AS store_name, r.completed_date, r.backfill_reason, r.panel_total::text AS panel_total,
            r.calc_status, r.license_plate_cipher, r.vin_cipher,
            cr.request_id AS correction_request_id, cr.reason AS correction_reason
       FROM approval a
       JOIN app_user ua ON ua.user_id = a.applicant_id
       LEFT JOIN app_user ub ON ub.user_id = a.approver_id
       LEFT JOIN work_record w ON w.tenant_id = a.tenant_id AND w.work_record_id = a.object_id
       LEFT JOIN work_record_revision r ON r.revision_id = w.current_revision_id
       LEFT JOIN store s ON s.tenant_id = w.tenant_id AND s.store_id = w.store_id
       LEFT JOIN correction_request cr ON cr.tenant_id = a.tenant_id AND cr.approval_id = a.approval_id
      WHERE ${where}
      ORDER BY a.created_at DESC LIMIT 50`, params)

  return {
    items: r.rows.map((x) => ({
      approvalId: x.approval_id,
      objectType: x.object_type,
      recordId: x.object_id,
      correctionRequestId: x.correction_request_id || null,
      applicantId: x.applicant_id,
      applicantName: x.applicant_name,
      approverName: x.approver_name || null,
      result: x.result,
      comment: x.comment || null,
      selfApprovalReasonCode: x.self_approval_reason_code || null,
      storeName: x.store_name || null,
      completedDate: x.completed_date || null,
      backfillReason: x.backfill_reason || null,
      reason: x.correction_reason || x.backfill_reason || null,
      panelCount: x.panel_total,
      calcStatus: x.calc_status || null,
      vehicleTitle: pii.decrypt(x.license_plate_cipher) || pii.decrypt(x.vin_cipher) || null,
      decidedAt: x.decided_at ? x.decided_at.toISOString() : null,
      createdAt: x.created_at.toISOString()
    }))
  }
}

async function applyCorrectionInTx(c, ctx, ap, decision, comment, selfReason) {
  const crRes = await c.query(
    `SELECT * FROM correction_request WHERE tenant_id = $1 AND approval_id = $2 FOR UPDATE`,
    [ctx.user.tenantId, ap.approval_id])
  if (!crRes.rowCount) throw E.notFound('更正申请')
  const cr = crRes.rows[0]
  const recordId = cr.work_record_id

  if (decision === 'REJECTED') {
    await c.query(
      `UPDATE correction_request SET status = 'REJECTED', decided_by = $3, decided_at = now()
        WHERE request_id = $1 AND tenant_id = $2`, [cr.request_id, ctx.user.tenantId, ctx.user.userId])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, reason)
       VALUES ($1,$2,$3,'CORRECTION_REJECTED','correction_request',$4,$5)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, cr.request_id, comment || '驳回更正'])
    return { approvalId: ap.approval_id, recordId, requestId: cr.request_id, decision }
  }

  // 原子应用更正（PRD §8.3–§8.6）：锁根对象 → CAS → 追加不可变新版本与部件行链 → 写事件与审计
  const wrRes = await c.query(
    `SELECT w.*, r.revision_id, r.version_no, r.vehicle_id, r.license_plate_hash, r.license_plate_cipher,
            r.vin_hash, r.vin_cipher, r.work_order_no, r.vehicle_identity_photo_id, r.completed_date,
            r.calc_status, r.panel_total::text AS panel_total, r.note, r.client_preview_qty,
            r.is_backfill, r.backfill_reason, r.backfill_status, r.approval_id
       FROM work_record w JOIN work_record_revision r ON r.revision_id = w.current_revision_id
      WHERE w.work_record_id = $1 AND w.tenant_id = $2 FOR UPDATE OF w`,
    [recordId, ctx.user.tenantId])
  const cur = wrRes.rows[0]
  if (Number(cur.row_version) !== Number(cr.expected_row_version)) {
    throw E.conflict('VERSION_CONFLICT', '原记录已变更，请重新发起更正申请')
  }

  const prop = cr.proposed_payload || {}
  const curPlate = pii.decrypt(cur.license_plate_cipher)
  const curVin = pii.decrypt(cur.vin_cipher)
  const pv = prop.vehicle || {}
  const nextPlate = pv.licensePlate !== undefined ? (pv.licensePlate ? String(pv.licensePlate).trim() : null) : curPlate
  const nextVin = pv.vin !== undefined ? (pv.vin ? String(pv.vin).trim() : null) : curVin
  const nextWorkOrderNo = pv.workOrderNo !== undefined ? (pv.workOrderNo ? String(pv.workOrderNo).trim() : null) : cur.work_order_no
  const nextIdentityPhotoId = pv.identityPhotoId !== undefined ? (pv.identityPhotoId ? String(pv.identityPhotoId) : null) : cur.vehicle_identity_photo_id
  if (!nextPlate && !nextVin && !nextWorkOrderNo && !nextIdentityPhotoId) {
    throw E.validation('更正后必须保留至少一种车辆身份标识')
  }
  const nextCompletedDate = prop.completedDate || cur.completed_date
  const nextNote = prop.note !== undefined ? (prop.note ? String(prop.note) : null) : cur.note

  // 当前有效部件行
  const curItems = (await c.query(
    `SELECT wi.work_item_id, wi.row_version AS item_row_version, iv.*
       FROM work_item wi JOIN work_item_version iv ON iv.item_version_id = wi.current_version_id
      WHERE wi.work_record_id = $1 AND wi.tenant_id = $2 AND iv.fact_status <> 'VOIDED'`,
    [recordId, ctx.user.tenantId])).rows
  const curItemByPart = new Map(curItems.map((x) => [x.part_id, x]))
  const targetPartIds = prop.partIds ? prop.partIds.map(String) : curItems.map((x) => x.part_id)

  const partsRes = await c.query(
    `SELECT p.part_id, p.name, p.sort_no, m.mapping_id, m.rule_version_id, m.block_qty::text AS block_qty, m.is_special
       FROM part p
       LEFT JOIN part_rule_mapping m ON m.part_id = p.part_id AND m.store_id = $1 AND m.valid_during @> $2::date
      WHERE p.part_id = ANY($3::uuid[]) AND p.status = 'ACTIVE' AND (p.tenant_id IS NULL OR p.tenant_id = $4)`,
    [cur.store_id, nextCompletedDate, targetPartIds, ctx.user.tenantId])
  const partMap = new Map(partsRes.rows.map((r) => [r.part_id, r]))
  for (const id of targetPartIds) if (!partMap.has(id)) throw new AppError(422, 'PART_NOT_FOUND', `部件不存在：${id}`)

  const newPhotosByPart = new Map()
  for (const sp of prop.specialPartPhotos || []) newPhotosByPart.set(String(sp.partId), (sp.photoIds || []).map(String))

  let matchedMicros = 0n
  let matchedCount = 0
  const planned = targetPartIds.map((pid) => {
    const p = partMap.get(pid)
    const oldItem = curItemByPart.get(pid) || null
    const extraPhotos = newPhotosByPart.get(pid) || []
    const matched = p.block_qty !== null
    const hasPhoto = Boolean(extraPhotos.length || (oldItem && oldItem.evidence_status === 'HAS_PHOTO'))
    if (matched && p.is_special && !hasPhoto) {
      throw new AppError(422, 'SPECIAL_PART_PHOTO_REQUIRED', `更正包含特殊小件“${p.name}”，必须提供照片凭证`)
    }
    if (matched) { matchedMicros += parseWire(p.block_qty); matchedCount += 1 }
    return { p, oldItem, extraPhotos, matched, evidenceStatus: hasPhoto ? 'HAS_PHOTO' : 'NO_PHOTO_EVIDENCE' }
  }).sort((a, b) => a.p.sort_no - b.p.sort_no)

  const calcStatus = matchedCount === planned.length ? 'CALCULATED' : 'PENDING_RULE'
  const panelTotal = matchedCount ? toWire(matchedMicros) : null
  const newRevId = uuidv7()
  const newVersionNo = cur.version_no + 1

  await c.query(
    `INSERT INTO work_record_revision
       (revision_id, tenant_id, work_record_id, version_no, previous_revision_id, vehicle_id,
        license_plate_hash, license_plate_cipher, vin_hash, vin_cipher, work_order_no, vehicle_identity_photo_id,
        completed_date, calc_status, panel_total, note, client_preview_qty,
        is_backfill, backfill_reason, backfill_status, approval_id, revision_reason, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,'CORRECTION_APPROVED',$22)`,
    [newRevId, ctx.user.tenantId, recordId, newVersionNo, cur.revision_id, cur.vehicle_id,
      nextPlate ? pii.hashValue('LICENSE_PLATE', nextPlate) : null, nextPlate ? pii.encrypt(nextPlate) : null,
      nextVin ? pii.hashValue('VIN', nextVin) : null, nextVin ? pii.encrypt(nextVin) : null,
      nextWorkOrderNo, nextIdentityPhotoId, nextCompletedDate, calcStatus, panelTotal, nextNote, cur.client_preview_qty,
      cur.is_backfill, cur.backfill_reason, cur.backfill_status, ap.approval_id, ctx.user.userId])

  // 被移除的原部件：追加 VOIDED/EXCLUDED 新版本，绝不删除或覆盖旧版本（PRD §8.4.1）
  const targetSet = new Set(targetPartIds)
  for (const oldItem of curItems) {
    if (targetSet.has(oldItem.part_id)) continue
    const voidIvId = uuidv7()
    await c.query(
      `INSERT INTO work_item_version
         (item_version_id, tenant_id, work_item_id, revision_id, version_no, previous_item_version_id,
          part_id, rule_version_id, mapping_id, rule_status, block_qty, is_special, evidence_status, fact_status, admission_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'VOIDED','EXCLUDED')`,
      [voidIvId, ctx.user.tenantId, oldItem.work_item_id, newRevId, oldItem.version_no + 1, oldItem.item_version_id,
        oldItem.part_id, oldItem.rule_version_id, oldItem.mapping_id, oldItem.rule_status, oldItem.block_qty, oldItem.is_special, oldItem.evidence_status])
    await c.query(
      `UPDATE work_item SET current_version_id = $3, row_version = row_version + 1
        WHERE work_item_id = $1 AND tenant_id = $2 AND row_version = $4`,
      [oldItem.work_item_id, ctx.user.tenantId, voidIvId, oldItem.item_row_version])
  }

  // 保留或新增的部件
  for (const it of planned) {
    const newIvId = uuidv7()
    const adm = (cur.backfill_status === 'NONE' || cur.backfill_status === 'APPROVED') && it.matched ? 'ADMITTED' : 'PENDING'
    let workItemId
    if (it.oldItem) {
      workItemId = it.oldItem.work_item_id
      await c.query(
        `INSERT INTO work_item_version
           (item_version_id, tenant_id, work_item_id, revision_id, version_no, previous_item_version_id,
            part_id, rule_version_id, mapping_id, rule_status, block_qty, is_special, evidence_status, fact_status, admission_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'CORRECTED',$14)`,
        [newIvId, ctx.user.tenantId, workItemId, newRevId, it.oldItem.version_no + 1, it.oldItem.item_version_id,
          it.p.part_id, it.p.rule_version_id, it.p.mapping_id, it.matched ? 'MATCHED' : 'NO_EFFECTIVE_RULE',
          it.p.block_qty, Boolean(it.p.is_special), it.evidenceStatus, adm])
      await c.query(
        `UPDATE work_item SET current_version_id = $3, row_version = row_version + 1
          WHERE work_item_id = $1 AND tenant_id = $2 AND row_version = $4`,
        [workItemId, ctx.user.tenantId, newIvId, it.oldItem.item_row_version])
    } else {
      workItemId = uuidv7()
      await c.query(`INSERT INTO work_item (work_item_id, tenant_id, work_record_id, current_version_id) VALUES ($1,$2,$3,$4)`,
        [workItemId, ctx.user.tenantId, recordId, newIvId])
      await c.query(
        `INSERT INTO work_item_version
           (item_version_id, tenant_id, work_item_id, revision_id, version_no, part_id, rule_version_id, mapping_id,
            rule_status, block_qty, is_special, evidence_status, fact_status, admission_status)
         VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10,$11,'CORRECTED',$12)`,
        [newIvId, ctx.user.tenantId, workItemId, newRevId, it.p.part_id, it.p.rule_version_id, it.p.mapping_id,
          it.matched ? 'MATCHED' : 'NO_EFFECTIVE_RULE', it.p.block_qty, Boolean(it.p.is_special), it.evidenceStatus, adm])
    }
    for (const pid of it.extraPhotos) {
      await c.query(
        `INSERT INTO evidence_link (link_id, tenant_id, attachment_id, work_item_id, evidence_type)
         VALUES ($1,$2,$3,$4,'COMBINED') ON CONFLICT DO NOTHING`,
        [uuidv7(), ctx.user.tenantId, pid, workItemId])
    }
  }

  const cas = await c.query(
    `UPDATE work_record SET current_revision_id = $3, row_version = row_version + 1
      WHERE work_record_id = $1 AND tenant_id = $2 AND row_version = $4`,
    [recordId, ctx.user.tenantId, newRevId, cur.row_version])
  if (cas.rowCount !== 1) throw E.conflict('VERSION_CONFLICT', '并发版本冲突，请重试')

  await c.query(
    `UPDATE correction_request SET status = 'APPLIED', after_revision_id = $3, decided_by = $4, decided_at = now()
      WHERE request_id = $1 AND tenant_id = $2`,
    [cr.request_id, ctx.user.tenantId, newRevId, ctx.user.userId])

  const eventId = uuidv7()
  const payload = {
    requestId: cr.request_id, approvalId: ap.approval_id, recordId,
    beforeRevisionId: cur.revision_id, afterRevisionId: newRevId, versionNo: newVersionNo,
    beforePanelCount: cur.panel_total, afterPanelCount: panelTotal, selfApprovalReasonCode: selfReason
  }
  await c.query(
    `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
     VALUES ($1,$2,'work_record',$3,$4,'WORK_RECORD_CORRECTED',$5,$6,$7)`,
    [eventId, ctx.user.tenantId, recordId, newVersionNo, eventId, JSON.stringify(payload), hashObj(payload)])
  await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'work_record.corrected',$3)`,
    [uuidv7(), ctx.user.tenantId, JSON.stringify({ eventId, requestId: cr.request_id, recordId, versionNo: newVersionNo, panelCount: panelTotal })])
  await c.query(
    `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, before_hash, after_hash, reason)
     VALUES ($1,$2,$3,'CORRECTION_APPLIED','work_record',$4,$5,$6,$7)`,
    [uuidv7(), ctx.user.tenantId, ctx.user.userId, recordId,
      hashObj({ revisionId: cur.revision_id, panelTotal: cur.panel_total }),
      hashObj({ revisionId: newRevId, panelTotal }),
      comment || cr.reason])

  return { approvalId: ap.approval_id, recordId, requestId: cr.request_id, decision, versionNo: newVersionNo, panelCount: panelTotal }
}

async function decideApproval(ctx, approvalId, body = {}) {
  requireOwner(ctx.user)
  if (!isUuid(approvalId)) throw E.notFound('审批单')
  const decision = String(body.decision || '').toUpperCase()
  if (!['APPROVED', 'REJECTED'].includes(decision)) throw E.validation('decision 必须为 APPROVED 或 REJECTED')
  const comment = body.comment ? String(body.comment).trim().slice(0, 300) : null
  const selfReason = body.selfApprovalReasonCode ? String(body.selfApprovalReasonCode).trim().slice(0, 64) : null

  return withTx(ctx.db, async (c) => {
    const aRes = await c.query(
      `SELECT * FROM approval WHERE approval_id = $1 AND tenant_id = $2 FOR UPDATE`,
      [approvalId, ctx.user.tenantId])
    if (!aRes.rowCount) throw E.notFound('审批单')
    const ap = aRes.rows[0]
    if (ap.result !== 'PENDING') throw E.conflict('ALREADY_DECIDED', '该审批单已处理')
    if (ap.applicant_id === ctx.user.userId && !selfReason) {
      throw new AppError(422, 'SELF_APPROVAL_REASON_REQUIRED', '不可无理由自审；老板例外审批须填写 selfApprovalReasonCode')
    }

    await c.query(
      `UPDATE approval SET approver_id = $3, result = $4, comment = $5, self_approval_reason_code = $6, decided_at = now()
        WHERE approval_id = $1 AND tenant_id = $2`,
      [approvalId, ctx.user.tenantId, ctx.user.userId, decision, comment, selfReason])

    if (ap.object_type === 'WORK_RECORD_CORRECTION') {
      return applyCorrectionInTx(c, ctx, ap, decision, comment, selfReason)
    }

    const recordId = ap.object_id
    const wrRes = await c.query(
      `SELECT w.*, r.revision_id, r.version_no, r.vehicle_id, r.license_plate_hash, r.license_plate_cipher,
              r.vin_hash, r.vin_cipher, r.work_order_no, r.vehicle_identity_photo_id, r.completed_date, r.calc_status, r.panel_total::text AS panel_total,
              r.note, r.client_preview_qty, r.is_backfill, r.backfill_reason, r.approval_id
         FROM work_record w JOIN work_record_revision r ON r.revision_id = w.current_revision_id
        WHERE w.work_record_id = $1 AND w.tenant_id = $2 FOR UPDATE OF w`,
      [recordId, ctx.user.tenantId])
    const cur = wrRes.rows[0]
    const newRevId = uuidv7()
    const newVersionNo = cur.version_no + 1

    await c.query(
      `INSERT INTO work_record_revision
         (revision_id, tenant_id, work_record_id, version_no, previous_revision_id, vehicle_id,
          license_plate_hash, license_plate_cipher, vin_hash, vin_cipher, work_order_no, vehicle_identity_photo_id, completed_date,
          calc_status, panel_total, note, client_preview_qty, is_backfill, backfill_reason, backfill_status,
          approval_id, revision_reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)`,
      [newRevId, ctx.user.tenantId, recordId, newVersionNo, cur.revision_id, cur.vehicle_id,
        cur.license_plate_hash, cur.license_plate_cipher, cur.vin_hash, cur.vin_cipher, cur.work_order_no, cur.vehicle_identity_photo_id,
        cur.completed_date, cur.calc_status, cur.panel_total, cur.note, cur.client_preview_qty,
        cur.is_backfill, cur.backfill_reason, decision, approvalId,
        decision === 'APPROVED' ? 'BACKFILL_APPROVED' : 'BACKFILL_REJECTED', ctx.user.userId])

    const curItems = (await c.query(
      `SELECT wi.work_item_id, wi.row_version AS item_row_version, iv.*
         FROM work_item wi JOIN work_item_version iv ON iv.item_version_id = wi.current_version_id
        WHERE wi.work_record_id = $1 AND wi.tenant_id = $2`, [recordId, ctx.user.tenantId])).rows
    for (const it of curItems) {
      const newIvId = uuidv7()
      const adm = decision === 'APPROVED' ? (it.rule_status === 'MATCHED' ? 'ADMITTED' : 'PENDING') : 'EXCLUDED'
      await c.query(
        `INSERT INTO work_item_version
           (item_version_id, tenant_id, work_item_id, revision_id, version_no, previous_item_version_id,
            part_id, rule_version_id, mapping_id, rule_status, block_qty, is_special, evidence_status, admission_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [newIvId, ctx.user.tenantId, it.work_item_id, newRevId, it.version_no + 1, it.item_version_id,
          it.part_id, it.rule_version_id, it.mapping_id, it.rule_status, it.block_qty, it.is_special, it.evidence_status, adm])
      await c.query(
        `UPDATE work_item SET current_version_id = $3, row_version = row_version + 1
          WHERE work_item_id = $1 AND tenant_id = $2 AND row_version = $4`,
        [it.work_item_id, ctx.user.tenantId, newIvId, it.item_row_version])
    }

    const cas = await c.query(
      `UPDATE work_record SET current_revision_id = $3, row_version = row_version + 1
        WHERE work_record_id = $1 AND tenant_id = $2 AND row_version = $4`,
      [recordId, ctx.user.tenantId, newRevId, cur.row_version])
    if (cas.rowCount !== 1) throw E.conflict('VERSION_CONFLICT', '并发版本冲突，请重试')

    const eventId = uuidv7()
    const payload = { approvalId, recordId, decision, revisionId: newRevId, versionNo: newVersionNo, selfApprovalReasonCode: selfReason }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'work_record',$3,$4,'WORK_RECORD_BACKFILL_DECIDED',$5,$6,$7)`,
      [eventId, ctx.user.tenantId, recordId, newVersionNo, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'work_record.backfill_decided',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({ eventId, approvalId, recordId, decision })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'BACKFILL_APPROVAL_DECIDE','approval',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, approvalId, hashObj(payload), comment || decision])

    return { approvalId, recordId, decision, versionNo: newVersionNo }
  })
}

// ---------- 查询 ----------
const RECORD_SELECT = `
  SELECT w.work_record_id, w.tenant_id, w.store_id, s.name AS store_name, w.submitted_at, w.row_version,
         r.version_no, r.completed_date, r.calc_status, r.panel_total::text AS panel_total, r.note,
         r.is_backfill, r.backfill_reason, r.backfill_status, r.approval_id, r.revision_reason,
         r.license_plate_cipher, r.vin_cipher, r.work_order_no, r.vehicle_identity_photo_id, v.brand, v.model,
         COALESCE((SELECT json_agg(json_build_object(
                     'workItemId', iv.work_item_id,
                     'partId', iv.part_id, 'name', p.name, 'ruleStatus', iv.rule_status,
                     'panelCount', iv.block_qty::text, 'evidenceStatus', iv.evidence_status,
                     'isSpecial', iv.is_special, 'admissionStatus', iv.admission_status,
                     'ruleVersionId', iv.rule_version_id,
                     'currentRuleVersionId', cur_m.rule_version_id,
                     'photos', COALESCE((SELECT json_agg(json_build_object(
                                           'photoId', ea.attachment_id,
                                           'evidenceType', el.evidence_type,
                                           'uploadedAt', ea.uploaded_at))
                                          FROM evidence_link el
                                          JOIN evidence_attachment ea ON ea.tenant_id = el.tenant_id AND ea.attachment_id = el.attachment_id
                                         WHERE el.tenant_id = iv.tenant_id AND el.work_item_id = iv.work_item_id), '[]'::json))
                     ORDER BY p.sort_no, p.code)
                    FROM work_item_version iv
                    JOIN part p ON p.part_id = iv.part_id
                    LEFT JOIN part_rule_mapping cur_m
                      ON cur_m.part_id = iv.part_id AND cur_m.store_id = w.store_id AND cur_m.valid_during @> r.completed_date
                   WHERE iv.tenant_id = w.tenant_id AND iv.revision_id = r.revision_id AND iv.fact_status <> 'VOIDED'), '[]'::json) AS parts
    FROM work_record w
    JOIN work_record_revision r ON r.revision_id = w.current_revision_id
    JOIN store s ON s.tenant_id = w.tenant_id AND s.store_id = w.store_id
    LEFT JOIN vehicle v ON v.tenant_id = w.tenant_id AND v.vehicle_id = r.vehicle_id`

function photoReadUrl(storage, photoId, tenantId) {
  if (storage && typeof storage.getSignedReadUrl === 'function') {
    return storage.getSignedReadUrl(photoId, tenantId, `${tenantId}/${photoId}`)
  }
  return signPhotoUrl(photoId, tenantId)
}

function toRecord(row, includeSignedPhotos = false, storage = null) {
  let ruleMismatch = false
  const parts = row.parts.map(({ ruleVersionId, currentRuleVersionId, workItemId, photos, ...rest }) => {
    if (rest.ruleStatus === 'MATCHED' && currentRuleVersionId && ruleVersionId !== currentRuleVersionId) {
      ruleMismatch = true
    }
    const item = { ...rest }
    if (includeSignedPhotos) {
      item.photos = (photos || []).map((ph) => ({
        photoId: ph.photoId,
        evidenceType: ph.evidenceType,
        uploadedAt: ph.uploadedAt,
        url: photoReadUrl(storage, ph.photoId, row.tenant_id)
      }))
    }
    return item
  })
  const vehicle = {
    licensePlate: pii.decrypt(row.license_plate_cipher),
    vin: pii.decrypt(row.vin_cipher),
    brand: row.brand || null,
    model: row.model || null,
    workOrderNo: row.work_order_no || null,
    identityPhotoId: row.vehicle_identity_photo_id || null
  }
  if (includeSignedPhotos && row.vehicle_identity_photo_id) {
    vehicle.identityPhotoUrl = photoReadUrl(storage, row.vehicle_identity_photo_id, row.tenant_id)
  }
  return {
    id: row.work_record_id,
    storeId: row.store_id,
    storeName: row.store_name,
    rowVersion: Number(row.row_version),
    versionNo: row.version_no,
    vehicle,
    completedDate: row.completed_date,
    status: row.calc_status,
    isBackfill: Boolean(row.is_backfill),
    backfillReason: row.backfill_reason || null,
    backfillStatus: row.backfill_status || 'NONE',
    approvalId: row.approval_id || null,
    revisionReason: row.revision_reason || 'INITIAL',
    ruleMismatch,
    panelCount: row.panel_total,
    ruleVersionIds: [...new Set(row.parts.map((p) => p.ruleVersionId).filter(Boolean))],
    parts,
    note: row.note || null,
    createdAt: row.submitted_at.toISOString()
  }
}

function visibility(user, params) {
  params.push(user.tenantId); const t = `w.tenant_id = $${params.length}`
  if (user.roles.includes('DEALER_OWNER')) return t // 老板看本租户全部
  params.push(user.storeIds); const st = `w.store_id = ANY($${params.length}::uuid[])`
  if (user.roles.includes('SALESPERSON')) return `${t} AND ${st}` // 业务员看授权门店全部（PRD §4.3）
  params.push(user.userId); const own = `w.painter_user_id = $${params.length}` // 漆工仅看自己（PRD §4.4）
  return `${t} AND ${st} AND ${own}`
}

async function listWorkRecords(ctx, q) {
  const user = ctx.user
  const page = Math.min(10000, Math.max(1, Number.parseInt(q.page, 10) || 1))
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(q.pageSize, 10) || 20))
  for (const k of ['dateFrom', 'dateTo']) if (q[k] && !isRealDate(String(q[k]))) throw E.validation(`${k} 必须为 YYYY-MM-DD`)
  if (q.storeId && !isUuid(q.storeId)) throw E.validation('storeId 非法')

  const params = []
  let where = visibility(user, params)
  if (q.storeId) { params.push(q.storeId); where += ` AND w.store_id = $${params.length}` }
  if (q.status && ['CALCULATED', 'PENDING_RULE'].includes(String(q.status))) {
    params.push(String(q.status)); where += ` AND r.calc_status = $${params.length}`
  }
  if (q.dateFrom) { params.push(q.dateFrom); where += ` AND r.completed_date >= $${params.length}::date` }
  if (q.dateTo) { params.push(q.dateTo); where += ` AND r.completed_date <= $${params.length}::date` }

  const total = await ctx.db.query(
    `SELECT count(*)::int AS n FROM work_record w JOIN work_record_revision r ON r.revision_id = w.current_revision_id WHERE ${where}`, params)
  const listParams = [...params, pageSize, (page - 1) * pageSize]
  const rows = await ctx.db.query(
    `${RECORD_SELECT} WHERE ${where} ORDER BY w.submitted_at DESC, w.work_record_id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, listParams)
  return { items: rows.rows.map((r) => toRecord(r, false)), total: total.rows[0].n, page, pageSize }
}

async function getWorkRecordInClient(db, user, id, storage = null) {
  if (!isUuid(id)) throw E.notFound('作业记录')
  const params = []
  const where = visibility(user, params)
  params.push(id)
  const r = await db.query(`${RECORD_SELECT} WHERE ${where} AND w.work_record_id = $${params.length}`, params)
  if (!r.rowCount) throw E.notFound('作业记录')
  const detail = toRecord(r.rows[0], true, storage)
  const revs = await db.query(
    `SELECT version_no, calc_status, panel_total::text AS panel_total, backfill_status, revision_reason, created_at
       FROM work_record_revision WHERE tenant_id = $1 AND work_record_id = $2 ORDER BY version_no DESC`,
    [user.tenantId, id])
  detail.revisions = revs.rows.map((rv) => ({
    versionNo: rv.version_no,
    status: rv.calc_status,
    panelCount: rv.panel_total,
    backfillStatus: rv.backfill_status,
    revisionReason: rv.revision_reason,
    createdAt: rv.created_at.toISOString()
  }))
  const corrs = await db.query(
    `SELECT request_id, approval_id, reason, status, created_at FROM correction_request
      WHERE tenant_id = $1 AND work_record_id = $2 ORDER BY created_at DESC`,
    [user.tenantId, id])
  detail.corrections = corrs.rows.map((cr) => ({
    requestId: cr.request_id, approvalId: cr.approval_id, reason: cr.reason, status: cr.status, createdAt: cr.created_at.toISOString()
  }))
  const rws = await db.query(
    `SELECT rework_id, rework_date, reason, verify_status, created_at FROM rework_record
      WHERE tenant_id = $1 AND work_record_id = $2 ORDER BY created_at DESC`,
    [user.tenantId, id])
  detail.reworks = rws.rows.map((rw) => ({
    reworkId: rw.rework_id, reworkDate: rw.rework_date, reason: rw.reason, verifyStatus: rw.verify_status, createdAt: rw.created_at.toISOString()
  }))
  return detail
}

async function getWorkRecord(ctx, id) {
  return getWorkRecordInClient(ctx.db, ctx.user, id, ctx.storage)
}

module.exports = {
  createWorkRecord, listWorkRecords, getWorkRecord, listParts, assertStoreAccess,
  recalculatePending, createCorrectionRequest, listApprovals, decideApproval,
  requestHash, todayInShanghai, diffNaturalDays
}
