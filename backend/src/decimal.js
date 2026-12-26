// PlateQty：固定 6 位小数十进制（ADR-007）。内部使用 BigInt 微板块，禁止 float。
const SCALE = 6
const UNIT = 10n ** BigInt(SCALE)

const WIRE_RE = /^\d+\.\d{6}$/
const WIRE_SIGNED_RE = /^-?\d+\.\d{6}$/

function parseWire(text) {
  if (typeof text !== 'string' || !WIRE_RE.test(text)) {
    throw new Error(`QTY_SCALE_MISMATCH: ${String(text)}`)
  }
  const [w, f] = text.split('.')
  return BigInt(w) * UNIT + BigInt(f)
}

function parseWireSigned(text) {
  if (typeof text !== 'string' || !WIRE_SIGNED_RE.test(text)) {
    throw new Error(`QTY_SCALE_MISMATCH: ${String(text)}`)
  }
  const neg = text.startsWith('-')
  const abs = parseWire(neg ? text.slice(1) : text)
  return neg ? -abs : abs
}

// 宽松非负输入 → 量化到 6 位，ROUND_HALF_UP
function quantize(text) {
  const s = String(text).trim()
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`INVALID_QTY: ${s}`)
  const [w, f = ''] = s.split('.')
  const base = BigInt(w) * UNIT + BigInt((f + '000000').slice(0, SCALE))
  return f.length > SCALE && Number(f[SCALE]) >= 5 ? base + 1n : base
}

// 有符号量化（ADR-007 §2.2 示例：-1.2345675 -> -1.234568，对称 ROUND_HALF_UP）
function quantizeSigned(text) {
  const s = String(text).trim()
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`INVALID_QTY: ${s}`)
  const neg = s.startsWith('-')
  const abs = quantize(neg ? s.slice(1) : s)
  return neg ? -abs : abs
}

function toWire(micros) {
  const w = micros / UNIT
  const f = (micros % UNIT).toString().padStart(SCALE, '0')
  return `${w}.${f}`
}

function toWireSigned(micros) {
  if (micros < 0n) return `-${toWire(-micros)}`
  return toWire(micros)
}

module.exports = { parseWire, parseWireSigned, quantize, quantizeSigned, toWire, toWireSigned, UNIT }
