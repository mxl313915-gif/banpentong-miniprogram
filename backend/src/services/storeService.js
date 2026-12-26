// 门店管理服务（PRD §5：门店档案独立建立；仅经销商老板可新建/维护门店；主体变化不覆盖原关系）
const crypto = require('crypto')
const { E } = require('../errors')
const { withTx } = require('../db')
const { uuidv7, isUuid } = require('../util/ids')

const MODES = new Set(['BIG_PACKAGE', 'OTHER'])
const STATUSES = new Set(['ACTIVE', 'SUSPENDED', 'CLOSED'])

const hashObj = (o) => crypto.createHash('sha256').update(JSON.stringify(o)).digest()

function requireOwner(user) {
  if (!user.roles.includes('DEALER_OWNER')) throw E.forbidden('仅经销商老板可执行此操作')
}

function toStore(r) {
  return {
    storeId: r.store_id,
    name: r.name,
    brand: r.brand || null,
    address: r.address || null,
    contactInfo: r.contact_info || null,
    cooperationMode: r.cooperation_mode,
    status: r.status,
    contractInfo: r.contract_info || null,
    businessOwner: r.business_owner || null,
    note: r.note || null,
    subjectVersion: r.subject_version,
    createdAt: r.created_at.toISOString()
  }
}

async function listStores(ctx) {
  const { user, db } = ctx
  const isOwner = user.roles.includes('DEALER_OWNER')
  // 老板看本租户全部门店（含已暂停）；其他角色仅看已授权启用门店
  const sql = isOwner
    ? `SELECT * FROM store WHERE tenant_id = $1 ORDER BY created_at ASC, store_id ASC`
    : `SELECT * FROM store WHERE tenant_id = $1 AND store_id = ANY($2::uuid[]) ORDER BY created_at ASC, store_id ASC`
  const params = isOwner ? [user.tenantId] : [user.tenantId, user.storeIds]
  const r = await db.query(sql, params)
  return r.rows.map(toStore)
}

async function createStore(ctx, body) {
  requireOwner(ctx.user)
  const b = body || {}
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!name || name.length > 80) throw E.validation('门店名称必填且不超过 80 字')
  const mode = b.cooperationMode || 'BIG_PACKAGE'
  if (!MODES.has(mode)) throw E.validation('合作模式非法')
  const optStr = (v, max, label) => {
    if (v == null || v === '') return null
    const s = String(v).trim()
    if (s.length > max) throw E.validation(`${label}不超过 ${max} 字`)
    return s
  }
  const fields = {
    brand: optStr(b.brand, 60, '汽车品牌'),
    address: optStr(b.address, 200, '门店地址'),
    contactInfo: optStr(b.contactInfo, 100, '联系信息'),
    contractInfo: optStr(b.contractInfo, 200, '合同信息'),
    businessOwner: optStr(b.businessOwner, 60, '业务负责人'),
    note: optStr(b.note, 300, '备注')
  }

  return withTx(ctx.db, async (c) => {
    const storeId = uuidv7()
    const ins = await c.query(
      `INSERT INTO store (store_id, tenant_id, name, brand, address, contact_info, cooperation_mode, contract_info, business_owner, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [storeId, ctx.user.tenantId, name, fields.brand, fields.address, fields.contactInfo,
        mode, fields.contractInfo, fields.businessOwner, fields.note])
    // 为本租户全部老板自动授权新门店（其他员工由老板单独授权）
    await c.query(
      `INSERT INTO permission_grant (grant_id, tenant_id, user_id, store_id, capability, granted_by)
       SELECT gen_random_uuid(), $1, m.user_id, $2, 'WORK_RECORD_VIEW_ALL', $3
         FROM tenant_member m WHERE m.tenant_id = $1 AND m.role = 'DEALER_OWNER' AND m.status = 'ACTIVE'`,
      [ctx.user.tenantId, storeId, ctx.user.userId])

    const store = toStore(ins.rows[0])
    const eventId = uuidv7()
    const payload = { storeId, name, cooperationMode: mode, brand: fields.brand }
    await c.query(
      `INSERT INTO business_event (event_id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, correlation_id, payload, payload_hash)
       VALUES ($1,$2,'store',$3,1,'STORE_CREATED',$4,$5,$6)`,
      [eventId, ctx.user.tenantId, storeId, eventId, JSON.stringify(payload), hashObj(payload)])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, after_hash, reason)
       VALUES ($1,$2,$3,'STORE_CREATE','store',$4,$5,$6)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, storeId, hashObj(store), '新建门店'])
    return store
  })
}

async function updateStore(ctx, storeId, body) {
  requireOwner(ctx.user)
  if (!isUuid(storeId)) throw E.notFound('门店')
  const b = body || {}
  return withTx(ctx.db, async (c) => {
    const cur = await c.query('SELECT * FROM store WHERE store_id = $1 AND tenant_id = $2 FOR UPDATE', [storeId, ctx.user.tenantId])
    if (!cur.rowCount) throw E.notFound('门店')
    const before = toStore(cur.rows[0])

    const next = {
      name: b.name !== undefined ? String(b.name).trim() : before.name,
      brand: b.brand !== undefined ? (String(b.brand || '').trim() || null) : before.brand,
      address: b.address !== undefined ? (String(b.address || '').trim() || null) : before.address,
      contact_info: b.contactInfo !== undefined ? (String(b.contactInfo || '').trim() || null) : before.contactInfo,
      contract_info: b.contractInfo !== undefined ? (String(b.contractInfo || '').trim() || null) : before.contractInfo,
      business_owner: b.businessOwner !== undefined ? (String(b.businessOwner || '').trim() || null) : before.businessOwner,
      note: b.note !== undefined ? (String(b.note || '').trim() || null) : before.note,
      status: b.status !== undefined ? String(b.status) : before.status
    }
    if (!next.name || next.name.length > 80) throw E.validation('门店名称必填且不超过 80 字')
    if (!STATUSES.has(next.status)) throw E.validation('合作状态非法')

    const upd = await c.query(
      `UPDATE store SET name=$3, brand=$4, address=$5, contact_info=$6, contract_info=$7, business_owner=$8, note=$9, status=$10
        WHERE store_id=$1 AND tenant_id=$2 RETURNING *`,
      [storeId, ctx.user.tenantId, next.name, next.brand, next.address, next.contact_info,
        next.contract_info, next.business_owner, next.note, next.status])
    const after = toStore(upd.rows[0])
    await c.query(
      `INSERT INTO audit_log (log_id, tenant_id, actor_user_id, action, object_type, object_id, before_hash, after_hash, reason)
       VALUES ($1,$2,$3,'STORE_UPDATE','store',$4,$5,$6,$7)`,
      [uuidv7(), ctx.user.tenantId, ctx.user.userId, storeId, hashObj(before), hashObj(after),
        String(b.reason || '更新门店档案').slice(0, 200)])
    return after
  })
}

module.exports = { listStores, createStore, updateStore, requireOwner }
