const crypto = require('crypto')

// UUIDv7（ADR-003）：48 位毫秒时间戳 + 随机；同毫秒内通过 12 位序号保证单调
let lastMs = 0
let seq = 0

function uuidv7(now = Date.now()) {
  if (now === lastMs) { seq = (seq + 1) & 0xfff; if (seq === 0) now = ++lastMs } else { lastMs = now; seq = crypto.randomInt(0, 0x400) }
  const b = crypto.randomBytes(16)
  b.writeUIntBE(now, 0, 6)
  b[6] = 0x70 | ((seq >> 8) & 0x0f)
  b[7] = seq & 0xff
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUuid = (s) => typeof s === 'string' && UUID_RE.test(s)

module.exports = { uuidv7, isUuid }
