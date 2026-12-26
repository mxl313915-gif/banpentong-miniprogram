// 测试辅助：每个测试文件启动一个临时 PostgreSQL 16（迁移 + 种子），并挂载真实 Express 应用。
const { startEmbedded } = require('../src/db/embedded')
const { createPool, migrate, seedDev } = require('../src/db')
const { createApp } = require('../src/app')

const IDS = {
  tenant: '00000000-0000-7000-8000-000000000001',
  s1: '00000000-0000-7000-8000-000000000011', // 有合同规则
  s2: '00000000-0000-7000-8000-000000000012'  // 规则 2027 才生效
}

async function bootDb() {
  const emb = await startEmbedded({})
  const pool = createPool(emb.url, { max: 30 })
  await migrate(pool)
  await seedDev(pool)
  return { pool, url: emb.url, async close() { await pool.end(); await emb.stop() } }
}

async function bootApi({ now = () => new Date('2026-12-11T12:00:00+08:00') } = {}) {
  const dbh = await bootDb()
  const server = createApp({ db: dbh.pool, now }).listen(0)
  const base = `http://127.0.0.1:${server.address().port}`
  const call = async (method, path, { body, token, form } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: form || (body ? JSON.stringify(body) : undefined)
    })
    return { status: res.status, headers: res.headers, json: await res.json() }
  }
  const login = async (code = 'mock-painter') => (await call('POST', '/v1/auth/wx-login', { body: { code } })).json.data
  const parts = Object.fromEntries((await dbh.pool.query('SELECT code, part_id FROM part')).rows.map((r) => [r.code, r.part_id]))
  const uploadPhoto = async (token, storeId = IDS.s1) => {
    const form = new FormData()
    form.append('file', new Blob([Buffer.from('fake-jpeg-bytes-' + Math.random())], { type: 'image/jpeg' }), 'a.jpg')
    return (await call('POST', `/v1/stores/${storeId}/evidence-photos`, { token, form })).json.data.photoId
  }
  const resetData = () => dbh.pool.query(
    `TRUNCATE business_event, outbox_event, idempotency_record, evidence_link, evidence_attachment, export_job,
              g6_snapshot_hash_record, reconciliation_snapshot, snapshot_component, validation_result, validation_run,
              allocation_line, allocation_version, discrepancy_leaf, discrepancy_item, calculation_result, calculation_run,
              balance_migration_event, balance_pool_version, baseline_adjustment, baseline_version,
              current_leaf_member, current_leaf_set, conversion_event, scope_version, reconciliation_scope,
              manifest_item, manifest_version, manifest, settlement_line, settlement_version, settlement_batch,
              rework_photo, rework_item, rework_record, correction_request,
              work_item_version, work_item, work_record_revision, work_record,
              vehicle_identifier, vehicle, approval, staff_invitation, audit_log CASCADE`)
  return {
    ...dbh, base, call, login, parts, uploadPhoto, resetData, IDS, server,
    async close() { server.close(); await dbh.close() }
  }
}

module.exports = { bootDb, bootApi, IDS }
