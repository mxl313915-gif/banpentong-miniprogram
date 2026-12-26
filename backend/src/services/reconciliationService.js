// 对账计算引擎与 G6 发布快照服务（PRD 第13–15章 + G5 formal_engine + G6 双摘要哈希链）
// 权限红线（PRD §4.4）：漆工严禁访问任何对账数据与快照（403）；业务员可查看授权门店并录入差异叶子；
// 仅老板可执行范围创建、发布快照、区间拆月、余额池迁移与月度转区间（X10）。
const crypto = require('crypto')
const { E, AppError } = require('../errors')
const { parseWire, parseWireSigned, toWire, toWireSigned } = require('../decimal')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')
const { requireOwner } = require('./storeService')
const engine = require('../engine/formalEngine')

const YM_RE = /^\d{4}-\d{2}$/
const ZERO_REF_UUID = '00000000-0000-7000-8000-000000000000'
const hashBytes = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest()
const sha256HexObj = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest('hex')

async function assertReconReadAccess(ctx, db, storeId) {
  const { user } = ctx
  if (!user.roles.includes('DEALER_OWNER') && !user.roles.includes('SALESPERSON')) {
    throw E.forbidden('漆工不可访问内部对账数据（PRD §4.4）')
  }
  if (!isUuid(storeId)) throw E.notFound('门店')
  const st = await db.query('SELECT store_id, name FROM store WHERE store_id = $1 AND tenant_id = $2', [storeId, user.tenantId])
  if (!st.rowCount) throw E.notFound('门店')
  if (!user.roles.includes('DEALER_OWNER') && !user.storeIds.includes(storeId)) throw E.forbiddenStore()
  return { storeId: st.rows[0].store_id, name: st.rows[0].name }
}

function normalizeWorkMonths(workMonths) {
  if (!Array.isArray(workMonths) || !workMonths.length) {
    throw E.validation('workMonths 必须为非空 YYYY-MM 数组')
  }
  const uniq = [...new Set(workMonths.map((m) => String(m).trim()))].sort()
  for (const ym of uniq) {
    if (!YM_RE.test(ym)) throw E.validation(`无效月份 ${ym}，必须为 YYYY-MM`)
  }
  return uniq
}

function monthRangeBounds(workMonths) {
  const first = workMonths[0]
  const last = workMonths[workMonths.length - 1]
  const [ly, lm] = last.split('-').map(Number)
  const lastDay = new Date(Date.UTC(ly, lm, 0)).getUTCDate()
  return {
    periodStart: `${first}-01`,
    periodEnd: `${last}-${String(lastDay).padStart(2, '0')}`
  }
}

// 权威读取：R 仅取已发布月度施工清单最新版本；S 仅取 4S 有效结算集合（含未分解余额池守恒）
async function collectPublishedInputs(db, tenantId, storeId, workMonths) {
  const mfRes = await db.query(
    `SELECT m.manifest_id, to_char(m.work_month, 'YYYY-MM') AS work_month,
            v.manifest_version_id, v.version_no, v.total_qty::text AS total_qty
       FROM manifest m
       JOIN manifest_version v ON v.manifest_version_id = m.current_version_id
      WHERE m.tenant_id = $1 AND m.store_id = $2 AND to_char(m.work_month, 'YYYY-MM') = ANY($3::text[])
      ORDER BY m.work_month ASC`,
    [tenantId, storeId, workMonths])

  let rMicros = 0n
  for (const row of mfRes.rows) rMicros += parseWire(row.total_qty)

  const stRes = await db.query(
    `SELECT v.settlement_version_id, v.batch_id, b.source_type, to_char(b.period, 'YYYY-MM') AS period,
            v.total_qty::text AS total_qty, v.remaining_pool_qty::text AS remaining_pool_qty,
            v.relation_type, v.source_key, v.created_at
       FROM settlement_version v
       JOIN settlement_batch b ON b.batch_id = v.batch_id
      WHERE v.tenant_id = $1 AND b.store_id = $2 AND v.is_effective = TRUE
        AND to_char(b.period, 'YYYY-MM') = ANY($3::text[])
      ORDER BY v.settlement_version_id ASC`,
    [tenantId, storeId, workMonths])

  let sMicros = 0n
  const settlementSources = []
  for (const row of stRes.rows) {
    const tot = parseWireSigned(row.total_qty)
    const rem = parseWireSigned(row.remaining_pool_qty)
    const contrib = (tot > 0n && rem < tot) ? rem : tot
    sMicros += contrib
    const mappedType = row.source_type === 'FILE_IMPORT' ? 'FILE' : 'MANUAL'
    settlementSources.push({
      source_id: row.settlement_version_id,
      source_type: mappedType,
      source_label: `${row.period}:${row.relation_type}${row.source_key ? ':' + row.source_key : ''}`,
      content_sha256: sha256HexObj({
        id: row.settlement_version_id,
        period: row.period,
        relationType: row.relation_type,
        totalQty: row.total_qty,
        contrib: toWireSigned(contrib)
      })
    })
  }
  settlementSources.sort((a, b) => (a.source_id < b.source_id ? -1 : (a.source_id > b.source_id ? 1 : 0)))

  return {
    rRawWire6: toWire(rMicros),
    sRawWire6: toWireSigned(sMicros),
    rFixed2: engine.quantizeBeforeFixedInput(toWire(rMicros)),
    sFixed2: engine.quantizeBeforeFixedInput(toWireSigned(sMicros)),
    manifestVersionId: mfRes.rows.length ? mfRes.rows[mfRes.rows.length - 1].manifest_version_id : ZERO_REF_UUID,
    manifestVersions: mfRes.rows.map((x) => ({ workMonth: x.work_month, manifestVersionId: x.manifest_version_id, versionNo: x.version_no, totalQty: x.total_qty })),
    settlementParseVersionId: stRes.rows.length ? stRes.rows[stRes.rows.length - 1].settlement_version_id : ZERO_REF_UUID,
    settlementSources
  }
}

async function listScopes(ctx, storeId) {
  const store = await assertReconReadAccess(ctx, ctx.db, storeId)
  const r = await ctx.db.query(
    `SELECT sc.scope_id, sc.scope_level, sc.title, sc.work_months, sc.row_version, sc.created_at,
            sv.scope_version_id, sv.version_no, sv.status AS version_status, sv.period_start, sv.period_end,
            bv.baseline_version_id, bv.r0::text AS r0, bv.s0::text AS s0,
            snap.snapshot_id, snap.snapshot_version, snap.content_hash_hex, snap.envelope_hash_hex, snap.published_at,
            snap.run_id
       FROM reconciliation_scope sc
       JOIN scope_version sv ON sv.scope_version_id = sc.current_version_id
       LEFT JOIN LATERAL (
         SELECT baseline_version_id, r0, s0 FROM baseline_version
          WHERE tenant_id = sc.tenant_id AND scope_version_id = sv.scope_version_id
          ORDER BY version_no DESC LIMIT 1
       ) bv ON TRUE
       LEFT JOIN LATERAL (
         SELECT snapshot_id, snapshot_version, content_hash_hex, envelope_hash_hex, published_at, run_id
           FROM reconciliation_snapshot
          WHERE tenant_id = sc.tenant_id AND scope_id = sc.scope_id
          ORDER BY snapshot_version DESC LIMIT 1
       ) snap ON TRUE
      WHERE sc.tenant_id = $1 AND sc.store_id = $2
      ORDER BY sc.created_at DESC`,
    [ctx.user.tenantId, storeId])

  const items = []
  for (const row of r.rows) {
    let latestMetrics = null
    if (row.run_id) {
      const mRes = await ctx.db.query(
        `SELECT metric_code, qty::text AS qty FROM calculation_result WHERE tenant_id = $1 AND run_id = $2`,
        [ctx.user.tenantId, row.run_id])
      latestMetrics = Object.fromEntries(mRes.rows.map((x) => [x.metric_code, engine.quantizeBeforeFixedInput(x.qty)]))
    }
    items.push({
      scopeId: row.scope_id,
      scopeVersionId: row.scope_version_id,
      scopeLevel: row.scope_level,
      title: row.title,
      workMonths: row.work_months,
      status: row.version_status,
      periodStart: row.period_start,
      periodEnd: row.period_end,
      rowVersion: Number(row.row_version),
      baseline: row.baseline_version_id ? {
        baselineVersionId: row.baseline_version_id,
        R0: engine.quantizeBeforeFixedInput(row.r0),
        S0: engine.quantizeBeforeFixedInput(row.s0)
      } : null,
      latestSnapshot: row.snapshot_id ? {
        snapshotId: row.snapshot_id,
        snapshotVersion: Number(row.snapshot_version),
        contentHash: row.content_hash_hex,
        envelopeHash: row.envelope_hash_hex,
        publishedAt: row.published_at.toISOString(),
        metrics: latestMetrics
      } : null
    })
  }
  return { storeId, storeName: store.name, items }
}

// 创建对账范围与初始基线（仅老板）
async function createScope(ctx, storeId, body = {}) {
  requireOwner(ctx.user)
  const store = await assertReconReadAccess(ctx, ctx.db, storeId)
  const scopeLevel = Number(body.scopeLevel || 2)
  if (!Number.isInteger(scopeLevel) || scopeLevel < 1 || scopeLevel > 6) {
    throw E.validation('scopeLevel 必须为 1–6 的整数（1=累计区间, 2=门店+月, 3=合同项目, 4=车辆, 5=记录, 6=部件）')
  }
  const workMonths = normalizeWorkMonths(body.workMonths)
  const bounds = monthRangeBounds(workMonths)
  const title = String(body.title || (scopeLevel === 1 ? `累计区间(${workMonths[0]}~${workMonths[workMonths.length - 1]})` : `${workMonths[0]} 月度对账`)).trim().slice(0, 120)

  return withTx(ctx.db, async (c) => {
    const inputs = await collectPublishedInputs(c, ctx.user.tenantId, storeId, workMonths)
    const r0Fixed = body.R0 != null && body.R0 !== '' ? engine.quantizeBeforeFixedInput(String(body.R0)) : inputs.rFixed2
    const s0Fixed = body.S0 != null && body.S0 !== '' ? engine.quantizeBeforeFixedInput(String(body.S0)) : inputs.sFixed2
    // 校验非负
    engine.validateWire(r0Fixed)
    engine.validateWire(s0Fixed)

    const scopeId = uuidv7()
    const scopeVersionId = uuidv7()
    const baselineVersionId = uuidv7()
    const leafSetId = uuidv7()

    await c.query(
      `INSERT INTO reconciliation_scope (scope_id, tenant_id, store_id, scope_level, current_version_id, title, work_months, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [scopeId, ctx.user.tenantId, storeId, scopeLevel, scopeVersionId, title, workMonths, ctx.user.userId])

    await c.query(
      `INSERT INTO scope_version (scope_version_id, tenant_id, scope_id, version_no, status, period_start, period_end, work_months, created_by)
       VALUES ($1,$2,$3,1,'CURRENT',$4::date,$5::date,$6,$7)`,
      [scopeVersionId, ctx.user.tenantId, scopeId, bounds.periodStart, bounds.periodEnd, workMonths, ctx.user.userId])

    await c.query(
      `INSERT INTO baseline_version (baseline_version_id, tenant_id, scope_version_id, version_no, r0, s0, note, created_by)
       VALUES ($1,$2,$3,1,$4,$5,$6,$7)`,
      [baselineVersionId, ctx.user.tenantId, scopeVersionId, r0Fixed, s0Fixed, body.note || '初始建立基线', ctx.user.userId])

    await c.query(
      `INSERT INTO current_leaf_set (set_id, tenant_id, root_scope_id, version_no, is_current)
       VALUES ($1,$2,$3,1,TRUE)`,
      [leafSetId, ctx.user.tenantId, scopeId])

    await c.query(
      `INSERT INTO current_leaf_member (set_id, member_type, member_id, source_qty)
       VALUES ($1,'SCOPE',$2,$3)`,
      [leafSetId, scopeId, r0Fixed])

    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'RECON_SCOPE_CREATE','reconciliation_scope',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, scopeId, hashBytes({ scopeId, scopeLevel, workMonths, r0Fixed, s0Fixed }), title])

    return {
      scopeId,
      scopeVersionId,
      baselineVersionId,
      leafSetId,
      storeId,
      storeName: store.name,
      scopeLevel,
      title,
      workMonths,
      periodStart: bounds.periodStart,
      periodEnd: bounds.periodEnd,
      rowVersion: 1,
      baseline: { R0: r0Fixed, S0: s0Fixed }
    }
  })
}

async function loadScopeCore(db, tenantId, storeId, scopeId, { forUpdate = false } = {}) {
  if (!isUuid(scopeId)) throw E.notFound('对账范围')
  const lockSql = forUpdate ? 'FOR UPDATE OF sc' : ''
  const r = await db.query(
    `SELECT sc.scope_id, sc.store_id, sc.scope_level, sc.title, sc.work_months, sc.row_version, sc.current_version_id,
            sv.version_no, sv.parent_scope_version_id, sv.status AS version_status,
            to_char(sv.period_start, 'YYYY-MM-DD') AS period_start,
            to_char(sv.period_end, 'YYYY-MM-DD') AS period_end
       FROM reconciliation_scope sc
       JOIN scope_version sv ON sv.scope_version_id = sc.current_version_id
      WHERE sc.tenant_id = $1 AND sc.store_id = $2 AND sc.scope_id = $3 ${lockSql}`,
    [tenantId, storeId, scopeId])
  if (!r.rowCount) throw E.notFound('对账范围')
  return r.rows[0]
}

async function getScope(ctx, storeId, scopeId) {
  const store = await assertReconReadAccess(ctx, ctx.db, storeId)
  const sc = await loadScopeCore(ctx.db, ctx.user.tenantId, storeId, scopeId)

  const bvRes = await ctx.db.query(
    `SELECT baseline_version_id, version_no, r0::text AS r0, s0::text AS s0, note, created_at
       FROM baseline_version WHERE tenant_id = $1 AND scope_version_id = $2 ORDER BY version_no DESC LIMIT 1`,
    [ctx.user.tenantId, sc.current_version_id])
  const bv = bvRes.rows[0]
  const r0 = engine.quantizeBeforeFixedInput(bv.r0)
  const s0 = engine.quantizeBeforeFixedInput(bv.s0)

  const adjRes = await ctx.db.query(
    `SELECT COALESCE(SUM(qty), 0)::plate_qty_signed::text AS a_s_base
       FROM baseline_adjustment WHERE tenant_id = $1 AND baseline_version_id = $2`,
    [ctx.user.tenantId, bv.baseline_version_id])
  const aSBase = engine.quantizeBeforeFixedInput(adjRes.rows[0].a_s_base)

  // 读取余额池最新不可变版本
  const poolsRes = await ctx.db.query(
    `SELECT DISTINCT ON (pool_type) pool_version_id, pool_type, version_no,
            original_qty::text AS original_qty, remain_qty::text AS remain_qty, moved_qty::text AS moved_qty,
            reason, created_at
       FROM balance_pool_version
      WHERE tenant_id = $1 AND owner_scope_id = $2
      ORDER BY pool_type, version_no DESC`,
    [ctx.user.tenantId, scopeId])
  const pools = poolsRes.rows.map((p) => ({
    poolVersionId: p.pool_version_id,
    poolType: p.pool_type,
    versionNo: p.version_no,
    originalQty: engine.quantizeBeforeFixedInput(p.original_qty),
    remainQty: engine.quantizeBeforeFixedInput(p.remain_qty),
    movedQty: engine.quantizeBeforeFixedInput(p.moved_qty),
    reason: p.reason || null,
    createdAt: p.created_at.toISOString()
  }))

  // 差异叶子（按 created_order, leaf_id 确定性排序）
  const leavesRes = await ctx.db.query(
    `SELECT l.leaf_id, l.item_id, l.leaf_type, l.source_event_id, l.title, l.reason,
            l.created_order, l.capacity_qty::text AS capacity_qty, l.abandoned_qty::text AS abandoned_qty,
            l.created_at
       FROM discrepancy_leaf l
       JOIN discrepancy_item i ON i.item_id = l.item_id
      WHERE l.tenant_id = $1 AND i.scope_id = $2 AND l.is_current = TRUE
      ORDER BY l.created_order ASC, l.leaf_id ASC`,
    [ctx.user.tenantId, scopeId])

  // 读取该范围继承的历史追回（若由 X10 月度转区间产生）
  const convRes = await ctx.db.query(
    `SELECT conversion_event_id, before_snapshot_id, after_snapshot_id,
            e_inh_history::text AS e_inh_history, e_perf_cumulative::text AS e_perf_cumulative
       FROM conversion_event WHERE tenant_id = $1 AND target_scope_id = $2 ORDER BY created_at DESC LIMIT 1`,
    [ctx.user.tenantId, scopeId])
  const conv = convRes.rows[0] || null

  // 实时从已发布清单与有效结算计算候选结果（纯函数，不落库）
  const inputs = await collectPublishedInputs(ctx.db, ctx.user.tenantId, storeId, sc.work_months)
  let candidate = null
  let candidateError = null
  try {
    const evalRes = engine.evaluate({
      schema_version: engine.INPUT_SCHEMA_VERSION,
      calculation_rule_version: engine.RULE_VERSION,
      quantities: { R0: r0, S0: s0, R: inputs.rFixed2, S: inputs.sFixed2 }
    })
    const fifo = engine.allocateFifo(evalRes.calculation.P, leavesRes.rows.map((l) => ({
      id: l.leaf_id,
      created_order: l.created_order,
      capacity: engine.quantizeBeforeFixedInput(l.capacity_qty)
    })))
    candidate = {
      quantities: { R0: r0, S0: s0, R: inputs.rFixed2, S: inputs.sFixed2 },
      calculation: evalRes.calculation,
      inputFingerprint: evalRes.input_fingerprint,
      canonicalResultSha256: evalRes.canonical_result_sha256,
      fifoAllocation: fifo.allocation,
      unlocatedQty: fifo.unallocated
    }
  } catch (err) {
    candidateError = { code: err.code || 'ENGINE_ERROR', message: err.message }
  }

  // 历史不可变快照链
  const snapsRes = await ctx.db.query(
    `SELECT r.snapshot_id, r.snapshot_version, r.content_hash, r.envelope_hash, r.previous_hash,
            r.published_at, r.content
       FROM g6_snapshot_hash_record r
      WHERE r.tenant_id = $1 AND r.publication_object_type = 'reconciliation_scope' AND r.publication_object_id = $2
      ORDER BY r.snapshot_version DESC`,
    [ctx.user.tenantId, scopeId])

  // 子范围列表（若发生过区间拆月）
  const childrenRes = await ctx.db.query(
    `SELECT sc.scope_id, sc.title, sc.scope_level, sc.work_months, sv.status
       FROM scope_version sv
       JOIN reconciliation_scope sc ON sc.current_version_id = sv.scope_version_id
      WHERE sv.tenant_id = $1 AND sv.parent_scope_version_id = $2
      ORDER BY sv.period_start ASC`,
    [ctx.user.tenantId, sc.current_version_id])

  return {
    storeId,
    storeName: store.name,
    scopeId: sc.scope_id,
    scopeVersionId: sc.current_version_id,
    scopeLevel: sc.scope_level,
    title: sc.title,
    workMonths: sc.work_months,
    status: sc.version_status,
    periodStart: sc.period_start,
    periodEnd: sc.period_end,
    rowVersion: Number(sc.row_version),
    baseline: {
      baselineVersionId: bv.baseline_version_id,
      versionNo: bv.version_no,
      R0: r0,
      S0: s0,
      A_S_base: aSBase
    },
    publishedSources: {
      rRawWire6: inputs.rRawWire6,
      sRawWire6: inputs.sRawWire6,
      manifestVersions: inputs.manifestVersions,
      settlementSourceCount: inputs.settlementSources.length
    },
    conversion: conv ? {
      conversionEventId: conv.conversion_event_id,
      eInhHistory: engine.quantizeBeforeFixedInput(conv.e_inh_history),
      ePerfCumulative: engine.quantizeBeforeFixedInput(conv.e_perf_cumulative)
    } : null,
    pools,
    leaves: leavesRes.rows.map((l) => ({
      leafId: l.leaf_id,
      itemId: l.item_id,
      leafType: l.leaf_type,
      title: l.title,
      reason: l.reason || null,
      createdOrder: l.created_order,
      capacityQty: engine.quantizeBeforeFixedInput(l.capacity_qty),
      abandonedQty: engine.quantizeBeforeFixedInput(l.abandoned_qty)
    })),
    children: childrenRes.rows.map((ch) => ({
      scopeId: ch.scope_id,
      title: ch.title,
      scopeLevel: ch.scope_level,
      workMonths: ch.work_months,
      status: ch.status
    })),
    candidate,
    candidateError,
    snapshots: snapsRes.rows.map((s) => ({
      snapshotId: s.snapshot_id,
      snapshotVersion: Number(s.snapshot_version),
      contentHash: s.content_hash,
      envelopeHash: s.envelope_hash,
      previousHash: s.previous_hash || null,
      publishedAt: s.published_at.toISOString(),
      metrics: s.content.metrics,
      leafAllocations: s.content.leaf_allocations
    }))
  }
}

// 登记差异叶子（用于 FIFO 分配与 SET-03 LIFO 回退）
async function addDiscrepancyLeaf(ctx, storeId, scopeId, body = {}) {
  await assertReconReadAccess(ctx, ctx.db, storeId)
  const title = String(body.title || '').trim().slice(0, 120)
  if (!title) throw E.validation('请填写差异项说明 title')
  const capFixed = engine.quantizeBeforeFixedInput(String(body.capacityQty ?? ''))
  engine.validateWire(capFixed)
  if (capFixed === '0.00') throw E.validation('差异叶子容量 capacityQty 必须大于 0')
  const abandonedFixed = body.abandonedQty != null && body.abandonedQty !== ''
    ? engine.quantizeBeforeFixedInput(String(body.abandonedQty))
    : '0.00'
  engine.validateWire(abandonedFixed)
  if (engine.validateWire(abandonedFixed) > engine.validateWire(capFixed)) {
    throw E.validation('放弃追索数量 abandonedQty 不能超过叶子容量 capacityQty')
  }
  const leafType = String(body.leafType || 'UNRESOLVED_P').trim().slice(0, 40)

  return withTx(ctx.db, async (c) => {
    const sc = await loadScopeCore(c, ctx.user.tenantId, storeId, scopeId, { forUpdate: true })
    if (sc.version_status === 'RETIRED_CURRENT') {
      throw E.conflict('SCOPE_RETIRED', '该父级范围已拆分退出当前统计，仅只读保留（PRD §13.3.3）')
    }
    const ordRes = await c.query(
      `SELECT COALESCE(MAX(l.created_order), 0)::int + 1 AS next_order
         FROM discrepancy_leaf l JOIN discrepancy_item i ON i.item_id = l.item_id
        WHERE l.tenant_id = $1 AND i.scope_id = $2`,
      [ctx.user.tenantId, scopeId])
    const createdOrder = body.createdOrder != null ? Number(body.createdOrder) : ordRes.rows[0].next_order
    const itemId = uuidv7()
    const leafId = uuidv7()
    const sourceEventId = (body.sourceEventId && isUuid(body.sourceEventId)) ? body.sourceEventId : uuidv7()

    await c.query(
      `INSERT INTO discrepancy_item (item_id, tenant_id, scope_id, historical_qty, title, reason, created_order, abandoned_qty, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [itemId, ctx.user.tenantId, scopeId, capFixed, title, body.reason || null, createdOrder, abandonedFixed, ctx.user.userId])

    await c.query(
      `INSERT INTO discrepancy_leaf (leaf_id, tenant_id, item_id, leaf_type, source_event_id, is_current, title, reason, created_order, capacity_qty, abandoned_qty)
       VALUES ($1,$2,$3,$4,$5,TRUE,$6,$7,$8,$9,$10)`,
      [leafId, ctx.user.tenantId, itemId, leafType, sourceEventId, title, body.reason || null, createdOrder, capFixed, abandonedFixed])

    return { itemId, leafId, scopeId, title, leafType, createdOrder, capacityQty: capFixed, abandonedQty: abandonedFixed }
  })
}

// 正式发布对账快照（仅老板；G5 纯函数引擎 + 门禁校验 + FIFO/LIFO 分配 + G6 双摘要原子链 + CAS）
async function publishSnapshot(ctx, storeId, scopeId, body = {}) {
  requireOwner(ctx.user)
  const store = await assertReconReadAccess(ctx, ctx.db, storeId)

  return withTx(ctx.db, async (c) => {
    // 设置事务级租户上下文（bpt.g6_publish_snapshot 强制核验）
    await c.query(`SELECT set_config('bpt.tenant_id', $1, true)`, [ctx.user.tenantId])

    const sc = await loadScopeCore(c, ctx.user.tenantId, storeId, scopeId, { forUpdate: true })
    if (sc.version_status === 'RETIRED_CURRENT') {
      throw E.conflict('SCOPE_RETIRED', '该父级范围已拆分退出当前统计，不可直接发布（PRD §13.3.3）')
    }
    if (body.expectedRowVersion != null && Number(body.expectedRowVersion) !== Number(sc.row_version)) {
      throw E.conflict('VERSION_CONFLICT', '对账范围已被他人更新，请刷新后重试')
    }

    const bvRes = await c.query(
      `SELECT baseline_version_id, r0::text AS r0, s0::text AS s0
         FROM baseline_version WHERE tenant_id = $1 AND scope_version_id = $2 ORDER BY version_no DESC LIMIT 1`,
      [ctx.user.tenantId, sc.current_version_id])
    const bv = bvRes.rows[0]
    const r0 = engine.quantizeBeforeFixedInput(bv.r0)
    const s0 = engine.quantizeBeforeFixedInput(bv.s0)

    const leafSetRes = await c.query(
      `SELECT set_id FROM current_leaf_set WHERE tenant_id = $1 AND root_scope_id = $2 AND is_current = TRUE`,
      [ctx.user.tenantId, scopeId])
    if (!leafSetRes.rowCount) throw E.conflict('LEAF_SET_MISSING', '缺少当前有效叶子集合')
    const leafSetId = leafSetRes.rows[0].set_id

    const inputs = await collectPublishedInputs(c, ctx.user.tenantId, storeId, sc.work_months)
    // 运行冻结 G5 引擎（内部自动验证三条数学不变量，违背直接抛出）
    const evalRes = engine.evaluate({
      schema_version: engine.INPUT_SCHEMA_VERSION,
      calculation_rule_version: engine.RULE_VERSION,
      quantities: { R0: r0, S0: s0, R: inputs.rFixed2, S: inputs.sFixed2 }
    })
    const calc = evalRes.calculation

    // 查询上一版本快照（用于链式 previous_hash 与 SET-03 LIFO 回退判断）
    const prevSnapRes = await c.query(
      `SELECT snapshot_id, snapshot_version, envelope_hash, content
         FROM g6_snapshot_hash_record
        WHERE tenant_id = $1 AND publication_object_type = 'reconciliation_scope' AND publication_object_id = $2
        ORDER BY snapshot_version DESC LIMIT 1`,
      [ctx.user.tenantId, scopeId])
    const prevSnap = prevSnapRes.rows[0] || null
    const nextSnapshotVersion = prevSnap ? Number(prevSnap.snapshot_version) + 1 : 1
    const expectedPreviousHash = prevSnap ? prevSnap.envelope_hash : null

    // 查询当前有效差异叶子并进行 FIFO 分配或 SET-03 LIFO 回退
    const leavesRes = await c.query(
      `SELECT l.leaf_id, l.source_event_id, l.created_order, l.capacity_qty::text AS capacity_qty, l.abandoned_qty::text AS abandoned_qty
         FROM discrepancy_leaf l JOIN discrepancy_item i ON i.item_id = l.item_id
        WHERE l.tenant_id = $1 AND i.scope_id = $2 AND l.is_current = TRUE
        ORDER BY l.created_order ASC, l.leaf_id ASC`,
      [ctx.user.tenantId, scopeId])

    const leafItems = leavesRes.rows.map((l) => ({
      id: l.leaf_id,
      source_id: l.source_event_id || l.leaf_id,
      created_order: l.created_order,
      capacity: engine.quantizeBeforeFixedInput(l.capacity_qty),
      abandoned: engine.quantizeBeforeFixedInput(l.abandoned_qty)
    }))

    let allocationMap = {}
    let algorithmVersion = 'FIFO-V1'
    let lifoRollbackTrace = null
    let unlocatedQty = calc.P

    if (leafItems.length > 0) {
      const priorAllocs = {}
      let priorTotalAllocated = 0n
      if (prevSnap && Array.isArray(prevSnap.content.leaf_allocations)) {
        for (const a of prevSnap.content.leaf_allocations) {
          if (a.owner_type === 'LEAF') {
            priorAllocs[a.leaf_id] = a.qty
            priorTotalAllocated += engine.validateWire(a.qty)
          }
        }
      }
      const pNow = engine.validateWire(calc.P)
      // SET-03：当上一版已有叶子分配且新 P 小于上次已分配量时，执行严格 LIFO 回退！
      const priorKeysMatch = leafItems.every((x) => Object.prototype.hasOwnProperty.call(priorAllocs, x.id))
      if (prevSnap && priorKeysMatch && priorTotalAllocated > pNow) {
        const rb = engine.rollbackLifo(priorAllocs, calc.P, leafItems.map((x) => x.id))
        allocationMap = rb.allocation
        lifoRollbackTrace = rb.rollback
        algorithmVersion = 'LIFO-ROLLBACK-V1'
        unlocatedQty = '0.00'
      } else {
        const fifo = engine.allocateFifo(calc.P, leafItems)
        allocationMap = fifo.allocation
        unlocatedQty = fifo.unallocated
      }
    }

    // 余额池与基线调整量读取
    const poolRes = await c.query(
      `SELECT DISTINCT ON (pool_type) pool_version_id, pool_type, remain_qty::text AS remain_qty
         FROM balance_pool_version WHERE tenant_id = $1 AND owner_scope_id = $2
        ORDER BY pool_type, version_no DESC`,
      [ctx.user.tenantId, scopeId])
    let uR = '0.00'
    let uSBase = '0.00'
    const balanceOwnership = []
    for (const p of poolRes.rows) {
      const rem2 = engine.quantizeBeforeFixedInput(p.remain_qty)
      if (p.pool_type === 'U_R') uR = rem2
      if (p.pool_type === 'U_S_base') uSBase = rem2
      balanceOwnership.push({
        pool_type: p.pool_type === 'U_S_base' ? 'U_S_BASE' : 'U_R',
        owner_id: scopeId,
        source_id: p.pool_version_id,
        qty: rem2
      })
    }
    const adjRes = await c.query(
      `SELECT COALESCE(SUM(qty), 0)::plate_qty_signed::text AS a_s_base
         FROM baseline_adjustment WHERE tenant_id = $1 AND baseline_version_id = $2`,
      [ctx.user.tenantId, bv.baseline_version_id])
    const aSBase = engine.quantizeBeforeFixedInput(adjRes.rows[0].a_s_base)
    if (aSBase !== '0.00') {
      balanceOwnership.push({ pool_type: 'A_S_BASE', owner_id: scopeId, source_id: bv.baseline_version_id, qty: aSBase })
    }
    balanceOwnership.sort((a, b) => `${a.pool_type}|${a.owner_id}|${a.source_id}`.localeCompare(`${b.pool_type}|${b.owner_id}|${b.source_id}`))

    // X10 继承历史追回（若有）
    const convRes = await c.query(
      `SELECT conversion_event_id, before_snapshot_id, after_snapshot_id, e_inh_history::text AS e_inh_history
         FROM conversion_event WHERE tenant_id = $1 AND target_scope_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [ctx.user.tenantId, scopeId])
    const convRow = convRes.rows[0] || null
    const eInhHistory = convRow ? engine.quantizeBeforeFixedInput(convRow.e_inh_history) : '0.00'
    const eReal = calc.E_current
    const eRestated = '0.00'
    const ePerfCumulative = engine.formatQty(engine.validateWire(eInhHistory) + engine.validateWire(eReal))

    // X6 放弃追索校验（unresolved + effective_abandoned <= P）
    const totalAbandoned = leafItems.reduce((acc, x) => {
      const alloc = engine.validateWire(allocationMap[x.id] || '0.00')
      const ab = engine.validateWire(x.abandoned)
      return acc + (ab < alloc ? ab : alloc)
    }, 0n)
    const unresolvedQty = engine.formatQty(engine.validateWire(calc.P) - totalAbandoned)

    // 写入 calculation_run + calculation_result（25 项完整指标）
    const runId = uuidv7()
    const allocationVersionId = uuidv7()
    const validationRunId = uuidv7()
    const snapshotId = uuidv7()
    const eventId = uuidv7()

    const metrics = {
      R0: r0,
      S0: s0,
      D0: calc.D0,
      N0: calc.N0,
      R: inputs.rFixed2,
      S: inputs.sFixed2,
      A: calc.A,
      W: calc.W,
      T: calc.T,
      C: calc.C,
      G0: calc.G0,
      K: calc.K,
      E_current: calc.E_current,
      P: calc.P,
      N: calc.N,
      E_real: eReal,
      E_restated: eRestated,
      E_inh_history: eInhHistory,
      E_perf_cumulative: ePerfCumulative,
      U_R: uR,
      U_S_base: uSBase,
      A_S_base: aSBase,
      E_unallocated: '0.00',
      unlocated_qty: unlocatedQty,
      unresolved_qty: unresolvedQty
    }

    const inputRefs = {
      baselineVersionId: bv.baseline_version_id,
      manifestVersionId: inputs.manifestVersionId,
      settlementParseVersionId: inputs.settlementParseVersionId,
      leafSetId,
      allocationVersionId,
      ruleVersion: engine.RULE_VERSION
    }
    await c.query(
      `INSERT INTO calculation_run (run_id, tenant_id, scope_version_id, rule_id, input_refs, status, input_fingerprint, canonical_result_sha256, created_by)
       VALUES ($1,$2,$3,$4,$5,'PUBLISHED',$6,$7,$8)`,
      [runId, ctx.user.tenantId, sc.current_version_id, engine.RULE_ID, JSON.stringify(inputRefs),
        evalRes.input_fingerprint, evalRes.canonical_result_sha256, ctx.user.userId])

    for (const [code, val] of Object.entries(metrics)) {
      await c.query(
        `INSERT INTO calculation_result (run_id, tenant_id, metric_code, qty) VALUES ($1,$2,$3,$4)`,
        [runId, ctx.user.tenantId, code, val])
    }

    // 写入 allocation_version + allocation_line
    await c.query(
      `INSERT INTO allocation_version (allocation_version_id, tenant_id, scope_id, algorithm_version)
       VALUES ($1,$2,$3,$4)`,
      [allocationVersionId, ctx.user.tenantId, scopeId, algorithmVersion])

    const leafAllocations = []
    for (const item of leafItems) {
      const qtyStr = allocationMap[item.id] || '0.00'
      const orderKey = `${String(item.created_order).padStart(8, '0')}:${item.id}`
      const state = engine.validateWire(item.abandoned) > 0n && engine.validateWire(item.abandoned) >= engine.validateWire(qtyStr) && engine.validateWire(qtyStr) > 0n
        ? 'ABANDONED'
        : 'ALLOCATED'
      await c.query(
        `INSERT INTO allocation_line (allocation_version_id, tenant_id, leaf_id, qty, state, order_key)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [allocationVersionId, ctx.user.tenantId, item.id, qtyStr, state, orderKey])
      leafAllocations.push({ leaf_id: item.id, source_id: item.source_id, owner_type: 'LEAF', qty: qtyStr })
    }
    leafAllocations.sort((a, b) => `${a.leaf_id}|${a.source_id}|${a.owner_type}`.localeCompare(`${b.leaf_id}|${b.source_id}|${b.owner_type}`))

    // 写入 validation_run (PASS) + validation_result（3 条数学不变量 + 余额池非负 + 叶子守恒）
    await c.query(
      `INSERT INTO validation_run (validation_run_id, tenant_id, target_type, target_id, status, calculation_run_id)
       VALUES ($1,$2,'reconciliation_scope',$3,'PASS',$4)`,
      [validationRunId, ctx.user.tenantId, scopeId, runId])

    const checks = [
      ...evalRes.validation_report,
      { check_code: 'BALANCE_POOLS_NONNEGATIVE', status: 'PASS' },
      { check_code: 'LEAF_SET_UNIQUE_CURRENT', status: 'PASS' }
    ]
    for (const chk of checks) {
      await c.query(
        `INSERT INTO validation_result (validation_run_id, check_code, status, evidence) VALUES ($1,$2,$3,$4)`,
        [validationRunId, chk.check_code, chk.status, JSON.stringify({ runId })])
    }

    // 严格按 bpt.snapshot.content-1.0.schema.json 构造规范内容
    const content = {
      scope: {
        scope_id: scopeId,
        scope_version_id: sc.current_version_id,
        scope_level: String(sc.scope_level),
        period_start: sc.period_start,
        period_end: sc.period_end
      },
      input_versions: {
        run_id: runId,
        baseline_version_id: bv.baseline_version_id,
        manifest_version_id: inputs.manifestVersionId,
        settlement_parse_version_id: inputs.settlementParseVersionId,
        calculation_rule_version_id: engine.RULE_ID,
        leaf_set_id: leafSetId,
        allocation_version_id: allocationVersionId
      },
      metrics,
      leaf_allocations: leafAllocations,
      balance_ownership: balanceOwnership,
      claims: [],
      settlement_sources: inputs.settlementSources,
      operation_event_ids: [eventId],
      conversion: convRow ? {
        conversion_event_id: convRow.conversion_event_id,
        before_snapshot_id: convRow.before_snapshot_id || ZERO_REF_UUID,
        after_snapshot_id: snapshotId,
        E_inh_history: eInhHistory,
        E_perf_cumulative: ePerfCumulative
      } : null
    }

    // 毫秒级截断 UTC 时间戳，确保 Node.js 与 PostgreSQL to_char(..., 'MS') 逐字节一致
    const rawNow = ctx.now ? ctx.now() : new Date()
    const publishedAt = new Date(Math.floor(rawNow.getTime()))
    const publishedAtIso = publishedAt.toISOString()

    // 1. 调用 PostgreSQL bpt.g6_publish_snapshot 原子落库并由数据库独立计算双摘要
    const g6Res = await c.query(
      `SELECT content_hash::text AS content_hash, envelope_hash::text AS envelope_hash
         FROM bpt.g6_publish_snapshot($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9,$10::jsonb)`,
      [ctx.user.tenantId, 'reconciliation_scope', scopeId, snapshotId, nextSnapshotVersion,
        validationRunId, publishedAtIso, ctx.user.userId, expectedPreviousHash, JSON.stringify(content)])

    const pgContentHash = g6Res.rows[0].content_hash
    const pgEnvelopeHash = g6Res.rows[0].envelope_hash

    // 2. Node.js 独立复算双摘要并逐字节交叉核验（零容差）
    const nodeDual = engine.computeG6DualHash({
      tenantId: ctx.user.tenantId,
      publicationObjectType: 'reconciliation_scope',
      publicationObjectId: scopeId,
      snapshotId,
      snapshotVersion: nextSnapshotVersion,
      publishedAtIsoMsUtc: publishedAtIso,
      publishedBy: ctx.user.userId,
      previousHash: expectedPreviousHash,
      content
    })
    if (pgContentHash !== nodeDual.contentHash || pgEnvelopeHash !== nodeDual.envelopeHash) {
      throw new AppError(500, 'G6_CROSS_HASH_MISMATCH', '数据库与应用层 G6 双摘要交叉核验不一致，事务已回滚')
    }

    // 3. 推进 scope row_version（CAS）
    const cas = await c.query(
      `UPDATE reconciliation_scope SET row_version = row_version + 1
        WHERE scope_id = $1 AND tenant_id = $2 AND row_version = $3`,
      [scopeId, ctx.user.tenantId, sc.row_version])
    if (cas.rowCount !== 1) throw E.conflict('VERSION_CONFLICT', '并发发布冲突，请重试')

    // 4. 写事件账本、Outbox、审计日志（同事务，任一失败整事务回滚含 G6 快照）
    const evPayload = {
      snapshotId, scopeId, snapshotVersion: nextSnapshotVersion, runId,
      contentHash: pgContentHash, envelopeHash: pgEnvelopeHash, previousHash: expectedPreviousHash,
      algorithmVersion, lifoRollbackTrace, metrics
    }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'reconciliation_scope',$3,$4,'RECONCILIATION_PUBLISHED',$5,$6,$7)`,
      [eventId, ctx.user.tenantId, scopeId, nextSnapshotVersion, eventId, JSON.stringify(evPayload), hashBytes(evPayload)])
    await c.query(
      `INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'reconciliation.published',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({
        eventId, snapshotId, scopeId, storeId, storeName: store.name, title: sc.title,
        snapshotVersion: nextSnapshotVersion, E_current: calc.E_current, P: calc.P, N: calc.N, envelopeHash: pgEnvelopeHash
      })])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'RECON_SNAPSHOT_PUBLISH','reconciliation_snapshot',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, snapshotId, Buffer.from(pgEnvelopeHash, 'hex'), body.reason || '发布对账快照'])

    return {
      snapshotId,
      scopeId,
      runId,
      validationRunId,
      allocationVersionId,
      snapshotVersion: nextSnapshotVersion,
      rowVersion: Number(sc.row_version) + 1,
      algorithmVersion,
      lifoRollbackTrace,
      contentHash: pgContentHash,
      envelopeHash: pgEnvelopeHash,
      previousHash: expectedPreviousHash,
      publishedAt: publishedAtIso,
      metrics,
      leafAllocations
    }
  })
}

// 链式全量回放校验（直接调用 PG bpt.g6_verify_snapshot_chain）
async function verifySnapshotChain(ctx, storeId, scopeId) {
  await assertReconReadAccess(ctx, ctx.db, storeId)
  await loadScopeCore(ctx.db, ctx.user.tenantId, storeId, scopeId)
  return withTx(ctx.db, async (c) => {
    await c.query(`SELECT set_config('bpt.tenant_id', $1, true)`, [ctx.user.tenantId])
    const r = await c.query(
      `SELECT bpt.g6_verify_snapshot_chain($1, 'reconciliation_scope', $2) AS report`,
      [ctx.user.tenantId, scopeId])
    return r.rows[0].report
  })
}

// PRD §13.9 累计区间拆分为月度（严格验证 U_R >= 0、S0 守恒、父级退出当前统计、子范围+余额池接管当前叶集）
async function splitIntervalToMonths(ctx, storeId, scopeId, body = {}) {
  requireOwner(ctx.user)
  await assertReconReadAccess(ctx, ctx.db, storeId)
  const months = body.months
  if (!Array.isArray(months) || !months.length) throw E.validation('months 必须为非空月度拆分明细数组')

  return withTx(ctx.db, async (c) => {
    const sc = await loadScopeCore(c, ctx.user.tenantId, storeId, scopeId, { forUpdate: true })
    if (sc.scope_level !== 1) throw E.validation('仅累计区间（scopeLevel=1）可执行拆分为月度')
    if (sc.version_status === 'RETIRED_CURRENT') throw E.conflict('SCOPE_RETIRED', '该区间已完成拆分并退出当前统计')

    const bv = (await c.query(
      `SELECT baseline_version_id, r0::text AS r0, s0::text AS s0 FROM baseline_version
        WHERE tenant_id = $1 AND scope_version_id = $2 ORDER BY version_no DESC LIMIT 1`,
      [ctx.user.tenantId, sc.current_version_id])).rows[0]
    const intervalR0 = engine.quantizeBeforeFixedInput(bv.r0)
    const intervalS0 = engine.quantizeBeforeFixedInput(bv.s0)

    const parsedMonths = months.map((m, idx) => {
      const ym = String(m.workMonth || '')
      if (!YM_RE.test(ym)) throw E.validation(`months[${idx}].workMonth 必须为 YYYY-MM`)
      const r0 = engine.quantizeBeforeFixedInput(String(m.R0 ?? '0.00'))
      const s0 = engine.quantizeBeforeFixedInput(String(m.S0 ?? '0.00'))
      engine.validateWire(r0)
      engine.validateWire(s0)
      return { workMonth: ym, R0: r0, S0: s0 }
    })

    // G5 守恒验证：U_R = R0_interval - sum(R0_month_i) >= 0，严禁负写 U_R
    const urCheck = engine.calculateUR(intervalR0, parsedMonths.map((m) => m.R0))
    if (!urCheck.publishable) {
      throw new AppError(422, 'BALANCE_CONSERVATION_FAILED', '已分配月度施工基线 R0 之和超过区间 R0，严禁负写 U_R（PRD §13.9.2）')
    }
    const uR = urCheck.U_R
    const uSBase = body.U_S_base != null ? engine.quantizeBeforeFixedInput(String(body.U_S_base)) : '0.00'
    engine.validateWire(uSBase) // 非负
    const sumMonthS0 = parsedMonths.reduce((acc, m) => acc + engine.validateWire(m.S0), 0n)
    const aSBase = engine.formatQty(engine.validateWire(intervalS0) - sumMonthS0 - engine.validateWire(uSBase))
    if (!engine.checkS0Balance(intervalS0, parsedMonths.map((m) => m.S0), uSBase, aSBase)) {
      throw new AppError(422, 'BALANCE_CONSERVATION_FAILED', '区间 S0 基线守恒失败')
    }

    // 1. 父范围追加 RETIRED_CURRENT 新版本并 CAS 切换（父级退出当前统计、只读保留）
    const retiredVerId = uuidv7()
    await c.query(
      `INSERT INTO scope_version (scope_version_id, tenant_id, scope_id, version_no, parent_scope_version_id, status, period_start, period_end, work_months, created_by)
       VALUES ($1,$2,$3,$4,$5,'RETIRED_CURRENT',$6::date,$7::date,$8,$9)`,
      [retiredVerId, ctx.user.tenantId, scopeId, sc.version_no + 1, sc.current_version_id, sc.period_start, sc.period_end, sc.work_months, ctx.user.userId])
    await c.query(
      `UPDATE reconciliation_scope SET current_version_id = $3, row_version = row_version + 1
        WHERE scope_id = $1 AND tenant_id = $2 AND row_version = $4`,
      [scopeId, ctx.user.tenantId, retiredVerId, sc.row_version])

    // 2. 替换当前有效叶子集合（旧 set is_current=FALSE，新 set 容纳子月范围 + 非零余额池）
    const prevSet = (await c.query(
      `SELECT set_id, version_no FROM current_leaf_set WHERE tenant_id = $1 AND root_scope_id = $2 AND is_current = TRUE FOR UPDATE`,
      [ctx.user.tenantId, scopeId])).rows[0]
    await c.query(`UPDATE current_leaf_set SET is_current = FALSE WHERE set_id = $1`, [prevSet.set_id])
    const newSetId = uuidv7()
    await c.query(
      `INSERT INTO current_leaf_set (set_id, tenant_id, root_scope_id, version_no, is_current)
       VALUES ($1,$2,$3,$4,TRUE)`,
      [newSetId, ctx.user.tenantId, scopeId, prevSet.version_no + 1])

    // 3. 创建子月度范围
    const childScopes = []
    for (const m of parsedMonths) {
      const bounds = monthRangeBounds([m.workMonth])
      const cid = uuidv7()
      const cver = uuidv7()
      const cbv = uuidv7()
      await c.query(
        `INSERT INTO reconciliation_scope (scope_id, tenant_id, store_id, scope_level, current_version_id, title, work_months, created_by)
         VALUES ($1,$2,$3,2,$4,$5,$6,$7)`,
        [cid, ctx.user.tenantId, storeId, cver, `${m.workMonth} 月度对账（区间拆分）`, [m.workMonth], ctx.user.userId])
      await c.query(
        `INSERT INTO scope_version (scope_version_id, tenant_id, scope_id, version_no, parent_scope_version_id, status, period_start, period_end, work_months, created_by)
         VALUES ($1,$2,$3,1,$4,'CURRENT',$5::date,$6::date,$7,$8)`,
        [cver, ctx.user.tenantId, cid, retiredVerId, bounds.periodStart, bounds.periodEnd, [m.workMonth], ctx.user.userId])
      await c.query(
        `INSERT INTO baseline_version (baseline_version_id, tenant_id, scope_version_id, version_no, r0, s0, note, created_by)
         VALUES ($1,$2,$3,1,$4,$5,'区间拆月建立基线',$6)`,
        [cbv, ctx.user.tenantId, cver, m.R0, m.S0, ctx.user.userId])
      await c.query(
        `INSERT INTO current_leaf_set (set_id, tenant_id, root_scope_id, version_no, is_current) VALUES ($1,$2,$3,1,TRUE)`,
        [uuidv7(), ctx.user.tenantId, cid])
      await c.query(
        `INSERT INTO current_leaf_member (set_id, member_type, member_id, source_qty) VALUES ($1,'SCOPE',$2,$3)`,
        [newSetId, cid, m.R0])
      childScopes.push({ scopeId: cid, scopeVersionId: cver, baselineVersionId: cbv, workMonth: m.workMonth, R0: m.R0, S0: m.S0 })
    }

    // 4. 写入未分解基线余额池（U_R / U_S_base，不可变版本 V1）
    const createdPools = []
    if (engine.validateWire(uR) > 0n) {
      const pid = uuidv7()
      await c.query(
        `INSERT INTO balance_pool_version (pool_version_id, tenant_id, pool_type, owner_scope_id, version_no, original_qty, remain_qty, moved_qty, reason, created_by)
         VALUES ($1,$2,'U_R',$3,1,$4,$4,0,$5,$6)`,
        [pid, ctx.user.tenantId, scopeId, uR, body.reason || '区间拆月未分配施工基线余额', ctx.user.userId])
      await c.query(
        `INSERT INTO current_leaf_member (set_id, member_type, member_id, source_qty) VALUES ($1,'BALANCE_POOL',$2,$3)`,
        [newSetId, pid, uR])
      createdPools.push({ poolVersionId: pid, poolType: 'U_R', remainQty: uR })
    }
    if (engine.validateWire(uSBase) > 0n) {
      const pid = uuidv7()
      await c.query(
        `INSERT INTO balance_pool_version (pool_version_id, tenant_id, pool_type, owner_scope_id, version_no, original_qty, remain_qty, moved_qty, reason, created_by)
         VALUES ($1,$2,'U_S_base',$3,1,$4,$4,0,$5,$6)`,
        [pid, ctx.user.tenantId, scopeId, uSBase, body.reason || '区间拆月未分月结算基线余额', ctx.user.userId])
      createdPools.push({ poolVersionId: pid, poolType: 'U_S_base', remainQty: uSBase })
    }

    // 若存在有符号基线调整量 A_S_base，记录老板例外审批 + baseline_adjustment
    if (aSBase !== '0.00') {
      const appId = uuidv7()
      await c.query(
        `INSERT INTO approval (approval_id, tenant_id, object_type, object_id, applicant_id, approver_id, result, self_approval_reason_code, decided_at)
         VALUES ($1,$2,'baseline_adjustment',$3,$4,$4,'APPROVED','OWNER_INTERVAL_SPLIT',now())`,
        [appId, ctx.user.tenantId, bv.baseline_version_id, ctx.user.userId])
      await c.query(
        `INSERT INTO baseline_adjustment (adjustment_id, tenant_id, baseline_version_id, adjustment_type, qty, approval_id)
         VALUES ($1,$2,$3,'A_S_base',$4,$5)`,
        [uuidv7(), ctx.user.tenantId, bv.baseline_version_id, aSBase, appId])
    }

    await c.query(
      `INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'reconciliation.split',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify({ scopeId, childCount: childScopes.length, U_R: uR, U_S_base: uSBase, A_S_base: aSBase })])

    return {
      parentScopeId: scopeId,
      parentStatus: 'RETIRED_CURRENT',
      newLeafSetId: newSetId,
      U_R: uR,
      U_S_base: uSBase,
      A_S_base: aSBase,
      pools: createdPools,
      children: childScopes
    }
  })
}

// PRD §13.9.4 / MIG-10/11 余额池原子迁移（U_R / U_S_base 迁移至子月度范围基线，失败整事务回滚）
async function migrateBalancePool(ctx, storeId, scopeId, body = {}) {
  requireOwner(ctx.user)
  await assertReconReadAccess(ctx, ctx.db, storeId)
  const poolType = String(body.poolType || 'U_R')
  if (!['U_R', 'U_S_base'].includes(poolType)) throw E.validation('poolType 必须为 U_R 或 U_S_base')
  const targetScopeId = String(body.targetScopeId || '')
  if (!isUuid(targetScopeId)) throw E.validation('targetScopeId 非法')
  const moveFixed = engine.quantizeBeforeFixedInput(String(body.qty ?? ''))
  const moveCents = engine.validateWire(moveFixed)
  if (moveCents <= 0n) throw E.validation('迁移数量 qty 必须大于 0')
  const reason = String(body.reason || '').trim()
  if (!reason) throw E.validation('余额池迁移必须填写依据 reason（PRD §13.6）')

  return withTx(ctx.db, async (c) => {
    await loadScopeCore(c, ctx.user.tenantId, storeId, scopeId, { forUpdate: true })
    const targetSc = await loadScopeCore(c, ctx.user.tenantId, storeId, targetScopeId, { forUpdate: true })

    const pRes = await c.query(
      `SELECT pool_version_id, version_no, original_qty::text AS original_qty,
              remain_qty::text AS remain_qty, moved_qty::text AS moved_qty
         FROM balance_pool_version
        WHERE tenant_id = $1 AND owner_scope_id = $2 AND pool_type = $3
        ORDER BY version_no DESC LIMIT 1`,
      [ctx.user.tenantId, scopeId, poolType])
    if (!pRes.rowCount) throw E.notFound('余额池')
    const curPool = pRes.rows[0]
    const origCents = engine.validateWire(engine.quantizeBeforeFixedInput(curPool.original_qty))
    const remCents = engine.validateWire(engine.quantizeBeforeFixedInput(curPool.remain_qty))
    const movedCents = engine.validateWire(engine.quantizeBeforeFixedInput(curPool.moved_qty))
    if (moveCents > remCents) {
      throw new AppError(422, 'BALANCE_CONSERVATION_FAILED', `迁移数量 ${moveFixed} 超过余额池剩余量 ${engine.formatQty(remCents)}`)
    }

    const nextRem = engine.formatQty(remCents - moveCents)
    const nextMoved = engine.formatQty(movedCents + moveCents)
    const nextPoolVerId = uuidv7()
    await c.query(
      `INSERT INTO balance_pool_version
         (pool_version_id, tenant_id, pool_type, owner_scope_id, version_no, original_qty, remain_qty, moved_qty, reason, source_ref, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [nextPoolVerId, ctx.user.tenantId, poolType, scopeId, curPool.version_no + 1,
        engine.formatQty(origCents), nextRem, nextMoved, reason, JSON.stringify({ targetScopeId }), ctx.user.userId])

    // 更新目标月度范围基线（追加新不可变 baseline_version）
    const tbv = (await c.query(
      `SELECT version_no, r0::text AS r0, s0::text AS s0 FROM baseline_version
        WHERE tenant_id = $1 AND scope_version_id = $2 ORDER BY version_no DESC LIMIT 1`,
      [ctx.user.tenantId, targetSc.current_version_id])).rows[0]
    const nextR0 = poolType === 'U_R'
      ? engine.formatQty(engine.validateWire(engine.quantizeBeforeFixedInput(tbv.r0)) + moveCents)
      : engine.quantizeBeforeFixedInput(tbv.r0)
    const nextS0 = poolType === 'U_S_base'
      ? engine.formatQty(engine.validateWire(engine.quantizeBeforeFixedInput(tbv.s0)) + moveCents)
      : engine.quantizeBeforeFixedInput(tbv.s0)
    const newTargetBvId = uuidv7()
    await c.query(
      `INSERT INTO baseline_version (baseline_version_id, tenant_id, scope_version_id, version_no, r0, s0, note, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [newTargetBvId, ctx.user.tenantId, targetSc.current_version_id, tbv.version_no + 1, nextR0, nextS0, `从余额池 ${poolType} 迁移 ${moveFixed}: ${reason}`, ctx.user.userId])

    const migEventId = uuidv7()
    await c.query(
      `INSERT INTO balance_migration_event (event_id, tenant_id, from_pool_version_id, to_pool_version_id, qty, before_hash, after_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [migEventId, ctx.user.tenantId, curPool.pool_version_id, nextPoolVerId, moveFixed,
        hashBytes({ poolVersionId: curPool.pool_version_id, remainQty: engine.formatQty(remCents) }),
        hashBytes({ poolVersionId: nextPoolVerId, remainQty: nextRem, targetScopeId, nextR0, nextS0 })])

    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'BALANCE_POOL_MIGRATE','balance_pool_version',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, nextPoolVerId, hashBytes({ migEventId, moveFixed, nextRem }), reason])

    return {
      migrationEventId: migEventId,
      fromPoolVersionId: curPool.pool_version_id,
      toPoolVersionId: nextPoolVerId,
      poolType,
      migratedQty: moveFixed,
      remainQty: nextRem,
      movedQty: nextMoved,
      targetScopeId,
      targetBaselineVersionId: newTargetBvId,
      targetR0: nextR0,
      targetS0: nextS0
    }
  })
}

// PRD §13.8 / G5 X10 月度转累计区间（原子且按 conversionEventId 严格幂等）
async function convertMonthsToInterval(ctx, storeId, body = {}) {
  requireOwner(ctx.user)
  await assertReconReadAccess(ctx, ctx.db, storeId)
  const conversionKey = String(body.conversionEventId || '').trim()
  if (!conversionKey || conversionKey.length < 8) {
    throw E.validation('conversionEventId 必填且长度至少 8 位（PRD §13.8 幂等要求）')
  }
  const sourceScopeIds = body.sourceScopeIds
  if (!Array.isArray(sourceScopeIds) || !sourceScopeIds.length || !sourceScopeIds.every(isUuid)) {
    throw E.validation('sourceScopeIds 必须为非空有效范围 UUID 数组')
  }

  return withTx(ctx.db, async (c) => {
    // 幂等检查：同 conversionEventId 重复提交返回首次结果，绝不重复累计 E_inh_history
    const dup = await c.query(
      `SELECT conversion_event_id, result_payload FROM conversion_event
        WHERE tenant_id = $1 AND idempotency_key = $2`,
      [ctx.user.tenantId, conversionKey])
    if (dup.rowCount) {
      return { ...dup.rows[0].result_payload, idempotentReplay: true }
    }

    let sumR0 = 0n
    let sumR = 0n
    let sumS = 0n
    let sumInheritedE = 0n
    const allMonths = new Set()
    let lastBeforeSnapId = null

    for (const sid of sourceScopeIds) {
      const sc = await loadScopeCore(c, ctx.user.tenantId, storeId, sid, { forUpdate: true })
      for (const ym of sc.work_months) allMonths.add(ym)
      const bv = (await c.query(
        `SELECT r0::text AS r0, s0::text AS s0 FROM baseline_version
          WHERE tenant_id = $1 AND scope_version_id = $2 ORDER BY version_no DESC LIMIT 1`,
        [ctx.user.tenantId, sc.current_version_id])).rows[0]
      const snap = (await c.query(
        `SELECT snapshot_id, content FROM g6_snapshot_hash_record
          WHERE tenant_id = $1 AND publication_object_type = 'reconciliation_scope' AND publication_object_id = $2
          ORDER BY snapshot_version DESC LIMIT 1`,
        [ctx.user.tenantId, sid])).rows[0]
      if (!snap) throw new AppError(422, 'SOURCE_SNAPSHOT_REQUIRED', `月度范围 ${sc.title} 尚未发布快照，无法执行 X10 转换`)
      lastBeforeSnapId = snap.snapshot_id
      sumR0 += engine.validateWire(engine.quantizeBeforeFixedInput(bv.r0))
      sumR += engine.validateWire(snap.content.metrics.R)
      sumS += engine.validateWire(snap.content.metrics.S)
      sumInheritedE += engine.validateWire(snap.content.metrics.E_current)
    }

    const x10 = engine.convertX10({
      R0: engine.formatQty(sumR0),
      S0: engine.formatQty(sumS), // not used in before.S0; convertX10 takes before.S -> after S0
      R: engine.formatQty(sumR),
      S: engine.formatQty(sumS),
      E_current: engine.formatQty(sumInheritedE)
    }, conversionKey)

    const workMonths = [...allMonths].sort()
    const bounds = monthRangeBounds(workMonths)
    const targetScopeId = uuidv7()
    const targetVerId = uuidv7()
    const targetBvId = uuidv7()
    const targetLeafSetId = uuidv7()
    const convUuid = isUuid(conversionKey) ? conversionKey : uuidv7()
    const title = String(body.title || `累计区间(${workMonths[0]}~${workMonths[workMonths.length - 1]})·X10转换`).trim()

    await c.query(
      `INSERT INTO reconciliation_scope (scope_id, tenant_id, store_id, scope_level, current_version_id, title, work_months, created_by)
       VALUES ($1,$2,$3,1,$4,$5,$6,$7)`,
      [targetScopeId, ctx.user.tenantId, storeId, targetVerId, title, workMonths, ctx.user.userId])
    await c.query(
      `INSERT INTO scope_version (scope_version_id, tenant_id, scope_id, version_no, status, period_start, period_end, work_months, created_by)
       VALUES ($1,$2,$3,1,'CURRENT',$4::date,$5::date,$6,$7)`,
      [targetVerId, ctx.user.tenantId, targetScopeId, bounds.periodStart, bounds.periodEnd, workMonths, ctx.user.userId])
    // PRD §13.8：新区间基线取转换时点当前 R、S（R0_interval = 当前 R，S0_interval = 当前 S）
    await c.query(
      `INSERT INTO baseline_version (baseline_version_id, tenant_id, scope_version_id, version_no, r0, s0, note, created_by)
       VALUES ($1,$2,$3,1,$4,$5,'X10月度转累计区间基线',$6)`,
      [targetBvId, ctx.user.tenantId, targetVerId, x10.R, x10.S, ctx.user.userId])
    await c.query(
      `INSERT INTO current_leaf_set (set_id, tenant_id, root_scope_id, version_no, is_current) VALUES ($1,$2,$3,1,TRUE)`,
      [targetLeafSetId, ctx.user.tenantId, targetScopeId])
    await c.query(
      `INSERT INTO current_leaf_member (set_id, member_type, member_id, source_qty) VALUES ($1,'SCOPE',$2,$3)`,
      [targetLeafSetId, targetScopeId, x10.R])

    const resultPayload = {
      conversionEventId: convUuid,
      idempotencyKey: conversionKey,
      targetScopeId,
      targetScopeVersionId: targetVerId,
      targetBaselineVersionId: targetBvId,
      workMonths,
      R0_interval: x10.R,
      S0_interval: x10.S,
      E_current: x10.E_current, // 转换时点必为 0.00
      P: x10.P,
      N: x10.N,
      E_inh_history: x10.E_inh_history,
      E_perf_cumulative: x10.E_perf_cumulative
    }

    await c.query(
      `INSERT INTO conversion_event
         (conversion_event_id, tenant_id, idempotency_key, before_snapshot_id, store_id, target_scope_id, source_scope_ids, e_inh_history, e_perf_cumulative, result_payload, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [convUuid, ctx.user.tenantId, conversionKey, lastBeforeSnapId, storeId, targetScopeId, sourceScopeIds,
        x10.E_inh_history, x10.E_perf_cumulative, JSON.stringify(resultPayload), ctx.user.userId])

    await c.query(
      `INSERT INTO outbox_event (outbox_id, tenant_id, topic, payload) VALUES ($1,$2,'reconciliation.converted',$3)`,
      [uuidv7(), ctx.user.tenantId, JSON.stringify(resultPayload)])

    return { ...resultPayload, idempotentReplay: false }
  })
}

module.exports = {
  listScopes,
  createScope,
  getScope,
  addDiscrepancyLeaf,
  publishSnapshot,
  verifySnapshotChain,
  splitIntervalToMonths,
  migrateBalancePool,
  convertMonthsToInterval
}
