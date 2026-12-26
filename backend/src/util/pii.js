// PII 保护：搜索用受控标准化 HMAC 哈希 + 字段级 AES-256-GCM 加密；日志禁止输出明文。
const crypto = require('crypto')
const config = require('../config')

const hmacKey = crypto.createHash('sha256').update(`hash:${config.piiKey}`).digest()
const encKey = crypto.createHash('sha256').update(`enc:${config.piiKey}`).digest()

function normalize(type, value) {
  const v = String(value).trim().toUpperCase().replace(/\s+/g, '')
  return `${type}:${v}`
}

function hashValue(type, value) {
  return crypto.createHmac('sha256', hmacKey).update(normalize(type, value)).digest()
}

function encrypt(value) {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', encKey, iv)
  const ct = Buffer.concat([c.update(String(value), 'utf8'), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct]) // iv(12) | tag(16) | ciphertext
}

function decrypt(buf) {
  if (!buf) return null
  const d = crypto.createDecipheriv('aes-256-gcm', encKey, buf.subarray(0, 12))
  d.setAuthTag(buf.subarray(12, 28))
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8')
}

function maskPhone(phone) {
  const s = String(phone || '').replace(/\D/g, '')
  if (s.length < 7) return s ? '***' : null
  return `${s.slice(0, 3)}****${s.slice(-4)}`
}

function maskPlate(plate) {
  if (!plate) return null
  const s = String(plate).trim()
  if (s.length <= 4) return `${s.slice(0, 1)}***`
  return `${s.slice(0, 2)}***${s.slice(-2)}`
}

function maskVin(vin) {
  if (!vin) return null
  const s = String(vin).trim()
  if (s.length <= 7) return `${s.slice(0, 2)}***`
  return `${s.slice(0, 3)}**********${s.slice(-4)}`
}

module.exports = { hashValue, encrypt, decrypt, maskPhone, maskPlate, maskVin }
