// 第三阶段实测（真实 PostgreSQL 16.16 + 跨语言 G5/G6 对拍 + G7 门禁 SET-03 / MIG-10/11 故障注入）
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('path')
const { execFileSync } = require('child_process')
const { bootApi, IDS } = require('./helpers')
const engine = require('../src/engine/formalEngine')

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

test('G5 跨语言逐字节对拍：Node formalEngine.js ↔ 归档冻结 Python formal_engine.py（核心公式/FIFO/LIFO/U_R/X10/摘要）', () => {
  const archivePath = path.resolve(__dirname, '..', '..', '钣喷通_G6关闭_G7启动_终极交付.zip')
  const cases = [
    { R0: '100.00', S0: '60.00', R: '100.00', S: '80.00' },   // 正常追回 E=20, P=20, N=0
    { R0: '100.00', S0: '60.00', R: '100.00', S: '115.00' },  // 超额结清 E=40, P=0, N=15
    { R0: '50.00',  S0: '80.00', R: '70.00',  S: '90.00' },   // 期初多结 + 施工增 + 结算增
    { R0: '120.50', S0: '90.25', R: '105.75', S: '75.00' },   // 施工减 W + 结算减 C
    { R0: '0.00',   S0: '0.00',  R: '33.34',  S: '12.11' },   // 零基线
    { R0: '99999.99', S0: '12345.67', R: '100000.01', S: '88888.88' }
  ]

  const pyScript = `
import zipfile, io, json, sys, types
with zipfile.ZipFile(sys.argv[1]) as z:
    z2b = z.read('钣喷通_G6关闭_G7启动_终极交付/历史归档_原样未脱敏/钣喷通_G5G6核心完整大包_20261210_212937.zip')
    with zipfile.ZipFile(io.BytesIO(z2b)) as z2:
        src = z2.read('钣喷通_G5G6核心完整大包_20261210_212937/11_G5核心代码_历史原样/engine/formal_engine.py').decode('utf-8')
mod = types.ModuleType('formal_engine')
exec(compile(src, 'formal_engine.py', 'exec'), mod.__dict__)
cases = json.loads(sys.argv[2])
out = {
  'evals': [mod.evaluate({'schema_version': mod.INPUT_SCHEMA_VERSION, 'calculation_rule_version': mod.RULE_VERSION, 'quantities': q}) for q in cases],
  'fifo': mod.allocate_fifo('4.00', [{'id':'b','created_order':2,'capacity':'2.00'},{'id':'a','created_order':1,'capacity':'2.50'}]),
  'lifo': mod.rollback_lifo({'a':'2.50','b':'1.50'}, '2.00', ['a','b']),
  'ur_ok': mod.calculate_u_r('100.00', ['40.00','35.00']),
  'ur_bad': mod.calculate_u_r('100.00', ['60.00','50.00']),
  'x10': mod.convert_x10({'R0':'10.00','S0':'6.00','R':'10.00','S':'8.00','E_current':'2.00'}, 'conv-001'),
  'x10_post': mod.post_conversion_x10({'R0':'10.00','S0':'8.00','R':'10.00','S':'9.50','E_inh_history':'2.00','new_real_settlement':'1.50'})
}
print(json.dumps(out, ensure_ascii=False))
`
  const pyOut = JSON.parse(execFileSync('python', ['-c', pyScript, archivePath, JSON.stringify(cases)], { encoding: 'utf8' }))

  for (let i = 0; i < cases.length; i++) {
    const jsEval = engine.evaluate({
      schema_version: engine.INPUT_SCHEMA_VERSION,
      calculation_rule_version: engine.RULE_VERSION,
      quantities: cases[i]
    })
    assert.deepEqual(jsEval.calculation, pyOut.evals[i].calculation)
    assert.equal(jsEval.input_fingerprint, pyOut.evals[i].input_fingerprint)
    assert.equal(jsEval.canonical_result_sha256, pyOut.evals[i].canonical_result_sha256)
  }

  assert.deepEqual(
    engine.allocateFifo('4.00', [{ id: 'b', created_order: 2, capacity: '2.00' }, { id: 'a', created_order: 1, capacity: '2.50' }]).allocation,
    pyOut.fifo
  )
  assert.deepEqual(engine.rollbackLifo({ a: '2.50', b: '1.50' }, '2.00', ['a', 'b']), pyOut.lifo)
  assert.deepEqual(engine.calculateUR('100.00', ['40.00', '35.00']), pyOut.ur_ok)
  assert.deepEqual(engine.calculateUR('100.00', ['60.00', '50.00']), pyOut.ur_bad)
  assert.deepEqual(engine.convertX10({ R0: '10.00', S0: '6.00', R: '10.00', S: '8.00', E_current: '2.00' }, 'conv-001'), pyOut.x10)
  assert.deepEqual(engine.postConversionX10({ R0: '10.00', S0: '8.00', R: '10.00', S: '9.50', E_inh_history: '2.00', new_real_settlement: '1.50' }), pyOut.x10_post)
})

test('对账全流程 + G6 双摘要链 + SET-03 结算变更触发 LIFO 回退 + 漆工 403 彻底隔离', async () => {
  // 1. 权限红线：漆工读/建对账一律 403
  assert.equal((await api.call('GET', `/v1/stores/${IDS.s1}/reconciliations`, { token: painter.accessToken })).status, 403)
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations`, {
    token: painter.accessToken, body: { scopeLevel: 2, workMonths: ['2026-12'] }
  })).status, 403)

  // 2. 构造真实上游数据：登记 10.00 板块施工（5 张记录各 2.00）并正式发布月度清单 V1（R=10.000000）
  for (let i = 1; i <= 5; i++) {
    const wr = await api.call('POST', '/v1/work-records', {
      token: painter.accessToken,
      body: {
        idempotencyKey: `s3-rec-${i}`,
        storeId: IDS.s1,
        vehicle: { licensePlate: `京C3000${i}` },
        completedDate: '2026-12-10',
        partIds: [api.parts['p-01'], api.parts['p-02']] // 1.0 + 1.0 = 2.0
      }
    })
    assert.equal(wr.status, 201)
  }
  const pubMf = await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 0, reason: '12月清单发布' }
  })
  assert.equal(pubMf.status, 201)
  assert.equal(pubMf.json.data.totalQty, '10.000000')

  // 3. 录入 4S 首版结算 S=6.000000
  const sInit = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: sales.accessToken, body: { period: '2026-12', relationType: 'INITIAL', totalQty: '6' }
  })
  assert.equal(sInit.status, 201)

  // 4. 老板创建对账范围（R0=10.00, S0=6.00）并录入 2 个差异叶子（L1=2.50, L2=2.00）
  const sc = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations`, {
    token: owner.accessToken,
    body: { scopeLevel: 2, workMonths: ['2026-12'], title: '2026-12 门店对账' }
  })
  assert.equal(sc.status, 201)
  const scopeId = sc.json.data.scopeId
  assert.deepEqual(sc.json.data.baseline, { R0: '10.00', S0: '6.00' })

  const l1 = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${scopeId}/discrepancies`, {
    token: sales.accessToken, body: { title: '前保险杠未结', capacityQty: '2.50', createdOrder: 1 }
  })
  const l2 = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${scopeId}/discrepancies`, {
    token: sales.accessToken, body: { title: '引擎盖未结', capacityQty: '2.00', createdOrder: 2 }
  })
  assert.equal(l1.status, 201)
  assert.equal(l2.status, 201)

  // 5. 业务员无权发布快照（403）；老板发布 G6 快照 V1（FIFO 分配：L1=2.50, L2=1.50）
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${scopeId}/publish`, {
    token: sales.accessToken, body: { expectedRowVersion: 1 }
  })).status, 403)

  const snap1 = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${scopeId}/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 1, reason: '首版对账快照' }
  })
  assert.equal(snap1.status, 201)
  assert.equal(snap1.json.data.snapshotVersion, 1)
  assert.equal(snap1.json.data.previousHash, null)
  assert.equal(snap1.json.data.metrics.E_current, '0.00')
  assert.equal(snap1.json.data.metrics.P, '4.00')
  assert.equal(snap1.json.data.algorithmVersion, 'FIFO-V1')
  const a1 = Object.fromEntries(snap1.json.data.leafAllocations.map((x) => [x.leaf_id, x.qty]))
  assert.equal(a1[l1.json.data.leafId], '2.50')
  assert.equal(a1[l2.json.data.leafId], '1.50')

  // 6. SET-03：4S 店增量补结 +2.00（S: 6 -> 8）→ 追回 E_current=2.00，少结 P 从 4.00 缩减至 2.00
  const sInc = await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: sales.accessToken,
    body: { period: '2026-12', relationType: 'INCREMENT', sourceKey: 'SET03-INC-01', totalQty: '2.00' }
  })
  assert.equal(sInc.status, 201)

  // 陈旧 rowVersion=1 必须 CAS 拒绝 409
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${scopeId}/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 1 }
  })).status, 409)

  // 正确 rowVersion=2 发布 V2 → 严格 LIFO 回退（先回退 L2 全部 1.50，再回退 L1 0.50 → L1=2.00, L2=0.00）
  const snap2 = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${scopeId}/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 2, reason: 'SET-03 补结重算' }
  })
  assert.equal(snap2.status, 201)
  assert.equal(snap2.json.data.snapshotVersion, 2)
  assert.equal(snap2.json.data.previousHash, snap1.json.data.envelopeHash) // 哈希链连续！
  assert.equal(snap2.json.data.metrics.E_current, '2.00')
  assert.equal(snap2.json.data.metrics.P, '2.00')
  assert.equal(snap2.json.data.algorithmVersion, 'LIFO-ROLLBACK-V1')
  const a2 = Object.fromEntries(snap2.json.data.leafAllocations.map((x) => [x.leaf_id, x.qty]))
  assert.equal(a2[l1.json.data.leafId], '2.00')
  assert.equal(a2[l2.json.data.leafId], '0.00')

  // 7. 触发 PostgreSQL bpt.g6_verify_snapshot_chain 链式全量回放校验 → PASS
  const verify = await api.call('GET', `/v1/stores/${IDS.s1}/reconciliations/${scopeId}/verify-chain`, { token: owner.accessToken })
  assert.equal(verify.status, 200)
  assert.equal(verify.json.data.status, 'PASS')
  assert.equal(verify.json.data.records, '2')
  assert.equal(verify.json.data.last_envelope_hash, snap2.json.data.envelopeHash)

  // 8. 数据库层验证 g6_snapshot_hash_record 不可篡改（P4808 G6_SNAPSHOT_IMMUTABLE）
  await assert.rejects(
    () => api.pool.query(`UPDATE g6_snapshot_hash_record SET snapshot_version = 99 WHERE snapshot_id = $1`, [snap1.json.data.snapshotId]),
    (e) => e.code === 'P4808'
  )

  // 9. 消息隔离：漆工看不到 reconciliation.published
  const pMsgs = (await api.call('GET', '/v1/messages', { token: painter.accessToken })).json.data.items
  assert.equal(pMsgs.filter((m) => m.topic === 'reconciliation.published').length, 0)
})

test('PRD §13.9 区间拆月守恒 + 余额池迁移 + MIG-10/11 发布/迁移中途故障注入整事务回滚', async () => {
  // 创建累计区间范围（scopeLevel=1, R0=100.00, S0=80.00）
  const sc = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations`, {
    token: owner.accessToken,
    body: { scopeLevel: 1, workMonths: ['2026-10', '2026-11'], R0: '100.00', S0: '80.00', title: '10-11月累计区间' }
  })
  assert.equal(sc.status, 201)
  const intervalId = sc.json.data.scopeId

  // 超额拆月（60 + 50 = 110 > 100）→ 严禁负写 U_R，必须返回 422 BALANCE_CONSERVATION_FAILED
  const badSplit = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${intervalId}/split`, {
    token: owner.accessToken,
    body: { months: [{ workMonth: '2026-10', R0: '60', S0: '40' }, { workMonth: '2026-11', R0: '50', S0: '40' }] }
  })
  assert.equal(badSplit.status, 422)
  assert.equal(badSplit.json.code, 'BALANCE_CONSERVATION_FAILED')

  // 正常拆月：10月(R0=40,S0=30) + 11月(R0=35,S0=30) + U_S_base=10 → U_R=25.00, A_S_base=10.00
  const okSplit = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${intervalId}/split`, {
    token: owner.accessToken,
    body: {
      months: [{ workMonth: '2026-10', R0: '40', S0: '30' }, { workMonth: '2026-11', R0: '35', S0: '30' }],
      U_S_base: '10',
      reason: '取得10/11月明细清单拆分'
    }
  })
  assert.equal(okSplit.status, 201)
  assert.equal(okSplit.json.data.parentStatus, 'RETIRED_CURRENT')
  assert.equal(okSplit.json.data.U_R, '25.00')
  assert.equal(okSplit.json.data.U_S_base, '10.00')
  assert.equal(okSplit.json.data.A_S_base, '10.00')
  const octScopeId = okSplit.json.data.children[0].scopeId

  // 父级退出当前统计后只读，试图直接发布必须 409 SCOPE_RETIRED
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${intervalId}/publish`, {
    token: owner.accessToken, body: {}
  })).status, 409)

  // MIG-10 故障注入：在 balance_pool_version 迁移写 audit_log 时注入故障 → 验证整事务回滚，无半成品！
  await api.pool.query(`
    CREATE OR REPLACE FUNCTION bpt.test_mig_boom() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.action = 'BALANCE_POOL_MIGRATE' THEN RAISE EXCEPTION 'MIG-10 injected failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER trg_test_mig_boom BEFORE INSERT ON bpt.audit_log FOR EACH ROW EXECUTE FUNCTION bpt.test_mig_boom();
  `)
  try {
    const failedMig = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${intervalId}/pools/migrate`, {
      token: owner.accessToken,
      body: { poolType: 'U_R', targetScopeId: octScopeId, qty: '10.00', reason: 'MIG-10 故障注入测试' }
    })
    assert.equal(failedMig.status, 500)
    // 验证余额池仍只有 V1（25.00），migration_event 为 0，目标月 R0 仍为 40.00！
    const poolCnt = (await api.pool.query(`SELECT count(*)::int n FROM balance_pool_version WHERE owner_scope_id = $1 AND pool_type = 'U_R'`, [intervalId])).rows[0].n
    assert.equal(poolCnt, 1)
    assert.equal((await api.pool.query(`SELECT count(*)::int n FROM balance_migration_event`)).rows[0].n, 0)
  } finally {
    await api.pool.query(`DROP TRIGGER IF EXISTS trg_test_mig_boom ON bpt.audit_log; DROP FUNCTION IF EXISTS bpt.test_mig_boom();`)
  }

  // 故障解除后重试迁移 10.00 → 成功！U_R 剩余 15.00、已迁移 10.00；10月 R0 升至 50.00
  const mig = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${intervalId}/pools/migrate`, {
    token: owner.accessToken,
    body: { poolType: 'U_R', targetScopeId: octScopeId, qty: '10.00', reason: '补充10月签收单归属' }
  })
  assert.equal(mig.status, 201)
  assert.equal(mig.json.data.remainQty, '15.00')
  assert.equal(mig.json.data.movedQty, '10.00')
  assert.equal(mig.json.data.targetR0, '50.00')

  // 超额迁移（20.00 > 15.00）被拒 422
  assert.equal((await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${intervalId}/pools/migrate`, {
    token: owner.accessToken,
    body: { poolType: 'U_R', targetScopeId: octScopeId, qty: '20.00', reason: '超额尝试' }
  })).status, 422)

  // MIG-11 故障注入：对账快照发布在写 outbox_event 时注入故障 → 验证 G6 快照表与 run 表整体回滚！
  await api.pool.query(`
    CREATE OR REPLACE FUNCTION bpt.test_pub_boom() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.topic = 'reconciliation.published' THEN RAISE EXCEPTION 'MIG-11 injected failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER trg_test_pub_boom BEFORE INSERT ON bpt.outbox_event FOR EACH ROW EXECUTE FUNCTION bpt.test_pub_boom();
  `)
  try {
    const failedPub = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${octScopeId}/publish`, {
      token: owner.accessToken, body: { expectedRowVersion: 1 }
    })
    assert.equal(failedPub.status, 500)
    assert.equal((await api.pool.query(`SELECT count(*)::int n FROM g6_snapshot_hash_record WHERE publication_object_id = $1`, [octScopeId])).rows[0].n, 0)
    assert.equal((await api.pool.query(`SELECT count(*)::int n FROM reconciliation_snapshot WHERE scope_id = $1`, [octScopeId])).rows[0].n, 0)
  } finally {
    await api.pool.query(`DROP TRIGGER IF EXISTS trg_test_pub_boom ON bpt.outbox_event; DROP FUNCTION IF EXISTS bpt.test_pub_boom();`)
  }

  // 故障解除后重试发布 → 正常发布 V1 且链校验 PASS
  const okPub = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${octScopeId}/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 1 }
  })
  assert.equal(okPub.status, 201)
  assert.equal(okPub.json.data.snapshotVersion, 1)
})

test('PRD §13.8 / G5 X10 月度转累计区间：原子幂等、E_inh_history 独立继承不重计 E_current', async () => {
  // 建 12 月范围（R0=10, S0=6），发布 R=10 清单、S=8 结算 → 发布月度快照产生 E_current=2.00, P=2.00
  for (let i = 1; i <= 5; i++) {
    await api.call('POST', '/v1/work-records', {
      token: painter.accessToken,
      body: {
        idempotencyKey: `x10-rec-${i}`, storeId: IDS.s1,
        vehicle: { licensePlate: `京D4000${i}` }, completedDate: '2026-12-10',
        partIds: [api.parts['p-01'], api.parts['p-02']]
      }
    })
  }
  await api.call('POST', `/v1/stores/${IDS.s1}/manifests/2026-12/publish`, { token: owner.accessToken, body: { expectedRowVersion: 0 } })
  await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, { token: sales.accessToken, body: { period: '2026-12', relationType: 'INITIAL', totalQty: '8' } })

  const mScope = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations`, {
    token: owner.accessToken, body: { scopeLevel: 2, workMonths: ['2026-12'], R0: '10.00', S0: '6.00' }
  })
  const mScopeId = mScope.json.data.scopeId
  const mSnap = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${mScopeId}/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 1 }
  })
  assert.equal(mSnap.json.data.metrics.E_current, '2.00')
  assert.equal(mSnap.json.data.metrics.P, '2.00')

  // 执行 X10 月度转累计区间
  const conv1 = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/convert-to-interval`, {
    token: owner.accessToken,
    body: { conversionEventId: 'conv-x10-2026-dec-001', sourceScopeIds: [mScopeId], title: '2026-12转累计区间' }
  })
  assert.equal(conv1.status, 201)
  assert.equal(conv1.json.data.idempotentReplay, false)
  assert.equal(conv1.json.data.E_current, '0.00')          // 转换本身不产生当前追回
  assert.equal(conv1.json.data.E_inh_history, '2.00')      // 历史追回只读继承
  assert.equal(conv1.json.data.E_perf_cumulative, '2.00')  // 累计绩效展示口径

  // 同一 conversionEventId 重复提交 → 幂等返回首次结果，绝不重复累计！
  const conv2 = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/convert-to-interval`, {
    token: owner.accessToken,
    body: { conversionEventId: 'conv-x10-2026-dec-001', sourceScopeIds: [mScopeId] }
  })
  assert.equal(conv2.status, 201)
  assert.equal(conv2.json.data.idempotentReplay, true)
  assert.equal(conv2.json.data.targetScopeId, conv1.json.data.targetScopeId)
  assert.equal(conv2.json.data.E_inh_history, '2.00')

  // 新区间再补结 +1.50（S: 8 -> 9.50）后发布快照 → E_current=1.50, E_inh_history=2.00, E_perf_cumulative=3.50，链校验 PASS
  await api.call('POST', `/v1/stores/${IDS.s1}/settlements`, {
    token: sales.accessToken,
    body: { period: '2026-12', relationType: 'INCREMENT', sourceKey: 'X10-POST-INC', totalQty: '1.50' }
  })
  const ivSnap = await api.call('POST', `/v1/stores/${IDS.s1}/reconciliations/${conv1.json.data.targetScopeId}/publish`, {
    token: owner.accessToken, body: { expectedRowVersion: 1 }
  })
  assert.equal(ivSnap.status, 201)
  assert.equal(ivSnap.json.data.metrics.E_current, '1.50')
  assert.equal(ivSnap.json.data.metrics.E_inh_history, '2.00')
  assert.equal(ivSnap.json.data.metrics.E_perf_cumulative, '3.50')
  const ver = await api.call('GET', `/v1/stores/${IDS.s1}/reconciliations/${conv1.json.data.targetScopeId}/verify-chain`, { token: owner.accessToken })
  assert.equal(ver.json.data.status, 'PASS')
})
