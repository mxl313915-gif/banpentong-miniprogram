// 合同规则管理服务（PRD §6：每门店独立配置；不可变版本；有效期不重叠；支持 §6.5 回溯截断旧版本；不自动重算历史已计算记录）
const crypto = require('crypto')
const { E } = require('../errors')
const { quantize, toWire } = require('../decimal')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')
const { requireOwner } = require('./storeService')

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const hashObj = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest()

function isRealDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

const CODE_RE = /^[A-Za-z0-9_-]{2,32}$/

async function listCatalogParts(ctx, query = {}) {
  const isOwner = ctx.user.roles.includes('DEALER_OWNER')
  const includeInactive = isOwner && (
    query.includeInactive === true ||
    query.includeInactive === 'true' ||
    query.includeDisabled === true ||
    query.includeDisabled === 'true'
  )
  const r = await ctx.db.query(
    `SELECT part_id, tenant_id, code, name, category_name, sort_no, status
       FROM part
      WHERE (tenant_id IS NULL OR tenant_id = $1)
        AND ($2::boolean OR status = 'ACTIVE')
      ORDER BY sort_no, code`,
    [ctx.user.tenantId, includeInactive])
  return r.rows.map((p) => ({
    id: p.part_id,
    code: p.code,
    name: p.name,
    categoryName: p.category_name,
    sortNo: p.sort_no,
    status: p.status,
    isCustom: p.tenant_id !== null
  }))
}

async function createCustomPart(ctx, body = {}) {
  requireOwner(ctx.user)
  const b = body || {}
  const name = String(b.name || '').trim()
  if (!name || name.length > 40) throw E.validation('部件名称必填且不超过 40 字')
  const categoryName = String(b.categoryName || '其他部件').trim()
  if (!categoryName || categoryName.length > 24) throw E.validation('部件分类不超过 24 字')

  let code = b.code != null && String(b.code).trim() !== '' ? String(b.code).trim() : `cp-${crypto.randomBytes(4).toString('hex')}`
  if (!CODE_RE.test(code)) throw E.validation('部件编码须为 2–32 位字母/数字/短横线/下划线')

  let sortNo = null
  if (b.sortNo != null && b.sortNo !== '') {
    const n = Number(b.sortNo)
    if (!Number.isInteger(n) || n < 0 || n > 9999) throw E.validation('排序号须为 0–9999 的整数')
    sortNo = n
  }

  return withTx(ctx.db, async (c) => {
    const dupName = await c.query(
      `SELECT part_id FROM part
        WHERE status = 'ACTIVE' AND (tenant_id IS NULL OR tenant_id = $1) AND name = $2`,
      [ctx.user.tenantId, name])
    if (dupName.rowCount) throw E.conflict('PART_NAME_DUPLICATE', `已存在同名启用部件「${name}」`)

    if (sortNo === null) {
      const maxRes = await c.query(
        `SELECT COALESCE(MAX(sort_no), 100)::int + 10 AS next_sort FROM part WHERE tenant_id IS NULL OR tenant_id = $1`,
        [ctx.user.tenantId])
      sortNo = maxRes.rows[0].next_sort
    }

    const partId = uuidv7()
    try {
      await c.query(
        `INSERT INTO part (part_id, tenant_id, code, name, category_name, sort_no, status)
         VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE')`,
        [partId, ctx.user.tenantId, code, name, categoryName, sortNo])
    } catch (e) {
      if (e.code === '23505') throw E.conflict('PART_CODE_DUPLICATE', `部件编码「${code}」已存在`)
      throw e
    }

    const result = { id: partId, code, name, categoryName, sortNo, status: 'ACTIVE', isCustom: true }
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'PART_CREATE','part',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, partId, hashObj(result), `新增自定义部件：${name}`])
    return result
  })
}

async function updateCustomPart(ctx, partId, body = {}) {
  requireOwner(ctx.user)
  if (!isUuid(partId)) throw E.notFound('部件')
  const b = body || {}

  if (b.name !== undefined) {
    const nm = String(b.name || '').trim()
    if (!nm || nm.length > 40) throw E.validation('部件名称必填且不超过 40 字')
  }
  if (b.categoryName !== undefined) {
    const cat = String(b.categoryName || '').trim()
    if (!cat || cat.length > 24) throw E.validation('部件分类必填且不超过 24 字')
  }
  if (b.sortNo !== undefined) {
    const n = Number(b.sortNo)
    if (!Number.isInteger(n) || n < 0 || n > 9999) throw E.validation('排序号须为 0–9999 的整数')
  }
  if (b.status !== undefined && b.status !== 'ACTIVE' && b.status !== 'INACTIVE') {
    throw E.validation('部件状态仅允许 ACTIVE 或 INACTIVE（历史使用后只停用、不可物理删除）')
  }

  return withTx(ctx.db, async (c) => {
    const curRes = await c.query(
      `SELECT part_id, tenant_id, code, name, category_name, sort_no, status FROM part WHERE part_id = $1 FOR UPDATE`,
      [partId])
    if (!curRes.rowCount) throw E.notFound('部件')
    const cur = curRes.rows[0]
    if (cur.tenant_id === null) {
      throw E.forbidden('系统标准部件不可修改或停用，请通过合同规则开关控制或新增自定义部件')
    }
    if (cur.tenant_id !== ctx.user.tenantId) throw E.notFound('部件')

    const nextName = b.name !== undefined ? String(b.name).trim() : cur.name
    const nextCategory = b.categoryName !== undefined ? String(b.categoryName).trim() : cur.category_name
    const nextSort = b.sortNo !== undefined ? Number(b.sortNo) : cur.sort_no
    const nextStatus = b.status !== undefined ? b.status : cur.status

    if (nextStatus === 'ACTIVE') {
      const dupName = await c.query(
        `SELECT part_id FROM part
          WHERE status = 'ACTIVE' AND (tenant_id IS NULL OR tenant_id = $1)
            AND name = $2 AND part_id <> $3`,
        [ctx.user.tenantId, nextName, partId])
      if (dupName.rowCount) throw E.conflict('PART_NAME_DUPLICATE', `已存在同名启用部件「${nextName}」`)
    }

    await c.query(
      `UPDATE part SET name = $2, category_name = $3, sort_no = $4, status = $5
        WHERE part_id = $1 AND tenant_id = $6`,
      [partId, nextName, nextCategory, nextSort, nextStatus, ctx.user.tenantId])

    const before = { id: cur.part_id, code: cur.code, name: cur.name, categoryName: cur.category_name, sortNo: cur.sort_no, status: cur.status, isCustom: true }
    const after = { id: cur.part_id, code: cur.code, name: nextName, categoryName: nextCategory, sortNo: nextSort, status: nextStatus, isCustom: true }
    const action = nextStatus === 'INACTIVE' && cur.status === 'ACTIVE' ? 'PART_DISABLE' : 'PART_UPDATE'
    const reason = String(b.reason || (action === 'PART_DISABLE' ? `停用自定义部件：${nextName}` : `更新自定义部件：${nextName}`)).slice(0, 200)
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, before_hash, after_hash, reason)
       VALUES ($1,$2,$3,$4,'part',$5,$6,$7,$8)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, action, partId, hashObj(before), hashObj(after), reason])
    return after
  })
}

async function listStoreRules(ctx, storeId) {
  if (!isUuid(storeId)) throw E.notFound('门店')
  const st = await ctx.db.query('SELECT store_id, name FROM store WHERE store_id = $1 AND tenant_id = $2', [storeId, ctx.user.tenantId])
  if (!st.rowCount) throw E.notFound('门店')
  if (!ctx.user.roles.includes('DEALER_OWNER') && !ctx.user.storeIds.includes(storeId)) throw E.forbiddenStore()

  const r = await ctx.db.query(
    `SELECT v.rule_version_id, v.project_id, cp.code AS project_code, cp.name AS project_name, cp.clause_no,
            v.version_no, lower(v.valid_during)::text AS valid_from, upper(v.valid_during)::text AS valid_to,
            v.unit_price::text AS unit_price, v.change_reason, v.change_summary, v.special_repeat_note, v.created_at,
            COALESCE((SELECT json_agg(json_build_object(
                        'mappingId', m.mapping_id, 'partId', m.part_id, 'partName', p.name,
                        'categoryName', p.category_name, 'panelCount', m.block_qty::text,
                        'isSpecial', m.is_special, 'photoRequired', m.photo_required)
                      ORDER BY p.sort_no, p.code)
                       FROM part_rule_mapping m JOIN part p ON p.part_id = m.part_id
                      WHERE m.rule_version_id = v.rule_version_id), '[]'::json) AS mappings
       FROM contract_rule_version v
       JOIN contract_project cp ON cp.tenant_id = v.tenant_id AND cp.project_id = v.project_id
      WHERE v.tenant_id = $1 AND v.store_id = $2
      ORDER BY cp.code ASC, v.version_no DESC`, [ctx.user.tenantId, storeId])

  return {
    storeId,
    storeName: st.rows[0].name,
    versions: r.rows.map((x) => ({
      ruleVersionId: x.rule_version_id,
      projectId: x.project_id,
      projectCode: x.project_code,
      projectName: x.project_name,
      clauseNo: x.clause_no || null,
      versionNo: x.version_no,
      validFrom: x.valid_from,
      validTo: x.valid_to || null, // 半开区间上界 [validFrom, validTo)，null 表示长期有效
      unitPrice: x.unit_price || null, // 仅内部参考估算（PRD §6.8）
      changeReason: x.change_reason || null,
      changeSummary: x.change_summary || null,
      specialRepeatNote: x.special_repeat_note || null,
      createdAt: x.created_at.toISOString(),
      mappings: x.mappings
    }))
  }
}

async function publishRuleVersion(ctx, storeId, body) {
  requireOwner(ctx.user)
  if (!isUuid(storeId)) throw E.notFound('门店')
  const b = body || {}

  const projectCode = String(b.projectCode || 'PAINT').trim().toUpperCase()
  const projectName = String(b.projectName || '喷漆').trim()
  if (!projectCode || projectCode.length > 32) throw E.validation('合同项目编码必填且不超过 32 字符')
  if (!projectName || projectName.length > 60) throw E.validation('合同项目名称必填且不超过 60 字符')
  if (!isRealDate(b.validFrom)) throw E.validation('validFrom 必须为有效日期 YYYY-MM-DD')
  const validTo = b.validTo || null
  if (validTo && (!isRealDate(validTo) || validTo <= b.validFrom)) {
    throw E.validation('validTo 必须晚于 validFrom')
  }
  const changeReason = String(b.changeReason || '').trim()
  if (!changeReason || changeReason.length > 200) throw E.validation('必须填写修改/发布原因（PRD §6.3）')

  let unitPrice = null
  if (b.unitPrice != null && b.unitPrice !== '') {
    const up = Number(b.unitPrice)
    if (!Number.isFinite(up) || up < 0) throw E.validation('参考单价必须为非负数')
    unitPrice = up.toFixed(4)
  }

  if (!Array.isArray(b.mappings) || b.mappings.length < 1) throw E.validation('至少配置一个部件映射')
  const seenParts = new Set()
  const parsedMappings = b.mappings.map((m, i) => {
    if (!m || typeof m !== 'object' || !isUuid(m.partId)) throw E.validation(`mappings[${i}].partId 非法`)
    if (seenParts.has(m.partId)) throw E.validation(`部件重复配置：${m.partId}`)
    seenParts.add(m.partId)
    let wireQty
    try { wireQty = toWire(quantize(m.panelCount)) } catch (_) { throw E.validation(`mappings[${i}].panelCount 非法`) }
    const isSpecial = Boolean(m.isSpecial)
    return { partId: m.partId, blockQty: wireQty, isSpecial, photoRequired: isSpecial || Boolean(m.photoRequired) }
  })

  const allowTruncate = Boolean(b.allowRetroactiveTruncate)

  return withTx(ctx.db, async (c) => {
    const st = await c.query('SELECT store_id, name FROM store WHERE store_id = $1 AND tenant_id = $2 FOR SHARE', [storeId, ctx.user.tenantId])
    if (!st.rowCount) throw E.notFound('门店')

    // 校验所有部件存在且启用
    const partIds = parsedMappings.map((m) => m.partId)
    const pRes = await c.query(
      `SELECT part_id, name FROM part WHERE part_id = ANY($1::uuid[]) AND status = 'ACTIVE' AND (tenant_id IS NULL OR tenant_id = $2)`,
      [partIds, ctx.user.tenantId])
    if (pRes.rowCount !== partIds.length) throw E.validation('包含不存在或已停用的部件')

    // 查找或创建合同项目（按门店+项目编码锁定）
    let proj = await c.query(
      `SELECT project_id, name, clause_no FROM contract_project WHERE tenant_id = $1 AND store_id = $2 AND code = $3 FOR UPDATE`,
      [ctx.user.tenantId, storeId, projectCode])
    let projectId
    if (!proj.rowCount) {
      projectId = uuidv7()
      await c.query(
        `INSERT INTO contract_project (project_id, tenant_id, store_id, code, name, clause_no) VALUES ($1,$2,$3,$4,$5,$6)`,
        [projectId, ctx.user.tenantId, storeId, projectCode, projectName, b.clauseNo || null])
    } else {
      projectId = proj.rows[0].project_id
      const nextClause = b.clauseNo !== undefined ? (b.clauseNo || null) : proj.rows[0].clause_no
      if (proj.rows[0].name !== projectName || proj.rows[0].clause_no !== nextClause) {
        await c.query(
          `UPDATE contract_project SET name = $3, clause_no = $4 WHERE tenant_id = $1 AND project_id = $2`,
          [ctx.user.tenantId, projectId, projectName, nextClause])
      }
    }

    // PRD §6.5 回溯生效：若允许截断，把本项目内 lower < validFrom 且覆盖 validFrom 的旧版本截断到 [lower, validFrom)（前一天结束）
    const truncatedIds = []
    if (allowTruncate) {
      const overlaps = await c.query(
        `SELECT rule_version_id, lower(valid_during)::text AS lf
           FROM contract_rule_version
          WHERE tenant_id = $1 AND project_id = $2
            AND valid_during && daterange($3::date, $4::date)
          ORDER BY version_no FOR UPDATE`,
        [ctx.user.tenantId, projectId, b.validFrom, validTo])
      for (const ov of overlaps.rows) {
        if (ov.lf >= b.validFrom) {
          throw E.conflict('RULE_DATE_OVERLAP', `存在生效日起始于 ${ov.lf} 的版本，无法截断；请调整生效日期`)
        }
        await c.query(
          `UPDATE part_rule_mapping SET valid_during = daterange(lower(valid_during), $2::date)
            WHERE tenant_id = $1 AND rule_version_id = $3`,
          [ctx.user.tenantId, b.validFrom, ov.rule_version_id])
        await c.query(
          `UPDATE contract_rule_version SET valid_during = daterange(lower(valid_during), $2::date)
            WHERE tenant_id = $1 AND rule_version_id = $3`,
          [ctx.user.tenantId, b.validFrom, ov.rule_version_id])
        truncatedIds.push(ov.rule_version_id)
      }
    }

    const verRes = await c.query(
      `SELECT COALESCE(MAX(version_no), 0)::int + 1 AS next_ver FROM contract_rule_version WHERE tenant_id = $1 AND project_id = $2`,
      [ctx.user.tenantId, projectId])
    const versionNo = verRes.rows[0].next_ver
    const ruleVersionId = uuidv7()

    try {
      await c.query(
        `INSERT INTO contract_rule_version
           (rule_version_id, tenant_id, project_id, store_id, version_no, valid_during, unit_price,
            change_reason, change_summary, special_repeat_note, created_by)
         VALUES ($1,$2,$3,$4,$5,daterange($6::date,$7::date),$8,$9,$10,$11,$12)`,
        [ruleVersionId, ctx.user.tenantId, projectId, storeId, versionNo, b.validFrom, validTo, unitPrice,
          changeReason, b.changeSummary || null, b.specialRepeatNote || null, ctx.user.userId])

      for (const m of parsedMappings) {
        await c.query(
          `INSERT INTO part_rule_mapping
             (mapping_id, tenant_id, rule_version_id, store_id, part_id, valid_during, block_qty, is_special, photo_required)
           VALUES ($1,$2,$3,$4,$5,daterange($6::date,$7::date),$8,$9,$10)`,
          [uuidv7(), ctx.user.tenantId, ruleVersionId, storeId, m.partId, b.validFrom, validTo,
            m.blockQty, m.isSpecial, m.photoRequired])
      }
    } catch (e) {
      if (e.code === '23P01') {
        throw E.conflict('RULE_DATE_OVERLAP', '所选日期区间与现有合同规则或部件映射重叠；如需覆盖旧版本请勾选“回溯截断旧版本”')
      }
      throw e
    }

    // PRD §6.5 / §6.7：不自动重算已计算记录；仅统计受影响提示数，供老板决策
    const stats = await c.query(
      `SELECT
         count(*) FILTER (WHERE r.calc_status = 'CALCULATED')::int AS affected_calculated,
         count(*) FILTER (WHERE r.calc_status = 'PENDING_RULE')::int AS pending_records
         FROM work_record w JOIN work_record_revision r ON r.revision_id = w.current_revision_id
        WHERE w.tenant_id = $1 AND w.store_id = $2
          AND r.completed_date >= $3::date AND ($4::date IS NULL OR r.completed_date < $4::date)`,
      [ctx.user.tenantId, storeId, b.validFrom, validTo])

    const eventId = uuidv7()
    const payload = { ruleVersionId, storeId, projectId, projectCode, versionNo, validFrom: b.validFrom, validTo, truncatedIds, mappingCount: parsedMappings.length }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'contract_project',$3,$4,'CONTRACT_RULE_PUBLISHED',$5,$6,$7)`,
      [eventId, ctx.user.tenantId, projectId, versionNo, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(
      `INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'contract_rule.published',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({ eventId, storeId, storeName: st.rows[0].name, projectName, versionNo, validFrom: b.validFrom })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'CONTRACT_RULE_PUBLISH','contract_rule_version',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, ruleVersionId, hashObj(payload), changeReason])

    return {
      ruleVersionId,
      projectId,
      projectCode,
      projectName,
      versionNo,
      validFrom: b.validFrom,
      validTo,
      truncatedVersionIds: truncatedIds,
      mappingCount: parsedMappings.length,
      affectedCalculatedCount: stats.rows[0].affected_calculated,
      pendingRecordCount: stats.rows[0].pending_records
    }
  })
}

module.exports = { listCatalogParts, createCustomPart, updateCustomPart, listStoreRules, publishRuleVersion }
