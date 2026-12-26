// 首页经营概况与消息中心（PRD §2.3、§18：四类消息 施工/材料/结算/系统，从事件/Outbox 投影）
const { E } = require('../errors')
const { isUuid } = require('../util/ids')

const YM_RE = /^\d{4}-\d{2}$/

async function getDashboard(ctx, q) {
  const { user, db } = ctx
  const now = ctx.now ? ctx.now() : new Date()
  const defaultMonth = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now).slice(0, 7)
  const month = q.month || defaultMonth
  if (!YM_RE.test(month)) throw E.validation('month 必须为 YYYY-MM')
  if (q.storeId && !isUuid(q.storeId)) throw E.validation('storeId 非法')

  const isOwner = user.roles.includes('DEALER_OWNER')
  const isSales = user.roles.includes('SALESPERSON')
  const params = [user.tenantId, `${month}-01`]
  let where = `w.tenant_id = $1 AND r.completion_month = $2::date`
  if (!isOwner) {
    params.push(user.storeIds); where += ` AND w.store_id = ANY($${params.length}::uuid[])`
    if (!isSales) { params.push(user.userId); where += ` AND w.painter_user_id = $${params.length}` }
  }
  if (q.storeId) { params.push(q.storeId); where += ` AND w.store_id = $${params.length}` }

  // 精确十进制聚合：按 PRD §10.5 严格区分已确认事实、待定、暂缓、已入清单与返工
  const sumRes = await db.query(
    `SELECT
       count(*)::int AS total_records,
       count(*) FILTER (WHERE r.calc_status = 'CALCULATED' AND r.backfill_status IN ('NONE','APPROVED'))::int AS calculated_records,
       count(*) FILTER (WHERE r.calc_status = 'PENDING_RULE')::int AS pending_rule_records,
       count(*) FILTER (WHERE r.backfill_status = 'PENDING_APPROVAL')::int AS pending_backfill_records,
       COALESCE(SUM(r.panel_total) FILTER (WHERE r.backfill_status IN ('NONE','APPROVED')), 0)::plate_qty::text AS formal_panel_total
       FROM work_record w JOIN work_record_revision r ON r.revision_id = w.current_revision_id
      WHERE ${where}`, params)

  let pendingApprovals = 0
  let publishedManifestTotal = null
  let effectiveSettlementTotal = null
  if (isOwner) {
    const ap = await db.query(`SELECT count(*)::int AS n FROM approval WHERE tenant_id = $1 AND result = 'PENDING'`, [user.tenantId])
    pendingApprovals = ap.rows[0].n
  }
  // 内部清单与结算总量仅对老板和授权业务员展示，绝不向漆工暴露（PRD §4.4）
  if (isOwner || isSales) {
    const mParams = [user.tenantId, `${month}-01`]
    let mWhere = `m.tenant_id = $1 AND m.work_month = $2::date`
    if (!isOwner) { mParams.push(user.storeIds); mWhere += ` AND m.store_id = ANY($${mParams.length}::uuid[])` }
    if (q.storeId) { mParams.push(q.storeId); mWhere += ` AND m.store_id = $${mParams.length}` }
    const mf = await db.query(
      `SELECT COALESCE(SUM(v.total_qty), 0)::plate_qty::text AS r_total
         FROM manifest m JOIN manifest_version v ON v.manifest_version_id = m.current_version_id
        WHERE ${mWhere}`, mParams)
    publishedManifestTotal = mf.rows[0].r_total

    const sParams = [user.tenantId, `${month}-01`]
    let sWhere = `v.tenant_id = $1 AND b.period = $2::date AND v.is_effective = TRUE`
    if (!isOwner) { sParams.push(user.storeIds); sWhere += ` AND b.store_id = ANY($${sParams.length}::uuid[])` }
    if (q.storeId) { sParams.push(q.storeId); sWhere += ` AND b.store_id = $${sParams.length}` }
    const st = await db.query(
      `SELECT COALESCE(SUM(CASE WHEN v.total_qty > 0 AND v.remaining_pool_qty < v.total_qty THEN v.remaining_pool_qty ELSE v.total_qty END), 0)::plate_qty_signed::text AS s_total
         FROM settlement_version v JOIN settlement_batch b ON b.batch_id = v.batch_id
        WHERE ${sWhere}`, sParams)
    effectiveSettlementTotal = st.rows[0].s_total
  }

  const row = sumRes.rows[0]
  return {
    month,
    isOwner,
    isSales,
    totalRecords: row.total_records,
    calculatedRecords: row.calculated_records,
    pendingRuleRecords: row.pending_rule_records,
    pendingBackfillRecords: row.pending_backfill_records,
    pendingApprovals,
    formalPanelTotal: row.formal_panel_total, // 固定 6 位小数字符串（ADR-007）
    publishedManifestTotal,
    effectiveSettlementTotal
  }
}

const TOPIC_META = {
  'work_record.created': { category: 'WORK', title: '新作业登记已提交' },
  'work_record.backfill_requested': { category: 'WORK', title: '超期补录待老板审批' },
  'work_record.backfill_decided': { category: 'WORK', title: '超期补录审批结果' },
  'work_record.correction_requested': { category: 'WORK', title: '已提交记录更正待审批' },
  'work_record.corrected': { category: 'WORK', title: '施工记录更正已生效' },
  'work_record.pending_recalculated': { category: 'WORK', title: '待定记录已按新规则补算' },
  'rework.created': { category: 'WORK', title: '质量返工申请待核实' },
  'rework.verified': { category: 'WORK', title: '返工核实完成' },
  'manifest.published': { category: 'SETTLEMENT', title: '月度施工清单已发布' },
  'manifest.closed': { category: 'SETTLEMENT', title: '月度施工清单已关账' },
  'manifest.reopened': { category: 'SETTLEMENT', title: '已关账清单已重新开启' },
  'settlement.recorded': { category: 'SETTLEMENT', title: '4S 店结算数据已录入' },
  'reconciliation.published': { category: 'SETTLEMENT', title: '对账快照已正式发布（G6 双摘要链）' },
  'reconciliation.split': { category: 'SETTLEMENT', title: '累计区间已拆分为月度对账范围' },
  'reconciliation.converted': { category: 'SETTLEMENT', title: '月度已转换为累计区间（X10）' },
  'contract_rule.published': { category: 'SETTLEMENT', title: '门店合同规则已发布新版本' },
  'export.completed': { category: 'SYSTEM', title: '数据脱敏导出已完成' },
  'staff.grants_updated': { category: 'SYSTEM', title: '员工门店权限已更新' }
}

async function listMessages(ctx, q) {
  const category = String(q.category || 'ALL').toUpperCase()
  if (!['ALL', 'WORK', 'MATERIAL', 'SETTLEMENT', 'SYSTEM'].includes(category)) {
    throw E.validation('category 必须为 ALL/WORK/MATERIAL/SETTLEMENT/SYSTEM')
  }
  const limit = Math.min(50, Math.max(1, Number.parseInt(q.limit, 10) || 30))
  const r = await ctx.db.query(
    `SELECT outbox_id, topic, payload, created_at FROM outbox_event
      WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`, [ctx.user.tenantId, limit])

  const isOwner = ctx.user.roles.includes('DEALER_OWNER')
  const isSales = ctx.user.roles.includes('SALESPERSON')
  const canViewSettlement = isOwner || isSales

  const items = r.rows.map((row) => {
    const meta = TOPIC_META[row.topic] || { category: 'SYSTEM', title: row.topic }
    const p = row.payload || {}
    let summary = ''
    if (row.topic === 'contract_rule.published') {
      summary = `${p.storeName || ''}《${p.projectName || '喷漆'}》V${p.versionNo || ''} 自 ${p.validFrom || ''} 起生效`
    } else if (row.topic === 'work_record.backfill_requested') {
      summary = `完工日期 ${p.completedDate || ''} 超过 3 天，原因：${p.backfillReason || ''}`
    } else if (row.topic === 'work_record.backfill_decided') {
      summary = `审批结果：${p.decision === 'APPROVED' ? '已通过' : '已驳回'}`
    } else if (row.topic === 'work_record.pending_recalculated') {
      summary = `补算后状态：${p.status === 'CALCULATED' ? `已计算 ${p.panelCount} 板块` : '仍含待定部件'}`
    } else if (row.topic === 'manifest.published') {
      summary = `${p.storeName || ''} ${p.workMonth || ''} 施工清单 V${p.versionNo || ''} 已发布（正式 R=${p.totalQty || '0.000000'} 板块）`
    } else if (row.topic === 'manifest.closed') {
      summary = `${p.storeName || ''} ${p.workMonth || ''} 施工清单 V${p.versionNo || ''} 已关账锁定`
    } else if (row.topic === 'manifest.reopened') {
      summary = `${p.storeName || ''} ${p.workMonth || ''} 施工清单 V${p.versionNo || ''} 已授权重开`
    } else if (row.topic === 'settlement.recorded') {
      summary = `${p.storeName || ''} ${p.period || ''} 录入结算（${p.relationType || ''}，数量 ${p.totalQty || ''} 板块）`
    } else if (row.topic === 'reconciliation.published') {
      summary = `${p.storeName || ''}《${p.title || ''}》快照 V${p.snapshotVersion || ''} 已发布（追回 E=${p.E_current || '0.00'} / 少结 P=${p.P || '0.00'} / 多结 N=${p.N || '0.00'}）`
    } else if (row.topic === 'reconciliation.split') {
      summary = `累计区间已拆分为 ${p.childCount || 0} 个月度范围（未分配余额 U_R=${p.U_R || '0.00'}）`
    } else if (row.topic === 'reconciliation.converted') {
      summary = `月度转累计区间完成，继承历史追回 E_inh_history=${p.E_inh_history || '0.00'}`
    } else if (row.topic === 'export.completed') {
      summary = `${p.storeName || ''} 导出 ${p.exportType || ''}（${p.rowCount || 0} 行，${p.maskPii ? '已脱敏' : '明文审计'}）`
    } else if (row.topic === 'work_record.correction_requested') {
      summary = `施工记录更正申请待老板审批`
    } else if (row.topic === 'work_record.corrected') {
      summary = `施工记录更正已审批生效`
    } else if (row.topic === 'rework.created') {
      summary = `提交了质量返工记录（0 板块），待核实`
    } else if (row.topic === 'rework.verified') {
      summary = `返工记录核实完成`
    } else {
      summary = `单据 ${String(p.recordId || '').slice(0, 8)} 已登记入账`
    }
    return {
      id: row.outbox_id,
      category: meta.category,
      topic: row.topic,
      title: meta.title,
      summary,
      recordId: p.recordId || null,
      storeId: p.storeId || null,
      createdAt: row.created_at.toISOString()
    }
  }).filter((m) => (canViewSettlement || m.category !== 'SETTLEMENT') && (category === 'ALL' || m.category === category))

  return { items }
}

module.exports = { getDashboard, listMessages }
