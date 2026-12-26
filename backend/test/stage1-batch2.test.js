// 第一阶段第2批收口测试：员工邀请与实时撤权 / 业务员门店可见性 / 车辆身份照兜底 / 施工更正审批与CAS / 返工不计板块数
const test = require('node:test')
const assert = require('node:assert/strict')
const { bootApi, IDS } = require('./helpers')

let t
test.before(async () => { t = await bootApi() })
test.after(async () => { await t.close() })
test.beforeEach(async () => { await t.resetData() })

test('员工邀请 + 多门店授权与即时撤权 + 业务员仅看授权门店全部记录（PRD §4）', async () => {
  const owner = await t.login('mock-owner')
  const painter = await t.login('mock-painter')

  // 漆工不能发邀请（403）
  assert.equal((await t.call('POST', '/v1/staff/invitations', {
    token: painter.accessToken, body: { role: 'PAINTER', storeIds: [IDS.s1] }
  })).status, 403)

  // 老板生成业务员邀请码（仅授权 S1，不授权 S2）
  const inv = await t.call('POST', '/v1/staff/invitations', {
    token: owner.accessToken,
    body: { role: 'SALESPERSON', storeIds: [IDS.s1], inviteeName: '李业务员' }
  })
  assert.equal(inv.status, 201)
  const code = inv.json.data.inviteCode
  assert.equal(code.length, 8)

  // 新员工凭邀请码登录加入
  const joined = await t.call('POST', '/v1/auth/wx-login', { body: { code: 'mock-invited-sales-1', inviteCode: code } })
  assert.equal(joined.status, 200)
  const salesToken = joined.json.data.accessToken
  const me = await t.call('GET', '/v1/me', { token: salesToken })
  assert.deepEqual(me.json.data.roles, ['SALESPERSON'])
  assert.equal(me.json.data.stores.length, 1)
  assert.equal(me.json.data.stores[0].storeId, IDS.s1)

  // 同一邀请码不可重复使用（409）
  const reuse = await t.call('POST', '/v1/auth/wx-login', { body: { code: 'mock-invited-sales-2', inviteCode: code } })
  assert.equal(reuse.status, 409)

  // 漆工分别在 S1 和 S2 提交记录；业务员只能看 S1 的记录（含其他漆工的），不能看 S2（PRD §4.3）
  const rS1 = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: { idempotencyKey: 'sales-vis-s1-01', storeId: IDS.s1, vehicle: { licensePlate: '沪G10001' }, completedDate: '2026-12-10', partIds: [t.parts['p-01']] }
  })
  const rS2 = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: { idempotencyKey: 'sales-vis-s2-01', storeId: IDS.s2, vehicle: { licensePlate: '沪G20002' }, completedDate: '2026-12-10', partIds: [t.parts['p-01']] }
  })
  const salesList = await t.call('GET', '/v1/work-records', { token: salesToken })
  assert.equal(salesList.json.data.total, 1)
  assert.equal(salesList.json.data.items[0].id, rS1.json.data.id)
  assert.equal((await t.call('GET', `/v1/work-records/${rS2.json.data.id}`, { token: salesToken })).status, 404)

  // 老板撤掉该业务员的 S1 授权 → 立即生效（再查 S1 部件返回 403）
  const salesUserId = me.json.data.userId
  const upd = await t.call('PUT', `/v1/staff/${salesUserId}/stores`, { token: owner.accessToken, body: { storeIds: [] } })
  assert.equal(upd.status, 200)
  assert.equal((await t.call('GET', `/v1/stores/${IDS.s1}/work-record/parts?effectiveDate=2026-12-10`, { token: salesToken })).status, 403)

  // 老板不能停用自己（422）；停用该业务员后其 Token 立即失效（401）
  const ownerMe = (await t.call('GET', '/v1/me', { token: owner.accessToken })).json.data
  assert.equal((await t.call('PATCH', `/v1/staff/${ownerMe.userId}/status`, { token: owner.accessToken, body: { status: 'DISABLED' } })).status, 422)
  assert.equal((await t.call('PATCH', `/v1/staff/${salesUserId}/status`, { token: owner.accessToken, body: { status: 'DISABLED' } })).status, 200)
  assert.equal((await t.call('GET', '/v1/me', { token: salesToken })).status, 401)
})

test('无车牌无 VIN 凭车辆身份照或工单号兜底登记（PRD §7.2）', async () => {
  const painter = await t.login('mock-painter')
  const idPhoto = await t.uploadPhoto(painter.accessToken, IDS.s1)

  // 1) 仅车辆身份照片（无车牌、无 VIN、无工单号）→ 允许登记，详情页返回短时签名 URL
  const rPhoto = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'vid-photo-0001',
      storeId: IDS.s1,
      vehicle: { identityPhotoId: idPhoto },
      completedDate: '2026-12-10',
      partIds: [t.parts['p-01']]
    }
  })
  assert.equal(rPhoto.status, 201)
  assert.equal(rPhoto.json.data.panelCount, '1.000000')
  const detail = await t.call('GET', `/v1/work-records/${rPhoto.json.data.id}`, { token: painter.accessToken })
  assert.equal(detail.json.data.vehicle.identityPhotoId, idPhoto)
  assert.ok(detail.json.data.vehicle.identityPhotoUrl.includes('?exp='))
  assert.equal((await fetch(`${t.base}${detail.json.data.vehicle.identityPhotoUrl}`)).status, 200)

  // 2) 仅维修工单号（无车牌、无 VIN、无照片）→ 允许登记
  const rWo = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'vid-wo-0001',
      storeId: IDS.s1,
      vehicle: { workOrderNo: 'WO-2026-0088' },
      completedDate: '2026-12-10',
      partIds: [t.parts['p-01']]
    }
  })
  assert.equal(rWo.status, 201)
  assert.equal(rWo.json.data.vehicle.workOrderNo, 'WO-2026-0088')
})

test('已提交记录更正审批流（PRD §8.3–§8.6：漆工禁止、业务员发起、老板审批原子追加版本 + CAS + 旧版保留）', async () => {
  const owner = await t.login('mock-owner')
  const painter = await t.login('mock-painter')
  const sales = await t.login('mock-salesperson')

  // 漆工提交初始记录（p-01=1.000000 + p-03=0.500000 => 1.500000）
  const rec = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'corr-base-0001', storeId: IDS.s1,
      vehicle: { licensePlate: '沪H12345' }, completedDate: '2026-12-10',
      partIds: [t.parts['p-01'], t.parts['p-03']]
    }
  })
  const rid = rec.json.data.id
  assert.equal(rec.json.data.panelCount, '1.500000')

  // 漆工不能发起更正（403）
  assert.equal((await t.call('POST', `/v1/work-records/${rid}/corrections`, {
    token: painter.accessToken, body: { reason: '我自己改', note: 'x' }
  })).status, 403)

  // 业务员发起更正：去掉 p-03，新增 p-11（车顶 1.250000）→ 新合计应为 2.250000，并更正车牌
  const corr = await t.call('POST', `/v1/work-records/${rid}/corrections`, {
    token: sales.accessToken,
    body: {
      expectedRowVersion: 1,
      reason: '现场核对实际喷了车顶而非翼子板',
      vehicle: { licensePlate: '沪H54321' },
      partIds: [t.parts['p-01'], t.parts['p-11']]
    }
  })
  assert.equal(corr.status, 201)
  const approvalId = corr.json.data.approvalId

  // 审批前原记录仍保持 V1（1.500000、沪H12345）
  const before = (await t.call('GET', `/v1/work-records/${rid}`, { token: owner.accessToken })).json.data
  assert.equal(before.versionNo, 1)
  assert.equal(before.panelCount, '1.500000')
  assert.equal(before.vehicle.licensePlate, '沪H12345')

  // 老板审批通过 → 原子追加 V2、p-03 追加 VOIDED 版本、p-11 新增部件行、板块重算为 2.250000
  const dec = await t.call('POST', `/v1/approvals/${approvalId}/decide`, {
    token: owner.accessToken, body: { decision: 'APPROVED', comment: '复核无误' }
  })
  assert.equal(dec.status, 200)
  assert.equal(dec.json.data.versionNo, 2)
  assert.equal(dec.json.data.panelCount, '2.250000')

  const after = (await t.call('GET', `/v1/work-records/${rid}`, { token: owner.accessToken })).json.data
  assert.equal(after.versionNo, 2)
  assert.equal(after.rowVersion, 2)
  assert.equal(after.vehicle.licensePlate, '沪H54321')
  assert.equal(after.panelCount, '2.250000')
  assert.equal(after.parts.length, 2) // 仅返回未作废的有效部件
  assert.equal(after.revisions.length, 2)
  assert.equal(after.revisions[0].revisionReason, 'CORRECTION_APPROVED')

  // 数据库历史不可覆盖：旧 revision 与旧 item_version 仍在，被移除部件有 VOIDED 新版本
  const voided = (await t.pool.query(`SELECT count(*)::int n FROM work_item_version WHERE fact_status = 'VOIDED'`)).rows[0].n
  assert.equal(voided, 1)
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM work_record_revision WHERE work_record_id = $1`, [rid])).rows[0].n, 2)
})

test('我方质量问题返工（PRD §9：独立对象、关联原部件、不增加板块数、核实留痕）', async () => {
  const owner = await t.login('mock-owner')
  const painter = await t.login('mock-painter')

  const rec = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'rw-base-0001', storeId: IDS.s1,
      vehicle: { licensePlate: '沪J66666' }, completedDate: '2026-12-10',
      partIds: [t.parts['p-01'], t.parts['p-02']]
    }
  })
  const rid = rec.json.data.id
  const rwPhoto = await t.uploadPhoto(painter.accessToken, IDS.s1)

  // 选择不属于原记录的部件 → 422 PART_NOT_IN_ORIGINAL_RECORD
  const badPart = await t.call('POST', `/v1/work-records/${rid}/reworks`, {
    token: painter.accessToken,
    body: { originalPartIds: [t.parts['p-11']], reason: '流挂返工' }
  })
  assert.equal(badPart.status, 422)
  assert.equal(badPart.json.code, 'PART_NOT_IN_ORIGINAL_RECORD')

  // 正常登记返工（涉及原记录的 2 个部件 + 返工照片）
  const rw = await t.call('POST', `/v1/work-records/${rid}/reworks`, {
    token: painter.accessToken,
    body: { originalPartIds: [t.parts['p-01'], t.parts['p-02']], reworkDate: '2026-12-11', reason: '前杠有尘点重新抛喷', photoIds: [rwPhoto] }
  })
  assert.equal(rw.status, 201)
  assert.equal(rw.json.data.addedPanelCount, '0.000000')
  assert.equal(rw.json.data.parts.length, 2)
  const reworkId = rw.json.data.reworkId

  // 首页板块数仍为原记录的 2.000000（返工绝不重复计板块）
  const dash = await t.call('GET', '/v1/dashboard?month=2026-12', { token: owner.accessToken })
  assert.equal(dash.json.data.formalPanelTotal, '2.000000')

  // 老板核实返工 → VERIFIED；重复核实被拒 409
  const ver = await t.call('POST', `/v1/reworks/${reworkId}/verify`, {
    token: owner.accessToken, body: { action: 'VERIFY', comment: '确认属于我方质量返工' }
  })
  assert.equal(ver.status, 200)
  assert.equal(ver.json.data.verifyStatus, 'VERIFIED')
  assert.equal((await t.call('POST', `/v1/reworks/${reworkId}/verify`, {
    token: owner.accessToken, body: { action: 'CANCEL' }
  })).status, 409)

  // 同一原记录支持再次返工并核实为“转新业务”（PRD §9.3 / §9.4）
  const rw2 = await t.call('POST', `/v1/work-records/${rid}/reworks`, {
    token: painter.accessToken,
    body: { originalPartIds: [t.parts['p-01']], reason: '再次刮蹭' }
  })
  const conv = await t.call('POST', `/v1/reworks/${rw2.json.data.reworkId}/verify`, {
    token: owner.accessToken, body: { action: 'CONVERT_TO_NEW', comment: '属二次碰撞，按新业务登记' }
  })
  assert.equal(conv.status, 200)
  assert.equal(conv.json.data.verifyStatus, 'CONVERTED_TO_NEW')
  assert.equal(conv.json.data.requireNewWorkRecord, true)

  // 原记录详情与返工列表均保留完整记录
  const list = await t.call('GET', `/v1/reworks?workRecordId=${rid}`, { token: owner.accessToken })
  assert.equal(list.json.data.items.length, 2)
})
