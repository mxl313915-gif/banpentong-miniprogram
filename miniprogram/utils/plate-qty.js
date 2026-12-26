// 板块数(PlateQty)工具：按 ADR-007 使用定点十进制，禁止 float 累加。
// 内部以“微板块”整数(1 板块 = 1,000,000)运算；仅用于前端预览，服务端为最终权威。
const SCALE = 6
const UNIT = 1000000

// 十进制文本 -> 微板块整数；超过6位按 ROUND_HALF_UP；非法输入返回 null。
function toMicros(value) {
  const text = String(value == null ? '' : value).trim()
  if (!/^\d+(\.\d+)?$/.test(text)) return null
  const parts = text.split('.')
  const whole = parts[0]
  const frac = parts[1] || ''
  const padded = (frac + '000000').slice(0, SCALE)
  let micros = Number(whole) * UNIT + Number(padded)
  if (frac.length > SCALE && Number(frac[SCALE]) >= 5) micros += 1
  return micros
}

// 微板块 -> 固定 6 位字符串（接口线格式）
function toWire(micros) {
  const whole = Math.floor(micros / UNIT)
  const frac = String(micros % UNIT).padStart(SCALE, '0')
  return `${whole}.${frac}`
}

// 微板块 -> 固定 2 位展示字符串（ROUND_HALF_UP，仅展示，不回写、不参与计算）
function toDisplay2(micros) {
  const hundredths = Math.floor((micros + 5000) / 10000)
  return `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`
}

function sumMicros(list) {
  return list.reduce((sum, item) => sum + (item || 0), 0)
}

// 有符号板块数文本（如结算更正 -5.500000）-> 2 位展示字符串，无浮点运算
function formatSignedDisplay2(value) {
  const text = String(value == null ? '' : value).trim()
  if (!text) return '0.00'
  const neg = text.startsWith('-')
  const absText = neg ? text.slice(1) : text
  const micros = toMicros(absText)
  if (micros == null) return '0.00'
  const disp = toDisplay2(micros)
  return (neg && disp !== '0.00') ? `-${disp}` : disp
}

module.exports = { toMicros, toWire, toDisplay2, sumMicros, formatSignedDisplay2 }
