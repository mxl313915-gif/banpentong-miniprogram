// 直接对真实 PostgreSQL 16 验证 DDL 的约束、不可变保护与生成列。
const test = require('node:test')
const assert = require('node:assert/strict')
const { bootDb, IDS } = require('./helpers')
const { uuidv7 } = require('../src/util/ids')

let db
test.before(async () => { db = await bootDb() })
test.after(async () => { await db.close() })

const q = (sql, params) => db.pool.query(sql, params)
// 断言 SQL 因指定 SQLSTATE 失败
async function failsWith(code, sql, params) {
  await assert.rejects(() => q(sql, params), (e) => { assert.equal(e.code, code, `期望 ${code}，实际 ${e.code}: ${e.message}`); return true })
}
const T = IDS.tenant

test('迁移：13 个文件全部应用，且可重复执行（幂等）', async () => {
  const r = await q('SELECT name FROM public.bpt_migrations ORDER BY name')
  assert.equal(r.rowCount, 13)
  const { migrate } = require('../src/db')
  await migrate(db.pool) // 再跑一遍不应报错、不应重复应用
  assert.equal((await q('SELECT count(*)::int n FROM public.bpt_migrations')).rows[0].n, 13)
  // 种子数据可重复执行
  const { seedDev } = require('../src/db')
  await seedDev(db.pool)
  assert.equal((await q('SELECT count(*)::int n FROM part')).rows[0].n, 14)
})

test('数量类型：plate_qty 拒绝负数；NUMERIC(24,6) 精确存储，超 6 位四舍五入', async () => {
  await failsWith('23514', `SELECT (-1)::plate_qty`)
  assert.equal((await q(`SELECT 0.3333335::plate_qty::text AS v`)).rows[0].v, '0.333334')
  assert.equal((await q(`SELECT (0.1::plate_qty + 0.2::plate_qty)::text AS v`)).rows[0].v, '0.300000')
  assert.equal((await q(`SELECT 1::plate_qty::text AS v`)).rows[0].v, '1.000000')
  assert.equal((await q(`SELECT (-1)::plate_qty_signed::text AS v`)).rows[0].v, '-1.000000') // 有符号域允许负数
})

test('合同规则：同项目有效期不可重叠（排他约束）', async () => {
  await failsWith('23P01',
    `INSERT INTO contract_rule_version (rule_version_id, tenant_id, project_id, store_id, version_no, valid_during)
     VALUES (gen_random_uuid(), $1, '00000000-0000-7000-8000-000000000201', $2, 2, daterange('2026-06-01','2026-12-31'))`, [T, IDS.s1])
  // 紧邻不重叠的区间允许（[a,b) 半开区间）
  await q(`INSERT INTO contract_rule_version (rule_version_id, tenant_id, project_id, store_id, version_no, valid_during)
           VALUES ('00000000-0000-7000-8000-000000000399', $1, '00000000-0000-7000-8000-000000000202', $2, 2, daterange('2026-01-01','2027-01-01'))`, [T, IDS.s2])
})

test('部件映射：同店同部件同日期只能命中一个规则；特殊小件必须 photo_required', async () => {
  // 在 S1 再建一个项目 + 规则（与 rv1 不同项目，有效期重叠），映射已被 rv1 映射的 p-01 → 同店同部件日期重叠
  await q(`INSERT INTO contract_project (project_id, tenant_id, store_id, code, name) VALUES ('00000000-0000-7000-8000-000000000211', $1, $2, 'POLISH', '抛光')`, [T, IDS.s1])
  await q(`INSERT INTO contract_rule_version (rule_version_id, tenant_id, project_id, store_id, version_no, valid_during)
           VALUES ('00000000-0000-7000-8000-000000000311', $1, '00000000-0000-7000-8000-000000000211', $2, 1, daterange('2026-06-01', NULL))`, [T, IDS.s1])
  await failsWith('23P01',
    `INSERT INTO part_rule_mapping (mapping_id, tenant_id, rule_version_id, store_id, part_id, valid_during, block_qty)
     VALUES (gen_random_uuid(), $1, '00000000-0000-7000-8000-000000000311', $2, '00000000-0000-7000-8000-000000000101', daterange('2026-06-01', NULL), 1)`, [T, IDS.s1])
  // 不同部件（p-14 未映射）不冲突
  await q(`INSERT INTO part_rule_mapping (mapping_id, tenant_id, rule_version_id, store_id, part_id, valid_during, block_qty)
           VALUES (gen_random_uuid(), $1, '00000000-0000-7000-8000-000000000311', $2, '00000000-0000-7000-8000-000000000114', daterange('2026-06-01', NULL), 0.5)`, [T, IDS.s1])
  await failsWith('23514',
    `INSERT INTO part_rule_mapping (mapping_id, tenant_id, rule_version_id, store_id, part_id, valid_during, block_qty, is_special, photo_required)
     VALUES (gen_random_uuid(), $1, '00000000-0000-7000-8000-000000000302', $2, '00000000-0000-7000-8000-000000000102', daterange('2027-01-01', NULL), 1, true, false)`, [T, IDS.s2])
  await failsWith('23514',
    `INSERT INTO part_rule_mapping (mapping_id, tenant_id, rule_version_id, store_id, part_id, valid_during, block_qty)
     VALUES (gen_random_uuid(), $1, '00000000-0000-7000-8000-000000000302', $2, '00000000-0000-7000-8000-000000000103', daterange('2027-01-01', NULL), -0.5)`, [T, IDS.s2])
})

test('跨租户引用被复合外键拒绝', async () => {
  await q(`INSERT INTO tenant (tenant_id, name) VALUES ('00000000-0000-7000-8000-0000000000a2', '另一家')`)
  await failsWith('23503',
    `INSERT INTO contract_project (project_id, tenant_id, store_id, code, name)
     VALUES (gen_random_uuid(), '00000000-0000-7000-8000-0000000000a2', $1, 'X', 'X')`, [IDS.s1]) // store 属于租户 1
})

// ---- 工单链：构造一条最小工单用于不可变性测试 ----
async function insertMinimalRecord(matched = true, special = false, evidence = 'HAS_PHOTO') {
  const u = (await q(`INSERT INTO app_user (user_id, display_name) VALUES (gen_random_uuid(), '测试') RETURNING user_id`)).rows[0].user_id
  const [wr, rev, item, iv] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()]
  const c = await db.pool.connect()
  try {
    await c.query('BEGIN')
    await c.query(`INSERT INTO work_record (work_record_id, tenant_id, store_id, painter_user_id, current_revision_id) VALUES ($1,$2,$3,$4,$5)`, [wr, T, IDS.s1, u, rev])
    await c.query(`INSERT INTO work_record_revision (revision_id, tenant_id, work_record_id, version_no, license_plate_hash, completed_date, calc_status, created_by)
                   VALUES ($1,$2,$3,1,'\\x01', '2026-12-10', 'CALCULATED', $4)`, [rev, T, wr, u])
    await c.query(`INSERT INTO work_item (work_item_id, tenant_id, work_record_id, current_version_id) VALUES ($1,$2,$3,$4)`, [item, T, wr, iv])
    await c.query(
      `INSERT INTO work_item_version (item_version_id, tenant_id, work_item_id, revision_id, version_no, part_id, rule_version_id, rule_status, block_qty, is_special, evidence_status)
       VALUES ($1,$2,$3,$4,1,'00000000-0000-7000-8000-000000000101', $5, $6, $7, $8, $9)`,
      [iv, T, item, rev, matched ? '00000000-0000-7000-8000-000000000301' : null, matched ? 'MATCHED' : 'NO_EFFECTIVE_RULE', matched ? 1 : null, special, evidence])
    await c.query('COMMIT')
  } catch (e) { await c.query('ROLLBACK'); throw e } finally { c.release() }
  return { wr, rev, item, iv }
}

test('工单：NO_EFFECTIVE_RULE 必须板块数为空；MATCHED 特殊小件不可无照片；车牌与 VIN 至少其一', async () => {
  await failsWith('23514', `INSERT INTO work_item_version (item_version_id, tenant_id, work_item_id, revision_id, version_no, part_id, rule_status, block_qty)
                            VALUES (gen_random_uuid(), $1, gen_random_uuid(), gen_random_uuid(), 1, '00000000-0000-7000-8000-000000000101', 'NO_EFFECTIVE_RULE', 1)`, [T])
  await assert.rejects(() => insertMinimalRecord(true, true, 'NO_PHOTO_EVIDENCE'), (e) => e.code === '23514')
  await failsWith('23514', `INSERT INTO work_record_revision (revision_id, tenant_id, work_record_id, version_no, completed_date, calc_status, created_by)
                            VALUES (gen_random_uuid(), $1, gen_random_uuid(), 1, '2026-12-10', 'CALCULATED', gen_random_uuid())`, [T])
})

test('延迟外键：当前指针与版本互相引用可在同一事务内建立；缺版本则提交失败', async () => {
  const u = (await q(`INSERT INTO app_user (user_id, display_name) VALUES (gen_random_uuid(), 't2') RETURNING user_id`)).rows[0].user_id
  const c = await db.pool.connect()
  try {
    await c.query('BEGIN')
    await c.query(`INSERT INTO work_record (work_record_id, tenant_id, store_id, painter_user_id, current_revision_id)
                   VALUES ('00000000-0000-7000-8000-0000000f9001', $1, $2, $3, '00000000-0000-7000-8000-0000000f9002')`, [T, IDS.s1, u])
    await assert.rejects(() => c.query('COMMIT'), (e) => e.code === '23503') // 指向不存在的版本
  } finally { await c.query('ROLLBACK').catch(() => {}); c.release() }
})

test('不可变保护：版本/账本/快照表禁止 UPDATE 与 DELETE', async () => {
  const r = await insertMinimalRecord(true, false, 'HAS_PHOTO')
  await failsWith('23001', `UPDATE work_record_revision SET note = 'x' WHERE revision_id = $1`, [r.rev])
  await failsWith('23001', `DELETE FROM work_record_revision WHERE revision_id = $1`, [r.rev])
  await failsWith('23001', `UPDATE work_item_version SET block_qty = 9 WHERE item_version_id = $1`, [r.iv])
  await failsWith('23001', `UPDATE contract_rule_version SET unit_price = 1`)
  await failsWith('23001', `UPDATE part_rule_mapping SET block_qty = 2`)
  await q(`INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload, payload_hash)
           VALUES (gen_random_uuid(), $1, 'x', gen_random_uuid(), 1, 'T', '{}', '\\x00')`, [T])
  await failsWith('23001', `UPDATE business_event SET event_type = 'HACK'`)
  await failsWith('23001', `DELETE FROM business_event`)
  await q(`INSERT INTO audit_log (log_id, action) VALUES (gen_random_uuid(), 'T')`)
  await failsWith('23001', `DELETE FROM audit_log`)
  // 根对象指针/row_version 允许更新（CAS）
  const cas = await q(`UPDATE work_record SET row_version = row_version + 1 WHERE work_record_id = $1 AND row_version = 1`, [r.wr])
  assert.equal(cas.rowCount, 1)
  assert.equal((await q(`UPDATE work_record SET row_version = row_version + 1 WHERE work_record_id = $1 AND row_version = 1`, [r.wr])).rowCount, 0) // CAS 失败
})

test('幂等记录：请求指纹不可改、结果只能回填一次、不可删除', async () => {
  const u = (await q(`INSERT INTO app_user (user_id, display_name) VALUES (gen_random_uuid(), 't3') RETURNING user_id`)).rows[0].user_id
  await q(`INSERT INTO idempotency_record (tenant_id, operation_type, idempotency_key, request_hash, actor_user_id) VALUES ($1,'OP','key-0000001','\\x01',$2)`, [T, u])
  await failsWith('23001', `UPDATE idempotency_record SET request_hash = '\\x02' WHERE idempotency_key = 'key-0000001'`)
  await q(`UPDATE idempotency_record SET response_status = 201 WHERE idempotency_key = 'key-0000001'`)
  await failsWith('23001', `UPDATE idempotency_record SET response_status = 500 WHERE idempotency_key = 'key-0000001'`)
  await failsWith('23001', `DELETE FROM idempotency_record WHERE idempotency_key = 'key-0000001'`)
  await failsWith('23505', `INSERT INTO idempotency_record (tenant_id, operation_type, idempotency_key, request_hash, actor_user_id) VALUES ($1,'OP','key-0000001','\\x01',$2)`, [T, u])
  await failsWith('23514', `INSERT INTO idempotency_record (tenant_id, operation_type, idempotency_key, request_hash, actor_user_id) VALUES ($1,'OP','short','\\x01',$2)`, [T, u])
})

test('对账表：U_R 余额池非负且守恒；A_S_base 有符号；current 叶集每根仅一个', async () => {
  const scope = '00000000-0000-7000-8000-0000000c0001'
  await q(`INSERT INTO reconciliation_scope (scope_id, tenant_id, store_id, scope_level) VALUES ($1,$2,$3,1)`, [scope, T, IDS.s1])
  const pool = (remain, moved, orig, v) => q(
    `INSERT INTO balance_pool_version (pool_version_id, tenant_id, pool_type, owner_scope_id, version_no, original_qty, remain_qty, moved_qty)
     VALUES (gen_random_uuid(), $1, 'U_R', $2, $3, $4, $5, $6)`, [T, scope, v, orig, remain, moved])
  await pool(3, 2, 5, 1)                                // 守恒 3+2=5 ✔
  await failsWith('23514', `INSERT INTO balance_pool_version (pool_version_id, tenant_id, pool_type, owner_scope_id, version_no, original_qty, remain_qty, moved_qty) VALUES (gen_random_uuid(), $1, 'U_R', $2, 2, 5, -1, 6)`, [T, scope]) // 负数被域拒绝
  await assert.rejects(() => pool(3, 3, 5, 3), (e) => e.code === '23514')   // 3+3≠5 守恒被拒
  await failsWith('23514', `INSERT INTO calculation_run (run_id, tenant_id, scope_version_id, rule_id, input_refs, status) VALUES (gen_random_uuid(), $1, gen_random_uuid(), gen_random_uuid(), '{}', 'BOGUS')`, [T])

  await q(`INSERT INTO current_leaf_set (set_id, tenant_id, root_scope_id, version_no, is_current) VALUES (gen_random_uuid(), $1, $2, 1, true)`, [T, scope])
  await q(`INSERT INTO current_leaf_set (set_id, tenant_id, root_scope_id, version_no, is_current) VALUES (gen_random_uuid(), $1, $2, 2, false)`, [T, scope])
  await failsWith('23505', `INSERT INTO current_leaf_set (set_id, tenant_id, root_scope_id, version_no, is_current) VALUES (gen_random_uuid(), $1, $2, 3, true)`, [T, scope])
})

test('来源唯一所有者：同一 source_event 同类别只能有一个 current 所有者', async () => {
  const scope = '00000000-0000-7000-8000-0000000c0001'
  const ev = '00000000-0000-7000-8000-0000000e0001'
  await q(`INSERT INTO current_ownership (tenant_id, source_event_id, ownership_class, owner_scope_id) VALUES ($1,$2,'R',$3)`, [T, ev, scope])
  await failsWith('23505', `INSERT INTO current_ownership (tenant_id, source_event_id, ownership_class, owner_scope_id) VALUES ($1,$2,'R',$3)`, [T, ev, scope])
})

test('审批不可自审（无理由）；老板例外需 reason_code', async () => {
  const u = (await q(`INSERT INTO app_user (user_id, display_name) VALUES (gen_random_uuid(), 'boss') RETURNING user_id`)).rows[0].user_id
  await failsWith('23514', `INSERT INTO approval (approval_id, tenant_id, object_type, object_id, applicant_id, approver_id, result) VALUES (gen_random_uuid(), $1, 'x', gen_random_uuid(), $2, $2, 'APPROVED')`, [T, u])
  await q(`INSERT INTO approval (approval_id, tenant_id, object_type, object_id, applicant_id, approver_id, result, self_approval_reason_code) VALUES (gen_random_uuid(), $1, 'x', gen_random_uuid(), $2, $2, 'APPROVED', 'OWNER_EXCEPTION')`, [T, u])
})

test('分区表：ensurePartitions 预建未来按月分区（幂等），且可正常路由写入', async () => {
  const { ensurePartitions } = require('../scripts/ensure-partitions')
  const created = await ensurePartitions(db.pool, { months: 2, includeCurrent: false })
  assert.equal(created.length, 4) // business_event x 2 + audit_log x 2
  const second = await ensurePartitions(db.pool, { months: 2, includeCurrent: false })
  assert.equal(second.length, 0) // 幂等
  const r = await q(`SELECT count(*)::int n FROM pg_inherits WHERE inhparent = 'business_event'::regclass`)
  assert.ok(r.rows[0].n >= 3) // default + 2 个月分区
})

test('数据库角色 bpt_app：权限边界（追加写表拒绝 UPDATE/DELETE，根表允许 CAS UPDATE）', async () => {
  const rec = await insertMinimalRecord(true, false, 'HAS_PHOTO')
  const c = await db.pool.connect()
  try {
    await c.query('BEGIN')
    await c.query('SET LOCAL ROLE bpt_app')
    // 读与根表 CAS UPDATE 允许
    const cas = await c.query('UPDATE work_record SET row_version = row_version + 1 WHERE work_record_id = $1 AND row_version = 1', [rec.wr])
    assert.equal(cas.rowCount, 1)
    // 追加写表在权限层即拒绝 UPDATE / DELETE（42501），触发器作为第二道防线
    await c.query('SAVEPOINT sp1')
    await assert.rejects(() => c.query(`UPDATE work_record_revision SET note = 'x' WHERE revision_id = $1`, [rec.rev]), (e) => e.code === '42501')
    await c.query('ROLLBACK TO SAVEPOINT sp1')
    await assert.rejects(() => c.query(`DELETE FROM business_event`), (e) => e.code === '42501')
    await c.query('ROLLBACK TO SAVEPOINT sp1')
    await assert.rejects(() => c.query(`DELETE FROM work_record WHERE work_record_id = $1`, [rec.wr]), (e) => e.code === '42501')
    await c.query('ROLLBACK TO SAVEPOINT sp1')
    await assert.rejects(() => c.query(`UPDATE manifest_version SET total_qty = 99`), (e) => e.code === '42501')
    await c.query('ROLLBACK TO SAVEPOINT sp1')
    await assert.rejects(() => c.query(`UPDATE balance_pool_version SET remain_qty = 0`), (e) => e.code === '42501')
    await c.query('ROLLBACK TO SAVEPOINT sp1')
    await assert.rejects(() => c.query(`DELETE FROM g6_snapshot_hash_record`), (e) => e.code === '42501')
    await c.query('ROLLBACK TO SAVEPOINT sp1')
    await assert.rejects(() => c.query(`DELETE FROM export_job`), (e) => e.code === '42501')
    await c.query('ROLLBACK TO SAVEPOINT sp1')
    // 插入事件账本允许
    await c.query(`INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload, payload_hash)
                   VALUES (gen_random_uuid(), $1, 'work_record', $2, 2, 'ROLE_TEST', '{}', '\\x00')`, [T, rec.wr])
    await c.query('COMMIT')
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
})
