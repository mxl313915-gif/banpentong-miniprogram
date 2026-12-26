// 第一阶段第1批（门店管理 / 合同规则版本与回溯截断 / 待定补算CAS / 超期3天补录与审批 / 短时签名照片 / 首页与消息）
const test = require('node:test')
const assert = require('node:assert/strict')
const { bootApi, IDS } = require('./helpers')

let t
test.before(async () => { t = await bootApi() }) // now = 2026-12-11
test.after(async () => { await t.close() })
test.beforeEach(async () => { await t.resetData() })

test('门店管理：仅老板可新建/编辑门店；漆工被拒 403；新门店自动授权老板并写审计', async () => {
  const painter = await t.login('mock-painter')
  const owner = await t.login('mock-owner')

  assert.equal((await t.call('POST', '/v1/stores', { token: painter.accessToken, body: { name: '非法店' } })).status, 403)

  const created = await t.call('POST', '/v1/stores', {
    token: owner.accessToken,
    body: { name: '试点奔驰4S店', brand: '梅赛德斯-奔驰', address: '浦东新区88号', cooperationMode: 'BIG_PACKAGE', businessOwner: '张经理' }
  })
  assert.equal(created.status, 201)
  const sid = created.json.data.storeId
  assert.equal(created.json.data.brand, '梅赛德斯-奔驰')

  const patched = await t.call('PATCH', `/v1/stores/${sid}`, {
    token: owner.accessToken,
    body: { address: '浦东新区99号', reason: '门牌号更正' }
  })
  assert.equal(patched.status, 200)
  assert.equal(patched.json.data.address, '浦东新区99号')
  assert.equal((await t.pool.query(`SELECT count(*)::int n FROM audit_log WHERE object_id = $1`, [sid])).rows[0].n, 2)
  // 清理新店以免影响后续测试种子预期
  await t.pool.query('DELETE FROM permission_grant WHERE store_id = $1', [sid])
  await t.pool.query('DELETE FROM store WHERE store_id = $1', [sid])
})

test('合同规则发布 + 回溯截断（PRD §6.5）+ 历史记录不自动重算 + 规则不一致标记', async () => {
  const painter = await t.login('mock-painter')
  const owner = await t.login('mock-owner')

  // 1) 漆工在 S1 用 V1 规则（p-01=1.000000）先提交一条正常记录（completedDate=2026-12-10）
  const r1 = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 's1-rule-retro-0001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '沪A10001' },
      completedDate: '2026-12-10',
      partIds: [t.parts['p-01']]
    }
  })
  assert.equal(r1.status, 201)
  assert.equal(r1.json.data.panelCount, '1.000000')

  // 2) 漆工不能发合同规则（403）
  assert.equal((await t.call('POST', `/v1/stores/${IDS.s1}/contract-rules`, {
    token: painter.accessToken,
    body: { validFrom: '2026-12-01', changeReason: '越权', mappings: [{ partId: t.parts['p-01'], panelCount: '1.5' }] }
  })).status, 403)

  // 3) 老板不勾选回溯截断时，重叠日期被拒绝 409
  const overlap = await t.call('POST', `/v1/stores/${IDS.s1}/contract-rules`, {
    token: owner.accessToken,
    body: { validFrom: '2026-12-01', changeReason: '涨价', allowRetroactiveTruncate: false, mappings: [{ partId: t.parts['p-01'], panelCount: '1.5' }] }
  })
  assert.equal(overlap.status, 409)
  assert.equal(overlap.json.code, 'RULE_DATE_OVERLAP')

  // 4) 老板勾选回溯截断（从 2026-12-01 起 p-01 改为 1.500000）：旧版本自动截断至 [2026-01-01, 2026-12-01)
  const pub = await t.call('POST', `/v1/stores/${IDS.s1}/contract-rules`, {
    token: owner.accessToken,
    body: {
      validFrom: '2026-12-01',
      changeReason: '12月新协议调价',
      allowRetroactiveTruncate: true,
      mappings: [{ partId: t.parts['p-01'], panelCount: '1.5', isSpecial: false }]
    }
  })
  assert.equal(pub.status, 201)
  assert.equal(pub.json.data.versionNo, 2)
  assert.equal(pub.json.data.truncatedVersionIds.length, 1)
  assert.equal(pub.json.data.affectedCalculatedCount, 1)

  // 5) 历史记录 r1 不自动重算（仍为 1.000000），但详情页标记 ruleMismatch=true 提醒老板（PRD §6.5/§6.6）
  const detail = await t.call('GET', `/v1/work-records/${r1.json.data.id}`, { token: owner.accessToken })
  assert.equal(detail.json.data.panelCount, '1.000000')
  assert.equal(detail.json.data.ruleMismatch, true)

  // 6) 新提交（2026-12-10）命中新版本 V2（1.500000）
  const r2 = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 's1-rule-retro-0002',
      storeId: IDS.s1,
      vehicle: { licensePlate: '沪A10002' },
      completedDate: '2026-12-10',
      partIds: [t.parts['p-01']]
    }
  })
  assert.equal(r2.json.data.panelCount, '1.500000')
})

test('待定记录补算（CAS + 不可变新版本链）', async () => {
  const painter = await t.login('mock-painter')
  const owner = await t.login('mock-owner')

  // 1) 在 S2（2026 无有效规则）登记事实 → PENDING_RULE，panelCount=null
  const rec = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 's2-pending-0001',
      storeId: IDS.s2,
      vehicle: { licensePlate: '沪D22222' },
      completedDate: '2026-12-10',
      partIds: [t.parts['p-01'], t.parts['p-02']]
    }
  })
  assert.equal(rec.status, 201)
  assert.equal(rec.json.data.status, 'PENDING_RULE')
  assert.equal(rec.json.data.panelCount, null)

  // 2) 未录入规则前点补算 → 422 NO_NEW_EFFECTIVE_RULE
  const noRule = await t.call('POST', `/v1/work-records/${rec.json.data.id}/recalculate-pending`, {
    token: owner.accessToken, body: { expectedRowVersion: 1 }
  })
  assert.equal(noRule.status, 422)
  assert.equal(noRule.json.code, 'NO_NEW_EFFECTIVE_RULE')

  // 3) 老板为 S2 补录 2026-01-01 至 2027-01-01 合同规则（与 2027 版本紧邻不重叠）
  const pub = await t.call('POST', `/v1/stores/${IDS.s2}/contract-rules`, {
    token: owner.accessToken,
    body: {
      validFrom: '2026-01-01',
      validTo: '2027-01-01',
      changeReason: '补录2026年大包合同',
      mappings: [
        { partId: t.parts['p-01'], panelCount: '1.25' },
        { partId: t.parts['p-02'], panelCount: '0.75' }
      ]
    }
  })
  assert.equal(pub.status, 201)
  assert.equal(pub.json.data.pendingRecordCount, 1)

  // 4) 过期 expectedRowVersion 被 CAS 拒绝 409
  const stale = await t.call('POST', `/v1/work-records/${rec.json.data.id}/recalculate-pending`, {
    token: owner.accessToken, body: { expectedRowVersion: 99 }
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.json.code, 'VERSION_CONFLICT')

  // 5) 正确 expectedRowVersion=1 补算成功：追加 V2，保留 V1，板块数精确 2.000000
  const ok = await t.call('POST', `/v1/work-records/${rec.json.data.id}/recalculate-pending`, {
    token: owner.accessToken, body: { expectedRowVersion: 1 }
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.data.status, 'CALCULATED')
  assert.equal(ok.json.data.panelCount, '2.000000')
  assert.equal(ok.json.data.versionNo, 2)
  assert.equal(ok.json.data.rowVersion, 2)
  assert.equal(ok.json.data.revisions.length, 2)
  assert.equal(ok.json.data.revisions[0].revisionReason, 'PENDING_RULE_RECALC')
  // 库中 V1 不可变历史完好保留
  const revs = (await t.pool.query('SELECT version_no, calc_status, panel_total::text FROM work_record_revision WHERE work_record_id = $1 ORDER BY version_no', [rec.json.data.id])).rows
  assert.equal(revs.length, 2)
  assert.equal(revs[0].calc_status, 'PENDING_RULE')
  assert.equal(revs[1].calc_status, 'CALCULATED')
})

test('超期补录 3 天自然日边界（PRD §8.1/§8.2）+ 老板审批与防自审', async () => {
  const painter = await t.login('mock-painter')
  const owner = await t.login('mock-owner')

  // today = 2026-12-11：12-09/10/11 为期限内（diff=2/1/0），无需补录原因
  const inWin = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: { idempotencyKey: 'bf-in-window-001', storeId: IDS.s1, vehicle: { licensePlate: '沪E11111' }, completedDate: '2026-12-09', partIds: [t.parts['p-01']] }
  })
  assert.equal(inWin.status, 201)
  assert.equal(inWin.json.data.isBackfill, false)
  assert.equal(inWin.json.data.backfillStatus, 'NONE')

  // 2026-12-08（diff=3）属于超期补录，无补录原因被拒 422 BACKFILL_REASON_REQUIRED
  const needReason = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: { idempotencyKey: 'bf-over-0001', storeId: IDS.s1, vehicle: { licensePlate: '沪E22222' }, completedDate: '2026-12-08', partIds: [t.parts['p-01']] }
  })
  assert.equal(needReason.status, 422)
  assert.equal(needReason.json.code, 'BACKFILL_REASON_REQUIRED')

  // 填原因后提交成功 → PENDING_APPROVAL + 生成 approval 单
  const submitted = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'bf-over-0001',
      storeId: IDS.s1,
      vehicle: { licensePlate: '沪E22222' },
      completedDate: '2026-12-08',
      backfillReason: '门店停电次日补录',
      partIds: [t.parts['p-01']]
    }
  })
  assert.equal(submitted.status, 201)
  assert.equal(submitted.json.data.isBackfill, true)
  assert.equal(submitted.json.data.backfillStatus, 'PENDING_APPROVAL')
  const approvalId = submitted.json.data.approvalId
  assert.ok(approvalId)

  // 待审期间不计入首页正式板块数
  const dashBefore = await t.call('GET', '/v1/dashboard?month=2026-12', { token: owner.accessToken })
  assert.equal(dashBefore.json.data.pendingApprovals, 1)
  assert.equal(dashBefore.json.data.formalPanelTotal, '1.500000') // 仅含 inWin（V2 规则 1.5）

  // 老板审批列表可见该单，审批通过后版本升至 V2、计入首页板块数
  const apList = await t.call('GET', '/v1/approvals?status=PENDING', { token: owner.accessToken })
  assert.equal(apList.json.data.items.length, 1)
  const dec = await t.call('POST', `/v1/approvals/${approvalId}/decide`, {
    token: owner.accessToken, body: { decision: 'APPROVED', comment: '核实属实' }
  })
  assert.equal(dec.status, 200)
  assert.equal(dec.json.data.versionNo, 2)

  // 重复审批被拒 409
  assert.equal((await t.call('POST', `/v1/approvals/${approvalId}/decide`, {
    token: owner.accessToken, body: { decision: 'REJECTED' }
  })).status, 409)

  // 老板本人提交超期补录 → 无理由自审被拒 422；带 OWNER_EXCEPTION 留痕可通过
  const selfSub = await t.call('POST', '/v1/work-records', {
    token: owner.accessToken,
    body: {
      idempotencyKey: 'bf-self-0001', storeId: IDS.s1, vehicle: { licensePlate: '沪E33333' },
      completedDate: '2026-12-07', backfillReason: '老板代录', partIds: [t.parts['p-01']]
    }
  })
  const selfApId = selfSub.json.data.approvalId
  const blocked = await t.call('POST', `/v1/approvals/${selfApId}/decide`, {
    token: owner.accessToken, body: { decision: 'APPROVED' }
  })
  assert.equal(blocked.status, 422)
  assert.equal(blocked.json.code, 'SELF_APPROVAL_REASON_REQUIRED')
  const allowed = await t.call('POST', `/v1/approvals/${selfApId}/decide`, {
    token: owner.accessToken, body: { decision: 'APPROVED', selfApprovalReasonCode: 'OWNER_EXCEPTION' }
  })
  assert.equal(allowed.status, 200)
})

test('短时签名照片 URL + 篡改拦截 + 消息中心四类筛选', async () => {
  const painter = await t.login('mock-painter')
  const owner = await t.login('mock-owner')

  // 上传照片并挂到工单
  const photoId = await t.uploadPhoto(painter.accessToken, IDS.s1)
  const rec = await t.call('POST', '/v1/work-records', {
    token: painter.accessToken,
    body: {
      idempotencyKey: 'photo-sig-0001', storeId: IDS.s1, vehicle: { licensePlate: '沪F99999' },
      completedDate: '2026-12-10', partIds: [t.parts['p-01']],
      specialPartPhotos: [{ partId: t.parts['p-01'], photoIds: [photoId] }]
    }
  })
  assert.equal(rec.status, 201)

  const detail = await t.call('GET', `/v1/work-records/${rec.json.data.id}`, { token: painter.accessToken })
  const signedUrl = detail.json.data.parts[0].photos[0].url
  assert.ok(signedUrl.includes('?exp=') && signedUrl.includes('&sig='))

  // 合法签名 URL 可直接读取图片字节
  const imgRes = await fetch(`${t.base}${signedUrl}`)
  assert.equal(imgRes.status, 200)
  assert.equal(imgRes.headers.get('content-type'), 'image/jpeg')

  // 篡改签名返回 403
  const tampered = await fetch(`${t.base}${signedUrl.slice(0, -1)}${signedUrl.endsWith('a') ? 'b' : 'a'}`)
  assert.equal(tampered.status, 403)

  // 消息中心可按分类查询
  const msgs = await t.call('GET', '/v1/messages?category=WORK', { token: owner.accessToken })
  assert.ok(msgs.json.data.items.length >= 1)
  assert.ok(msgs.json.data.items.every((m) => m.category === 'WORK'))
})
