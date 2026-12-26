// 4S 店结算数据管理服务（PRD 第12章：期间与施工月份分离、4种修正关系、有效集合 S 与明细细化余额池）
// 权限红线（PRD §4.4）：漆工严禁查看或录入任何结算数据（403）
const crypto = require('crypto')
const { E, AppError } = require('../errors')
const { quantizeSigned, parseWireSigned, toWire, toWireSigned } = require('../decimal')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const YM_RE = /^\d{4}-\d{2}$/
const RELATIONS = new Set(['INITIAL', 'REPLACE', 'INCREMENT', 'CORRECTION', 'REFINEMENT'])
const SOURCE_TYPES = new Set(['MANUAL_ENTRY', 'FILE_IMPORT', 'OTHER'])
const hashObj = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest()

function isRealDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false
  const d = new Date(`${s}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

async function assertSettlementAccess(ctx, db, storeId) {
  const { user } = ctx
  if (!user.roles.includes('DEALER_OWNER') && !user.roles.includes('SALESPERSON')) {
    throw E.forbidden('漆工不可访问内部结算数据（PRD §4.4）')
  }
  if (!isUuid(storeId)) throw E.notFound('门店')
  const st = await db.query('SELECT store_id, name FROM store WHERE store_id = $1 AND tenant_id = $2', [storeId, user.tenantId])
  if (!st.rowCount) throw E.notFound('门店')
  if (!user.roles.includes('DEALER_OWNER') && !user.storeIds.includes(storeId)) throw E.forbiddenStore()
  return { storeId: st.rows[0].store_id, name: st.rows[0].name }
}

// 查询结算版本链与有效集合 S（PRD §12.9：绝不把所有历史版本简单相加）
async function listSettlements(ctx, storeId, q = {}) {
  const store = await assertSettlementAccess(ctx, ctx.db, storeId)
  const params = [ctx.user.tenantId, storeId]
  let filter = ''
  if (q.period) {
    if (!YM_RE.test(String(q.period))) throw E.validation('period 必须为 YYYY-MM')
    params.push(`${q.period}-01`)
    filter = ` AND b.period = $${params.length}::date`
  }

  const r = await ctx.db.query(
    `SELECT v.settlement_version_id, v.batch_id, v.version_no, v.relation_type, v.replaces_id,
            v.is_effective, v.total_qty::text AS total_qty, v.remaining_pool_qty::text AS remaining_pool_qty,
            v.source_key, v.reason, v.created_at,
            to_char(b.period, 'YYYY-MM') AS period, b.period_start, b.period_end, b.settlement_date,
            to_char(b.work_month, 'YYYY-MM') AS work_month, b.source_type, b.note,
            COALESCE((SELECT json_agg(json_build_object(
                        'lineId', l.line_id, 'sourceEventId', l.source_event_id,
                        'dimensions', l.dimensions, 'qty', l.qty::text))
                       FROM settlement_line l WHERE l.settlement_version_id = v.settlement_version_id), '[]'::json) AS lines
       FROM settlement_version v
       JOIN settlement_batch b ON b.tenant_id = v.tenant_id AND b.batch_id = v.batch_id
      WHERE v.tenant_id = $1 AND b.store_id = $2 ${filter}
      ORDER BY v.created_at DESC`, params)

  // 有效集合 S 精确汇总：
  // - 常规有效版本贡献其 total_qty；
  // - 被细化过但仍有未分解余额的父版本（remaining_pool_qty < total_qty 且 is_effective=true）仅贡献 remaining_pool_qty，
  //   避免与子明细版本重复计入（PRD §12.8）！
  let effectiveMicros = 0n
  let unrefinedPoolMicros = 0n
  const versions = r.rows.map((x) => {
    const tot = parseWireSigned(x.total_qty)
    const rem = parseWireSigned(x.remaining_pool_qty)
    let effectiveContribution = '0.000000'
    if (x.is_effective) {
      // 若 remaining_pool_qty 与 total_qty 不相等（曾发生部分明细细化），有效贡献为剩余未分解余额
      const isPartiallyRefined = tot > 0n && rem < tot
      const contrib = isPartiallyRefined ? rem : tot
      effectiveMicros += contrib
      if (isPartiallyRefined) unrefinedPoolMicros += rem
      effectiveContribution = toWireSigned(contrib)
    }
    return {
      settlementVersionId: x.settlement_version_id,
      batchId: x.batch_id,
      versionNo: x.version_no,
      period: x.period,
      periodStart: x.period_start || null,
      periodEnd: x.period_end || null,
      settlementDate: x.settlement_date || null,
      workMonth: x.work_month || null, // 与结算期间分离（PRD §12.3）
      sourceType: x.source_type,
      relationType: x.relation_type,
      replacesId: x.replaces_id || null,
      isEffective: x.is_effective,
      totalQty: x.total_qty,
      remainingPoolQty: x.remaining_pool_qty,
      effectiveContribution,
      sourceKey: x.source_key || null,
      reason: x.reason || null,
      note: x.note || null,
      lines: x.lines,
      createdAt: x.created_at.toISOString()
    }
  })

  return {
    storeId,
    storeName: store.name,
    period: q.period || null,
    effectiveTotalS: toWireSigned(effectiveMicros),
    unrefinedPoolTotal: toWire(unrefinedPoolMicros),
    effectiveVersionCount: versions.filter((v) => v.isEffective).length,
    versions
  }
}

async function createSettlement(ctx, storeId, body = {}) {
  const store = await assertSettlementAccess(ctx, ctx.db, storeId)
  const relationType = String(body.relationType || 'INITIAL').toUpperCase()
  if (!RELATIONS.has(relationType)) throw E.validation('relationType 必须为 INITIAL/REPLACE/INCREMENT/CORRECTION/REFINEMENT')
  const sourceType = String(body.sourceType || 'MANUAL_ENTRY').toUpperCase()
  if (!SOURCE_TYPES.has(sourceType)) throw E.validation('sourceType 非法')

  const period = String(body.period || '')
  if (!YM_RE.test(period)) throw E.validation('period（结算期间）必须为 YYYY-MM')
  const periodDate = `${period}-01`
  const workMonth = body.workMonth ? String(body.workMonth) : null
  if (workMonth && !YM_RE.test(workMonth)) throw E.validation('workMonth 必须为 YYYY-MM')
  if (body.periodStart && !isRealDate(body.periodStart)) throw E.validation('periodStart 必须为 YYYY-MM-DD')
  if (body.periodEnd && !isRealDate(body.periodEnd)) throw E.validation('periodEnd 必须为 YYYY-MM-DD')
  if (body.settlementDate && !isRealDate(body.settlementDate)) throw E.validation('settlementDate 必须为 YYYY-MM-DD')

  // 支持两种粒度（PRD §12.2）：传 lines[] 明细行，或只传 totalQty（月度总量粒度）
  let parsedLines
  if (Array.isArray(body.lines) && body.lines.length) {
    parsedLines = body.lines.map((l, i) => {
      if (!l || typeof l !== 'object') throw E.validation(`lines[${i}] 必须为对象`)
      let micros
      try { micros = quantizeSigned(l.qty) } catch (_) { throw E.validation(`lines[${i}].qty 非法`) }
      return {
        sourceEventId: (l.sourceEventId && isUuid(l.sourceEventId)) ? l.sourceEventId : uuidv7(),
        dimensions: (l.dimensions && typeof l.dimensions === 'object') ? l.dimensions : {},
        micros,
        qtyWire: toWireSigned(micros)
      }
    })
  } else if (body.totalQty != null && body.totalQty !== '') {
    let micros
    try { micros = quantizeSigned(body.totalQty) } catch (_) { throw E.validation('totalQty 非法') }
    parsedLines = [{
      sourceEventId: uuidv7(),
      dimensions: { granularity: 'TOTAL' },
      micros,
      qtyWire: toWireSigned(micros)
    }]
  } else {
    throw E.validation('请提供 totalQty（总量）或 lines（明细行）')
  }

  const totalMicros = parsedLines.reduce((s, l) => s + l.micros, 0n)
  if (relationType !== 'CORRECTION' && totalMicros < 0n) {
    throw E.validation('非更正类结算数量不能为负')
  }
  const sourceKey = body.sourceKey ? String(body.sourceKey).trim().slice(0, 80) : null
  if (relationType === 'INCREMENT' && !sourceKey) {
    throw E.validation('增量补充必须提供来源标识 sourceKey 以防止重复导入（PRD §12.6）')
  }
  const reason = body.reason ? String(body.reason).trim().slice(0, 300) : null
  if (['CORRECTION', 'REPLACE'].includes(relationType) && !reason) {
    throw E.validation('全量替换与指定更正必须填写原因（PRD §12.5/§12.7）')
  }
  const replacesId = body.replacesVersionId ? String(body.replacesVersionId) : null
  if (['CORRECTION', 'REFINEMENT'].includes(relationType) && (!replacesId || !isUuid(replacesId))) {
    throw E.validation('指定更正与明细细化必须指定有效的 replacesVersionId')
  }
  if (replacesId && !isUuid(replacesId)) throw E.validation('replacesVersionId 非法')

  return withTx(ctx.db, async (c) => {
    // 校验防重来源标识
    if (sourceKey) {
      const dup = await c.query(
        `SELECT 1 FROM settlement_version WHERE tenant_id = $1 AND store_id = $2 AND source_key = $3`,
        [ctx.user.tenantId, storeId, sourceKey])
      if (dup.rowCount) throw E.conflict('DUPLICATE_SETTLEMENT_SOURCE', '该来源标识 sourceKey 已录入过增量结算，请勿重复导入')
    }

    const batchId = uuidv7()
    const versionId = uuidv7()
    let versionNo = 1

    if (relationType === 'REPLACE') {
      // PRD §12.5 全量替换：该门店该结算期间原所有有效版本退出当前有效集合（保留历史）
      await c.query(
        `UPDATE settlement_version v SET is_effective = FALSE, remaining_pool_qty = 0
           FROM settlement_batch b
          WHERE v.batch_id = b.batch_id AND v.tenant_id = $1 AND b.store_id = $2 AND b.period = $3::date AND v.is_effective = TRUE`,
        [ctx.user.tenantId, storeId, periodDate])
      const vn = await c.query(
        `SELECT COALESCE(MAX(v.version_no), 0)::int + 1 AS n FROM settlement_version v
           JOIN settlement_batch b ON b.batch_id = v.batch_id
          WHERE v.tenant_id = $1 AND b.store_id = $2 AND b.period = $3::date`,
        [ctx.user.tenantId, storeId, periodDate])
      versionNo = vn.rows[0].n
    } else if (relationType === 'CORRECTION') {
      // PRD §12.7 指定数据更正：仅目标版本退出有效集合，建立新版本取代之
      const tgt = await c.query(
        `SELECT v.settlement_version_id, v.is_effective, v.version_no FROM settlement_version v
           JOIN settlement_batch b ON b.batch_id = v.batch_id
          WHERE v.tenant_id = $1 AND b.store_id = $2 AND v.settlement_version_id = $3 FOR UPDATE OF v`,
        [ctx.user.tenantId, storeId, replacesId])
      if (!tgt.rowCount) throw E.notFound('被更正的结算版本')
      if (!tgt.rows[0].is_effective) throw E.conflict('VERSION_NOT_EFFECTIVE', '目标结算版本已失效，无法再次更正')
      await c.query(`UPDATE settlement_version SET is_effective = FALSE, remaining_pool_qty = 0 WHERE settlement_version_id = $1`, [replacesId])
      versionNo = tgt.rows[0].version_no + 1
    } else if (relationType === 'REFINEMENT') {
      // PRD §12.8 明细细化：从父总量扣减被细化数量，剩余留在父级未分解余额池，绝不重复计入
      if (totalMicros <= 0n) throw E.validation('明细细化数量必须大于 0')
      const par = await c.query(
        `SELECT v.settlement_version_id, v.is_effective, v.remaining_pool_qty::text AS rem, v.version_no
           FROM settlement_version v JOIN settlement_batch b ON b.batch_id = v.batch_id
          WHERE v.tenant_id = $1 AND b.store_id = $2 AND v.settlement_version_id = $3 FOR UPDATE OF v`,
        [ctx.user.tenantId, storeId, replacesId])
      if (!par.rowCount) throw E.notFound('父级结算版本')
      if (!par.rows[0].is_effective) throw E.conflict('VERSION_NOT_EFFECTIVE', '父级结算版本已失效或已全额细化')
      const parentRem = parseWireSigned(par.rows[0].rem)
      if (totalMicros > parentRem) {
        throw new AppError(422, 'REFINEMENT_EXCEEDS_PARENT', `明细细化总量 ${toWire(totalMicros)} 超出父级剩余未分解余额 ${toWire(parentRem)}`)
      }
      const nextRem = parentRem - totalMicros
      await c.query(
        `UPDATE settlement_version SET remaining_pool_qty = $2, is_effective = $3 WHERE settlement_version_id = $1`,
        [replacesId, toWire(nextRem), nextRem > 0n])
      versionNo = par.rows[0].version_no + 1
    }

    await c.query(
      `INSERT INTO settlement_batch (batch_id, tenant_id, store_id, period, period_start, period_end, settlement_date, work_month, source_type, note, created_by)
       VALUES ($1,$2,$3,$4::date,$5::date,$6::date,$7::date,$8::date,$9,$10,$11)`,
      [batchId, ctx.user.tenantId, storeId, periodDate, body.periodStart || null, body.periodEnd || null,
        body.settlementDate || null, workMonth ? `${workMonth}-01` : null, sourceType, body.note || null, ctx.user.userId])

    const totalWire = toWireSigned(totalMicros)
    const poolWire = totalMicros > 0n ? toWire(totalMicros) : '0.000000'
    await c.query(
      `INSERT INTO settlement_version
         (settlement_version_id, tenant_id, batch_id, store_id, version_no, relation_type, replaces_id,
          is_effective, total_qty, remaining_pool_qty, source_key, reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,$8,$9,$10,$11,$12)`,
      [versionId, ctx.user.tenantId, batchId, storeId, versionNo, relationType, replacesId,
        totalWire, poolWire, sourceKey, reason, ctx.user.userId])

    for (const l of parsedLines) {
      await c.query(
        `INSERT INTO settlement_line (line_id, tenant_id, settlement_version_id, source_event_id, dimensions, qty)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [uuidv7(), ctx.user.tenantId, versionId, l.sourceEventId, JSON.stringify(l.dimensions), l.qtyWire])
    }

    const eventId = uuidv7()
    const payload = { settlementVersionId: versionId, batchId, storeId, period, workMonth, relationType, replacesId, totalQty: totalWire, lineCount: parsedLines.length }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'settlement_version',$3,$4,'SETTLEMENT_RECORDED',$5,$6,$7)`,
      [eventId, ctx.user.tenantId, versionId, versionNo, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(`INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'settlement.recorded',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({ eventId, storeId, storeName: store.name, period, relationType, totalQty: totalWire })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'SETTLEMENT_RECORD','settlement_version',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, versionId, hashObj(payload), reason || relationType])

    return {
      settlementVersionId: versionId,
      batchId,
      storeId,
      period,
      workMonth,
      versionNo,
      relationType,
      replacesId,
      totalQty: totalWire,
      lineCount: parsedLines.length
    }
  })
}

module.exports = { listSettlements, createSettlement }
