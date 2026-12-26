// 钣喷通 G5 正式计算引擎（Node.js BigInt 纯函数移植版，严格对齐冻结 formal_engine.py）
// 与 G6 RFC 8785 JCS + SHA-256 双摘要计算（严格对齐 200_g6_snapshot_hash_up_v1.1.sql）
//
// 纯函数边界：不读写数据库、不访问网络、不读取系统时间、不使用随机数。
// 内部全部采用 BigInt 分（centi-plate，1.00 板块 = 100n），零浮点、内部零舍入。
const crypto = require('crypto')
const { AppError } = require('../errors')

const RULE_VERSION = 'BPT-CALC-G5-1.0.0-rc2'
const RULE_ID = '00000000-0000-7000-8000-000000000501'
const INPUT_SCHEMA_VERSION = 'BPT-G5-ENGINE-INPUT-1.1'
const RESULT_SCHEMA_VERSION = 'BPT-G5-ENGINE-RESULT-1.1'
const DECIMAL_POLICY_VERSION = 'ADR-007-V1.1'

const ZERO = 0n
const MAX_ABS = 999999999999999999999999n // 9999999999999999999999.99 * 100
const QTY_RE = /^(?:0|[1-9][0-9]*)\.[0-9]{2}$/
const SIGNED_QTY_RE = /^-?(?:0|[1-9][0-9]*)\.[0-9]{2}$/

class EngineError extends AppError {
  constructor(code, detail = '') {
    super(422, code, detail ? `${code}: ${detail}` : code)
    this.detail = detail
  }
}

// RFC 8785 (JCS) UTF-16 code unit key ordering — matches bpt.g6_utf16_sort_key & JS UTF-16 strings
function compareUtf16(a, b) {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const diff = a.charCodeAt(i) - b.charCodeAt(i)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

// 严格 G6 JCS 序列化（禁止裸 JSON 数字，字符串用 JSON.stringify，对象键按 UTF-16 码元排序）
function g6JcsText(value) {
  if (value === null) return 'null'
  const t = typeof value
  if (t === 'boolean') return value ? 'true' : 'false'
  if (t === 'string') return JSON.stringify(value)
  if (t === 'number') throw new EngineError('G6_JSON_NUMBER_FORBIDDEN_USE_CANONICAL_STRING', String(value))
  if (Array.isArray(value)) return '[' + value.map(g6JcsText).join(',') + ']'
  if (t === 'object') {
    const keys = Object.keys(value).sort(compareUtf16)
    return '{' + keys.map((k) => `${JSON.stringify(k)}:${g6JcsText(value[k])}`).join(',') + '}'
  }
  throw new EngineError('G6_JSON_TYPE_FORBIDDEN', t)
}

// Python json.dumps(..., ensure_ascii=False, sort_keys=True, separators=(",",":")) 等价规范串
function canonicalJson(value) {
  if (value === null) return 'null'
  const t = typeof value
  if (t === 'boolean') return value ? 'true' : 'false'
  if (t === 'string') return JSON.stringify(value)
  if (t === 'number') {
    if (!Number.isFinite(value)) throw new EngineError('INPUT_SCHEMA_INVALID', 'NaN/Infinity forbidden')
    return String(value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (t === 'object') {
    const keys = Object.keys(value).sort()
    return '{' + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',') + '}'
  }
  throw new EngineError('INPUT_SCHEMA_INVALID', t)
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

function sha256Canonical(value) {
  return sha256Hex(canonicalJson(value))
}

function formatQty(cents) {
  if (cents === 0n) return '0.00'
  const neg = cents < 0n
  const abs = neg ? -cents : cents
  const whole = abs / 100n
  const frac = String(abs % 100n).padStart(2, '0')
  return `${neg ? '-' : ''}${whole}.${frac}`
}

// 校验 ADR-007 G5 固定两位字符串（不做静默补零或舍入）
function validateWire(value, { signed = false } = {}) {
  if (typeof value !== 'string') {
    throw new EngineError('QTY_FORMAT_INVALID', '正式数量必须是JSON字符串')
  }
  const re = signed ? SIGNED_QTY_RE : QTY_RE
  if (!re.test(value)) {
    if (/^-?(?:0|[1-9][0-9]*)\.[0-9]+$/.test(value)) {
      if (!signed && value.startsWith('-')) throw new EngineError('NEGATIVE_QTY_NOT_ALLOWED', value)
      throw new EngineError('QTY_SCALE_MISMATCH', value)
    }
    throw new EngineError('QTY_FORMAT_INVALID', value)
  }
  const neg = value.startsWith('-')
  const body = neg ? value.slice(1) : value
  const [w, f] = body.split('.')
  let cents = BigInt(w) * 100n + BigInt(f)
  if (neg) cents = -cents
  if (cents > MAX_ABS || cents < -MAX_ABS) {
    throw new EngineError('QTY_PRECISION_OVERFLOW', value)
  }
  if (!signed && cents < 0n) {
    throw new EngineError('NEGATIVE_QTY_NOT_ALLOWED', value)
  }
  return cents
}

// 唯一允许的上游量化点（6 位上游 PlateQty -> G5 固定 2 位输入，ROUND_HALF_UP）
function quantizeBeforeFixedInput(raw) {
  if (typeof raw !== 'string') throw new EngineError('QTY_FORMAT_INVALID', '量化原值必须是字符串')
  const s = raw.trim()
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s)
  if (!m) throw new EngineError('QTY_FORMAT_INVALID', raw)
  const neg = m[1] === '-'
  const whole = BigInt(m[2])
  const frac = m[3] || ''
  const f2 = (frac + '00').slice(0, 2)
  let absCents = whole * 100n + BigInt(f2)
  if (frac.length > 2 && Number(frac[2]) >= 5) {
    absCents += 1n
  }
  if (absCents > MAX_ABS) throw new EngineError('QTY_PRECISION_OVERFLOW', raw)
  return formatQty(neg ? -absCents : absCents)
}

const maxBig = (a, b) => (a >= b ? a : b)
const minBig = (a, b) => (a <= b ? a : b)

// G5 冻结核心公式（对 2 位定点输入闭合，内部零舍入）
function coreBigInt(r0, s0, r, s) {
  const g0 = r0 - s0
  const d0 = maxBig(g0, ZERO)
  const n0 = maxBig(-g0, ZERO)
  const a = maxBig(r - r0, ZERO)
  const w = maxBig(r0 - r, ZERO)
  const t = maxBig(s - s0, ZERO)
  const c = maxBig(s0 - s, ZERO)
  const k = g0 + a - w + c
  const eCurrent = minBig(t, maxBig(k, ZERO))
  const p = maxBig(r - s, ZERO)
  const n = maxBig(s - r, ZERO)

  // 三条冻结数学不变量
  if (eCurrent + p !== maxBig(k, ZERO)) {
    throw new EngineError('FORMULA_INVARIANT_FAILED', 'E_current+P!=max(K,0)')
  }
  if (p - n !== r - s) {
    throw new EngineError('FORMULA_INVARIANT_FAILED', 'P-N!=R-S')
  }
  if (n !== (t - eCurrent) + maxBig(-k, ZERO)) {
    throw new EngineError('FORMULA_INVARIANT_FAILED', 'N恒等式失败')
  }
  return { G0: g0, D0: d0, N0: n0, A: a, W: w, T: t, C: c, K: k, E_current: eCurrent, P: p, N: n }
}

function calculateCore(quantities) {
  const keys = Object.keys(quantities || {})
  const req = ['R0', 'S0', 'R', 'S']
  if (keys.length !== 4 || !req.every((k) => Object.prototype.hasOwnProperty.call(quantities, k))) {
    throw new EngineError('INPUT_SCHEMA_INVALID', 'quantities必须且只能包含R0/S0/R/S')
  }
  const [r0, s0, r, s] = req.map((k) => validateWire(quantities[k]))
  const out = coreBigInt(r0, s0, r, s)
  const res = {}
  for (const [k, v] of Object.entries(out)) res[k] = formatQty(v)
  return res
}

function evaluate(engineInput) {
  if (!engineInput || engineInput.schema_version !== INPUT_SCHEMA_VERSION) {
    throw new EngineError('INPUT_SCHEMA_INVALID', 'schema_version不匹配')
  }
  if (engineInput.calculation_rule_version !== RULE_VERSION) {
    throw new EngineError('VERSION_HASH_MISMATCH', 'calculation_rule_version不匹配')
  }
  const quantities = engineInput.quantities
  if (!quantities || typeof quantities !== 'object') {
    throw new EngineError('INPUT_SCHEMA_INVALID', 'quantities缺失')
  }
  const calculation = calculateCore(quantities)
  const fingerprintMaterial = {
    schema_version: INPUT_SCHEMA_VERSION,
    rule_version: RULE_VERSION,
    quantities: { R0: quantities.R0, S0: quantities.S0, R: quantities.R, S: quantities.S }
  }
  const result = {
    schema_version: RESULT_SCHEMA_VERSION,
    rule_version: RULE_VERSION,
    decimal_policy_version: DECIMAL_POLICY_VERSION,
    input_fingerprint: sha256Canonical(fingerprintMaterial),
    calculation,
    validation_report: [
      { check_code: 'E_PLUS_P_EQ_MAX_K_0', status: 'PASS' },
      { check_code: 'P_MINUS_N_EQ_R_MINUS_S', status: 'PASS' },
      { check_code: 'N_IDENTITY', status: 'PASS' }
    ],
    status: 'CANDIDATE'
  }
  result.canonical_result_sha256 = sha256Canonical(result)
  return result
}

function allocateSequential(total, capacities) {
  let remaining = validateWire(total)
  const allocated = []
  const trace = []
  for (let i = 0; i < capacities.length; i++) {
    const cap = validateWire(capacities[i])
    const before = remaining
    const qty = minBig(remaining, cap)
    remaining -= qty
    allocated.push(formatQty(qty))
    trace.push({
      index: String(i),
      before: formatQty(before),
      capacity: formatQty(cap),
      allocated: formatQty(qty),
      after: formatQty(remaining)
    })
  }
  return { allocated, unallocated: formatQty(remaining), trace }
}

// 确定性 FIFO 分配（按 created_order, id 排序，冲突拒绝 NON_DETERMINISTIC_ORDER）
function allocateFifo(p, items) {
  const ordered = [...items].sort((a, b) => {
    const co = Number(a.created_order) - Number(b.created_order)
    if (co !== 0) return co
    return String(a.id) < String(b.id) ? -1 : (String(a.id) > String(b.id) ? 1 : 0)
  })
  const seen = new Set()
  for (const x of ordered) {
    const k = `${Number(x.created_order)}::${String(x.id)}`
    if (seen.has(k)) throw new EngineError('NON_DETERMINISTIC_ORDER')
    seen.add(k)
  }
  const { allocated, unallocated } = allocateSequential(p, ordered.map((x) => String(x.capacity)))
  const map = {}
  for (let i = 0; i < ordered.length; i++) map[String(ordered[i].id)] = allocated[i]
  return { allocation: map, unallocated, order: ordered.map((x) => String(x.id)) }
}

// 确定性 LIFO 回退（当结算增加导致 P 缩小时从最晚叶子回退）
function rollbackLifo(prior, pAfter, order) {
  const target = validateWire(pAfter)
  const current = {}
  let sum = 0n
  for (const [k, v] of Object.entries(prior)) {
    const c = validateWire(v)
    current[k] = c
    sum += c
  }
  let excess = sum - target
  if (excess < 0n) throw new EngineError('BALANCE_CONSERVATION_FAILED', 'P_after大于已有分配')
  const removed = []
  const rev = [...order].reverse()
  for (const key of rev) {
    const qty = minBig(excess, current[key] || 0n)
    current[key] = (current[key] || 0n) - qty
    excess -= qty
    if (qty > 0n) removed.push([key, qty])
    if (excess === 0n) break
  }
  if (excess !== 0n) throw new EngineError('BALANCE_CONSERVATION_FAILED', 'LIFO回退容量不足')
  const out = {}
  for (const [k, v] of Object.entries(current)) out[k] = formatQty(v)
  return {
    allocation: out,
    rollback: removed.map(([k, v]) => `${k}_LIFO_${formatQty(v)}`).join(',')
  }
}

// PRD §13.9 区间施工基线拆分守恒（U_R >= 0）
function calculateUR(interval, months) {
  const total = validateWire(interval)
  const sum = months.reduce((acc, m) => acc + validateWire(m), 0n)
  const remainder = total - sum
  if (remainder < 0n) {
    return { publishable: false, error: 'BALANCE_CONSERVATION_FAILED', negative_U_R_written: false }
  }
  return { U_R: formatQty(remainder), publishable: true }
}

// PRD §13.9 区间结算基线拆分守恒（sum(months) + U_S_base + A_S_base == interval）
function checkS0Balance(interval, months, uSBase, aSBase) {
  const total = validateWire(interval)
  const sum = months.reduce((acc, m) => acc + validateWire(m), 0n)
  return sum + validateWire(uSBase) + validateWire(aSBase, { signed: true }) === total
}

function evaluateX4(payload) {
  const iv = payload.interval
  const intervalCalc = calculateCore({ R0: iv.R0, S0: iv.S0, R: iv.R, S: iv.S })
  const monthCalcs = payload.months.map((m) => calculateCore({ R0: m.R0, S0: m.S0, R: m.R, S: m.S }))
  const monthS0 = payload.months.reduce((acc, m) => acc + validateWire(m.S0), 0n)
  const aSBase = validateWire(iv.S0, { signed: true }) - monthS0
  return {
    interval: { E_current: intervalCalc.E_current, P: intervalCalc.P, N: intervalCalc.N },
    month_P: monthCalcs.map((c) => c.P),
    month_E: monthCalcs.map((c) => c.E_current),
    E_unallocated: intervalCalc.E_current,
    U_S_base: '0.00',
    A_S_base: formatQty(aSBase),
    parent_read_only: true
  }
}

function evaluateX6(p, unresolved, abandoned) {
  const total = validateWire(p)
  const u = validateWire(unresolved)
  const a = validateWire(abandoned)
  return { unresolved: formatQty(u), effective_abandoned: formatQty(a), sum_equals_P: u + a === total }
}

function evaluateX7(existingMonthS0, intervalFullS) {
  const existing = validateWire(existingMonthS0)
  const full = validateWire(intervalFullS)
  return {
    new_month_S0: '0.00',
    U_S_base: '0.00',
    A_S_base: formatQty(full - existing),
    requires_source_approval_version: true
  }
}

// PRD §13.8 X10 月度转累计区间
function convertX10(before, conversionEventId) {
  if (!conversionEventId) throw new EngineError('INPUT_SCHEMA_INVALID', 'conversion_event_id缺失')
  const inherited = validateWire(before.E_current)
  const afterQ = { R0: before.R0, S0: before.S, R: before.R, S: before.S }
  const calc = calculateCore(afterQ)
  return {
    ...afterQ,
    E_current: calc.E_current,
    P: calc.P,
    N: calc.N,
    E_inh_history: formatQty(inherited),
    E_perf_cumulative: formatQty(inherited),
    current_E_leaf_sum: calc.E_current
  }
}

function postConversionX10(payload) {
  const calc = calculateCore({ R0: payload.R0, S0: payload.S0, R: payload.R, S: payload.S })
  const inherited = validateWire(payload.E_inh_history)
  const real = validateWire(payload.new_real_settlement)
  const eCur = validateWire(calc.E_current)
  return {
    E_current: calc.E_current,
    P: calc.P,
    N: calc.N,
    E_real: formatQty(real),
    E_restated: formatQty(eCur - real),
    E_perf_cumulative: formatQty(inherited + real),
    current_E_leaf_sum: calc.E_current
  }
}

// G6 独立双摘要计算（与 PostgreSQL bpt.g6_publish_snapshot 逐字节对拍）
function computeG6DualHash({
  tenantId,
  publicationObjectType = 'reconciliation_scope',
  publicationObjectId,
  snapshotId,
  snapshotVersion,
  publishedAtIsoMsUtc, // YYYY-MM-DDTHH:mm:ss.SSSZ
  publishedBy,
  previousHash = null,
  content
}) {
  const contentJcs = g6JcsText(content)
  const contentHash = sha256Hex(contentJcs)
  const envelope = {
    canonicalization: 'RFC8785',
    content,
    content_hash: contentHash,
    content_schema: 'bpt.snapshot.content/1.0',
    envelope_schema: 'bpt.snapshot.envelope/1.0',
    hash_algorithm: 'SHA-256',
    previous_hash: previousHash,
    publication_object: { id: publicationObjectId, type: publicationObjectType },
    published_at: publishedAtIsoMsUtc,
    published_by: publishedBy,
    snapshot_id: snapshotId,
    snapshot_version: String(snapshotVersion),
    tenant_id: tenantId
  }
  const envelopeJcs = g6JcsText(envelope)
  const envelopeHash = sha256Hex(envelopeJcs)
  return { contentJcs, contentHash, envelopeJcs, envelopeHash }
}

module.exports = {
  RULE_VERSION,
  RULE_ID,
  INPUT_SCHEMA_VERSION,
  RESULT_SCHEMA_VERSION,
  DECIMAL_POLICY_VERSION,
  EngineError,
  g6JcsText,
  canonicalJson,
  sha256Hex,
  sha256Canonical,
  formatQty,
  validateWire,
  quantizeBeforeFixedInput,
  calculateCore,
  evaluate,
  allocateSequential,
  allocateFifo,
  rollbackLifo,
  calculateUR,
  checkS0Balance,
  evaluateX4,
  evaluateX6,
  evaluateX7,
  convertX10,
  postConversionX10,
  computeG6DualHash
}
