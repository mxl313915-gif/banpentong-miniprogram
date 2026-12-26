// 第二阶段实测（真实 PostgreSQL 16）：
// PRD 第10–11章：月度施工清单互斥统计桶（FORMAL/PENDING_RULE/DEFERRED/EXCLUDED + 独立 REWORK）、
// 不可变版本链、CAS 发布与修订、仅老板可关账与授权重开；
// PRD 第12章：4S 店结算数据（期间与施工月分离、INITIAL/REPLACE/INCREMENT/CORRECTION/REFINEMENT、
// 有效集合 S 守恒、防重 sourceKey、漆工 403 严格隔离）。
const test = require('node:test')
const assert = require('node:assert/strict')
const { bootApi, IDS } = require('./helpers')

let api
let owner
let sales
let painter

test.before(async () => {
  api = await bootApi()
  owner = await api.login('mock-owner')
  sales = await api.login('mock-salesperson')
  painter = await api.login('mock-painter')
})
test.after(async () => { await api.close() })
test.beforeEach(async () => { await api.resetData() })

test('月度施工清单：5 级互斥桶精准分类、无重复计量、返工不计入 R', async () => {
  // 1. 正式记录：2026-12-10，p-01 前保险杠(1.0) + p-05 左前门(1.0) = 2.000000（进入 FORMAL）
  const r1 = await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'm2-formal-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京A10001' },
      completedDate: '2026-12-10',
      partIds: [api.parts['p-01'], api.parts['p-05']]
    }
  })
  assert.equal(r1.status, 201)

  // 2. 待定·无规则记录：选未在 S1 规则中映射的部件 p-14 门把手（进入 PENDING_RULE）
  const r2 = await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'm2-pending-rule-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京A10002' },
      completedDate: '2026-12-10',
      partIds: [api.parts['p-14']]
    }
  })
  assert.equal(r2.status, 201)
  assert.equal(r2.json.data.status, 'PENDING_RULE')

  // 3. 超期补录待审记录：2026-12-01（距 12-11 超 3 天 → PENDING_APPROVAL，进入 DEFERRED）
  const r3 = await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'm2-backfill-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京A10003' },
      completedDate: '2026-12-01',
      backfillReason: '门店断网补录',
      partIds: [api.parts['p-02']]
    }
  })
  assert.equal(r3.status, 201)
  assert.equal(r3.json.data.backfillStatus, 'PENDING_APPROVAL')

  // 4. 另建一条超期补录并由老板驳回 → 进入 EXCLUDED（不计入 R）
  const r4 = await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'm2-backfill-rej-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京A10004' },
      completedDate: '2026-12-02',
      backfillReason: '重复补录',
      partIds: [api.parts['p-02']]
    }
  })
  assert.equal(r4.status, 201)
  const apList = await api.call('GET', '/v1/approvals?status=PENDING', { token: owner.accessToken })
  const rejAp = apList.json.data.items.find((a) => a.recordId === r4.json.data.id)
  assert.ok(rejAp, '应查到待审超期补录审批单')
  const dec = await api.call('POST', `/v1/approvals/${rejAp.approvalId}/decide`, {
    token: owner.accessToken,
    body: { decision: 'REJECTED', comment: '核查重复，驳回' }
  })
  assert.equal(dec.status, 200)

  // 5. 另建一条正式记录并提交待审批更正 → 进入 DEFERRED（CORRECTION_PENDING）
  const r5 = await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'm2-corr-pend-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京A10005' },
      completedDate: '2026-12-10',
      partIds: [api.parts['p-10']]
    }
  })
  assert.equal(r5.status, 201)
  const cr = await api.call('POST', `/v1/work-records/${r5.json.data.id}/corrections`, {
    token: sales.accessToken,
    body: { expectedRowVersion: 1, reason: '车牌误填更正', vehicle: { licensePlate: '京A10009' } }
  })
  assert.equal(cr.status, 201)

  // 6. 对 r1 提交返工并由老板核实通过 → 记入独立 REWORK 桶，不增加 R
  const rw = await api.call('POST', `/v1/work-records/${r1.json.data.id}/reworks`, {
    token: painter.accessToken,
    body: { reworkDate: '2026-12-11', reason: '前杠流挂返工', originalPartIds: [api.parts['p-01']] }
  })
  assert.equal(rw.status, 201)
  const ver = await api.call('POST', `/v1/reworks/${rw.json.data.reworkId}/verify`, {
    token: owner.accessToken,
    body: { action: 'VERIFY', comment: '现场核实属实' }
  })
  assert.equal(ver.status, 200)

  // 权限红线：漆工访问清单预览必须 403
  const pBlocked = await api.call('GET', `/v1/stores/${IDS.s1}/manifests/2026-12/preview`, { token: painter.accessToken })
  assert.equal(pBlocked.status, 403)

  // 业务员可在授权门店 S1 预览清单
  const prev = await api.call('GET', `/v1/stores/${IDS.s1}/manifests/2026-12/preview`, { token: sales.accessToken })
  assert.equal(prev.status, 200)
  const d = prev.json.data
  assert.equal(d.formalTotalQty, '2.000000') // 只有 r1 的前杠(1.0)+左前门(1.0)
  assert.deepEqual(d.counts, { FORMAL: 2, PENDING_RULE: 1, DEFERRED: 2, EXCLUDED: 1, REWORK: 1 })
  // 校验互斥桶总数等于全部部件行总数（2+1+2+1=6），零重算、零漏算
  assert.equal(d.items.length, 6)
  assert.equal(d.items.filter((i) => i.bucket === 'DEFERRED').map((i) => i.bucketReason).sort().join(','),
    'BACKFILL_PENDING_APPROVAL,CORRECTION_PENDING')
})

test('月度清单发布、不可变版本链、CAS 并发防覆盖、仅老板关账与授权重开', async () => {
  const r1 = await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'm2-pub-001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京B20001' },
      completedDate: '2026-12-10',
      partIds: [api.parts['p-01']] // 1.000000
    }
  })
  assert.equal(r1.status, 201)

  // 业务员无权发布（403）
  const salesPub = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/publish`, {
    token: sales.accessToken,
    body: { expectedRowVersion: 0, reason: '越权尝试' }
  })
  assert.equal(salesPub.status, 403)

  // 老板发布 V1
  const v1 = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/publish`, {
    token: owner.accessToken,
    body: { expectedRowVersion: 0, reason: '12月初版发布' }
  })
  assert.equal(v1.status, 201)
  assert.equal(v1.json.data.versionNo, 1)
  assert.equal(v1.json.data.totalQty, '1.000000')
  assert.equal(v1.json.data.closeStatus, 'OPEN')

  // 新增一条施工记录（1.0 板块），使用陈旧 rowVersion 发布必须触发 409 VERSION_CONFLICT
  const r2 = await api.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'm2-pub-002',
      storeId: IDS.s1,
      vehicle: { licensePlate: '京B20002' },
      completedDate: '2026-12-11',
      partIds: [api.parts['p-09']] // 1.000000
    }
  })
  assert.equal(r2.status, 201)

  const stale = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/publish`, {
    token: owner.accessToken,
    body: { expectedRowVersion: 99, reason: '过期版本' }
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.json.code, 'VERSION_CONFLICT')

  // 正确 rowVersion=1 修订发布 V2 → R 变为 2.000000
  const v2 = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/publish`, {
    token: owner.accessToken,
    body: { expectedRowVersion: 1, reason: '补入11日车辆' }
  })
  assert.equal(v2.status, 201)
  assert.equal(v2.json.data.versionNo, 2)
  assert.equal(v2.json.data.totalQty, '2.000000')

  // 数据库层直接验证 manifest_version 不可被 UPDATE/DELETE（触发器 23001）
  await assert.rejects(
    () => api.pool.query(`UPDATE manifest_version SET total_qty = 999 WHERE manifest_version_id = $1`, [v1.json.data.manifestVersionId]),
    (e) => e.code === '23001'
  )

  // 业务员无权关账（403）
  const salesClose = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/close`, {
    token: sales.accessToken, body: { expectedRowVersion: 2 }
  })
  assert.equal(salesClose.status, 403)

  // 老板关账 → 追加不可变 V3 (CLOSED)
  const v3 = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/close`, {
    token: owner.accessToken, body: { expectedRowVersion: 2, reason: '月底对账锁单' }
  })
  assert.equal(v3.status, 200)
  assert.equal(v3.json.data.versionNo, 3)
  assert.equal(v3.json.data.closeStatus, 'CLOSED')

  // 关账后尝试发布必须被拒绝（409 MANIFEST_CLOSED）
  const afterClose = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 3, reason: '试图直接改关账月' }
  })
  assert.equal(afterClose.status, 409)
  assert.equal(afterClose.json.code, 'MANIFEST_CLOSED')

  // 重开缺少原因必须 422
  const noReasonReopen = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/reopen`, {
    token: owner.accessToken, body: { expectedRowVersion: 3 }
  })
  assert.equal(noReasonReopen.status, 422)

  // 老板填写原因授权重开 → 追加不可变 V4 (REVISED)
  const v4 = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/reopen`, {
    token: owner.accessToken, body: { expectedRowVersion: 3, reason: '4S店补充确认单，经老板授权重开' }
  })
  assert.equal(v4.status, 200)
  assert.equal(v4.json.data.versionNo, 4)
  assert.equal(v4.json.data.closeStatus, 'REVISED')

  // 重开后可再次修订发布 V5，且 V1..V5 全部完整保留不可篡改
  const v5 = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 4, reason: '重开后重新发布' }
  })
  assert.equal(v5.status, 201)
  assert.equal(v5.json.data.versionNo, 5)
  assert.equal(v5.json.data.closeStatus, 'REVISED')

  const detail = await api.call('GET', `/v1/stores/${IDS.s1}/manifests/2026-12`, { token: owner.accessToken })
  assert.equal(detail.status, 200)
  assert.equal(detail.json.data.versions.length, 5)
  assert.equal(detail.json.data.versions.find((x) => x.versionNo === 1).totalQty, '1.000000')
  assert.equal(detail.json.data.versions.find((x) => x.versionNo === 3).closeStatus, 'CLOSED')
  const list = await api.call('GET', `/v1/stores/${IDS.s1}/manifests`, { token: owner.accessToken })
  assert.equal(list.status, 200)
  assert.equal(list.json.data.items.length, 1)
  assert.equal(list.json.data.items[0].versionNo, 5)
})

test('4S 店结算数据：4 种修正关系、有效集合 S 守恒、细化余额池与漆工 403 隔离', async () => {
  // 权限红线：漆工读/写结算一律 403
  assert.equal((await api.call('GET', `/v1/stores/${IDS.s1}/settlements?period=2026-12`, { token: painter.accessToken })).status, 403)
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: painter.accessToken, body: { period: '2026-12', relationType: 'INITIAL', totalQty: '100' }
  })).status, 403)

  // 通过老板邀请创建一个仅授权 S1 的业务员，校验其不可访问未授权门店 S2（403）
  const inv = await api.call('POST', '/v1/staff/invitations', {
    token: owner.accessToken,
    body: { role: 'SALESPERSON', storeIds: [IDS.s1], inviteeName: 'S1专职业务员' }
  })
  assert.equal(inv.status, 201)
  const s1Sales = (await api.call('POST', '/v1/auth/wx-login', {
    body: { code: 'mock-s1-only-sales', inviteCode: inv.json.data.inviteCode }
  })).json.data
  assert.equal((await api.call('GET', `/v1/stores/${IDS.s2}/settlements?period=2026-12`, { token: s1Sales.accessToken })).status, 403)

  // 1. 首次录入 INITIAL：结算期 2026-12（跨月不指定单一施工月 workMonth=null），总量 100.000000
  const sInit = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: s1Sales.accessToken,
    body: { period: '2026-12', relationType: 'INITIAL', totalQty: '100', note: '4S店首版月结总数' }
  })
  assert.equal(sInit.status, 201)
  const vInitId = sInit.json.data.settlementVersionId

  // 2. 明细细化 REFINEMENT：把父版本 100 中细化出 60（归属 2026-11 施工月），父剩余未分解余额池应 = 40，总有效 S 必须守恒仍 = 100.000000！
  const sRef1 = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: s1Sales.accessToken,
    body: {
      period: '2026-12',
      workMonth: '2026-11',
      relationType: 'REFINEMENT',
      replacesVersionId: vInitId,
      lines: [
        { dimensions: { plate: '京A88881' }, qty: '35.5' },
        { dimensions: { plate: '京A88882' }, qty: '24.5' }
      ]
    }
  })
  assert.equal(sRef1.status, 201)
  assert.equal(sRef1.json.data.totalQty, '60.000000')
  assert.equal(sRef1.json.data.workMonth, '2026-11')

  let state = (await api.call('GET', `/v1/stores/${IDS.s1}/settlements?period=2026-12`, { token: owner.accessToken })).json.data
  assert.equal(state.effectiveTotalS, '100.000000')        // 守恒：60 + 40 = 100，绝不是 160！
  assert.equal(state.unrefinedPoolTotal, '40.000000')      // 未分解余额池精确为 40

  // 超额细化：剩余 40，试图再细化 45 → 422 REFINEMENT_EXCEEDS_PARENT
  const overRef = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: s1Sales.accessToken,
    body: { period: '2026-12', relationType: 'REFINEMENT', replacesVersionId: vInitId, totalQty: '45' }
  })
  assert.equal(overRef.status, 422)
  assert.equal(overRef.json.code, 'REFINEMENT_EXCEEDS_PARENT')

  // 3. 增量补充 INCREMENT（必须带 sourceKey 防重）：+20.500000 → S = 120.500000
  const sInc = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: s1Sales.accessToken,
    body: { period: '2026-12', relationType: 'INCREMENT', sourceKey: '4S-DEC-SUPP-01', totalQty: '20.5', reason: '补结遗漏工单' }
  })
  assert.equal(sInc.status, 201)
  // 同一 sourceKey 重复导入 → 409 DUPLICATE_SETTLEMENT_SOURCE
  const dupInc = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: s1Sales.accessToken,
    body: { period: '2026-12', relationType: 'INCREMENT', sourceKey: '4S-DEC-SUPP-01', totalQty: '20.5' }
  })
  assert.equal(dupInc.status, 409)
  assert.equal(dupInc.json.code, 'DUPLICATE_SETTLEMENT_SOURCE')

  state = (await api.call('GET', `/v1/stores/${IDS.s1}/settlements?period=2026-12`, { token: owner.accessToken })).json.data
  assert.equal(state.effectiveTotalS, '120.500000')

  // 4. 指定数据更正 CORRECTION：将增量补充 20.5 改为 18.0（旧 20.5 退出有效集合，仅 18.0 生效 → S = 118.000000）
  const sCorr = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: owner.accessToken,
    body: {
      period: '2026-12',
      relationType: 'CORRECTION',
      replacesVersionId: sInc.json.data.settlementVersionId,
      totalQty: '18',
      reason: '4S店核减 2.5 板块争议项'
    }
  })
  assert.equal(sCorr.status, 201)
  state = (await api.call('GET', `/v1/stores/${IDS.s1}/settlements?period=2026-12`, { token: owner.accessToken })).json.data
  assert.equal(state.effectiveTotalS, '118.000000')

  // 5. 全量替换 REPLACE：4S 店重发 2026-12 终版总账 115.25 → 原全部有效版本退出有效集合（保留历史），S = 115.250000
  const sRep = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: owner.accessToken,
    body: { period: '2026-12', relationType: 'REPLACE', totalQty: '115.25', reason: '4S店重发12月终版总账' }
  })
  assert.equal(sRep.status, 201)
  state = (await api.call('GET', `/v1/stores/${IDS.s1}/settlements?period=2026-12`, { token: owner.accessToken })).json.data
  assert.equal(state.effectiveTotalS, '115.250000')
  assert.equal(state.unrefinedPoolTotal, '0.000000')
  assert.equal(state.effectiveVersionCount, 1)
  assert.equal(state.versions.length, 5) // 历史版本全部保留，绝不物理删除

  // 6. 仪表盘与消息中心隔离校验（PRD §4.4）：老板/业务员可见 R 与 S；漆工绝不可见（null + 无 SETTLEMENT 消息）
  const ownerDash = (await api.call('GET', '/v1/dashboard?month=2026-12', { token: owner.accessToken })).json.data
  assert.equal(ownerDash.effectiveSettlementTotal, '115.250000')
  const painterDash = (await api.call('GET', '/v1/dashboard?month=2026-12', { token: painter.accessToken })).json.data
  assert.equal(painterDash.publishedManifestTotal, null)
  assert.equal(painterDash.effectiveSettlementTotal, null)

  const painterMsgs = (await api.call('GET', '/v1/messages', { token: painter.accessToken })).json.data.items
  assert.equal(painterMsgs.filter((m) => m.category === 'SETTLEMENT').length, 0)
  const ownerMsgs = (await api.call('GET', '/v1/messages?category=SETTLEMENT', { token: owner.accessToken })).json.data.items
  assert.ok(ownerMsgs.some((m) => m.topic === 'settlement.recorded'))
})
