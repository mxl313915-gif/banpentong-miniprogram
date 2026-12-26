#!/usr/bin/env node
// 本地演示数据一键灌入脚本（仅限开发联调，严禁用于生产）：npm.cmd run db:demo
// 通过调用本地真实后端 API（默认 http://127.0.0.1:3000）走完整业务链路：
// 施工登记（含特殊小件照片/无规则待定/超期补录待审）→ 质量返工 → 月度施工清单发布 →
// 4S 结算（首次+细化+增量）→ 对账范围 + 差异叶子 + G6 快照发布与链校验 → 脱敏导出留痕。

if (process.env.NODE_ENV === 'production') {
  console.error('[db:demo] 严禁在生产环境运行演示数据脚本！')
  process.exit(1)
}

const BASE = (process.env.DEMO_API_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '')
const S1 = '00000000-0000-7000-8000-000000000011'
const S2 = '00000000-0000-7000-8000-000000000012'
const MONTH = '2026-12'

// 真实最小有效 1x1 PNG 字节（便于微信开发者工具 <image> 正常预览）
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000000600022a1e2e1c0000000049454e44ae426082',
  'hex'
)

async function call(method, urlPath, { token, body, form } = {}) {
  const res = await fetch(`${BASE}${urlPath}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: form || (body ? JSON.stringify(body) : undefined)
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

async function login(code) {
  const r = await call('POST', '/v1/auth/wx-login', { body: { code } })
  if (r.status !== 200) throw new Error(`登录 ${code} 失败: ${JSON.stringify(r.json)}`)
  return r.json.data.accessToken
}

async function main() {
  const h = await call('GET', '/healthz')
  if (h.status !== 200 || !h.json.ok) {
    throw new Error(`后端未就绪（${BASE}/healthz），请先运行 npm.cmd run db:dev 与 npm.cmd start`)
  }

  const ownerTok = await login('mock-owner')
  const salesTok = await login('mock-salesperson')
  const painterTok = await login('mock-painter')

  // 获取全局部件目录映射（p-01 -> uuid）
  const partsRes = await call('GET', '/v1/parts', { token: ownerTok })
  const parts = Object.fromEntries(partsRes.json.data.items.map((p) => [p.code, p.id]))

  // 1. 上传一张真实 PNG 照片用于特殊小件演示
  const form = new FormData()
  form.append('file', new Blob([TINY_PNG], { type: 'image/png' }), 'demo-special.png')
  const up = await call('POST', `/v1/stores/${S1}/evidence-photos`, { token: painterTok, form })
  const photoId = up.json.data.photoId

  // 2. 写入全场景施工记录（幂等键防重复）
  const records = [
    {
      idempotencyKey: 'demo-202612-formal-01',
      storeId: S1,
      vehicle: { licensePlate: '京A88001' },
      completedDate: '2026-12-10',
      partIds: [parts['p-01'], parts['p-02'], parts['p-05']], // 前杠1 + 引擎盖1 + 左前门1 = 3.000000
      note: '演示数据：常规三件喷漆'
    },
    {
      idempotencyKey: 'demo-202612-special-02',
      storeId: S1,
      vehicle: { licensePlate: '京A88002' },
      completedDate: '2026-12-11',
      partIds: [parts['p-09'], parts['p-12']], // 后杠1 + 油箱盖(特殊小件)0.333334 = 1.333334
      specialPartPhotos: [{ partId: parts['p-12'], photoIds: [photoId] }],
      note: '演示数据：含特殊小件拍照证据'
    },
    {
      idempotencyKey: 'demo-202612-pending-rule-03',
      storeId: S1,
      vehicle: { licensePlate: '京A88003' },
      completedDate: '2026-12-11',
      partIds: [parts['p-14']], // 门把手在 S1 未映射 → PENDING_RULE
      note: '演示数据：无有效合同规则（待定板块）'
    },
    {
      idempotencyKey: 'demo-202612-backfill-04',
      storeId: S1,
      vehicle: { licensePlate: '京A88004' },
      completedDate: '2026-12-01', // 超 3 天自然日 → 待老板审批
      backfillReason: '演示超期补录：现场工单补交待老板审批',
      partIds: [parts['p-10']]
    },
    {
      idempotencyKey: 'demo-202612-s2-norule-05',
      storeId: S2,
      vehicle: { licensePlate: '京B66001' },
      completedDate: '2026-12-11',
      partIds: [parts['p-01'], parts['p-05']], // S2 规则 2027 才生效 → PENDING_RULE
      note: '演示数据：新签门店规则未生效前允许登记事实'
    }
  ]

  let firstRecordId = null
  const existingRecs = await call('GET', `/v1/work-records?storeId=${S1}&month=${MONTH}&pageSize=50`, { token: ownerTok })
  const existingPlates = new Set((existingRecs.json.data && existingRecs.json.data.items || []).map((x) => x.vehicle && x.vehicle.licensePlate))
  for (const rec of records) {
    if (rec.storeId === S1 && existingPlates.has(rec.vehicle.licensePlate)) {
      const found = existingRecs.json.data.items.find((x) => x.vehicle && x.vehicle.licensePlate === rec.vehicle.licensePlate)
      if (!firstRecordId && found) firstRecordId = found.id
      continue
    }
    const r = await call('POST', '/v1/work-records', { token: painterTok, body: rec })
    if (r.status !== 201 && r.status !== 200 && r.status !== 409) {
      throw new Error(`写入演示工单 ${rec.idempotencyKey} 失败 (${r.status}): ${JSON.stringify(r.json)}`)
    }
    if (!firstRecordId && r.json.data) firstRecordId = r.json.data.id
  }

  // 3. 质量返工演示（若该记录尚无返工则创建 2 条：1 条已核实 + 1 条待老板核实）
  if (firstRecordId) {
    const existingRw = await call('GET', `/v1/reworks?workRecordId=${firstRecordId}`, { token: ownerTok })
    if (!existingRw.json.data.items.length) {
      const rw1 = await call('POST', `/v1/work-records/${firstRecordId}/reworks`, {
        token: painterTok,
        body: { originalPartIds: [parts['p-01']], reworkDate: '2026-12-11', reason: '演示已核实返工：前杠轻微流挂重喷（不计板块）' }
      })
      if (rw1.status === 201) {
        await call('POST', `/v1/reworks/${rw1.json.data.reworkId}/verify`, {
          token: ownerTok, body: { action: 'VERIFY', comment: '现场核实属实' }
        })
      }
      await call('POST', `/v1/work-records/${firstRecordId}/reworks`, {
        token: painterTok,
        body: { originalPartIds: [parts['p-02']], reworkDate: '2026-12-12', reason: '演示待核实返工：引擎盖局部橘皮' }
      })
    }
  }

  // 4. 发布 2026-12 月度施工清单（若当前预览 R 与已发布版本不一致则自动发布新版本）
  const mfPrev = await call('GET', `/v1/stores/${S1}/manifests/${MONTH}/preview`, { token: ownerTok })
  const mfCur = await call('GET', `/v1/stores/${S1}/manifests/${MONTH}`, { token: ownerTok })
  let manifestTotalR = mfPrev.json.data.formalTotalQty
  if (!mfCur.json.data.published) {
    const pub = await call('POST', `/v1/stores/${S1}/manifests/${MONTH}/publish`, {
      token: ownerTok, body: { expectedRowVersion: 0, reason: '演示：发布 2026-12 正式施工清单 V1' }
    })
    manifestTotalR = pub.json.data.totalQty
  } else if (mfCur.json.data.current.totalQty !== manifestTotalR && mfCur.json.data.current.closeStatus !== 'CLOSED') {
    const pub = await call('POST', `/v1/stores/${S1}/manifests/${MONTH}/publish`, {
      token: ownerTok, body: { expectedRowVersion: mfCur.json.data.rowVersion, reason: '演示：补入演示车辆并修订清单版本' }
    })
    manifestTotalR = pub.json.data.totalQty
  }

  // 5. 录入 4S 店结算版本链（首次 6.00 → 明细细化 2.50[余 3.50 守恒] → 增量补充 +1.50 = 7.50）
  const stCur = await call('GET', `/v1/stores/${S1}/settlements?period=${MONTH}`, { token: ownerTok })
  if (!stCur.json.data.versions.length) {
    const sInit = await call('POST', `/v1/stores/${S1}/settlements`, {
      token: salesTok,
      body: { period: MONTH, relationType: 'INITIAL', totalQty: '6.00', note: '演示：4S 店首版月结总量 6 板块' }
    })
    await call('POST', `/v1/stores/${S1}/settlements`, {
      token: salesTok,
      body: {
        period: MONTH,
        workMonth: MONTH,
        relationType: 'REFINEMENT',
        replacesVersionId: sInit.json.data.settlementVersionId,
        lines: [{ dimensions: { plate: '京A88001' }, qty: '2.50' }],
        reason: '演示明细细化：拆出京A88001（2.50），父级余额池余 3.50，总量守恒 6.00'
      }
    })
    await call('POST', `/v1/stores/${S1}/settlements`, {
      token: salesTok,
      body: {
        period: MONTH,
        relationType: 'INCREMENT',
        sourceKey: 'DEMO-202612-SUPP-01',
        totalQty: '1.50',
        reason: '演示增量补充：补结遗漏 1.50 板块'
      }
    })
  }

  // 6. 创建 2026-12 对账范围 + 2 个差异叶子 + 发布 G6 快照 V1 并执行链式校验
  const recList = await call('GET', `/v1/stores/${S1}/reconciliations`, { token: ownerTok })
  let scopeId = recList.json.data.items[0] && recList.json.data.items[0].scopeId
  if (!scopeId) {
    const sc = await call('POST', `/v1/stores/${S1}/reconciliations`, {
      token: ownerTok,
      body: { scopeLevel: 2, workMonths: [MONTH], R0: '10.00', S0: '6.00', title: '2026-12 示例4S店月度对账' }
    })
    scopeId = sc.json.data.scopeId
    await call('POST', `/v1/stores/${S1}/reconciliations/${scopeId}/discrepancies`, {
      token: salesTok, body: { title: '京A88001 前保险杠少计', capacityQty: '1.00', createdOrder: 1 }
    })
    await call('POST', `/v1/stores/${S1}/reconciliations/${scopeId}/discrepancies`, {
      token: salesTok, body: { title: '京A88002 油箱盖待确认', capacityQty: '0.50', createdOrder: 2 }
    })
    await call('POST', `/v1/stores/${S1}/reconciliations/${scopeId}/publish`, {
      token: ownerTok, body: { expectedRowVersion: 1, reason: '演示：正式发布 G6 不可变对账快照 V1' }
    })
  } else {
    // 若清单 R 已更新导致候选 R 与最新快照不一致，则顺延发布新快照形成 V1 -> V2 哈希链
    const det = await call('GET', `/v1/stores/${S1}/reconciliations/${scopeId}`, { token: ownerTok })
    const d = det.json.data
    const latestSnap = d.snapshots && d.snapshots[0]
    if (d.candidate && (!latestSnap || latestSnap.metrics.R !== d.candidate.quantities.R)) {
      await call('POST', `/v1/stores/${S1}/reconciliations/${scopeId}/publish`, {
        token: ownerTok, body: { expectedRowVersion: d.rowVersion, reason: '演示：清单更新后顺延发布 G6 链式快照' }
      })
    }
  }
  const verify = await call('GET', `/v1/stores/${S1}/reconciliations/${scopeId}/verify-chain`, { token: ownerTok })

  // 7. 生成一条脱敏导出审计记录
  const expList = await call('GET', `/v1/stores/${S1}/exports`, { token: ownerTok })
  if (!expList.json.data.items.length) {
    await call('POST', `/v1/stores/${S1}/exports`, {
      token: ownerTok, body: { exportType: 'WORK_RECORDS', workMonth: MONTH, format: 'CSV', maskPii: true }
    })
  }

  console.log('[db:demo] 全链路演示数据准备完成：')
  console.log(`  - 门店 S1 (2026-12) 已发布月度清单 R = ${manifestTotalR}`)
  console.log(`  - 门店 S1 (2026-12) 4S 有效结算 S = 7.500000（含细化余额池 3.500000 + 增量 1.500000）`)
  console.log(`  - 对账范围 ${scopeId} G6 哈希链校验 = ${JSON.stringify(verify.json.data)}`)
  console.log('  - 请在微信开发者工具用 mock-owner / mock-salesperson / mock-painter 登录体验！')
}

main().catch((err) => {
  console.error('[db:demo] failed:', err.message)
  process.exit(1)
})
