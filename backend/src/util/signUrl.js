// 短时签名 URL 工具（架构文档 §5：私有证据文件仅通过短时签名访问，快照不存临时 URL）
const crypto = require('crypto')
const config = require('../config')

const key = () => crypto.createHash('sha256').update(`photo-sig:${config.jwtSecret}`).digest()

function signPhotoUrl(photoId, tenantId, ttlSeconds = 900) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds
  const sig = crypto.createHmac('sha256', key()).update(`${photoId}:${tenantId}:${exp}`).digest('hex')
  return `/v1/evidence-photos/${encodeURIComponent(photoId)}?exp=${exp}&sig=${sig}`
}

function verifyPhotoSig(photoId, tenantId, exp, sig) {
  const expNum = Number(exp)
  if (!Number.isInteger(expNum) || expNum < Math.floor(Date.now() / 1000)) return false
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) return false
  const expected = crypto.createHmac('sha256', key()).update(`${photoId}:${tenantId}:${expNum}`).digest()
  return crypto.timingSafeEqual(expected, Buffer.from(sig, 'hex'))
}

module.exports = { signPhotoUrl, verifyPhotoSig }
